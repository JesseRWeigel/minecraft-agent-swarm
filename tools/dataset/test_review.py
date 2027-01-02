import copy
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path
import tempfile
import tracemalloc
import unittest
from unittest.mock import patch

from index import build_index, sample_candidates
import review
from review import compare_reviews, create_scaffold, extract_packet, validate_reviews


def trajectory_row(i, bot="Atlas"):
    return {
        "bot": bot,
        "timestamp": f"2026-08-{(i % 28) + 1:02d}T01:02:03Z",
        "system": "system prompt",
        "context": (
            f"Position: {i}, 64, {i + 1}\n"
            "Health: 20, Hunger: 18\n"
            f"Inventory: oak_log x{i}\n"
            "CURRENT GOAL: collect food\n"
            "LAST 5 ACTIONS: ✓ mine succeeded, ✗ move failed\n"
            "Recent result: success=true"
        ),
        "decision": {
            "thought": f"thought {i}",
            "action": "eat" if i % 2 else "explore",
            "params": {"slot": i},
            "goal": "collect food",
        },
        "result": f"executor report {i}",
        "success": bool(i % 2),
    }


class ReviewToolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.archive = self.root / "archive"
        self.archive.mkdir()
        self.source = self.archive / "trajectory.jsonl"
        self.manifest = self.archive / "manifest.json"
        self.index = self.root / "index.sqlite"
        self.queue = self.root / "candidates.json"
        self.rubric = self.root / "rubric.md"
        self.rubric.write_text("# Frozen review rubric\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def build_fixture(self, count=24):
        data = b"".join(
            json.dumps(trajectory_row(i), sort_keys=True).encode("utf-8") + b"\n"
            for i in range(1, count + 1)
        )
        self.source.write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        item = {
            "source_relpath": "logs/trajectories/session.jsonl",
            "archive_relpath": "trajectory.jsonl",
            "source_kind": "trajectory_jsonl",
            "sha256": digest,
            "captured_bytes": len(data),
            "source_size_at_open": len(data),
            "complete_line_cutoff": len(data),
            "status": "complete",
        }
        self.manifest.write_text(json.dumps({
            "schema_version": 1,
            "complete": True,
            "captured_at_utc": "2026-09-12T00:00:00Z",
            "source_root": "/private/source",
            "files": [item],
        }, sort_keys=True), encoding="utf-8")
        build_index(self.manifest, self.index)
        candidates = sample_candidates(self.index, count, "review-test")
        self.queue.write_text(json.dumps({
            "schema_version": 1,
            "seed": "review-test",
            "candidates": candidates,
        }, sort_keys=True), encoding="utf-8")
        return candidates

    def test_review_source_reader_never_chases_appended_bytes(self):
        self.build_fixture(count=1)
        real_fdopen = os.fdopen
        source_relpath = "logs/trajectories/session.jsonl"
        manifest = json.loads(self.manifest.read_text())
        original = self.source.read_bytes()
        source = self.source
        for cap in (len(original), 8):
            with self.subTest(max_line_bytes=cap):
                self.source.write_bytes(original)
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
                            with source.open("ab") as writer:
                                writer.write(b"appended trajectory\n")
                        return line

                with patch("review.MAX_LINE_BYTES", cap), patch(
                    "review.os.fdopen", side_effect=lambda fd, mode: AppendingReader(real_fdopen(fd, mode))
                ):
                    with self.assertRaisesRegex(ValueError, "archive source changed"):
                        review._read_sources(self.manifest, manifest, {source_relpath: {1}})
                self.assertEqual(sum(seen), len(original))
                self.assertEqual(self.source.read_bytes(), original + b"appended trajectory\n")

    def extract(self, start_rank=1, limit=3, output=None):
        return extract_packet(
            manifest_path=self.manifest,
            index_path=self.index,
            candidate_path=self.queue,
            rubric_path=self.rubric,
            output_path=output or self.root / "packet.json",
            start_rank=start_rank,
            limit=limit,
        )

    def test_scaffold_rejects_packet_replaced_between_stat_and_open(self):
        self.build_fixture()
        self.extract(limit=1)
        path = self.root / "packet.json"
        replacement = self.root / "replacement.json"
        replacement.write_bytes(path.read_bytes())
        original = self.root / "original.json"
        output = self.root / "raced-scaffold.json"
        stat = Path.stat
        calls = 0

        def raced_stat(target, *args, **kwargs):
            nonlocal calls
            if target != path or kwargs.get("follow_symlinks") is False:
                return stat(target, *args, **kwargs)
            calls += 1
            if calls == 1:
                observed = stat(target, *args, **kwargs)
                path.rename(original)
                replacement.rename(path)
                return observed
            if calls == 2:
                path.rename(replacement)
                original.rename(path)
            return stat(target, *args, **kwargs)

        with patch.object(Path, "stat", raced_stat):
            with self.assertRaisesRegex(ValueError, "input changed"):
                create_scaffold(path, "reviewer", "model", output)
        self.assertFalse(output.exists())

    def test_extract_failed_sync_does_not_publish_partial_packet(self):
        self.build_fixture()
        output = self.root / "failed.json"
        with patch("review.os.fsync", side_effect=OSError("simulated disk failure")):
            with self.assertRaisesRegex(OSError, "simulated disk failure"):
                self.extract(output=output)
        self.assertFalse(output.exists())
        self.assertFalse(list(self.root.glob(".review-output-*")))
        packet = self.extract(output=output)
        self.assertEqual(json.loads(output.read_text()), packet)

    def test_extract_does_not_replace_concurrent_output(self):
        self.build_fixture()
        output = self.root / "raced.json"
        def concurrent_writer(fd):
            output.write_text("another writer", encoding="utf-8")
        with patch("review.os.fsync", side_effect=concurrent_writer):
            with self.assertRaises(FileExistsError):
                self.extract(output=output)
        self.assertEqual(output.read_text(), "another writer")
        self.assertFalse(list(self.root.glob(".review-output-*")))

    def test_extract_hashes_large_index_without_loading_it_into_memory(self):
        self.build_fixture()
        # Reproduce a larger real SQLite index without adding review records.
        # Hashing must not allocate the entire artifact merely to select a row.
        with sqlite3.connect(self.index) as db:
            db.execute("CREATE TABLE padding(payload BLOB)")
            db.execute("INSERT INTO padding VALUES(zeroblob(?))", (48 * 1024 * 1024,))
        self.assertGreater(self.index.stat().st_size, 48 * 1024 * 1024)
        with self.index.open("rb") as handle:
            expected = hashlib.file_digest(handle, "sha256").hexdigest()

        tracemalloc.start()
        try:
            packet = self.extract(limit=1)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(packet["provenance"]["index_sha256"], expected)
        # The separate manifest reader may reserve up to 32 MiB while
        # reading. Even so, the packet extraction must remain below the
        # size of the index itself.
        self.assertLess(peak, 40 * 1024 * 1024)
        with self.index.open("rb") as handle:
            self.assertEqual(hashlib.file_digest(handle, "sha256").hexdigest(), expected)

    def test_extract_is_deterministic_blinded_and_provenance_bound(self):
        candidates = self.build_fixture()
        packet_a = self.extract(output=self.root / "packet-a.json")
        packet_b = self.extract(output=self.root / "packet-b.json")
        self.assertEqual(packet_a, packet_b)
        self.assertEqual(packet_a["schema_version"], 2)
        self.assertEqual(len(packet_a["candidates"]), 3)
        for name in ("rubric_sha256", "instructions_sha256", "review_schema_sha256", "continuation_protocol_sha256", "tool_source_sha256"):
            self.assertRegex(packet_a["protocol"][name], r"^[a-f0-9]{64}$")
        self.assertEqual(
            packet_a["protocol"]["tool_source_sha256"],
            hashlib.sha256(Path(review.__file__).read_bytes()).hexdigest(),
        )
        for name in ("manifest_sha256", "index_sha256", "candidate_queue_sha256"):
            self.assertRegex(packet_a["provenance"][name], r"^[a-f0-9]{64}$")
        self.assertEqual(packet_a["candidates"][0]["record_id"], candidates[0]["record_id"])
        serialized = json.dumps(packet_a)
        self.assertNotIn('"revised_status"', serialized)
        self.assertNotIn('"original_success"', serialized)
        for candidate in packet_a["candidates"]:
            for line in candidate["evidence_lines"]:
                record = line.get("record")
                if record is not None:
                    self.assertNotIn("success", record)
                    self.assertEqual(set(record), {
                        "bot", "timestamp", "context_projection", "context_projection_truncated", "context_sha256", "decision", "result", "result_sha256", "result_truncated", "system_prompt_sha256"
                    })
                    projection = "\n".join(item["text"] for item in record["context_projection"])
                    self.assertIn("Position:", projection)
                    self.assertNotIn("LAST 5 ACTIONS", projection)
                    self.assertNotIn("✓", projection)
                    self.assertNotIn("✗", projection)
                    self.assertNotIn("success=true", projection)

    def test_scaffold_rejects_conflicting_shared_evidence_and_rank(self):
        self.build_fixture()
        original = self.extract()
        first, second = original["candidates"][:2]
        def lines(candidate):
            return candidate["evidence_lines"] + [
                line for segment in candidate["extension_segments"]
                for line in segment["evidence_lines"]
            ]
        left = {line["line_no"]: line for line in lines(first)}
        shared = next(line["line_no"] for line in lines(second)
                      if line["availability"] == "available"
                      and line["line_no"] in left
                      and line["line_no"] != second["line_no"])
        for case, message in (("conflicting_evidence", "conflicting shared evidence"),
                              ("duplicate_rank", "candidate rank order"),
                              ("source_hash", "source hash is inconsistent")):
            with self.subTest(case=case):
                packet = json.loads(json.dumps(original))
                candidate = packet["candidates"][1]
                if case == "conflicting_evidence":
                    record = next(line["record"] for line in lines(candidate)
                                  if line["line_no"] == shared)
                    record["result"] = "different executor report"
                    record["result_sha256"] = hashlib.sha256(record["result"].encode()).hexdigest()
                    record["result_truncated"] = False
                elif case == "duplicate_rank":
                    candidate["candidate_rank"] = first["candidate_rank"]
                else:
                    candidate["source_sha256"] = "0" * 64
                    candidate["record_id"] = f'{"0" * 64}:{candidate["line_no"]}'
                packet["packet_sha256"] = review._hash_value({**packet, "packet_sha256": ""})
                path = self.root / f"{case}.json"
                path.write_text(json.dumps(packet))
                output = self.root / f"{case}-scaffold.json"
                result = subprocess.run([
                    sys.executable, str(Path(review.__file__)), "scaffold",
                    "--packet", str(path), "--reviewer", "a", "--model", "m",
                    "--output", str(output),
                ], capture_output=True, text=True, timeout=20)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(message, result.stderr)
                self.assertFalse(output.exists())
        # Unmodified extracted packet remains acceptable.
        create_scaffold(self.root / "packet.json", "a", "m", self.root / "valid-scaffold.json")

    def test_scaffold_cli_rejects_impossible_archive_tail_evidence(self):
        self.build_fixture()
        original = self.extract()
        observed = sorted({
            line["line_no"]
            for candidate in original["candidates"]
            for lines in [candidate["evidence_lines"]] + [
                segment["evidence_lines"] for segment in candidate["extension_segments"]
            ]
            for line in lines
            if line["availability"] == "available"
            and line["line_no"] not in {c["line_no"] for c in original["candidates"]}
            and line["line_no"] < max(c["line_no"] for c in original["candidates"])
        })
        self.assertTrue(observed)
        for availability in ("beyond_captured_end", "incomplete_tail"):
            with self.subTest(availability=availability):
                packet = copy.deepcopy(original)
                for candidate in packet["candidates"]:
                    for window, lines, flag in [
                        (candidate, candidate["evidence_lines"], "initial_window_censored"),
                        *((segment, segment["evidence_lines"], "censored")
                          for segment in candidate["extension_segments"]),
                    ]:
                        for line in lines:
                            if line["line_no"] == observed[0]:
                                line.update(availability=availability, record=None)
                        window[flag] = any(line["availability"] != "available" for line in lines)
                packet["packet_sha256"] = review._hash_value({**packet, "packet_sha256": ""})
                path = self.root / f"{availability}.json"
                path.write_text(json.dumps(packet))
                output = self.root / f"{availability}-scaffold.json"
                result = subprocess.run([
                    sys.executable, str(Path(review.__file__)), "scaffold",
                    "--packet", str(path), "--reviewer", "a", "--model", "m",
                    "--output", str(output),
                ], capture_output=True, text=True, timeout=20)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("packet archive tail evidence is inconsistent", result.stderr)
                self.assertFalse(output.exists())
        create_scaffold(self.root / "packet.json", "a", "m", self.root / "valid-scaffold.json")

    def test_schema_identity_covers_required_fields_and_tool_source(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        changed = copy.deepcopy(packet["review_schema"])
        changed["item_fields"].append("new_required_field")
        self.assertNotEqual(
            review._hash_value(packet["review_schema"]), review._hash_value(changed)
        )

        tampered = copy.deepcopy(packet)
        tampered["protocol"]["tool_source_sha256"] = "0" * 64
        tampered["packet_sha256"] = review._hash_value({**tampered, "packet_sha256": ""})
        tampered_path = self.root / "tampered-packet.json"
        tampered_path.write_text(json.dumps(tampered), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "tool source"):
            create_scaffold(tampered_path, "reviewer-a", "model-a", self.root / "bad.json")

    def test_packet_validation_enforces_frozen_evidence_layout(self):
        self.build_fixture()
        original = self.extract(limit=1)

        def check(case, edit, message):
            packet = copy.deepcopy(original)
            edit(packet["candidates"][0])
            packet["packet_sha256"] = review._hash_value(
                {**packet, "packet_sha256": ""}
            )
            path = self.root / "layout-case.json"
            path.write_text(json.dumps(packet), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, message):
                create_scaffold(path, "a", "m", self.root / f"unused-{case}.json")

        def shorten_initial(candidate):
            candidate["initial_window"]["end_line"] -= 1
            candidate["evidence_lines"].pop()

        def shorten_extension(candidate):
            segment = candidate["extension_segments"][0]
            segment["end_line"] -= 1
            segment["evidence_lines"].pop()

        def remove_main_evidence(candidate):
            line = next(line for line in candidate["evidence_lines"]
                        if line["line_no"] == candidate["line_no"])
            line.update(availability="invalid_json", record=None)
            candidate["initial_window_censored"] = True

        for case, (edit, message) in enumerate((
            (shorten_initial, "initial window.*frozen"),
            (shorten_extension, "extension layout.*frozen"),
            (lambda c: c["extension_segments"].pop(), "extension layout.*frozen"),
            (lambda c: c["extension_segments"].reverse(), "extension layout.*frozen"),
            (lambda c: c.update(initial_window_censored=not c["initial_window_censored"]),
             "initial censor flag"),
            (lambda c: c["extension_segments"][0].update(
                censored=not c["extension_segments"][0]["censored"]), "extension censor flag"),
            (remove_main_evidence, "main line is unavailable"),
        )):
            with self.subTest(message=message, edit=edit):
                check(case, edit, message)

    def test_packet_validation_enforces_utf8_result_byte_limit(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        main = next(
            line["record"] for line in packet["candidates"][0]["evidence_lines"]
            if line["line_no"] == packet["candidates"][0]["line_no"]
        )
        main["result"] = "😀" * 70_000
        main["result_sha256"] = hashlib.sha256(
            main["result"].encode("utf-8")
        ).hexdigest()
        packet["packet_sha256"] = review._hash_value({**packet, "packet_sha256": ""})
        path = self.root / "oversized-result-packet.json"
        path.write_text(json.dumps(packet), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "result.*UTF-8 byte limit"):
            create_scaffold(path, "reviewer-a", "model-a", self.root / "bad-result.json")

    def test_packet_validation_enforces_aggregate_context_byte_limit(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        cases = [
            [{"context_line": 1, "text": "😀" * 4_000}],
            [
                {"context_line": number, "text": "a" * 1_000}
                for number in range(1, 14)
            ],
        ]
        for number, projection in enumerate(cases, 1):
            mutated = copy.deepcopy(packet)
            record = next(
                line["record"] for line in mutated["candidates"][0]["evidence_lines"]
                if line["line_no"] == mutated["candidates"][0]["line_no"]
            )
            record["context_projection"] = projection
            mutated["packet_sha256"] = review._hash_value(
                {**mutated, "packet_sha256": ""}
            )
            path = self.root / f"oversized-context-{number}.json"
            path.write_text(json.dumps(mutated), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "context projection.*UTF-8 byte limit"):
                create_scaffold(
                    path, "reviewer-a", "model-a",
                    self.root / f"bad-context-{number}.json",
                )

    def test_scaffold_cli_rejects_overlapping_candidate_initial_windows(self):
        candidates = self.build_fixture()
        by_line = {item["line_no"]: item for item in candidates}
        queue = json.loads(self.queue.read_text())
        queue["candidates"] = [by_line[8], by_line[9]]
        self.queue.write_text(json.dumps(queue))
        packet_path = self.root / "overlap.json"
        # Emulate an incorrectly produced, internally hash-consistent packet.
        with patch.object(review, "_overlaps", return_value=False):
            self.extract(limit=2, output=packet_path)
        output = self.root / "scaffold.json"
        result = subprocess.run(
            [sys.executable, str(Path(review.__file__)), "scaffold",
             "--packet", str(packet_path), "--reviewer", "a",
             "--model", "fixture", "--output", str(output)],
            capture_output=True, text=True, timeout=20,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("packet initial windows overlap", result.stderr)
        self.assertFalse(output.exists())

    def test_extract_skips_windows_overlapping_earlier_candidates(self):
        candidates = self.build_fixture(18)
        by_line = {item["line_no"]: item for item in candidates}
        ordered = [by_line[5], by_line[6], by_line[15]]
        self.queue.write_text(json.dumps({
            "schema_version": 1, "seed": "review-test", "candidates": ordered,
        }, sort_keys=True), encoding="utf-8")
        packet = self.extract(start_rank=2, limit=1)
        self.assertEqual(packet["candidates"][0]["candidate_rank"], 3)
        self.assertEqual(packet["candidates"][0]["line_no"], 15)

    def test_extract_rejects_candidate_tampering_and_existing_output(self):
        self.build_fixture()
        doc = json.loads(self.queue.read_text(encoding="utf-8"))
        doc["candidates"][0]["bot"] = "Forged"
        self.queue.write_text(json.dumps(doc), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "candidate.*index|index.*candidate"):
            self.extract()
        existing = self.root / "existing.json"
        existing.write_text("preserve", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            self.extract(output=existing)
        self.assertEqual(existing.read_text(encoding="utf-8"), "preserve")

    def test_extraction_binds_candidate_to_archive_not_only_index(self):
        self.build_fixture()
        doc = json.loads(self.queue.read_text())
        candidate = doc["candidates"][0]
        # A stale/rebuilt derivative queue and index can agree with each
        # other while describing a different actor/action than the raw line.
        candidate["bot"] = "Wrong bot"
        with sqlite3.connect(self.index) as db:
            db.execute("UPDATE records SET bot=? WHERE id=?", (candidate["bot"], candidate["record_id"]))
        self.queue.write_text(json.dumps(doc))
        output = self.root / "packet.json"
        snapshots = [path.read_bytes() for path in (self.manifest, self.source, self.index, self.queue)]
        result = subprocess.run([
            sys.executable, str(Path(review.__file__)), "extract",
            "--manifest", str(self.manifest), "--index", str(self.index),
            "--candidates", str(self.queue), "--rubric", str(self.rubric),
            "--start-rank", "1", "--limit", "1", "--output", str(output),
        ], capture_output=True, text=True, timeout=20)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("candidate identity does not match archive evidence", result.stderr)
        self.assertFalse(output.exists())
        self.assertEqual([path.read_bytes() for path in (self.manifest, self.source, self.index, self.queue)], snapshots)

    def test_rehashed_packet_cannot_relabel_sampled_evidence(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        for field, replacement in (
            ("bot", "Wrong bot"), ("timestamp", "2026-09-12T00:00:00Z"),
            ("action", "wrong_action"), ("record_id", "wrong-record-id"),
            ("session_id", "wrong-session"),
        ):
            with self.subTest(field=field):
                modified = copy.deepcopy(packet)
                modified["candidates"][0][field] = replacement
                modified["packet_sha256"] = review._hash_value({**modified, "packet_sha256": ""})
                path = self.root / ("forged-" + field + ".json")
                path.write_text(json.dumps(modified))
                output = self.root / ("scaffold-" + field + ".json")
                with self.assertRaisesRegex(ValueError, "candidate identity does not match archive evidence"):
                    create_scaffold(path, "reviewer-a", "model-a", output)
                self.assertFalse(output.exists())

    def valid_review_document(self, packet):
        reviews = []
        for candidate in packet["candidates"]:
            citation = {
                "id": "c1",
                "source_relpath": candidate["source_relpath"],
                "start_line": candidate["line_no"],
                "end_line": candidate["line_no"],
            }
            reviews.append({
                "record_id": candidate["record_id"],
                "review_number": candidate["review_number"],
                "reviewer": "reviewer-a",
                "model": "local-review-model",
                "reviewed_at_utc": "2026-09-12T18:00:00Z",
                "label_version": "historical-review-v2",
                "evidence_quality": "reviewed",
                "disposition": "development_only",
                "provenance": {
                    "packet_sha256": packet["packet_sha256"],
                    "manifest_sha256": packet["provenance"]["manifest_sha256"],
                    "index_sha256": packet["provenance"]["index_sha256"],
                    "candidate_queue_sha256": packet["provenance"]["candidate_queue_sha256"],
                    "source_relpath": candidate["source_relpath"],
                    "source_sha256": candidate["source_sha256"],
                    "line_no": candidate["line_no"],
                },
                "extension_reads": [],
                "citations": [citation],
                "executor_reported": {
                    "status": "unknown",
                    "summary": "The result is a report without independent verification.",
                    "citation_ids": ["c1"],
                },
                "precondition": {
                    "observation": "ambiguous",
                    "summary": "The prior state is incomplete.",
                    "citation_ids": ["c1"],
                },
                "postcondition": {
                    "observation": "not_observed",
                    "summary": "No independent postcondition is present.",
                    "citation_ids": [],
                },
                "attribution": {
                    "confidence": "unknown",
                    "attributable_outcome": "unknown",
                    "rationale": "The executor report alone cannot establish causation.",
                    "citation_ids": ["c1"],
                },
                "mission": {
                    "predicate": "collect food",
                    "progress": "unknown",
                    "already_satisfied_before_action": None,
                    "rationale": "The mission postcondition is not independently observed.",
                    "citation_ids": ["c1"],
                },
                "insufficient_evidence_reasons": ["missing_postcondition"],
                "terminal_or_censoring_note": "Continuation does not establish a terminal postcondition.",
                "privacy_flags": [],
                "shared_world_group": None,
            })
        return {
            "schema_version": 2,
            "packet_sha256": packet["packet_sha256"],
            "protocol": copy.deepcopy(packet["protocol"]),
            "reviews": reviews,
        }

    def write_review(self, packet, name="review.json"):
        path = self.root / name
        path.write_text(json.dumps(self.valid_review_document(packet)), encoding="utf-8")
        return path

    def test_validate_accepts_strict_complete_review(self):
        self.build_fixture()
        packet = self.extract()
        summary = validate_reviews(self.root / "packet.json", self.write_review(packet))
        self.assertEqual(summary, {"records": 3, "schema_version": 2, "status": "valid"})

    def test_validate_rejects_missing_provenance_promotions_and_preexisting_credit(self):
        self.build_fixture()
        packet = self.extract()
        cases = []
        review = self.valid_review_document(packet)
        del review["reviews"][0]["provenance"]["source_sha256"]
        cases.append((review, "provenance"))
        review = self.valid_review_document(packet)
        review["reviews"][0]["evidence_quality"] = "verified"
        cases.append((review, "evidence_quality|verified"))
        review = self.valid_review_document(packet)
        review["reviews"][0]["gold"] = True
        cases.append((review, "unexpected|gold"))
        review = self.valid_review_document(packet)
        review["reviews"][0]["mission"].update({
            "progress": "achieved", "already_satisfied_before_action": True
        })
        cases.append((review, "already satisfied|pre-existing"))
        for number, (document, pattern) in enumerate(cases):
            path = self.root / f"invalid-{number}.json"
            path.write_text(json.dumps(document), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, pattern):
                validate_reviews(self.root / "packet.json", path)

    def test_validate_rejects_forced_known_outcome_without_postcondition(self):
        self.build_fixture()
        packet = self.extract()
        review = self.valid_review_document(packet)
        review["reviews"][0]["attribution"].update({
            "confidence": "high", "attributable_outcome": "succeeded"
        })
        review["reviews"][0]["insufficient_evidence_reasons"] = []
        path = self.root / "forced.json"
        path.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "postcondition"):
            validate_reviews(self.root / "packet.json", path)

    def test_validate_enforces_coverage_citations_and_extension_reads(self):
        self.build_fixture()
        packet = self.extract()
        review = self.valid_review_document(packet)
        review["reviews"].pop()
        missing = self.root / "missing-coverage.json"
        missing.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "coverage"):
            validate_reviews(self.root / "packet.json", missing)
        review = self.valid_review_document(packet)
        candidate = packet["candidates"][0]
        segment = candidate["extension_segments"][0]
        review["reviews"][0]["citations"][0].update({
            "start_line": segment["start_line"], "end_line": segment["start_line"]
        })
        unread = self.root / "unread-extension.json"
        unread.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "extension"):
            validate_reviews(self.root / "packet.json", unread)
        review["reviews"][0]["extension_reads"] = [segment["segment_id"]]
        unread.write_text(json.dumps(review), encoding="utf-8")
        self.assertEqual(validate_reviews(self.root / "packet.json", unread)["status"], "valid")

    def test_compare_reports_raw_per_status_and_abstention_without_adjudication(self):
        self.build_fixture()
        packet = self.extract(limit=2)
        review_a = self.valid_review_document(packet)
        review_b = self.valid_review_document(packet)
        for item in review_b["reviews"]:
            item["reviewer"] = "reviewer-b"
            item["model"] = "other-local-model"
        review_b["reviews"][0]["executor_reported"]["status"] = "failed"
        path_a, path_b = self.root / "a.json", self.root / "b.json"
        path_a.write_text(json.dumps(review_a), encoding="utf-8")
        path_b.write_text(json.dumps(review_b), encoding="utf-8")
        output = self.root / "comparison.json"
        comparison = compare_reviews(self.root / "packet.json", path_a, path_b, output)
        self.assertEqual(comparison["candidate_count"], 2)
        metric = comparison["agreement"]["executor_reported"]
        self.assertEqual(metric["raw_agreement_count"], 1)
        self.assertEqual(metric["either_abstained_count"], 2)
        self.assertEqual(metric["reviewer_a_abstention_rate"], 1.0)
        self.assertEqual(metric["reviewer_b_abstention_rate"], 0.5)
        self.assertEqual(metric["either_abstained_rate"], 1.0)
        self.assertEqual(metric["both_abstained_rate"], 0.5)
        self.assertIn("unknown", metric["per_status"])
        self.assertEqual(comparison["adjudication"], {
            "included": False, "status": "separate_required"
        })
        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), comparison)
        with self.assertRaises(FileExistsError):
            compare_reviews(self.root / "packet.json", path_a, path_b, output)


    def test_scaffold_prefills_identity_and_provenance_but_not_judgments(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        scaffold_path = self.root / "scaffold.json"
        scaffold = create_scaffold(
            self.root / "packet.json", "reviewer-a", "local-model", scaffold_path
        )
        item = scaffold["reviews"][0]
        self.assertEqual(item["reviewer"], "reviewer-a")
        self.assertEqual(item["provenance"]["packet_sha256"], packet["packet_sha256"])
        self.assertIsNone(item["reviewed_at_utc"])
        self.assertIsNone(item["executor_reported"]["status"])
        self.assertIsNone(item["attribution"]["attributable_outcome"])
        with self.assertRaisesRegex(ValueError, "reviewed_at_utc|invalid value"):
            validate_reviews(self.root / "packet.json", scaffold_path)

    def test_validate_rejects_boolean_identity_and_uncited_known_claim(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        review = self.valid_review_document(packet)
        review["reviews"][0]["review_number"] = True
        bool_path = self.root / "bool.json"
        bool_path.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "review_number"):
            validate_reviews(self.root / "packet.json", bool_path)

        review = self.valid_review_document(packet)
        review["reviews"][0]["executor_reported"] = {
            "status": "failed",
            "summary": "The executor explicitly reported failure.",
            "citation_ids": [],
        }
        uncited_path = self.root / "uncited.json"
        uncited_path.write_text(json.dumps(review), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "citation"):
            validate_reviews(self.root / "packet.json", uncited_path)

    def test_validate_requires_citation_for_stated_mission_predicate(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        document = self.valid_review_document(packet)
        document["reviews"][0]["mission"]["citation_ids"] = []
        path = self.root / "uncited-mission.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "mission.*citation"):
            validate_reviews(self.root / "packet.json", path)

    def test_validate_rejects_unbounded_citation_and_unqualified_world_group(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        document = self.valid_review_document(packet)
        document["reviews"][0]["citations"][0]["end_line"] = 1_000_000_000
        path = self.root / "huge-citation.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "citation span"):
            validate_reviews(self.root / "packet.json", path)

        document = self.valid_review_document(packet)
        document["reviews"][0]["shared_world_group"] = "campaign-one"
        path = self.root / "unqualified-group.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "derived:"):
            validate_reviews(self.root / "packet.json", path)

    def test_vacuous_unknown_agreement_never_marks_bulk_ready(self):
        self.build_fixture()
        packet = self.extract(limit=1)
        review_a = self.valid_review_document(packet)
        review_b = self.valid_review_document(packet)
        review_b["reviews"][0]["reviewer"] = "reviewer-b"
        left = self.root / "unknown-a.json"
        right = self.root / "unknown-b.json"
        left.write_text(json.dumps(review_a), encoding="utf-8")
        right.write_text(json.dumps(review_b), encoding="utf-8")
        result = compare_reviews(
            self.root / "packet.json", left, right, self.root / "unknown-comparison.json"
        )
        self.assertTrue(result["primary_gate"]["calibration_agreement_pass"])
        self.assertTrue(result["primary_gate"]["vacuous_all_abstained"])
        self.assertEqual(result["primary_gate"]["informative_coverage_rate"], 0)
        self.assertFalse(result["primary_gate"]["bulk_labeling_ready"])


if __name__ == "__main__":
    unittest.main()
