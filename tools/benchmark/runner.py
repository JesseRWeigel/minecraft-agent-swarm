#!/usr/bin/env python3
"""Evaluate frozen mock/replay observations without starting live services."""

from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import random
from statistics import mean
import tempfile
from typing import Any, Iterable

from .manifest import LoadedExperiment, ManifestError, load_experiment
from .predicates import PredicateError, PredicateResult, evaluate_goal


REPORT_SCHEMA_VERSION = 1
_EXECUTION_STATUSES = {"completed", "failed", "timed_out", "interrupted", "cancelled"}
_INFERENCE_METRICS = (
    "provider_requests",
    "input_tokens",
    "output_tokens",
    "estimated_cost_usd",
)
_RUNTIME_RESOURCE_METRICS = (
    "wall_time_ms",
    "cpu_time_ms",
    "peak_rss_bytes",
    "energy_joules",
)
_ENGINEERING_METRICS = (
    "labor_time_minutes",
    "infrastructure_cost_usd",
)


class BenchmarkError(ValueError):
    """Frozen observations cannot form a valid benchmark matrix."""


def _object(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise BenchmarkError(f"{label} must be an object")
    return value


def _text(mapping: dict[str, Any], field: str, label: str) -> str:
    value = mapping.get(field)
    if not isinstance(value, str) or not value:
        raise BenchmarkError(f"{label}.{field} must be a non-empty string")
    return value


def _nonnegative_number(value: Any, label: str) -> int | float | None:
    if value is None:
        return None
    message = f"{label} must be null or a non-negative finite number"
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        raise BenchmarkError(message)
    # JSON integers can exceed the floating-point range used for report means.
    try:
        finite = math.isfinite(value)
    except OverflowError as exc:
        raise BenchmarkError(message) from exc
    if not finite:
        raise BenchmarkError(message)
    return value


def _normalize_metrics(raw: Any, label: str) -> dict[str, dict[str, int | float | None]]:
    metrics = {} if raw is None else _object(raw, label)
    result: dict[str, dict[str, int | float | None]] = {}
    groups = (
        ("inference", _INFERENCE_METRICS),
        ("runtime_resources", _RUNTIME_RESOURCE_METRICS),
        ("engineering", _ENGINEERING_METRICS),
    )
    unknown_groups = set(metrics) - {group for group, _ in groups}
    if unknown_groups:
        raise BenchmarkError(f"{label} has unknown groups: {sorted(unknown_groups)}")
    for group, fields in groups:
        source = metrics.get(group)
        source = {} if source is None else _object(source, f"{label}.{group}")
        unknown = set(source) - set(fields)
        if unknown:
            raise BenchmarkError(f"{label}.{group} has unknown fields: {sorted(unknown)}")
        result[group] = {
            field: _nonnegative_number(source.get(field), f"{label}.{group}.{field}")
            for field in fields
        }
        if group == "inference":
            for field in ("provider_requests", "input_tokens", "output_tokens"):
                value = result[group][field]
                if value is not None and not isinstance(value, int):
                    raise BenchmarkError(f"{label}.{group}.{field} must be an integer")
    return result


def _expected_matrix(experiment: LoadedExperiment) -> Iterable[tuple[str, str, int]]:
    return (
        (scenario["id"], condition["id"], seed)
        for scenario in experiment.scenarios["scenarios"]
        for condition in experiment.conditions
        for seed in experiment.manifest["seeds"]
    )


def _indexed_runs(
    experiment: LoadedExperiment,
) -> tuple[dict[tuple[str, str, int], tuple[int, dict[str, Any]]], list[tuple[str, str, int]]]:
    # Validate the observed keys against the dimensions independently. A
    # compact but incomplete manifest can imply millions of missing rows;
    # never expand the cross product before proving it is fully recorded.
    scenario_ids = {scenario["id"] for scenario in experiment.scenarios["scenarios"]}
    condition_ids = {condition["id"] for condition in experiment.conditions}
    seeds = set(experiment.manifest["seeds"])
    expected_count = len(scenario_ids) * len(condition_ids) * len(seeds)
    indexed: dict[tuple[str, str, int], tuple[int, dict[str, Any]]] = {}
    run_ids: set[str] = set()
    for index, raw in enumerate(experiment.observations["runs"]):
        run = _object(raw, f"run[{index}]")
        run_id = _text(run, "run_id", f"run[{index}]")
        if run_id in run_ids:
            raise BenchmarkError(f"duplicate run_id: {run_id}")
        run_ids.add(run_id)
        scenario_id = _text(run, "scenario_id", f"run[{index}]")
        condition_id = _text(run, "condition_id", f"run[{index}]")
        seed = run.get("seed")
        if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
            raise BenchmarkError(f"run[{index}].seed must be a non-negative integer")
        key = (scenario_id, condition_id, seed)
        if key in indexed:
            raise BenchmarkError(
                f"duplicate run for scenario={scenario_id}, condition={condition_id}, seed={seed}"
            )
        if scenario_id not in scenario_ids or condition_id not in condition_ids or seed not in seeds:
            raise BenchmarkError(
                f"unexpected run for scenario={scenario_id}, condition={condition_id}, seed={seed}"
            )
        indexed[key] = (index, run)
    if len(indexed) != expected_count:
        # With unique indexed keys, the first missing key is at most
        # len(indexed) + 1 iterations away, even for a huge sparse matrix.
        scenario_id, condition_id, seed = next(
            key for key in _expected_matrix(experiment) if key not in indexed
        )
        raise BenchmarkError(
            f"missing run for scenario={scenario_id}, condition={condition_id}, seed={seed}"
        )
    return indexed, list(_expected_matrix(experiment))


def _validated_steps(run: dict[str, Any]) -> int:
    steps = run.get("steps")
    if isinstance(steps, bool) or not isinstance(steps, int) or steps < 0:
        raise BenchmarkError("run.steps must be a non-negative integer")
    return steps


def _budget_measurements_complete(
    metrics: dict[str, dict[str, int | float | None]]
) -> bool:
    inference = metrics["inference"]
    runtime = metrics["runtime_resources"]
    return all(
        value is not None
        for value in (
            inference["provider_requests"],
            inference["input_tokens"],
            inference["output_tokens"],
            runtime["wall_time_ms"],
        )
    )


def _actor_budget_matches(
    raw: Any, steps: int, inference: dict[str, int | float | None]
) -> bool:
    """Reconcile optional per-actor counters against the enforced run totals."""
    actors = _object(raw, "run.actor_budget")
    if not actors:
        raise BenchmarkError("run.actor_budget must contain at least one actor")
    totals = dict.fromkeys(("steps", "provider_requests", "input_tokens", "output_tokens"), 0)
    for actor, receipt in actors.items():
        label = f"run.actor_budget.{actor}"
        if not actor.strip():
            raise BenchmarkError("run.actor_budget actor IDs must be non-empty")
        counters = _object(receipt, label)
        if counters.keys() != totals.keys():
            raise BenchmarkError(f"{label} must contain exactly {sorted(totals)}")
        for field, count in counters.items():
            if isinstance(count, bool) or not isinstance(count, int) or count < 0:
                raise BenchmarkError(f"{label}.{field} must be a non-negative integer")
            totals[field] += count
    return totals.pop("steps") == steps and all(
        inference[field] == count for field, count in totals.items()
    )


def _budget_failure(
    steps: int,
    metrics: dict[str, dict[str, int | float | None]],
    budgets: dict[str, int | float],
) -> tuple[str, str] | None:
    if steps > budgets["max_steps"]:
        return "failed", "step_budget_exceeded"

    wall_time = metrics["runtime_resources"]["wall_time_ms"]
    assert wall_time is not None
    if wall_time > budgets["timeout_seconds"] * 1000:
        return "timed_out", "wall_time_budget_exceeded"

    inference = metrics["inference"]
    checks = (
        ("provider_requests", "max_provider_requests", "provider_request_budget_exceeded"),
        ("input_tokens", "max_input_tokens", "input_token_budget_exceeded"),
        ("output_tokens", "max_output_tokens", "output_token_budget_exceeded"),
    )
    for metric, budget, reason in checks:
        value = inference[metric]
        assert value is not None
        if value > budgets[budget]:
            return "failed", reason
    return None


def _classify(
    run: dict[str, Any],
    scenario: dict[str, Any],
    budgets: dict[str, int | float],
) -> tuple[str, str, PredicateResult, dict[str, dict[str, int | float | None]]]:
    telemetry = run.get("telemetry_complete")
    if not isinstance(telemetry, bool):
        raise BenchmarkError("run.telemetry_complete must be a boolean")
    execution_status = run.get("execution_status")
    if not isinstance(execution_status, str) or execution_status not in _EXECUTION_STATUSES:
        raise BenchmarkError(f"unsupported run.execution_status: {execution_status!r}")
    model_report = run.get("model_self_report")
    if model_report is not None and not isinstance(model_report, str):
        raise BenchmarkError("run.model_self_report must be null or a string")
    metrics = _normalize_metrics(run.get("metrics"), "run.metrics")
    steps = _validated_steps(run)
    actor_totals_match = "actor_budget" not in run or _actor_budget_matches(
        run["actor_budget"], steps, metrics["inference"]
    )
    try:
        predicate = evaluate_goal(
            scenario, run.get("initial_state"), run.get("final_state")
        )
    except PredicateError as exc:
        raise BenchmarkError(str(exc)) from exc

    if not telemetry:
        return "missing_telemetry", "telemetry_incomplete", predicate, metrics
    if not _budget_measurements_complete(metrics):
        return "missing_telemetry", "budget_measurement_missing", predicate, metrics
    if not actor_totals_match:
        return "missing_telemetry", "actor_budget_totals_mismatch", predicate, metrics
    if predicate.reason == "missing_observation":
        return "missing_telemetry", "predicate_observation_missing", predicate, metrics
    # Contradictory recovery telemetry cannot prove either success or failure.
    # Only check the step if the predicate actually matched an injection.
    if scenario["task"] == "recover_after_injected_failure":
        if (
            "injection_event_id" in predicate.evidence
            and predicate.evidence["injection_step"] > steps
        ):
            return "missing_telemetry", "recovery_injection_beyond_reported_steps", predicate, metrics
        wall_time = metrics["runtime_resources"]["wall_time_ms"]
        assert wall_time is not None  # verified above
        # Compare durations, not wall-clock timestamps with different origins.
        latest_finish = predicate.evidence.get("latest_linked_attempt_elapsed_ms")
        if latest_finish is not None and latest_finish > wall_time:
            return "missing_telemetry", "recovery_latency_beyond_trial_duration", predicate, metrics
    if predicate.reason in {"goal_already_met", "craft_output_present_at_reset"}:
        return "invalid_initial", predicate.reason, predicate, metrics
    if execution_status == "timed_out":
        return "timed_out", "execution_timed_out", predicate, metrics
    if execution_status in {"interrupted", "cancelled"}:
        return "interrupted", f"execution_{execution_status}", predicate, metrics
    if execution_status == "failed":
        return "failed", "execution_failed", predicate, metrics
    budget_failure = _budget_failure(steps, metrics, budgets)
    if budget_failure is not None:
        return *budget_failure, predicate, metrics
    # A trial that reached the scheduled step without a verified injection
    # cannot demonstrate whether the agent failed to recover from it.
    if (
        predicate.reason == "injection_not_observed"
        and steps >= predicate.evidence["injection_step"]
    ):
        return "missing_telemetry", predicate.reason, predicate, metrics
    if predicate.passed:
        return "completed", predicate.reason, predicate, metrics
    return "failed", predicate.reason, predicate, metrics


def _wilson(successes: int, total: int) -> dict[str, Any]:
    if total == 0:
        return {"method": "wilson_95", "lower": None, "upper": None}
    z = 1.959963984540054
    proportion = successes / total
    denominator = 1 + z * z / total
    center = (proportion + z * z / (2 * total)) / denominator
    margin = (
        z
        * math.sqrt(
            proportion * (1 - proportion) / total + z * z / (4 * total * total)
        )
        / denominator
    )
    return {
        "method": "wilson_95",
        "lower": round(max(0.0, center - margin), 6),
        "upper": round(min(1.0, center + margin), 6),
    }


def _metric_summary(
    rows: list[dict[str, Any]], group: str, fields: Iterable[str]
) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for field in fields:
        values = [
            row["metrics"][group][field]
            for row in rows
            if row["metrics"][group][field] is not None
        ]
        result[field] = {
            "known": len(values),
            "missing": len(rows) - len(values),
            "mean": round(mean(values), 6) if values else None,
        }
    return result


_SCORED_STATUSES = ("completed", "failed", "timed_out")


def _completion_summary(counts: Counter[str]) -> dict[str, Any]:
    trials = sum(counts.values())
    completed = counts["completed"]
    scored = sum(counts[status] for status in _SCORED_STATUSES)
    return {
        "trials": trials,
        "completed": completed,
        "completion_rate": round(completed / trials, 6) if trials else None,
        "scored_trials": scored,
        "scored_completion_rate": round(completed / scored, 6) if scored else None,
        # Hold adjudicated outcomes fixed and let each unscored trial be
        # either a completion or a noncompletion in the planned matrix.
        "unscored_completion_sensitivity": {
            "lower": round(completed / trials, 6) if trials else None,
            "upper": round((completed + trials - scored) / trials, 6) if trials else None,
        },
        "status_counts": dict(sorted(counts.items())),
    }


def _condition_summary(
    rows: list[dict[str, Any]], condition_id: str
) -> dict[str, Any]:
    selected = [row for row in rows if row["condition_id"] == condition_id]
    completion = _completion_summary(Counter(row["status"] for row in selected))
    return {
        "condition_id": condition_id,
        **completion,
        "completion_uncertainty": _wilson(completion["completed"], completion["trials"]),
        "metrics": {
            "inference": _metric_summary(selected, "inference", _INFERENCE_METRICS),
            "runtime_resources": _metric_summary(
                selected, "runtime_resources", _RUNTIME_RESOURCE_METRICS
            ),
            "engineering": _metric_summary(selected, "engineering", _ENGINEERING_METRICS),
        },
    }


def _condition_seed_summaries(
    rows: list[dict[str, Any]], condition_ids: list[str], seeds: list[int]
) -> list[dict[str, Any]]:
    # Index recorded rows once rather than rescan the entire matrix for every
    # condition/seed combination. Preserve manifest order and all statuses.
    counts_by_pair: dict[tuple[str, int], Counter[str]] = {}
    for row in rows:
        pair = (row["condition_id"], row["seed"])
        counts_by_pair.setdefault(pair, Counter())[row["status"]] += 1

    summaries = []
    for condition_id in condition_ids:
        for seed in seeds:
            completion = _completion_summary(counts_by_pair[(condition_id, seed)])
            summaries.append({
                "condition_id": condition_id,
                "seed": seed,
                **completion,
                "completion_uncertainty": _wilson(completion["completed"], completion["trials"]),
            })
    return summaries


def _condition_scenario_summaries(
    rows: list[dict[str, Any]], condition_ids: list[str], scenario_ids: list[str]
) -> list[dict[str, Any]]:
    counts_by_pair: dict[tuple[str, str], Counter[str]] = {}
    for row in rows:
        pair = (row["condition_id"], row["scenario_id"])
        counts_by_pair.setdefault(pair, Counter())[row["status"]] += 1

    summaries = []
    for condition_id in condition_ids:
        for scenario_id in scenario_ids:
            summaries.append({
                "condition_id": condition_id,
                "scenario_id": scenario_id,
                **_completion_summary(counts_by_pair[(condition_id, scenario_id)]),
            })
    return summaries


def _percentile(sorted_values: list[float], fraction: float) -> float:
    if not sorted_values:
        return 0.0
    index = round((len(sorted_values) - 1) * fraction)
    return sorted_values[index]


def _recorded_actor_start_digest(initial: Any) -> str | None:
    """Compare the recorded actor objects, not undisclosed world state."""
    actors = initial.get("actors") if isinstance(initial, dict) else None
    if not isinstance(actors, dict) or not actors or any(
        not actor.strip() or not isinstance(state, dict) or not state
        for actor, state in actors.items()
    ):
        return None
    # Key order is not evidence of a different reset. Preserve JSON value
    # types and array order rather than using Python's bool/int equality.
    canonical = json.dumps(actors, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(canonical.encode()).hexdigest()


def _paired_resource_summary(pairs: list[tuple[dict, dict]]) -> dict[str, Any]:
    """Compare only jointly observed resource measurements, with denominators."""
    groups = (
        ("inference", _INFERENCE_METRICS),
        ("runtime_resources", _RUNTIME_RESOURCE_METRICS),
        ("engineering", _ENGINEERING_METRICS),
    )
    result: dict[str, Any] = {}
    for group, fields in groups:
        result[group] = {}
        for field in fields:
            before_values, after_values, deltas = [], [], []
            coverage = dict.fromkeys(("both_known", "baseline_only_known",
                                      "candidate_only_known", "neither_known"), 0)
            for before, after in pairs:
                old, new = before["metrics"][group][field], after["metrics"][group][field]
                if old is not None and new is not None:
                    coverage["both_known"] += 1
                    before_values.append(old)
                    after_values.append(new)
                    deltas.append(new - old)
                elif old is not None:
                    coverage["baseline_only_known"] += 1
                elif new is not None:
                    coverage["candidate_only_known"] += 1
                else:
                    coverage["neither_known"] += 1
            result[group][field] = {
                **coverage,
                "baseline_mean": round(mean(before_values), 6) if before_values else None,
                "candidate_mean": round(mean(after_values), 6) if after_values else None,
                "mean_delta": round(mean(deltas), 6) if deltas else None,
            }
    return {"eligible_pairs": len(pairs), "metrics": result}


def _paired_comparison(
    rows: list[dict[str, Any]],
    baseline: str,
    candidate: str,
    benchmark_id: str,
) -> dict[str, Any]:
    statuses = {
        (row["scenario_id"], row["seed"], row["condition_id"]): row["status"]
        for row in rows
    }
    indexed_rows = {
        (row["scenario_id"], row["seed"], row["condition_id"]): row
        for row in rows
    }
    actor_starts = {
        (row["scenario_id"], row["seed"], row["condition_id"]): row["recorded_actor_start_sha256"]
        for row in rows
    }
    units = sorted(
        (scenario_id, seed)
        for scenario_id, seed, condition in statuses
        if condition == baseline
    )
    coverage = {
        "both_scored": 0,
        "baseline_only_scored": 0,
        "candidate_only_scored": 0,
        "neither_scored": 0,
    }
    start_coverage = {"matching": 0, "different": 0, "unavailable": 0}
    deltas, scored_deltas, matching_start_scored_deltas = [], [], []
    matching_scored_pairs, matching_completed_pairs = [], []
    outcome_keys = {
        (True, True): "both_completed",
        (False, True): "candidate_only_completed",
        (True, False): "baseline_only_completed",
        (False, False): "neither_completed",
    }
    scored_outcomes = dict.fromkeys(outcome_keys.values(), 0)
    matching_scored_outcomes = dict(scored_outcomes)
    unknown_baseline = unknown_candidate = 0
    seed_deltas: dict[int, list[int]] = {}
    for scenario_id, seed in units:
        before = statuses[scenario_id, seed, baseline]
        after = statuses[scenario_id, seed, candidate]
        delta = int(after == "completed") - int(before == "completed")
        deltas.append(delta)
        seed_deltas.setdefault(seed, []).append(delta)
        before_scored = before in _SCORED_STATUSES
        after_scored = after in _SCORED_STATUSES
        before_start = actor_starts[scenario_id, seed, baseline]
        after_start = actor_starts[scenario_id, seed, candidate]
        start_status = (
            "unavailable" if before_start is None or after_start is None
            else "matching" if before_start == after_start else "different"
        )
        start_coverage[start_status] += 1
        unknown_baseline += not before_scored
        unknown_candidate += not after_scored
        if before_scored and after_scored:
            coverage["both_scored"] += 1
            scored_deltas.append(delta)
            outcome = outcome_keys[before == "completed", after == "completed"]
            scored_outcomes[outcome] += 1
            if start_status == "matching":
                matching_scored_outcomes[outcome] += 1
                matching_start_scored_deltas.append(delta)
                pair = (indexed_rows[scenario_id, seed, baseline],
                        indexed_rows[scenario_id, seed, candidate])
                matching_scored_pairs.append(pair)
                if before == after == "completed":
                    matching_completed_pairs.append(pair)
        elif before_scored:
            coverage["baseline_only_scored"] += 1
        elif after_scored:
            coverage["candidate_only_scored"] += 1
        else:
            coverage["neither_scored"] += 1
    seed_bytes = hashlib.sha256(f"{benchmark_id}|{baseline}|{candidate}".encode()).digest()
    generator = random.Random(int.from_bytes(seed_bytes[:8], "big"))
    samples = []
    for _ in range(2000):
        resample = [deltas[generator.randrange(len(deltas))] for _ in deltas]
        samples.append(sum(resample) / len(resample))
    samples.sort()
    completion_delta = sum(deltas)
    # The complete planned matrix has the same scenarios for each seed.
    # Resample whole seeds to keep within-seed outcomes together. This is a
    # sensitivity diagnostic, not proof that different seeds are independent.
    seed_means = [mean(seed_deltas[seed]) for seed in sorted(seed_deltas)]
    cluster_generator = random.Random(int.from_bytes(seed_bytes[8:16], "big"))
    cluster_samples = sorted(
        sum(seed_means[cluster_generator.randrange(len(seed_means))] for _ in seed_means)
        / len(seed_means)
        for _ in range(2000)
    )
    return {
        "baseline_condition": baseline,
        "candidate_condition": candidate,
        "pair_unit": "scenario_id+seed",
        "pair_count": len(deltas),
        "pair_coverage": coverage,
        "scored_pair_outcomes": scored_outcomes,
        "matching_start_scored_pair_outcomes": matching_scored_outcomes,
        "recorded_actor_start_coverage": start_coverage,
        "matching_start_scored_pairs": len(matching_start_scored_deltas),
        "matching_start_scored_pair_completion_delta": (
            round(sum(matching_start_scored_deltas) / len(matching_start_scored_deltas), 6)
            if matching_start_scored_deltas else None
        ),
        "matching_start_resource_comparison": {
            "both_scored": _paired_resource_summary(matching_scored_pairs),
            "both_completed": _paired_resource_summary(matching_completed_pairs),
        },
        "scored_pair_completion_delta": (
            round(sum(scored_deltas) / len(scored_deltas), 6) if scored_deltas else None
        ),
        "wins": sum(delta > 0 for delta in deltas),
        "losses": sum(delta < 0 for delta in deltas),
        "ties": sum(delta == 0 for delta in deltas),
        "mean_paired_completion_delta": round(completion_delta / len(deltas), 6),
        # Preserve scored outcomes. For each unscored trial, allow either
        # possible outcome without imputing it or changing the primary metric.
        "unscored_pair_sensitivity": {
            "lower": round((completion_delta - unknown_baseline) / len(deltas), 6),
            "upper": round((completion_delta + unknown_candidate) / len(deltas), 6),
        },
        "seed_cluster_uncertainty": {
            "method": "paired_seed_cluster_bootstrap_percentile",
            "confidence": 0.95,
            "resamples": 2000,
            "clusters": len(seed_means),
            "lower": round(_percentile(cluster_samples, 0.025), 6),
            "upper": round(_percentile(cluster_samples, 0.975), 6),
        },
        "uncertainty": {
            "method": "paired_bootstrap_percentile",
            "confidence": 0.95,
            "resamples": 2000,
            "lower": round(_percentile(samples, 0.025), 6),
            "upper": round(_percentile(samples, 0.975), 6),
        },
    }


def _build_case_study(
    rows: list[dict[str, Any]], experiment: LoadedExperiment
) -> dict[str, Any]:
    case = experiment.case_study
    by_id = {row["run_id"]: row for row in rows}
    before = by_id.get(case["before_run_id"])
    after = by_id.get(case["after_run_id"])
    if before is None or after is None:
        raise BenchmarkError("case study run references must exist in the observation matrix")
    if (
        before["scenario_id"] != case["scenario_id"]
        or after["scenario_id"] != case["scenario_id"]
        or before["seed"] != case["seed"]
        or after["seed"] != case["seed"]
        or before["seed"] != after["seed"]
    ):
        raise BenchmarkError("case study must link the same scenario and seed")
    baseline_id = next(
        condition["id"]
        for condition in experiment.conditions
        if condition["kind"] == "baseline"
    )
    if before["condition_id"] != baseline_id or after["condition_id"] == baseline_id:
        raise BenchmarkError("case study must compare baseline before to non-baseline after")
    if before["status"] not in {"failed", "timed_out"}:
        raise BenchmarkError(
            f"case study baseline must be an observed failure or timeout, got {before['status']}"
        )
    if after["status"] != "completed":
        raise BenchmarkError("case study after run must be an observed completion")
    before_start = before["recorded_actor_start_sha256"]
    after_start = after["recorded_actor_start_sha256"]
    if before_start is None or after_start is None:
        raise BenchmarkError("case study recorded actor start is unavailable")
    if before_start != after_start:
        raise BenchmarkError("case study recorded actor starts differ")
    fields = (
        "run_id",
        "scenario_id",
        "condition_id",
        "seed",
        "status",
        "reason_code",
        "recorded_actor_start_sha256",
        "source_ref",
    )
    return {
        "evidence_class": case["evidence_class"],
        "diagnosed_failure": case["diagnosed_failure"],
        "simulated_change": case["simulated_change"],
        "claim_limit": case["claim_limit"],
        "before": {field: before[field] for field in fields},
        "after": {field: after[field] for field in fields},
    }


def _summarize(rows: list[dict[str, Any]], experiment: LoadedExperiment) -> dict[str, Any]:
    condition_ids = [condition["id"] for condition in experiment.conditions]
    baseline = next(
        condition["id"]
        for condition in experiment.conditions
        if condition["kind"] == "baseline"
    )
    # Each baseline/candidate comparison only consumes those two
    # conditions. Partition once instead of rebuilding full-matrix
    # indexes for every candidate (quadratic in the condition count).
    by_condition: dict[str, list[dict[str, Any]]] = {
        condition_id: [] for condition_id in condition_ids
    }
    for row in rows:
        by_condition[row["condition_id"]].append(row)
    return {
        "trial_count": len(rows),
        "conditions": [
            _condition_summary(by_condition[condition_id], condition_id) for condition_id in condition_ids
        ],
        "condition_seed": _condition_seed_summaries(
            rows, condition_ids, experiment.manifest["seeds"]
        ),
        "condition_scenario": _condition_scenario_summaries(
            rows, condition_ids, [scenario["id"] for scenario in experiment.scenarios["scenarios"]]
        ),
        "paired_comparisons": [
            _paired_comparison(
                by_condition[baseline] + by_condition[condition_id],
                baseline, condition_id, experiment.manifest["benchmark_id"]
            )
            for condition_id in condition_ids
            if condition_id != baseline
        ],
        "interpretation": (
            "Descriptive results for frozen synthetic observations; paired intervals "
            "resample matched scenario-seed units; the seed-cluster diagnostic resamples whole seeds. Neither is Minecraft evidence."
            if experiment.manifest["adapter"] == "mock"
            else
            "Descriptive replay results; paired intervals resample matched scenario-seed units, and the seed-cluster diagnostic resamples whole seeds."
        ),
    }


def run_benchmark(manifest_path: Path) -> dict[str, Any]:
    """Validate a complete frozen matrix and independently score every run."""

    try:
        experiment = load_experiment(Path(manifest_path))
    except ManifestError as exc:
        raise BenchmarkError(str(exc)) from exc
    indexed, order = _indexed_runs(experiment)
    scenarios = {
        scenario["id"]: scenario for scenario in experiment.scenarios["scenarios"]
    }
    observation_hash = experiment.manifest["observation_manifest"]["sha256"]
    rows: list[dict[str, Any]] = []
    for key in order:
        index, run = indexed[key]
        scenario_id, condition_id, seed = key
        try:
            status, reason, predicate, metrics = _classify(
                run, scenarios[scenario_id], experiment.manifest["budgets"]
            )
        except BenchmarkError as exc:
            raise BenchmarkError(f"runs[{index}] ({run['run_id']!r}): {exc}") from exc
        rows.append(
            {
                "run_id": run["run_id"],
                "scenario_id": scenario_id,
                "condition_id": condition_id,
                "seed": seed,
                "status": status,
                "reason_code": reason,
                "execution_status": run["execution_status"],
                "telemetry_complete": run["telemetry_complete"],
                "model_self_report": run.get("model_self_report"),
                "predicate": {
                    "passed": predicate.passed,
                    "reason": predicate.reason,
                    "evidence": predicate.evidence,
                },
                "metrics": metrics,
                "steps": run["steps"],
                "recorded_actor_start_sha256": _recorded_actor_start_digest(run.get("initial_state")),
                **({"actor_budget": run["actor_budget"]} if "actor_budget" in run else {}),
                "source_ref": {
                    "observation_sha256": observation_hash,
                    "record_index": index,
                },
            }
        )
    adapter = experiment.manifest["adapter"]
    return {
        "schema_version": REPORT_SCHEMA_VERSION,
        "benchmark_id": experiment.manifest["benchmark_id"],
        "evidence_class": "synthetic_mock" if adapter == "mock" else "replay_observations",
        "claims_live_minecraft_outcomes": False,
        "deterministic": True,
        "provenance": {
            "experiment_sha256": experiment.manifest_sha256,
            "scenario_manifest": experiment.manifest["scenario_manifest"],
            "reset_manifest": experiment.manifest["reset_manifest"],
            "model_manifest": experiment.manifest["model_manifest"],
            "observation_manifest": experiment.manifest["observation_manifest"],
            "case_study_manifest": experiment.manifest["case_study_manifest"],
            "condition_configs": [
                {"id": condition["id"], "sha256": condition["config_sha256"]}
                for condition in experiment.conditions
            ],
            "world": experiment.reset,
            "model": experiment.model,
            "code": {
                "controller": experiment.manifest["code"]["controller"],
                "evaluator": {
                    "kind": experiment.manifest["code"]["evaluator"]["kind"],
                    "files": list(experiment.evaluator_files),
                },
            },
            "collection_context": experiment.manifest["collection_context"],
            "budgets": experiment.manifest["budgets"],
            "seeds": experiment.manifest["seeds"],
        },
        "runs": rows,
        "case_study": _build_case_study(rows, experiment),
        "summary": _summarize(rows, experiment),
    }


def _write_new_json(path: Path, value: dict[str, Any]) -> None:
    if not path.parent.is_dir():
        raise BenchmarkError(f"output parent does not exist: {path.parent}")
    payload = (json.dumps(value, indent=2, sort_keys=True) + "\n").encode()
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=".benchmark-report-", dir=path.parent
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError as exc:
            raise BenchmarkError(f"output already exists: {path}") from exc
    finally:
        temporary.unlink(missing_ok=True)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Validate or score frozen mock/replay benchmark observations."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "run"):
        child = subparsers.add_parser(name)
        child.add_argument("--manifest", type=Path, required=True)
        if name == "run":
            child.add_argument("--output", type=Path, required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        report = run_benchmark(args.manifest)
        if args.command == "validate":
            print(
                f"validated {report['benchmark_id']}: "
                f"{report['summary']['trial_count']} frozen runs"
            )
        else:
            try:
                _write_new_json(args.output, report)
            except OSError as exc:
                raise BenchmarkError(f"could not write report: {args.output}: {exc}") from exc
            print(f"wrote {args.output}")
    except BenchmarkError as exc:
        print(f"benchmark error: {exc}", file=__import__("sys").stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
