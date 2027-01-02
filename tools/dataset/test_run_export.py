import contextlib
import copy
import hashlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import run_export
from manifest import ManifestReader, verify_manifest


RUN_ID = "trial/a"


class RunExportTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.base = Path(self.temporary.name)
        self.source = self.base / "source"
        self.payload_root = self.source / "payloads"
        self.event_file = self.source / "events" / "trial_a.jsonl"
        self.payload_root.mkdir(parents=True)
        self.event_file.parent.mkdir()
        self.events = []

    def tearDown(self):
        self.temporary.cleanup()

    def payload(self, value):
        data = json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n"
        digest = hashlib.sha256(data).hexdigest()
        target = self.payload_root / digest[:2] / f"{digest}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return f"sha256:{digest}", target

    def add_event(self, kind, *, event_id, action_id=None, request_id=None, payload=None, run_id=RUN_ID):
        payload_ref, _ = self.payload(payload if payload is not None else {"kind": kind})
        self.events.append({
            "schemaVersion": 1,
            "eventId": event_id,
            "runId": run_id,
            "episodeId": f"{run_id}:Atlas",
            "botId": "Atlas",
            "sequence": len(self.events) + 1,
            "actionId": action_id,
            "requestId": request_id,
            "occurredAt": "2026-09-12T00:00:00.000Z",
            "monotonicMs": len(self.events) + 0.5,
            "kind": kind,
            "payloadRef": payload_ref,
        })
        return payload_ref

    def write_events(self, *, terminate=True):
        data = b"".join(json.dumps(event, separators=(",", ":")).encode() + b"\n" for event in self.events)
        if not terminate and data:
            data = data[:-1]
        self.event_file.write_bytes(data)
        return data

    def export(self, output=None, **overrides):
        options = {
            "event_file": self.event_file,
            "payload_root": self.payload_root,
            "output_root": output or self.base / "export",
            "run_id": RUN_ID,
            "scope": "closed_run",
            "closure_kind": "operator_assertion",
            "closure_reference": "ops/interventions.jsonl:1",
            "asserted_by": "test-operator",
            "max_shard_bytes": 900,
        }
        options.update(overrides)
        return run_export.export_run(**options)

    def test_exports_one_run_and_referenced_payloads_with_separate_completeness(self):
        start = self.add_event("action_started", event_id="event-start", action_id="action-a")
        self.add_event(
            "action_finished",
            event_id="event-finish",
            action_id="action-a",
            payload={"outcome": {"evidenceRefs": [start]}},
        )
        self.write_events()

        result = self.export()

        self.assertTrue(result["copy_complete"])
        self.assertFalse(result["episode_complete"])
        self.assertEqual(result["episode_completion_basis"], "not_independently_verified")
        self.assertEqual(result["audit"]["findings"], 0)
        summary = verify_manifest(self.base / "export" / "manifest.json")
        self.assertEqual(summary["files"], 4)  # event stream, two payloads, audit JSONL
        self.assertEqual(len(list(ManifestReader(self.base / "export" / "manifest.json").iter_files())), 4)

    def test_cli_recounts_events_episodes_payload_references_and_cutoff(self):
        self.add_event("observation", event_id="one", payload={"shared": True})
        self.add_event("observation", event_id="one", payload={"shared": True})
        self.add_event("observation", event_id="two", payload={"other": True})
        self.events[-1].update(botId="Nova", episodeId=f"{RUN_ID}:Nova")
        self.add_event("observation", event_id="outside", run_id="different")
        self.add_event("observation", event_id="bad-link")
        self.events[-1]["episodeId"] = "bad"
        original = self.write_events()
        self.event_file.write_bytes(original + b"invalid json\n" +
                                    b"x" * (run_export.MAX_EVENT_LINE_BYTES + 1) + b"\n" +
                                    b'{"partial":')
        result = self.export()
        self.assertEqual([result["totals"][key] for key in
                          ("events", "episodes", "referenced_payloads")], [3, 2, 2])
        path = self.base / "export" / "manifest.json"
        raw = path.read_bytes()
        command = [sys.executable, str(Path(run_export.__file__).resolve()), "verify",
                   "--manifest", str(path)]
        self.assertEqual(subprocess.run(command, capture_output=True).returncode, 0)
        for field, value in (("events", 400000), ("episodes", 3)):
            with self.subTest(field=field):
                doc = json.loads(raw)
                doc["totals"][field] = value
                path.write_text(json.dumps(doc))
                failed = subprocess.run(command, capture_output=True, text=True)
                self.assertEqual(failed.returncode, 2, failed.stdout)
                self.assertIn("event stream totals", failed.stderr)
        # A shortened newline-terminated cutoff remains invalid even with
        # a matching shard hash.
        doc = json.loads(raw)
        path.write_bytes(raw)
        for shard in doc["shards"]:
            shard_path = path.parent / shard["archive_relpath"]
            entries = [json.loads(line) for line in shard_path.read_text().splitlines()]
            for entry in entries:
                if entry["source_kind"] == "event_jsonl":
                    entry["complete_line_cutoff"] = original.index(b"\n") + 1
                    encoded = b"".join(json.dumps(e, sort_keys=True, separators=(",", ":")).encode() + b"\n"
                                       for e in entries)
                    shard_path.write_bytes(encoded)
                    shard.update(sha256=hashlib.sha256(encoded).hexdigest(), bytes=len(encoded))
                    path.write_text(json.dumps(doc))
                    failed = subprocess.run(command, capture_output=True, text=True)
                    self.assertEqual(failed.returncode, 2, failed.stdout)
                    self.assertIn("event stream cutoff", failed.stderr)
                    return
        self.fail("event stream shard not found")

    def test_cli_recounts_payload_references_even_when_audit_totals_agree(self):
        self.add_event("observation", event_id="one")
        self.events.append({**self.events[-1], "eventId": "two", "sequence": 2})
        self.write_events()
        self.export()
        path = self.base / "export" / "manifest.json"
        doc = json.loads(path.read_text())
        for shard in doc["shards"]:
            shard_path = path.parent / shard["archive_relpath"]
            entries = [json.loads(line) for line in shard_path.read_text().splitlines()]
            for entry in entries:
                if entry["source_kind"] != "export_audit":
                    continue
                audit = json.dumps({"finding_id": 1, "kind": "missing_payload",
                                    "detail": {"reference": "sha256:" + "a" * 64}}).encode() + b"\n"
                (path.parent / entry["archive_relpath"]).write_bytes(audit)
                entry.update(sha256=hashlib.sha256(audit).hexdigest(), captured_bytes=len(audit),
                             source_size_at_open=len(audit), complete_line_cutoff=len(audit))
                encoded = b"".join(json.dumps(e, sort_keys=True, separators=(",", ":")).encode() + b"\n"
                                   for e in entries)
                shard_path.write_bytes(encoded)
                shard.update(sha256=hashlib.sha256(encoded).hexdigest(), bytes=len(encoded),
                             captured_bytes=shard["captured_bytes"] + len(audit))
                doc["totals"].update(referenced_payloads=2, audit_findings=1,
                                     captured_bytes=doc["totals"]["captured_bytes"] + len(audit))
                doc["audit"] = {"findings": 1, "by_kind": {"missing_payload": 1}}
                path.write_text(json.dumps(doc))
                command = [sys.executable, str(Path(run_export.__file__).resolve()), "verify",
                           "--manifest", str(path)]
                failed = subprocess.run(command, capture_output=True, text=True)
                self.assertEqual(failed.returncode, 2, failed.stdout)
                self.assertIn("event stream totals", failed.stderr)
                return
        self.fail("audit shard not found")

    def rewrite_export(self, manifest_path, transform):
        """Update shard and root hashes too; verification must check semantics."""
        doc = json.loads(manifest_path.read_text())
        for shard in doc["shards"]:
            shard_path = manifest_path.parent / shard["archive_relpath"]
            entries = [json.loads(line) for line in shard_path.read_text().splitlines()]
            for entry in entries:
                transform(entry, manifest_path.parent)
            encoded = b"".join(json.dumps(entry, sort_keys=True, separators=(",", ":")).encode() + b"\n"
                               for entry in entries)
            shard_path.write_bytes(encoded)
            shard.update(sha256=hashlib.sha256(encoded).hexdigest(), bytes=len(encoded),
                         captured_bytes=sum(entry["captured_bytes"] for entry in entries))
        doc["totals"]["captured_bytes"] = sum(shard["captured_bytes"] for shard in doc["shards"])
        manifest_path.write_text(json.dumps(doc))

    def verify_cli(self, path, expected_rc):
        command = [sys.executable, str(Path(run_export.__file__).resolve()), "verify",
                   "--manifest", str(path)]
        result = subprocess.run(command, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, expected_rc, result.stdout + result.stderr)
        if expected_rc:
            self.assertIn("payload", result.stderr)
        return result

    @staticmethod
    def replace_entry_bytes(entry, root, data):
        (root / entry["archive_relpath"]).write_bytes(data)
        entry.update(sha256=hashlib.sha256(data).hexdigest(),
                     captured_bytes=len(data), source_size_at_open=len(data))
        if entry["complete_line_cutoff"] is not None:
            entry["complete_line_cutoff"] = len(data)

    def test_cli_rejects_substituted_payload_even_with_consistent_hashes_and_counts(self):
        self.add_event("observation", event_id="one", payload={"actual": True})
        original = self.write_events()
        self.export()
        path = self.base / "export" / "manifest.json"
        self.verify_cli(path, 0)

        def substitute(entry, root):
            if entry["source_kind"] != "event_payload":
                return
            replacement = b'{"other":true}\n'
            digest = hashlib.sha256(replacement).hexdigest()
            source = f"payloads/{digest[:2]}/{digest}.json"
            entry.update(source_relpath=source, archive_relpath=f"files/{source}")
            (root / entry["archive_relpath"]).parent.mkdir(parents=True, exist_ok=True)
            self.replace_entry_bytes(entry, root, replacement)

        self.rewrite_export(path, substitute)
        self.verify_cli(path, 2)
        self.assertEqual(self.event_file.read_bytes(), original)

    def test_cli_rejects_missing_payload_audit_that_names_another_hash(self):
        self.add_event("observation", event_id="one")
        self.events[-1]["payloadRef"] = "sha256:" + "a" * 64
        original = self.write_events()
        self.export()
        path = self.base / "export" / "manifest.json"
        self.verify_cli(path, 0)

        def relabel(entry, root):
            if entry["source_kind"] != "export_audit":
                return
            records = [json.loads(line) for line in (root / entry["archive_relpath"]).read_text().splitlines()]
            for record in records:
                if record["kind"] == "missing_payload":
                    record["detail"]["reference"] = "sha256:" + "b" * 64
            data = b"".join(json.dumps(record).encode() + b"\n" for record in records)
            self.replace_entry_bytes(entry, root, data)

        self.rewrite_export(path, relabel)
        self.verify_cli(path, 2)
        self.assertEqual(self.event_file.read_bytes(), original)

    def test_cli_rejects_missing_audit_that_double_counts_a_copied_payload(self):
        copied = self.add_event("observation", event_id="one", payload={"copied": True})
        self.add_event("observation", event_id="two", payload={"unused": True})
        self.events[-1]["payloadRef"] = "sha256:" + "a" * 64
        self.write_events()
        self.export()
        path = self.base / "export" / "manifest.json"
        self.verify_cli(path, 0)

        def relabel(entry, root):
            if entry["source_kind"] != "export_audit":
                return
            records = [json.loads(line) for line in (root / entry["archive_relpath"]).read_text().splitlines()]
            for record in records:
                if record["kind"] == "missing_payload":
                    record["detail"]["reference"] = copied
            self.replace_entry_bytes(entry, root,
                                     b"".join(json.dumps(record).encode() + b"\n" for record in records))

        self.rewrite_export(path, relabel)
        self.verify_cli(path, 2)
        command = [sys.executable, str(Path(run_export.__file__).resolve()), "report",
                   "--manifest", str(path)]
        result = subprocess.run(command, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("payload is both copied and reported missing", result.stderr)

    def test_cli_rejects_corrupt_payload_audit_with_wrong_observed_hash(self):
        ref = self.add_event("observation", event_id="one", payload={"expected": True})
        digest = ref[7:]
        target = self.payload_root / digest[:2] / f"{digest}.json"
        target.write_bytes(b'{"corrupted":true}\n')
        original = self.write_events()
        result = self.export()
        self.assertEqual(result["audit"]["by_kind"], {"corrupt_payload": 1})
        path = self.base / "export" / "manifest.json"
        self.verify_cli(path, 0)

        def relabel(entry, root):
            if entry["source_kind"] != "export_audit":
                return
            record = json.loads((root / entry["archive_relpath"]).read_text())
            record["detail"]["actual_sha256"] = "c" * 64
            self.replace_entry_bytes(entry, root, json.dumps(record).encode() + b"\n")

        self.rewrite_export(path, relabel)
        self.verify_cli(path, 2)
        self.assertEqual(self.event_file.read_bytes(), original)

    def test_audits_missing_corrupt_unavailable_and_outside_run_references(self):
        missing = "sha256:" + "a" * 64
        outside, _ = self.payload({"outside": True})
        start = self.add_event("action_started", event_id="one", action_id="action-a")
        self.add_event(
            "action_finished",
            event_id="two",
            action_id="action-a",
            payload={"outcome": {"evidenceRefs": [start, outside, "unavailable:telemetry_incomplete"]}},
        )
        self.events.append({**self.events[-1], "eventId": "three", "sequence": 3, "payloadRef": missing})
        corrupt_ref, corrupt_path = self.payload({"corrupt": False})
        corrupt_path.write_bytes(b'{"corrupt":true}\n')
        self.events.append({**self.events[-1], "eventId": "four", "sequence": 4, "payloadRef": corrupt_ref})
        self.events.append({**self.events[-1], "eventId": "five", "sequence": 5,
                            "payloadRef": "unavailable:telemetry_incomplete"})
        self.write_events()

        result = self.export()

        counts = result["audit"]["by_kind"]
        self.assertEqual(counts["missing_payload"], 1)
        self.assertEqual(counts["corrupt_payload"], 1)
        self.assertEqual(counts["unavailable_payload_reference"], 1)
        self.assertEqual(counts["evidence_reference_outside_run"], 1)
        self.assertEqual(counts["unavailable_evidence_reference"], 1)
        corrupt_entries = [entry for entry in ManifestReader(self.base / "export" / "manifest.json").iter_files()
                           if entry.get("expected_sha256") and entry["expected_sha256"] != entry["sha256"]]
        self.assertEqual(len(corrupt_entries), 1)
        self.assertNotEqual(corrupt_entries[0]["sha256"], corrupt_entries[0]["expected_sha256"])

    def test_cli_audits_non_increasing_event_sequence_without_discarding_events(self):
        for i, sequence in enumerate((1, 4, 4, 2, 7)):
            self.add_event("observation", event_id=f"event-{i}")
            self.events[-1]["sequence"] = sequence
        original = self.write_events()
        output = self.base / "export"
        command = [
            sys.executable, str(Path(run_export.__file__).resolve()), "export",
            "--event-file", str(self.event_file), "--payload-root", str(self.payload_root),
            "--output-root", str(output), "--run-id", RUN_ID, "--scope", "closed_run",
            "--closure-kind", "offline_snapshot", "--closure-reference", "cli-test-fixture",
            "--asserted-by", "test-operator",
        ]
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        exported = json.loads(result.stdout)
        self.assertEqual(exported["totals"]["events"], 5)
        self.assertEqual(exported["audit"]["by_kind"].get("non_increasing_event_sequence"), 2)
        self.assertEqual((output / "files" / "events" / self.event_file.name).read_bytes(), original)
        self.assertEqual(self.event_file.read_bytes(), original)
        verify_manifest(output / "manifest.json")

    def test_cli_rejects_missing_or_relabelled_duplicate_event_findings(self):
        for event_id in ("duplicate-a", "duplicate-b", "duplicate-a",
                         "single", "duplicate-a", "duplicate-b"):
            self.add_event("observation", event_id=event_id)
        original = self.write_events()

        # The exact duplicate occurrences are A twice and B once. A consistent
        # but edited audit can otherwise conceal them from a later reviewer.
        for variant in ("omitted_all", "omitted", "wrong_id", "wrong_multiplicity", "invented"):
            with self.subTest(variant=variant):
                output = self.base / variant
                exported = self.export(output)
                self.assertEqual(exported["audit"]["by_kind"], {"duplicate_event_id": 3})
                manifest = output / "manifest.json"
                command = [sys.executable, str(Path(run_export.__file__).resolve()),
                           "verify", "--manifest", str(manifest)]
                self.assertEqual(subprocess.run(command, capture_output=True).returncode, 0)

                def rewrite_audit(entry, root):
                    if entry["source_kind"] != "export_audit":
                        return
                    records = [json.loads(line) for line in
                               (root / entry["archive_relpath"]).read_text().splitlines()]
                    if variant == "omitted_all":
                        records.clear()
                    elif variant == "omitted":
                        records.pop()
                    elif variant == "wrong_id":
                        records[0]["detail"]["event_id"] = "single"
                    elif variant == "wrong_multiplicity":
                        records[0]["detail"]["event_id"] = "duplicate-b"
                    else:
                        records.append({"finding_id": 0, "kind": "duplicate_event_id",
                                        "detail": {"event_id": "invented"}})
                    for index, record in enumerate(records, 1):
                        record["finding_id"] = index
                    encoded = b"".join(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()
                                       + b"\n" for record in records)
                    self.replace_entry_bytes(entry, root, encoded)

                self.rewrite_export(manifest, rewrite_audit)
                doc = json.loads(manifest.read_text())
                count = {"omitted_all": 0, "omitted": 2, "invented": 4}.get(variant, 3)
                doc["totals"]["audit_findings"] = count
                doc["audit"] = {"findings": count,
                                "by_kind": {"duplicate_event_id": count} if count else {}}
                manifest.write_text(json.dumps(doc))
                failed = subprocess.run(command, capture_output=True, text=True, timeout=10)
                self.assertEqual(failed.returncode, 2, failed.stdout + failed.stderr)
                self.assertIn("duplicate event audit", failed.stderr)
        self.assertEqual(self.event_file.read_bytes(), original)

    def test_audits_incomplete_tail_duplicate_ids_and_unmatched_action_and_request(self):
        self.add_event("action_started", event_id="duplicate", action_id="action-a")
        self.add_event("action_started", event_id="duplicate", action_id="action-a")
        self.add_event("action_finished", event_id="finish-1", action_id="action-a")
        self.add_event("action_finished", event_id="finish-2", action_id="action-a")
        self.add_event("model_request", event_id="request-1", request_id="request-a")
        self.add_event("model_request", event_id="request-2", request_id="request-a")
        self.add_event("observation", event_id="incomplete-tail")
        self.write_events(terminate=False)

        result = self.export(scope="observed_prefix", closure_kind="offline_snapshot",
                             closure_reference="capture-provenance.json:sha256:test", asserted_by="snapshot-tool")

        counts = result["audit"]["by_kind"]
        self.assertEqual(counts["incomplete_event_tail"], 1)
        self.assertEqual(counts["duplicate_event_id"], 1)
        self.assertEqual(counts["duplicate_action_start"], 1)
        self.assertEqual(counts["duplicate_action_terminal"], 1)
        self.assertEqual(counts["duplicate_model_request"], 1)
        self.assertEqual(counts["unmatched_model_request"], 1)
        self.assertFalse(result["run_closed"])
        self.assertTrue(result["censored"])

    def test_cli_audits_balanced_but_invalid_pairs_and_preserves_valid_interleaving(self):
        self.add_event("action_started", event_id="a-start", action_id="cross-action")
        self.add_event("action_finished", event_id="a-end", action_id="cross-action")
        self.events[-1].update(botId="Nova", episodeId=f"{RUN_ID}:Nova")
        self.add_event("model_request", event_id="r-start", request_id="cross-request")
        self.add_event("model_response", event_id="r-end", request_id="cross-request")
        self.events[-1].update(botId="Nova", episodeId=f"{RUN_ID}:Nova")
        self.add_event("action_finished", event_id="reversed-a-end", action_id="reversed-action")
        self.add_event("action_started", event_id="reversed-a-start", action_id="reversed-action")
        self.add_event("model_response", event_id="reversed-r-end", request_id="reversed-request")
        self.add_event("model_request", event_id="reversed-r-start", request_id="reversed-request")
        self.add_event("action_started", event_id="valid-a-start", action_id="valid-action")
        self.add_event("model_request", event_id="valid-r-start", request_id="valid-request")
        self.add_event("action_finished", event_id="valid-a-end", action_id="valid-action")
        self.add_event("model_response", event_id="valid-r-end", request_id="valid-request")
        original = self.write_events()
        output = self.base / "cli-export"
        command = [sys.executable, str(Path(run_export.__file__).resolve()), "export",
                   "--event-file", str(self.event_file), "--payload-root", str(self.payload_root),
                   "--output-root", str(output), "--run-id", RUN_ID, "--scope", "closed_run",
                   "--closure-kind", "offline_snapshot", "--closure-reference", "synthetic",
                   "--asserted-by", "fixture", "--max-shard-bytes", "900"]
        result = json.loads(subprocess.check_output(command))
        self.assertEqual(result["audit"]["by_kind"], {
            "action_episode_mismatch": 1, "model_request_episode_mismatch": 1,
            "action_terminal_precedes_start": 1, "model_response_precedes_request": 1,
        })
        self.assertTrue(result["copy_complete"])
        self.assertFalse(result["episode_complete"])
        self.assertEqual(result["totals"]["events"], 12)
        self.assertEqual(self.event_file.read_bytes(), original)
        entries = list(ManifestReader(output / "manifest.json").iter_files())
        copied_event = next(entry for entry in entries if entry["source_kind"] == "event_jsonl")
        self.assertEqual((output / copied_event["archive_relpath"]).read_bytes(), original)
        self.assertEqual(verify_manifest(output / "manifest.json")["files"], len(entries))

    def test_unused_blobs_are_audited_but_not_copied(self):
        self.add_event("observation", event_id="event-one")
        _, unused_path = self.payload({"unused": True})
        self.write_events()
        result = self.export()
        self.assertEqual(result["audit"]["by_kind"]["unused_payload"], 1)
        entries = list(ManifestReader(self.base / "export" / "manifest.json").iter_files())
        self.assertFalse(any(entry["source_relpath"].endswith(unused_path.name) for entry in entries))

    def test_mismatched_event_run_id_is_audited_and_never_silently_reassigned(self):
        self.add_event("observation", event_id="event-one", run_id="other-run")
        self.write_events()
        result = self.export()
        self.assertEqual(result["audit"]["by_kind"]["event_outside_run"], 1)
        self.assertEqual(result["totals"]["events"], 0)

    def test_episode_id_must_link_the_event_run_and_bot(self):
        self.add_event("observation", event_id="event-one")
        self.events[0]["episodeId"] = "other-run:Atlas"
        self.write_events()

        result = self.export()

        self.assertEqual(result["audit"]["by_kind"]["invalid_episode_linkage"], 1)
        self.assertEqual(result["totals"]["events"], 0)
        self.assertEqual(result["totals"]["episodes"], 0)

    def test_malformed_evidence_reference_shapes_are_audited(self):
        outside = "sha256:" + "b" * 64
        self.add_event(
            "observation",
            event_id="event-one",
            payload={
                "outcome": {"evidenceRefs": outside},
                "nested": {"evidenceRefs": [outside, 7]},
            },
        )
        self.write_events()

        result = self.export()

        self.assertEqual(result["audit"]["by_kind"]["invalid_evidence_reference_schema"], 2)
        self.assertEqual(result["audit"]["by_kind"]["evidence_reference_outside_run"], 1)

    def test_invalid_typed_event_fields_are_audited_instead_of_treated_as_clean(self):
        self.add_event("observation", event_id="base")
        base = self.events.pop()
        variants = [
            {**base, "eventId": "bad-version", "schemaVersion": 2},
            {**base, "eventId": "bad-kind", "kind": "invented"},
            {**base, "eventId": "bad-sequence", "sequence": True},
            {**base, "eventId": "bad-bot", "botId": ""},
            {**base, "eventId": "bad-time", "occurredAt": "yesterday"},
            {**base, "eventId": "bad-action", "kind": "action_started", "actionId": None},
            {**base, "eventId": "bad-request", "kind": "model_request", "requestId": None},
        ]
        self.events.extend(variants)
        self.write_events()

        result = self.export()

        self.assertEqual(result["totals"]["events"], 0)
        self.assertEqual(result["audit"]["by_kind"]["invalid_event_schema"], len(variants))

    def assert_export_cli_audits_malformed_field(self, field, value):
        self.add_event("observation", event_id="first-good")
        self.add_event("observation", event_id="malformed", payload={"bad_field": field})
        self.events[-1][field] = value
        self.add_event("observation", event_id="last-good")
        source_bytes = self.write_events()
        output = self.base / "export"

        result = subprocess.run(
            [
                sys.executable, str(Path(run_export.__file__).resolve()), "export",
                "--event-file", str(self.event_file), "--payload-root", str(self.payload_root),
                "--output-root", str(output), "--run-id", RUN_ID, "--scope", "closed_run",
                "--closure-kind", "offline_snapshot", "--closure-reference", "cli-test-fixture",
                "--asserted-by", "test-operator",
            ],
            text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        exported = json.loads(result.stdout)
        self.assertEqual(exported["totals"]["events"], 2)
        self.assertEqual(exported["audit"]["by_kind"]["invalid_event_schema"], 1)
        self.assertEqual(
            (output / "files" / "events" / self.event_file.name).read_bytes(),
            source_bytes,
        )
        self.assertEqual(self.event_file.read_bytes(), source_bytes)
        verify_manifest(output / "manifest.json")

    def test_export_cli_audits_unpaired_surrogate_event_id(self):
        self.assert_export_cli_audits_malformed_field("eventId", "bad\ud800")

    def test_export_cli_audits_unpaired_surrogate_action_id(self):
        self.assert_export_cli_audits_malformed_field("actionId", "bad\udfff")

    def test_invalid_unicode_evidence_reference_is_audited(self):
        self.add_event("observation", event_id="one", payload={
            "evidenceRefs": ["bad\ud800", "sha256:" + "b" * 64],
            "unrelated_model_text": "bad\udfff",
        })
        self.add_event("observation", event_id="two-\U0001f41f")
        self.write_events()

        result = self.export()

        self.assertEqual(result["totals"]["events"], 2)
        self.assertEqual(result["audit"]["by_kind"]["invalid_evidence_reference_schema"], 1)
        self.assertEqual(result["audit"]["by_kind"]["evidence_reference_outside_run"], 1)
        verify_manifest(self.base / "export" / "manifest.json")

    def test_export_cli_audits_object_event_kind_and_keeps_later_events(self):
        self.assert_export_cli_audits_malformed_field("kind", {"name": "observation"})

    def test_export_cli_audits_array_event_kind_and_keeps_later_events(self):
        self.assert_export_cli_audits_malformed_field("kind", ["observation"])

    def test_export_cli_audits_unrepresentable_monotonic_time(self):
        self.assert_export_cli_audits_malformed_field("monotonicMs", 10**400)

    def test_deep_payload_json_is_audited_without_aborting_raw_capture(self):
        deep = b"[" * 10000 + b"0" + b"]" * 10000 + b"\n"
        digest = hashlib.sha256(deep).hexdigest()
        target = self.payload_root / digest[:2] / f"{digest}.json"
        target.parent.mkdir(parents=True)
        target.write_bytes(deep)
        self.add_event("observation", event_id="deep-payload")
        self.events[-1]["payloadRef"] = f"sha256:{digest}"
        self.write_events()

        result = self.export()

        self.assertEqual(result["audit"]["by_kind"]["payload_json_unreadable"], 1)
        self.assertTrue((self.base / "export" / "files" / "payloads" / digest[:2] / f"{digest}.json").is_file())

    def test_deep_event_json_is_audited_without_aborting_raw_capture(self):
        deep = b"[" * 10000 + b"0" + b"]" * 10000 + b"\n"
        self.event_file.write_bytes(deep)

        result = self.export()

        self.assertEqual(result["totals"]["events"], 0)
        self.assertEqual(result["audit"]["by_kind"]["malformed_event"], 1)
        self.assertEqual((self.base / "export" / "files" / "events" / self.event_file.name).read_bytes(), deep)

    def test_capacity_preflight_happens_before_output_creation(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        output = self.base / "no-capacity"
        with mock.patch.object(run_export, "storage_capacity", return_value={
            "free_bytes": 1, "free_inodes": 1, "total_bytes": 1, "total_inodes": 1
        }):
            with self.assertRaisesRegex(run_export.ExportError, "capacity"):
                self.export(output=output)
        self.assertFalse(output.exists())

    def test_manifest_root_budget_is_enforced_before_output_creation(self):
        for number in range(30):
            self.add_event("observation", event_id=f"event-{number}", payload={"number": number})
        self.write_events()
        output = self.base / "too-many-shards"

        with mock.patch.object(run_export, "MAX_V2_ROOT_BYTES", 2048):
            with self.assertRaisesRegex(run_export.ExportError, "root budget"):
                self.export(output=output, max_shard_bytes=512)

        self.assertFalse(output.exists())

    def test_existing_output_and_source_overlap_are_rejected_without_changes(self):
        self.add_event("observation", event_id="event-one")
        source_bytes = self.write_events()
        output = self.base / "existing"
        output.mkdir()
        (output / "keep").write_text("keep", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            self.export(output=output)
        with self.assertRaisesRegex(run_export.ExportError, "overlap"):
            self.export(output=self.source / "nested-output")
        self.assertEqual(self.event_file.read_bytes(), source_bytes)
        self.assertEqual((output / "keep").read_text(), "keep")

    def test_transient_payload_change_during_evidence_read_aborts_export(self):
        reference = self.add_event("observation", event_id="event-one")
        digest = reference[7:]
        payload = self.payload_root / digest[:2] / f"{digest}.json"
        original_bytes = payload.read_bytes()
        original_stat = payload.stat()
        self.write_events()
        original = run_export._read_payload_evidence

        def transient(db, path, *hashes):
            path.write_bytes(b'{"evidenceRefs":["unavailable:transient"]}\n')
            try:
                return original(db, path, *hashes)
            finally:
                path.write_bytes(original_bytes)
                os.utime(path, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))

        output = self.base / "transient"
        with mock.patch.object(run_export, "_read_payload_evidence", side_effect=transient):
            with self.assertRaisesRegex(run_export.ExportError, "payload changed"):
                self.export(output=output)
        self.assertFalse(output.exists())

    def test_growing_source_never_reads_or_copies_past_snapshot_size(self):
        original_fdopen = os.fdopen
        for operation in ("hash", "copy"):
            with self.subTest(operation=operation):
                self.event_file.write_bytes(b"abcdef")
                info = self.event_file.stat()
                destination = self.base / "growing-copy"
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

                    def read(self, size):
                        result = self.handle.read(size)
                        seen.append(len(result))
                        if len(seen) == 1:
                            with self_outer.event_file.open("ab") as writer:
                                writer.write(b"appended data")
                        return result

                self_outer = self
                def wrap(fd, mode):
                    return AppendingReader(original_fdopen(fd, mode))

                with mock.patch.object(run_export, "CHUNK_SIZE", 4), mock.patch.object(
                    run_export.os, "fdopen", side_effect=wrap
                ):
                    with self.assertRaisesRegex(run_export.ExportError, "changed"):
                        if operation == "hash":
                            run_export._hash_file(self.event_file)
                        else:
                            run_export.copy_regular(
                                self.event_file, destination,
                                (info.st_size, info.st_mtime_ns, info.st_ino,
                                 hashlib.sha256(b"abcdef").hexdigest()),
                            )
                self.assertEqual(sum(seen), info.st_size)
                self.assertFalse(destination.exists())
                self.assertEqual(self.event_file.read_bytes(), b"abcdefappended data")

    def test_source_mutation_aborts_without_a_final_manifest(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        output = self.base / "mutated"
        original = run_export.copy_regular

        def mutate(*args, **kwargs):
            result = original(*args, **kwargs)
            self.event_file.write_bytes(self.event_file.read_bytes() + b"{}\n")
            return result

        with mock.patch.object(run_export, "copy_regular", side_effect=mutate):
            with self.assertRaisesRegex(run_export.ExportError, "changed"):
                self.export(output=output)
        self.assertFalse((output / "manifest.json").exists())

    def test_closure_provenance_is_required_and_age_is_not_an_option(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        with self.assertRaisesRegex(run_export.ExportError, "closure"):
            self.export(closure_reference="")
        with self.assertRaisesRegex(run_export.ExportError, "scope"):
            self.export(scope="old_enough")

    def test_read_only_report_exposes_growth_capacity_and_explicit_warnings(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        first = self.export(output=self.base / "first")
        self.add_event("observation", event_id="event-two")
        self.write_events()
        second = self.export(output=self.base / "second")

        report = run_export.storage_report(
            self.base / "second" / "manifest.json",
            previous_manifest=self.base / "first" / "manifest.json",
            warn_free_bytes=10**30,
            warn_free_inodes=10**30,
        )
        self.assertEqual(report["growth"]["events"], second["totals"]["events"] - first["totals"]["events"])
        self.assertGreater(report["growth"]["captured_bytes"], 0)
        self.assertEqual(set(report["warnings"]), {"free_bytes_below_threshold", "free_inodes_below_threshold"})

    def test_cli_growth_requires_verified_append_only_event_prefix(self):
        self.add_event("observation", event_id="event-one")
        original = self.write_events(terminate=False)
        self.export(output=self.base / "first", scope="observed_prefix")
        self.add_event("observation", event_id="event-two")
        appended = self.write_events()
        self.export(output=self.base / "second")
        self.assertTrue(appended.startswith(original))

        def report(current, previous):
            return subprocess.run(
                [sys.executable, str(Path(run_export.__file__).resolve()), "report",
                 "--manifest", str(self.base / current / "manifest.json"),
                 "--previous-manifest", str(self.base / previous / "manifest.json")],
                capture_output=True, text=True,
            )

        good = report("second", "first")
        self.assertEqual(good.returncode, 0, good.stderr)
        self.assertEqual(json.loads(good.stdout)["growth"]["events"], 2)
        self.assertEqual(report("second", "second").returncode, 0)
        self.events[0]["eventId"] = "event-new"
        rewritten = self.write_events()
        self.assertEqual(len(rewritten), len(appended))
        self.export(output=self.base / "rewritten")
        for current, previous in (("first", "second"), ("rewritten", "second"), ("rewritten", "first")):
            with self.subTest(current=current, previous=previous):
                bad = report(current, previous)
                self.assertEqual(bad.returncode, 2, bad.stdout)
                self.assertIn("append-only event prefix", bad.stderr)
                self.assertEqual(bad.stdout, "")
        self.assertEqual(self.event_file.read_bytes(), rewritten)
        for name in ("first", "second", "rewritten"):
            verify_manifest(self.base / name / "manifest.json")

    def test_growth_comparison_never_reads_past_captured_event_size(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        self.export(output=self.base / "first")
        self.add_event("observation", event_id="event-two")
        self.write_events()
        self.export(output=self.base / "second")
        previous = ManifestReader(self.base / "first" / "manifest.json")
        current = ManifestReader(self.base / "second" / "manifest.json")
        entry = next(item for item in current.iter_files()
                     if item["source_kind"] == "event_jsonl")
        target = current.root / entry["archive_relpath"]
        original_fdopen = os.fdopen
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

            def read(self, size):
                data = self.handle.read(size)
                seen.append(len(data))
                if len(seen) == 1:
                    with target.open("ab") as writer:
                        writer.write(b"appended outside snapshot")
                return data

        old_entries = list(previous.iter_files())
        new_entries = list(current.iter_files())
        with mock.patch.object(run_export, "CHUNK_SIZE", 128), mock.patch.object(
            run_export.os, "fdopen", side_effect=lambda fd, mode: AppendingReader(original_fdopen(fd, mode))
        ):
            # The manifest readers also open shard files; wrap only the actual
            # event-file comparison by supplying the already validated entries.
            with mock.patch.object(previous, "iter_files", return_value=iter(old_entries)), mock.patch.object(
                current, "iter_files", return_value=iter(new_entries)
            ):
                with self.assertRaisesRegex(run_export.ExportError, "changed"):
                    run_export._require_event_prefix(previous, current)
        self.assertEqual(sum(seen), entry["captured_bytes"])

    def test_growth_report_rejects_a_different_run(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        self.export(output=self.base / "first")
        for event in self.events:
            event["runId"] = "another-run"
            event["episodeId"] = "another-run:Atlas"
        self.write_events()
        self.export(output=self.base / "second", run_id="another-run")

        with self.assertRaisesRegex(run_export.ExportError, "same run ID"):
            run_export.storage_report(
                self.base / "second" / "manifest.json",
                previous_manifest=self.base / "first" / "manifest.json",
            )

    def test_v2_root_summary_fields_are_strictly_typed(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        self.export()
        manifest = self.base / "export" / "manifest.json"
        original = json.loads(manifest.read_text())
        mutations = (
            (lambda doc: doc["totals"].__setitem__("events", "unknown"), "total events"),
            (lambda doc: doc["audit"].__setitem__("findings", -1), "audit findings"),
            (lambda doc: doc["audit"].__setitem__("by_kind", []), "audit by_kind"),
            (lambda doc: doc["storage"].__setitem__("free_bytes", True), "storage free_bytes"),
        )
        for mutate, message in mutations:
            with self.subTest(message=message):
                document = copy.deepcopy(original)
                mutate(document)
                manifest.write_text(json.dumps(document), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, message):
                    verify_manifest(manifest)

    def test_v2_audit_summary_must_match_the_verified_audit_records(self):
        self.add_event("observation", event_id="event-one")
        self.write_events()
        self.export()
        manifest = self.base / "export" / "manifest.json"
        document = json.loads(manifest.read_text())
        document["totals"]["audit_findings"] = 1
        document["audit"] = {"findings": 1, "by_kind": {"invented": 1}}
        manifest.write_text(json.dumps(document), encoding="utf-8")

        with self.assertRaisesRegex(ValueError, "audit records"):
            verify_manifest(manifest)

        document = json.loads((self.base / "export" / "manifest.json").read_text())
        document["audit"] = {"findings": 0, "by_kind": {}}
        document["totals"]["audit_findings"] = 0
        document["totals"]["events"] += 1
        document["totals"]["referenced_payloads"] += 1
        manifest.write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "payload reference totals"):
            verify_manifest(manifest)


class RunExportCliTests(unittest.TestCase):
    def test_stress_preflight_happens_before_synthetic_source_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "stress"
            with mock.patch.object(run_export, "storage_capacity", return_value={
                "free_bytes": 1,
                "free_inodes": 1,
                "total_bytes": 1,
                "total_inodes": 1,
                "fragment_bytes": 4096,
            }):
                with self.assertRaisesRegex(run_export.ExportError, "synthetic stress"):
                    run_export._stress(output, 30, 900, 0, 0)
            self.assertFalse(output.exists())

    def test_stress_command_builds_and_verifies_a_small_fixture(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "stress"
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = run_export.main(["stress", "--output-root", str(output), "--payload-count", "30",
                                          "--max-shard-bytes", "900"])
            self.assertEqual(status, 0)
            result = json.loads(stdout.getvalue())
            self.assertEqual(result["payloads"], 30)
            self.assertGreater(result["shards"], 1)
            self.assertEqual(verify_manifest(output / "manifest.json")["schema_version"], 2)


if __name__ == "__main__":
    unittest.main()
