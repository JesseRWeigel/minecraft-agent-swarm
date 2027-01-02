import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from manifest import ManifestError, ManifestReader, scan_events, verify_manifest, _verify_file, _audit_counts


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class ManifestTests(unittest.TestCase):
    def file_entry(self, relpath: str, data: bytes, kind: str = "event_payload"):
        return {
            "source_relpath": relpath,
            "archive_relpath": relpath,
            "sha256": digest(data),
            "source_size_at_open": len(data),
            "captured_bytes": len(data),
            "complete_line_cutoff": None,
            "status": "complete",
            "source_kind": kind,
        }

    def write_v2(self, root: Path, entries, *, copy_complete=True):
        shard_dir = root / "manifests"
        shard_dir.mkdir(parents=True)
        shard_path = shard_dir / "manifest-000001.jsonl"
        shard_bytes = b"".join(
            json.dumps(entry, sort_keys=True, separators=(",", ":")).encode() + b"\n" for entry in entries
        )
        shard_path.write_bytes(shard_bytes)
        payload_count = sum(entry["source_kind"] == "event_payload" for entry in entries)
        event_count = sum(entry["source_kind"] == "event_jsonl" for entry in entries)
        doc = {
            "schema_version": 2,
            "manifest_kind": "run_export",
            "created_at_utc": "2026-09-12T00:00:00Z",
            "run_id": "run-a",
            "scope": "closed_run",
            "run_closed": True,
            "censored": False,
            "closure": {
                "kind": "operator_assertion",
                "reference": "ops/interventions.jsonl:1",
                "asserted_by": "test-operator",
            },
            "copy_complete": copy_complete,
            "episode_complete": False,
            "episode_completion_basis": "not_independently_verified",
            "audit": {"findings": 0, "by_kind": {}},
            "storage": {
                "total_bytes": 1_000_000,
                "free_bytes": 900_000,
                "total_inodes": 10_000,
                "free_inodes": 9_000,
                "fragment_bytes": 4096,
                "required_bytes_preflight": 0,
                "required_inodes_preflight": 0,
                "reserve_bytes": 0,
                "reserve_inodes": 0,
            },
            "totals": {
                "files": len(entries),
                "captured_bytes": sum(item["captured_bytes"] for item in entries),
                "shards": 1,
                "events": max(event_count, payload_count),
                "episodes": min(1, max(event_count, payload_count)),
                "referenced_payloads": payload_count,
                "copied_payloads": payload_count,
                "audit_findings": 0,
            },
            "shards": [
                {
                    "archive_relpath": "manifests/manifest-000001.jsonl",
                    "sha256": digest(shard_bytes),
                    "bytes": len(shard_bytes),
                    "file_count": len(entries),
                    "captured_bytes": sum(item["captured_bytes"] for item in entries),
                }
            ],
        }
        manifest_path = root / "manifest.json"
        manifest_path.write_text(json.dumps(doc), encoding="utf-8")
        return manifest_path

    def test_verify_rejects_root_replaced_between_stat_and_open(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "manifest.json"
            path.write_text(json.dumps({
                "schema_version": 1,
                "captured_at_utc": "2026-09-12T00:00:00Z",
                "source_root": "/private/source",
                "complete": True,
                "files": [],
            }), encoding="utf-8")
            self.assertEqual(verify_manifest(path)["files"], 0)
            replacement = root / "replacement.json"
            replacement.write_bytes(path.read_bytes())
            original = root / "original.json"
            real_open = os.open

            def raced_open(target, flags, *args, **kwargs):
                if target == path:
                    path.rename(original)
                    replacement.rename(path)
                    descriptor = real_open(target, flags, *args, **kwargs)
                    path.rename(replacement)
                    original.rename(path)
                    return descriptor
                return real_open(target, flags, *args, **kwargs)

            with patch("manifest.os.open", side_effect=raced_open):
                with self.assertRaisesRegex(ManifestError, "manifest changed"):
                    verify_manifest(path)

    def test_event_scan_never_chases_a_growing_stream(self):
        original_fdopen = os.fdopen
        for original in (b"{}\n", b"x" * 30):
            with self.subTest(original=original), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "events.jsonl"
                path.write_bytes(original)
                seen = []

                class AppendingReader:
                    def __init__(self, handle):
                        self.handle = handle

                    def __enter__(self):
                        return self

                    def __exit__(self, *args):
                        self.handle.close()

                    def fileno(self):
                        return self.handle.fileno()

                    def readline(self, size):
                        line = self.handle.readline(size)
                        seen.append(len(line))
                        if len(seen) == 1:
                            with path.open("ab") as writer:
                                writer.write(b"appended event\n")
                        return line

                with patch("manifest.MAX_EVENT_LINE_BYTES", 8), patch(
                    "manifest.os.fdopen", side_effect=lambda fd, mode: AppendingReader(original_fdopen(fd, mode))
                ):
                    with self.assertRaisesRegex(ManifestError, "event source changed"):
                        scan_events(path, "run-a", lambda *args, **kwargs: None, lambda *args: None)
                self.assertEqual(sum(seen), len(original))
                self.assertEqual(path.read_bytes(), original + b"appended event\n")

    def test_manifest_shard_and_archive_verifier_do_not_chase_appends(self):
        original_fdopen = os.fdopen
        for kind in ("shard", "payload", "audit"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                if kind == "shard":
                    entry = self.file_entry("files/payload.json", b"{}")
                    manifest_path = self.write_v2(root, [entry])
                    reader = ManifestReader(manifest_path)
                    path = root / "manifests" / "manifest-000001.jsonl"
                    original = path.read_bytes()
                    operation = lambda: list(reader.iter_files())
                elif kind == "payload":
                    path = root / "payload.json"
                    original = b"payload"
                    entry = self.file_entry("payload.json", original)
                    path.write_bytes(original)
                    operation = lambda: _verify_file(path, entry)
                else:
                    path = root / "audit.jsonl"
                    original = b'{"finding_id":1,"kind":"malformed_event","detail":{}}\n'
                    entry = self.file_entry("audit.jsonl", original, "export_audit")
                    path.write_bytes(original)
                    operation = lambda: _audit_counts(path, entry, None)
                seen = []

                class AppendingReader:
                    def __init__(self, handle):
                        self.handle = handle
                    def __enter__(self):
                        return self
                    def __exit__(self, *args):
                        self.handle.close()
                    def fileno(self):
                        return self.handle.fileno()
                    def _read(self, method, *args):
                        data = method(*args)
                        seen.append(len(data))
                        if len(seen) == 1:
                            with path.open("ab") as writer:
                                writer.write(original)
                        return data
                    def read(self, size):
                        return self._read(self.handle.read, size)
                    def readline(self, size):
                        return self._read(self.handle.readline, size)

                with patch("manifest.os.fdopen", side_effect=lambda fd, mode: AppendingReader(original_fdopen(fd, mode))):
                    with self.assertRaises(ManifestError):
                        operation()
                self.assertEqual(sum(seen), len(original))
                self.assertEqual(path.read_bytes(), original * 2)

    def test_version_one_manifest_remains_supported(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b'{"legacy":true}\n'
            target = root / "files" / "legacy.jsonl"
            target.parent.mkdir()
            target.write_bytes(data)
            entry = self.file_entry("files/legacy.jsonl", data, "trajectory_jsonl")
            entry["complete_line_cutoff"] = len(data)
            manifest = {
                "schema_version": 1,
                "captured_at_utc": "2026-09-12T00:00:00Z",
                "source_root": "/private/source",
                "complete": True,
                "files": [entry],
            }
            path = root / "manifest.json"
            path.write_text(json.dumps(manifest), encoding="utf-8")

            reader = ManifestReader(path)
            self.assertEqual(reader.schema_version, 1)
            self.assertEqual(list(reader.iter_files()), [entry])
            self.assertEqual(verify_manifest(path)["files"], 1)

    def test_version_two_shards_stream_and_reconcile(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            entries = []
            payload_hash = digest(b'{"n":0}\n')
            payload_path = f"files/payloads/{payload_hash[:2]}/{payload_hash}.json"
            fixtures = (
                ("files/events/run.jsonl", json.dumps({
                    "schemaVersion": 1, "eventId": "one", "runId": "run-a",
                    "episodeId": "run-a:Atlas", "botId": "Atlas",
                    "occurredAt": "2026-09-12T00:00:00Z", "kind": "observation",
                    "sequence": 1, "monotonicMs": 1,
                    "payloadRef": "sha256:" + digest(b'{"n":0}\n'),
                }).encode() + b"\n", "event_jsonl"),
                (payload_path, b'{"n":0}\n', "event_payload"),
                ("audit/findings.jsonl", b"", "export_audit"),
            )
            for relpath, data, kind in fixtures:
                target = root / relpath
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                entry = self.file_entry(relpath, data, kind)
                if kind == "event_payload":
                    entry["source_relpath"] = relpath.removeprefix("files/")
                if kind in ("event_jsonl", "export_audit"):
                    entry["complete_line_cutoff"] = len(data)
                entries.append(entry)
            path = self.write_v2(root, entries)

            reader = ManifestReader(path)
            self.assertEqual(reader.schema_version, 2)
            self.assertEqual([entry["archive_relpath"] for entry in reader.iter_files()], [
                "files/events/run.jsonl",
                payload_path,
                "audit/findings.jsonl",
            ])
            self.assertEqual(verify_manifest(path), {
                "schema_version": 2,
                "files": 3,
                "captured_bytes": sum(entry["captured_bytes"] for entry in entries),
                "shards": 1,
                "manifest_sha256": digest(path.read_bytes()),
            })

    def test_corrupt_shard_is_rejected_before_entries_are_trusted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = self.write_v2(root, [])
            (root / "manifests" / "manifest-000001.jsonl").write_text("corrupt\n", encoding="utf-8")
            with self.assertRaisesRegex(ManifestError, "shard.*(hash|size)"):
                list(ManifestReader(path).iter_files())

    def test_corrupt_archived_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"good\n"
            target = root / "files" / "payload.json"
            target.parent.mkdir()
            target.write_bytes(data)
            path = self.write_v2(root, [self.file_entry("files/payload.json", data)])
            target.write_bytes(b"evil\n")
            with self.assertRaisesRegex(ManifestError, "hash|size"):
                verify_manifest(path)

    def test_duplicate_paths_across_shards_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"same\n"
            target = root / "files" / "same.json"
            target.parent.mkdir()
            target.write_bytes(data)
            entry = self.file_entry("files/same.json", data)
            path = self.write_v2(root, [entry, entry])
            with self.assertRaisesRegex(ManifestError, "duplicate archive path"):
                list(ManifestReader(path).iter_files())

    def test_traversal_and_symlink_files_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            for mode in ("traversal", "symlink"):
                with self.subTest(mode=mode):
                    root = base / mode
                    root.mkdir()
                    outside = base / f"{mode}-outside"
                    outside.write_bytes(b"outside")
                    if mode == "traversal":
                        entry = self.file_entry("../traversal-outside", b"outside")
                    else:
                        link = root / "files" / "link"
                        link.parent.mkdir()
                        link.symlink_to(outside)
                        entry = self.file_entry("files/link", b"outside")
                    path = self.write_v2(root, [entry])
                    with self.assertRaisesRegex(ManifestError, "path|symlink"):
                        verify_manifest(path)

    def test_incomplete_root_is_not_a_finalized_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = self.write_v2(root, [], copy_complete=False)
            with self.assertRaisesRegex(ManifestError, "complete"):
                ManifestReader(path)

    def test_scope_cannot_conflict_with_closure_or_censoring_flags(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = self.write_v2(root, [])
            doc = json.loads(path.read_text())
            doc["censored"] = True
            path.write_text(json.dumps(doc), encoding="utf-8")

            with self.assertRaisesRegex(ManifestError, "censoring.*scope"):
                ManifestReader(path)

    def test_claimed_complete_line_requires_a_final_newline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b'{"unterminated":true}'
            target = root / "files" / "events.jsonl"
            target.parent.mkdir()
            target.write_bytes(data)
            entry = self.file_entry("files/events.jsonl", data, "event_jsonl")
            entry["complete_line_cutoff"] = len(data)
            path = self.write_v2(root, [entry])

            with self.assertRaisesRegex(ManifestError, "newline terminated"):
                verify_manifest(path)

    def test_partial_complete_line_cutoff_must_point_to_a_newline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b'{"first":true}\n{"tail":'
            target = root / "files" / "events.jsonl"
            target.parent.mkdir()
            target.write_bytes(data)
            entry = self.file_entry("files/events.jsonl", data, "event_jsonl")
            entry["complete_line_cutoff"] = 5
            path = self.write_v2(root, [entry])

            with self.assertRaisesRegex(ManifestError, "newline terminated"):
                verify_manifest(path)

    def test_duplicate_json_keys_in_a_shard_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = self.write_v2(root, [])
            shard = root / "manifests" / "manifest-000001.jsonl"
            raw = b'{"archive_relpath":"files/a","archive_relpath":"files/b"}\n'
            shard.write_bytes(raw)
            doc = json.loads(path.read_text())
            doc["shards"][0].update({"sha256": digest(raw), "bytes": len(raw), "file_count": 1})
            doc["totals"].update({"files": 1})
            path.write_text(json.dumps(doc), encoding="utf-8")
            with self.assertRaisesRegex(ManifestError, "duplicate JSON key"):
                list(ManifestReader(path).iter_files())


if __name__ == "__main__":
    unittest.main()
