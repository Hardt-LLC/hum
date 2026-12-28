"""Release-only build of the Apple Silicon backend. No SDK is redistributed."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

import mac

KIT = Path(__file__).resolve().parent
HOST = 'aarch64-apple-darwin'
RUST = '1.93.1'
PORT_SHA = '5775e9317502a0819c2336a3e4623ef6fa7c38f5995f58093609870b099095cb'
TOOLS_SHA = 'd61834568e6e591db13ad235e09c3c65e2f10c099c29bfd8eec018f6c9f55462'
LLD_SHA = '14a06f475a7b5b14581b14ef127dfe0e31d98af7fdc250a6500989b834728a3f'
NOTICE = ('Hum macOS runtime: https://github.com/roscopeco/rattle/tree/' + mac.PORT + '/port-macos\n'
          'Modified by Hardt LLC for Darwin socket, select and signal support.\n')


def extend_runtime(path):
    # The translator discovers available system calls in this exact C source.
    text = path.read_text()
    for original, replacement in [
        ('extern unsigned char rattle_main(void);', '''static void hum_launcher_signals(void);
static void hum_guest_signals(void);
static int64_t hum_read(int fd, void *to, size_t n);
extern unsigned char rattle_main(void);'''),
        ('static void *run_main(void *unused) {', 'static void *run_main(void *unused) {\n    hum_guest_signals();'),
        ('    if (pthread_create(&thread, &attributes, run_main, NULL))',
         '    hum_launcher_signals();\n    if (pthread_create(&thread, &attributes, run_main, NULL))'),
        ('ANSWER(read((int)fd, to, n));', 'return hum_read((int)fd, to, n);'),
    ]:
        if text.count(original) != 1:
            raise ValueError('unexpected Rattle runtime source')
        text = text.replace(original, replacement)
    path.write_text('// Modified by Hardt LLC for Hum on Darwin.\n' + text + '\n' + (KIT / 'darwin.c').read_text())


def system_stub(obj):
    # Limit linkable symbols to the runtime imports and LLVM-generated helpers.
    # The symbol names come from our own object, not from an Apple SDK file.
    names = set(subprocess.check_output(['/usr/bin/nm', '-u', obj], text=True).splitlines())
    names.remove('_rattle_main')
    if any(not re.fullmatch(r'_[a-zA-Z0-9_$]+', s) for s in names):
        raise ValueError('unexpected runtime import')
    names.update(('dyld_stub_binder', '__tlv_bootstrap', '___chkstk_darwin', '_bzero', '_bcmp', '_memcmp',
                  '_memcpy', '_memmove', '_memset', '_fmod', '_fmodf', '_sqrt', '_sqrtf'))
    return f'''--- !tapi-tbd
tbd-version: 4
targets: [ arm64-macos ]
install-name: '/usr/lib/libSystem.B.dylib'
exports:
  - targets: [ arm64-macos ]
    symbols: [ {', '.join(sorted(names))} ]
...
'''.encode()


def main(port_tar, tools_tar, target):
    if mac.digest(port_tar) != PORT_SHA or mac.digest(tools_tar) != TOOLS_SHA:
        raise ValueError('expected the pinned Rattle port and Rust LLVM tools archives')
    rust = Path(subprocess.check_output(['rustc', '+' + RUST, '--print', 'sysroot'], text=True).strip())
    binaries = f'lib/rustlib/{HOST}/bin'
    linker = rust / binaries / 'rust-lld'
    if mac.digest(linker) != LLD_SHA:
        raise ValueError('wrong Rust Mach-O linker')
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        port = root / ('rattle-' + mac.PORT)
        crate = port / 'port-macos/rattle-arm64'
        with tarfile.open(port_tar) as src:
            for member in src:
                if member.name in (port.name + '/LICENSE', port.name + '/NOTICE') or member.name.startswith(
                        port.name + '/port-macos/rattle-arm64/'):
                    src.extract(member, root, filter='data')
        tools = root / f'llvm-tools-{RUST}-{HOST}'
        llc = tools / 'llvm-tools-preview' / binaries / 'llc'
        with tarfile.open(tools_tar) as src:
            for file in (llc, tools / 'LICENSE.TXT'):
                src.extract(str(file.relative_to(root)), root, filter='data')

        extend_runtime(crate / 'src/runtime.c')
        env = dict(os.environ, MACOSX_DEPLOYMENT_TARGET='14.4', CARGO_PROFILE_RELEASE_DEBUG='0',
                   RUSTFLAGS=f'--remap-path-prefix={crate}=/rattle-arm64')
        subprocess.run(['cargo', '+' + RUST, 'build', '--locked', '--offline', '--release', '--target-dir', 'target'],
                       cwd=crate, env=env, check=True)
        obj = root / 'runtime.o'
        subprocess.run(['/usr/bin/clang', '-O2', '-mmacosx-version-min=14.4', '-fno-ident', '-c',
                        'src/runtime.c', '-o', obj], cwd=crate, check=True)
        test = root / 'darwin-test'
        subprocess.run(['/usr/bin/clang', '-O2', '-mmacosx-version-min=14.4', KIT / 'darwin_test.c',
                        obj, '-o', test], check=True)
        subprocess.run([test], check=True, timeout=10)
        translator = crate / 'target/release/rattle-arm64'
        for exe in (translator, llc, linker):
            subprocess.run(['/usr/bin/codesign', '--verify', '--strict', exe], check=True)
        entries = {
            'rattle-arm64': translator, 'llc': llc, 'rust-lld': linker,
            'runtime.o': obj, 'libSystem.tbd': system_stub(obj),
            'licenses/LLVM.txt': tools / 'LICENSE.TXT', 'licenses/Rust.html': rust / 'share/doc/rust/COPYRIGHT.html',
            'licenses/LICENSE': port / 'LICENSE', 'licenses/NOTICE': port / 'NOTICE',
            'licenses/Hum.txt': (NOTICE + (KIT.parents[2] / 'LICENSE').read_text()).encode(),
        }
        mac.write_archive(entries, target, ('rattle-arm64', 'llc', 'rust-lld'))


if __name__ == '__main__':
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
