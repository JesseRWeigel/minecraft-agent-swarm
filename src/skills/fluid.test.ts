// src/skills/fluid.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

import { isSourceBlock, noSourceAdvice, withinReach, REACH_BLOCKS, FLUID_SEARCH_BLOCKS } from "./fluid.js";

// WHAT THIS FILE PINS DOWN.
//
// The swarm had zero fluid handling: no bucket, no lava, no obsidian, no
// ignition anywhere in src/. The one generated craftBucket.js imported
// `require('mineflayer-collectblock').mcData`, which is not a real export, and
// had never been attempted.
//
// Two things kill a cast silently and are worth pinning:
//
//   1. Only a SOURCE block makes obsidian. Water hitting FLOWING lava produces
//      cobblestone. In Minecraft a fluid block's metadata is 0 when it is a
//      source and non-zero when it is flowing, so a bot that ignores metadata
//      builds a cobblestone rectangle and never understands why.
//
//   2. Standing on or above the lava you are about to scoop is how a bot dies
//      holding the team's only iron bucket.

test("a source block is metadata 0", () => {
  assert.equal(isSourceBlock({ name: "lava", metadata: 0 }), true);
  assert.equal(isSourceBlock({ name: "water", metadata: 0 }), true);
});

test("flowing fluid is not a source and must never be scooped for a cast", () => {
  assert.equal(isSourceBlock({ name: "lava", metadata: 1 }), false);
  assert.equal(isSourceBlock({ name: "lava", metadata: 7 }), false);
});

test("a missing block is not a source", () => {
  assert.equal(isSourceBlock(null), false);
});

test("a non-fluid block is not a source however its metadata reads", () => {
  assert.equal(isSourceBlock({ name: "stone", metadata: 0 }), false);
});

// ── REGRESSION: a failure the brain cannot act on gets retried unchanged ──
//
// fill_bucket ran 13 times and returned "Cannot find a lava source within 32
// blocks" every time. True, and useless: Forge was at y=73, where surface lava
// is rare, and nothing said that lava pools sit below y=10 or that strip_mine
// is how you get there. The bot retried from the same spot.

test("lava advice names the depth and the skill that gets you there", () => {
  const a = noSourceAdvice("lava", 73);
  assert.match(a, /y=73/, "say where the bot actually is");
  assert.match(a, /strip_mine/, "name the route down");
});

test("a bot already deep is told to explore sideways, not to dig further", () => {
  const a = noSourceAdvice("lava", 8);
  assert.doesNotMatch(a, /strip_mine/, "it is already deep enough");
  assert.match(a, /cave|sideways/i);
});

test("water advice points at the surface, not underground", () => {
  const a = noSourceAdvice("water", 70);
  assert.doesNotMatch(a, /strip_mine/);
  assert.match(a, /lake|river|ocean/i);
});

test("advice never begins with a crash prefix", () => {
  // "<name> failed:" marks a thrown skill and always counts against retirement.
  for (const y of [73, 8]) assert.doesNotMatch(noSourceAdvice("lava", y), /^\s*\S+ failed:/);
});

test("the advice cannot loop: its threshold is above what strip_mine can reach", async () => {
  // strip_mine's TARGET_Y is 16. If LAVA_DEPTH sat below that, a bot that dug
  // down perfectly would arrive at 16, be told it is still too high, and dig
  // again forever. The first version of this used 10 and would have.
  const { LAVA_DEPTH } = await import("./fluid.js");
  const stripMineTarget = 16;
  assert.ok(
    LAVA_DEPTH > stripMineTarget,
    `LAVA_DEPTH ${LAVA_DEPTH} must exceed strip_mine's TARGET_Y ${stripMineTarget} or the advice loops`,
  );
  assert.doesNotMatch(noSourceAdvice("lava", stripMineTarget), /strip_mine/);
});

// ── REGRESSION: scooping from out of reach reports a lie ──
//
// Measured 2026-08-15: fill_bucket descended 46 blocks to y=-29, found lava,
// and returned "Bucket did not fill from the lava source". findBlock searches
// 32 blocks; the walk to the approach square is best-effort and swallows its
// own failure; and activateItem does nothing to a block outside the ~4.5 block
// reach. So a bot 20 blocks from lava "tried to scoop" and reported a failure
// that read like a mechanics problem rather than a distance one.

test("out of reach is reported as distance, not as a failed scoop", () => {
  assert.equal(withinReach(0, 0, 0, 20, 0, 0), false);
  assert.equal(withinReach(0, 0, 0, 3, 0, 1), true);
});

test("the reach limit matches Minecraft's, not an invented number", () => {
  assert.ok(REACH_BLOCKS >= 3 && REACH_BLOCKS <= 6, `REACH_BLOCKS ${REACH_BLOCKS} is not a plausible reach`);
});

test("the fluid search reaches beyond a single cave chamber", () => {
  // 32 blocks was too short underground: a bot inside a cave system reported
  // "cannot find a lava source" and dug a fresh 46-block shaft instead of
  // walking to the pool it was already near.
  assert.ok(FLUID_SEARCH_BLOCKS >= 64, `${FLUID_SEARCH_BLOCKS} is too short to find cave lava`);
});

test("the no-source message reports the radius actually searched", () => {
  assert.match(noSourceAdvice("lava", 70), new RegExp(String(FLUID_SEARCH_BLOCKS)));
});

// ── findDumpCell: freeing a bucket that holds the wrong fluid ───────────────
//
// The dump used to aim at a fixed cell three east of the feet. Atlas stood at
// a lake edge with water to the east; the fixed cell had no solid support, the
// pour was refused, and the cast reported "No empty bucket" with a full water
// bucket in the pack.

import { findDumpCell, type DumpProbe } from "./fluid.js";

/** Solid ground below y=64, open air above — a flat shore. */
const shore: DumpProbe = (p) => (p.y < 64 ? "solid" : "air");

test("a dump cell on open ground is found beside the feet", () => {
  const cell = findDumpCell({ x: 0, y: 64, z: 0 }, shore, 1);
  assert.ok(cell, "flat ground must offer a dump cell");
  assert.equal(Math.max(Math.abs(cell.x), Math.abs(cell.z)), 1);
});

test("a lake to the east does not block the dump — the search walks the ring", () => {
  // Everything at x >= 1 is water: the exact lake-edge stance that broke the
  // fixed feet+3 target. The shore behind the bot must be chosen instead.
  const lakeEast: DumpProbe = (p) => (p.x >= 1 ? "liquid" : shore(p));
  const cell = findDumpCell({ x: 0, y: 64, z: 0 }, lakeEast, 1);
  assert.ok(cell, "the west shore must be found");
  assert.ok(cell.x <= 0, `dump at x=${cell.x} should avoid the lake`);
});

test("a lava dump keeps its distance from the feet", () => {
  const cell = findDumpCell({ x: 0, y: 64, z: 0 }, shore, 3);
  assert.ok(cell, "open ground must offer a lava dump cell");
  assert.ok(Math.max(Math.abs(cell.x), Math.abs(cell.z)) >= 3, "lava must land 3+ blocks away");
});

test("surrounded by liquid on all sides, the dump reports null rather than pouring blind", () => {
  const openWater: DumpProbe = () => "liquid";
  assert.equal(findDumpCell({ x: 0, y: 64, z: 0 }, openWater, 1), null);
});

test("dry-ground mode refuses shore cells that touch the lake", () => {
  // Water fills x >= 3; land below y=64 elsewhere. The cell at x=2 is
  // air-over-solid but touches the lake — dry in name only, the first dig
  // floods sideways. The search must keep walking inland.
  const lakeEdge: DumpProbe = (p) => {
    if (p.x >= 3) return "liquid";
    return p.y < 64 ? "solid" : "air";
  };
  const cell = findDumpCell({ x: 2, y: 64, z: 0 }, lakeEdge, 1, 12, true);
  assert.ok(cell, "real dry land exists inland");
  assert.ok(cell.x <= 1, `cell at x=${cell.x} should not touch the lake at x>=3`);
});

test("fillBucket and emptyBucket stop after movement changes hands without resetting the new goal or scooping", async () => {
  const { Vec3 } = await import("vec3");
  const { bumpNavGeneration, captureNavigationScope, withNavigationScope } = await import("../bot/navigation.js");
  const { fillBucket, emptyBucket } = await import("./fluid.js");

  let takeoverGoal: unknown = null;
  let clearedAfterTakeover = 0;
  let equippedAfterTakeover = 0;
  let activatedAfterTakeover = 0;
  let takeoverActive = false;

  const sourcePos = new Vec3(3, 64, 0);
  const bot: any = {
    username: "TestBot",
    food: 20,
    heldItem: { name: "iron_sword" },
    game: { dimension: "minecraft:overworld" },
    registry: (await import("minecraft-data")).default("1.21.4"),
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true },
    inventory: {
      items: () => [
        { name: "bucket", count: 1 },
        { name: "water_bucket", count: 1 },
      ],
    },
    findBlock: () => ({ name: "lava", metadata: 0, position: sourcePos }),
    blockAt: (p: any) => {
      if (p.x === 3 && p.y === 64 && p.z === 0) return { name: "lava", metadata: 0, position: p, boundingBox: "empty" };
      if (p.y < 64) return { name: "stone", metadata: 0, position: p, boundingBox: "block" };
      return { name: "air", metadata: 0, position: p, boundingBox: "empty" };
    },
    pathfinder: {
      goal: null,
      setMovements: () => {},
      setGoal: (g: unknown) => {
        if (takeoverActive && g === null) clearedAfterTakeover++;
        bot.pathfinder.goal = g;
      },
      stop: () => {},
      goto: async () => {
        // Reactive flee claims movement while the bot is within 3 blocks of the source.
        bot.entity.position = new Vec3(1, 64, 0);
        takeoverActive = true;
        bumpNavGeneration(bot);
        takeoverGoal = { kind: "flee" };
        bot.pathfinder.goal = takeoverGoal;
        throw new Error("GoalChanged");
      },
    },
    equip: async () => {
      if (takeoverActive) equippedAfterTakeover++;
    },
    lookAt: async () => {},
    activateItem: () => {
      if (takeoverActive) activatedAfterTakeover++;
    },
    on: () => {},
    removeListener: () => {},
  };

  const fillScope = captureNavigationScope(bot);
  await withNavigationScope(fillScope, () => fillBucket(bot, "lava"));
  assert.equal(clearedAfterTakeover, 0, "fillBucket must not setGoal(null) on the takeover owner");
  assert.equal(equippedAfterTakeover, 0, "fillBucket must not equip a bucket after takeover");
  assert.equal(activatedAfterTakeover, 0, "fillBucket must not activateItem after takeover");
  assert.equal(bot.pathfinder.goal, takeoverGoal);

  // Reset and verify emptyBucket when dist > 4 triggers safeGoto and takeover lands within 4.5 blocks of target.
  takeoverActive = false;
  bot.entity.position = new Vec3(8, 64, 0);
  bot.pathfinder.goto = async () => {
    bot.entity.position = new Vec3(2, 64, 0);
    takeoverActive = true;
    bumpNavGeneration(bot);
    takeoverGoal = { kind: "come" };
    bot.pathfinder.goal = takeoverGoal;
    throw new Error("GoalChanged");
  };
  const emptyScope = captureNavigationScope(bot);
  await withNavigationScope(emptyScope, () => emptyBucket(bot, { x: 0, y: 64, z: 0 }));
  assert.equal(clearedAfterTakeover, 0, "emptyBucket must not setGoal(null) on the takeover owner");
  assert.equal(equippedAfterTakeover, 0, "emptyBucket must not equip a bucket after takeover");
  assert.equal(activatedAfterTakeover, 0, "emptyBucket must not activateItem after takeover");
  assert.equal(bot.pathfinder.goal, takeoverGoal);
});

test("overlapping holdHands windows never shrink the deadline or re-enable autoEat early", async () => {
  const { holdHands, handsBusy } = await import("./fluid.js");
  let autoEatEnabled = true;
  const bot: any = {
    autoEat: {
      disableAuto: () => {
        autoEatEnabled = false;
      },
      enableAuto: () => {
        autoEatEnabled = true;
      },
    },
  };

  holdHands(bot, 45);
  await new Promise((r) => setTimeout(r, 15));
  holdHands(bot, 110);
  // Also ensure a tiny holdHands does not shrink the 110ms window.
  holdHands(bot, 10);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(handsBusy(bot), true, "longer holdHands window must still be active");
  assert.equal(autoEatEnabled, false, "earlier timer must not re-enable autoEat while handsBusy is still true");

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(handsBusy(bot), false);
  assert.equal(autoEatEnabled, true);
});

test("holdHands re-arms autoEat recovery when setTimeout fires sub-millisecond before Date.now() reaches until", async () => {
  const { holdHands, handsBusy } = await import("./fluid.js");
  let now = 10_000;
  let autoEatEnabled = true;
  const scheduled: Array<{ delay: number; fn: () => void }> = [];
  const origNow = Date.now;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  Date.now = () => now;
  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    const handle: any = { delay: delay ?? 0, fn, unref: () => handle };
    scheduled.push(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: any) => {
    const idx = scheduled.indexOf(handle);
    if (idx >= 0) scheduled.splice(idx, 1);
  }) as typeof clearTimeout;
  try {
    const bot: any = {
      autoEat: {
        disableAuto: () => {
          autoEatEnabled = false;
        },
        enableAuto: () => {
          autoEatEnabled = true;
        },
      },
    };
    holdHands(bot, 110);
    assert.equal(scheduled.length, 1);
    // Simulate libuv waking the timer 1ms before Date.now() ticks to 10_110.
    now = 10_109;
    const first = scheduled.shift()!;
    first.fn();
    assert.equal(handsBusy(bot), true);
    assert.equal(autoEatEnabled, false, "must not re-enable while 1ms remains");
    assert.equal(scheduled.length, 1, "must schedule a follow-up timer instead of stranding autoEat disabled");

    now = 10_111;
    const retry = scheduled.shift()!;
    retry.fn();
    assert.equal(handsBusy(bot), false);
    assert.equal(autoEatEnabled, true, "follow-up timer must re-enable autoEat once deadline passes");
  } finally {
    Date.now = origNow;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
