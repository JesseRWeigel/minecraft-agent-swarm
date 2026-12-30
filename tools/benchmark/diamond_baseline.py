"""Bounded offline integration of the Diamond Return baseline policies.

The caller supplies a synthetic runtime, never a Minecraft session. An outcome
is evidence about that simulation only. No timing, game rules, world reset or
independent witness authenticity is qualified by this module.
"""

from dataclasses import dataclass

from .diamond_navigation import Navigator, checked_moves
from .diamond_recipe import decide_recipe, validate_recipe_observation
from .diamond_return import WitnessResult, valid_snapshot, verify


@dataclass(frozen=True)
class Action:
    kind: str
    item: str | None = None
    count: int = 0
    target: tuple[int, int, int] | None = None


@dataclass(frozen=True)
class Effect:
    accepted: bool
    ore_id: str | None = None


@dataclass(frozen=True)
class Trial:
    reason: str
    steps: int
    witness: WitnessResult
    events: tuple[dict, ...]


def run_simulation(runtime, *, actor, spawn_xyz, action_limit, move_limit, descent_limit):
    """Drive one synthetic run, counting attempts, including rejected actions.

    observe() returns dimension, pos, inventory, reachable, can_place, table,
    furnace, legal_moves, diamond_ore (bool) and dropped_diamond (ID or None).
    advance(Action) returns an explicit Effect. Runtime must return fresh local
    observations and a unique ore ID for a successful break; the same ID must
    appear for that drop to be picked up. Inventory transitions corroborate
    crafting, smelting and pickup; proposed actions never grant credit.
    """
    if type(action_limit) is not int or not 1 <= action_limit <= 800:
        raise ValueError("action_limit must be in [1, 800]")
    navigation = Navigator(move_limit=move_limit, descent_limit=descent_limit)

    def observe():
        sample = runtime.observe()
        if not valid_snapshot(sample, spawn_xyz):
            return None
        # Validate all promised policy inputs at every boundary, not only
        # the fields the next action happens to read.
        try:
            validate_recipe_observation(sample["reachable"], sample["can_place"],
                                        sample["table"], sample["furnace"])
            checked_moves(sample["pos"], sample["legal_moves"])
            drop = sample["dropped_diamond"]
            if type(sample["diamond_ore"]) is not bool or (
                drop is not None and (not isinstance(drop, str) or not drop)
            ):
                return None
        except (KeyError, ValueError):
            return None
        return {**sample, "inventory": dict(sample["inventory"])}

    initial = sample = terminal = observe()
    events = []
    steps = iron = 0
    stone_made = iron_made = False
    ore_id = ore_seq = None
    collected = False
    reason = "action_limit"

    def emit(kind, **fields):
        events.append(dict(actor=actor, kind=kind, seq=len(events), step=steps, **fields))

    initial_check = verify(initial, initial, [], complete=True,
                           spawn_xyz=spawn_xyz, actor=actor, steps=0)
    if initial_check.status != "failed":
        return Trial("initial_state", 0, initial_check, ())
    while True:
        inventory = sample["inventory"]
        action = None
        if not collected and ore_id is not None:
            if sample["dropped_diamond"] != ore_id:
                reason = "missing_linked_drop"
                break
            action = Action("pickup_diamond")
        elif not collected:
            recipe = decide_recipe(
                inventory=inventory, reachable=sample["reachable"],
                can_place=sample["can_place"], table=sample["table"],
                furnace=sample["furnace"], stone_made=stone_made,
                iron_collected=iron, iron_made=iron_made,
            )
            if recipe.kind == "missing_witnessed_tool":
                reason = recipe.kind
                break
            if recipe.kind == "ready_to_mine":
                if sample["diamond_ore"]:
                    action = Action("mine_diamond", "iron_pickaxe", 1)
            elif recipe.kind not in {"find_placement", "find_furnace", "find_resource"}:
                action = Action(recipe.kind, recipe.item, recipe.count)

        if action is None:
            nav = navigation.decide(pos=sample["pos"], legal_moves=sample["legal_moves"],
                                    diamond_count=inventory.get("diamond", 0) if collected else 0)
            if nav.kind != "move":
                reason = nav.kind
                break
            action = Action("move", target=nav.target)

        if steps == action_limit:
            reason = "action_limit"
            break
        steps += 1
        effect = runtime.advance(action)
        # The action receipt controls milestone credit, not which observation
        # represents the terminal state. A rejected action may still advance
        # the environment (for example, displacement or inventory loss).
        after = terminal = observe()
        if after is None:
            reason = "invalid_observation"
            break
        if not isinstance(effect, Effect) or type(effect.accepted) is not bool:
            reason = "invalid_action_receipt"
            break
        if not effect.accepted:
            reason = "action_rejected"
            break
        gain = after["inventory"].get(action.item, 0) - inventory.get(action.item, 0)
        if action.kind == "craft" and action.item in {"stone_pickaxe", "iron_pickaxe"}:
            if gain != 1:
                reason = "unwitnessed_craft"
                break
            emit("craft", recipe=f"minecraft:{action.item}")
            if action.item == "stone_pickaxe":
                stone_made = True
            else:
                iron_made = True
        elif action.kind == "collect" and action.item == "iron_ingot":
            if gain < 1:
                reason = "unwitnessed_smelting"
                break
            iron += gain
            emit("smelt_iron_credited", count=gain)
        elif action.kind == "mine_diamond":
            if (not isinstance(effect.ore_id, str) or not effect.ore_id
                    or after["diamond_ore"] or after["dropped_diamond"] != effect.ore_id):
                reason = "unwitnessed_mining"
                break
            ore_id, ore_seq = effect.ore_id, len(events)
            emit("break_diamond_ore", tool="minecraft:iron_pickaxe", dimension=sample["dimension"])
        elif action.kind == "pickup_diamond":
            if (effect.ore_id != ore_id or after["dropped_diamond"] is not None
                    or after["inventory"].get("diamond", 0) - inventory.get("diamond", 0) != 1):
                reason = "unwitnessed_pickup"
                break
            collected = True
            emit("pickup_diamond", ore_seq=ore_seq)
        sample = after

    # A malformed observation or receipt makes the action ledger incomplete even
    # when the last observed position and inventory satisfy the goal.
    witness = verify(initial, terminal, events, complete=reason not in {"invalid_action_receipt", "invalid_observation"},
                     spawn_xyz=spawn_xyz, actor=actor, steps=steps)
    # The verifier's arrival radius is a scoring rule, not a controller
    # disposition; distinguish the planned return from other stops explicitly.
    return Trial(reason, steps, witness, tuple(events))
