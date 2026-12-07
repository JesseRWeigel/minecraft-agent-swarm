import unittest
from collections import Counter

from tools.benchmark.diamond_recipe import RecipeDecision, decide_recipe


class RecipePlannerTests(unittest.TestCase):
    def snapshot(self, **overrides):
        return {
            "inventory": {}, "reachable": {"oak_log"}, "can_place": True,
            "table": False, "furnace": "absent", "stone_made": False,
            "iron_collected": 0, "iron_made": False, **overrides,
        }

    def test_progresses_from_empty_inventory_in_fixture(self):
        inv = Counter()
        state = self.snapshot(inventory=inv, reachable={"oak_log", "cobblestone", "raw_iron", "coal"})
        # Independent fixture transition table; input charges differ by recipe.
        transitions = {
            "oak_planks": ({"oak_log": 1}, 4), "stick": ({"oak_planks": 2}, 4),
            "crafting_table": ({"oak_planks": 4}, 1),
            "wooden_pickaxe": ({"oak_planks": 3, "stick": 2}, 1),
            "stone_pickaxe": ({"cobblestone": 3, "stick": 2}, 1),
            "furnace": ({"cobblestone": 8}, 1),
            "iron_pickaxe": ({"iron_ingot": 3, "stick": 2}, 1),
        }
        milestones = []
        for _ in range(50):
            action = decide_recipe(**state)
            self.assertEqual(action, decide_recipe(**state), "decision must be repeatable")
            kind, item, count = action.kind, action.item, action.count
            if kind == "gather":
                if item in {"cobblestone", "coal"}:
                    self.assertTrue(inv["wooden_pickaxe"] or inv["stone_pickaxe"])
                if item == "raw_iron":
                    self.assertTrue(inv["stone_pickaxe"])
                inv[item] += count
            elif kind == "craft":
                cost, output = transitions[item]
                if item in {"wooden_pickaxe", "stone_pickaxe", "furnace", "iron_pickaxe"}:
                    self.assertTrue(state["table"])
                for ingredient, amount in cost.items():
                    self.assertGreaterEqual(inv[ingredient], amount)
                    inv[ingredient] -= amount
                inv[item] += output
                if item in {"stone_pickaxe", "iron_pickaxe"}:
                    milestones.append(item)
                    state[{"stone_pickaxe": "stone_made", "iron_pickaxe": "iron_made"}[item]] = True
            elif kind == "place":
                self.assertGreaterEqual(inv[item], 1)
                inv[item] -= 1
                if item == "crafting_table":
                    state["table"] = True
                else:
                    state["furnace"] = "idle"
            elif kind == "start_smelting":
                self.assertTrue(state["stone_made"])
                self.assertEqual(state["furnace"], "idle")
                self.assertEqual(count, 3)
                self.assertGreaterEqual(inv["raw_iron"], count)
                self.assertGreaterEqual(inv["coal"], 1)
                inv["coal"] -= 1
                inv["raw_iron"] -= count
                state["furnace"] = "running"
            elif kind == "wait_for_furnace":
                self.assertEqual(state["furnace"], "running")
                state["furnace"] = "ready"
            elif kind == "collect":
                self.assertEqual(state["furnace"], "ready")
                inv["iron_ingot"] += 3
                state["iron_collected"] = 3
                state["furnace"] = "idle"
                milestones.append("iron_ingot")
            else:
                self.assertEqual(action, RecipeDecision("ready_to_mine", "iron_pickaxe"))
                break
        else:
            self.fail("did not reach the iron pickaxe in the finite fixture")
        self.assertEqual(milestones, ["stone_pickaxe", "iron_ingot", "iron_pickaxe"])

    def test_does_not_gather_unseen_resource_or_place_unsafely(self):
        self.assertEqual(decide_recipe(**self.snapshot(reachable=set())),
                         RecipeDecision("find_resource", "oak_log"))
        self.assertEqual(decide_recipe(**self.snapshot(can_place=False)),
                         RecipeDecision("find_placement", "crafting_table"))

    def test_uncredited_inventory_cannot_skip_the_witnessed_order(self):
        inv = {"stone_pickaxe": 1, "iron_pickaxe": 1, "iron_ingot": 8,
               "cobblestone": 3, "stick": 2, "raw_iron": 2, "coal": 1}
        self.assertEqual(decide_recipe(**self.snapshot(inventory=inv, table=True)),
                         RecipeDecision("craft", "stone_pickaxe", 1))
        self.assertEqual(decide_recipe(**self.snapshot(inventory=inv, table=True, stone_made=True,
                                                       iron_collected=1, furnace="idle")),
                         RecipeDecision("start_smelting", "raw_iron", 2))

    def test_no_double_load_or_collection_on_unavailable_furnace(self):
        state = self.snapshot(stone_made=True, inventory={"stone_pickaxe": 1}, furnace="running")
        self.assertEqual(decide_recipe(**state), RecipeDecision("wait_for_furnace", "iron_ingot"))
        state["furnace"] = "ready"
        self.assertEqual(decide_recipe(**state), RecipeDecision("collect", "iron_ingot"))
        state["furnace"] = "unavailable"
        self.assertEqual(decide_recipe(**state), RecipeDecision("find_furnace", "furnace"))

    def test_tool_loss_and_inconsistent_milestones_are_explicit(self):
        self.assertEqual(decide_recipe(**self.snapshot(stone_made=True)),
                         RecipeDecision("missing_witnessed_tool", "stone_pickaxe"))
        self.assertEqual(decide_recipe(**self.snapshot(stone_made=True, iron_collected=3,
                                                       iron_made=True)),
                         RecipeDecision("missing_witnessed_tool", "iron_pickaxe"))
        with self.assertRaisesRegex(ValueError, "milestone"):
            decide_recipe(**self.snapshot(iron_collected=3))
