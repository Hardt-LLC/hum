import hashlib
import io
import tarfile
import tempfile
import unittest
from pathlib import Path

import mac
import pack


class PublisherTests(unittest.TestCase):
    def test_mac_tree_matches_installer_for_mixed_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            proof = Path(tmp) / 'proof'
            proof.write_bytes(b'x' * (128 * 1024 + 1))
            entries = {'plan.json': b'', 'external/z': b'x',
                       'external/a-thing': b'x', 'external/a/file': proof}
            self.assertEqual(mac.tree_digest(entries),
                             '1f03af49fae0af9286defbe1bf830e6865c5452e3971e4323b21c15cca889ad2')

    def test_library_manifest_covers_nested_files_in_path_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            lib = root / 'lib/hum'
            (lib / 'src').mkdir(parents=True)
            (lib / 'src/main.rt').write_bytes(b'b')
            (lib / 'BUILD.bazel').write_bytes(b'a')
            expected = ''.join(f'{hashlib.sha256(data).hexdigest()}  lib/hum/{name}\n'
                               for data, name in [(b'a', 'BUILD.bazel'), (b'b', 'src/main.rt')])
            self.assertEqual(pack.library_manifest(root), expected.encode())

    def test_artifact_symlink_cannot_export_other_workspace_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            lib = base / 'outputs'
            lib.mkdir()
            artifact = lib / 'hum.typing'
            artifact.symlink_to(base / 'app.verdict')
            (base / 'app.verdict').write_bytes(b'not a library')
            with self.assertRaises(ValueError):
                list(pack.leaves('hum.typing', artifact, (lib,), tree=False))

    def test_raw_tar_is_stable_and_only_the_compiler_is_executable(self):
        with tempfile.TemporaryDirectory() as tmp:
            blob = Path(tmp) / 'blob'
            blob.write_bytes(b'compiler')
            out = io.BytesIO()
            pack.write_tar({pack.COMPILER: blob, 'plan.json': b'[]'}, out)
            before = out.getvalue()
            blob.chmod(0o751)
            out = io.BytesIO()
            pack.write_tar({'plan.json': b'[]', pack.COMPILER: blob}, out)
            self.assertEqual(out.getvalue(), before)
            self.assertEqual(len(before) % 512, 0)
            out.seek(0)
            with tarfile.open(fileobj=out, mode='r:') as tar:
                self.assertEqual(tar.getnames(), sorted([pack.COMPILER, 'plan.json']))
                self.assertEqual(tar.getmember(pack.COMPILER).mode, 0o755)
                self.assertEqual(tar.getmember('plan.json').mode, 0o644)
                self.assertEqual(tar.extractfile(pack.COMPILER).read(), b'compiler')

    def test_tree_keeps_logical_names_and_resolves_allowed_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'checked').mkdir()
            (root / 'proof').write_bytes(b'checked')
            (root / 'checked/unit').symlink_to('../proof')
            self.assertEqual(list(pack.leaves('cache', root / 'checked', (root,), tree=True)),
                             [('cache/unit', root.resolve() / 'proof')])


if __name__ == '__main__':
    unittest.main()
