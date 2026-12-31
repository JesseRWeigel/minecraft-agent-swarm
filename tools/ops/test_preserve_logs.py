"""Exercise the log-preservation entrypoint without touching live logs."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class PreserveLogsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ('scripts', 'bin', 'source', 'logs/bot-runs'):
            (self.root / name).mkdir(parents=True)
        shutil.copy2(ROOT / 'scripts/preserve-logs.sh', self.root / 'scripts')
        self.env = dict(os.environ, PATH=str(self.root / 'bin') + ':' + os.environ['PATH'],
                        RUN_LOG_DIR=str(self.root / 'source'))
        self.saved = self.root / 'logs/bot-runs/bot-run-old.log'
        self.saved.write_bytes(b'previous evidence')

    def run_script(self, code):
        fake = self.root / 'bin/rsync'
        fake.write_text('#!/bin/bash\n' + code + '\n')
        fake.chmod(0o755)
        return subprocess.run(['bash', str(self.root / 'scripts/preserve-logs.sh')],
                              env=self.env, capture_output=True, text=True, timeout=10)

    def test_failed_transfer_is_not_reported_as_preserved(self):
        (self.root / 'source/bot-run-1.log').write_bytes(b'new evidence')
        result = self.run_script('echo transfer-failed >&2; exit 23')
        self.assertEqual(result.returncode, 23)
        self.assertNotIn('PRESERVED_RUN_LOGS=', result.stdout)
        self.assertIn('transfer-failed', result.stderr)
        self.assertEqual(self.saved.read_bytes(), b'previous evidence')

    def test_empty_source_is_explicit_and_existing_archive_preserved(self):
        result = self.run_script('exit 99')
        self.assertEqual(result.returncode, 0)
        self.assertIn('NO_RUN_LOGS', result.stdout)
        self.assertEqual(self.saved.read_bytes(), b'previous evidence')

    def test_success_passes_actual_source_and_preserves_existing_archive(self):
        (self.root / 'source/bot-run-1.log').write_bytes(b'new evidence')
        result = self.run_script('shift 2; cp -- "$@"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('PRESERVED_RUN_LOGS=2', result.stdout)
        self.assertEqual((self.root / 'logs/bot-runs/bot-run-1.log').read_bytes(), b'new evidence')
        self.assertEqual(self.saved.read_bytes(), b'previous evidence')

    def test_content_change_with_same_size_and_timestamp_is_transferred(self):
        source = self.root / 'source/bot-run-old.log'
        source.write_bytes(b'changed! evidence')
        self.assertEqual(len(source.read_bytes()), len(self.saved.read_bytes()))
        timestamp = 1700000000
        for path in (source, self.saved):
            os.utime(path, (timestamp, timestamp))
        # Model rsync's default size + mtime shortcut. The production
        # entrypoint must request checksum comparison even for equal metadata.
        result = self.run_script(
            'case "$1" in -tc|-ct) shift 2; cp -p -- "$@";; '
            '*) exit 0;; esac')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.saved.read_bytes(), source.read_bytes())

    def test_symlink_source_rejected_before_transfer(self):
        outside = self.root / 'outside.txt'
        outside.write_bytes(b'not a run log')
        (self.root / 'source/bot-run-1.log').symlink_to(outside)
        result = self.run_script('echo transfer-invoked; exit 0')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('transfer-invoked', result.stdout)
        self.assertNotIn('PRESERVED_RUN_LOGS=', result.stdout)
        self.assertIn('bot-run-1.log', result.stderr)
        self.assertEqual(self.saved.read_bytes(), b'previous evidence')

    def test_directory_and_fifo_sources_rejected_before_transfer(self):
        for kind in ('directory', 'fifo'):
            with self.subTest(kind=kind):
                invalid = self.root / 'source/bot-run-1.log'
                if kind == 'directory':
                    invalid.mkdir()
                else:
                    invalid = self.root / 'source/bot-run-2.log'
                    os.mkfifo(invalid)
                result = self.run_script('echo transfer-invoked; exit 0')
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('transfer-invoked', result.stdout)
                self.assertNotIn('PRESERVED_RUN_LOGS=', result.stdout)
                self.assertIn(invalid.name, result.stderr)
                self.assertEqual(self.saved.read_bytes(), b'previous evidence')
                if kind == 'directory':
                    invalid.rmdir()
                else:
                    invalid.unlink()

    @unittest.skipUnless(shutil.which('rsync') or os.environ.get('GITHUB_ACTIONS') == 'true',
                         'requires rsync')
    def test_real_rsync_preserves_bytes(self):
        evidence = b'new log\x00bytes\n'
        (self.root / 'source/bot-run-2.log').write_bytes(evidence)
        result = subprocess.run(['bash', str(self.root / 'scripts/preserve-logs.sh')],
                                env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('PRESERVED_RUN_LOGS=2', result.stdout)
        self.assertEqual((self.root / 'logs/bot-runs/bot-run-2.log').read_bytes(), evidence)
        self.assertEqual(self.saved.read_bytes(), b'previous evidence')

    @unittest.skipUnless(shutil.which('rsync') or os.environ.get('GITHUB_ACTIONS') == 'true',
                         'requires rsync')
    def test_real_rsync_updates_same_size_and_timestamp(self):
        source = self.root / 'source/bot-run-old.log'
        source.write_bytes(b'changed evidence!')
        self.saved.write_bytes(b'original evidence')
        self.assertEqual(source.stat().st_size, self.saved.stat().st_size)
        timestamp = 1700000000
        for path in (source, self.saved):
            os.utime(path, (timestamp, timestamp))
        result = subprocess.run(['bash', str(self.root / 'scripts/preserve-logs.sh')],
                                env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.saved.read_bytes(), source.read_bytes())
        self.assertEqual(self.saved.stat().st_mtime, timestamp)
