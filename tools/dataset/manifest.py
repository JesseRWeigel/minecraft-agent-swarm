#!/usr/bin/env python3
"""Strict streaming readers for private dataset archive manifests."""

from __future__ import annotations

from collections import Counter
from contextlib import ExitStack, closing
import datetime as dt
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import stat
import tempfile
from typing import Iterator


MAX_V1_MANIFEST_BYTES = 32 * 1024 * 1024
MAX_V2_ROOT_BYTES = 1024 * 1024
MAX_SHARD_BYTES = 16 * 1024 * 1024
MAX_RECORD_LINE_BYTES = 64 * 1024
MAX_AUDIT_LINE_BYTES = 4 * 1024 * 1024
MAX_EVENT_LINE_BYTES = 2 * 1024 * 1024
EVENT_KINDS = {
    "model_request",
    "model_response",
    "action_started",
    "action_finished",
    "observation",
    "episode_finished",
}
HASH_RE = re.compile(r"[a-f0-9]{64}")
V2_TOTAL_FIELDS = {
    "files",
    "captured_bytes",
    "shards",
    "events",
    "episodes",
    "referenced_payloads",
    "copied_payloads",
    "audit_findings",
}
V2_STORAGE_FIELDS = {
    "total_bytes",
    "free_bytes",
    "total_inodes",
    "free_inodes",
    "fragment_bytes",
    "required_bytes_preflight",
    "required_inodes_preflight",
    "reserve_bytes",
    "reserve_inodes",
}
V2_SOURCE_KINDS = {"event_jsonl", "event_payload", "export_audit"}


class ManifestError(ValueError):
    """A manifest or one of its archived files cannot be trusted."""


def _reject_constant(_value: str):
    raise ManifestError("nonfinite JSON constant")


def strict_decode(data: bytes | str):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ManifestError(f"duplicate JSON key: {key}")
            result[key] = value
        return result

    def number(value: str):
        result = float(value)
        if not math.isfinite(result):
            raise ManifestError("nonfinite JSON number")
        return result

    try:
        return json.loads(
            data,
            parse_constant=_reject_constant,
            object_pairs_hook=pairs,
            parse_float=number,
        )
    except (json.JSONDecodeError, UnicodeError, RecursionError) as error:
        raise ManifestError(f"invalid JSON: {error}") from error


def _portable_relpath(value: object, label: str) -> str:
    if not isinstance(value, str) or not value or "\\" in value or ":" in value:
        raise ManifestError(f"invalid {label} path")
    if value.startswith("/") or any(part in ("", ".", "..") for part in value.split("/")):
        raise ManifestError(f"{label} path traversal is not allowed")
    parsed = PurePosixPath(value)
    if parsed.is_absolute():
        raise ManifestError(f"invalid {label} path")
    return value


def safe_archive_file(root: Path, relpath: object) -> Path:
    rel = _portable_relpath(relpath, "archive")
    target = root
    for part in PurePosixPath(rel).parts:
        target = target / part
        if target.is_symlink():
            raise ManifestError(f"archive symlink is not allowed: {rel}")
    try:
        info = target.lstat()
    except FileNotFoundError as error:
        raise ManifestError(f"missing archive file: {rel}") from error
    if not stat.S_ISREG(info.st_mode):
        raise ManifestError(f"archive path is not a regular file: {rel}")
    return target


def _read_document(path: Path) -> tuple[dict, str]:
    if path.is_symlink():
        raise ManifestError("manifest symlink is not allowed")
    try:
        info = path.stat()
    except FileNotFoundError as error:
        raise ManifestError(f"missing manifest: {path}") from error
    if not stat.S_ISREG(info.st_mode):
        raise ManifestError("manifest is not a regular file")
    limit = max(MAX_V1_MANIFEST_BYTES, MAX_V2_ROOT_BYTES)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    def identity(metadata):
        return (metadata.st_dev, metadata.st_ino, metadata.st_size,
                metadata.st_mtime_ns, metadata.st_ctime_ns)

    with os.fdopen(os.open(path, flags), "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ManifestError("manifest is not a regular file")
        if identity(info) != identity(before):
            raise ManifestError("manifest changed before reading")
        data = handle.read(limit + 1)
        after = os.fstat(handle.fileno())
    try:
        current = path.lstat()
    except FileNotFoundError as error:
        raise ManifestError("manifest changed while reading") from error
    if (not stat.S_ISREG(current.st_mode)
            or identity(before) != identity(after)
            or identity(after) != identity(current)):
        raise ManifestError("manifest changed while reading")
    if len(data) > limit:
        raise ManifestError("oversized manifest")
    document = strict_decode(data)
    if not isinstance(document, dict):
        raise ManifestError("manifest root must be an object")
    version = document.get("schema_version")
    if type(version) is not int or version not in (1, 2):
        raise ManifestError("unsupported manifest schema version")
    version_limit = MAX_V1_MANIFEST_BYTES if version == 1 else MAX_V2_ROOT_BYTES
    if len(data) > version_limit:
        raise ManifestError("oversized manifest root")
    return document, hashlib.sha256(data).hexdigest()


def _nonnegative_int(value: object, label: str) -> int:
    if type(value) is not int or value < 0:
        raise ManifestError(f"invalid {label}")
    return value


def _positive_int(value: object, label: str) -> int:
    result = _nonnegative_int(value, label)
    if result == 0:
        raise ManifestError(f"invalid {label}")
    return result


def _hash(value: object, label: str) -> str:
    if not isinstance(value, str) or not HASH_RE.fullmatch(value):
        raise ManifestError(f"invalid {label} hash")
    return value


def _validate_file_entry(entry: object, schema_version: int) -> dict:
    if not isinstance(entry, dict):
        raise ManifestError("invalid file record")
    _portable_relpath(entry.get("archive_relpath"), "archive")
    _portable_relpath(entry.get("source_relpath"), "source")
    _hash(entry.get("sha256"), "file")
    captured = _nonnegative_int(entry.get("captured_bytes"), "captured bytes")
    source_size = _nonnegative_int(entry.get("source_size_at_open"), "source size")
    if source_size < captured:
        raise ManifestError("source size is smaller than captured bytes")
    if entry.get("status") not in ("complete", "complete_prefix"):
        raise ManifestError("invalid capture status")
    if not isinstance(entry.get("source_kind"), str) or not entry["source_kind"]:
        raise ManifestError("missing source kind")
    if schema_version == 2 and entry["source_kind"] not in V2_SOURCE_KINDS:
        raise ManifestError("invalid version-2 source kind")
    cutoff = entry.get("complete_line_cutoff")
    if cutoff is not None and (type(cutoff) is not int or not 0 <= cutoff <= captured):
        raise ManifestError("invalid complete-line cutoff")
    if schema_version == 1 and entry["source_kind"] == "trajectory_jsonl" and cutoff != captured:
        raise ManifestError("invalid trajectory cutoff")
    if "expected_sha256" in entry:
        _hash(entry["expected_sha256"], "expected file")
    if "transformation_version" in entry and not isinstance(entry["transformation_version"], str):
        raise ManifestError("invalid transformation version")
    return entry


class ManifestReader:
    """Open one finalized v1 archive or v2 sharded run export."""

    def __init__(self, manifest_path: Path | str):
        self.path = Path(manifest_path).absolute()
        self.root = self.path.parent
        self.document, self.manifest_sha256 = _read_document(self.path)
        self.schema_version = self.document["schema_version"]
        if self.schema_version == 1:
            if self.document.get("complete") is not True or not isinstance(self.document.get("files"), list):
                raise ManifestError("require complete version-1 archive")
        else:
            self._validate_v2_root()

    def _validate_v2_root(self) -> None:
        doc = self.document
        if doc.get("manifest_kind") != "run_export" or doc.get("copy_complete") is not True:
            raise ManifestError("require complete version-2 run export")
        if doc.get("episode_complete") is not False or doc.get("episode_completion_basis") != "not_independently_verified":
            raise ManifestError("episode completeness must remain independently unverified")
        if not isinstance(doc.get("run_id"), str) or not doc["run_id"]:
            raise ManifestError("missing run ID")
        if doc.get("scope") not in ("closed_run", "observed_prefix"):
            raise ManifestError("invalid run scope")
        if doc.get("run_closed") is not (doc["scope"] == "closed_run"):
            raise ManifestError("run closure status conflicts with scope")
        if doc.get("censored") is not (doc["scope"] == "observed_prefix"):
            raise ManifestError("censoring status conflicts with scope")
        closure = doc.get("closure")
        if not isinstance(closure, dict) or closure.get("kind") not in ("offline_snapshot", "operator_assertion"):
            raise ManifestError("invalid closure provenance")
        for key in ("reference", "asserted_by"):
            if not isinstance(closure.get(key), str) or not closure[key].strip():
                raise ManifestError("incomplete closure provenance")
        if not isinstance(doc.get("audit"), dict) or not isinstance(doc.get("storage"), dict):
            raise ManifestError("missing audit or storage summary")
        totals = doc.get("totals")
        if not isinstance(totals, dict):
            raise ManifestError("missing manifest totals")
        if set(totals) != V2_TOTAL_FIELDS:
            raise ManifestError("version-2 totals have missing or unknown fields")
        for key in V2_TOTAL_FIELDS:
            _nonnegative_int(totals.get(key), f"total {key}")
        if totals["shards"] == 0:
            raise ManifestError("invalid total shards")
        if totals["episodes"] > totals["events"]:
            raise ManifestError("total episodes cannot exceed total events")
        if totals["referenced_payloads"] > totals["events"]:
            raise ManifestError("total referenced payloads cannot exceed total events")
        if totals["copied_payloads"] > totals["referenced_payloads"]:
            raise ManifestError("total copied payloads cannot exceed referenced payloads")
        audit = doc["audit"]
        if set(audit) != {"findings", "by_kind"}:
            raise ManifestError("audit summary has missing or unknown fields")
        findings = _nonnegative_int(audit.get("findings"), "audit findings")
        by_kind = audit.get("by_kind")
        if not isinstance(by_kind, dict):
            raise ManifestError("invalid audit by_kind")
        for kind, count in by_kind.items():
            if not isinstance(kind, str) or not kind:
                raise ManifestError("invalid audit finding kind")
            _positive_int(count, f"audit by_kind count for {kind}")
        if sum(by_kind.values()) != findings or findings != totals["audit_findings"]:
            raise ManifestError("audit findings do not reconcile with totals")

        storage = doc["storage"]
        if set(storage) != V2_STORAGE_FIELDS:
            raise ManifestError("storage summary has missing or unknown fields")
        for key in V2_STORAGE_FIELDS:
            _nonnegative_int(storage.get(key), f"storage {key}")
        _positive_int(storage["fragment_bytes"], "storage fragment_bytes")
        if storage["free_bytes"] > storage["total_bytes"]:
            raise ManifestError("storage free_bytes exceeds total_bytes")
        if storage["free_inodes"] > storage["total_inodes"]:
            raise ManifestError("storage free_inodes exceeds total_inodes")
        if storage["free_bytes"] < storage["required_bytes_preflight"] + storage["reserve_bytes"]:
            raise ManifestError("storage byte preflight does not preserve its reserve")
        if storage["free_inodes"] < storage["required_inodes_preflight"] + storage["reserve_inodes"]:
            raise ManifestError("storage inode preflight does not preserve its reserve")
        shards = doc.get("shards")
        if not isinstance(shards, list) or len(shards) != totals["shards"]:
            raise ManifestError("manifest shard count mismatch")
        seen = set()
        for shard in shards:
            if not isinstance(shard, dict):
                raise ManifestError("invalid shard record")
            rel = _portable_relpath(shard.get("archive_relpath"), "shard")
            if rel in seen:
                raise ManifestError("duplicate shard path")
            seen.add(rel)
            _hash(shard.get("sha256"), "shard")
            size = _nonnegative_int(shard.get("bytes"), "shard bytes")
            if size > MAX_SHARD_BYTES:
                raise ManifestError("oversized manifest shard")
            _nonnegative_int(shard.get("file_count"), "shard file count")
            _nonnegative_int(shard.get("captured_bytes"), "shard captured bytes")

    def iter_files(self) -> Iterator[dict]:
        with tempfile.TemporaryDirectory(prefix="manifest-paths-") as temporary:
            database = sqlite3.connect(Path(temporary) / "paths.sqlite")
            database.execute("CREATE TABLE paths(path TEXT PRIMARY KEY)")
            total_files = 0
            total_bytes = 0
            try:
                if self.schema_version == 1:
                    sources = iter(self.document["files"])
                else:
                    sources = self._iter_v2_files()
                for raw_entry in sources:
                    entry = _validate_file_entry(raw_entry, self.schema_version)
                    try:
                        database.execute("INSERT INTO paths VALUES (?)", (entry["archive_relpath"],))
                    except sqlite3.IntegrityError as error:
                        raise ManifestError(f"duplicate archive path: {entry['archive_relpath']}") from error
                    total_files += 1
                    total_bytes += entry["captured_bytes"]
                    yield entry
                if self.schema_version == 2:
                    totals = self.document["totals"]
                    if total_files != totals["files"] or total_bytes != totals["captured_bytes"]:
                        raise ManifestError("manifest totals do not reconcile")
            finally:
                database.close()

    def _iter_v2_files(self) -> Iterator[dict]:
        for shard in self.document["shards"]:
            target = safe_archive_file(self.root, shard["archive_relpath"])
            count = 0
            captured = 0
            digest = hashlib.sha256()
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            with os.fdopen(os.open(target, flags), "rb") as handle:
                before = os.fstat(handle.fileno())
                if not stat.S_ISREG(before.st_mode):
                    raise ManifestError("manifest shard is not a regular file")
                if before.st_size != shard["bytes"]:
                    raise ManifestError("manifest shard size mismatch")
                remaining = before.st_size
                while remaining:
                    line = handle.readline(min(MAX_RECORD_LINE_BYTES + 1, remaining))
                    if not line:
                        raise ManifestError("manifest shard changed while reading")
                    remaining -= len(line)
                    digest.update(line)
                    if len(line) > MAX_RECORD_LINE_BYTES:
                        raise ManifestError("manifest shard record is oversized")
                    if not line.endswith(b"\n"):
                        raise ManifestError("manifest shard has an incomplete tail")
                    entry = strict_decode(line)
                    entry = _validate_file_entry(entry, 2)
                    count += 1
                    captured += entry["captured_bytes"]
                    yield entry
                after = os.fstat(handle.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (
                after.st_size,
                after.st_mtime_ns,
                after.st_ino,
            ):
                raise ManifestError("manifest shard changed while reading")
            if digest.hexdigest() != shard["sha256"]:
                raise ManifestError("manifest shard hash mismatch")
            if count != shard["file_count"] or captured != shard["captured_bytes"]:
                raise ManifestError("manifest shard totals do not reconcile")


def _verify_file(path: Path, entry: dict) -> None:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    digest = hashlib.sha256()
    size = 0
    with os.fdopen(os.open(path, flags), "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ManifestError("archive path is not a regular file")
        if before.st_size != entry["captured_bytes"]:
            raise ManifestError(f"archive file hash or size mismatch: {entry['archive_relpath']}")
        # Check only the declared snapshot, never chase a concurrent append.
        while size < before.st_size:
            chunk = handle.read(min(1024 * 1024, before.st_size - size))
            if not chunk:
                raise ManifestError("archive file changed while verifying")
            digest.update(chunk)
            size += len(chunk)
        cutoff = entry.get("complete_line_cutoff")
        if cutoff:
            handle.seek(cutoff - 1)
            cutoff_byte = handle.read(1)
        else:
            cutoff_byte = b""
        after = os.fstat(handle.fileno())
    if (before.st_size, before.st_mtime_ns, before.st_ino) != (
        after.st_size,
        after.st_mtime_ns,
        after.st_ino,
    ):
        raise ManifestError("archive file changed while verifying")
    if size != entry["captured_bytes"] or digest.hexdigest() != entry["sha256"]:
        raise ManifestError(f"archive file hash or size mismatch: {entry['archive_relpath']}")
    if cutoff and cutoff_byte != b"\n":
        raise ManifestError(f"complete-line cutoff is not newline terminated: {entry['archive_relpath']}")


def is_unicode_text(value: object) -> bool:
    """Require text representable as UTF-8, including valid non-BMP characters."""
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _event_schema_errors(event: dict) -> list[str]:
    errors = []
    if type(event.get("schemaVersion")) is not int or event.get("schemaVersion") != 1:
        errors.append("schemaVersion")
    for field in ("eventId", "runId", "episodeId", "botId", "occurredAt", "kind"):
        if not is_unicode_text(event.get(field)) or not event[field]:
            errors.append(field)
    if type(event.get("sequence")) is not int or event.get("sequence", 0) < 1:
        errors.append("sequence")
    monotonic = event.get("monotonicMs")
    try:
        valid_monotonic = (
            type(monotonic) in (int, float) and monotonic >= 0 and math.isfinite(monotonic)
        )
    except OverflowError:
        # A JSON integer can be larger than a finite duration can represent.
        valid_monotonic = False
    if not valid_monotonic:
        errors.append("monotonicMs")
    for field in ("actionId", "requestId"):
        value = event.get(field)
        if value is not None and (not is_unicode_text(value) or not value):
            errors.append(field)
    kind = event.get("kind")
    if not isinstance(kind, str) or kind not in EVENT_KINDS:
        errors.append("kind")
    if kind in ("action_started", "action_finished") and not isinstance(event.get("actionId"), str):
        errors.append("actionId_required")
    if kind in ("model_request", "model_response") and not isinstance(event.get("requestId"), str):
        errors.append("requestId_required")
    occurred = event.get("occurredAt")
    if isinstance(occurred, str):
        try:
            timestamp = dt.datetime.fromisoformat(occurred.replace("Z", "+00:00"))
            if timestamp.tzinfo is None:
                errors.append("occurredAt_timezone")
        except ValueError:
            errors.append("occurredAt_format")
    return errors


def scan_events(event_file: Path, run_id: str, finding, accepted) -> tuple[int, int, tuple[int, int, int, str]]:
    """Read the complete physical stream using the export acceptance rules."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    digest = hashlib.sha256()
    event_count = 0
    complete_line_cutoff = 0
    offset = 0
    with os.fdopen(os.open(event_file, flags), "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ManifestError("event source is not a regular file")
        # A telemetry writer may append indefinitely. Read only the bytes
        # present when the descriptor was opened, then reject any change.
        while offset < before.st_size:
            line = handle.readline(min(MAX_EVENT_LINE_BYTES + 1, before.st_size - offset))
            if not line:
                raise ManifestError("event source changed while auditing")
            digest.update(line)
            offset += len(line)
            if len(line) > MAX_EVENT_LINE_BYTES:
                finding("oversized_event_line", offset=offset)
                while not line.endswith(b"\n") and offset < before.st_size:
                    line = handle.readline(min(1024 * 1024, before.st_size - offset))
                    if not line:
                        raise ManifestError("event source changed while auditing")
                    digest.update(line)
                    offset += len(line)
                if line.endswith(b"\n"):
                    complete_line_cutoff = offset
                continue
            if not line.endswith(b"\n"):
                finding("incomplete_event_tail", offset=offset - len(line), bytes=len(line))
                break
            complete_line_cutoff = offset
            try:
                event = strict_decode(line)
            except ValueError as error:
                finding("malformed_event", offset=offset - len(line), error=str(error))
                continue
            if not isinstance(event, dict):
                finding("invalid_event_schema", offset=offset - len(line))
                continue
            schema_errors = _event_schema_errors(event)
            if schema_errors:
                finding(
                    "invalid_event_schema",
                    offset=offset - len(line),
                    fields=sorted(set(schema_errors)),
                )
                continue
            if event.get("runId") != run_id:
                finding("event_outside_run", event_id=event.get("eventId"), observed_run_id=event.get("runId"))
                continue
            expected_episode_id = f"{run_id}:{event['botId']}"
            if event["episodeId"] != expected_episode_id:
                finding(
                    "invalid_episode_linkage",
                    event_id=event["eventId"],
                    expected_episode_id=expected_episode_id,
                )
                continue
            event_count += 1
            accepted(event, offset - len(line))
        after = os.fstat(handle.fileno())
    if (before.st_size, before.st_mtime_ns, before.st_ino) != (
        after.st_size,
        after.st_mtime_ns,
        after.st_ino,
    ):
        raise ManifestError("event source changed while auditing")
    return event_count, complete_line_cutoff, (after.st_size, after.st_mtime_ns, after.st_ino, digest.hexdigest())


def _event_counts(path: Path, entry: dict, run_id: str, db: sqlite3.Connection) -> dict[str, int]:
    # Keep distinct identifiers on disk, not in memory. Count accepted physical
    # rows (including duplicate event IDs) exactly as the exporter does.
    def accepted(event, _offset):
        db.execute("INSERT OR IGNORE INTO episodes VALUES (?)", (event["episodeId"],))
        db.execute(
            "INSERT INTO accepted_event_ids VALUES (?,1) "
            "ON CONFLICT(id) DO UPDATE SET occurrences=occurrences+1",
            (event["eventId"],),
        )
        ref = event.get("payloadRef")
        if isinstance(ref, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", ref):
            db.execute("INSERT OR IGNORE INTO referenced_payloads VALUES (?)", (ref[7:],))

    count, cutoff, state = scan_events(path, run_id, lambda *_args, **_detail: None, accepted)
    if state[0] != entry["captured_bytes"] or state[3] != entry["sha256"]:
        raise ManifestError("event stream hash or size mismatch")
    if cutoff != entry["complete_line_cutoff"]:
        raise ManifestError("event stream cutoff does not match captured complete lines")
    return {
        "events": count,
        "episodes": db.execute("SELECT count(*) FROM episodes").fetchone()[0],
        "referenced_payloads": db.execute("SELECT count(*) FROM referenced_payloads").fetchone()[0],
    }


def _payload_source_path(expected: str) -> str:
    return f"payloads/{expected[:2]}/{expected}.json"


def _track_copied_payload(db: sqlite3.Connection, entry: dict) -> None:
    actual = entry["sha256"]
    expected = entry.get("expected_sha256", actual)
    source = _payload_source_path(expected)
    if entry["source_relpath"] != source or entry["archive_relpath"] != f"files/{source}":
        raise ManifestError("copied payload path does not match its content-addressed identity")
    if "expected_sha256" in entry and actual == expected:
        raise ManifestError("copied payload marks a matching hash as corrupt")
    try:
        db.execute("INSERT INTO copied_payloads VALUES (?, ?, ?)", (expected, actual, source))
    except sqlite3.IntegrityError as error:
        raise ManifestError("duplicate copied payload identity") from error


def _track_payload_finding(db: sqlite3.Connection, kind: str, detail: dict) -> None:
    if kind not in {"missing_payload", "corrupt_payload"}:
        return
    reference = detail.get("reference")
    if not isinstance(reference, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", reference):
        raise ManifestError(f"invalid {kind} payload audit reference")
    expected = reference[7:]
    try:
        if kind == "missing_payload":
            db.execute("INSERT INTO missing_payloads VALUES (?)", (expected,))
        else:
            actual = _hash(detail.get("actual_sha256"), "corrupt payload audit")
            source = _payload_source_path(expected)
            if actual == expected or detail.get("source_relpath") != source:
                raise ManifestError("invalid corrupt payload audit identity")
            db.execute("INSERT INTO corrupt_payloads VALUES (?, ?, ?)", (expected, actual, source))
    except sqlite3.IntegrityError as error:
        raise ManifestError(f"duplicate {kind} audit reference") from error


def _verify_payload_references(db: sqlite3.Connection) -> None:
    # The referenced hashes must partition disjointly into copied and missing
    # identities. Matching counts alone do not prevent a substituted blob or a
    # relabelled missing finding, even when all artifact hashes are consistent.
    checks = (
        ("SELECT expected FROM copied_payloads INTERSECT SELECT expected FROM missing_payloads",
         "payload is both copied and reported missing"),
        ("SELECT expected FROM referenced_payloads EXCEPT SELECT expected FROM copied_payloads "
         "EXCEPT SELECT expected FROM missing_payloads",
         "referenced payload is neither copied nor reported missing"),
        ("SELECT expected FROM copied_payloads EXCEPT SELECT expected FROM referenced_payloads",
         "copied payload is not referenced by the event stream"),
        ("SELECT expected FROM missing_payloads EXCEPT SELECT expected FROM referenced_payloads",
         "missing payload was not referenced by the event stream"),
        ("SELECT expected, actual, source FROM copied_payloads WHERE expected != actual "
         "EXCEPT SELECT expected, actual, source FROM corrupt_payloads",
         "corrupt copied payload does not match its audit finding"),
        ("SELECT expected, actual, source FROM corrupt_payloads "
         "EXCEPT SELECT expected, actual, source FROM copied_payloads WHERE expected != actual",
         "corrupt payload audit does not match the copied bytes"),
    )
    for query, message in checks:
        if db.execute(query).fetchone() is not None:
            raise ManifestError(message)


def _track_duplicate_event_finding(db: sqlite3.Connection, detail: dict) -> None:
    event_id = detail.get("event_id")
    if set(detail) != {"event_id"} or not is_unicode_text(event_id) or not event_id:
        raise ManifestError("invalid duplicate event audit identity")
    db.execute(
        "INSERT INTO duplicate_event_findings VALUES (?,1) "
        "ON CONFLICT(id) DO UPDATE SET occurrences=occurrences+1",
        (event_id,),
    )


def _verify_duplicate_events(db: sqlite3.Connection) -> None:
    # Each accepted occurrence after the first creates exactly one finding.
    # Recount the per-ID multiplicity, not just a global duplicate total,
    # so withholding a finding or assigning it to another event fails even
    # if all manifest, shard, and audit hashes have been recomputed.
    expected = "SELECT id,occurrences-1 FROM accepted_event_ids WHERE occurrences>1"
    reported = "SELECT id,occurrences FROM duplicate_event_findings"
    for left, right in ((expected, reported), (reported, expected)):
        if db.execute(f"{left} EXCEPT {right}").fetchone() is not None:
            raise ManifestError("duplicate event audit findings do not match accepted event IDs")


def _audit_counts(path: Path, entry: dict, db: sqlite3.Connection) -> dict[str, int]:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    digest = hashlib.sha256()
    size = 0
    previous_id = 0
    counts: Counter[str] = Counter()
    with os.fdopen(os.open(path, flags), "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ManifestError("audit path is not a regular file")
        if before.st_size != entry["captured_bytes"]:
            raise ManifestError("audit file hash or size mismatch")
        while size < before.st_size:
            line = handle.readline(min(MAX_AUDIT_LINE_BYTES + 1, before.st_size - size))
            if not line:
                raise ManifestError("audit file changed while verifying")
            digest.update(line)
            size += len(line)
            if len(line) > MAX_AUDIT_LINE_BYTES:
                raise ManifestError("audit record is oversized")
            if not line.endswith(b"\n"):
                raise ManifestError("audit file has an incomplete tail")
            record = strict_decode(line)
            if not isinstance(record, dict) or set(record) != {"finding_id", "kind", "detail"}:
                raise ManifestError("invalid audit record schema")
            finding_id = record.get("finding_id")
            if type(finding_id) is not int or finding_id != previous_id + 1:
                raise ManifestError("invalid audit finding sequence")
            kind = record.get("kind")
            if not isinstance(kind, str) or not kind or not isinstance(record.get("detail"), dict):
                raise ManifestError("invalid audit record schema")
            _track_payload_finding(db, kind, record["detail"])
            if kind == "duplicate_event_id":
                _track_duplicate_event_finding(db, record["detail"])
            previous_id = finding_id
            counts[kind] += 1
        after = os.fstat(handle.fileno())
    if (before.st_size, before.st_mtime_ns, before.st_ino) != (
        after.st_size,
        after.st_mtime_ns,
        after.st_ino,
    ):
        raise ManifestError("audit file changed while verifying")
    if size != entry["captured_bytes"] or digest.hexdigest() != entry["sha256"]:
        raise ManifestError("audit file hash or size mismatch")
    return dict(sorted(counts.items()))


def verify_manifest(manifest_path: Path | str) -> dict:
    reader = ManifestReader(manifest_path)
    with ExitStack() as resources:
        db = None
        if reader.schema_version == 2:
            temporary = resources.enter_context(tempfile.TemporaryDirectory(prefix="manifest-payloads-"))
            db = resources.enter_context(closing(sqlite3.connect(Path(temporary) / "identities.sqlite")))
            db.executescript("""
                PRAGMA temp_store=FILE;
                PRAGMA cache_size=-2048;
                PRAGMA temp.cache_size=-2048;
                CREATE TABLE episodes(id TEXT PRIMARY KEY);
                CREATE TABLE accepted_event_ids(id TEXT PRIMARY KEY, occurrences INTEGER NOT NULL);
                CREATE TABLE duplicate_event_findings(id TEXT PRIMARY KEY, occurrences INTEGER NOT NULL);
                CREATE TABLE referenced_payloads(expected TEXT PRIMARY KEY);
                CREATE TABLE copied_payloads(expected TEXT PRIMARY KEY, actual TEXT, source TEXT);
                CREATE TABLE missing_payloads(expected TEXT PRIMARY KEY);
                CREATE TABLE corrupt_payloads(expected TEXT PRIMARY KEY, actual TEXT, source TEXT);
            """)
        files = 0
        captured = 0
        source_kinds: Counter[str] = Counter()
        observed_audit_counts = None
        observed_event_counts = None
        for entry in reader.iter_files():
            target = safe_archive_file(reader.root, entry["archive_relpath"])
            _verify_file(target, entry)
            source_kinds[entry["source_kind"]] += 1
            if reader.schema_version == 2 and entry["source_kind"] == "event_jsonl":
                observed_event_counts = _event_counts(target, entry, reader.document["run_id"], db)
            if reader.schema_version == 2 and entry["source_kind"] == "export_audit":
                observed_audit_counts = _audit_counts(target, entry, db)
            if reader.schema_version == 2 and entry["source_kind"] == "event_payload":
                _track_copied_payload(db, entry)
            files += 1
            captured += entry["captured_bytes"]
        if reader.schema_version == 2:
            totals = reader.document["totals"]
            expected_kinds = {
                "event_jsonl": 1,
                "event_payload": totals["copied_payloads"],
                "export_audit": 1,
            }
            if dict(source_kinds) != {key: value for key, value in expected_kinds.items() if value}:
                raise ManifestError("version-2 source kinds do not reconcile with totals")
            if observed_audit_counts != reader.document["audit"]["by_kind"]:
                raise ManifestError("audit records do not reconcile with the root summary")
            missing_payloads = observed_audit_counts.get("missing_payload", 0)
            if totals["referenced_payloads"] != totals["copied_payloads"] + missing_payloads:
                raise ManifestError("payload reference totals do not reconcile with audit records")
            if observed_event_counts != {key: totals[key] for key in ("events", "episodes", "referenced_payloads")}:
                raise ManifestError("event stream totals do not reconcile with the root summary")
            _verify_payload_references(db)
            _verify_duplicate_events(db)
    _, final_manifest_hash = _read_document(reader.path)
    if final_manifest_hash != reader.manifest_sha256:
        raise ManifestError("manifest changed while verifying")
    return {
        "schema_version": reader.schema_version,
        "files": files,
        "captured_bytes": captured,
        "shards": len(reader.document.get("shards", [])),
        "manifest_sha256": reader.manifest_sha256,
    }
