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


def verify_report(manifest_path: Path, report_path: Path) -> str:
    """Return the SHA-256 of an exact reproduced report, or raise BenchmarkError."""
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
