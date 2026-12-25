import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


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
