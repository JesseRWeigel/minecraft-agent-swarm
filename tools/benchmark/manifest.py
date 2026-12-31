"""Strict, content-pinned manifests for the offline benchmark runner."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import stat
from typing import Any


SCHEMA_VERSION = 1
MAX_JSON_BYTES = 16 * 1024 * 1024
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_GIT_COMMIT = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")
_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_ALLOWED_ADAPTERS = {"mock", "replay"}
_ALLOWED_CONDITION_KINDS = {"baseline", "coordination", "coaching"}
_BUDGET_FIELDS = {
    "max_steps",
    "timeout_seconds",
    "max_provider_requests",
    "max_input_tokens",
    "max_output_tokens",
}
_CONTEXT_FIELDS = {
    "operation_mode",
    "trial_id",
    "git_commit",
    "world_snapshot_id",
}


class ManifestError(ValueError):
    """A benchmark manifest is incomplete, unsafe, or not reproducible."""


@dataclass(frozen=True)
class LoadedExperiment:
    path: Path
    manifest_sha256: str
    manifest: dict[str, Any]
    scenarios: dict[str, Any]
    reset: dict[str, Any]
    model: dict[str, Any]
    observations: dict[str, Any]
    case_study: dict[str, Any]
    conditions: tuple[dict[str, Any], ...]
    evaluator_files: tuple[dict[str, str], ...]


def _expect_object(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ManifestError(f"{label} must be a JSON object")
    return value


def _require_string(mapping: dict[str, Any], field: str, label: str) -> str:
    value = mapping.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ManifestError(f"{label}.{field} must be a non-empty string")
    return value


def _require_id(mapping: dict[str, Any], field: str, label: str) -> str:
    value = _require_string(mapping, field, label)
    if not _ID.fullmatch(value):
        raise ManifestError(f"{label}.{field} must be a stable lowercase identifier")
    return value


def _require_schema(document: dict[str, Any], label: str) -> None:
    if type(document.get("schema_version")) is not int or document["schema_version"] != SCHEMA_VERSION:
        raise ManifestError(f"{label}.schema_version must be {SCHEMA_VERSION}")


def _same_input_snapshot(before: os.stat_result, after: os.stat_result) -> bool:
    """Compare identity and write-sensitive metadata (not access time)."""
    return (
        stat.S_ISREG(after.st_mode)
        and os.path.samestat(before, after)
        and (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        == (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
    )


def _read_json(path: Path, label: str) -> tuple[dict[str, Any], str]:
    try:
        info = path.lstat()
    except FileNotFoundError as exc:
        raise ManifestError(f"{label} does not exist: {path}") from exc
    except (OSError, ValueError) as exc:
        raise ManifestError(f"could not inspect {label}: {str(path)!r}: {exc}") from exc
    if stat.S_ISLNK(info.st_mode):
        raise ManifestError(f"{label} may not be a symlink: {path}")
    if not stat.S_ISREG(info.st_mode):
        raise ManifestError(f"{label} must be a regular file: {path}")
    if info.st_size > MAX_JSON_BYTES:
        raise ManifestError(f"{label} exceeds {MAX_JSON_BYTES} bytes")
    try:
        # Validate the opened descriptor, not just the pathname inspected
        # above. Nonblocking, nofollow opens (where supported) avoid following
        # a raced symlink or waiting for a replaced FIFO.
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        descriptor = os.open(path, flags)
        with os.fdopen(descriptor, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(info, opened):
                raise ManifestError(f"{label} changed or is not a regular file: {path}")
            if opened.st_size > MAX_JSON_BYTES:
                raise ManifestError(f"{label} exceeds {MAX_JSON_BYTES} bytes")
            if not _same_input_snapshot(info, opened):
                raise ManifestError(f"{label} changed during inspection: {path}")
            # The descriptor may grow again after fstat. Bound the actual
            # read independently of any metadata checks.
            raw = handle.read(MAX_JSON_BYTES + 1)
            if len(raw) > MAX_JSON_BYTES:
                raise ManifestError(f"{label} exceeds {MAX_JSON_BYTES} bytes")
            finished = os.fstat(handle.fileno())
            try:
                current = path.lstat()
            except FileNotFoundError as exc:
                raise ManifestError(f"{label} changed during read: {path}") from exc
            if (
                len(raw) != opened.st_size
                or not _same_input_snapshot(opened, finished)
                or not _same_input_snapshot(finished, current)
            ):
                raise ManifestError(f"{label} changed during read: {path}")
    except ManifestError:
        raise
    except (OSError, ValueError) as exc:
        raise ManifestError(f"could not read {label}: {str(path)!r}: {exc}") from exc
    digest = hashlib.sha256(raw).hexdigest()
    def reject_constant(value: str) -> None:
        raise ManifestError(f"{label} contains non-finite JSON constant: {value}")

    def finite_float(value: str) -> float:
        parsed = float(value)
        if not math.isfinite(parsed):
            raise ManifestError(f"{label} contains non-finite JSON number: {value}")
        return parsed

    def bounded_int(value: str) -> int:
        try:
            return int(value)
        except ValueError as exc:
            raise ManifestError(f"{label} contains an integer exceeding parser limits") from exc

    def unique_object(items: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in items:
            if key in result:
                raise ManifestError(f"{label} contains duplicate JSON key: {key}")
            result[key] = value
        return result

    try:
        value = json.loads(
            raw.decode("utf-8-sig"),
            parse_int=bounded_int,
            parse_constant=reject_constant,
            parse_float=finite_float,
            object_pairs_hook=unique_object,
        )
    except ManifestError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as exc:
        raise ManifestError(f"{label} is not valid UTF-8 JSON: {path}") from exc
    return _expect_object(value, label), digest


def _validate_code(
    code: dict[str, Any], adapter: str
) -> tuple[dict[str, str], ...]:
    if set(code) != {"controller", "evaluator"}:
        raise ManifestError("experiment.code must contain exactly controller and evaluator")
    controller = _expect_object(code.get("controller"), "experiment.code.controller")
    if set(controller) != {"kind", "identity"}:
        raise ManifestError("experiment.code.controller must contain exactly kind and identity")
    controller_kind = controller.get("kind")
    identity = controller.get("identity")
    if controller_kind == "synthetic_fixture":
        if adapter != "mock" or identity != "unavailable":
            raise ManifestError(
                "synthetic fixture controller identity must be unavailable in mock mode"
            )
    elif controller_kind == "git_commit":
        if adapter == "mock":
            raise ManifestError("mock experiments require a synthetic fixture controller")
        if not isinstance(identity, str) or not _GIT_COMMIT.fullmatch(identity):
            raise ManifestError("controller git_commit identity must be a full Git object ID")
    else:
        raise ManifestError("experiment.code.controller.kind is unsupported")

    evaluator = _expect_object(code.get("evaluator"), "experiment.code.evaluator")
    if set(evaluator) != {"kind", "files"}:
        raise ManifestError("experiment.code.evaluator must contain exactly kind and files")
    if evaluator.get("kind") != "content_sha256":
        raise ManifestError("experiment.code.evaluator.kind must be content_sha256")
    files = evaluator.get("files")
    required = {
        "tools/benchmark/manifest.py",
        "tools/benchmark/predicates.py",
        "tools/benchmark/runner.py",
    }
    if not isinstance(files, list) or len(files) != len(required):
        raise ManifestError("experiment.code.evaluator.files must pin all evaluator sources")
    by_path: dict[str, str] = {}
    for index, raw in enumerate(files):
        entry = _expect_object(raw, f"experiment.code.evaluator.files[{index}]")
        if set(entry) != {"path", "sha256"}:
            raise ManifestError("evaluator source pins must contain exactly path and sha256")
        path = _require_string(entry, "path", f"experiment.code.evaluator.files[{index}]")
        expected = _require_string(entry, "sha256", f"experiment.code.evaluator.files[{index}]")
        if path in by_path:
            raise ManifestError(f"duplicate evaluator source pin: {path}")
        if path not in required or not _SHA256.fullmatch(expected):
            raise ManifestError("invalid evaluator source path or SHA-256")
        by_path[path] = expected
    if set(by_path) != required:
        raise ManifestError("experiment.code.evaluator.files must pin all evaluator sources")

    repository_root = Path(__file__).resolve().parents[2]
    checked: list[dict[str, str]] = []
    for relative in sorted(required):
        source = repository_root.joinpath(*PurePosixPath(relative).parts)
        try:
            info = source.lstat()
        except FileNotFoundError as exc:
            raise ManifestError(f"evaluator source does not exist: {relative}") from exc
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            raise ManifestError(f"evaluator source must be a regular non-symlink file: {relative}")
        observed = hashlib.sha256(source.read_bytes()).hexdigest()
        if observed != by_path[relative]:
            raise ManifestError(
                f"evaluator source hash mismatch for {relative}: "
                f"expected {by_path[relative]}, observed {observed}"
            )
        checked.append(
            {"path": relative, "sha256": by_path[relative], "observed_sha256": observed}
        )
    return tuple(checked)


def _resolve_ref(base: Path, ref: Any, label: str) -> tuple[dict[str, Any], str]:
    ref = _expect_object(ref, label)
    relative = _require_string(ref, "path", label)
    expected_hash = _require_string(ref, "sha256", label)
    if not _SHA256.fullmatch(expected_hash):
        raise ManifestError(f"{label}.sha256 must be lowercase SHA-256")
    pure = PurePosixPath(relative)
    if pure.is_absolute() or not pure.parts or any(part in {"", ".", ".."} for part in pure.parts):
        raise ManifestError(f"{label}.path must be a safe relative path")
    candidate = base.joinpath(*pure.parts)
    current = base
    for part in pure.parts:
        current = current / part
        try:
            is_symlink = current.is_symlink()
        except (OSError, ValueError) as exc:
            raise ManifestError(f"could not inspect {label}: {relative!r}: {exc}") from exc
        if is_symlink:
            raise ManifestError(f"{label} path may not contain a symlink: {relative}")
    value, actual_hash = _read_json(candidate, label)
    if actual_hash != expected_hash:
        raise ManifestError(
            f"{label} hash mismatch: expected {expected_hash}, observed {actual_hash}"
        )
    return value, actual_hash


def _validate_reset(reset: dict[str, Any]) -> None:
    _require_schema(reset, "reset_manifest")
    _require_id(reset, "world_id", "reset_manifest")
    _require_string(reset, "server_version", "reset_manifest")
    world_hash = _require_string(reset, "world_archive_sha256", "reset_manifest")
    if not _SHA256.fullmatch(world_hash):
        raise ManifestError("reset_manifest.world_archive_sha256 must be lowercase SHA-256")


def _validate_model(model: dict[str, Any]) -> None:
    _require_schema(model, "model_manifest")
    for field in ("provider", "model", "version"):
        _require_string(model, field, "model_manifest")


def _validate_scenarios(scenarios: dict[str, Any]) -> None:
    _require_schema(scenarios, "scenario_manifest")
    values = scenarios.get("scenarios")
    if not isinstance(values, list) or not values:
        raise ManifestError("scenario_manifest.scenarios must be a non-empty list")
    seen: set[str] = set()
    for index, scenario_value in enumerate(values):
        scenario = _expect_object(scenario_value, f"scenario[{index}]")
        scenario_id = _require_id(scenario, "id", f"scenario[{index}]")
        if scenario_id in seen:
            raise ManifestError(f"duplicate scenario id: {scenario_id}")
        seen.add(scenario_id)
        task = _require_string(scenario, "task", f"scenario[{index}]")
        if task not in {
            "navigate_to_region",
            "acquire_item",
            "craft_item",
            "shared_resource_handoff",
            "recover_after_injected_failure",
        }:
            raise ManifestError(f"unsupported scenario task: {task}")
        _expect_object(scenario.get("goal"), f"scenario[{index}].goal")


def _validate_observations(observations: dict[str, Any]) -> None:
    _require_schema(observations, "observation_manifest")
    if not isinstance(observations.get("runs"), list):
        raise ManifestError("observation_manifest.runs must be a list")


def _validate_case_study(case_study: dict[str, Any]) -> None:
    _require_schema(case_study, "case_study_manifest")
    if case_study.get("evidence_class") != "synthetic_mock":
        raise ManifestError("case_study_manifest.evidence_class must be synthetic_mock")
    _require_id(case_study, "scenario_id", "case_study_manifest")
    seed = case_study.get("seed")
    if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
        raise ManifestError("case_study_manifest.seed must be a non-negative integer")
    for field in (
        "before_run_id",
        "after_run_id",
        "diagnosed_failure",
        "simulated_change",
        "claim_limit",
    ):
        _require_string(case_study, field, "case_study_manifest")


def _validate_main(manifest: dict[str, Any]) -> tuple[dict[str, str], ...]:
    _require_schema(manifest, "experiment")
    _require_id(manifest, "benchmark_id", "experiment")
    adapter = manifest.get("adapter")
    if not isinstance(adapter, str) or adapter not in _ALLOWED_ADAPTERS:
        raise ManifestError("experiment.adapter must be mock or replay")

    code = _expect_object(manifest.get("code"), "experiment.code")
    evaluator_files = _validate_code(code, adapter)

    seeds = manifest.get("seeds")
    if (
        not isinstance(seeds, list)
        or len(seeds) < 2
        or any(isinstance(seed, bool) or not isinstance(seed, int) or seed < 0 for seed in seeds)
        or len(set(seeds)) != len(seeds)
    ):
        raise ManifestError("experiment.seeds must contain at least two unique non-negative integers")

    budgets = _expect_object(manifest.get("budgets"), "experiment.budgets")
    if set(budgets) != _BUDGET_FIELDS:
        raise ManifestError(f"experiment.budgets must contain exactly {sorted(_BUDGET_FIELDS)}")
    for field, value in budgets.items():
        message = f"experiment.budgets.{field} must be positive and finite"
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            raise ManifestError(message)
        # JSON integers may be too large for the float conversion in isfinite.
        try:
            finite = math.isfinite(value)
        except OverflowError as exc:
            raise ManifestError(message) from exc
        if not finite:
            raise ManifestError(message)
        if field != "timeout_seconds" and not isinstance(value, int):
            raise ManifestError(f"experiment.budgets.{field} must be an integer")

    context = _expect_object(manifest.get("collection_context"), "experiment.collection_context")
    if set(context) != _CONTEXT_FIELDS:
        raise ManifestError(
            f"experiment.collection_context must contain exactly {sorted(_CONTEXT_FIELDS)}"
        )
    for field in _CONTEXT_FIELDS - {"git_commit"}:
        _require_string(context, field, "experiment.collection_context")
    controller = code["controller"]
    context_commit = context["git_commit"]
    if controller["kind"] == "synthetic_fixture":
        if context_commit is not None:
            raise ManifestError("synthetic collection_context.git_commit must be null")
    elif context_commit != controller["identity"]:
        raise ManifestError("collection_context.git_commit must match controller identity")

    conditions = manifest.get("conditions")
    if not isinstance(conditions, list) or not conditions:
        raise ManifestError("experiment.conditions must be a non-empty list")
    ids: set[str] = set()
    baseline_count = 0
    for index, condition_value in enumerate(conditions):
        condition = _expect_object(condition_value, f"condition[{index}]")
        condition_id = _require_id(condition, "id", f"condition[{index}]")
        if condition_id in ids:
            raise ManifestError(f"duplicate condition id: {condition_id}")
        ids.add(condition_id)
        kind = condition.get("kind")
        if not isinstance(kind, str) or kind not in _ALLOWED_CONDITION_KINDS:
            raise ManifestError(f"condition[{index}].kind is unsupported")
        baseline_count += kind == "baseline"
    if baseline_count != 1:
        raise ManifestError("experiment.conditions must contain exactly one baseline")
    return evaluator_files


def load_experiment(path: Path) -> LoadedExperiment:
    """Load and validate one immutable mock/replay experiment bundle."""

    path = Path(path)
    manifest, manifest_hash = _read_json(path, "experiment")
    evaluator_files = _validate_main(manifest)
    base = path.parent
    scenarios, _ = _resolve_ref(base, manifest.get("scenario_manifest"), "scenario_manifest")
    reset, _ = _resolve_ref(base, manifest.get("reset_manifest"), "reset_manifest")
    model, _ = _resolve_ref(base, manifest.get("model_manifest"), "model_manifest")
    observations, _ = _resolve_ref(
        base, manifest.get("observation_manifest"), "observation_manifest"
    )
    case_study, _ = _resolve_ref(
        base, manifest.get("case_study_manifest"), "case_study_manifest"
    )
    _validate_scenarios(scenarios)
    _validate_reset(reset)
    _validate_model(model)
    _validate_observations(observations)
    _validate_case_study(case_study)
    if manifest["collection_context"]["world_snapshot_id"] != reset["world_id"]:
        raise ManifestError(
            "collection_context.world_snapshot_id must match reset_manifest.world_id"
        )
    if manifest["adapter"] == "mock" and model["provider"] != "mock":
        raise ManifestError("mock experiments require a mock model manifest")

    loaded_conditions: list[dict[str, Any]] = []
    for index, condition in enumerate(manifest["conditions"]):
        config, config_hash = _resolve_ref(
            base, condition.get("config"), f"condition[{index}].config"
        )
        _require_schema(config, f"condition[{index}].config")
        if config.get("condition_id") != condition["id"]:
            raise ManifestError(
                f"condition[{index}].config.condition_id must match condition id"
            )
        if config.get("kind") != condition["kind"]:
            raise ManifestError(f"condition[{index}].config.kind must match condition kind")
        loaded = dict(condition)
        loaded["config_data"] = config
        loaded["config_sha256"] = config_hash
        loaded_conditions.append(loaded)

    return LoadedExperiment(
        path=path,
        manifest_sha256=manifest_hash,
        manifest=manifest,
        scenarios=scenarios,
        reset=reset,
        model=model,
        observations=observations,
        case_study=case_study,
        conditions=tuple(loaded_conditions),
        evaluator_files=evaluator_files,
    )
