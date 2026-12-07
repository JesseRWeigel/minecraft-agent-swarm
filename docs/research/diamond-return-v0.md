# Diamond Return v0: proposed held-out benchmark

**Status:** Offline witness prototype only. No seed is registered, no server
adapter emits this trace, and no player, bot, or model has attempted this task.
The existing oak-log smoke and synthetic replay suite stay separate.

## Task

On a fresh Survival world, a solo agent starts at spawn with an empty inventory.
Make a stone pickaxe, collect the output of smelting at least three iron ingots,
craft an iron pickaxe, mine natural diamond ore with it, pick up a diamond from
that ore, and return within four horizontal blocks along each axis and two
vertical blocks of the starting block with at least one diamond in inventory.
Require these milestones in order. Do not award primary credit for advice,
partial progress, a diamond already owned at reset, loot alone, or finishing
underground. Publish the longest witnessed prefix for diagnostics only.

The challenge composes resource gathering, recipes, an asynchronous furnace,
finding and descending to ore, and navigating back alive with inventory. It
tests a reproducible mission under a budget, not how far a persistent swarm
can get overnight. This version tests solo control, not coordination.

## Draft registration before any model run

* Freeze an exact server build, world-generation settings, immutable reset
  archives, agent tool set and semantics, prompts, model versions and harness
  commit. Freeze the default Survival settings, including rules governing death
  and inventory, for all trials. No shared cache, cross-trial memory, world seed
  value, administrative commands, external maps, hidden ore locations, or
  observer access for the participant.
* The proposed fixed caps per trial are 45 minutes, 800 action calls, 200 model
  requests, 600,000 input tokens and 40,000 output tokens. Include failed
  operations in the enforced totals. Disclose how actions are bounded (e.g.,
  maximum duration of a pathfinding call), so one call cannot represent an
  arbitrarily long script. Select and freeze final caps on development only;
  any revision after seeing held-out outcomes is a new benchmark version.
* Calibrate on 16 public development seeds. Keep a separately generated set of
  64 untouched evaluation seeds; commit to its canonical, salted ordered
  manifest hash before running evaluated participants. The evaluator, not the
  harness or entrants, holds the plaintext list and salt until the block
  closes. Freeze seed generation and any world-rejection rules in advance.
  Reject only prespecified infrastructure-invalid starts, never hard worlds
  because models or a baseline fail. Record all preflight rejections.
* Check feasibility on the development set with a separate scripted reference
  allowed a known server-side route. Its world knowledge is privileged; its
  results do **not** enter the comparison. Require it to complete the exact
  server-witnessed loop in budget on multiple development worlds before
  freezing, and verify loot-only, wrong-tool, spoofed-event and missing-stream
  negative controls. Do not turn insufficient observer coverage into failures.
* Freeze a **non-model comparison baseline** with the same legal observations
  and action limits as model agents: fixed recipe state machine, nearest
  visible logs/stone, deterministic search frontier with a fixed tie-break,
  furnace at the first safe station, bounded descent and local ore search,
  then breadcrumb backtracking. It never reads seed values, hidden maps, or
  scripted reference routes. The offline navigation component below is one
  piece of the proposed baseline; a full baseline and the separate feasibility
  reference must be runnable and pinned before registration.
* Score one attempt per frozen seed per condition, no discretionary retries.
  Use the planned denominator and show completions, scored failures/timeouts,
  unscored counts, and the worst-case upper rate with all unscored counted as
  successes. To describe the **tested models** as strictly below 50% at the
  proposed headroom threshold, require the upper Wilson 95% bound on that
  pessimistic count to be below 0.50 for each reported model. This is a
  conservative descriptive gate, not a simultaneous guarantee for all frontier
  models. If it fails, report why; don't tune the set using held-out results.

## Evidence boundary and offline checks

The observer should be isolated from the controller and tied to the exact
reset world, trial and actor. It must record order at the source, preserve
trusted sequence numbers, capture only real server-side recipe output and
player-attributed iron furnace-output collection, distinguish natural diamond
ore from actor-placed blocks, link the mined ore's actual spawned diamond
entity to a later pickup by the same actor, and observe the terminal snapshot.
Do not infer event order or provenance from a model's text, inventory gain
alone or an event name supplied by a participant. Because an ordinary diamond
stack is fungible, this protocol verifies a linked pickup and a final diamond,
not that a particular individual diamond stayed in inventory the whole time.

The standalone witness checker accepts an already normalized, restricted
observer stream. Its smelting events are iron-only and its ore-break events
are natural diamond ore only. A report producer must validate the actual
server facts before emitting either. Actor-filtered milestones must advance
in the given order; events with the same action step can be ordered by source
sequence. Terminal snapshots use integer floor block coordinates and a full
inventory map with lowercase item keys such as `diamond`; an omitted inventory
**map** is missing, not zero. A separate collector must deal with incomplete
streams, reset state, budget enforcement, terminal statuses, and event
authentication. The prototype is not wired into the manifest evaluator and
must not be used to add live results until those requirements are met.

Run synthetic checks (no world, model, dependencies, or network):

~~~bash
python3 -m unittest tools.benchmark.test_diamond_return
~~~

## Offline baseline navigation component

`Navigator` consumes one actor-local position, the adjacent legal moves, and a
diamond count each turn. It rejects nonlocal moves and keeps only positions
observed during the current trial. It explores unvisited moves lowest Y first
(then X, then Z), within a descent limit measured from the first observation.
It backtracks through confirmed breadcrumbs and starts returning as soon as
the local inventory contains a diamond. Attempted moves use the move budget
even when they fail; a failed outward edge is not retried and does not add a
breadcrumb. Exploration reserves moves for the known path back. A newly
blocked return edge or unexpected displacement stops the component rather
than guessing a route. `returned` means exact return to the initial position
with a diamond observed at that position, not independent benchmark credit.

A later adapter must start this component at the return origin, supply a
trusted one-hop safety description and the next observation after executing
each proposed move, and account for all gameplay actions, not just movement.
These synthetic tests exercise exploration and return, not recipe control,
ore search/mining, dynamic routes, safe-move generation, server reset,
legal action equivalence, or any real-world outcome.

```bash
python3 -m unittest tools.benchmark.test_diamond_navigation
```

## Offline baseline recipe component

`decide_recipe` proposes one action at a time from actor-local inventory,
currently reachable resources, usable station state, placement availability and
confirmed milestone receipts. It plans a fixed oak/coal route to the stone
pickaxe, three attributable iron furnace outputs and the iron pickaxe. A
missing resource, safe placement or inaccessible furnace is a disposition for
the caller, not permission to query more of the world. Existing inventory
does not replace required craft or furnace receipts.

The future adapter must provide a single tracked furnace, idle only when it is
empty and available and ready only when the requested batch has finished.
Start smelting uses the requested raw iron and one coal; the adapter must
handle actual furnace interactions, time and action budgets, depletion, tool
durability, partial or failed interactions and the next observation. A missing
previously witnessed tool is reported explicitly. This deliberately does not
support other woods or fuels, select block positions, run a world, or award
benchmark credit. A synthetic inventory fixture exercises the full recipe
sequence from empty inventory through readiness to mine.

```bash
python3 -m unittest tools.benchmark.test_diamond_recipe
```

## End-to-end synthetic baseline

`run_simulation` feeds fresh, actor-local snapshots to the offline recipe and
navigation policies, counts attempted actions, and checks an ordered witness.
Progress requires accepted actions and observed inventory changes, with one
linked ore/drop receipt for the diamond. The resulting witness and controller
stop reason are separate: the verifier uses its published arrival radius while
the navigator tries to return all the way to spawn.

The test corridor starts with empty inventory and exercises the toolchain,
linked ore pickup, and return in 45 attempts. Removing the ore or mismatching
the pickup receipt makes the trial fail. The fixture simplifies geometry,
station timing and game rules and is not a live adapter, performance result,
or proof of equivalent behavior in a Minecraft world.

```bash
python3 -m unittest tools.benchmark.test_diamond_baseline
```
