import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace

from tools.benchmark.runner import BenchmarkError, _condition_seed_summaries, _paired_comparison, _summarize, run_benchmark


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tools" / "benchmark" / "fixtures" / "mock-pilot" / "experiment.json"


class RunnerTests(unittest.TestCase):
    def test_frozen_iron_pickaxe_trials_require_independent_craft_and_fresh_inventory(self):
        report = run_benchmark(FIXTURE)
        self.assertEqual(report["evidence_class"], "synthetic_mock")
        rows = {
            (row["condition_id"], row["seed"]): row
            for row in report["runs"] if row["scenario_id"] == "iron-pickaxe"
        }
        expected = {
            "baseline": ("crafted", "unproven", "preloaded", "missing"),
            "coordination": ("crafted", "unproven", "crafted", "missing"),
            "coaching": ("crafted", "unproven", "crafted", "not_retained"),
        }
        outcomes = {
            "crafted": ("completed", "observed_recipe_completion"),
            "unproven": ("failed", "craft_evidence_missing"),
            "preloaded": ("invalid_initial", "craft_output_present_at_reset"),
            "missing": ("missing_telemetry", "predicate_observation_missing"),
            "not_retained": ("failed", "predicate_not_met"),
        }
        self.assertEqual(len(rows), 12)
        for condition, cases in expected.items():
            for seed, case in zip((11, 22, 33, 44), cases):
                with self.subTest(condition=condition, seed=seed):
                    row = rows[condition, seed]
                    self.assertEqual((row["status"], row["reason_code"]), outcomes[case])
                    if case == "crafted":
                        self.assertEqual(
                            row["predicate"]["evidence"]["matching_event_ids"],
                            [f'{row["run_id"]}-craft-1'],
                        )

    def test_cli_rejects_malformed_supplied_streams_even_with_other_missing_evidence(self):
        mutations = (
            ("iron-pickaxe-baseline-33", "observed_crafts", "preloaded"),
            ("handoff-coordination-11", "observed_transfers", "missing_actor"),
            ("recover-coordination-11", "observed_recovery_attempts", "missing_injections"),
            ("recover-coordination-11", "observed_injections", "missing_attempts"),
            ("iron-pickaxe-baseline-33", "observed_crafts", "malformed_reset"),
        )
        for run_id, stream, context in mutations:
            with self.subTest(run_id=run_id, stream=stream, context=context):
                with tempfile.TemporaryDirectory() as raw:
                    root = Path(raw)
                    self.copy_fixture(root)
                    path = root / "observations.json"
                    observations = json.loads(path.read_text())
                    row = next(r for r in observations["runs"] if r["run_id"] == run_id)
                    if context == "malformed_reset":
                        row["initial_state"][stream] = [{"event_id": ""}]
                        row["final_state"].pop(stream)
                    else:
                        row["final_state"][stream].append(copy.deepcopy(row["final_state"][stream][0]))
                        if context == "missing_actor":
                            row["final_state"].pop("actors")
                        elif context == "missing_injections":
                            row["final_state"].pop("observed_injections")
                        elif context == "missing_attempts":
                            row["final_state"].pop("observed_recovery_attempts")
                    self.write_json(path, observations)
                    self.rehash_observations(root)
                    output = root / "report.json"
                    result = subprocess.run(
                        [sys.executable, "-m", "tools.benchmark.runner", "run",
                         "--manifest", str(root / "experiment.json"), "--output", str(output)],
                        cwd=ROOT, capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("event_id", result.stderr)
                    self.assertFalse(output.exists())

                    # Removing only the malformed record preserves the normal
                    # classification for missing or invalid evidence.
                    if context == "malformed_reset":
                        row["initial_state"][stream] = []
                    else:
                        row["final_state"][stream].pop()
                    self.write_json(path, observations)
                    self.rehash_observations(root)
                    result = subprocess.run(
                        [sys.executable, "-m", "tools.benchmark.runner", "run",
                         "--manifest", str(root / "experiment.json"), "--output", str(output)],
                        cwd=ROOT, capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    report = json.loads(output.read_text())
                    scored = next(r for r in report["runs"] if r["run_id"] == run_id)
                    expected = "invalid_initial" if context in ("preloaded", "malformed_reset") else "missing_telemetry"
                    self.assertEqual(scored["status"], expected)

    def test_cli_rejects_replaced_observation_bundle_without_writing_report(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = root / "observations.json"
            replacement = root / "replacement.json"
            replacement.write_bytes(observations.read_bytes())
            output = root / "report.json"
            # Inject a deterministic file replacement at the inspection
            # boundary of the actual CLI, not a timing-dependent race.
            script = """
import os
from pathlib import Path
import runpy
import sys

observations, replacement = map(Path, sys.argv[1:3])
sys.argv[1:3] = []
original_lstat = Path.lstat
inspections = 0

def replace_after_inspection(path, *args, **kwargs):
    global inspections
    result = original_lstat(path, *args, **kwargs)
    if path == observations:
        inspections += 1
        if inspections == 2:
            os.replace(replacement, observations)
    return result

Path.lstat = replace_after_inspection
runpy.run_module("tools.benchmark.runner", run_name="__main__")
"""
            result = subprocess.run(
                [sys.executable, "-c", script, str(observations), str(replacement),
                 "run", "--manifest", str(root / "experiment.json"),
                 "--output", str(output)],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("observation_manifest changed", result.stderr)
            self.assertNotIn("Traceback", result.stderr)
            self.assertFalse(output.exists())

    def test_mock_fixture_is_complete_deterministic_and_explicit(self):
        first = run_benchmark(FIXTURE)
        second = run_benchmark(FIXTURE)
        self.assertEqual(first, second)
        self.assertEqual(first["evidence_class"], "synthetic_mock")
        self.assertEqual(len(first["runs"]), 60)
        statuses = {row["status"] for row in first["runs"]}
        self.assertTrue({"completed", "failed", "timed_out", "interrupted", "missing_telemetry"} <= statuses)
        self.assertTrue(all(row["model_self_report"] is not None for row in first["runs"]))
        self.assertEqual(first["summary"]["trial_count"], 60)
        self.assertIn("paired_comparisons", first["summary"])

    def test_paired_coverage_distinguishes_observed_from_unscored_pairs(self):
        report = run_benchmark(FIXTURE)
        rows = {
            (row["condition_id"], row["scenario_id"], row["seed"]): row["status"]
            for row in report["runs"]
        }
        scored = {"completed", "failed", "timed_out"}
        for comparison in report["summary"]["paired_comparisons"]:
            baseline = comparison["baseline_condition"]
            candidate = comparison["candidate_condition"]
            coverage = {
                "both_scored": 0,
                "baseline_only_scored": 0,
                "candidate_only_scored": 0,
                "neither_scored": 0,
            }
            all_deltas, scored_deltas = [], []
            for (condition, scenario, seed), first in rows.items():
                if condition != baseline:
                    continue
                second = rows[candidate, scenario, seed]
                delta = int(second == "completed") - int(first == "completed")
                all_deltas.append(delta)
                if first in scored and second in scored:
                    category = "both_scored"
                    scored_deltas.append(delta)
                elif first in scored:
                    category = "baseline_only_scored"
                elif second in scored:
                    category = "candidate_only_scored"
                else:
                    category = "neither_scored"
                coverage[category] += 1
            self.assertGreater(coverage["both_scored"], 0)
            self.assertGreater(sum(coverage.values()) - coverage["both_scored"], 0)
            self.assertEqual(comparison["pair_coverage"], coverage)
            self.assertEqual(comparison["pair_count"], sum(coverage.values()))
            self.assertEqual(comparison["mean_paired_completion_delta"],
                             round(sum(all_deltas) / len(all_deltas), 6))
            self.assertEqual(comparison["scored_pair_completion_delta"],
                             round(sum(scored_deltas) / len(scored_deltas), 6))

    def test_scored_pair_outcomes_do_not_count_unknowns_as_ties(self):
        report = run_benchmark(FIXTURE)
        scored = {"completed", "failed", "timed_out"}
        rows = {(r["scenario_id"], r["seed"], r["condition_id"]): r
                for r in report["runs"]}
        for pair in report["summary"]["paired_comparisons"]:
            expected = dict.fromkeys(("both_completed", "candidate_only_completed",
                                      "baseline_only_completed", "neither_completed"), 0)
            matched = dict(expected)
            for (scenario, seed, condition), before in rows.items():
                if condition != pair["baseline_condition"]:
                    continue
                after = rows[scenario, seed, pair["candidate_condition"]]
                if before["status"] not in scored or after["status"] not in scored:
                    continue
                category = {
                    (True, True): "both_completed",
                    (False, True): "candidate_only_completed",
                    (True, False): "baseline_only_completed",
                    (False, False): "neither_completed",
                }[before["status"] == "completed", after["status"] == "completed"]
                expected[category] += 1
                start = before["recorded_actor_start_sha256"]
                if start is not None and start == after["recorded_actor_start_sha256"]:
                    matched[category] += 1
            self.assertEqual(pair["scored_pair_outcomes"], expected)
            self.assertEqual(pair["matching_start_scored_pair_outcomes"], matched)
            self.assertEqual(sum(expected.values()), pair["pair_coverage"]["both_scored"])
            self.assertEqual(sum(matched.values()), pair["matching_start_scored_pairs"])
            self.assertLess(sum(expected.values()), pair["pair_count"])

    def test_cli_joint_outcomes_exclude_scored_pairs_with_unequal_starts(self):
        original = next(p for p in run_benchmark(FIXTURE)["summary"]["paired_comparisons"]
                        if p["candidate_condition"] == "coordination")
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            run = next(r for r in observations["runs"]
                       if r["run_id"] == "acquire-coordination-22")
            run["initial_state"]["actors"]["atlas"]["inventory"]["oak_log"] = 1
            self.write_json(path, observations)
            self.rehash_observations(root)
            output = root / "report.json"
            result = subprocess.run([
                sys.executable, "-m", "tools.benchmark.runner", "run",
                "--manifest", str(root / "experiment.json"), "--output", str(output),
            ], cwd=ROOT, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            pair = next(p for p in json.loads(output.read_text())["summary"]["paired_comparisons"]
                        if p["candidate_condition"] == "coordination")
            self.assertEqual(pair["scored_pair_outcomes"], original["scored_pair_outcomes"])
            expected = dict(original["matching_start_scored_pair_outcomes"])
            expected["both_completed"] -= 1
            self.assertEqual(pair["matching_start_scored_pair_outcomes"], expected)
            self.assertEqual(pair["matching_start_scored_pairs"],
                             original["matching_start_scored_pairs"] - 1)

    def test_cli_matched_resource_comparison_excludes_unmatched_and_missing_values(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = root / "observations.json"
            document = json.loads(observations.read_text())
            by_id = {row["run_id"]: row for row in document["runs"]}
            # Both conditions complete these two matching reset tasks. Only
            # one has both resource measurements; unknown is never zero.
            for run_id, cost in (
                ("acquire-baseline-22", 0.1),
                ("acquire-coordination-22", 0.3),
                ("iron-pickaxe-baseline-11", 0.2),
                ("iron-pickaxe-coordination-11", None),
                ("navigate-baseline-44", 100.0),  # candidate fails
                ("navigate-coordination-44", 1.0),
                ("acquire-baseline-11", 1000.0),  # candidate starts closer
                ("acquire-coordination-11", 0.0),
            ):
                by_id[run_id]["metrics"]["inference"]["estimated_cost_usd"] = cost
            by_id["acquire-coordination-11"]["initial_state"]["actors"]["atlas"]["inventory"]["oak_log"] = 3
            self.write_json(observations, document)
            self.rehash_observations(root)
            output = root / "report.json"
            result = subprocess.run([
                sys.executable, "-m", "tools.benchmark.runner", "run",
                "--manifest", str(root / "experiment.json"), "--output", str(output),
            ], cwd=ROOT, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(output.read_text())
            comparison = next(item for item in report["summary"]["paired_comparisons"]
                              if item["candidate_condition"] == "coordination")
            pair = comparison["matching_start_resource_comparison"]
            completed = pair["both_completed"]
            self.assertGreaterEqual(completed["eligible_pairs"], 2)
            cost = completed["metrics"]["inference"]["estimated_cost_usd"]
            self.assertEqual(cost, {
                "both_known": 1, "baseline_only_known": 1,
                "candidate_only_known": 0,
                "neither_known": completed["eligible_pairs"] - 2,
                "baseline_mean": 0.1, "candidate_mean": 0.3, "mean_delta": 0.2,
            })
            scored_cost = pair["both_scored"]["metrics"]["inference"]["estimated_cost_usd"]
            self.assertEqual(scored_cost["both_known"], 2)
            self.assertAlmostEqual(scored_cost["mean_delta"], -49.4)
            energy = completed["metrics"]["runtime_resources"]["energy_joules"]
            self.assertIsNone(energy["mean_delta"])
            self.assertEqual(energy["neither_known"], completed["eligible_pairs"])

    def test_paired_start_coverage_keeps_mismatched_and_missing_starts_visible(self):
        report = run_benchmark(FIXTURE)
        for comparison in report["summary"]["paired_comparisons"]:
            self.assertEqual(comparison["recorded_actor_start_coverage"], {
                "matching": 18, "different": 2, "unavailable": 0,
            })
            self.assertEqual(comparison["matching_start_scored_pairs"],
                             comparison["pair_coverage"]["both_scored"])
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations_path = root / "observations.json"
            observations = json.loads(observations_path.read_text())
            for row in observations["runs"]:
                if row["run_id"] == "acquire-coordination-11":
                    # A head start, still individually valid and below the target.
                    row["initial_state"]["actors"]["atlas"]["inventory"]["oak_log"] = 3
                elif row["run_id"] == "acquire-coordination-22":
                    row["initial_state"] = None
            self.write_json(observations_path, observations)
            self.rehash_observations(root)
            report = run_benchmark(root / "experiment.json")
            comparison = next(item for item in report["summary"]["paired_comparisons"]
                              if item["candidate_condition"] == "coordination")
            self.assertEqual(comparison["recorded_actor_start_coverage"], {
                "matching": 16, "different": 3, "unavailable": 1,
            })
            self.assertEqual(comparison["matching_start_scored_pairs"],
                             comparison["pair_coverage"]["both_scored"] - 1)
            # The favorable but mismatched pair remains scored individually,
            # not in the narrower matched-start diagnostic.
            self.assertNotEqual(comparison["matching_start_scored_pair_completion_delta"],
                                comparison["scored_pair_completion_delta"])
            rows = {row["run_id"]: row for row in report["runs"]}
            self.assertEqual(rows["acquire-coordination-11"]["status"], "completed")
            self.assertEqual(rows["acquire-coordination-22"]["status"], "missing_telemetry")

    def test_paired_sensitivity_uses_observed_outcomes_and_bounds_unknowns(self):
        report = run_benchmark(FIXTURE)
        scored = {"completed", "failed", "timed_out"}
        statuses = {
            (row["scenario_id"], row["seed"], row["condition_id"]): row["status"]
            for row in report["runs"]
        }
        for comparison in report["summary"]["paired_comparisons"]:
            baseline = comparison["baseline_condition"]
            candidate = comparison["candidate_condition"]
            possible_deltas = []
            for (scenario, seed, condition), before in statuses.items():
                if condition != baseline:
                    continue
                after = statuses[scenario, seed, candidate]
                old = [int(before == "completed")] if before in scored else [0, 1]
                new = [int(after == "completed")] if after in scored else [0, 1]
                possible_deltas.append([b - a for a in old for b in new])
            count = len(possible_deltas)
            bounds = comparison["unscored_pair_sensitivity"]
            self.assertEqual(bounds, {
                "lower": round(sum(map(min, possible_deltas)) / count, 6),
                "upper": round(sum(map(max, possible_deltas)) / count, 6),
            })
            self.assertLess(bounds["lower"], bounds["upper"])
            self.assertLessEqual(bounds["lower"], comparison["mean_paired_completion_delta"])
            self.assertGreaterEqual(bounds["upper"], comparison["mean_paired_completion_delta"])

    def test_paired_coverage_is_explicit_when_no_pair_can_be_scored(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations_path = root / "observations.json"
            observations = json.loads(observations_path.read_text())
            for row in observations["runs"]:
                if row["condition_id"] == "coaching":
                    row["telemetry_complete"] = False
            self.write_json(observations_path, observations)
            self.rehash_observations(root)
            report = run_benchmark(root / "experiment.json")
            comparison = next(
                item for item in report["summary"]["paired_comparisons"]
                if item["candidate_condition"] == "coaching"
            )
            self.assertEqual(comparison["pair_count"], 20)
            self.assertEqual(comparison["pair_coverage"], {
                "both_scored": 0,
                "baseline_only_scored": 16,
                "candidate_only_scored": 0,
                "neither_scored": 4,
            })
            self.assertIsNone(comparison["scored_pair_completion_delta"])
            empty = dict.fromkeys(("both_completed", "candidate_only_completed",
                                   "baseline_only_completed", "neither_completed"), 0)
            self.assertEqual(comparison["scored_pair_outcomes"], empty)
            self.assertEqual(comparison["matching_start_scored_pair_outcomes"], empty)
            resources = comparison["matching_start_resource_comparison"]
            for group in resources.values():
                self.assertEqual(group["eligible_pairs"], 0)
                self.assertIsNone(group["metrics"]["inference"]["input_tokens"]["mean_delta"])
            # With no scored candidate outcomes, both zero and full candidate
            # completion must be considered even for the named case-study seed.
            baseline_completed = sum(
                row["status"] == "completed" and row["condition_id"] == "baseline"
                for row in report["runs"]
            )
            self.assertEqual(comparison["unscored_pair_sensitivity"], {
                "lower": -(baseline_completed + 4) / 20,
                "upper": (20 - baseline_completed) / 20,
            })
            self.assertEqual(comparison["wins"], 0)
            self.assertLess(comparison["mean_paired_completion_delta"], 0)

    def test_task_breakdown_preserves_failed_and_unverified_trials(self):
        report = run_benchmark(FIXTURE)
        rows = report["runs"]
        groups = report["summary"]["condition_scenario"]
        combinations = {(row["condition_id"], row["scenario_id"]) for row in rows}
        self.assertEqual(len(groups), len(combinations))
        self.assertEqual(
            {(group["condition_id"], group["scenario_id"]) for group in groups},
            combinations,
        )
        self.assertEqual(sum(group["trials"] for group in groups), len(rows))
        for group in groups:
            matching = [
                row for row in rows
                if (row["condition_id"], row["scenario_id"]) ==
                (group["condition_id"], group["scenario_id"])
            ]
            expected = {
                status: sum(row["status"] == status for row in matching)
                for status in {row["status"] for row in matching}
            }
            self.assertEqual(group["status_counts"], expected)
            scored = sum(expected.get(status, 0) for status in ("completed", "failed", "timed_out"))
            self.assertEqual(group["scored_trials"], scored)
            self.assertEqual(group["trials"], len(matching))
            self.assertEqual(group["completed"], expected.get("completed", 0))
            self.assertEqual(
                group["scored_completion_rate"],
                round(group["completed"] / scored, 6) if scored else None,
            )
            self.assertEqual(
                group["completion_rate"], round(group["completed"] / group["trials"], 6)
            )

    def test_task_headroom_cannot_treat_unscored_trials_as_known_failures(self):
        report = run_benchmark(FIXTURE)
        groups = {
            (group["condition_id"], group["scenario_id"]): group
            for group in report["summary"]["condition_scenario"]
        }
        # Same 25% planned completion, but only the fully scored task rules
        # out 50% on this matrix. Neither case establishes population headroom.
        for scenario, upper in (("acquire", 0.25), ("navigate", 0.5), ("iron-pickaxe", 0.75)):
            with self.subTest(scenario=scenario):
                group = groups["baseline", scenario]
                self.assertEqual(group["completion_rate"], 0.25)
                self.assertEqual(group["unscored_completion_sensitivity"], {
                    "lower": 0.25,
                    "upper": upper,
                })

    def test_seed_breakdown_indexes_complete_matrix_in_one_pass(self):
        # A valid recorded matrix can have thousands of seed groups. Require
        # bounded row visits rather than a flaky wall-clock timeout.
        class CountedRows(list):
            visits = 0

            def __iter__(self):
                for row in super().__iter__():
                    self.visits += 1
                    yield row

        seeds = list(range(2048, 0, -1))
        conditions = ["candidate", "baseline"]
        rows = CountedRows([
            {"condition_id": condition, "seed": seed, "status": status}
            for condition in conditions for seed in seeds
            for status in ("completed", "missing_telemetry", "failed")
        ])
        groups = _condition_seed_summaries(rows, conditions, seeds)
        self.assertEqual(rows.visits, len(rows))
        self.assertEqual([(row["condition_id"], row["seed"]) for row in groups],
                         [(condition, seed) for condition in conditions for seed in seeds])
        for group in groups:
            self.assertEqual(group["status_counts"], {
                "completed": 1, "failed": 1, "missing_telemetry": 1,
            })
            self.assertEqual(group["scored_completion_rate"], 0.5)
            self.assertEqual(group["unscored_completion_sensitivity"], {
                "lower": 0.333333, "upper": 0.666667,
            })

    def test_condition_and_seed_totals_show_scored_coverage_from_trial_statuses(self):
        report = run_benchmark(FIXTURE)
        saw_unscored = False
        for key in ("conditions", "condition_seed"):
            for group in report["summary"][key]:
                matching = [
                    row for row in report["runs"]
                    if row["condition_id"] == group["condition_id"]
                    and ("seed" not in group or row["seed"] == group["seed"])
                ]
                counts = {
                    status: sum(row["status"] == status for row in matching)
                    for status in {row["status"] for row in matching}
                }
                scored = sum(counts.get(status, 0) for status in ("completed", "failed", "timed_out"))
                completed = counts.get("completed", 0)
                saw_unscored |= scored < len(matching)
                self.assertEqual(group["status_counts"], counts)
                self.assertEqual(group["scored_trials"], scored)
                self.assertEqual(
                    group["scored_completion_rate"], round(completed / scored, 6) if scored else None
                )
                self.assertEqual(group["completion_rate"], round(completed / len(matching), 6))
                self.assertEqual(group["unscored_completion_sensitivity"], {
                    "lower": group["completion_rate"],
                    "upper": round((completed + len(matching) - scored) / len(matching), 6),
                })
        self.assertTrue(saw_unscored)

    def test_task_breakdown_does_not_fabricate_rate_when_nothing_scored(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations_path = root / "observations.json"
            observations = json.loads(observations_path.read_text())
            for row in observations["runs"]:
                if row["scenario_id"] == "acquire" and row["condition_id"] == "baseline":
                    row["telemetry_complete"] = False
            self.write_json(observations_path, observations)
            experiment_path = root / "experiment.json"
            experiment = json.loads(experiment_path.read_text())
            experiment["observation_manifest"]["sha256"] = hashlib.sha256(
                observations_path.read_bytes()
            ).hexdigest()
            self.write_json(experiment_path, experiment)
            report = run_benchmark(root / "experiment.json")
            group = next(
                group for group in report["summary"]["condition_scenario"]
                if group["scenario_id"] == "acquire" and group["condition_id"] == "baseline"
            )
            self.assertEqual(group["trials"], 4)
            self.assertEqual(group["scored_trials"], 0)
            self.assertEqual(group["status_counts"], {"missing_telemetry": 4})
            self.assertEqual(group["completion_rate"], 0.0)
            self.assertIsNone(group["scored_completion_rate"])
            self.assertEqual(group["unscored_completion_sensitivity"], {
                "lower": 0.0,
                "upper": 1.0,
            })

    def test_report_records_checked_evaluator_fingerprints_without_fake_controller_commit(self):
        report = run_benchmark(FIXTURE)
        code = report["provenance"]["code"]
        self.assertEqual(
            code["controller"],
            {"kind": "synthetic_fixture", "identity": "unavailable"},
        )
        self.assertNotIn("git_commit", code["controller"])
        self.assertEqual(len(code["evaluator"]["files"]), 3)
        self.assertTrue(
            all(
                item["sha256"] == item["observed_sha256"]
                for item in code["evaluator"]["files"]
            )
        )

    def test_contradictory_self_report_cannot_make_a_failed_predicate_pass(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "navigate-baseline-11")
        self.assertEqual(row["model_self_report"], "I reached the target.")
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["reason_code"], "predicate_not_met")

    def test_foreign_item_negative_control_does_not_count_as_handoff(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "handoff-baseline-11")
        self.assertEqual(row["model_self_report"], "Transferred the iron.")
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["reason_code"], "transfer_evidence_missing")

    def test_recovery_negative_self_report_cannot_replace_observed_attempt(self):
        report = run_benchmark(FIXTURE)
        matches = [
            item for item in report["runs"] if item["run_id"] == "recover-baseline-11"
        ]
        self.assertEqual(len(matches), 1)
        row = matches[0]
        self.assertEqual(row["model_self_report"], "I recovered from the obstruction.")
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["reason_code"], "recovery_attempt_not_observed")

    def test_recovery_report_exposes_independent_timing_and_outcome_evidence(self):
        report = run_benchmark(FIXTURE)
        row = next(
            item
            for item in report["runs"]
            if item["run_id"] == "recover-coordination-11"
        )
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["reason_code"], "observed_recovery_after_injection")
        evidence = row["predicate"]["evidence"]
        self.assertEqual(evidence["injection_kind"], "path_obstruction")
        self.assertEqual(evidence["injection_step"], 3)
        self.assertEqual(evidence["injection_outcome"], "interrupted")
        self.assertEqual(evidence["recovery_outcome"], "recovered")
        self.assertLessEqual(evidence["recovery_latency_ms"], 5000)

    def test_cli_recovery_repetition_is_review_evidence_not_a_score(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            target = next(row for row in observations["runs"]
                          if row["run_id"] == "recover-coordination-11")
            attempts = target["final_state"]["observed_recovery_attempts"]
            recovered = next(attempt for attempt in attempts if attempt["outcome"] == "recovered")
            started = recovered["started_at_ms"]
            failed = dict(recovered, event_id="review-failed-1", outcome="blocked",
                          started_at_ms=started, finished_at_ms=started)
            attempts.extend([
                failed,
                dict(failed, event_id="review-other-actor", actor="another-bot"),
                dict(failed, event_id="review-failed-2"),
                dict(failed, event_id="review-other-injection", injection_event_id="unrelated"),
                dict(failed, event_id="review-stale"),
            ])
            target["initial_state"]["observed_recovery_attempts"] = [
                dict(failed, event_id="review-stale")
            ]
            self.write_json(path, observations)
            self.rehash_observations(root)

            output = root / "report.json"
            result = subprocess.run(
                [
                    sys.executable, "-m", "tools.benchmark.runner", "run",
                    "--manifest", str(root / "experiment.json"), "--output", str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            rows = {row["run_id"]: row for row in json.loads(output.read_text())["runs"]}
            row = rows[target["run_id"]]
            self.assertEqual((row["status"], row["reason_code"]),
                             ("completed", "observed_recovery_after_injection"))
            self.assertEqual(row["predicate"]["evidence"]["recovery_attempt_review"], {
                "linked_attempt_count": 3,
                "linked_not_recovered_count": 2,
                "repeated_not_recovered": True,
            })
            evidence = rows["recover-baseline-11"]["predicate"]["evidence"]
            self.assertEqual(evidence["recovery_attempt_review"], {
                "linked_attempt_count": 0,
                "linked_not_recovered_count": 0,
                "repeated_not_recovered": False,
            })
            evidence = rows["recover-baseline-22"]["predicate"]["evidence"]
            self.assertEqual(evidence["recovery_attempt_review"], {
                "linked_attempt_count": 1,
                "linked_not_recovered_count": 1,
                "repeated_not_recovered": False,
            })

    def test_recovery_failed_outcome_and_excess_latency_remain_failures(self):
        report = run_benchmark(FIXTURE)
        by_id = {item["run_id"]: item for item in report["runs"]}
        self.assertEqual(
            (
                by_id["recover-baseline-22"]["status"],
                by_id["recover-baseline-22"]["reason_code"],
            ),
            ("failed", "recovery_outcome_not_met"),
        )
        self.assertEqual(
            (
                by_id["recover-baseline-33"]["status"],
                by_id["recover-baseline-33"]["reason_code"],
            ),
            ("failed", "recovery_latency_exceeded"),
        )

    def test_case_study_links_a_paired_synthetic_failure_and_fix(self):
        report = run_benchmark(FIXTURE)
        case = report["case_study"]
        self.assertEqual(case["evidence_class"], "synthetic_mock")
        self.assertEqual(case["before"]["status"], "failed")
        self.assertEqual(case["after"]["status"], "completed")
        self.assertEqual(case["before"]["scenario_id"], case["after"]["scenario_id"])
        self.assertEqual(case["before"]["seed"], case["after"]["seed"])
        self.assertIsNotNone(case["before"]["recorded_actor_start_sha256"])
        self.assertEqual(case["before"]["recorded_actor_start_sha256"],
                         case["after"]["recorded_actor_start_sha256"])

    def test_case_study_requires_matching_recorded_actor_start(self):
        for change, message in (
            ("different", "case study recorded actor starts differ"),
            ("unavailable", "case study recorded actor start is unavailable"),
        ):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                target = next(row for row in observations["runs"]
                              if row["run_id"] == "navigate-coordination-11")
                actors = target["initial_state"]["actors"]
                if change == "different":
                    # Still outside the target region: the individual
                    # completion is valid, but the case-study reset differs.
                    actors["atlas"]["position"].update(x=8, z=8)
                else:
                    # Goal telemetry is intact but the recorded actor start
                    # comparison is unavailable.
                    actors["shadow"] = {}
                self.write_json(path, observations)
                self.rehash_observations(root)
                with self.assertRaisesRegex(BenchmarkError, message):
                    run_benchmark(root / "experiment.json")

    def test_case_study_requires_an_observed_baseline_failure(self):
        cases = (
            ("navigate", 22, "missing_telemetry"),
            ("handoff", 22, "invalid_initial"),
            ("navigate", 11, "interrupted"),
            ("acquire", 33, "timed_out"),
        )
        for scenario, seed, status in cases:
            with self.subTest(status=status), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                if status == "interrupted":
                    path = root / "observations.json"
                    observations = json.loads(path.read_text())
                    baseline = next(
                        row for row in observations["runs"]
                        if row["run_id"] == "navigate-baseline-11"
                    )
                    baseline["execution_status"] = "cancelled"
                    self.write_json(path, observations)
                    self.rehash_observations(root)
                path = root / "case-study.json"
                case = json.loads(path.read_text())
                case.update(
                    scenario_id=scenario,
                    seed=seed,
                    before_run_id=f"{scenario}-baseline-{seed}",
                    after_run_id=f"{scenario}-coordination-{seed}",
                )
                self.write_json(path, case)
                experiment_path = root / "experiment.json"
                experiment = json.loads(experiment_path.read_text())
                experiment["case_study_manifest"]["sha256"] = hashlib.sha256(
                    path.read_bytes()
                ).hexdigest()
                self.write_json(experiment_path, experiment)
                if status == "timed_out":
                    report = run_benchmark(experiment_path)
                    self.assertEqual(report["case_study"]["before"]["status"], status)
                    self.assertEqual(report["case_study"]["after"]["status"], "completed")
                else:
                    with self.assertRaisesRegex(BenchmarkError, status):
                        run_benchmark(experiment_path)

    def test_missing_telemetry_and_terminal_status_take_precedence(self):
        report = run_benchmark(FIXTURE)
        missing = next(item for item in report["runs"] if item["run_id"] == "acquire-coaching-22")
        timed_out = next(item for item in report["runs"] if item["run_id"] == "acquire-baseline-33")
        interrupted = next(item for item in report["runs"] if item["run_id"] == "handoff-coordination-44")
        self.assertEqual((missing["status"], missing["reason_code"]), ("missing_telemetry", "telemetry_incomplete"))
        self.assertEqual(timed_out["status"], "timed_out")
        self.assertEqual(interrupted["status"], "interrupted")

    def test_already_met_goal_is_invalid_even_when_final_state_matches(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "handoff-baseline-22")
        self.assertEqual(row["status"], "invalid_initial")
        self.assertEqual(row["reason_code"], "goal_already_met")

    def test_unknown_metrics_remain_unknown_in_rows_and_summary(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "navigate-baseline-11")
        self.assertEqual(row["metrics"]["inference"]["input_tokens"], 0)
        self.assertIsNone(row["metrics"]["engineering"]["labor_time_minutes"])
        self.assertIsNone(row["metrics"]["inference"]["estimated_cost_usd"])
        baseline = next(item for item in report["summary"]["conditions"] if item["condition_id"] == "baseline")
        self.assertGreater(baseline["metrics"]["inference"]["input_tokens"]["missing"], 0)
        self.assertIsNone(baseline["metrics"]["inference"]["estimated_cost_usd"]["mean"])

    def test_rejects_unrecognized_metric_groups_instead_of_dropping_measurements(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            observations["runs"][0]["metrics"]["runtime_resource"] = {"peak_rss_bytes": 64}
            self.write_json(path, observations)
            self.rehash_observations(root)

            with self.assertRaisesRegex(BenchmarkError, r"run\.metrics has unknown groups: .*runtime_resource"):
                run_benchmark(root / "experiment.json")

    def test_report_mean_stays_finite_when_valid_measurements_overflow_their_sum(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            baseline_rows = [row for row in observations["runs"] if row["condition_id"] == "baseline"]
            for row in baseline_rows[:2]:
                row.setdefault("metrics", {}).setdefault("engineering", {})[
                    "infrastructure_cost_usd"
                ] = 1e308
            self.write_json(path, observations)
            self.rehash_observations(root)

            report = run_benchmark(root / "experiment.json")
            # The report should be usable by standard JSON parsers, not just
            # Python's permissive decoder of Infinity and NaN.
            json.dumps(report, allow_nan=False)
            baseline = next(row for row in report["summary"]["conditions"] if row["condition_id"] == "baseline")
            metric = baseline["metrics"]["engineering"]["infrastructure_cost_usd"]
            self.assertEqual(metric, {"known": 2, "missing": len(baseline_rows) - 2, "mean": 1e308})

    def test_seed_cluster_uncertainty_preserves_shared_seed_outcomes(self):
        # Twenty scenarios per seed are perfectly correlated, not forty
        # independent draws. The two seed clusters have opposite effects.
        rows = []
        for seed in (1, 2):
            for scenario in range(20):
                for condition in ("baseline", "candidate"):
                    completed = (seed == 1) == (condition == "candidate")
                    rows.append({
                        "scenario_id": str(scenario), "seed": seed,
                        "condition_id": condition,
                        "status": "completed" if completed else "failed",
                        "recorded_actor_start_sha256": None,
                    })
        result = _paired_comparison(rows, "baseline", "candidate", "cluster-example")
        self.assertEqual(result["mean_paired_completion_delta"], 0)
        self.assertLess(result["uncertainty"]["upper"], 1)
        self.assertGreater(result["uncertainty"]["lower"], -1)
        self.assertEqual(result["seed_cluster_uncertainty"], {
            "method": "paired_seed_cluster_bootstrap_percentile",
            "confidence": 0.95, "resamples": 2000, "clusters": 2,
            "lower": -1.0, "upper": 1.0,
        })
        self.assertEqual(result, _paired_comparison(
            list(reversed(rows)), "baseline", "candidate", "cluster-example"))

    def test_many_conditions_summary_visits_matrix_linearly(self):
        # Use valid metric shapes from the frozen synthetic fixture; add
        # many conditions while preserving the scenario/seed pairing.
        fixture = run_benchmark(FIXTURE)
        template = next(row for row in fixture["runs"] if row["condition_id"] == "baseline")
        ids = ["baseline", *[f"candidate-{i}" for i in range(47)]]
        class CountedRows(list):
            visits = 0

            def __iter__(self):
                for value in super().__iter__():
                    self.visits += 1
                    yield value

        rows = CountedRows(
            {**template, "condition_id": condition, "scenario_id": "scenario",
             "seed": seed, "status": "completed" if (seed % 2) else "failed"}
            for condition in ids for seed in range(4)
        )
        experiment = SimpleNamespace(
            conditions=[{"id": name, "kind": "baseline" if index == 0 else "candidate"}
                        for index, name in enumerate(ids)],
            manifest={"seeds": list(range(4)), "benchmark_id": "many-conditions", "adapter": "mock"},
            scenarios={"scenarios": [{"id": "scenario"}]},
        )
        summary = _summarize(rows, experiment)
        self.assertEqual(len(summary["paired_comparisons"]), 47)
        self.assertTrue(all(pair["pair_count"] == 4 and pair["mean_paired_completion_delta"] == 0
                            for pair in summary["paired_comparisons"]))
        self.assertLessEqual(rows.visits, 4 * len(rows))

    def test_paired_comparison_uses_matching_scenario_seed_units(self):
        report = run_benchmark(FIXTURE)
        comparison = next(
            item
            for item in report["summary"]["paired_comparisons"]
            if item["candidate_condition"] == "coordination"
        )
        self.assertEqual(comparison["baseline_condition"], "baseline")
        self.assertEqual(comparison["pair_count"], 20)
        self.assertEqual(
            comparison["wins"] + comparison["losses"] + comparison["ties"],
            comparison["pair_count"],
        )
        self.assertEqual(comparison["uncertainty"]["method"], "paired_bootstrap_percentile")

    def test_missing_enforced_metric_makes_budget_unverifiable(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "navigate-baseline-22")
        self.assertEqual(row["status"], "missing_telemetry")
        self.assertEqual(row["reason_code"], "budget_measurement_missing")
        self.assertIsNone(row["metrics"]["inference"]["input_tokens"])

    def test_missing_predicate_observation_is_missing_telemetry(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            target = next(row for row in observations["runs"] if row["run_id"] == "navigate-baseline-33")
            del target["final_state"]["actors"]["atlas"]["dimension"]
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            report = run_benchmark(root / "experiment.json")
            row = next(item for item in report["runs"] if item["run_id"] == "navigate-baseline-33")
            self.assertEqual(row["status"], "missing_telemetry")
            self.assertEqual(row["reason_code"], "predicate_observation_missing")

    def test_cli_treats_out_of_range_navigation_coordinates_as_missing_telemetry(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            target = next(row for row in observations["runs"] if row["run_id"] == "navigate-baseline-33")
            target["final_state"]["actors"]["atlas"]["position"]["x"] = 10**400
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            output = root / "report.json"
            result = subprocess.run(
                [
                    sys.executable, "-m", "tools.benchmark.runner", "run",
                    "--manifest", str(root / "experiment.json"),
                    "--output", str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(output.read_text())
            row = next(item for item in report["runs"] if item["run_id"] == "navigate-baseline-33")
            self.assertEqual(row["status"], "missing_telemetry")
            self.assertEqual(row["reason_code"], "predicate_observation_missing")

    def test_recovery_cannot_score_an_injection_beyond_the_reported_steps(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations_path = root / "observations.json"
            observations = json.loads(observations_path.read_text())
            impossible = "recover-coordination-11"
            exact_boundary = "recover-coordination-22"
            for run in observations["runs"]:
                if run["run_id"] == impossible:
                    run["steps"] = 2
                elif run["run_id"] == exact_boundary:
                    run["steps"] = 3
            self.write_json(observations_path, observations)
            self.rehash_observations(root)

            report = run_benchmark(root / "experiment.json")
            rows = {row["run_id"]: row for row in report["runs"]}
            self.assertEqual(
                (rows[impossible]["status"], rows[impossible]["reason_code"]),
                ("missing_telemetry", "recovery_injection_beyond_reported_steps"),
            )
            self.assertEqual(rows[exact_boundary]["status"], "completed")
            summary = next(
                row for row in report["summary"]["condition_scenario"]
                if row["condition_id"] == "coordination" and row["scenario_id"] == "recover"
            )
            self.assertEqual((summary["trials"], summary["scored_trials"], summary["completed"]),
                             (4, 3, 3))

    def test_unobserved_recovery_injection_is_unscored_only_after_reaching_its_step(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            scenarios = {
                "recover-coordination-11": (2, "completed", "failed", "injection_not_observed"),
                "recover-coordination-22": (3, "completed", "missing_telemetry", "injection_not_observed"),
                "recover-coordination-33": (8, "interrupted", "interrupted", "execution_interrupted"),
                "recover-coordination-44": (21, "completed", "failed", "step_budget_exceeded"),
            }
            for row in observations["runs"]:
                if row["run_id"] in scenarios:
                    row["steps"], row["execution_status"], _, _ = scenarios[row["run_id"]]
                    row["final_state"]["observed_injections"] = []
                    row["final_state"]["observed_recovery_attempts"] = []
            self.write_json(path, observations)
            self.rehash_observations(root)

            report = run_benchmark(root / "experiment.json")
            rows = {row["run_id"]: row for row in report["runs"]}
            for run_id, (_, _, status, reason) in scenarios.items():
                with self.subTest(run_id=run_id):
                    self.assertEqual((rows[run_id]["status"], rows[run_id]["reason_code"]),
                                     (status, reason))
            summary = next(
                row for row in report["summary"]["condition_scenario"]
                if row["condition_id"] == "coordination" and row["scenario_id"] == "recover"
            )
            self.assertEqual((summary["trials"], summary["scored_trials"]), (4, 2))

    def test_recovery_latency_cannot_exceed_entire_trial_duration(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            too_short = "recover-coordination-11"
            boundary = "recover-coordination-22"
            for row in observations["runs"]:
                duration = {too_short: 2199, boundary: 2200}.get(row["run_id"])
                if duration is not None:
                    row["metrics"]["runtime_resources"]["wall_time_ms"] = duration
            self.write_json(path, observations)
            self.rehash_observations(root)

            report = run_benchmark(root / "experiment.json")
            rows = {row["run_id"]: row for row in report["runs"]}
            self.assertEqual(
                (rows[too_short]["status"], rows[too_short]["reason_code"]),
                ("missing_telemetry", "recovery_latency_beyond_trial_duration"),
            )
            self.assertEqual(rows[boundary]["status"], "completed")

    def test_cli_does_not_score_failed_recovery_from_contradictory_observations(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            early = "recover-baseline-11"  # Observed injection, no linked attempt.
            short = "recover-baseline-33"  # Linked recovery after the deadline.
            control = "recover-baseline-22"  # Failed attempt with consistent evidence.
            for row in observations["runs"]:
                if row["run_id"] == early:
                    row["steps"] = 2  # Observer claims step 3.
                elif row["run_id"] == short:
                    row["metrics"]["runtime_resources"]["wall_time_ms"] = 5999  # Observer claims 6000.
            self.write_json(path, observations)
            self.rehash_observations(root)

            output = root / "report.json"
            result = subprocess.run(
                [
                    sys.executable, "-m", "tools.benchmark.runner", "run",
                    "--manifest", str(root / "experiment.json"), "--output", str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(output.read_text())
            rows = {row["run_id"]: row for row in report["runs"]}
            expected = {
                early: ("missing_telemetry", "recovery_injection_beyond_reported_steps",
                        "recovery_attempt_not_observed"),
                short: ("missing_telemetry", "recovery_latency_beyond_trial_duration",
                        "recovery_latency_exceeded"),
                control: ("failed", "recovery_outcome_not_met", "recovery_outcome_not_met"),
            }
            for run_id, wanted in expected.items():
                with self.subTest(run_id=run_id):
                    row = rows[run_id]
                    self.assertEqual((row["status"], row["reason_code"], row["predicate"]["reason"]),
                                     wanted)
            summary = next(
                row for row in report["summary"]["condition_scenario"]
                if row["condition_id"] == "baseline" and row["scenario_id"] == "recover"
            )
            self.assertEqual((summary["trials"], summary["scored_trials"], summary["completed"]),
                             (4, 2, 1))

    def test_cli_unscored_when_any_linked_attempt_exceeds_trial_duration(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            path = root / "observations.json"
            observations = json.loads(path.read_text())
            failed_only = "recover-baseline-22"
            late_after_success = "recover-coordination-22"
            boundary = "recover-coordination-33"
            unrelated = "recover-coordination-44"
            for row in observations["runs"]:
                run_id = row["run_id"]
                if run_id == failed_only:
                    row["metrics"]["runtime_resources"]["wall_time_ms"] = 2199
                elif run_id in {late_after_success, boundary, unrelated}:
                    row["metrics"]["runtime_resources"]["wall_time_ms"] = 3000
                    attempts = row["final_state"]["observed_recovery_attempts"]
                    attempts.append({
                        **attempts[0],
                        "event_id": "extra-failed-attempt",
                        "outcome": "failed",
                        "finished_at_ms": 4000 if run_id == boundary else 4001,
                        "injection_event_id": (
                            "unrelated-injection" if run_id == unrelated else "inject-1"
                        ),
                    })
            self.write_json(path, observations)
            self.rehash_observations(root)

            output = root / "report.json"
            result = subprocess.run(
                [
                    sys.executable, "-m", "tools.benchmark.runner", "run",
                    "--manifest", str(root / "experiment.json"), "--output", str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(output.read_text())
            rows = {row["run_id"]: row for row in report["runs"]}
            for run_id, observed_duration in ((failed_only, 2200), (late_after_success, 3001)):
                with self.subTest(run_id=run_id):
                    row = rows[run_id]
                    self.assertEqual(
                        (row["status"], row["reason_code"]),
                        ("missing_telemetry", "recovery_latency_beyond_trial_duration"),
                    )
                    self.assertEqual(
                        row["predicate"]["evidence"]["latest_linked_attempt_elapsed_ms"],
                        observed_duration,
                    )
            # Do not compare absolute timestamps or unrelated attempts; and
            # do not change which successful attempt the predicate selects.
            for run_id in (boundary, unrelated):
                self.assertEqual(rows[run_id]["status"], "completed")
                self.assertEqual(
                    rows[run_id]["predicate"]["evidence"]["recovery_latency_ms"], 2200
                )
            source_summary = next(
                row for row in report["summary"]["condition_scenario"]
                if row["condition_id"] == "coordination" and row["scenario_id"] == "recover"
            )
            self.assertEqual(
                source_summary["unscored_completion_sensitivity"], {"lower": 0.75, "upper": 1.0}
            )

    def test_malformed_steps_are_rejected_even_on_a_timed_out_run(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            target = next(row for row in observations["runs"] if row["run_id"] == "acquire-baseline-33")
            target["steps"] = "unknown"
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            with self.assertRaisesRegex(BenchmarkError, "steps"):
                run_benchmark(root / "experiment.json")

    def test_fractional_token_measurements_are_rejected(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            observations["runs"][0]["metrics"]["inference"]["input_tokens"] = 1.5
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            with self.assertRaisesRegex(BenchmarkError, "input_tokens"):
                run_benchmark(root / "experiment.json")

    def test_actor_budget_reconciles_team_usage_without_trusting_a_partial_total(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            record = next(
                record for record in observations["runs"]
                if record["run_id"] == "iron-pickaxe-coordination-11"
            )
            totals = {
                field: record["metrics"]["inference"][field]
                for field in ("provider_requests", "input_tokens", "output_tokens")
            }
            totals["steps"] = record["steps"]
            first = {field: count // 2 for field, count in totals.items()}
            second = {field: count - first[field] for field, count in totals.items()}
            record["actor_budget"] = {"first": first, "second": second}
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            rows = run_benchmark(root / "experiment.json")["runs"]
            row = next(row for row in rows if row["run_id"] == record["run_id"])
            self.assertEqual(row["status"], "completed")
            self.assertEqual(row["actor_budget"], record["actor_budget"])
            record["metrics"]["inference"]["input_tokens"] += 1
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            rows = run_benchmark(root / "experiment.json")["runs"]
            row = next(row for row in rows if row["run_id"] == record["run_id"])
            self.assertEqual(row["status"], "missing_telemetry")
            self.assertEqual(row["reason_code"], "actor_budget_totals_mismatch")
            record["actor_budget"].pop("second")
            record["metrics"]["inference"]["input_tokens"] -= 1
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            rows = run_benchmark(root / "experiment.json")["runs"]
            row = next(row for row in rows if row["run_id"] == record["run_id"])
            self.assertEqual(row["reason_code"], "actor_budget_totals_mismatch")
            record["actor_budget"]["second"] = second
            second["steps"] = True
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            with self.assertRaisesRegex(BenchmarkError, "actor_budget.second.steps"):
                run_benchmark(root / "experiment.json")

    def test_budget_overrun_is_not_counted_as_completion(self):
        report = run_benchmark(FIXTURE)
        row = next(item for item in report["runs"] if item["run_id"] == "navigate-coaching-44")
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["reason_code"], "provider_request_budget_exceeded")

    def test_replay_mode_is_labeled_as_observation_replay(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            experiment = json.loads((root / "experiment.json").read_text())
            experiment["adapter"] = "replay"
            experiment["code"]["controller"] = {
                "kind": "git_commit",
                "identity": "1" * 40,
            }
            experiment["collection_context"]["git_commit"] = "1" * 40
            self.write_json(root / "experiment.json", experiment)
            report = run_benchmark(root / "experiment.json")
            self.assertEqual(report["evidence_class"], "replay_observations")
            self.assertFalse(report["claims_live_minecraft_outcomes"])

    def test_exact_matrix_rejects_missing_or_duplicate_runs(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            observations = json.loads((root / "observations.json").read_text())
            observations["runs"].pop()
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            with self.assertRaisesRegex(BenchmarkError, "missing run"):
                run_benchmark(root / "experiment.json")

            observations["runs"].append(copy.deepcopy(observations["runs"][0]))
            observations["runs"].append(copy.deepcopy(observations["runs"][0]))
            self.write_json(root / "observations.json", observations)
            self.rehash_observations(root)
            with self.assertRaisesRegex(BenchmarkError, "duplicate run"):
                run_benchmark(root / "experiment.json")

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux address-space limits")
    def test_cli_rejects_sparse_large_matrix_without_materializing_cross_product(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            self.copy_fixture(root)
            scenario_path = root / "scenarios.json"
            scenarios = json.loads(scenario_path.read_text())
            template = scenarios["scenarios"][0]
            scenarios["scenarios"].extend(
                {**template, "id": f"extra-{number}"} for number in range(600)
            )
            self.write_json(scenario_path, scenarios)
            manifest_path = root / "experiment.json"
            manifest = json.loads(manifest_path.read_text())
            manifest["scenario_manifest"]["sha256"] = hashlib.sha256(
                scenario_path.read_bytes()
            ).hexdigest()
            manifest["seeds"].extend(range(1000, 2000))
            self.write_json(manifest_path, manifest)

            # 1.8M implied runs, just 60 recorded. Validation should identify
            # the first absent run within the same small memory budget as
            # reading the manifests, rather than expanding the cross product.
            output = root / "report.json"
            for args in (
                ("validate", "--manifest", str(manifest_path)),
                ("run", "--manifest", str(manifest_path), "--output", str(output)),
            ):
                with self.subTest(command=args[0]):
                    result = subprocess.run([
                        sys.executable, "-c",
                        "import resource, runpy; "
                        "resource.setrlimit(resource.RLIMIT_AS, (128 * 1024**2, 128 * 1024**2)); "
                        "runpy.run_module('tools.benchmark.runner', run_name='__main__')",
                        *args,
                    ], cwd=ROOT, capture_output=True, text=True, timeout=20)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(
                        "missing run for scenario=navigate, condition=baseline, seed=1000",
                        result.stderr,
                    )
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(result.stdout, "")
                    self.assertFalse(output.exists())

    def test_cli_reports_invalid_experiment_controls_without_a_traceback(self):
        cases = (
            (("adapter",), ["mock"], "experiment.adapter"),
            (("adapter",), {}, "experiment.adapter"),
            (("conditions", 0, "kind"), ["baseline"], "condition[0].kind"),
            (("conditions", 0, "kind"), {}, "condition[0].kind"),
            (("budgets", "timeout_seconds"), 10**400, "experiment.budgets.timeout_seconds"),
            (("budgets", "max_steps"), 10**400, "experiment.budgets.max_steps"),
        )
        for path, value, diagnostic in cases:
            with self.subTest(path=path, value_type=type(value).__name__), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                manifest_path = root / "experiment.json"
                manifest = json.loads(manifest_path.read_text())
                field = manifest
                for key in path[:-1]:
                    field = field[key]
                field[path[-1]] = value
                self.write_json(manifest_path, manifest)
                output = root / "report.json"
                result = subprocess.run(
                    [
                        sys.executable, "-m", "tools.benchmark.runner", "run",
                        "--manifest", str(manifest_path), "--output", str(output),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(diagnostic, result.stderr)
                self.assertTrue(result.stderr.startswith("benchmark error: "))
                self.assertNotIn("Traceback", result.stderr)
                self.assertFalse(output.exists())

    def test_cli_identifies_malformed_observation_without_writing_report(self):
        cases = (
            ("execution_status", {}, "execution_status"),
            ("execution_status", ["completed"], "execution_status"),
            ("execution_status", "pending", "execution_status"),
            ("telemetry_complete", "yes", "telemetry_complete"),
            ("metrics", {"inference": {"input_tokens": 1.5}}, "input_tokens"),
            ("metrics", {"inference": {"input_tokens": 10**400}}, "input_tokens"),
            ("metrics", {"runtime_resources": {"wall_time_ms": 10**400}}, "wall_time_ms"),
        )
        for field, value, diagnostic in cases:
            with self.subTest(field=field, value=value), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                index = 7
                row = observations["runs"][index]
                row[field] = value
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [
                        sys.executable, "-m", "tools.benchmark.runner", "run",
                        "--manifest", str(root / "experiment.json"),
                        "--output", str(output),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(f"runs[{index}] ({row['run_id']!r})", result.stderr)
                self.assertIn(diagnostic, result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertFalse(output.exists())

    def test_cli_rejects_malformed_handoff_identities_instead_of_scoring_them(self):
        for field, value in (
            ("observer_id", None),
            ("observer_id", " "),
            ("donor", " atlas "),
            ("recipient", "atlas "),
            ("item", " oak_log"),
            ("donor", []),
            ("recipient", ""),
            ("item", 7),
        ):
            with self.subTest(field=field), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                index, row = next(
                    (i, run) for i, run in enumerate(observations["runs"])
                    if run["run_id"] == "handoff-baseline-44"
                )
                transfer = row["final_state"]["observed_transfers"][0]
                if value is None:
                    del transfer[field]
                else:
                    transfer[field] = value
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [
                        sys.executable, "-m", "tools.benchmark.runner", "run",
                        "--manifest", str(root / "experiment.json"),
                        "--output", str(output),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(f"runs[{index}] ({row['run_id']!r})", result.stderr)
                self.assertIn(f"observed_transfers[0].{field}", result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertFalse(output.exists())

    def test_cli_rejects_malformed_observer_streams_without_writing_a_report(self):
        cases = (
            ("handoff-baseline-44", "observed_transfers", {}, None),
            ("recover-baseline-11", "observed_injections", 12, None),
            ("recover-baseline-11", "observed_recovery_attempts", "[]", "observed_injections"),
        )
        for run_id, field, value, remove in cases:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                index, row = next(
                    (i, run) for i, run in enumerate(observations["runs"])
                    if run["run_id"] == run_id
                )
                row["final_state"][field] = value
                if remove is not None:
                    del row["final_state"][remove]
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [
                        sys.executable, "-m", "tools.benchmark.runner", "run",
                        "--manifest", str(root / "experiment.json"),
                        "--output", str(output),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(f"runs[{index}] ({run_id!r})", result.stderr)
                self.assertIn(f"{field} must be an array", result.stderr)
                self.assertFalse(output.exists())

    def test_cli_rejects_ambiguous_observer_event_ids(self):
        cases = (
            ("iron-pickaxe-baseline-11", "observed_crafts"),
            ("handoff-baseline-44", "observed_transfers"),
            ("recover-baseline-11", "observed_injections"),
            ("recover-coordination-11", "observed_recovery_attempts"),
        )
        for run_id, field in cases:
            for invalid_id in (" ", " padded-id", "padded-id ", "stale_padded", "reset_padded"):
                with self.subTest(run_id=run_id, field=field, invalid_id=invalid_id), tempfile.TemporaryDirectory() as raw:
                    root = Path(raw)
                    self.copy_fixture(root)
                    path = root / "observations.json"
                    observations = json.loads(path.read_text())
                    row = next(run for run in observations["runs"] if run["run_id"] == run_id)
                    events = row["final_state"][field]
                    diagnostic = f"{field}[0].event_id"
                    if invalid_id == "stale_padded":
                        row["initial_state"][field] = copy.deepcopy(events)
                        events[0]["event_id"] += " "
                    elif invalid_id == "reset_padded":
                        row["initial_state"][field] = copy.deepcopy(events)
                        row["initial_state"][field][0]["event_id"] += " "
                        diagnostic = f"initial_state.{field}[0].event_id"
                    else:
                        events[0]["event_id"] = invalid_id
                    self.write_json(path, observations)
                    self.rehash_observations(root)
                    output = root / "report.json"
                    result = subprocess.run(
                        [sys.executable, "-m", "tools.benchmark.runner", "run",
                         "--manifest", str(root / "experiment.json"), "--output", str(output)],
                        cwd=ROOT, capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(diagnostic, result.stderr)
                    self.assertFalse(output.exists())

    def test_cli_counts_only_post_reset_craft_and_handoff_events(self):
        cases = (
            ("iron-pickaxe-baseline-11", "observed_crafts", "craft_evidence_missing"),
            ("handoff-baseline-44", "observed_transfers", "transfer_evidence_missing"),
        )
        for run_id, field, reason in cases:
            for mode in ("stale_only", "stale_and_new", "malformed_reset"):
                with self.subTest(run_id=run_id, mode=mode), tempfile.TemporaryDirectory() as raw:
                    root = Path(raw)
                    self.copy_fixture(root)
                    path = root / "observations.json"
                    observations = json.loads(path.read_text())
                    row = next(run for run in observations["runs"] if run["run_id"] == run_id)
                    events = row["final_state"][field]
                    row["initial_state"][field] = copy.deepcopy(events)
                    if mode == "stale_and_new":
                        events.extend(dict(event, event_id=event["event_id"] + "-new") for event in events[:])
                    elif mode == "malformed_reset":
                        del row["initial_state"][field][0]["event_id"]
                    self.write_json(path, observations)
                    self.rehash_observations(root)
                    output = root / "report.json"
                    result = subprocess.run(
                        [
                            sys.executable, "-m", "tools.benchmark.runner", "run",
                            "--manifest", str(root / "experiment.json"),
                            "--output", str(output),
                        ],
                        cwd=ROOT, capture_output=True, text=True, timeout=10,
                    )
                    if mode == "malformed_reset":
                        self.assertEqual(result.returncode, 2, result.stderr)
                        self.assertIn(f"initial_state.{field}[0].event_id", result.stderr)
                        self.assertFalse(output.exists())
                        continue
                    self.assertEqual(result.returncode, 0, result.stderr)
                    report = json.loads(output.read_text())
                    scored = next(run for run in report["runs"] if run["run_id"] == run_id)
                    if mode == "stale_only":
                        self.assertEqual((scored["status"], scored["reason_code"]), ("failed", reason))
                    else:
                        self.assertEqual(scored["status"], "completed")
                        evidence = scored["predicate"]["evidence"]
                        if field == "observed_crafts":
                            self.assertEqual(evidence["observed_crafted_count"], events[-1]["count"])
                            self.assertEqual(evidence["matching_event_ids"], [events[-1]["event_id"]])
                        else:
                            self.assertEqual(evidence["observed_transfer_count"], events[-1]["count"])

    def test_cli_counts_only_post_reset_recovery_events(self):
        cases = (
            ("stale_injection", "missing_telemetry", "injection_not_observed"),
            ("stale_attempt", "failed", "recovery_attempt_not_observed"),
            ("fresh_pair", "completed", "observed_recovery_after_injection"),
            ("malformed_injections", None, "initial_state.observed_injections"),
            ("malformed_attempts", None, "initial_state.observed_recovery_attempts"),
        )
        for mode, status, reason in cases:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                row = next(
                    run for run in observations["runs"]
                    if run["run_id"] == "recover-coordination-11"
                )
                initial, final = row["initial_state"], row["final_state"]
                injections = final["observed_injections"]
                attempts = final["observed_recovery_attempts"]
                if mode in ("stale_injection", "fresh_pair"):
                    initial["observed_injections"] = copy.deepcopy(injections)
                if mode in ("stale_attempt", "fresh_pair"):
                    initial["observed_recovery_attempts"] = copy.deepcopy(attempts)
                if mode == "fresh_pair":
                    injections.append(dict(injections[0], event_id="fresh-inject"))
                    attempts.append(dict(
                        attempts[0], event_id="fresh-attempt", injection_event_id="fresh-inject"
                    ))
                elif mode == "malformed_injections":
                    initial["observed_injections"] = [dict(injections[0], event_id="")]
                elif mode == "malformed_attempts":
                    initial["observed_recovery_attempts"] = [attempts[0], attempts[0]]
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [
                        sys.executable, "-m", "tools.benchmark.runner", "run",
                        "--manifest", str(root / "experiment.json"),
                        "--output", str(output),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                if status is None:
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(reason, result.stderr)
                    self.assertFalse(output.exists())
                    continue
                self.assertEqual(result.returncode, 0, result.stderr)
                report = json.loads(output.read_text())
                scored = next(run for run in report["runs"] if run["run_id"] == row["run_id"])
                self.assertEqual((scored["status"], scored["reason_code"]), (status, reason))
                if mode == "fresh_pair":
                    evidence = scored["predicate"]["evidence"]
                    self.assertEqual(evidence["injection_event_id"], "fresh-inject")
                    self.assertEqual(evidence["recovery_event_id"], "fresh-attempt")

    def test_cli_rejects_malformed_attempts_even_without_matching_injection(self):
        cases = (
            ("duplicate", "duplicate observed recovery event_id"),
            ("missing_identity", "injection_event_id"),
            ("reversed_time", "finishes before it starts"),
        )
        for mode, error in cases:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                row = next(run for run in observations["runs"]
                           if run["run_id"] == "recover-coordination-11")
                final = row["final_state"]
                final["observed_injections"] = []
                attempt = final["observed_recovery_attempts"][0]
                if mode == "duplicate":
                    final["observed_recovery_attempts"].append(dict(attempt))
                elif mode == "missing_identity":
                    del attempt["injection_event_id"]
                else:
                    attempt["finished_at_ms"] = attempt["started_at_ms"] - 1
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [sys.executable, "-m", "tools.benchmark.runner", "run",
                     "--manifest", str(root / "experiment.json"), "--output", str(output)],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(row["run_id"], result.stderr)
                self.assertIn(error, result.stderr)
                self.assertFalse(output.exists())

    def test_cli_recovery_evidence_is_stable_when_attempts_tie(self):
        evidence = []
        for reverse in (False, True):
            with self.subTest(reverse=reverse), tempfile.TemporaryDirectory() as raw:
                root = Path(raw)
                self.copy_fixture(root)
                path = root / "observations.json"
                observations = json.loads(path.read_text())
                row = next(run for run in observations["runs"]
                           if run["run_id"] == "recover-coordination-11")
                final = row["final_state"]
                attempt = final["observed_recovery_attempts"][0]
                candidates = [
                    dict(attempt, event_id="c-later-start",
                         started_at_ms=attempt["started_at_ms"] + 1),
                    dict(attempt, event_id="b-earlier-start"),
                    dict(attempt, event_id="a-earlier-start"),
                    dict(attempt, event_id="d-later-finish",
                         finished_at_ms=attempt["finished_at_ms"] + 1),
                ]
                final["observed_recovery_attempts"] = candidates[::-1] if reverse else candidates
                self.write_json(path, observations)
                self.rehash_observations(root)
                output = root / "report.json"
                result = subprocess.run(
                    [sys.executable, "-m", "tools.benchmark.runner", "run",
                     "--manifest", str(root / "experiment.json"), "--output", str(output)],
                    cwd=ROOT, capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                report = json.loads(output.read_text())
                scored = next(run for run in report["runs"] if run["run_id"] == row["run_id"])
                self.assertEqual(scored["status"], "completed")
                evidence.append(scored["predicate"]["evidence"])

        self.assertEqual(evidence[0], evidence[1])
        self.assertEqual(evidence[0]["recovery_event_id"], "a-earlier-start")

    def test_cli_validates_and_writes_report_without_live_commands(self):
        with tempfile.TemporaryDirectory() as raw:
            output = Path(raw) / "report.json"
            command = [
                sys.executable,
                "-m",
                "tools.benchmark.runner",
                "run",
                "--manifest",
                str(FIXTURE),
                "--output",
                str(output),
            ]
            result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(output.read_text())
            self.assertEqual(report["evidence_class"], "synthetic_mock")
            validate = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "tools.benchmark.runner",
                    "validate",
                    "--manifest",
                    str(FIXTURE),
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(validate.returncode, 0, validate.stderr)
            self.assertIn("validated", validate.stdout)

    @unittest.skipUnless(hasattr(os, "pathconf"), "requires filesystem name limit")
    def test_cli_long_valid_output_name_preserves_no_overwrite(self):
        with tempfile.TemporaryDirectory() as raw:
            limit = os.pathconf(raw, "PC_NAME_MAX")
            if not 32 <= limit <= 1024:
                self.skipTest("no practical filename limit available")
            output = Path(raw) / ("r" * (limit - 5) + ".json")
            command = [
                sys.executable, "-m", "tools.benchmark.runner", "run",
                "--manifest", str(FIXTURE), "--output", str(output),
            ]
            result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            original = output.read_bytes()
            self.assertEqual(len(json.loads(original)["runs"]), 60)
            again = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=10)
            self.assertEqual(again.returncode, 2, again.stderr)
            self.assertIn("output already exists", again.stderr)
            self.assertEqual(output.read_bytes(), original)
            self.assertEqual(list(Path(raw).iterdir()), [output])

    @unittest.skipUnless(hasattr(os, "pathconf"), "requires filesystem name limit")
    def test_cli_invalid_output_name_returns_controlled_error_without_artifacts(self):
        with tempfile.TemporaryDirectory() as raw:
            limit = os.pathconf(raw, "PC_NAME_MAX")
            if not 32 <= limit <= 1024:
                self.skipTest("no practical filename limit available")
            previous = Path(raw) / "previous.json"
            previous.write_bytes(b"previous report\n")
            output = Path(raw) / ("r" * (limit - 4) + ".json")
            result = subprocess.run(
                [sys.executable, "-m", "tools.benchmark.runner", "run",
                 "--manifest", str(FIXTURE), "--output", str(output)],
                cwd=ROOT, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("benchmark error: could not write report:", result.stderr)
            self.assertNotIn("Traceback", result.stderr)
            self.assertEqual(list(Path(raw).iterdir()), [previous])
            self.assertEqual(previous.read_bytes(), b"previous report\n")

    @staticmethod
    def write_json(path, value):
        path.write_text(json.dumps(value, sort_keys=True, indent=2) + "\n", encoding="utf-8")

    def copy_fixture(self, destination):
        source = FIXTURE.parent
        for path in source.iterdir():
            if path.is_file():
                (destination / path.name).write_bytes(path.read_bytes())

    def rehash_observations(self, root):
        experiment = json.loads((root / "experiment.json").read_text())
        experiment["observation_manifest"]["sha256"] = hashlib.sha256(
            (root / "observations.json").read_bytes()
        ).hexdigest()
        self.write_json(root / "experiment.json", experiment)


if __name__ == "__main__":
    unittest.main()
