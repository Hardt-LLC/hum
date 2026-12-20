import {decodeFrame, encodeEvent, frameLimit} from './wire.mjs';

// One dedicated worker owns one Linux process. No host file access, network
// imports or JIT. Navigation arrives through stdin, never as process arguments.
const encoder = new TextEncoder();
let machine;
let output = new Uint8Array(4096);
let used = 0;
const bytes = (p, n) => new Uint8Array(machine.memory.buffer, p, n);

function allocate(data) {
  const ptr = machine.eib_alloc(data.length);
  bytes(ptr, data.length).set(data);
  return ptr;
}

function write(fd, ptr, count) {
  if (fd !== 1) return;
  const size = used + count;
  if (size > frameLimit) throw new Error('The app returned more than 2 MiB.');
  if (size > output.length) {
    const next = new Uint8Array(Math.max(size, output.length * 2));
    next.set(output.subarray(0, used));
    output = next;
  }
  output.set(bytes(ptr, count), used);
  used = size;
}

function failure() {
  return new Error(new TextDecoder().decode(bytes(machine.eib_msg_ptr(), machine.eib_msg_len())) || 'Emulation failed.');
}

async function asset(file) {
  const response = await fetch(new URL(file, import.meta.url), {redirect: 'error', credentials: 'omit'});
  if (!response.ok) throw new Error(`Could not load ${file} (HTTP ${response.status}).`);
  return response.arrayBuffer();
}

async function boot() {
  const [wasm, binary] = await Promise.all([asset('emu.wasm'), asset('app.elf')]);
  const {instance} = await WebAssembly.instantiate(wasm, {env: {
    js_now: () => performance.now(), js_wall: Date.now, js_write: write,
    js_random: (ptr, n) => {
      for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes(ptr + i, Math.min(n - i, 65536)));
    },
    js_jit: () => 0,
  }});
  machine = instance.exports;
  const elf = allocate(new Uint8Array(binary));
  const argv = encoder.encode('app\0\0');
  const args = allocate(argv);
  // Rattle reserves 256 MiB for its heap. Forward fd 1, disable translation,
  // and use blocking raw stdin so tabs and long form fields survive unchanged.
  const result = machine.eib_boot(elf, binary.byteLength, args, argv.length, 320, 80, 24, 2 | 8 | 16);
  machine.eib_free(elf, binary.byteLength);
  machine.eib_free(args, argv.length);
  if (result !== 0) throw failure();
}

function exchange(event) {
  if (event !== undefined) {
    const line = encodeEvent(event);
    // Validation precedes stdin: a rejected field leaves the model untouched.
    if (line === null) return postMessage({status: 'invalid'});
    const data = encoder.encode(line);
    const ptr = allocate(data);
    machine.eib_input(ptr, data.length);
    machine.eib_free(ptr, data.length);
  }
  used = 0;
  // A Hum app must reply with one line and block on stdin. A fixed instruction
  // budget also bounds apps which never reach their next read.
  const state = machine.eib_run(100_000_000);
  if (state === 0) throw new Error('The app exceeded the instruction limit for one frame.');
  if (state === 2) throw new Error(`The app exited with code ${machine.eib_exit_code()}.`);
  if (state !== 1) throw failure();
  if (!machine.eib_wait_input() || output[used - 1] !== 10) throw new Error('The app did not return a complete frame.');
  const frame = decodeFrame(output.subarray(0, used - 1));
  if (event === undefined && (frame.status !== 'ok' || frame.revision !== '0')) throw new Error('Invalid initial frame.');
  postMessage(frame);
}

function stop(error) {
  postMessage({error: error.message});
  close();
}

boot().then(() => {
  postMessage({ready: true});
  self.onmessage = ({data}) => {
    try { exchange(data); } catch (error) { stop(error); }
  };
  exchange();
}).catch(stop);
