import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools.benchmark.runner import BenchmarkError
from tools.benchmark.verify_report import _review_queue, verify_report


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tools" / "benchmark" / "fixtures" / "mock-pilot"


class VerifyReportCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bundle = Path(self.tmp.name) / "bundle"
        shutil.copytree(FIXTURE, self.bundle)
        self.manifest = self.bundle / "experiment.json"
        self.report = Path(self.tmp.name) / "report.json"
        generated = self.run_module(
            "runner", "run", "--manifest", str(self.manifest),
            "--output", str(self.report),
        )
        self.assertEqual(generated.returncode, 0, generated.stderr)
        self.original = self.report.read_bytes()

    def run_module(self, module, *args):
        return subprocess.run(
            [sys.executable, "-m", f"tools.benchmark.{module}", *args],
            cwd=ROOT, capture_output=True, text=True, timeout=20,
        )

    def verify(self, report=None):
        return self.run_module(
            "verify_report", "--manifest", str(self.manifest),
            "--report", str(self.report if report is None else report),
        )

    def assert_rejected_unchanged(self, payload):
        self.report.write_bytes(payload)
        result = self.verify()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("differs from canonical recomputation", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.report.read_bytes(), payload)

    def test_recomputes_actual_runner_output_without_rewriting_it(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(hashlib.sha256(self.original).hexdigest(), result.stdout)
        self.assertEqual(self.report.read_bytes(), self.original)

    def test_verified_markdown_summary_reports_coverage_and_uncertainty(self):
        args = ("--manifest", str(self.manifest), "--report", str(self.report), "--summary")
        result = self.run_module("verify_report", *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(self.original)
        self.assertIn("synthetic_mock", result.stdout)
        self.assertIn("Not evidence of live Minecraft outcomes", result.stdout)
        self.assertIn(hashlib.sha256(self.original).hexdigest(), result.stdout)
        for row in report["summary"]["conditions"]:
            self.assertIn(
                f"| {row['condition_id']} | {row['completed']}/{row['trials']} | "
                f"{row['scored_trials']}/{row['trials']} |", result.stdout,
            )
        for pair in report["summary"]["paired_comparisons"]:
            self.assertIn(f"| {pair['candidate_condition']} | {pair['pair_count']} |", result.stdout)
            cluster = pair["seed_cluster_uncertainty"]
            self.assertIn(f"{cluster['lower']:+.2%} to {cluster['upper']:+.2%}", result.stdout)
        self.assertIn("Joint outcomes (matching recorded start + both scored)", result.stdout)
        for pair in report["summary"]["paired_comparisons"]:
            counts = pair["matching_start_scored_pair_outcomes"]
            self.assertIn(
                f"| {pair['candidate_condition']} | {counts['both_completed']} | "
                f"{counts['candidate_only_completed']} | {counts['baseline_only_completed']} | "
                f"{counts['neither_completed']} |", result.stdout,
            )
        self.assertEqual(self.run_module("verify_report", *args).stdout, result.stdout)
        self.assertEqual(self.report.read_bytes(), self.original)
        self.report.write_bytes(self.original.replace(b'"trial_count": 60', b'"trial_count": 61'))
        result = self.run_module("verify_report", *args)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_review_queue_identifies_evidence_gaps_and_unequal_starts(self):
        args = ("--manifest", str(self.manifest), "--report", str(self.report), "--review-queue")
        result = self.run_module("verify_report", *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        queue = json.loads(result.stdout)
        report = json.loads(self.original)
        self.assertEqual(queue["report_sha256"], hashlib.sha256(self.original).hexdigest())
        self.assertEqual(queue["evidence_class"], "synthetic_mock")
        self.assertEqual(queue["claims_live_minecraft_outcomes"], False)
        pending = queue["unscored_trials"]
        self.assertEqual(len(pending), 8)
        self.assertEqual({r["status"] for r in pending},
                         {"missing_telemetry", "interrupted", "invalid_initial"})
        expected = [row for row in report["runs"] if row["status"] not in
                    ("completed", "failed", "timed_out")]
        for entry, row in zip(pending, expected):
            self.assertEqual(entry, {field: row[field] for field in (
                "run_id", "scenario_id", "condition_id", "seed", "status",
                "reason_code", "source_ref")})
        comparisons = queue["start_evidence_gaps"]
        self.assertEqual(len(comparisons), 4)
        self.assertTrue(all(row["start_status"] == "different" for row in comparisons))
        by_id = {row["run_id"]: row for row in report["runs"]}
        for pair in comparisons:
            before = by_id[pair["baseline_run_id"]]
            after = by_id[pair["candidate_run_id"]]
            self.assertEqual((before["scenario_id"], before["seed"]),
                             (after["scenario_id"], after["seed"]))
            self.assertNotEqual(before["recorded_actor_start_sha256"],
                                after["recorded_actor_start_sha256"])
        self.assertEqual(self.run_module("verify_report", *args).stdout, result.stdout)
        self.assertEqual(self.report.read_bytes(), self.original)
        self.report.write_bytes(self.original.replace(b'"trial_count": 60', b'"trial_count": 61'))
        result = self.run_module("verify_report", *args)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_review_queue_does_not_rescan_all_candidates_for_each_pair(self):
        # Scale the frozen report to many conditions without live workloads.
        report = json.loads(self.original)
        baseline = [r for r in report["runs"] if r["condition_id"] == "baseline"]
        rows = list(baseline)
        comparisons = []
        for index in range(64):
            condition = f"candidate-{index}"
            comparisons.append({"baseline_condition": "baseline",
                                "candidate_condition": condition})
            for row in baseline:
                rows.append({**row, "condition_id": condition,
                             "run_id": f'{condition}-{row["run_id"]}',
                             "recorded_actor_start_sha256": "a" * 64})
        class CountingRows(list):
            visits = 0
            def __iter__(self):
                for row in super().__iter__():
                    self.visits += 1
                    yield row

        report["runs"] = counted = CountingRows(rows)
        report["summary"]["paired_comparisons"] = comparisons
        queue = _review_queue("digest", report)
        self.assertEqual(len(queue["start_evidence_gaps"]), len(baseline) * 64)
        self.assertEqual(queue["start_evidence_gaps"][0]["candidate_condition"], "candidate-0")
        self.assertEqual(queue["start_evidence_gaps"][-1]["candidate_condition"], "candidate-63")
        self.assertLessEqual(counted.visits, len(rows) * 3)

    def test_review_queue_distinguishes_missing_start_from_equal_start(self):
        observation = self.bundle / "observations.json"
        document = json.loads(observation.read_text())
        run = next(row for row in document["runs"] if row["run_id"] == "navigate-baseline-44")
        run["initial_state"] = {}
        observation.write_text(json.dumps(document))
        manifest = json.loads(self.manifest.read_text())
        manifest["observation_manifest"]["sha256"] = hashlib.sha256(
            observation.read_bytes()).hexdigest()
        self.manifest.write_text(json.dumps(manifest))
        report_path = self.report.with_name("missing-start.json")
        generated = self.run_module("runner", "run", "--manifest", str(self.manifest),
                                    "--output", str(report_path))
        self.assertEqual(generated.returncode, 0, generated.stderr)
        result = self.run_module("verify_report", "--manifest", str(self.manifest),
                                 "--report", str(report_path), "--review-queue")
        self.assertEqual(result.returncode, 0, result.stderr)
        queue = json.loads(result.stdout)
        pairs = [row for row in queue["start_evidence_gaps"]
                 if row["baseline_run_id"] == run["run_id"]]
        self.assertEqual(len(pairs), 2)
        self.assertTrue(all(row["start_status"] == "unavailable" for row in pairs))
        self.assertIn(run["run_id"], {r["run_id"] for r in queue["unscored_trials"]})
        self.assertNotIn("navigate-baseline-33", {r["run_id"] for r in queue["unscored_trials"]})

    def test_forged_success_and_forged_provenance_are_rejected(self):
        for alteration in ("status", "summary", "provenance"):
            with self.subTest(alteration=alteration):
                document = json.loads(self.original)
                if alteration == "status":
                    row = next(row for row in document["runs"] if row["status"] == "failed")
                    row["status"] = "completed"
                elif alteration == "summary":
                    document["summary"]["trial_count"] += 1
                else:
                    document["claims_live_minecraft_outcomes"] = True
                self.assert_rejected_unchanged(
                    (json.dumps(document, indent=2, sort_keys=True) + "\n").encode()
                )

    def test_truncated_reformatted_duplicate_and_appended_bytes_are_rejected(self):
        for payload in (
            self.original[:-1],
            json.dumps(json.loads(self.original)).encode(),
            b'{"schema_version":1,"schema_version":1}',
            self.original + b"x" * (1024 * 1024),
        ):
            with self.subTest(length=len(payload)):
                self.assert_rejected_unchanged(payload)

    def test_missing_and_nonfile_report_fail_without_creating_anything(self):
        missing = self.report.with_name("missing.json")
        for path in (missing, self.report.parent):
            result = self.verify(path)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("not a regular file", result.stderr)
        self.assertFalse(missing.exists())

    def test_symlink_to_exact_report_is_not_a_verifiable_artifact(self):
        link = self.report.with_name("alias.json")
        try:
            link.symlink_to(self.report)
        except (NotImplementedError, OSError):
            self.skipTest("symlink creation unavailable")
        result = self.verify(link)
        self.assertEqual(result.returncode, 2, result.stdout)
        self.assertIn("not a regular file", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertTrue(link.is_symlink())
        self.assertEqual(self.report.read_bytes(), self.original)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "FIFO unavailable")
    def test_fifo_report_is_rejected_without_waiting_for_writer(self):
        fifo = self.report.with_name("pipe.json")
        os.mkfifo(fifo)
        result = self.verify(fifo)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("not a regular file", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_path_replaced_by_identical_bytes_after_inspection_is_rejected(self):
        replacement = self.report.with_name("replacement.json")
        replacement.write_bytes(self.original)
        original_lstat = Path.lstat

        def swap_after_inspection(path):
            observed = original_lstat(path)
            if path == self.report:
                os.replace(replacement, self.report)
            return observed

        with patch.object(Path, "lstat", swap_after_inspection):
            with self.assertRaisesRegex(BenchmarkError, "report changed"):
                verify_report(self.manifest, self.report)
        self.assertEqual(self.report.read_bytes(), self.original)

    def test_same_inode_changed_after_open_is_rejected_even_if_bytes_match(self):
        original_fstat = os.fstat
        observed = self.report.stat()
        mutated = False

        def change_after_open(fd):
            nonlocal mutated
            info = original_fstat(fd)
            if os.path.samestat(info, observed) and not mutated:
                mutated = True
                os.utime(self.report, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000))
            return info

        with patch("os.fstat", change_after_open):
            with self.assertRaisesRegex(BenchmarkError, "report changed"):
                verify_report(self.manifest, self.report)
        self.assertTrue(mutated)
        self.assertEqual(self.report.read_bytes(), self.original)

    def test_path_replaced_after_open_cannot_verify_stale_descriptor(self):
        replacement = self.report.with_name("replacement.json")
        replacement.write_bytes(b"not canonical")
        original_fstat = os.fstat
        observed = self.report.stat()
        mutated = False

        def swap_after_open(fd):
            nonlocal mutated
            info = original_fstat(fd)
            if os.path.samestat(info, observed) and not mutated:
                mutated = True
                os.replace(replacement, self.report)
            return info

        with patch("os.fstat", swap_after_open):
            with self.assertRaisesRegex(BenchmarkError, "report changed"):
                verify_report(self.manifest, self.report)
        self.assertTrue(mutated)
        self.assertEqual(self.report.read_bytes(), b"not canonical")

    def test_input_path_errors_fail_closed_in_runner_and_verifier(self):
        original_manifest = self.manifest.read_bytes()
        output = self.report.with_name("new-report.json")
        # A moved bundle, damaged directory tree, or invalid exporter reference
        # must produce the same controlled error in both public entry points.
        direct_paths = (
            self.bundle / ("x" * 300),
            self.manifest / "child.json",
        )
        references = ("x" * 300, "model.json/child.json", "bad\x00name.json")
        for path, reference in (
            *((path, None) for path in direct_paths),
            *((self.manifest, reference) for reference in references),
        ):
            self.manifest.write_bytes(original_manifest)
            if reference is not None:
                manifest = json.loads(original_manifest)
                manifest["model_manifest"]["path"] = reference
                self.manifest.write_text(json.dumps(manifest), encoding="utf-8")
            before = self.manifest.read_bytes()
            for module, args in (
                ("runner", ("validate", "--manifest", str(path))),
                ("runner", ("run", "--manifest", str(path), "--output", str(output))),
                ("verify_report", ("--manifest", str(path), "--report", str(self.report))),
            ):
                with self.subTest(path=path, reference=reference, module=module, args=args):
                    result = self.run_module(module, *args)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("benchmark error:", result.stderr)
                    self.assertIn("model_manifest" if reference is not None else "experiment", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(result.stdout, "")
                    self.assertFalse(output.exists())
                    self.assertEqual(self.report.read_bytes(), self.original)
                    self.assertEqual(self.manifest.read_bytes(), before)

    def test_a_different_valid_frozen_bundle_rejects_original_report(self):
        observation = self.bundle / "observations.json"
        document = json.loads(observation.read_text())
        document["runs"][0]["model_self_report"] = "different synthetic observation"
        observation.write_text(json.dumps(document))
        manifest = json.loads(self.manifest.read_text())
        manifest["observation_manifest"]["sha256"] = hashlib.sha256(
            observation.read_bytes()
        ).hexdigest()
        self.manifest.write_text(json.dumps(manifest))
        result = self.verify()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("differs from canonical recomputation", result.stderr)
        self.assertEqual(self.report.read_bytes(), self.original)

    def assert_invalid_bundle_encoding(self, transform, diagnostic):
        original_manifest = (FIXTURE / "experiment.json").read_bytes()
        model = self.bundle / "model.json"
        original_model = (FIXTURE / "model.json").read_bytes()
        missing = self.report.with_name("invalid-report.json")
        for label, target in (
            ("experiment", self.manifest),
            ("model_manifest", model),
        ):
            with self.subTest(label=label):
                self.manifest.write_bytes(original_manifest)
                model.write_bytes(original_model)
                target.write_bytes(transform(target.read_bytes()))
                if target == model:
                    manifest = json.loads(original_manifest)
                    manifest["model_manifest"]["sha256"] = hashlib.sha256(
                        model.read_bytes()
                    ).hexdigest()
                    self.manifest.write_text(json.dumps(manifest), encoding="utf-8")
                for module, arguments in (
                    ("runner", ("validate", "--manifest", str(self.manifest))),
                    ("runner", (
                        "run", "--manifest", str(self.manifest), "--output", str(missing),
                    )),
                    ("verify_report", (
                        "--manifest", str(self.manifest), "--report", str(self.report),
                    )),
                ):
                    result = self.run_module(module, *arguments)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(f"{label} {diagnostic}", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(result.stdout, "")
                    self.assertFalse(missing.exists())
                    self.assertEqual(self.report.read_bytes(), self.original)

    def test_non_utf8_json_fails_at_both_cli_entry_points(self):
        for encoding in ("utf-16", "utf-16-le", "utf-32", "utf-32-be"):
            with self.subTest(encoding=encoding):
                self.assert_invalid_bundle_encoding(
                    lambda raw: raw.decode("utf-8").encode(encoding),
                    "is not valid UTF-8 JSON",
                )

    def test_parser_integer_limit_fails_at_both_cli_entry_points(self):
        limit = getattr(sys, "get_int_max_str_digits", lambda: 0)()
        if not limit or limit > 100_000:
            self.skipTest("runtime does not impose a practical JSON integer limit")
        self.assert_invalid_bundle_encoding(
            lambda raw: b'{"extra":' + b"9" * (limit + 1) + b"," + raw.lstrip()[1:],
            "contains an integer exceeding parser limits",
        )

    def test_utf8_bom_and_ordinary_large_integer_remain_supported(self):
        model = self.bundle / "model.json"
        payload = b'{"extra":' + b"9" * 100 + b"," + model.read_bytes().lstrip()[1:]
        model.write_bytes(b"\xef\xbb\xbf" + payload)
        manifest = json.loads(self.manifest.read_text())
        manifest["model_manifest"]["sha256"] = hashlib.sha256(model.read_bytes()).hexdigest()
        self.manifest.write_bytes(
            b"\xef\xbb\xbf" + json.dumps(manifest).encode("utf-8")
        )
        output = self.report.with_name("valid-bom.json")
        result = self.run_module(
            "runner", "run", "--manifest", str(self.manifest), "--output", str(output),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(output.read_bytes())["provenance"]["model"]["extra"],
                         int("9" * 100))
        result = self.verify(output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(hashlib.sha256(output.read_bytes()).hexdigest(), result.stdout)

    def test_tampered_input_bundle_cannot_validate_even_original_report(self):
        observation = self.bundle / "observations.json"
        observation.write_bytes(observation.read_bytes() + b"\n")
        result = self.verify()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("observation_manifest hash mismatch", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.report.read_bytes(), self.original)


if __name__ == "__main__":
    unittest.main()
