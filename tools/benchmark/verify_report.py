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

from .runner import BenchmarkError, run_benchmark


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
            if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(observed, opened):
                raise BenchmarkError(f"report changed or is not a regular file: {report_path}")
            # Never load an arbitrarily oversized supplied artifact.
            matches = handle.read(len(expected) + 1) == expected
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
        "equal world resets.", "", "## Scenario breakdown", "",
        "| Scenario | Condition | Completed/planned | Scored/planned |",
        "| --- | --- | ---: | ---: |",
    ])
    for row in summary["condition_scenario"]:
        lines.append(
            f"| {row['scenario_id']} | {row['condition_id']} | "
            f"{row['completed']}/{row['trials']} | {row['scored_trials']}/{row['trials']} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--summary", action="store_true", help="print verified Markdown aggregates")
    args = parser.parse_args(argv)
    try:
        digest, report = _verify_report(args.manifest, args.report)
    except BenchmarkError as exc:
        print(f"benchmark error: {exc}", file=sys.stderr)
        return 2
    print(_markdown_summary(digest, report) if args.summary else
          f"verified canonical benchmark report: SHA-256 {digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
