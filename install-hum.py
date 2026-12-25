#!/usr/bin/env python3
"""Install the pinned Hum project generator without running downloaded code."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import sys
import tarfile
import tempfile
from urllib.request import build_opener, HTTPRedirectHandler

VERSION = 'v0.1.0-alpha.32'
URL = 'https://github.com/Hardt-LLC/hum/releases/download/' + VERSION + '/hum-cli.tar.gz'
MIB = 1024 * 1024


class HTTPSRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith('https://'):
            raise ValueError('Refusing a non-HTTPS release redirect.')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def verify(source, dest, expected):
    digest = hashlib.sha256()
    while True:
        chunk = source.read(65536)
        if not chunk:
            break
        if dest.tell() + len(chunk) > 16 * MIB:
            raise ValueError('CLI archive exceeds 16 MiB.')
        digest.update(chunk)
        dest.write(chunk)
    if digest.hexdigest() != expected.lower():
        raise ValueError('CLI archive checksum mismatch. Nothing installed.')
    dest.seek(0)


def install_directory(home, path):
    # Only create directories under the home directory; never follow a prefix symlink.
    current = home
    for name in (None, *path.relative_to(home).parts):
        if name is not None:
            current = current / name
            current.mkdir(mode=0o700, exist_ok=True)
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError(f'Expected a real directory: {current}')
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError(f'Unsafe directory ownership or write permissions: {current}')
    return current


def unpack(source, directory):
    # Read only regular files. Ignore archive permissions, ownership and timestamps.
    total = 0
    with tarfile.open(fileobj=source, mode='r|gz') as tar:
        for count, entry in enumerate(tar, 1):
            parts = entry.name.split('/')
            if not all(re.fullmatch(r'[A-Za-z0-9_.-]+', p) and p not in ('.', '..') for p in parts):
                raise ValueError('Invalid archive path.')
            if entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or entry.issparse():
                raise ValueError('Expected a regular file in the CLI archive.')
            total += entry.size
            if entry.size < 0 or total > 32 * MIB or count > 512:
                raise ValueError('CLI archive exceeds extraction limits.')
            target = directory.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(entry) as src, target.open('xb') as dest:
                shutil.copyfileobj(src, dest)
    for path in ('hum', 'host/new.mjs', 'host/generate.mjs', 'host/generate-admin.mjs', 'host/admin.css',
                 'host/generate-query.mjs', 'host/generate-desk.mjs', 'host/doctor.mjs', 'package-lock.json',
                 'host/native.files', 'host/new-native.sh', 'host/native.sh', 'host/native-ci.yml',
                 'host/generate-native.sh', 'host/models.sh', 'host/models/src/main.rt', 'host/accounts.sh', 'host/owners.sh',
                 'host/models/src/schema.rt', 'host/generate-native/admin.rt.in', 'host/generate-native/desk.rt.in',
                 'lib/hum/src/native/control.rt', 'lib/hum_selection/src/lib.rt',
                 'host/hosted.files', 'host/starters.json', 'deploy/sqlite/Dockerfile'):
        if not (directory / path).is_file():
            raise ValueError(f'Incomplete CLI archive: missing {path}')
    (directory / 'hum').chmod(0o700)


def install(args):
    home = Path.home()
    prefix = args.prefix.expanduser().absolute()
    if not home.is_absolute() or '..' in prefix.parts or (prefix != home and home not in prefix.parents):
        raise ValueError('Install prefix must be in your home directory.')
    # Canonicalize HOME once (e.g. /var on macOS), not any of its untrusted descendants.
    relative = prefix.relative_to(home)
    home = home.resolve(strict=True)
    prefix = home / relative
    with tempfile.TemporaryFile() as verified:
        source = args.archive.open('rb') if args.archive else build_opener(HTTPSRedirect()).open(URL, timeout=30)
        with source:
            verify(source, verified, args.sha256)
        if args.verify_only:
            with tempfile.TemporaryDirectory() as stage:
                unpack(verified, Path(stage))
            print(f'Verified Hum {VERSION} CLI archive. Nothing installed.')
            return
        command = install_directory(home, prefix / 'bin') / 'hum'
        if os.path.lexists(command):
            raise FileExistsError(f'Command already exists: {command}')
        payload = install_directory(home, prefix / 'share' / 'hum') / VERSION
        try:
            payload.mkdir(mode=0o700)
        except FileExistsError:
            raise FileExistsError(f'Install directory already exists: {payload}') from None
        try:
            unpack(verified, payload)
            # A global command never executes an app launcher from the current directory.
            launcher = payload / 'hum-cli'
            with launcher.open('x') as script:
                script.write(f'''#!/bin/sh
case "${{1:-}}" in
  new|generate|doctor|account) exec {shlex.quote(str(payload / 'hum'))} "$@" ;;
  --version) echo {VERSION} ;;
  --help|-h|'') echo 'Usage: hum new --list | hum new --native [--server|--api|--sql|--jobs|--triage|--relay|--oncall|--roster] [--ci] [--dry-run] <destination> | hum new [--server|--api|--sql|--jobs|--fieldnotes|--relay|--triage|--oncall] [--postgres] [--ci] [--dry-run] <destination> | hum generate resource <name> <field>:<text|integer|bool>... [--native] [--ci] [--dry-run] | hum generate models <name> <schema.json> [--native] [--admin] [--ci] [--dry-run] | hum generate models <name> <schema.json> [--native] --update [--previous old.json] [--check] [--plan-json] | hum generate models <name> <schema.json> [--native] --update [--previous old.json] --apply | hum account list FILE | hum account id USER FILE | hum account {{add|rotate|roles|remove}} USER FILE [--roles LIST] | hum doctor [--native] | hum --version' ;;
  *) echo 'Use hum new or hum generate to create a project, then run ./hum inside it.' >&2; exit 2 ;;
esac
''')
            launcher.chmod(0o700)
            command.symlink_to(launcher)  # A racing install cannot replace this name.
        except BaseException:
            shutil.rmtree(payload)
            raise
    print(f'Installed Hum {VERSION} at {command}')
    print(f'For this shell: export PATH={shlex.quote(str(command.parent))}:"$PATH"')
    print('Run hum new --native --server my-app, then cd my-app && ./hum dev. See hum new --list for other starters.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    checksum = parser.add_mutually_exclusive_group(required=True)
    checksum.add_argument('--sha256', help=f'trusted SHA-256 of the {VERSION} CLI archive')
    checksum.add_argument('--sha256-file', type=Path, help='trusted release checksum file for hum-cli.tar.gz')
    parser.add_argument('--verify-only', action='store_true', help='verify the digest and inspect archive contents without installing')
    parser.add_argument('--archive', type=Path, help='use a local hum-cli.tar.gz instead of downloading the release')
    parser.add_argument('--prefix', type=Path, default=Path.home() / '.local', help='user-owned prefix under HOME (default: ~/.local)')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.sha256_file:
            with args.sha256_file.open('rb') as source:
                record = re.fullmatch(rb'([0-9a-fA-F]{64}) [ *]hum-cli\.tar\.gz(?:\r?\n)?', source.read(128))
            if not record:
                parser.error('Expected a single SHA-256 record for hum-cli.tar.gz')
            args.sha256 = record[1].decode('ascii')
        elif not re.fullmatch(r'[0-9a-fA-F]{64}', args.sha256):
            parser.error('--sha256 requires exactly 64 hexadecimal digits')
        install(args)
    except (OSError, ValueError, EOFError, tarfile.TarError) as error:
        sys.exit(f'Could not install Hum: {error}')


if __name__ == '__main__':
    main()
