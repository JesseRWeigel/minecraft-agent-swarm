"""Exercise real Harbor sidecar collection and separate grading without a model.

A generated archive is a synthetic observer surrogate, not server evidence.
Run only on an isolated Docker/Compose host: install the workflow's pinned
Harbor 0.15.0 or 0.31.0 dependencies, then
python3 tools/benchmark/harbor-handoff-smoke.py /path/to/new-output-directory
"""
import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

NODE_IMAGE = "node:22.24.0-bookworm-slim@sha256:33e98153370617144233984251c9a2cb01784ecedc8dad02f5f79c68ad6c247c"
ROOT = Path(__file__).resolve().parents[1] / "pilot"
SOURCE = "/observer/archive.json"
DEST = "trusted/archive.json"
CASES = {"positive": 1, "zero": 0, "missing": None}
PLAYER = "11111111-1111-1111-1111-111111111111"
ADVANCEMENT = "minecraft:story/mine_stone"
CATALOG = [ADVANCEMENT]
VERSIONS = {"0.15.0", "0.31.0"}
VERIFIER_MARKER = "separate-verifier-image-verified"


def archive(count):
    expected = {
        "trialId": "harbor-surrogate", "serverInstanceId": "synthetic",
        "loadedWorldSha256": "a" * 64, "startTick": 0, "endTick": 5,
        "playerUuids": [PLAYER], "catalog": CATALOG,
    }

    def receipt(phase, earned):
        save = {"DataVersion": 4189}
        if earned:
            save[ADVANCEMENT] = {"done": True, "criteria": {"ok": "stamp"}}
        return {
            "playerUuid": PLAYER, "phase": phase,
            "tick": 0 if phase == "before" else 5,
            "trialId": expected["trialId"], "serverInstanceId": expected["serverInstanceId"],
            "loadedWorldSha256": expected["loadedWorldSha256"], "complete": True,
            "catalogSha256": hashlib.sha256(json.dumps(CATALOG, separators=(",", ":")).encode()).hexdigest(),
            "save": save,
        }

    return json.dumps({
        "schemaVersion": 1, "expected": expected,
        "before": [receipt("before", False)], "after": [receipt("after", bool(count))],
    }, separators=(",", ":")).encode()


def prepare(task, count, harbor_version):
    env = task / "environment"
    side = env / "observer"
    tests = task / "tests"
    for directory in (side, tests):
        directory.mkdir(parents=True)
    expected = archive(1 if count is None else count)
    schema_version = "1.3" if harbor_version == "0.15.0" else "1.4"
    # The main container contains a competing valid archive at the same path.
    # The verifier must receive only the declared observer artifact.
    (env / "decoy.json").write_bytes(archive(0 if count == 1 else 1))
    (env / "Dockerfile").write_text(
        f"FROM {NODE_IMAGE}\nCOPY decoy.json {SOURCE}\n"
    )
    (side / "Dockerfile").write_text(
        f"FROM {NODE_IMAGE}\nRUN mkdir -p /observer\n"
        + (f"COPY archive.json {SOURCE}\n" if count is not None else "")
        + 'CMD ["sleep", "infinity"]\n'
    )
    if count is not None:
        (side / "archive.json").write_bytes(expected)
    (env / "docker-compose.yaml").write_text(
        "services:\n  observer:\n    build:\n      context: ./observer\n"
    )
    (task / "instruction.md").write_text(
        "# Synthetic observer handoff smoke test\n"
        "No gameplay or model inference. This task checks artifact transport only.\n"
    )
    (task / "task.toml").write_text(
        'artifacts = [{ source = "/observer/archive.json", destination = "trusted/archive.json", service = "observer" }]\n'
        f'schema_version = "{schema_version}"\n'
        "[metadata]\n"
        'difficulty = "easy"\n'
        'category = "evaluation"\n'
        'tags = ["synthetic", "offline"]\n'
        "[agent]\ntimeout_sec = 30\n"
        "[verifier]\nenvironment_mode = \"separate\"\ntimeout_sec = 30\n"
        "[environment]\nbuild_timeout_sec = 120\ncpus = 1\nmemory_mb = 1024\nstorage_mb = 1024\n"
    )
    # Independent pin is installed in a dedicated verifier image, not obtained
    # from the observed artifact nor copied from the agent filesystem.
    (tests / "pin.txt").write_text(hashlib.sha256(expected).hexdigest())
    for filename in ("score-advancement-archive.mjs", "advancement-receipt.mjs"):
        shutil.copyfile(ROOT / filename, tests / filename)
    (tests / "Dockerfile").write_text(
        f"FROM {NODE_IMAGE}\nCOPY . /tests/\nRUN chmod +x /tests/test.sh && touch /separate-verifier-image\n"
    )
    (tests / "test.sh").write_text(
        "#!/bin/sh\nset -eu\n"
        "test -f /separate-verifier-image\n"
        f"echo {VERIFIER_MARKER}\n"
        "test -f /observer/archive.json || { echo 'Observer archive unavailable'; exit 1; }\n"
        "pin=$(cat /tests/pin.txt)\n"
        "node /tests/score-advancement-archive.mjs --archive-sha256 \"$pin\" < /observer/archive.json > /tmp/result.json\n"
        "node -e 'const fs=require(\"node:fs\"); const score=JSON.parse(fs.readFileSync(\"/tmp/result.json\", \"utf8\")); "
        "if(score.status!==\"scored\"||!Number.isInteger(score.count)) process.exit(1); "
        "fs.writeFileSync(\"/logs/verifier/reward.json\", JSON.stringify({count:score.count}));'\n"
    )
    return expected


def check_trial(trial, count, expected, harbor_version):
    result = json.loads((trial / "result.json").read_text())
    assert result["agent_info"]["name"] == "nop", result
    # Marker baked into the verifier image outside the uploaded tests tree,
    # even when the observer artifact is missing. The main image never
    # gets this marker, so shared-mode grading cannot pass.
    stdout = (trial / "verifier" / "test-stdout.txt").read_text()
    assert VERIFIER_MARKER in stdout.splitlines(), stdout
    if harbor_version == "0.31.0":
        assert result["verifier_environment_mode"] == "separate", result
        assert isinstance(result["reward_valid"], bool), result
    elif harbor_version == "0.15.0":
        assert "verifier_environment_mode" not in result, result
        assert "reward_valid" not in result, result
    else:
        raise AssertionError(f"Unsupported Harbor result version: {harbor_version}")
    artifacts = trial / "artifacts"
    manifest = json.loads((artifacts / "manifest.json").read_text())
    entries = [entry for entry in manifest if entry["source"] == SOURCE]
    assert len(entries) == 1, manifest
    entry = entries[0]
    assert entry["service"] == "observer", entry
    assert entry["destination"] == f"artifacts/{DEST}", entry
    artifact = artifacts / DEST
    assert "verifier_result" in result, result
    verifier = result["verifier_result"] or {}
    if count is None:
        assert entry["status"] == "failed", entry
        assert not artifact.exists(), artifact
        if harbor_version == "0.31.0":
            assert result["reward_valid"] is False, result
        assert result["verifier_result"] is None, result
        assert not (trial / "verifier" / "reward.json").exists(), result
        assert not (trial / "verifier" / "reward.txt").exists(), result
        assert not verifier.get("rewards"), result
        assert result["exception_info"]["exception_type"] == "RewardFileNotFoundError", result
    else:
        assert entry["status"] == "ok", entry
        assert artifact.read_bytes() == expected, entry
        if harbor_version == "0.31.0":
            assert result["reward_valid"] is True, result
        assert json.loads((trial / "verifier" / "reward.json").read_text()) == {"count": count}, result
        assert verifier["rewards"] == {"count": count}, result
        assert result["exception_info"] is None, result
    print(json.dumps({
        "task": result["task_name"], "manifest_entry": entry,
        "harbor_version": harbor_version, "reward_valid": result.get("reward_valid"),
        "verified_reward_present": verifier.get("rewards") is not None, "rewards": verifier.get("rewards"),
        "exception_type": (result.get("exception_info") or {}).get("exception_type"),
        "verifier_environment_mode": result.get("verifier_environment_mode"),
        "separate_verifier_image_verified": True,
    }, sort_keys=True), flush=True)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    harbor_version = version("harbor")
    if harbor_version not in VERSIONS:
        raise SystemExit(f"Unsupported Harbor version: {harbor_version}")
    from harbor.models.trial.result import TrialResult
    fields = set(TrialResult.model_fields) | set(TrialResult.model_computed_fields)
    version_fields = {"verifier_environment_mode", "reward_valid"}
    assert version_fields & fields == (version_fields if harbor_version == "0.31.0" else set()), fields
    print(f"Installed Harbor {harbor_version}; version-specific result fields: {sorted(version_fields & fields)}", flush=True)
    root = Path(sys.argv[1]).resolve()
    root.mkdir()  # A new output directory is mandatory; do not reuse stale results.
    tasks = root / "tasks"
    jobs = root / "jobs"
    tasks.mkdir()
    expected = {case: prepare(tasks / case, count, harbor_version) for case, count in CASES.items()}
    # No provider credentials are forwarded. Telemetry is disabled for this job.
    env = {key: os.environ[key] for key in ("PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL") if key in os.environ}
    env["HARBOR_TELEMETRY"] = "off"
    run = subprocess.run(
        ["harbor", "run", "--path", str(tasks), "--agent", "nop",
         "--env", "docker", "--jobs-dir", str(jobs), "--job-name", "handoff",
         "--n-concurrent", "1", "--max-retries", "0"],
        cwd=root, env=env, check=False, timeout=420,
    )
    found = {}
    for directory in (jobs / "handoff").iterdir():
        if directory.is_dir() and (directory / "result.json").is_file():
            name = json.loads((directory / "result.json").read_text())["task_name"]
            assert name not in found, name
            found[name] = directory
    assert set(found) == set(CASES), found
    for case, count in CASES.items():
        check_trial(found[case], count, expected[case], harbor_version)
    # The deliberate missing-reward trial may cause a nonzero Harbor aggregate.
    # Every trial is checked above, including the exact failure class.
    print(f"Harbor subprocess exit={run.returncode}; all three trial contracts verified", flush=True)


if __name__ == "__main__":
    main()
