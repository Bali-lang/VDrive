"""Check the exact diagnostic artifact against the published 0.2.4 payload."""
import hashlib
import importlib.util
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ControlsDiagnostic(unittest.TestCase):
    def test_release_guard_module_overlay_and_fail_before_restart(self):
        nodes = [Path(os.environ['NODE8']), Path(os.environ['NODE22'])]
        spec = importlib.util.spec_from_file_location('controls_diag_builder', ROOT / 'tools/build_controls_diag.py')
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        with tempfile.TemporaryDirectory(prefix='yamusic-controls-diag-') as directory:
            temporary = Path(directory)
            artifact = temporary / 'diagnostic.tgz'
            expected = builder.build(artifact)
            second = temporary / 'same.tgz'
            builder.build(second)
            self.assertEqual(artifact.read_bytes(), second.read_bytes(), 'diagnostic artifact is reproducible')
            release, diagnostic = temporary / 'release', temporary / 'diagnostic'
            release.mkdir()
            diagnostic.mkdir()
            with tarfile.open(ROOT / 'dist/maga-yamusic-d@0.2.4.tgz') as archive:
                for member in archive.getmembers():
                    if member.isfile() and member.name.startswith('files/') and member.name.endswith('.js'):
                        file = release / member.name[len('files/'):]
                        file.parent.mkdir(parents=True, exist_ok=True)
                        file.write_bytes(archive.extractfile(member).read())
            with tarfile.open(artifact) as archive:
                for name in ('controls_diag.js', 'enable.sh'):
                    (diagnostic / name).write_bytes(archive.extractfile(name).read())
            script = diagnostic / 'controls_diag.js'
            subprocess.run(['sh', '-n', str(diagnostic / 'enable.sh')], check=True)
            for node in nodes:
                result = subprocess.run([str(node), str(script), '--check', str(release)], text=True, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('no daemon or SOME/IP proxy started', result.stdout)
                self.assertFalse((release / 'state').exists())
                for name, digest in expected.items():
                    self.assertEqual(hashlib.sha256((release / name).read_bytes()).hexdigest(), digest)
            shim = temporary / 'node'
            shim.write_text('#!/bin/sh\nexec "' + str(nodes[0]) + '" "$@" "' + str(release) + '"\n')
            shim.chmod(0o755)
            manager = temporary / 'systemctl'
            manager.write_text('''#!/bin/sh
printf '%s\\n' "$*" >> "$YM_TEST_CALLS"
case "$1" in
  daemon-reload|restart) exit 0 ;;
  --no-pager)
    case " $* " in
      *" -p StandardOutput "*) printf 'StandardOutput=journal\\nStandardError=journal\\n' ;;
      *) printf 'ActiveState=active\\nSubState=running\\nMainPID=100\\n' ;;
    esac ;;
  *) exit 2 ;;
esac
''')
            manager.chmod(0o755)
            calls = temporary / 'calls'
            runtime = temporary / 'runtime'
            command = (diagnostic / 'enable.sh').read_text().replace('/usr/bin/node', str(shim)).replace(
                '/run/systemd/system/maga-yamusic-d.service.d', str(runtime))
            installer = diagnostic / 'test-enable.sh'
            installer.write_text(command)
            env = dict(os.environ, PATH=str(temporary) + ':' + os.environ['PATH'], YM_TEST_CALLS=str(calls))
            result = subprocess.run(['sh', str(installer)], env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('restart maga-yamusic-d.service', calls.read_text())
            self.assertIn(str(script), (runtime / 'zzzz-yamusic-controls-diag.conf').read_text())
            (release / 'audio.js').write_text('throw new Error("changed installed release");\n')
            for node in nodes:
                result = subprocess.run([str(node), str(script), '--check', str(release)], text=True, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('does not match release 0.2.4', result.stderr)
            calls.unlink()
            result = subprocess.run(['sh', str(installer)], env=env, text=True, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(calls.exists(), 'failed compatibility check must not reload or restart the service')


if __name__ == '__main__':
    unittest.main()
