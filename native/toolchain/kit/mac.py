"""Build the Apple Silicon cross-compiler pack from trusted release inputs only.

The macos-arm64 host port leaves Rattle's compiler sources and Linux target
alone. AnTT checks the *binary* identity too: rebuild every dependency proof
with this exact native executable. Never transfer the Linux compiler's caches.
"""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

import pack

PORT = '5a4ea32c0131410eeeecd852e735c43165920990'
BAZEL = pack.BIN + 'external/rattle+/bazel/'
CHECKED = ('checked_logic', 'checked_linux_logic')
CRATES = ('core', 'os', 'access', 'global', 'alloc', 'heap', 'std', 'hum')


def digest(path):
    with path.open('rb') as src:
        return hashlib.file_digest(src, 'sha256').hexdigest()


def recheck(root, compiler, graph, profiles=None):
    def run(args):
        crate = args[args.index('--crate-name') + 1]
        print('Checking', crate, args[0], file=sys.stderr, flush=True)
        env = {'LC_ALL': 'C', 'HOME': '/var/empty', 'TMPDIR': '/var/empty'}
        if profiles is not None:
            profile = profiles / f'{crate}-{args[0]}.profraw'
            env['LLVM_PROFILE_FILE'] = str(profile)
        subprocess.run([compiler, *args], cwd=root, check=True, stdin=subprocess.DEVNULL, env=env)
        if profiles is not None and not profile.stat().st_size:
            raise ValueError(f'empty compiler profile: {profile.name}')

    plan = json.loads((root / 'plan.json').read_text())
    for i, name in enumerate(CHECKED):
        args = plan[i + 2]
        dest = BAZEL + name
        if i:
            shutil.copytree(root / BAZEL / CHECKED[0], root / dest)
        else:
            (root / dest).mkdir()
        run(['logic', '--crate-name', name, '--output', dest, '--threads', '12',
             *args[args.index('--logic-hashes'):args.index('--checked-logic')]])

    actions = {}
    for action in graph['actions']:
        args = action.get('arguments', [])
        if args[:1] != [pack.COMPILER] or '--output' not in args:
            continue
        output = args[args.index('--output') + 1]
        if output in actions:
            raise ValueError(f'ambiguous action for {output}')
        actions[output] = args[1:]
    for crate in CRATES:
        base = 'lib/hum' if crate == 'hum' else 'external/rattle+/library/' + crate
        (root / pack.BIN / base).mkdir(parents=True, exist_ok=True)
        for step, ext in [('interface', 'rti'), ('bodies', 'rtb'), ('contracts', 'contracts'),
                          ('theorem', 'theorem'), ('typing', 'typing')]:
            output = pack.BIN + base + '/' + crate + '.' + ext
            args = actions[output]
            if args[:3] != [step, '--crate-name', crate] or '--unproved' in args or '--trial' in args:
                raise ValueError(f'wrong compiler action for {output}')
            cache = root / (output + '.cache')
            if step in ('contracts', 'theorem', 'typing'):
                cache.mkdir()
            run(args)
            if cache.exists():
                shutil.rmtree(cache)

    if profiles is not None:
        # Only the release-host training run sees the pinned Counter fixture.
        # The final compiler starts again without its files or proof outputs.
        (root / pack.BIN / 'app').mkdir()
        for i in (0, 2, 3):
            args = plan[i][1:]
            (root / (args[args.index('--output') + 1] + '.cache')).mkdir()
            if i == 3:
                args.insert(1, '--mir')
            run(args)


def write_kit(names, inputs, deps, port, cargo, target):
    entries = {}
    for name in names:
        if name == pack.COMPILER:
            entries[name] = port / 'port-macos/build/rattle'
        elif name.startswith((pack.BIN + 'external/rattle+/library/', pack.BIN + 'lib/hum/')):
            entries[name] = deps / name
        elif not name.startswith(tuple(BAZEL + key + '/' for key in CHECKED)):
            entries[name] = inputs / name
    for key in CHECKED:
        folder = inputs / BAZEL / key
        entries.update(pack.leaves(BAZEL + key, folder, (folder,), tree=True))
    entries['licenses/mac/NOTICE'] = port / 'NOTICE'
    entries['licenses/mac/LICENSE'] = port / 'LICENSE'
    entries['licenses/mac/port.txt'] = (
        'Native host port: https://github.com/roscopeco/rattle/tree/' + PORT + '/port-macos\n'
        'The compiler runs on Apple Silicon. Its Linux target and Rattle-language sources are unchanged.\n'
        'Hardt LLC modified the host facade to reuse checked blocks within one interface and omit\n'
        'disposable module files during final checks.\n'
        'Hardt LLC built AnTT with profile-guided optimization and the RustCrypto SHA-256 backend on macOS.\n'
        'The compiler notices include the original Linux distribution; this host uses libSystem,\n'
        'not musl. Additional allocator and checksum notices are under licenses/mac/.\n').encode()
    notices = ['mimalloc-0.1.52/LICENSE.txt', 'libmimalloc-sys-0.1.49/LICENSE.txt',
               'libmimalloc-sys-0.1.49/c_src/mimalloc/v2/LICENSE']
    # Additional registry packages pinned by mac-host.patch.
    for crate in ('sha2-0.11.0', 'cfg-if-1.0.5', 'cpufeatures-0.3.2', 'digest-0.11.3',
                  'block-buffer-0.12.3', 'hybrid-array-0.4.16', 'crypto-common-0.2.2', 'typenum-1.20.1'):
        notices.append(crate + '/LICENSE-MIT')
    for name in notices:
        [file] = (cargo / 'registry/src').glob('*/' + name)
        entries['licenses/mac/' + name] = file

    write_archive(entries, target, (pack.COMPILER,))


def tree_digest(entries):
    # Match WalkDir order, regardless of the order files finish hashing.
    tree = hashlib.sha256()
    for name in sorted(entries, key=lambda p: p.split('/')):
        data = entries[name]
        size = len(data) if isinstance(data, bytes) else data.stat().st_size
        tree.update(f'{name}\0{size}\0'.encode())
        if isinstance(data, bytes):
            tree.update(hashlib.sha256(data).digest())
        else:
            with data.open('rb') as src:
                tree.update(hashlib.file_digest(src, 'sha256').digest())
    return tree.hexdigest()


def write_archive(entries, target, executables):
    tree = tree_digest(entries)
    with target.open('xb') as f, gzip.GzipFile(filename='', fileobj=f, mode='wb', mtime=0, compresslevel=2) as z:
        pack.write_tar(entries, z, executables)
    print('tree', tree, 'bytes', target.stat().st_size, 'sha256', digest(target))


def main(port, project, graph, disk, output, *, train):
    if digest(disk) != 'a586f8d34d51d6b2dba29bdb55dba17e91a686109719f42f4503629ac4284942':
        raise ValueError('expected the pinned Hum compiler disk')
    cargo = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo'))
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(disk, 'r:') as archive:
        root = Path(tmp)
        names = archive.getnames()
        for member in archive.getmembers():
            if not member.name.startswith((pack.BIN + 'external/rattle+/library/', pack.BIN + 'lib/',
                                           BAZEL + 'checked_', pack.COMPILER)):
                archive.extract(member, root, filter='data')
        if pack.library_manifest(project) != (root / 'library.sha256').read_bytes():
            raise ValueError('mismatched Hum library')
        shutil.copytree(project / 'lib/hum', root / 'lib/hum')
        shutil.copytree(port / 'rattle/library', root / 'external/rattle+/library')
        actions = json.loads(graph.read_text())
        if train:
            source = root / 'app/src/main.rt'
            source.parent.mkdir(parents=True)
            shutil.copyfile(project / 'app/src/main.rt', source)
            if digest(source) != 'ef3ca62d37572ca794e53efefdcdf313f7ec1aceb6421e8dbf47f0dc39cd58ab':
                raise ValueError('expected the pinned Counter training input')
            profiles = output / 'profiles'
            profiles.mkdir(mode=0o700)
            recheck(root, output / 'train', actions, profiles)
            return
        recheck(root, port / 'port-macos/build/rattle', actions)
        write_kit(names, root, root, port, cargo, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--train', action='store_true', help='collect profiles only, never package training artifacts')
    for name in ('port', 'project', 'graph', 'disk', 'output'):
        parser.add_argument(name, type=lambda path: Path(path).resolve())
    main(**vars(parser.parse_args()))
