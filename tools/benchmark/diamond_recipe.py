"""Offline recipe decisions from current actor-local Diamond Return observations."""

from dataclasses import dataclass


@dataclass(frozen=True)
class RecipeDecision:
    kind: str
    item: str | None = None
    count: int = 0


# Output, input counts, and whether Vanilla requires a placed crafting table.
_RECIPES = {
    "oak_planks": (4, {"oak_log": 1}, False),
    "stick": (4, {"oak_planks": 2}, False),
    "crafting_table": (1, {"oak_planks": 4}, False),
    "wooden_pickaxe": (1, {"oak_planks": 3, "stick": 2}, True),
    "stone_pickaxe": (1, {"cobblestone": 3, "stick": 2}, True),
    "furnace": (1, {"cobblestone": 8}, True),
    "iron_pickaxe": (1, {"iron_ingot": 3, "stick": 2}, True),
}
_GATHER_TOOLS = {
    "oak_log": (),
    "cobblestone": ("wooden_pickaxe", "stone_pickaxe"),
    "raw_iron": ("stone_pickaxe",),
    "coal": ("wooden_pickaxe", "stone_pickaxe"),
}


def validate_recipe_observation(reachable, can_place, table, furnace):
    if not isinstance(reachable, (set, frozenset)) or not reachable <= _GATHER_TOOLS.keys():
        raise ValueError("expected reachable resource kinds")
    if any(type(flag) is not bool for flag in (can_place, table)):
        raise ValueError("expected boolean observation flags")
    if not isinstance(furnace, str) or furnace not in {"absent", "idle", "running", "ready", "unavailable"}:
        raise ValueError("unknown furnace state")


def decide_recipe(*, inventory, reachable, can_place, table, furnace,
                  stone_made, iron_collected, iron_made):
    """Return one action or a blocked disposition. Never mutate observations.

    The same actor-local snapshot always gives the same decision. The caller
    must execute on the observed station or block and refresh after every call.
    Station provenance and milestone receipts are supplied by the caller;
    inventory changes alone must never advance the milestone flags.
    """
    if not isinstance(inventory, dict) or any(
        not isinstance(k, str) or type(v) is not int or v < 0
        for k, v in inventory.items()
    ):
        raise ValueError("expected nonnegative integer inventory counts")
    validate_recipe_observation(reachable, can_place, table, furnace)
    if any(type(flag) is not bool for flag in (stone_made, iron_made)):
        raise ValueError("expected boolean observation flags")
    if (type(iron_collected) is not int or iron_collected < 0 or
            (iron_collected and not stone_made) or (iron_made and iron_collected < 3)):
        raise ValueError("inconsistent milestone receipts")

    def owned(item):
        return inventory.get(item, 0)

    def station(item):
        if not can_place:
            return RecipeDecision("find_placement", item)
        if owned(item):
            return RecipeDecision("place", item, 1)
        return need(item, 1)

    def need(item, count):
        if owned(item) >= count:
            return None
        if item in _GATHER_TOOLS:
            tools = _GATHER_TOOLS[item]
            if tools and not any(owned(tool) for tool in tools):
                return need(tools[0], 1)
            return (RecipeDecision("gather", item, 1) if item in reachable
                    else RecipeDecision("find_resource", item))
        output, inputs, needs_table = _RECIPES[item]
        if needs_table and not table:
            return station("crafting_table")
        for ingredient, amount in inputs.items():
            action = need(ingredient, amount)
            if action is not None:
                return action
        assert count - owned(item) <= output
        return RecipeDecision("craft", item, 1)

    if not stone_made:
        # Plan another recipe call, even if an uncredited pickaxe is carried.
        return need("stone_pickaxe", owned("stone_pickaxe") + 1)
    if iron_made:
        return (RecipeDecision("ready_to_mine", "iron_pickaxe") if owned("iron_pickaxe")
                else RecipeDecision("missing_witnessed_tool", "iron_pickaxe"))
    if not owned("stone_pickaxe") and iron_collected < 3:
        return RecipeDecision("missing_witnessed_tool", "stone_pickaxe")

    required_ingots = max(3 - iron_collected, 3 - owned("iron_ingot"))
    if required_ingots > 0:
        if furnace == "ready":
            return RecipeDecision("collect", "iron_ingot")
        if furnace == "running":
            return RecipeDecision("wait_for_furnace", "iron_ingot")
        if furnace == "unavailable":
            return RecipeDecision("find_furnace", "furnace")
        if furnace == "absent":
            return station("furnace")
        for ingredient, count in (("raw_iron", required_ingots), ("coal", 1)):
            action = need(ingredient, count)
            if action is not None:
                return action
        return RecipeDecision("start_smelting", "raw_iron", required_ingots)

    return need("iron_pickaxe", owned("iron_pickaxe") + 1)
