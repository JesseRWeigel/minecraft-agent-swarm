#!/usr/bin/env python3
"""Recompute and verify a canonical offline benchmark report without rewriting it."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

from .runner import BenchmarkError, run_benchmark, _SCORED_STATUSES


def _same_report_snapshot(before: os.stat_result, after: os.stat_result) -> bool:
    """Check identity and write-sensitive metadata, not read-sensitive atime."""
    return (
        stat.S_ISREG(after.st_mode)
        and os.path.samestat(before, after)
        and (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        == (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
    )


def _verify_report(manifest_path: Path, report_path: Path) -> tuple[str, dict]:
    """Return both digest and recomputed report, only after exact verification."""
    # Validate all pinned inputs and the evaluator before considering any
    # claims in the supplied report. Do not parse or trust its summary.
    report = run_benchmark(manifest_path)
    expected = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode("utf-8")
    digest = hashlib.sha256(expected).hexdigest()
    try:
        try:
            observed = report_path.lstat()
        except FileNotFoundError as exc:
            raise BenchmarkError(f"report is not a regular file: {report_path}") from exc
        if not stat.S_ISREG(observed.st_mode):
            raise BenchmarkError(f"report is not a regular file: {report_path}")
        # Inspect the open file itself too: a pathname may be replaced after
        # lstat. On POSIX, nonblocking open also prevents hanging on a raced
        # FIFO, and nofollow prevents opening a raced symlink.
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        descriptor = os.open(report_path, flags)
        with os.fdopen(descriptor, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if not _same_report_snapshot(observed, opened):
                raise BenchmarkError(f"report changed or is not a regular file: {report_path}")
            # Never load an arbitrarily oversized supplied artifact.
            matches = handle.read(len(expected) + 1) == expected
            # Exact bytes alone are insufficient if the underlying file was
            # modified or the path now identifies a different artifact.
            finished = os.fstat(handle.fileno())
            try:
                current = report_path.lstat()
            except FileNotFoundError as exc:
                raise BenchmarkError(f"report changed during read: {report_path}") from exc
            if not (
                _same_report_snapshot(opened, finished)
                and _same_report_snapshot(finished, current)
            ):
                raise BenchmarkError(f"report changed during read: {report_path}")
    except BenchmarkError:
        raise
    except (OSError, ValueError) as exc:
        raise BenchmarkError(f"could not read report: {report_path}: {exc}") from exc
    if not matches:
        raise BenchmarkError(
            f"report differs from canonical recomputation: {report_path}; "
            f"expected SHA-256 {digest}"
        )
    return digest, report


def verify_report(manifest_path: Path, report_path: Path) -> str:
    """Return the SHA-256 of an exact reproduced report, or raise BenchmarkError."""
    return _verify_report(manifest_path, report_path)[0]


def _markdown_summary(digest: str, report: dict) -> str:
    """Render verified aggregates only; never include arbitrary model prose."""
    summary = report["summary"]
    lines = [
        f"# Verified benchmark: {report['benchmark_id']}", "",
        f"Report SHA-256: `{digest}`", "",
        f"Evidence class: `{report['evidence_class']}`. "
        "Not evidence of live Minecraft outcomes.", "",
        f"Planned trials: {summary['trial_count']}.", "",
        "| Condition | Completed/planned | Scored/planned | Completion | Unscored sensitivity |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for row in summary["conditions"]:
        bounds = row["unscored_completion_sensitivity"]
        lines.append(
            f"| {row['condition_id']} | {row['completed']}/{row['trials']} | "
            f"{row['scored_trials']}/{row['trials']} | {row['completion_rate']:.2%} | "
            f"{bounds['lower']:.2%} to {bounds['upper']:.2%} |"
        )
    lines.extend(["", "## Paired comparisons against baseline", "",
        "| Candidate | Planned pairs | Both scored | Matching start + scored | Completion delta | Unscored sensitivity | Seed-cluster interval (95%) | Seeds |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ])
    for pair in summary["paired_comparisons"]:
        bounds = pair["unscored_pair_sensitivity"]
        cluster = pair["seed_cluster_uncertainty"]
        lines.append(
            f"| {pair['candidate_condition']} | {pair['pair_count']} | "
            f"{pair['pair_coverage']['both_scored']} | {pair['matching_start_scored_pairs']} | "
            f"{pair['mean_paired_completion_delta']:+.2%} | "
            f"{bounds['lower']:+.2%} to {bounds['upper']:+.2%} | "
            f"{cluster['lower']:+.2%} to {cluster['upper']:+.2%} | {cluster['clusters']} |"
        )
    lines.extend(["", "Deltas are percentage-point differences on the planned denominator. "
        "Unscored sensitivity is not a confidence interval. Seed-cluster intervals "
        "are descriptive, especially with few seeds; matching recorded starts do not prove "
        "equal world resets.", "", "## Joint outcomes (matching recorded start + both scored)", "",
        "| Candidate | Both complete | Candidate only complete | Baseline only complete | Neither complete |",
        "| --- | ---: | ---: | ---: | ---: |",
    ])
    for pair in summary["paired_comparisons"]:
        counts = pair["matching_start_scored_pair_outcomes"]
        lines.append(
            f"| {pair['candidate_condition']} | {counts['both_completed']} | "
            f"{counts['candidate_only_completed']} | {counts['baseline_only_completed']} | "
            f"{counts['neither_completed']} |"
        )
    lines.extend(["", "These counts exclude pairs with unscored outcomes or "
        "different/unavailable recorded starts; zero eligible pairs means no observed comparison.",
        "", "## Scenario breakdown", "",
        "| Scenario | Condition | Completed/planned | Scored/planned |",
        "| --- | --- | ---: | ---: |",
    ])
    for row in summary["condition_scenario"]:
        lines.append(
            f"| {row['scenario_id']} | {row['condition_id']} | "
            f"{row['completed']}/{row['trials']} | {row['scored_trials']}/{row['trials']} |"
        )
    return "\n".join(lines)


def _review_queue(digest: str, report: dict) -> dict:
    """Locate reviewable evidence gaps, not a list of failures to retry."""
    runs = report["runs"]
    unscored = [
        {field: row[field] for field in (
            "run_id", "scenario_id", "condition_id", "seed", "status",
            "reason_code", "source_ref")}
        for row in runs if row["status"] not in _SCORED_STATUSES
    ]
    by_key = {
        (row["scenario_id"], row["seed"], row["condition_id"]): row
        for row in runs
    }
    # Group baseline rows once: a wide model matrix must not rescan
    # every candidate's records for each comparison.
    by_condition: dict[str, list[dict]] = {}
    for row in runs:
        by_condition.setdefault(row["condition_id"], []).append(row)
    gaps = []
    for comparison in report["summary"]["paired_comparisons"]:
        baseline = comparison["baseline_condition"]
        candidate = comparison["candidate_condition"]
        for before in by_condition[baseline]:
            after = by_key[(before["scenario_id"], before["seed"], candidate)]
            old = before["recorded_actor_start_sha256"]
            new = after["recorded_actor_start_sha256"]
            if old is not None and old == new:
                continue
            gaps.append({
                "scenario_id": before["scenario_id"],
                "seed": before["seed"],
                "baseline_condition": baseline,
                "candidate_condition": candidate,
                "baseline_run_id": before["run_id"],
                "candidate_run_id": after["run_id"],
                "start_status": "unavailable" if old is None or new is None else "different",
                "baseline_source_ref": before["source_ref"],
                "candidate_source_ref": after["source_ref"],
            })
    return {
        "schema_version": 1,
        "benchmark_id": report["benchmark_id"],
        "report_sha256": digest,
        "evidence_class": report["evidence_class"],
        "claims_live_minecraft_outcomes": False,
        "unscored_trials": unscored,
        "start_evidence_gaps": gaps,
        "review_policy": (
            "Inspect original sources. Do not drop, rerun selectively, or overwrite trials. "
            "Preserve the original report and preregister any replacement experiment."
        ),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--summary", action="store_true", help="print verified Markdown aggregates")
    output.add_argument("--review-queue", action="store_true", help="print verified JSON evidence gaps")
    args = parser.parse_args(argv)
    try:
        digest, report = _verify_report(args.manifest, args.report)
    except BenchmarkError as exc:
        print(f"benchmark error: {exc}", file=sys.stderr)
        return 2
    if args.review_queue:
        print(json.dumps(_review_queue(digest, report), indent=2, sort_keys=True))
    elif args.summary:
        print(_markdown_summary(digest, report))
    else:
        print(f"verified canonical benchmark report: SHA-256 {digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
