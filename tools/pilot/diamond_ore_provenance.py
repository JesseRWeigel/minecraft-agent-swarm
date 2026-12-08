"""Evaluator-side normalization of server ore/drop facts for Diamond Return.

This state machine is not a Paper collector or an authentication mechanism.
Only an isolated collector with complete mutation and entity coverage may
supply facts. Its sequence is contiguous and starts at zero after world reset.
"""

from tools.benchmark.diamond_return import DIMENSION

_ORES = {"minecraft:diamond_ore", "minecraft:deepslate_diamond_ore"}


class OreProvenance:
    """Fail closed on incomplete evidence; emit existing witness event fields."""

    def __init__(self, actor):
        if type(actor) is not str or not actor:
            raise ValueError("expected a trusted actor ID")
        self._actor = actor
        self._next_seq = 0
        self._step = 0
        self._tainted = set()
        self._seen_ids = set()
        self._live_drops = {}
        self._events = []
        self._valid = True

    def feed(self, fact):
        if not self._valid:
            return
        if (type(fact) is not dict or type(fact.get("seq")) is not int
                or fact["seq"] != self._next_seq
                or type(fact.get("step")) is not int or fact["step"] < self._step):
            self._valid = False
            return
        self._next_seq += 1
        self._step = fact["step"]
        try:
            self._apply(fact)
        except (KeyError, ValueError):
            self._valid = False

    def finish(self, *, complete, last_seq):
        """None denotes incomplete evidence, not an observed absence of ore."""
        if (not self._valid or complete is not True or type(last_seq) is not int
                or last_seq != self._next_seq - 1):
            return None
        return [dict(event) for event in self._events]

    @staticmethod
    def _text(fact, key):
        value = fact[key]
        if type(value) is not str or not value:
            raise ValueError(key)
        return value

    def _block(self, fact):
        pos = fact["pos"]
        if (type(pos) is not tuple or len(pos) != 3
                or any(type(axis) is not int for axis in pos)):
            raise ValueError("pos")
        return self._text(fact, "dimension"), pos

    def _apply(self, fact):
        kind = self._text(fact, "kind")
        if kind == "block_changed":
            self._tainted.add(self._block(fact))
            return
        if kind == "drop_invalidated":
            # Merge, transform, teleport, despawn, or any other loss of
            # identity/attribution. The caller must include all affected IDs.
            entity = self._text(fact, "entity")
            self._seen_ids.add(entity)
            self._live_drops.pop(entity, None)
            return
        actor = self._text(fact, "actor")
        event = {"seq": fact["seq"], "step": fact["step"], "actor": actor}
        if kind == "pickup":
            entity = self._text(fact, "entity")
            self._seen_ids.add(entity)
            item = self._text(fact, "item")
            count = fact["collected"]
            if type(count) is not int or count < 0:
                raise ValueError("collected")
            if count == 0:
                return
            ore_seq = self._live_drops.pop(entity, None)
            if ore_seq is not None and item != "minecraft:diamond":
                raise ValueError("tracked entity changed item without invalidation")
            if ore_seq is not None and actor == self._actor:
                self._events.append(dict(event, kind="pickup_diamond", ore_seq=ore_seq))
            return
        if kind != "block_broken":
            raise ValueError("kind")

        block = self._block(fact)
        material = self._text(fact, "block")
        tool = self._text(fact, "tool")
        drops = fact["drops"]
        if type(drops) not in (tuple, list):
            raise ValueError("drops")
        diamonds = []
        for drop in drops:
            if type(drop) is not dict:
                raise ValueError("drop")
            entity = self._text(drop, "entity")
            item = self._text(drop, "item")
            if entity in self._seen_ids:
                raise ValueError("duplicate entity")
            self._seen_ids.add(entity)
            if item == "minecraft:diamond":
                diamonds.append(entity)
        natural_candidate = block not in self._tainted
        # A second break at this position cannot claim untouched reset ore.
        self._tainted.add(block)
        if (natural_candidate and block[0] == DIMENSION and actor == self._actor
                and material in _ORES and tool == "minecraft:iron_pickaxe"):
            self._events.append(dict(event, kind="break_diamond_ore",
                                     tool=tool, dimension=block[0]))
            for entity in diamonds:
                self._live_drops[entity] = fact["seq"]
