import unittest

from tools.benchmark.diamond_return import DIMENSION, verify
from tools.pilot.diamond_ore_provenance import OreProvenance


def broken(seq, *, actor="player", entity="ore-drop", **changes):
    fact = dict(seq=seq, step=5, kind="block_broken", actor=actor,
                dimension=DIMENSION, pos=(0, -25, 0),
                tool="minecraft:iron_pickaxe", block="minecraft:deepslate_diamond_ore",
                drops=[dict(entity=entity, item="minecraft:diamond")])
    return fact | changes


def pickup(seq, *, actor="player", entity="ore-drop", **changes):
    return dict(seq=seq, step=5, kind="pickup", actor=actor, entity=entity,
                item="minecraft:diamond", collected=1) | changes


def run(*facts, complete=True, last_seq=None):
    witness = OreProvenance("player")
    for fact in facts:
        witness.feed(fact)
    return witness.finish(complete=complete,
                          last_seq=len(facts) - 1 if last_seq is None else last_seq)


class OreProvenanceTests(unittest.TestCase):
    def test_links_only_exact_drop_and_is_accepted_by_existing_witness(self):
        events = run(broken(0), pickup(1, entity="loot"),
                     pickup(2, collected=0), pickup(3), pickup(4))
        self.assertEqual([e["seq"] for e in events], [0, 3])
        self.assertEqual(events[1]["ore_seq"], 0)
        # Integration at the existing verifier boundary; this is a fixture
        # combining the narrow substream with separately normalized facts.
        prefix = [
            dict(seq=0, kind="craft", recipe="minecraft:stone_pickaxe"),
            dict(seq=1, kind="smelt_iron_credited", count=3),
            dict(seq=2, kind="craft", recipe="minecraft:iron_pickaxe"),
        ]
        x, y = events
        stream = [event | dict(actor="player", step=4) for event in prefix]
        stream.extend([x | {"seq": 3}, y | {"seq": 6, "ore_seq": 3}])
        origin = dict(pos=(0, 64, 0), dimension=DIMENSION, inventory={})
        end = origin | {"inventory": {"diamond": 1}}
        self.assertEqual(verify(origin, end, stream, complete=True,
                                spawn_xyz=origin["pos"], actor="player", steps=5).status,
                         "completed")
        self.assertEqual(verify(origin, end, stream[:-1], complete=True,
                                spawn_xyz=origin["pos"], actor="player", steps=5).status,
                         "failed")


    def test_first_observed_movement_or_placement_taints_location(self):
        mark = dict(seq=0, step=4, kind="block_changed",
                    dimension=DIMENSION, pos=(0, -25, 0))
        self.assertEqual(run(mark, broken(1), pickup(2)), [])
        self.assertEqual(len(run(mark | {"pos": (0, -26, 0)}, broken(1), pickup(2))), 2)

    def test_later_break_at_same_location_is_not_natural(self):
        self.assertEqual(len(run(broken(0), broken(1, entity="new"),
                                 pickup(2, entity="new"))), 1)

    def test_other_players_and_invalidated_entities_cannot_supply_pickup(self):
        invalidation = dict(seq=1, step=5, kind="drop_invalidated", entity="ore-drop")
        self.assertEqual(len(run(broken(0), invalidation, pickup(2))), 1)
        self.assertEqual(len(run(broken(0), pickup(1, actor="other"), pickup(2))), 1)
        self.assertEqual(run(broken(0, actor="other"), pickup(1)), [])

    def test_rejects_non_iron_tool_and_other_dimension(self):
        self.assertEqual(run(broken(0, tool="minecraft:diamond_pickaxe"), pickup(1)), [])
        self.assertEqual(run(broken(0, dimension="minecraft:the_nether"), pickup(1)), [])

    def test_reused_entity_and_inconsistent_item_fail_closed(self):
        self.assertIsNone(run(broken(0), pickup(1, item="minecraft:stick")))
        self.assertIsNone(run(broken(0), pickup(1), broken(2, pos=(1, -25, 0))))

    def test_preseen_entity_cannot_later_become_a_direct_spawn(self):
        self.assertIsNone(run(pickup(0, collected=0), broken(1), pickup(2)))
        self.assertIsNone(run(pickup(0, actor="other"), broken(1), pickup(2)))
        invalidation = dict(seq=0, step=5, kind="drop_invalidated", entity="ore-drop")
        self.assertIsNone(run(invalidation, broken(1), pickup(2)))

    def test_later_partial_pickup_neither_revokes_nor_duplicates_first_credit(self):
        witness = run(broken(0), pickup(1), pickup(2))
        self.assertEqual([event["seq"] for event in witness], [0, 1])
        self.assertEqual(len(run(broken(0), pickup(1, actor="other"), pickup(2))), 1)

    def test_missing_reordered_or_malformed_fact_never_publishes_partial_events(self):
        self.assertIsNone(run(broken(0), pickup(2)))
        self.assertIsNone(run(broken(0), pickup(1, step=4)))
        self.assertIsNone(run(broken(0), pickup(1, collected=True)))
        self.assertIsNone(run(broken(0), pickup(1), {"seq": 2, "step": 5, "kind": "unknown"}))
        self.assertIsNone(run(broken(0), pickup(1), complete=False))
        self.assertIsNone(run(broken(0), pickup(1), last_seq=2))
        self.assertEqual(run(), [])
