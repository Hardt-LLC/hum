"""Export the inputs of the pinned compiler actions, not their entire sandbox."""
import hashlib
import io
import json
import stat
import sys
import tarfile
from functools import lru_cache
from pathlib import Path

BIN = 'bazel-out/k8-fastbuild/bin/'
APP = BIN + 'app/'
COMPILER = BIN + 'external/rattle+/rattle'
# Primary outputs uniquely distinguish the desired actions from, e.g., the
# linked test theorem and the test executable, which share the test target.
STEPS = (
    ('//app:app', 'RattleBodies', 'bodies', 'app.rtb'),
    ('//app:app.tests', 'RattleTheorem', 'theorem', 'app.tests.theorem'),
    ('//app:app', 'RattleTheorem', 'theorem', 'app.theorem'),
    ('//app:app', 'RattleVerdict', 'verdict', 'app.verdict'),
)


def check_component(s):
    if not s or s in ('.', '..') or '/' in s or '\\' in s or not s.isprintable():
        raise ValueError('invalid kit path component')
    return s


def select_actions(graph):
    def index(key):
        return {row['id']: row for row in graph[key]}

    fragments = index('pathFragments')
    artifacts = index('artifacts')
    targets = index('targets')
    sets = index('depSetOfFiles')

    @lru_cache(None)
    def fragment(i):
        node = fragments[i]
        parent = fragment(node['parentId']) + '/' if node.get('parentId') else ''
        return parent + check_component(node['label'])

    def path(i):
        return fragment(artifacts[i]['pathFragmentId'])

    actions = {}
    for action in graph['actions']:
        label = targets[action['targetId']]['label']
        if label not in ('//app:app', '//app:app.tests') or 'primaryOutputId' not in action:
            continue
        key = (label, action['mnemonic'], path(action['primaryOutputId']))
        if key in actions:
            raise ValueError('ambiguous app action in aquery')
        actions[key] = action

    plan = []
    inputs = {}
    produced = set()
    for label, mnemonic, verb, filename in STEPS:
        output = APP + filename
        action = actions[label, mnemonic, output]
        argv = action['arguments']
        if (argv[:2] != [COMPILER, verb] or argv.count('--output') != 1
                or argv[argv.index('--output') + 1] != output
                or ('--tests' in argv) != (label == '//app:app.tests')
                or '-O3' in argv or '--unproved' in argv):
            raise ValueError(f'unexpected command line for {filename}')
        plan.append(argv)
        pending = list(action['inputDepSetIds'])
        visited = set()
        while pending:
            i = pending.pop()
            if i in visited:
                continue
            visited.add(i)
            group = sets[i]
            pending.extend(group.get('transitiveDepSetIds', ()))
            for j in group.get('directArtifactIds', ()):
                name = path(j)
                if name.startswith('app/src/') or name in produced:
                    continue  # Supplied on the source disk or made by a previous step.
                if name.startswith(('app/', APP)):
                    raise ValueError(f'unavailable app input for {filename}: {name}')
                inputs[name] = artifacts[j].get('isTreeArtifact', False)
        produced.update(path(i) for i in action['outputIds'])
    if COMPILER not in inputs:
        raise ValueError('compiler is not an action input')
    return plan, inputs


def leaves(name, path, roots, *, tree):
    """Follow Bazel's declared links without opening files outside trusted roots."""
    def walk(name, path, directories):
        resolved = path.resolve(strict=True)
        if not any(resolved.is_relative_to(root) for root in roots):
            raise ValueError(f'input resolves outside its allowed roots: {name}')
        mode = resolved.stat().st_mode
        if stat.S_ISREG(mode):
            yield name, resolved
        elif tree and stat.S_ISDIR(mode) and resolved not in directories:
            for child in resolved.iterdir():
                yield from walk(name + '/' + check_component(child.name), child, directories | {resolved})
        else:
            raise ValueError(f'not an exportable file or tree: {name}')

    yield from walk(name, path, frozenset())


def library_manifest(seed):
    lib = seed.resolve(strict=True) / 'lib/hum'
    rows = []
    for name, file in sorted(leaves('lib/hum', lib, (lib,), tree=True)):
        with file.open('rb') as src:
            rows.append(f'{hashlib.sha256(src.read()).hexdigest()}  {name}\n')
    if not rows:
        raise ValueError('empty Hum library')
    return ''.join(rows).encode('utf-8')


def kit_members(graph, execroot, seed):
    plan, inputs = select_actions(graph)
    # Scope both logical archive destinations and resolved filesystem reads.
    # In particular, antt sources are links out of rattle/ into its sibling.
    generated_repo = 'rattle++call_table+call_table'
    upstream = Path('/opt/rattle')
    base = execroot.parents[1]
    scopes = {
        'external/rattle+/': (upstream,),
        'external/' + generated_repo + '/': (base / 'external' / generated_repo,),
        BIN + 'external/rattle+/': (execroot / BIN / 'external/rattle+', upstream),
        BIN + 'lib/hum/': (execroot / BIN / 'lib/hum',),
        'lib/hum/': (seed / 'lib/hum',),
    }
    entries = {}
    for name, tree in inputs.items():
        roots = next((roots for prefix, roots in scopes.items() if name.startswith(prefix)), None)
        if roots is None:
            raise ValueError(f'unexpected input scope: {name}')
        entries.update(leaves(name, execroot / name, roots, tree=tree))
    for name, directory in [('upstream', Path('/opt/licenses/runtime/upstream')),
                            ('compiler', upstream / 'rattle/build/notices')]:
        entries.update(leaves('licenses/' + name, directory, (directory,), tree=True))
    entries.update(leaves('licenses/hum/LICENSE', seed / 'LICENSE', (seed / 'LICENSE',), tree=False))
    entries['library.sha256'] = library_manifest(seed)
    entries['plan.json'] = (json.dumps(plan, separators=(',', ':')) + '\n').encode('utf-8')
    return entries


def write_tar(entries, dest, executables=(COMPILER,)):
    # Explicit USTAR headers: no source timestamps, UID/GID, pax records,
    # hardlinks, or host-dependent mode bits. Do not buffer the kit in RAM.
    with tarfile.open(fileobj=dest, mode='w|', format=tarfile.USTAR_FORMAT,
                      bufsize=65536, copybufsize=65536) as archive:
        for name, data in sorted(entries.items()):
            header = tarfile.TarInfo(name)
            header.mode = 0o755 if name in executables else 0o644
            if isinstance(data, bytes):
                header.size = len(data)
                archive.addfile(header, io.BytesIO(data))
            else:
                header.size = data.stat().st_size
                with data.open('rb') as src:
                    archive.addfile(header, src)


if __name__ == '__main__':
    with open(sys.argv[1], 'rb') as src:
        graph = json.load(src)
    entries = kit_members(graph, Path(sys.argv[2]).resolve(strict=True), Path('/workspace'))
    write_tar(entries, sys.stdout.buffer)
