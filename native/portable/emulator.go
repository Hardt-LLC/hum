package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"math"
	"os"
	"time"
	"unicode/utf8"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

var errGuest = errors.New("invalid response from bundled Rattle worker")

// The same pinned interpreter and ABI as web/process.js. No WASI, JIT bridge,
// host files, environment, sockets or subprocesses are available to the guest.
// One CLI child owns one module; its parent enforces real-time deadlines.
type machine struct {
	mod api.Module
	out []byte
}

func (m *machine) write(_ context.Context, mod api.Module, fd, ptr, n uint32) {
	if fd != 1 {
		return
	}
	data, ok := mod.Memory().Read(ptr, n)
	if !ok || len(m.out)+len(data) > 2<<20+34 {
		panic(errGuest) // wazero turns host traps into a failed Call.
	}
	m.out = append(m.out, data...)
}

func randomBytes(_ context.Context, mod api.Module, ptr, n uint32) {
	b, ok := mod.Memory().Read(ptr, n)
	if !ok || n > 1<<20 {
		panic(errGuest)
	}
	rand.Read(b)
}

func (m *machine) call(name string, args ...uint64) (uint32, error) {
	values, err := m.mod.ExportedFunction("eib_"+name).Call(context.Background(), args...)
	if err != nil || len(values) == 0 {
		return 0, err
	}
	return uint32(values[0]), nil
}

func (m *machine) alloc(b []byte) (uint64, error) {
	ptr, err := m.call("alloc", uint64(len(b)))
	if err != nil || ptr == 0 || !m.mod.Memory().Write(ptr, b) {
		return 0, errGuest
	}
	return uint64(ptr), nil
}

func (m *machine) boot(elf []byte) error {
	ptr, err := m.alloc(elf)
	if err != nil {
		return err
	}
	const argv = "app\x00\x00"
	arg, err := m.alloc([]byte(argv))
	if err != nil {
		return err
	}
	n := uint64(len(elf))
	// 320 MiB guest RAM, raw input, interpreter only, no terminal echo.
	result, err := m.call("boot", ptr, n, arg, uint64(len(argv)), 320, 80, 24, 2|8|16)
	if err != nil || result != 0 {
		return errGuest
	}
	if _, err = m.call("free", arg, uint64(len(argv))); err != nil {
		return errGuest
	}
	_, err = m.call("free", ptr, n)
	return err
}

func (m *machine) step(input []byte) error {
	m.out = m.out[:0]
	if len(input) != 0 {
		p, err := m.alloc(input)
		if err != nil {
			return err
		}
		n := uint64(len(input))
		if _, err := m.call("input", p, n); err != nil {
			return errGuest
		}
		if _, err := m.call("free", p, n); err != nil {
			return errGuest
		}
	}
	state, err := m.call("run", math.Float64bits(100_000_000))
	if err != nil || state != 1 {
		return errGuest
	}
	waiting, err := m.call("wait_input")
	if err != nil || waiting == 0 || len(m.out) < 2 || m.out[len(m.out)-1] != '\n' ||
		bytes.ContainsAny(m.out[:len(m.out)-1], "\n\r\x00") || !utf8.Valid(m.out) {
		return errGuest
	}
	_, err = os.Stdout.Write(m.out)
	return err
}

func emulate(name string) error {
	ctx := context.Background()
	runtime := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithMemoryLimitPages(8192))
	defer runtime.Close(ctx)
	start := time.Now()
	m := machine{}
	host := runtime.NewHostModuleBuilder("env")
	host.NewFunctionBuilder().WithFunc(m.write).Export("js_write")
	host.NewFunctionBuilder().WithFunc(randomBytes).Export("js_random")
	host.NewFunctionBuilder().WithFunc(func() float64 { return float64(time.Since(start).Microseconds()) / 1000 }).Export("js_now")
	host.NewFunctionBuilder().WithFunc(func() float64 { return float64(time.Now().UnixMilli()) }).Export("js_wall")
	host.NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("js_jit")
	if _, err := host.Instantiate(ctx); err != nil {
		return err
	}
	wasm, err := bundle.ReadFile("bundle/emu.wasm")
	if err != nil {
		return err
	}
	m.mod, err = runtime.Instantiate(ctx, wasm)
	if err != nil {
		return err
	}
	elf, err := bundle.ReadFile("bundle/" + name + ".elf")
	if err != nil {
		return err
	}
	if err := m.boot(elf); err != nil {
		return err
	}
	// Three bytes per escaped input byte plus request metadata. A partial
	// frame or EOF mid-line must never reach the router.
	in := bufio.NewReaderSize(os.Stdin, 256<<10)
	var line []byte
	for {
		if err := m.step(line); err != nil {
			return err
		}
		line, err = in.ReadSlice('\n')
		if err == io.EOF && len(line) == 0 {
			return nil
		}
		if err != nil || bytes.ContainsAny(line, "\r\x00") || !utf8.Valid(line) {
			return errGuest
		}
	}
}
