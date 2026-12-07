"""Unit checks for the offline observation-to-action navigation boundary."""

import unittest

from tools.benchmark.diamond_navigation import Decision, Navigator


HOME = (0, 70, 0)
DOWN = (0, 69, 0)
LOW = (0, 68, 0)
WEST = (-1, 69, 0)
EAST = (1, 69, 0)


def step(nav, here, visible=(), diamond=0):
    return nav.decide(pos=here, legal_moves=visible, diamond_count=diamond)


class NavigationTests(unittest.TestCase):
    def test_ties_independent_of_move_order_and_prefers_descent(self):
        for visible in ([(0, 70, 1), EAST, WEST, DOWN],
                        [DOWN, WEST, EAST, (0, 70, 1)]):
            self.assertEqual(step(Navigator(move_limit=8, descent_limit=2), HOME, visible),
                             Decision("move", WEST))

    def test_backtrack_confirmed_breadcrumbs_with_diamond(self):
        n = Navigator(move_limit=8, descent_limit=2)
        self.assertEqual(step(n, HOME, [DOWN]), Decision("move", DOWN))
        self.assertEqual(step(n, DOWN, [HOME, LOW]), Decision("move", LOW))
        self.assertEqual(step(n, LOW, [DOWN], diamond=1), Decision("move", DOWN))
        self.assertEqual(step(n, DOWN, [HOME, EAST], diamond=1), Decision("move", HOME))
        self.assertEqual(step(n, HOME, [DOWN], diamond=1), Decision("returned"))
        self.assertEqual(n.moves, 4)

    def test_lost_diamond_does_not_claim_return(self):
        n = Navigator(move_limit=8, descent_limit=2)
        step(n, HOME, [DOWN])
        self.assertEqual(step(n, DOWN, [HOME], diamond=1), Decision("move", HOME))
        self.assertEqual(step(n, HOME, [DOWN]), Decision("returned_empty"))

    def test_limits_descent_and_keeps_return_budget(self):
        for move_limit, descent_limit in [(3, 2), (8, 1)]:
            n = Navigator(move_limit=move_limit, descent_limit=descent_limit)
            self.assertEqual(step(n, HOME, [DOWN]), Decision("move", DOWN))
            self.assertEqual(step(n, DOWN, [HOME, LOW]), Decision("move", HOME))
            self.assertEqual(step(n, HOME, [DOWN]).kind,
                             "return_reserve" if move_limit == 3 else "frontier_exhausted")

    def test_exploration_backtracks_and_takes_next_frontier(self):
        n = Navigator(move_limit=8, descent_limit=1)
        self.assertEqual(step(n, HOME, [WEST, EAST]), Decision("move", WEST))
        self.assertEqual(step(n, WEST, [HOME]), Decision("move", HOME))
        self.assertEqual(step(n, HOME, [WEST, EAST]), Decision("move", EAST))

    def test_failed_move_consumes_slot_and_never_becomes_breadcrumb(self):
        n = Navigator(move_limit=3, descent_limit=2)
        self.assertEqual(step(n, HOME, [DOWN]), Decision("move", DOWN))
        self.assertEqual(step(n, HOME, [DOWN, EAST]), Decision("move", EAST))
        self.assertEqual(step(n, EAST, [HOME]), Decision("move", HOME))
        self.assertEqual(step(n, HOME).kind, "move_limit")
        self.assertEqual(n.moves, 3)

    def test_missing_breadcrumb_never_guesses_a_route(self):
        n = Navigator(move_limit=8, descent_limit=2)
        step(n, HOME, [DOWN])
        self.assertEqual(step(n, DOWN, [LOW], diamond=1), Decision("breadcrumb_unavailable"))

    def test_unexpected_movement_cannot_create_breadcrumb(self):
        n = Navigator(move_limit=8, descent_limit=2)
        step(n, HOME, [DOWN])
        self.assertEqual(step(n, WEST, [HOME], diamond=1), Decision("unexpected_position"))

    def test_nonlocal_entries_and_boolean_counts_are_rejected(self):
        n = Navigator(move_limit=8, descent_limit=2)
        with self.assertRaises(ValueError):
            step(n, HOME, [LOW])
        with self.assertRaises(ValueError):
            step(n, HOME, [], diamond=True)
        self.assertEqual(n.moves, 0)


if __name__ == "__main__":
    unittest.main()
