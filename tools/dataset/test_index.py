import gc
from unittest.mock import patch
import index
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import tracemalloc
import unittest
from index import build_index, load_manifest, sample_candidates
from run_export import export_run


def row(bot='Atlas', action='eat', result='Blocked: "eat" recently failed. Try something else.'):
    return {'bot': bot, 'timestamp': '2026-06-12T01:02:03Z', 'system': 'system', 'context': 'context', 'decision': {'thought': 'food', 'action': action, 'params': {}}, 'result': result, 'success': True}


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.archive = self.root / 'archive'
        self.archive.mkdir()
        self.source = self.archive / 'data.jsonl'
        self.manifest = self.archive / 'manifest.json'
        self.output = self.root / 'index.sqlite'

    def tearDown(self): self.tmp.cleanup()

    def fixture(self, data):
        self.source.write_bytes(data)
        item = {'source_relpath': 'logs/trajectories/session.jsonl', 'archive_relpath': 'data.jsonl', 'source_kind': 'trajectory_jsonl', 'sha256': hashlib.sha256(data).hexdigest(), 'captured_bytes': len(data), 'source_size_at_open': len(data), 'complete_line_cutoff': len(data), 'status': 'complete'}
        self.manifest.write_text(json.dumps({'schema_version': 1, 'complete': True, 'captured_at_utc': '2026-09-12T00:00:00Z', 'source_root': '/example', 'files': [item]}))

    def sample_db(self, rows):
        with sqlite3.connect(self.output) as db:
            db.execute('CREATE TABLE records(id,source_path,line_no,session_id,bot,timestamp,action,family,context_hash,action_key,revised_status)')
            db.executemany('INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?)', rows)

    def sample_row(self, i, family='food_resources'):
        return (f'id-{i}', 'session.jsonl', i + 1, f'session-{i}', f'bot-{i}',
                '2026-06-12T01:02:03Z', 'eat', family, f'context-{i}', f'action-{i}', 'unknown')

    def test_load_manifest_keeps_legacy_document_contract(self):
        self.fixture(json.dumps(row()).encode() + b'\n')

        loaded = load_manifest(self.manifest)

        self.assertIsInstance(loaded, dict)
        self.assertEqual(loaded['schema_version'], 1)
        self.assertIsInstance(loaded['files'], list)

    def test_reconciles_and_preserves_source(self):
        data = json.dumps(row()).encode() + b'\nnot-json\n{}\n\n'
        self.fixture(data)
        summary = build_index(self.manifest, self.output)
        self.assertEqual((summary['source_lines'], summary['records'], summary['excluded']), (4, 1, 3))
        with sqlite3.connect(self.output) as db:
            self.assertEqual(db.execute('select original_success,revised_status from records').fetchone(), (1, 'blocked'))
        self.assertEqual(self.source.read_bytes(), data)

    def test_corrupt_archive_does_not_finalize(self):
        self.fixture(json.dumps(row()).encode() + b'\n')
        self.source.write_bytes(b'corrupt\n')
        with self.assertRaises(ValueError): build_index(self.manifest, self.output)
        self.assertFalse(self.output.exists())

    def test_index_never_consumes_growth_beyond_manifest_boundary(self):
        for data, limit in [(b'{}\n', 400), (b'x' * 30, 10)]:
            with self.subTest(data=data, limit=limit):
                self.fixture(data)
                original = index.bounded_lines
                observed = []
                def growing(handle, *args, **kwargs):
                    with self.source.open('ab') as writer:
                        writer.write(b'new bytes\n')
                    yield from original(handle, *args, **kwargs)
                    observed.append(handle.tell())
                with patch.object(index, 'bounded_lines', growing):
                    with self.assertRaises(ValueError):
                        build_index(self.manifest, self.output, max_line_bytes=limit)
                self.assertEqual(observed, [len(data)])
                self.assertFalse(self.output.exists())

    def test_larger_source_rejected_before_processing(self):
        self.fixture(b'{}\n')
        with self.source.open('ab') as writer:
            writer.write(b'new bytes\n')
        with patch.object(index, 'bounded_lines', wraps=index.bounded_lines) as read:
            with self.assertRaises(ValueError):
                build_index(self.manifest, self.output)
        self.assertFalse(read.called)
        self.assertFalse(self.output.exists())

    def test_existing_output_not_replaced(self):
        self.fixture(json.dumps(row()).encode()+b'\n')
        self.output.write_bytes(b'preserve')
        with self.assertRaises(FileExistsError): build_index(self.manifest, self.output)
        self.assertEqual(self.output.read_bytes(), b'preserve')

    def test_traversal_rejected(self):
        self.fixture(b'')
        doc = json.loads(self.manifest.read_text()); doc['files'][0]['archive_relpath'] = '../escape'
        self.manifest.write_text(json.dumps(doc))
        with self.assertRaises(ValueError): build_index(self.manifest, self.output)

    def test_symlink_rejected(self):
        self.fixture(b'')
        other = self.root/'other'; other.write_bytes(b'')
        self.source.unlink(); self.source.symlink_to(other)
        with self.assertRaises(ValueError): build_index(self.manifest, self.output)

    def test_duplicate_manifest_path_rejected(self):
        self.fixture(b'')
        doc = json.loads(self.manifest.read_text()); doc['files'] *= 2
        self.manifest.write_text(json.dumps(doc))
        with self.assertRaises(ValueError): build_index(self.manifest, self.output)

    def test_oversize_is_one_exclusion(self):
        self.fixture(b'x'*500+b'\n'+json.dumps(row()).encode()+b'\n')
        summary=build_index(self.manifest,self.output,max_line_bytes=400)
        self.assertEqual((summary['source_lines'],summary['records'],summary['excluded']), (2,1,1))

    def test_ambiguous_json_is_excluded(self):
        duplicate=json.dumps(row()).replace('"success": true','"success": false, "success": true')
        overflow=json.dumps(row()).replace('"params": {}','"params": {"x": 1e999}')
        self.fixture((duplicate+'\n'+overflow+'\n').encode())
        summary=build_index(self.manifest,self.output)
        self.assertEqual(summary['exclusions_by_reason'],{'invalid_json':2})

    def test_build_cli_excludes_unencodable_text_without_losing_valid_rows(self):
        rows = [
            row(bot="Atlas"),
            row(bot="bad" + chr(0xd800)),
            row(action="bad" + chr(0xdfff)),
            row(bot="Flora \U0001f331"),
        ]
        data = b"".join(json.dumps(value).encode() + b"\n" for value in rows)
        self.fixture(data)
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("index.py")),
             "build", "--manifest", str(self.manifest), "--output", str(self.output)],
            capture_output=True, text=True, timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        self.assertEqual((summary["source_lines"], summary["records"], summary["excluded"]), (4, 2, 2))
        self.assertEqual(summary["exclusions_by_reason"], {"invalid_schema": 2})
        with sqlite3.connect(self.output) as db:
            self.assertEqual(db.execute("SELECT bot FROM records ORDER BY line_no").fetchall(),
                             [("Atlas",), ("Flora \U0001f331",)])
        self.assertEqual(self.source.read_bytes(), data)

    def test_output_inside_archive_rejected(self):
        self.fixture(b'')
        with self.assertRaises(ValueError):build_index(self.manifest,self.archive/'new.sqlite')

    def test_stable_ids_and_sampling(self):
        self.fixture(b''.join(json.dumps({**row(bot=b),'context':'role '+b}).encode()+b'\n' for b in ['Atlas','Flora','Mason']))
        build_index(self.manifest, self.output)
        other=self.root/'other.sqlite'; build_index(self.manifest,other)
        a=sample_candidates(self.output,2,'fixed'); b=sample_candidates(other,2,'fixed')
        self.assertEqual(a,b)
        self.assertEqual(len(a),2)
        self.assertTrue(all(x['quality']=='observed' and x['split']=='development_candidate' for x in a))

    def sample_command(self, output):
        return [sys.executable, str(Path(__file__).with_name('index.py')),
                'sample', '--index', str(self.output), '--output', str(output),
                '--seed', 'fixed']

    @unittest.skipUnless(sys.platform.startswith('linux'), 'uses Linux file size limits')
    def test_sample_cli_interrupted_write_leaves_no_queue_and_can_retry(self):
        self.sample_db([self.sample_row(1)])
        queue = self.root / 'queue.json'
        before = set(self.root.iterdir())
        command = self.sample_command(queue)
        limiter = (
            'import os,resource,signal,sys; '
            'signal.signal(signal.SIGXFSZ,signal.SIG_IGN); '
            'resource.setrlimit(resource.RLIMIT_FSIZE,(128,128)); '
            'os.execv(sys.executable,sys.argv[1:])'
        )
        failed = subprocess.run([sys.executable, '-c', limiter, *command],
                                capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn('File too large', failed.stderr)
        self.assertEqual(set(self.root.iterdir()), before)

        completed = subprocess.run(command, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(completed.stdout)['candidates'], 1)
        self.assertEqual(json.loads(queue.read_text()), {
            'schema_version': 1, 'seed': 'fixed',
            'candidates': sample_candidates(self.output, 300, 'fixed'),
        })

    def test_sample_cli_preserves_existing_queue(self):
        self.sample_db([self.sample_row(1)])
        queue = self.root / 'queue.json'
        queue.write_bytes(b'keep the previous queue')
        before = set(self.root.iterdir())
        failed = subprocess.run(self.sample_command(queue), capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(failed.stdout, '')
        self.assertEqual(queue.read_bytes(), b'keep the previous queue')
        self.assertEqual(set(self.root.iterdir()), before)

    def test_sampler_collapses_exact_input_action_outcome_repeats(self):
        data=json.dumps(row()).encode()+b'\n'
        self.fixture(data*5)
        build_index(self.manifest,self.output)
        self.assertEqual(len(sample_candidates(self.output,5,'fixed')),1)

    def test_boolean_source_size_at_open_is_rejected(self):
        self.fixture(json.dumps(row()).encode()+b'\n')
        doc = json.loads(self.manifest.read_text())
        doc['files'][0]['source_size_at_open'] = True
        self.manifest.write_text(json.dumps(doc))
        with self.assertRaises(ValueError):
            build_index(self.manifest, self.output)

    def test_boolean_trajectory_cutoff_is_rejected(self):
        self.fixture(b'')
        doc = json.loads(self.manifest.read_text())
        doc['files'][0]['complete_line_cutoff'] = False
        self.manifest.write_text(json.dumps(doc))
        with self.assertRaises(ValueError):
            build_index(self.manifest, self.output)

    def test_context_hash_keeps_distinct_system_context_pairs(self):
        first = {**row(), 'system': 'a\n', 'context': 'b'}
        second = {**row(), 'system': 'a', 'context': '\nb'}
        self.fixture(json.dumps(first).encode()+b'\n'+json.dumps(second).encode()+b'\n')
        build_index(self.manifest, self.output)
        self.assertEqual(len(sample_candidates(self.output, 10, 'fixed')), 2)

    def test_lone_surrogate_context_is_hashed_without_aborting_index(self):
        record = {**row(), 'context': '\ud800'}
        self.fixture(json.dumps(record).encode()+b'\n')
        summary = build_index(self.manifest, self.output)
        self.assertEqual(summary['records'], 1)

    def test_boolean_schema_version_is_rejected(self):
        self.fixture(json.dumps(row()).encode()+b'\n')
        doc = json.loads(self.manifest.read_text())
        doc['schema_version'] = True
        self.manifest.write_text(json.dumps(doc))
        with self.assertRaises(ValueError):
            build_index(self.manifest, self.output)

    def sharded_run_export(self):
        event_root = self.root / 'prospective'
        payload_root = event_root / 'payloads'
        payload_root.mkdir(parents=True)
        payload = b'{"stage":"observation"}\n'
        payload_hash = hashlib.sha256(payload).hexdigest()
        payload_path = payload_root / payload_hash[:2] / f'{payload_hash}.json'
        payload_path.parent.mkdir()
        payload_path.write_bytes(payload)
        event = {
            'schemaVersion': 1, 'eventId': 'event-a', 'runId': 'run-a',
            'episodeId': 'run-a:Atlas', 'botId': 'Atlas', 'sequence': 1,
            'actionId': None, 'requestId': None, 'occurredAt': '2026-09-12T00:00:00Z',
            'monotonicMs': 1, 'kind': 'observation', 'payloadRef': f'sha256:{payload_hash}',
        }
        event_file = event_root / 'events' / 'run-a.jsonl'
        event_file.parent.mkdir()
        event_file.write_text(json.dumps(event) + '\n', encoding='utf-8')
        export_root = self.root / 'run-export'
        export_run(event_file=event_file, payload_root=payload_root, output_root=export_root,
                   run_id='run-a', scope='closed_run', closure_kind='operator_assertion',
                   closure_reference='test-ledger:1', asserted_by='test-operator', max_shard_bytes=1024)

        return export_root / 'manifest.json'

    def test_sharded_run_export_is_verified_and_catalogued_without_indexing_event_rows(self):
        manifest = self.sharded_run_export()
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name('index.py')),
             'build', '--manifest', str(manifest), '--output', str(self.output)],
            capture_output=True, text=True, timeout=20, check=True,
        )
        summary = json.loads(result.stdout)

        self.assertEqual(summary['manifest_schema_version'], 2)
        self.assertEqual(summary['records'], 0)
        self.assertEqual(summary['prospective_event_rows_indexed'], 0)
        self.assertEqual(summary['index_scope'], 'legacy_trajectory_rows_only')
        with sqlite3.connect(self.output) as database:
            kinds = {row[0] for row in database.execute('select kind from sources')}
        self.assertEqual(kinds, {'event_jsonl', 'event_payload', 'export_audit'})

    def test_build_cli_refuses_unreconciled_v2_event_and_audit_totals(self):
        manifest = self.sharded_run_export()
        original = json.loads(manifest.read_text())
        for kind in ('event_count', 'audit_count'):
            with self.subTest(kind=kind):
                document = json.loads(json.dumps(original))
                if kind == 'event_count':
                    document['totals']['events'] += 1
                else:
                    document['totals']['audit_findings'] += 1
                    document['audit']['findings'] += 1
                    document['audit']['by_kind']['duplicate_event_id'] = 1
                manifest.write_text(json.dumps(document))
                output = self.root / f'{kind}.sqlite'
                result = subprocess.run(
                    [sys.executable, str(Path(__file__).with_name('index.py')),
                     'build', '--manifest', str(manifest), '--output', str(output)],
                    capture_output=True, text=True, timeout=20,
                )
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout, '')
                self.assertIn('do not reconcile', result.stderr)
                self.assertFalse(output.exists())
                self.assertFalse(list(self.root.glob('.dataset-index-*')))
                self.assertEqual(json.loads(manifest.read_text()), document)

    def test_sampler_represents_all_families_before_repeating_one(self):
        families = ['navigation', 'food_resources', 'shared_resources',
                    'inventory_crafting', 'multi_step', 'other_recovery']
        rows = [self.sample_row(i, family) for i, family in enumerate(families)]
        rows.extend(self.sample_row(100 + i, 'food_resources') for i in range(12))
        self.sample_db(rows)
        selected = sample_candidates(self.output, len(families), 'fixed')
        self.assertEqual(selected, sample_candidates(self.output, len(families), 'fixed'))
        self.assertEqual({item['family'] for item in selected}, set(families))

    def test_sampler_limit_has_a_fixed_upper_bound(self):
        self.sample_db([])
        with self.assertRaises(ValueError):
            sample_candidates(self.output, 10_001, 'fixed')

    def test_sampler_python_memory_is_bounded_by_limit(self):
        self.sample_db(self.sample_row(i) for i in range(10_000))
        gc.collect()
        tracemalloc.start()
        selected = sample_candidates(self.output, 1, 'fixed')
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        self.assertEqual(len(selected), 1)
        self.assertLess(peak, 3_000_000)

if __name__ == '__main__': unittest.main()
