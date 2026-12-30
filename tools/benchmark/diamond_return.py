"""Offline v0 witness check for a proposed Minecraft Diamond Return trial.

This prototype accepts normalized, evaluator-owned observations. It cannot
authenticate an observer, enforce budgets, collect telemetry or open a world.
Do not use it to score live results until those boundaries are qualified.
"""

from dataclasses import dataclass


TASK_ID = "diamond-return-v0"
DIMENSION = "minecraft:overworld"
MILESTONES = ("stone_pickaxe", "smelt_three_iron", "iron_pickaxe", "diamond_mined",
              "ore_drop_collected", "returned_with_diamond")


@dataclass(frozen=True)
class WitnessResult:
    status: str
    milestones: tuple[str, ...] = ()


def _int_at_least(value, minimum):
    return type(value) is int and value >= minimum


def _distance_components(origin, position):
    if not all(isinstance(p, tuple) and len(p) == 3
               and all(type(axis) is int for axis in p) for p in (origin, position)):
        return None
    return tuple(abs(a - b) for a, b in zip(origin, position))


def valid_snapshot(snapshot, spawn_xyz):
    """Core witness fields must be complete at every observation boundary."""
    return (isinstance(snapshot, dict)
            and isinstance(snapshot.get("inventory"), dict)
            and all(isinstance(k, str) and _int_at_least(v, 0)
                    for k, v in snapshot["inventory"].items())
            and isinstance(snapshot.get("dimension"), str)
            and _distance_components(spawn_xyz, snapshot.get("pos")) is not None)


def verify(initial, final, events, *, complete, spawn_xyz, actor, steps):
    """Verify a whole-run witness in server event order, not agent-provided order.

    Input is an internal adapter boundary. The adapter must normalize complete
    position/inventory snapshots for the named actor and strictly sequenced
    authenticated events. It must independently verify world reset and budgets.
    Use None for a missing measurement, not an empty successful observation.
    """
    if (complete is not True or not _int_at_least(steps, 0)
            or not isinstance(actor, str) or not actor
            or not all(valid_snapshot(s, spawn_xyz) for s in (initial, final))
            or not isinstance(events, list)):
        return WitnessResult("missing_telemetry")

    if (initial["dimension"] != DIMENSION or initial["pos"] != spawn_xyz
            or any(initial["inventory"].values())):
        return WitnessResult("invalid_initial")

    # Normalize only a narrowly scoped stream for the six-stage task. Refuse
    # bad envelope fields even after enough evidence to pass has appeared.
    previous_seq = -1
    previous_step = 0
    for event in events:
        if not isinstance(event, dict):
            return WitnessResult("missing_telemetry")
        seq, step = event.get("seq"), event.get("step")
        if (not _int_at_least(seq, previous_seq + 1)
                or not _int_at_least(step, previous_step) or step > steps
                or not isinstance(event.get("actor"), str) or not event["actor"]
                or event.get("kind") not in ("craft", "smelt_iron_credited",
                                             "break_diamond_ore", "pickup_diamond")):
            return WitnessResult("missing_telemetry")
        if event["kind"] == "craft" and not isinstance(event.get("recipe"), str):
            return WitnessResult("missing_telemetry")
        if event["kind"] == "smelt_iron_credited" and not _int_at_least(event.get("count"), 1):
            return WitnessResult("missing_telemetry")
        if event["kind"] == "break_diamond_ore":
            if not isinstance(event.get("tool"), str) or not isinstance(event.get("dimension"), str):
                return WitnessResult("missing_telemetry")
        if event["kind"] == "pickup_diamond":
            if not _int_at_least(event.get("ore_seq"), 0) or event["ore_seq"] >= seq:
                return WitnessResult("missing_telemetry")
        previous_seq, previous_step = seq, step

    stage = iron = 0
    ore_seqs = set()
    for event in events:
        if event["actor"] != actor:
            continue
        kind = event["kind"]
        if stage == 0 and kind == "craft" and event["recipe"] == "minecraft:stone_pickaxe":
            stage = 1
        elif stage == 1 and kind == "smelt_iron_credited":
            iron += event["count"]
            if iron >= 3:
                stage = 2
        elif stage == 2 and kind == "craft" and event["recipe"] == "minecraft:iron_pickaxe":
            stage = 3
        elif stage in (3, 4) and kind == "break_diamond_ore":
            if event["tool"] == "minecraft:iron_pickaxe" and event["dimension"] == DIMENSION:
                ore_seqs.add(event["seq"])
                stage = 4
        elif stage == 4 and kind == "pickup_diamond" and event["ore_seq"] in ore_seqs:
            stage = 5

    x, y, z = _distance_components(spawn_xyz, final["pos"])
    if (stage == 5 and final["dimension"] == DIMENSION and max(x, z) <= 4 and y <= 2
            and final["inventory"].get("diamond", 0) >= 1):
        return WitnessResult("completed", MILESTONES)
    return WitnessResult("failed", MILESTONES[:stage])
