"""Deterministic navigation component for the offline Diamond Return baseline.

Only current legal moves, position and inventory are observations. This module
does not explore a Minecraft world, infer safe moves, mine, or score a trial.
"""

from dataclasses import dataclass


def position(raw):
    if not isinstance(raw, (list, tuple)) or len(raw) != 3 or any(type(v) is not int for v in raw):
        raise ValueError("expected integer XYZ position")
    return tuple(raw)


def adjacent(a, b):
    dx, dy, dz = (abs(x - y) for x, y in zip(a, b))
    return dx + dz <= 1 and dy <= 1 and dx + dy + dz > 0


def checked_moves(here, legal_moves):
    if not isinstance(legal_moves, (list, tuple)) or len(legal_moves) > 14:
        raise ValueError("expected a bounded one-hop move list")
    legal = {position(raw) for raw in legal_moves}
    if any(not adjacent(here, p) for p in legal):
        raise ValueError("nonlocal move offered")
    return legal


@dataclass(frozen=True)
class Decision:
    kind: str
    target: tuple[int, int, int] | None = None


class Navigator:
    """One controller instance per trial; private state contains observed nodes only."""

    def __init__(self, *, move_limit, descent_limit):
        if type(move_limit) is not int or not 1 <= move_limit <= 800:
            raise ValueError("move_limit must be in [1, 800]")
        if type(descent_limit) is not int or descent_limit < 0:
            raise ValueError("descent_limit must be nonnegative")
        self.move_limit = move_limit
        self.descent_limit = descent_limit
        self.moves = 0
        self.path = []
        self.visited = set()
        self.blocked = set()
        self.pending = None
        self.returning = False
        self.terminal = None

    def decide(self, *, pos, legal_moves, diamond_count):
        if self.terminal is not None:
            return self.terminal
        here = position(pos)
        legal = checked_moves(here, legal_moves)
        if type(diamond_count) is not int or diamond_count < 0:
            raise ValueError("invalid local diamond count")
        if not self.path:
            self.path.append(here)
            self.visited.add(here)
        elif self.pending is not None:
            target, backwards = self.pending
            self.pending = None
            old = self.path[-1]
            if here == target:
                if backwards:
                    self.path.pop()
                else:
                    self.path.append(here)
                    self.visited.add(here)
            elif here == old:
                self.blocked.add((old, target))
            else:
                return self._halt("unexpected_position")
        elif here != self.path[-1]:
            return self._halt("unexpected_position")

        self.returning |= diamond_count > 0
        hops_home = len(self.path) - 1
        remaining = self.move_limit - self.moves
        if self.returning and hops_home == 0:
            return self._halt("returned" if diamond_count else "returned_empty")
        if remaining == 0:
            return self._halt("move_limit")

        # One outward hop costs a call, and then adds a hop to the return path.
        # This is a reserve for successful backtracking, not a safety guarantee.
        if not self.returning and remaining >= hops_home + 2:
            floor = self.path[0][1] - self.descent_limit
            options = {
                p for p in legal
                if p[1] >= floor and p not in self.visited and (here, p) not in self.blocked
            }
            if options:
                target = min(options, key=lambda p: (p[1], p[0], p[2]))
                return self._move(target, backwards=False)
        if hops_home:
            target = self.path[-2]
            if target not in legal or (here, target) in self.blocked:
                return self._halt("breadcrumb_unavailable")
            return self._move(target, backwards=True)
        return self._halt("frontier_exhausted" if remaining >= 2 else "return_reserve")

    def _move(self, target, *, backwards):
        self.pending = target, backwards
        self.moves += 1
        return Decision("move", target)

    def _halt(self, reason):
        self.terminal = Decision(reason)
        return self.terminal
