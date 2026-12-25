#!/usr/bin/env python3
"""Recompute and verify a canonical offline benchmark report without rewriting it."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

from .runner import BenchmarkError, run_benchmark


def verify_report(manifest_path: Path, report_path: Path) -> str:
    """Return the SHA-256 of an exact reproduced report, or raise BenchmarkError."""
    # Validate all pinned inputs and the evaluator before considering any
    # claims in the supplied report. Do not parse or trust its summary.
    report = run_benchmark(manifest_path)
    expected = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode("utf-8")
    digest = hashlib.sha256(expected).hexdigest()
    try:
        if not report_path.is_file():
            raise BenchmarkError(f"report is not a regular file: {report_path}")
        with report_path.open("rb") as handle:
            # Never load an arbitrarily oversized supplied artifact.
            matches = handle.read(len(expected) + 1) == expected
    except OSError as exc:
        raise BenchmarkError(f"could not read report: {report_path}: {exc}") from exc
    if not matches:
        raise BenchmarkError(
            f"report differs from canonical recomputation: {report_path}; "
            f"expected SHA-256 {digest}"
        )
    return digest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        digest = verify_report(args.manifest, args.report)
    except BenchmarkError as exc:
        print(f"benchmark error: {exc}", file=sys.stderr)
        return 2
    print(f"verified canonical benchmark report: SHA-256 {digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
