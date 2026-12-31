"""Exercise operations scripts with fake npm/RCON; no world or model access."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]


class StudyGuards(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / 'scripts').mkdir()
        (self.root / 'ops').mkdir()
        (self.root / 'bin').mkdir()
        for name in ['run-swarm.sh', 'launch-context.sh', 'swarm-health.sh', 'ops-state.sh', 'backup-world.sh', 'ops-mode.sh']:
            source = ROOT / 'scripts' / name
            if source.exists():
                shutil.copy2(source, self.root / 'scripts' / name)
        self.state('live')
        (self.root / 'tracked.txt').write_text('initial\n')
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        subprocess.run(['git', 'config', 'user.email', 'fixture@example.invalid'], cwd=self.root, check=True)
        subprocess.run(['git', 'config', 'user.name', 'Fixture'], cwd=self.root, check=True)
        subprocess.run(['git', 'add', '.'], cwd=self.root, check=True)
        subprocess.run(['git', 'commit', '-qm', 'fixture'], cwd=self.root, check=True)
        self.env = dict(os.environ, PATH=str(self.root / 'bin') + ':' + os.environ['PATH'], RESTART_CAP='3', COOLDOWN_S='0')
        self.fake('npm', 'echo launch >> launches; exit 143')

    def fake(self, name, code):
        target = self.root / 'bin' / name
        target.write_text('#!/bin/bash\n' + code + '\n')
        target.chmod(0o755)

    def state(self, value, trial=None):
        (self.root / 'ops/state.json').write_text(json.dumps({'mode': value, 'trial': trial}))

    def run_script(self, name, *args):
        return subprocess.run(['bash', str(self.root / 'scripts' / name), *args], cwd=self.root, env=self.env, capture_output=True, text=True, timeout=10)

    def test_missing_malformed_or_unknown_state_never_launches(self):
        for content in [None, '{', '{"mode":"typo"}', '{}', '{"mode":null}', '{"mode":"maintenance"}\n{"mode":"live"}']:
            with self.subTest(content=content):
                path = self.root / 'ops/state.json'
                if content is None:
                    path.unlink(missing_ok=True)
                else:
                    path.write_text(content)
                result = self.run_script('run-swarm.sh')
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / 'launches').exists())

    def test_maintenance_and_deliberate_override(self):
        self.state('maintenance')
        self.assertEqual(self.run_script('run-swarm.sh').returncode, 0)
        self.assertFalse((self.root / 'launches').exists())
        self.env['FORCE_START'] = '1'
        self.assertEqual(self.run_script('run-swarm.sh').returncode, 0)
        self.assertEqual((self.root / 'launches').read_text(), 'launch\n')

    def test_maintenance_entered_during_cooldown_prevents_next_start(self):
        self.fake('npm', 'echo launch >> launches; exit 1')
        self.fake('sleep', "printf '%s' '{\"mode\":\"maintenance\"}' > ops/state.json")
        self.assertEqual(self.run_script('run-swarm.sh').returncode, 0)
        self.assertEqual((self.root / 'launches').read_text(), 'launch\n')

    def test_evaluation_entered_during_cooldown_requires_deliberate_launch(self):
        self.env['WORLD_SNAPSHOT_ID'] = 'a' * 64
        self.fake('npm', 'echo launch >> launches; exit 1')
        self.fake('sleep', """printf '%s' '{"mode":"evaluation","trial":"trial-a"}' > ops/state.json""")
        result = self.run_script('run-swarm.sh')
        self.assertEqual((self.root / 'launches').read_text(), 'launch\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('refusing automatic', result.stdout)

    def test_launch_exports_commit_clean_diff_and_leaves_unknown_fields_empty(self):
        self.env['DATASET_TRIAL_ID'] = 'stale-trial'
        self.env['DATASET_WORLD_SNAPSHOT_ID'] = 'b' * 64
        self.fake('npm', 'env | sort > launch-env; exit 143')
        result = self.run_script('run-swarm.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        env = dict(line.split('=', 1) for line in (self.root / 'launch-env').read_text().splitlines() if '=' in line)
        commit = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()
        self.assertEqual(env['DATASET_GIT_COMMIT'], commit)
        self.assertEqual(env['DATASET_DIRTY_DIFF_HASH'], hashlib.sha256(b'').hexdigest())
        self.assertEqual(env['DATASET_OPERATION_MODE'], 'live')
        self.assertNotIn('DATASET_TRIAL_ID', env)
        self.assertNotIn('DATASET_WORLD_SNAPSHOT_ID', env)
        manifest = json.loads(env['SWARM_LAUNCH_CONTEXT_JSON'])
        self.assertEqual(manifest['git_commit'], commit)
        self.assertEqual(manifest['runtime_command'], ['npm', 'start'])

    def test_tracked_dirty_hash_is_recaptured_for_each_restart(self):
        self.fake('npm', '''
count=$(wc -l < launches 2>/dev/null || echo 0)
printf '%s\n' "$DATASET_DIRTY_DIFF_HASH" >> hashes
echo launch >> launches
if [[ "$count" == "0" ]]; then printf 'changed\n' > tracked.txt; exit 1; fi
exit 143
''')
        result = self.run_script('run-swarm.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        hashes = (self.root / 'hashes').read_text().splitlines()
        self.assertEqual(hashes[0], hashlib.sha256(b'').hexdigest())
        expected = subprocess.run(['git', 'diff', '--binary', 'HEAD', '--', '.'], cwd=self.root, check=True, capture_output=True).stdout
        self.assertEqual(hashes[1], hashlib.sha256(expected).hexdigest())
        self.assertNotEqual(hashes[0], hashes[1])

    def test_evaluation_requires_trial_and_sha256_world_snapshot_before_launch(self):
        for trial, snapshot in [(None, 'a' * 64), ('trial-a', None), ('trial-a', 'snapshot-label')]:
            with self.subTest(trial=trial, snapshot=snapshot):
                (self.root / 'launches').unlink(missing_ok=True)
                self.state('evaluation', trial)
                if snapshot is None:
                    self.env.pop('WORLD_SNAPSHOT_ID', None)
                else:
                    self.env['WORLD_SNAPSHOT_ID'] = snapshot
                result = self.run_script('run-swarm.sh')
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / 'launches').exists())

    def test_evaluation_exit_never_automatically_restarts_trial(self):
        self.state('evaluation', 'trial-a')
        self.env['WORLD_SNAPSHOT_ID'] = 'a' * 64
        self.fake('npm', 'echo launch >> launches; env | sort > launch-env; exit 1')
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'launches').read_text(), 'launch\n')
        env = dict(line.split('=', 1) for line in (self.root / 'launch-env').read_text().splitlines() if '=' in line)
        self.assertEqual(env['DATASET_TRIAL_ID'], 'trial-a')
        self.assertEqual(env['DATASET_WORLD_SNAPSHOT_ID'], 'a' * 64)

    def test_duplicate_state_keys_and_untracked_evaluation_source_fail_closed(self):
        (self.root / 'ops/state.json').write_text('{"mode":"live","mode":"evaluation","trial":"trial-a"}')
        self.env['WORLD_SNAPSHOT_ID'] = 'a' * 64
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

        self.state('evaluation', 'trial-a')
        (self.root / 'src').mkdir()
        (self.root / 'src/untracked.ts').write_text('export {}\n')
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

    def test_special_or_oversized_runtime_source_fails_without_launch(self):
        (self.root / 'src').mkdir()
        os.mkfifo(self.root / 'src/runtime.pipe')
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

        (self.root / 'src/runtime.pipe').unlink()
        with (self.root / 'src/oversized.ts').open('wb') as handle:
            handle.truncate(64 * 1024 * 1024 + 1)
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

    def test_nested_tracked_source_launches_live_but_ignored_source_blocks_evaluation(self):
        (self.root / 'src/bot').mkdir(parents=True)
        (self.root / 'src/bot/file.ts').write_text('export {}\n')
        (self.root / 'skills/generated').mkdir(parents=True)
        (self.root / '.gitignore').write_text('skills/generated/\n')
        subprocess.run(['git', 'add', '.gitignore', 'src/bot/file.ts'], cwd=self.root, check=True)
        subprocess.run(['git', 'commit', '-qm', 'nested fixture'], cwd=self.root, check=True)
        (self.root / 'skills/generated/runtime.ts').write_text('export {}\n')

        result = self.run_script('run-swarm.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / 'launches').read_text(), 'launch\n')

        (self.root / 'launches').unlink()
        self.state('evaluation', 'trial-a')
        self.env['WORLD_SNAPSHOT_ID'] = 'a' * 64
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

    def test_oversized_state_and_invalid_trial_identifiers_fail_closed(self):
        (self.root / 'ops/state.json').write_text('{"mode":"live","padding":"' + 'x' * (64 * 1024) + '"}')
        result = self.run_script('run-swarm.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'launches').exists())

        for trial in ['contains space', '../escape', 'x' * 129]:
            with self.subTest(trial=trial):
                self.state('evaluation', trial)
                self.env['WORLD_SNAPSHOT_ID'] = 'a' * 64
                result = self.run_script('run-swarm.sh')
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / 'launches').exists())

    def test_invalid_mode_health_is_reported_as_invalid(self):
        (self.root / 'ops/state.json').write_text('{')
        result = self.run_script('swarm-health.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('OPS_MODE=invalid', result.stdout)
        self.assertIn('ops_state_invalid', result.stdout)

    def test_health_cannot_claim_healthy_when_socket_probe_fails(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 60;;
  *etime*) echo 00:01:00;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'echo "ss: permission denied" >&2; exit 1')
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('socket_probe_unavailable', result.stdout)
        self.assertIn('BOTS_CONNECTED=unavailable', result.stdout)
        self.assertNotIn('ALERTS=none', result.stdout)

    def test_health_never_uses_startup_grace_when_worker_uptime_is_unknown(self):
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'echo "State Recv-Q Send-Q Local Peer Process"')
        for probe in ['exit 1', 'exit 0', 'echo unknown', 'echo 08',
                      'echo 999999999999999999999999999999']:
            with self.subTest(probe=probe):
                self.fake('ps', f'''
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) {probe};;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
''')
                result = self.run_script('swarm-health.sh')
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('ALERTS=worker_uptime_unavailable', result.stdout)
                self.assertNotIn('BOTS_STILL_CONNECTING=', result.stdout)
                self.assertNotIn('ALERTS=none', result.stdout)

    def test_health_nonregular_stdout_does_not_stall_or_claim_healthy(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 60;;
  *etime*) echo 00:01:00;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('ss', 'echo "State Recv-Q Send-Q Local Peer Process"')
        for kind in ('fifo', 'directory', 'file'):
            with self.subTest(kind=kind):
                log = self.root / kind
                if kind == 'fifo':
                    os.mkfifo(log)
                elif kind == 'directory':
                    log.mkdir()
                else:
                    log.write_text('[Heap] used=3100MB\n[Brain] Result: ok\n')
                self.fake('readlink', f'echo "{log}"')
                result = subprocess.run(
                    ['timeout', '2', 'bash', str(self.root / 'scripts/swarm-health.sh')],
                    cwd=self.root, env=self.env, capture_output=True, text=True, timeout=5)
                if kind == 'file':
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn('CYCLES=1', result.stdout)
                    self.assertIn('heap_near_limit_3100mb', result.stdout)
                    log.unlink()
                else:
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn('CYCLES=unavailable', result.stdout)
                    self.assertIn('worker_log_not_regular', result.stdout)
                    log.rmdir() if kind == 'directory' else log.unlink()

    def test_health_counts_only_exact_worker_pid_and_minecraft_port(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 600;;
  *etime*) echo 00:10:00;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', """
echo 'ESTAB 0 0 127.0.0.1:40000 127.0.0.1:25565 users:(("node",pid=1,fd=12))'
for i in 10 11 12 13; do
  echo "ESTAB 0 0 127.0.0.1:40000 127.0.0.1:25565 users:((node,pid=$i,fd=12))"
done
echo 'ESTAB 0 0 127.0.0.1:40000 127.0.0.1:2556 users:((node,pid=1,fd=25565))'
echo 'SYN-SENT 0 0 127.0.0.1:40000 127.0.0.1:25565 users:((node,pid=1,fd=13))'
echo 'ESTAB 0 0 127.0.0.1:40000 150.171.1.1:443 users:((node,pid=1,fd=14))'
echo 'ESTAB 0 0 127.0.0.1:40000 150.171.1.1:443 users:((node,pid=10,fd=14))'
""")
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('BOTS_CONNECTED=1', result.stdout)
        self.assertIn('MS_SOCKETS=1', result.stdout)
        self.assertIn('bots_disconnected_1_of_5', result.stdout)

    def test_health_preserves_last_good_session_on_bad_snapshot(self):
        # Read-only synthetic process/socket metadata; no Minecraft or model.
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 800;;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'for i in 1 2 3 4 5; do echo "ESTAB 0 0 localhost:40000 localhost:25565 users:(node,pid=1)"; done')
        self.env['TMPDIR'] = str(self.root)
        sessions = self.root / 'logs/sessions'
        sessions.mkdir(parents=True)
        session = sessions / 'test.json'
        good = {'perBot': {'Atlas': {'actions': 8, 'successes': 6,
                                   'deaths': 1, 'deposits': 2, 'itemsDeposited': 9}},
                'milestones': []}
        session.write_text(json.dumps(good))
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('ACTION_SUCCESS_PCT=75', result.stdout)
        state = self.root / 'swarm-health-prev.txt'
        before = state.read_bytes()
        for invalid in ['{', '{}', '{"perBot":null}', '{"perBot":{"Atlas":{"deaths":-1}}}',
                        '{"perBot":{"Atlas":{"actions":true}}}',
                        '{"perBot":{"Atlas,Other":{"actions":8}}}',
                        '{"perBot":{"Atlas":{"actions":1000000000001}}}',
                        '{"perBot":{"Atlas":{"deaths":9,"deaths":0}}}',
                        '{"perBot":null,"perBot":{}}',
                        '{"perBot":{},"milestones":[NaN]}']:
            with self.subTest(invalid=invalid):
                session.write_text(invalid)
                result = self.run_script('swarm-health.sh')
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('session_stats_invalid', result.stdout)
                self.assertNotIn('ALERTS=none', result.stdout)
                self.assertEqual(state.read_bytes(), before)
        # A matching path may be a link or a FIFO rather than a scoreboard.
        session.unlink()
        elsewhere = self.root / 'unrelated.json'
        elsewhere.write_text(json.dumps(good))
        session.symlink_to(elsewhere)
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_stats_invalid', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        session.unlink()
        os.mkfifo(session)
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_stats_invalid', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        session.unlink()
        session.mkdir()
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_stats_invalid', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        session.rmdir()
        # A corrupted oversized snapshot is rejected before allocation.
        with session.open('wb') as handle:
            handle.truncate(16 * 1024 * 1024 + 1)
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_stats_invalid', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        session.write_text(json.dumps(good))
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('DELTA_ACTIONS=0 DELTA_DEPOSITS=0 DELTA_DEATHS=0', result.stdout)

    def test_health_preserves_baseline_on_regressed_same_session_counters(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 800;;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'for i in 1 2 3 4 5; do echo "ESTAB 0 0 localhost:40000 localhost:25565 users:(node,pid=1)"; done')
        self.env['TMPDIR'] = str(self.root)
        sessions = self.root / 'logs/sessions'
        sessions.mkdir(parents=True)
        session = sessions / 'test.json'
        self.fake('date', 'echo 10000')
        original = {
            'Atlas': {'actions': 80, 'successes': 60, 'deaths': 4,
                      'deposits': 6, 'itemsDeposited': 40},
            'Flora': {'actions': 20, 'successes': 10, 'deaths': 1,
                      'deposits': 2, 'itemsDeposited': 20},
        }

        def write_bots(bots, path=session):
            path.write_text(json.dumps({'perBot': bots, 'milestones': []}))

        write_bots(original)
        self.assertEqual(self.run_script('swarm-health.sh').returncode, 0)
        cache = self.root / 'swarm-health-prev.txt'
        before = cache.read_bytes()
        self.fake('date', 'echo 10300')
        for field in ('actions', 'deaths', 'deposits', 'itemsDeposited'):
            with self.subTest(field=field):
                changed = {bot: stats.copy() for bot, stats in original.items()}
                changed['Atlas'][field] -= 1
                write_bots(changed)
                result = self.run_script('swarm-health.sh')
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('session_counters_regressed', result.stdout)
                self.assertNotIn('DELTA_ACTIONS=', result.stdout)
                self.assertEqual(cache.read_bytes(), before)
        # Totals can increase even when a single bot's death history regresses.
        for remove in (False, True):
            with self.subTest(remove=remove):
                changed = {bot: stats.copy() for bot, stats in original.items()}
                changed['Atlas']['deaths'] += 8
                if remove:
                    changed['Atlas']['actions'] += 30
                    changed['Atlas']['deposits'] += 3
                    changed['Atlas']['itemsDeposited'] += 30
                    del changed['Flora']
                else:
                    changed['Flora']['deaths'] = 0
                write_bots(changed)
                result = self.run_script('swarm-health.sh')
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('session_counters_regressed', result.stdout)
                self.assertEqual(cache.read_bytes(), before)
        # A later valid snapshot compares with the original, not a bad sample.
        self.fake('date', 'echo 13600')
        changed = {bot: stats.copy() for bot, stats in original.items()}
        changed['Atlas']['actions'] += 20
        changed['Mason'] = {'actions': 0, 'successes': 0, 'deaths': 0,
                            'deposits': 0, 'itemsDeposited': 0}
        self.fake('node', '''
[[ "$4" == 'Atlas:4,Flora:1' && "$5" == 'Atlas:4,Flora:1,Mason:0' && "$6" == 3600 ]] || exit 2
echo 'WORST_BOT_DEATHS_PER_HR=Atlas:0'
''')
        write_bots(changed)
        recovered = self.run_script('swarm-health.sh')
        self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
        self.assertIn('DELTA_ACTIONS=20 DELTA_DEPOSITS=0 DELTA_DEATHS=0', recovered.stdout)
        # A genuinely new session is permitted to begin with zero counters.
        session.unlink()
        write_bots({}, sessions / 'new.json')
        restarted = self.run_script('swarm-health.sh')
        self.assertEqual(restarted.returncode, 0, restarted.stdout + restarted.stderr)
        self.assertNotIn('DELTA_ACTIONS=', restarted.stdout)
        self.assertIn('PREV_SESSION="new"', cache.read_text())

    def test_health_rejects_malformed_previous_sample_and_recovers(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 800;;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'for i in 1 2 3 4 5; do echo "ESTAB 0 0 localhost:40000 localhost:25565 users:(node,pid=1)"; done')
        self.env['TMPDIR'] = str(self.root)
        sessions = self.root / 'logs/sessions'
        sessions.mkdir(parents=True)
        (sessions / 'test.json').write_text('{"perBot":{"Atlas":{"actions":8,"deaths":1}}}')
        self.assertEqual(self.run_script('swarm-health.sh').returncode, 0)
        state = self.root / 'swarm-health-prev.txt'
        valid = state.read_text()
        for invalid in [
            valid + 'UNEXPECTED="value"\n',
            valid.replace('PREV_ACTIONS="8"', 'PREV_ACTIONS="08"'),
            valid + 'PREV_ACTIONS="999"\n',
            valid.replace('PREV_SESSION="test"\n', ''),
        ]:
            with self.subTest(invalid=invalid):
                state.write_text(invalid)
                result = self.run_script('swarm-health.sh')
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('session_sample_invalid', result.stdout)
                self.assertNotIn('DELTA_ACTIONS=', result.stdout)
                recovered = self.run_script('swarm-health.sh')
                self.assertEqual(recovered.returncode, 0, recovered.stdout + recovered.stderr)
                self.assertIn('DELTA_ACTIONS=0 DELTA_DEPOSITS=0 DELTA_DEATHS=0', recovered.stdout)

        # Non-regular cache paths are rejected without reading their target
        # or waiting on a FIFO. A fresh regular sample replaces the entry.
        target = self.root / 'unrelated.txt'
        target.write_text('leave this untouched')
        state.unlink()
        state.symlink_to(target)
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_sample_invalid', result.stdout)
        self.assertEqual(target.read_text(), 'leave this untouched')
        self.assertFalse(state.is_symlink())
        state.unlink()
        os.mkfifo(state)
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('session_sample_invalid', result.stdout)
        self.assertTrue(state.is_file())
        self.assertEqual(self.run_script('swarm-health.sh').returncode, 0)

    def test_health_reports_failed_per_bot_probe_and_retries_window(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 800;;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'for i in 1 2 3 4 5; do echo "ESTAB 0 0 localhost:40000 localhost:25565 users:(node,pid=1)"; done')
        self.env['TMPDIR'] = str(self.root)
        sessions = self.root / 'logs/sessions'
        sessions.mkdir(parents=True)
        session = sessions / 'test.json'
        session.write_text('{"perBot":{"Atlas":{"actions":10,"deaths":1}}}')
        self.fake('date', 'echo 10000')
        self.assertEqual(self.run_script('swarm-health.sh').returncode, 0)
        state = self.root / 'swarm-health-prev.txt'
        before = state.read_bytes()
        session.write_text('{"perBot":{"Atlas":{"actions":20,"deaths":6,"itemsDeposited":60}}}')
        self.fake('date', 'echo 13600')
        self.fake('node', 'echo "missing tsx" >&2; exit 1')
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('bot_death_rate_probe_unavailable', result.stdout)
        self.assertIn('WORST_BOT_DEATHS_PER_HR=unavailable', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        self.fake('node', """
[[ "$4" == 'Atlas:1' && "$5" == 'Atlas:6' && "$6" == 3600 ]] || exit 2
echo 'WORST_BOT_DEATHS_PER_HR=Atlas:5'
echo 'ALERT=one_bot_dying_Atlas_5_per_hr_over_4'
""")
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('one_bot_dying_Atlas_5_per_hr_over_4', result.stdout)
        self.assertIn('PREV_DEATHS="6"', state.read_text())

    def test_health_reports_failed_previous_sample_replacement(self):
        self.fake('ps', """
case "$*" in
  '-eo pid,args') echo '1 node tsx/dist/loader.mjs src/index.ts';;
  *etimes*) echo 800;;
  *etime*) echo 00:13:20;;
  *pcpu*) echo 1;;
esac
""")
        self.fake('pgrep', 'exit 0')
        self.fake('readlink', 'exit 1')
        self.fake('ss', 'for i in 1 2 3 4 5; do echo "ESTAB 0 0 localhost:40000 localhost:25565 users:(node,pid=1)"; done')
        self.env['TMPDIR'] = str(self.root)
        sessions = self.root / 'logs/sessions'
        sessions.mkdir(parents=True)
        (sessions / 'test.json').write_text('{"perBot":{}}')
        first = self.run_script('swarm-health.sh')
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        state = self.root / 'swarm-health-prev.txt'
        before = state.read_bytes()
        self.fake('mv', 'exit 1')
        result = self.run_script('swarm-health.sh')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('ALERTS=session_sample_write_failed', result.stdout)
        self.assertEqual(state.read_bytes(), before)
        self.assertEqual(list(self.root.glob('swarm-health-prev.txt.*')), [])

    def test_failed_state_write_preserves_previous_mode(self):
        before = (self.root / 'ops/state.json').read_bytes()
        self.fake('jq', 'exit 9')
        result = self.run_script('ops-state.sh', 'enter-maintenance', 'test')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / 'ops/state.json').read_bytes(), before)
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_state_transition_and_ledger(self):
        result = self.run_script('ops-state.sh', 'enter-evaluation', 'trial-one', 'fixture')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((self.root / 'ops/state.json').read_text())['trial'], 'trial-one')
        ledger = json.loads((self.root / 'ops/interventions.jsonl').read_text())
        self.assertEqual(ledger['study_mode'], 'evaluation')

    def test_invalid_status_and_log_fail_without_ledger_write(self):
        (self.root / 'ops/state.json').write_text('{')
        self.assertNotEqual(self.run_script('ops-state.sh', 'status').returncode, 0)
        self.assertNotEqual(self.run_script('ops-state.sh', 'log', 'infra', 'probe').returncode, 0)
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_actor_identity_is_preserved_in_state_and_ledger(self):
        self.env['OPS_BY'] = 'Codex reviewer'
        for args in [('enter-maintenance', 'fixture'), ('exit-maintenance',), ('enter-evaluation', 'trial', 'fixture'), ('log', 'infra', 'fixture'), ('exit-evaluation',)]:
            result = self.run_script('ops-state.sh', *args)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads((self.root / 'ops/state.json').read_text())['by'], 'Codex reviewer')
        ledger = [json.loads(line) for line in (self.root / 'ops/interventions.jsonl').read_text().splitlines()]
        self.assertTrue(all(row['by'] == 'Codex reviewer' for row in ledger))

    def test_ambiguous_state_is_rejected_by_operational_readers(self):
        state = self.root / 'ops/state.json'
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        for raw in ['{"mode":"maintenance","mode":"live"}',
                    '{"mode":"live","trial":"a","trial":"b"}',
                    '{"mode":"live","trial":"contains space"}',
                    '{"mode":"live","padding":NaN}',
                    '{"mode":"live","padding":"' + 'x' * 65536 + '"}',
                    '{"mode":"evaluation","trial":null}']:
            with self.subTest(raw=raw[:100]):
                state.write_text(raw)
                self.assertNotEqual(self.run_script('run-swarm.sh').returncode, 0)
                health = self.run_script('swarm-health.sh')
                self.assertNotEqual(health.returncode, 0)
                self.assertIn('OPS_MODE=invalid', health.stdout)
                self.assertNotEqual(self.run_script('ops-state.sh', 'status').returncode, 0)
                self.assertNotEqual(self.run_script('backup-world.sh').returncode, 0)
                self.assertFalse((self.root / 'rcon-calls').exists())
                self.assertFalse((self.root / 'backups').exists())

    def test_invalid_state_cannot_be_logged_or_replaced(self):
        state = self.root / 'ops/state.json'
        raw = '{"mode":"evaluation","trial":"a","trial":"b"}'
        for args in [('log', 'infra', 'fixture'), ('exit-evaluation',),
                     ('enter-maintenance', 'fixture'), ('exit-maintenance',),
                     ('enter-evaluation', 'new-trial')]:
            with self.subTest(args=args):
                state.write_text(raw)
                self.assertNotEqual(self.run_script('ops-state.sh', *args).returncode, 0)
                self.assertEqual(state.read_text(), raw)
                self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_invalid_transition_preserves_active_trial_and_ledger(self):
        self.assertEqual(self.run_script('ops-state.sh', 'enter-evaluation', 'original').returncode, 0)
        state = self.root / 'ops/state.json'
        ledger = self.root / 'ops/interventions.jsonl'
        before = state.read_bytes(), ledger.read_bytes()
        for args in [('enter-maintenance', 'mistake'), ('exit-maintenance',),
                     ('enter-evaluation', 'replacement')]:
            with self.subTest(args=args):
                state.write_bytes(before[0])
                ledger.write_bytes(before[1])
                result = self.run_script('ops-state.sh', *args)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('evaluation', result.stderr)
                self.assertEqual((state.read_bytes(), ledger.read_bytes()), before)
        self.assertEqual(self.run_script('ops-state.sh', 'exit-evaluation').returncode, 0)
        logs = [json.loads(line) for line in ledger.read_text().splitlines()]
        self.assertEqual([item['trial'] for item in logs], ['original', 'original'])

    def test_failed_transition_ledger_does_not_publish_new_mode(self):
        ledger = self.root / 'ops/interventions.jsonl'
        state = self.root / 'ops/state.json'
        # An unavailable ledger must not unfreeze a trial, enable restarts
        # after maintenance, or silently start an unaudited evaluation.
        ledger.mkdir()
        for mode, trial, args in [
            ('evaluation', 'original', ('exit-evaluation',)),
            ('maintenance', None, ('exit-maintenance',)),
            ('live', None, ('enter-evaluation', 'new-trial')),
            ('live', None, ('enter-maintenance', 'planned')),
        ]:
            with self.subTest(args=args):
                self.state(mode, trial)
                before = state.read_bytes()
                result = self.run_script('ops-state.sh', *args)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(state.read_bytes(), before)
                self.assertTrue(ledger.is_dir())
                self.assertFalse(list((self.root / 'ops').glob('.state.*')))

    def test_ledger_rejects_incomplete_tail_and_symlinks(self):
        ledger = self.root / 'ops/interventions.jsonl'
        state = self.root / 'ops/state.json'
        self.state('evaluation', 'original')
        before = state.read_bytes()
        target = self.root / 'unrelated.txt'
        target.write_bytes(b'{}\n')
        for kind in ['partial', 'symlink', 'fifo']:
            with self.subTest(kind=kind):
                self.state('evaluation', 'original')
                ledger.unlink(missing_ok=True)
                if kind == 'partial':
                    ledger.write_bytes(b'{"incomplete":')
                elif kind == 'symlink':
                    ledger.symlink_to(target)
                else:
                    os.mkfifo(ledger)
                existing = ledger.read_bytes() if kind != 'fifo' else None
                for args in [('exit-evaluation',), ('log', 'infra', 'fixture')]:
                    result = self.run_script('ops-state.sh', *args)
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(state.read_bytes(), before)
                    if kind != 'fifo':
                        self.assertEqual(ledger.read_bytes(), existing)
                    else:
                        self.assertTrue(ledger.is_fifo())
                self.assertEqual(target.read_bytes(), b'{}\n')

    def test_failed_ledger_producer_preserves_state_and_existing_ledger(self):
        self.assertEqual(self.run_script('ops-state.sh', 'enter-evaluation', 'original').returncode, 0)
        state = self.root / 'ops/state.json'
        ledger = self.root / 'ops/interventions.jsonl'
        before = state.read_bytes(), ledger.read_bytes()
        real_jq = shutil.which('jq')
        self.fake('jq', f"""
if [[ "$1" == "-nc" ]]; then exit 18; fi
exec {real_jq} "$@"
""")
        result = self.run_script('ops-state.sh', 'exit-evaluation')
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((state.read_bytes(), ledger.read_bytes()), before)
        self.assertFalse(list((self.root / 'ops').glob('.state.*')))

    def test_failed_state_publication_reports_ledger_reconciliation(self):
        self.assertEqual(self.run_script('ops-state.sh', 'enter-evaluation', 'original').returncode, 0)
        state = self.root / 'ops/state.json'
        ledger = self.root / 'ops/interventions.jsonl'
        before = state.read_bytes()
        self.fake('mv', 'exit 19')
        result = self.run_script('ops-state.sh', 'exit-evaluation')
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('reconcile before retrying', result.stderr)
        self.assertEqual(state.read_bytes(), before)
        rows = [json.loads(line) for line in ledger.read_text().splitlines()]
        self.assertEqual([row['trial_validity'] for row in rows], ['trial start', 'trial end'])
        self.assertFalse(list((self.root / 'ops').glob('.state.*')))

    def test_competing_evaluation_starts_cannot_erase_first_trial(self):
        # Delay the first jq producer after the transition check, making a
        # second invocation overlap the check/write window predictably.
        real_jq = shutil.which('jq')
        self.assertIsNotNone(real_jq)
        self.fake('jq', f'''
if [[ "$1" == "-n" && "$*" == *first-trial* ]]; then
  touch first-producer
  sleep 1
fi
exec {real_jq} "$@"
''')
        first = subprocess.Popen(
            ['bash', str(self.root / 'scripts/ops-state.sh'), 'enter-evaluation', 'first-trial'],
            cwd=self.root, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            deadline = time.monotonic() + 5
            while not (self.root / 'first-producer').exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue((self.root / 'first-producer').exists())
            second = self.run_script('ops-state.sh', 'enter-evaluation', 'second-trial')
            out, err = first.communicate(timeout=10)
            self.assertEqual(first.returncode, 0, out + err)
            self.assertNotEqual(second.returncode, 0, second.stdout + second.stderr)
            state = json.loads((self.root / 'ops/state.json').read_text())
            ledger = [json.loads(line) for line in (self.root / 'ops/interventions.jsonl').read_text().splitlines()]
            self.assertEqual(state['trial'], 'first-trial')
            self.assertEqual([row['trial'] for row in ledger], ['first-trial'])
        finally:
            if first.poll() is None:
                first.kill()
                first.communicate()

    def test_exit_requires_matching_current_mode(self):
        state = self.root / 'ops/state.json'
        ledger = self.root / 'ops/interventions.jsonl'
        for mode, action in [('live', 'exit-evaluation'), ('live', 'exit-maintenance'),
                             ('maintenance', 'exit-evaluation')]:
            with self.subTest(mode=mode, action=action):
                self.state(mode)
                before = state.read_bytes()
                result = self.run_script('ops-state.sh', action)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(mode, result.stderr)
                self.assertEqual(state.read_bytes(), before)
                self.assertFalse(ledger.exists())

    def test_invalid_trial_cannot_be_written_by_enter_evaluation(self):
        state = self.root / 'ops/state.json'
        before = state.read_bytes()
        for trial in ['contains space', '../escape', 'x' * 129]:
            with self.subTest(trial=trial):
                self.assertNotEqual(self.run_script('ops-state.sh', 'enter-evaluation', trial).returncode, 0)
                self.assertEqual(state.read_bytes(), before)
                self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_symlink_or_fifo_state_cannot_be_read(self):
        state = self.root / 'ops/state.json'
        target = self.root / 'target.json'
        target.write_bytes(state.read_bytes())
        state.unlink()
        state.symlink_to(target)
        self.assertNotEqual(self.run_script('ops-state.sh', 'status').returncode, 0)
        state.unlink()
        os.mkfifo(state)
        self.assertNotEqual(self.run_script('ops-state.sh', 'status').returncode, 0)

    def test_valid_status_log_and_exit_use_trial_context(self):
        self.state('evaluation', 'trial-valid')
        result = self.run_script('ops-state.sh', 'status')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('OPS_MODE=evaluation', result.stdout)
        self.assertIn('trial-valid', result.stdout)
        self.assertEqual(self.run_script('ops-state.sh', 'log', 'infra', 'fixture').returncode, 0)
        self.assertEqual(self.run_script('ops-state.sh', 'exit-evaluation').returncode, 0)
        logs = [json.loads(line) for line in (self.root / 'ops/interventions.jsonl').read_text().splitlines()]
        self.assertEqual([(item['study_mode'], item['trial']) for item in logs],
                         [('evaluation', 'trial-valid'), ('live', 'trial-valid')])

    @unittest.skipUnless(shutil.which('zstd'), 'requires zstd for archive verification')
    def test_valid_evaluation_backup_records_archive_and_mode(self):
        self.state('evaluation', 'trial-valid')
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        # Emulate a mode change while an archive is being created. Provenance
        # must remain the single snapshot captured at backup start.
        self.fake('sleep', """printf '%s\n' '{"mode":"live","trial":null}' > ops/state.json""")
        server = self.root / 'server'
        for dimension in ['ai-world', 'ai-world_nether', 'ai-world_the_end']:
            folder = server / dimension
            folder.mkdir(parents=True)
            (folder / 'level.dat').write_text(dimension)
            (folder / 'session.lock').write_text('lock')
        for name in ['server.properties', 'usercache.json', 'ops.json', 'whitelist.json']:
            (server / name).write_text('fixture')
        (self.root / 'backups').mkdir()
        manifest = self.root / 'backups/MANIFEST.tsv'
        previous = 'earlier\tarchive\t123\thash\tcommit\tlabel/live\n'
        manifest.write_text(previous)
        result = self.run_script('backup-world.sh', 'fixture')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(manifest.read_text().startswith(previous))
        fields = manifest.read_text().splitlines()[1].split(chr(9))
        self.assertEqual(len(fields), 6)
        archive = self.root / 'backups' / fields[1]
        self.assertEqual(int(fields[2]), archive.stat().st_size)
        self.assertEqual(fields[3], hashlib.sha256(archive.read_bytes()).hexdigest())
        self.assertEqual(fields[-1], 'fixture/evaluation')
        self.assertEqual((archive.parent / (archive.name + '.sha256')).read_text(),
                         f'{fields[3]}  {archive.name}\n')
        self.assertEqual(sorted(path.name for path in archive.parent.iterdir()),
                         sorted(['MANIFEST.tsv', archive.name, archive.name + '.sha256']))
        contents = subprocess.run(['tar', '--zstd', '-tf', str(archive)],
                                  capture_output=True, text=True, check=True).stdout
        self.assertNotIn('session.lock', contents)
        for dimension in ['ai-world', 'ai-world_nether', 'ai-world_the_end']:
            self.assertIn(dimension + '/level.dat', contents)
        ledger = json.loads((self.root / 'ops/interventions.jsonl').read_text())
        self.assertEqual(ledger['study_mode'], 'evaluation')
        self.assertEqual(ledger['trial'], 'trial-valid')
        self.assertEqual(json.loads((self.root / 'ops/state.json').read_text())['mode'], 'live')
        self.assertEqual(ledger['sha256'], fields[3])
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())

    @unittest.skipUnless(shutil.which('zstd'), 'requires zstd for archive verification')
    def test_backup_with_incomplete_ledger_preserves_archive_and_reports_failure(self):
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        self.fake('sleep', 'exit 0')
        server = self.root / 'server'
        for dimension in ['ai-world', 'ai-world_nether', 'ai-world_the_end']:
            folder = server / dimension
            folder.mkdir(parents=True)
            (folder / 'level.dat').write_text(dimension)
        for name in ['server.properties', 'usercache.json', 'ops.json', 'whitelist.json']:
            (server / name).write_text('fixture')
        ledger = self.root / 'ops/interventions.jsonl'
        ledger.write_bytes(b'{"incomplete":')
        result = self.run_script('backup-world.sh', 'fixture')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Verified archive published', result.stderr)
        self.assertNotIn('[backup] ok', result.stdout)
        self.assertEqual(ledger.read_bytes(), b'{"incomplete":')
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())
        archives = list((self.root / 'backups').glob('world-*.tar.zst'))
        self.assertEqual(len(archives), 1)
        subprocess.run(['zstd', '-tq', str(archives[0])], check=True)

    def test_invalid_backup_label_does_not_corrupt_manifest_or_pause_autosave(self):
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        for label in ['multiple\tcolumns', 'multiple\nrows', 'carriage\rreturn']:
            with self.subTest(label=label):
                result = self.run_script('backup-world.sh', label)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Invalid backup label', result.stderr)
                self.assertFalse((self.root / 'rcon-calls').exists())

    def test_incomplete_backup_manifest_refused_before_autosave_pause(self):
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        backups = self.root / 'backups'
        backups.mkdir()
        manifest = backups / 'MANIFEST.tsv'
        manifest.write_bytes(b'partial record')
        result = self.run_script('backup-world.sh', 'fixture')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('incomplete final record', result.stderr)
        self.assertFalse((self.root / 'rcon-calls').exists())
        self.assertEqual(manifest.read_bytes(), b'partial record')

    def test_backup_manifest_late_interruption_preserves_verified_archive(self):
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        self.fake('sleep', 'exit 0')
        self.fake('tar', 'echo fixture')
        self.fake('zstd', """
if [[ "$1" == "-t" ]]; then
  printf 'partial record' > backups/MANIFEST.tsv
  exit 0
fi
while [[ "$1" != "-o" ]]; do shift; done; shift; cat > "$1"
""")
        result = self.run_script('backup-world.sh', 'fixture')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Verified archive published', result.stderr)
        self.assertIn('manifest append failed', result.stderr)
        self.assertNotIn('[backup] ok', result.stdout)
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())
        self.assertEqual((self.root / 'backups/MANIFEST.tsv').read_bytes(), b'partial record')
        archives = list((self.root / 'backups').glob('world-*.tar.zst'))
        self.assertEqual(len(archives), 1)
        self.assertTrue((archives[0].parent / (archives[0].name + '.sha256')).exists())
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_invalid_backup_mode_fails_before_rcon_or_backup_creation(self):
        (self.root / 'ops/state.json').write_text('{')
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'rcon-calls').exists())
        self.assertFalse((self.root / 'backups').exists())

    def test_overlapping_backup_never_touches_autosave(self):
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        backups = self.root / 'backups'
        backups.mkdir()
        fd = os.open(backups, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.run_script('backup-world.sh')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('backup already running', result.stderr)
            self.assertFalse((self.root / 'rcon-calls').exists())
            self.assertEqual(list(backups.iterdir()), [])
        finally:
            os.close(fd)

    def test_existing_backup_timestamp_never_touches_autosave_or_archive(self):
        self.fake('node', 'echo invoked >> rcon-calls; exit 7')
        self.fake('date', 'echo 20260101T000000Z')
        backups = self.root / 'backups'
        backups.mkdir()
        archive = backups / 'world-20260101T000000Z.tar.zst'
        archive.write_bytes(b'previous backup')
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('backup destination already exists', result.stderr)
        self.assertFalse((self.root / 'rcon-calls').exists())
        self.assertEqual(archive.read_bytes(), b'previous backup')
        self.assertEqual(list(backups.iterdir()), [archive])

    def test_failed_archive_validation_never_publishes_or_logs_a_backup(self):
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        self.fake('sleep', 'exit 0')
        self.fake('tar', 'echo fixture')
        self.fake('zstd', 'if [[ "$1" == "-t" ]]; then exit 9; fi; while [[ "$1" != "-o" ]]; do shift; done; shift; cat > "$1"')
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list((self.root / 'backups').iterdir()), [])
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())

    @unittest.skipUnless(shutil.which('zstd'), 'requires zstd')
    def test_failed_tar_cannot_publish_a_plausibly_valid_compressed_archive(self):
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        self.fake('sleep', 'exit 0')
        # zstd successfully finishes its stream even though tar returned an
        # error. The pipeline must not publish that incomplete archive.
        self.fake('tar', 'echo partial; exit 7')
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list((self.root / 'backups').iterdir()), [])
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())

    def test_late_backup_destination_collision_does_not_overwrite_existing_file(self):
        self.fake('node', 'echo "$*" >> rcon-calls; exit 0')
        self.fake('sleep', 'exit 0')
        self.fake('date', 'echo 20260101T000000Z')
        self.fake('tar', 'echo fixture')
        self.fake('zstd', """
if [[ "$1" == "-t" ]]; then
  # Emulate another program publishing a backup after our preflight.
  printf 'existing backup' > backups/world-20260101T000000Z.tar.zst
  exit 0
fi
while [[ "$1" != "-o" ]]; do shift; done; shift; cat > "$1"
""")
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        backups = self.root / 'backups'
        archive = backups / 'world-20260101T000000Z.tar.zst'
        self.assertEqual(archive.read_bytes(), b'existing backup')
        self.assertEqual(list(backups.iterdir()), [archive])
        self.assertFalse((self.root / 'ops/interventions.jsonl').exists())

    def test_failed_flush_still_restores_autosave(self):
        self.fake('node', 'echo "$*" >> rcon-calls; if [[ "$*" == *save-off* ]]; then exit 7; fi')
        result = self.run_script('backup-world.sh')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('save-on', (self.root / 'rcon-calls').read_text())


if __name__ == '__main__':
    unittest.main()
