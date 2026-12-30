"""Synthetic witnesses exercise the offline Diamond Return proposal."""

from copy import deepcopy
import unittest

from tools.benchmark.diamond_return import DIMENSION, MILESTONES, verify


def event(seq, kind, **fields):
    return dict(seq=seq, step=seq, actor="miner", kind=kind) | fields


class DiamondReturnTests(unittest.TestCase):
    def setUp(self):
        self.initial = dict(dimension=DIMENSION, pos=(0, 70, 0), inventory={})
        self.final = dict(dimension=DIMENSION, pos=(-4, 72, 4), inventory={"diamond": 1})
        self.events = [
            event(1, "craft", recipe="minecraft:stone_pickaxe"),
            event(2, "smelt_iron_credited", count=1),
            event(3, "smelt_iron_credited", count=2),
            event(4, "craft", recipe="minecraft:iron_pickaxe"),
            event(5, "break_diamond_ore", tool="minecraft:iron_pickaxe", dimension=DIMENSION),
            event(6, "pickup_diamond", ore_seq=5),
        ]
        self.complete = True
        self.steps = 6

    def check(self, status, stages=0):
        result = verify(self.initial, self.final, self.events, complete=self.complete,
                        spawn_xyz=(0, 70, 0), actor="miner", steps=self.steps)
        self.assertEqual((result.status, result.milestones), (status, MILESTONES[:stages]))

    def test_full_progression_inclusive_return_bounds(self):
        self.check("completed", 6)

    def test_oak_log_smoke_and_end_inventory_only_cannot_pass(self):
        self.events = []
        self.final["inventory"] = {"oak_log": 1}
        self.check("failed")
        self.final["inventory"] = {"diamond": 1}
        self.check("failed")

    def test_boundaries_without_return(self):
        for position in ((5, 70, 0), (0, 73, 0), (0, 70, -5)):
            with self.subTest(position=position):
                self.final["pos"] = position
                self.check("failed", 5)

    def test_wrong_dimension_and_lost_diamond(self):
        self.final["dimension"] = "minecraft:the_nether"
        self.check("failed", 5)
        self.final["dimension"] = DIMENSION
        self.final["inventory"] = {}
        self.check("failed", 5)

    def test_pickup_of_unrelated_diamond(self):
        self.events[-1]["ore_seq"] = 3
        self.check("failed", 4)

    def test_other_actor_cannot_supply_smelting_credit(self):
        self.events[2]["actor"] = "helper"
        self.check("failed", 1)

    def test_crafting_before_smelting_cannot_complete(self):
        self.events[2], self.events[3] = [
            event(3, "craft", recipe="minecraft:iron_pickaxe"), event(4, "smelt_iron_credited", count=2)
        ]
        self.check("failed", 2)

    def test_wrong_tool_or_dimension_at_ore_break(self):
        good = deepcopy(self.events[4])
        for key, value in (("tool", "minecraft:stone_pickaxe"),
                           ("dimension", "minecraft:the_end")):
            with self.subTest(key=key):
                self.events[4] = good | {key: value}
                self.check("failed", 3)

    def test_real_drop_can_be_collected_after_another_ore_break(self):
        second = self.events[4] | {"seq": 6, "step": 6}
        self.events.insert(5, second)
        self.events[6] |= {"seq": 7, "step": 6}
        self.check("completed", 6)

    def test_preowned_items_invalidate_reset(self):
        for item in ("stone_pickaxe", "raw_iron", "diamond", "oak_log", "cooked_beef"):
            with self.subTest(item=item):
                self.initial["inventory"] = {item: 1}
                self.check("invalid_initial")

    def test_duplicate_or_reversed_event_sequence(self):
        self.events[5]["seq"] = 5
        self.check("missing_telemetry")
        self.events.reverse()
        self.check("missing_telemetry")

    def test_missing_and_conflicting_budget_evidence(self):
        self.steps = 5
        self.check("missing_telemetry")
        self.steps = 6
        self.complete = False
        self.check("missing_telemetry")

    def test_unsourced_pickup_or_boolean_counts_are_invalid_telemetry(self):
        self.events[-1]["ore_seq"] = None
        self.check("missing_telemetry")
        self.events[-1]["ore_seq"] = 5
        self.events[1]["count"] = True
        self.check("missing_telemetry")

    def test_inventory_item_names_must_be_strings(self):
        self.final["inventory"][None] = 0
        self.check("missing_telemetry")

    def test_malformed_events_after_apparent_success_never_pass(self):
        self.events.append(event(7, "craft", recipe=None))
        self.steps = 7
        self.check("missing_telemetry")


if __name__ == "__main__":
    unittest.main()
