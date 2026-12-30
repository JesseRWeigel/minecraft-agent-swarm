import unittest

from tools.benchmark.diamond_baseline import Action, Effect, run_simulation
from tools.benchmark.diamond_return import DIMENSION, MILESTONES


SPAWN = (0, 64, 0)
ORE = "fixture-diamond-1"


class Corridor:
    """Small synthetic geometry/inventory fixture, not a Minecraft emulator."""

    crafts = {
        "oak_planks": (4, {"oak_log": 1}),
        "stick": (4, {"oak_planks": 2}),
        "crafting_table": (1, {"oak_planks": 4}),
        "wooden_pickaxe": (1, {"oak_planks": 3, "stick": 2}),
        "stone_pickaxe": (1, {"cobblestone": 3, "stick": 2}),
        "furnace": (1, {"cobblestone": 8}),
        "iron_pickaxe": (1, {"iron_ingot": 3, "stick": 2}),
    }

    def __init__(self, *, diamond=True, pickup="linked", reject=None, fake_craft=False):
        self.inventory = {}
        self.table = False
        self.furnace = "absent"
        self.furnace_count = 0
        self.index = 0
        self.ore = diamond
        self.pickup = pickup
        self.reject = reject
        self.fake_craft = fake_craft
        self.drop = None
        self.actions = []
        self.positions = [(i, 64 - i, 0) for i in range(6)]
        self.resources = {"oak_log": 3, "cobblestone": 11, "raw_iron": 3, "coal": 1}

    def observe(self):
        n = self.index
        # Returning observes the same corridor without a global position list.
        return dict(
            dimension=DIMENSION, inventory=self.inventory, pos=self.positions[n],
            reachable={k for k, v in self.resources.items() if v} if n == 0 else set(),
            can_place=n == 0, table=n == 0 and self.table,
            furnace=self.furnace if n == 0 else "unavailable",
            legal_moves=[self.positions[i] for i in (n-1, n+1) if 0 <= i < len(self.positions)],
            diamond_ore=n == 5 and self.ore, dropped_diamond=self.drop if n == 5 else None,
        )

    def take(self, items):
        if not all(self.inventory.get(k, 0) >= v for k, v in items.items()):
            return False
        for k, v in items.items():
            self.inventory[k] -= v
        return True

    def give(self, item, amount):
        self.inventory[item] = self.inventory.get(item, 0) + amount

    def advance(self, action):
        self.actions.append(action)
        if len(self.actions) == self.reject:
            return Effect(False)
        k, item = action.kind, action.item
        if k == "craft":
            if item == "stone_pickaxe" and self.fake_craft:
                return Effect(True)
            count, inputs = self.crafts[item]
            if ((item.endswith("pickaxe") or item == "furnace") and not self.table
                    or not self.take(inputs)):
                return Effect(False)
            self.give(item, count)
        elif k == "gather":
            tools = {
                "cobblestone": ("wooden_pickaxe", "stone_pickaxe"),
                "raw_iron": ("stone_pickaxe",),
                "coal": ("wooden_pickaxe", "stone_pickaxe"),
            }.get(item, ())
            if (self.index != 0 or not self.resources.get(item)
                    or tools and not any(self.inventory.get(t) for t in tools)):
                return Effect(False)
            self.resources[item] -= 1
            self.give(item, 1)
        elif k == "place" and self.index == 0 and self.take({item: 1}):
            if item == "crafting_table":
                self.table = True
            else:
                self.furnace = "idle"
        elif k == "start_smelting" and self.furnace == "idle":
            if not self.take({"raw_iron": action.count, "coal": 1}):
                return Effect(False)
            self.furnace_count = action.count
            self.furnace = "running"
        elif k == "wait_for_furnace" and self.furnace == "running":
            self.furnace = "ready"
        elif k == "collect" and self.furnace == "ready":
            self.give("iron_ingot", self.furnace_count)
            self.furnace = "idle"
        elif k == "move" and action.target in self.observe()["legal_moves"]:
            self.index = self.positions.index(action.target)
        elif k == "mine_diamond" and self.observe()["diamond_ore"]:
            if not self.inventory.get("iron_pickaxe"):
                return Effect(False)
            self.ore = False
            self.drop = ORE
            return Effect(True, ORE)
        elif k == "pickup_diamond" and self.observe()["dropped_diamond"] == ORE:
            self.drop = None
            self.give("diamond", 1)
            return Effect(True, ORE if self.pickup == "linked" else "another-ore")
        else:
            return Effect(False)
        return Effect(True)


def run(runtime, *, limit=100):
    return run_simulation(runtime, actor="baseline", spawn_xyz=SPAWN,
                          action_limit=limit, move_limit=12, descent_limit=5)


class BaselineTests(unittest.TestCase):
    def test_full_empty_inventory_to_linked_diamond_then_spawn(self):
        sim = Corridor()
        trial = run(sim)
        self.assertEqual(trial.reason, "returned")
        self.assertEqual(trial.witness.status, "completed")
        self.assertEqual(trial.witness.milestones, MILESTONES)
        self.assertEqual(sim.index, 0)
        self.assertEqual(trial.steps, len(sim.actions))
        self.assertEqual(trial.events[-1]["ore_seq"], trial.events[-2]["seq"])
        self.assertEqual(trial, run(Corridor()))
        self.assertEqual(trial, run(Corridor(), limit=trial.steps))

    def test_no_ore_returns_but_never_passes(self):
        sim = Corridor(diamond=False)
        trial = run(sim)
        self.assertEqual(trial.reason, "frontier_exhausted")
        self.assertEqual(trial.witness.milestones, MILESTONES[:3])
        self.assertEqual(trial.witness.status, "failed")
        self.assertEqual(sim.index, 0)

    def test_wrong_link_never_emits_pickup(self):
        trial = run(Corridor(pickup="unlinked"))
        self.assertEqual(trial.reason, "unwitnessed_pickup")
        self.assertEqual(trial.witness.milestones, MILESTONES[:4])

    def test_rejected_attempt_is_counted_and_not_credited(self):
        sim = Corridor(reject=1)
        trial = run(sim)
        self.assertEqual((trial.reason, trial.steps, trial.events), ("action_rejected", 1, ()))
        self.assertEqual(len(sim.actions), 1)

    def test_rejected_return_action_uses_latest_terminal_observation(self):
        class InterruptedReturn(Corridor):
            def __init__(self, displaced):
                super().__init__()
                self.displaced = displaced

            def advance(self, action):
                if (action == Action("move", target=self.positions[1])
                        and self.index == 2 and self.inventory.get("diamond")):
                    self.actions.append(action)
                    # A rejected action does not freeze the environment.
                    if self.displaced:
                        self.index = 5
                    else:
                        del self.inventory["diamond"]
                    return Effect(False)
                return super().advance(action)

        for displaced in (False, True):
            with self.subTest(displaced=displaced):
                sim = InterruptedReturn(displaced)
                trial = run(sim)
                self.assertEqual(trial.reason, "action_rejected")
                self.assertEqual(trial.steps, len(sim.actions))
                self.assertEqual(trial.witness.status, "failed")
                self.assertEqual(trial.witness.milestones, MILESTONES[:5])

    def test_acceptance_without_inventory_gain_cannot_credit_craft(self):
        trial = run(Corridor(fake_craft=True))
        self.assertEqual((trial.reason, trial.events), ("unwitnessed_craft", ()))

    def test_budget_stops_before_an_extra_attempt(self):
        sim = Corridor()
        trial = run(sim, limit=2)
        self.assertEqual((trial.reason, trial.steps), ("action_limit", 2))
        self.assertEqual(len(sim.actions), 2)

    def test_missing_action_receipt_cannot_certify_trial_even_inside_return_radius(self):
        class ReceiptFault(Corridor):
            def __init__(self, receipt):
                super().__init__()
                self.receipt = receipt

            def advance(self, action):
                if (action == Action("move", target=self.positions[1])
                        and self.index == 2 and self.inventory.get("diamond")):
                    self.actions.append(action)
                    return self.receipt
                return super().advance(action)

        for receipt in (None, {}, Effect(1)):
            with self.subTest(receipt=receipt):
                sim = ReceiptFault(receipt)
                trial = run(sim)
                self.assertEqual(trial.reason, "invalid_action_receipt")
                self.assertEqual(trial.steps, len(sim.actions))
                self.assertEqual(sim.index, 2)
                self.assertEqual(trial.witness.status, "missing_telemetry")
                self.assertEqual(trial.witness.milestones, ())
                self.assertEqual(trial.events[-1]["kind"], "pickup_diamond")

        # A well-formed negative receipt is known evidence, and the last
        # observation satisfies the verifier's independent arrival radius.
        sim = ReceiptFault(Effect(False))
        trial = run(sim)
        self.assertEqual(trial.reason, "action_rejected")
        self.assertEqual(trial.witness.status, "completed")
        self.assertEqual(trial.witness.milestones, MILESTONES)

    def test_malformed_intermediate_snapshot_cannot_certify_return(self):
        class ObservationFault(Corridor):
            def __init__(self, fault):
                super().__init__()
                self.fault = fault

            def observe(self):
                sample = super().observe()
                if self.index == 2 and self.inventory.get("diamond"):
                    # At this point the arrival radius passes; a future
                    # observation may look normal again. Do not skip the fault.
                    sample.update(self.fault)
                return sample

        for fault in ({"inventory": {"diamond": 1, "coal": -1}},
                      {"inventory": None}, {"pos": (2, 62, True)},
                      {"dimension": None}):
            with self.subTest(fault=fault):
                sim = ObservationFault(fault)
                trial = run(sim)
                self.assertEqual(trial.reason, "invalid_observation")
                self.assertEqual(trial.witness.status, "missing_telemetry")
                self.assertEqual(trial.witness.milestones, ())
                self.assertEqual(trial.steps, len(sim.actions))
                self.assertEqual(sim.index, 2)
                self.assertEqual(trial.events[-1]["kind"], "pickup_diamond")

    def test_invalid_initial_snapshot_is_reported_without_action(self):
        class InitialFault(Corridor):
            def observe(self):
                return None

        sim = InitialFault()
        trial = run(sim)
        self.assertEqual(trial.reason, "initial_state")
        self.assertEqual(trial.witness.status, "missing_telemetry")
        self.assertEqual(trial.steps, 0)
        self.assertEqual(sim.actions, [])

    def test_policy_observation_fault_stops_without_crashing_or_credit(self):
        class PolicyFault(Corridor):
            def __init__(self, field, value, *, on_return):
                super().__init__()
                self.field, self.value, self.on_return = field, value, on_return

            def observe(self):
                sample = super().observe()
                if ((not self.on_return and len(self.actions) == 1)
                        or (self.on_return and self.index == 2 and self.inventory.get("diamond"))):
                    if self.value is None:
                        sample.pop(self.field)
                    else:
                        sample[self.field] = self.value
                return sample

        for field, value, on_return in (
            ("reachable", None, False),
            ("reachable", ["oak_log"], False),
            ("can_place", 1, False),
            ("table", "yes", False),
            ("furnace", {}, False),
            ("diamond_ore", "false", False),
            ("dropped_diamond", [], False),
            ("legal_moves", None, True),
            ("legal_moves", [(100, 64, 0)], True),
            ("legal_moves", [(True, 64, 0)], True),
        ):
            with self.subTest(field=field, value=value, on_return=on_return):
                sim = PolicyFault(field, value, on_return=on_return)
                trial = run(sim)
                self.assertEqual(trial.reason, "invalid_observation")
                self.assertEqual(trial.witness.status, "missing_telemetry")
                self.assertEqual(trial.steps, len(sim.actions))
                self.assertEqual(trial.witness.milestones, ())
                if on_return:
                    self.assertEqual(trial.events[-1]["kind"], "pickup_diamond")
