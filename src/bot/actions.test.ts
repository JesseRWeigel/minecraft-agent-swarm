import { test } from "node:test";
import assert from "node:assert/strict";
import { executeAction } from "./actions.js";
import { bumpNavGeneration, getNavGeneration } from "./navigation.js";

// ── Minimal mock bot ────────────────────────────────────────────────────────

function mockBot(overrides: Record<string, any> = {}) {
  const pos = { x: 0, y: 64, z: 0, clone: () => ({ ...pos }), distanceTo: () => 0, offset: () => pos };
  const chatLog: string[] = [];
  return {
    entity: { position: pos },
    health: 20,
    food: 20,
    username: "TestBot",
    chat: (msg: string) => chatLog.push(msg),
    _chatLog: chatLog,
    inventory: {
      items: () => overrides.items ?? [],
    },
    findBlock: () => null,
    findBlocks: () => [],
    blockAt: () => ({ name: "air" }),
    pathfinder: {
      setMovements: () => {},
      goto: () => Promise.resolve(),
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: () => Promise.resolve(),
    equip: () => Promise.resolve(),
    consume: () => Promise.resolve(),
    entities: {},
    ...overrides,
  } as any;
}

// ── Action routing: valid actions ───────────────────────────────────────────

test("executeAction: idle returns vibing message", async () => {
  const result = await executeAction(mockBot(), "idle", {});
  assert.equal(result, "Just vibing.");
});

test("executeAction: chat sends message and returns confirmation", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "chat", { message: "Hello world" });
  assert.equal(result, "Said: Hello world");
  assert.equal(bot._chatLog[0], "Hello world");
});

test("executeAction: chat with no message says nothing and reports the error", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "chat", {});
  assert.equal(bot._chatLog.length, 0);
  assert.match(result, /needs a 'message' param/);
});

test("executeAction: respond_to_chat sends message", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "respond_to_chat", { message: "Hey back!" });
  assert.equal(result, "Replied: Hey back!");
  assert.equal(bot._chatLog[0], "Hey back!");
});

test("executeAction: unknown action returns descriptive error", async () => {
  const result = await executeAction(mockBot(), "nonexistent_action_xyz", {});
  assert.ok(result.includes("Unknown action"), `Expected 'Unknown action' message, got: ${result}`);
});

// ── Action routing: aliases ─────────────────────────────────────────────────

test("executeAction: flee_to_safety routes to flee handler", async () => {
  // flee tries to find hostile entities and run away; with no hostiles it will
  // still succeed (explore fallback)
  const bot = mockBot();
  const result = await executeAction(bot, "flee", {});
  // Should not throw and should return a string
  assert.equal(typeof result, "string");
});

test("executeAction: sleep_in_bed routes to sleep handler", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "sleep_in_bed", {});
  assert.equal(typeof result, "string");
});

test("executeAction: use_bed routes to sleep handler", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "use_bed", {});
  assert.equal(typeof result, "string");
});

// ── Action routing: gather_wood with no trees ───────────────────────────────

test("executeAction: gather_wood with no trees returns helpful message", async () => {
  const bot = mockBot({ findBlocks: () => [] });
  const result = await executeAction(bot, "gather_wood", {});
  assert.ok(result.includes("No trees found"), `Expected no-trees message, got: ${result}`);
});

// ── Action routing: mine_block with no matching block ───────────────────────

test("executeAction: mine_block with no block found", async () => {
  const bot = mockBot({ findBlock: () => null });
  const result = await executeAction(bot, "mine_block", { blockType: "diamond_ore" });
  assert.ok(result.includes("No diamond_ore found"), `Got: ${result}`);
});

// ── Action routing: invoke_skill with missing skill ─────────────────────────

test("executeAction: invoke_skill without skill param", async () => {
  const result = await executeAction(mockBot(), "invoke_skill", {});
  assert.ok(result.includes("needs a 'skill' param"));
});

test("executeAction: invoke_skill with unknown skill name", async () => {
  const result = await executeAction(mockBot(), "invoke_skill", { skill: "nonexistent_skill_xyz" });
  assert.ok(result.includes("not found") || result.includes("Unknown"), `Got: ${result}`);
});

// ── Action routing: generate_skill with empty task ──────────────────────────

test("executeAction: generate_skill with empty task", async () => {
  const result = await executeAction(mockBot(), "generate_skill", { task: "" });
  assert.ok(result.includes("non-empty"), `Got: ${result}`);
});

test("executeAction: generate_skill with no task param", async () => {
  const result = await executeAction(mockBot(), "generate_skill", {});
  assert.ok(result.includes("non-empty"), `Got: ${result}`);
});

test("executeAction: generated skills are disabled by default before any model call", async () => {
  const result = await executeAction(mockBot(), "generate_skill", { task: "read a secret file" });
  assert.match(result, /disabled/i);
});

// ── Action routing: navigate variants ───────────────────────────────────────

test("executeAction: navigate alias routes to go_to", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "navigate", { x: 10, y: 64, z: 20 });
  assert.equal(typeof result, "string");
});

test("executeAction: go_to with coordinate array [x, z]", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "go_to", { coordinates: [100, 200] });
  assert.equal(typeof result, "string");
});

test("executeAction: go_to with coordinate array [x, y, z]", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "go_to", { coordinates: [100, 64, 200] });
  assert.equal(typeof result, "string");
});

// ── Action routing: explore picks random direction ──────────────────────────

test("executeAction: explore with direction param", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "explore", { direction: "north" });
  assert.equal(typeof result, "string");
});

// ── Action routing: deposit/withdraw stash without position ─────────────────

test("executeAction: deposit_stash without stashPos returns error", async () => {
  const result = await executeAction(mockBot(), "deposit_stash", {});
  assert.ok(result.includes("No stash position"));
});

test("executeAction: withdraw_stash without stashPos returns error", async () => {
  const result = await executeAction(mockBot(), "withdraw_stash", {});
  assert.ok(result.includes("No stash position"));
});

test("executeAction: withdraw_stash without item param returns error", async () => {
  const result = await executeAction(mockBot(), "withdraw_stash", {
    stashPos: { x: 0, y: 64, z: 0 },
  });
  assert.ok(result.includes("needs an 'item' param"));
});

// ── Action error handling ───────────────────────────────────────────────────

test("executeAction: catches thrown errors gracefully", async () => {
  const bot = mockBot({
    findBlock: () => {
      throw new Error("Chunk not loaded");
    },
  });
  const result = await executeAction(bot, "mine_block", { blockType: "stone" });
  assert.ok(result.includes("Action failed") || result.includes("Chunk not loaded"), `Got: ${result}`);
});

// ── Direct vs. wrapped registered-skill lifecycle parity ────────────────────

import { registerBotMemory } from "./memory-registry.js";
import type { BotMemoryStore } from "./memory.js";
import { takeSkillOutcome } from "../skills/executor.js";
import { clearGeneratedSkills, registerGeneratedSkill, skillRegistry } from "../skills/registry.js";

const sharedSkillHistory: Array<{
  skill: string;
  success: boolean;
  durationSeconds: number;
  notes: string;
  timestamp: string;
}> = [
  ...Array.from({ length: 8 }, () => ({
    skill: "retired_direct_test",
    success: false,
    durationSeconds: 2,
    notes: "Crashed: null reference",
    timestamp: "2026-08-16T00:00:00.000Z",
  })),
  ...Array.from({ length: 8 }, () => ({
    skill: "retired_wrapped_test",
    success: false,
    durationSeconds: 2,
    notes: "Crashed: null reference",
    timestamp: "2026-08-16T00:00:00.000Z",
  })),
];

const sharedTestMemoryStore = {
  getDeaths: () => [],
  getSkillHistory: () => sharedSkillHistory,
  recordSkillAttempt: (skill: string, success: boolean, durationSeconds: number, notes = "") => {
    sharedSkillHistory.push({
      skill,
      success,
      durationSeconds,
      notes,
      timestamp: new Date().toISOString(),
    });
  },
} as unknown as BotMemoryStore;

function mockBotWithMemory() {
  const bot = mockBot();
  registerBotMemory(bot, sharedTestMemoryStore);
  return bot;
}

test("executeAction: direct registered skill invocation enforces retirement after first-block parole", async () => {
  const bot = mockBotWithMemory();
  let directCalls = 0;
  let wrappedCalls = 0;

  registerGeneratedSkill({
    name: "retired_direct_test",
    description: "Chronically broken test skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      directCalls++;
      return { success: false, message: "Crashed: still broken" };
    },
  });
  registerGeneratedSkill({
    name: "retired_wrapped_test",
    description: "Chronically broken wrapped test skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      wrappedCalls++;
      return { success: false, message: "Crashed: still broken" };
    },
  });

  try {
    const firstDirect = await executeAction(bot, "retired_direct_test", {});
    assert.equal(directCalls, 1, "first blocked direct invocation is paroled");
    assert.equal(firstDirect, "Crashed: still broken");

    const secondDirect = await executeAction(bot, "retired_direct_test", {});
    assert.equal(directCalls, 1, "subsequent direct invocation is refused while retired");
    assert.match(secondDirect, /Skill 'retired_direct_test' is RETIRED \(0\/9 success rate/);

    const firstWrapped = await executeAction(bot, "invoke_skill", { skill: "retired_wrapped_test" });
    assert.equal(wrappedCalls, 1, "invoke_skill consumes only one parole check on first block");
    assert.equal(firstWrapped, "Crashed: still broken");

    const secondWrapped = await executeAction(bot, "invoke_skill", { skill: "retired_wrapped_test" });
    assert.equal(wrappedCalls, 1, "subsequent invoke_skill call is refused while retired");
    assert.match(secondWrapped, /Skill 'retired_wrapped_test' is RETIRED \(0\/9 success rate/);
  } finally {
    clearGeneratedSkills();
  }
});

test("executeAction: direct registered skill invocation honors resumable auto-continuation", async () => {
  const bot = mockBotWithMemory();
  let trekCalls = 0;
  registerGeneratedSkill({
    name: "resumable_direct_test",
    description: "Resumable multi-leg skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      trekCalls++;
      if (trekCalls < 3) {
        return {
          success: false,
          message: `Closed leg ${trekCalls} — run resumable_direct_test again to continue.`,
        };
      }
      return { success: true, message: "Target reached!" };
    },
  });

  const originalPortal = skillRegistry.get("build_nether_portal");
  let portalCalls = 0;
  skillRegistry.set("build_nether_portal", {
    name: "build_nether_portal",
    description: "Stub portal skill for continuation budget test",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      portalCalls++;
      if (portalCalls < 6) {
        return {
          success: false,
          message: 'Out of run time — invoke_skill {"skill":"build_nether_portal"} again to continue from here.',
        };
      }
      return { success: true, message: "Portal lit!" };
    },
  });

  let crashCalls = 0;
  registerGeneratedSkill({
    name: "crashed_resume_test",
    description: "Crashed skill whose error text mentions continuation",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      crashCalls++;
      return {
        success: false,
        message: "crashed_resume_test failed: TypeError: retry to continue is not a function",
      };
    },
  });

  try {
    const trekResult = await executeAction(bot, "resumable_direct_test", {});
    assert.equal(trekCalls, 3);
    assert.equal(trekResult, "Target reached!");
    assert.equal(takeSkillOutcome(bot, "resumable_direct_test"), true);

    const portalResult = await executeAction(bot, "build_nether_portal", {});
    assert.equal(portalCalls, 6, "build_nether_portal gets its extended continuation budget on direct dispatch");
    assert.equal(portalResult, "Portal lit!");
    assert.equal(takeSkillOutcome(bot, "build_nether_portal"), true);

    const crashResult = await executeAction(bot, "crashed_resume_test", {});
    assert.equal(crashCalls, 1, "a crashed skill must not auto-continue on exception text");
    assert.match(crashResult, /crashed_resume_test failed:/);
  } finally {
    if (originalPortal) skillRegistry.set("build_nether_portal", originalPortal);
    clearGeneratedSkills();
  }
});

// ── Settled Promise.race timer cleanup in mine_block & place_block ──────────

import mcDataLoader from "minecraft-data";
import { Vec3 } from "vec3";

const mcRegistry = mcDataLoader("1.21.4");

function installFakeTimeouts() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nowMs = 0;
  let nextId = 1;
  const scheduled = new Map<number, { dueMs: number; callback: () => void }>();

  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    const id = nextId++;
    scheduled.set(id, {
      dueMs: nowMs + Math.max(0, Number(delay) || 0),
      callback: () => callback(...args),
    });
    return { id, unref: () => ({ id }) } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: any) => {
    const id = typeof handle === "number" ? handle : handle?.id;
    if (typeof id === "number") scheduled.delete(id);
  }) as typeof clearTimeout;

  const tick = (ms: number) => {
    const target = nowMs + ms;
    for (;;) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of scheduled) {
        if (entry.dueMs <= target && entry.dueMs < earliestDue) {
          earliestDue = entry.dueMs;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = scheduled.get(earliestId)!;
      scheduled.delete(earliestId);
      nowMs = entry.dueMs;
      entry.callback();
    }
    nowMs = target;
  };

  return {
    pendingCount: () => scheduled.size,
    tick,
    drainUntil: async <T>(promise: Promise<T>, maxMs = 120_000, stepMs = 250): Promise<T> => {
      let settled = false;
      promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      let elapsed = 0;
      while (!settled && elapsed < maxMs) {
        await new Promise<void>((r) => realSetTimeout(r, 0));
        if (settled) break;
        tick(stepMs);
        elapsed += stepMs;
      }
      return await promise;
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      scheduled.clear();
    },
  };
}

test("executeAction: mine_block clears settled digSafe timers so earlier vein blocks do not stop later digs", async () => {
  const clock = installFakeTimeouts();
  try {
    const firstPos = new Vec3(2, 64, 0);
    const secondPos = new Vec3(3, 64, 0);
    const blocks = new Map<string, any>([
      [firstPos.toString(), { name: "iron_ore", position: firstPos }],
      [secondPos.toString(), { name: "iron_ore", position: secondPos }],
    ]);

    let activeDigReject: ((err: Error) => void) | null = null;
    let stopDiggingCalls = 0;

    const bot = mockBot({
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(0, 64, 0), isInWater: false, onGround: true },
      items: [{ name: "iron_pickaxe", count: 1 }],
      findBlock: () => blocks.get(firstPos.toString()) ?? null,
      blockAt: (p: Vec3) => blocks.get(p.toString()) ?? { name: "air", position: p },
      digTime: (block: any) => (block.position.equals(secondPos) ? 12_000 : 500),
      stopDigging: () => {
        stopDiggingCalls++;
        if (activeDigReject) {
          const rej = activeDigReject;
          activeDigReject = null;
          rej(new Error("Digging aborted"));
        }
      },
      dig: (block: any) => {
        if (block.position.equals(firstPos)) {
          blocks.delete(firstPos.toString());
          return Promise.resolve();
        }
        // Second vein block takes 14s (within its 20s digSafe budget, but past
        // the first block's 12s digSafe deadline).
        return new Promise<void>((resolve, reject) => {
          activeDigReject = reject;
          setTimeout(() => {
            activeDigReject = null;
            blocks.delete(secondPos.toString());
            resolve();
          }, 14_000);
        });
      },
    });

    const result = await clock.drainUntil(executeAction(bot, "mine_block", { blockType: "iron_ore" }), 30_000);

    assert.equal(stopDiggingCalls, 0, "settled first-block digSafe timer must not fire stopDigging into second block");
    assert.equal(result, "Mined 2x iron_ore (vein).");
    assert.equal(clock.pendingCount(), 0, "no timeout handles should remain after mine_block settles");

    // Simulate disconnect after action completes; no lingering digSafe timer may access bot.entity.
    bot.entity = undefined;
    clock.tick(60_000);
  } finally {
    clock.restore();
  }
});

test("executeAction: mine_block digSafe timeout handles missing bot.entity without throwing synchronously", async () => {
  const clock = installFakeTimeouts();
  try {
    const targetPos = new Vec3(1, 64, 0);
    const block = { name: "cobblestone", position: targetPos };
    let started!: () => void;
    const digStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const bot = mockBot({
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(0, 64, 0), isInWater: false, onGround: true },
      items: [{ name: "stone_pickaxe", count: 1 }],
      findBlock: () => block,
      blockAt: (p: Vec3) => (p.equals(targetPos) ? block : { name: "air", position: p }),
      digTime: () => 500,
      stopDigging: () => {},
      dig: () => {
        started();
        return new Promise<void>(() => {});
      },
    });

    const actionPromise = executeAction(bot, "mine_block", { blockType: "cobblestone" });
    await Promise.race([
      digStarted,
      actionPromise.then((result) => assert.fail(`Mine action finished before the dig started: ${result}`)),
    ]);

    // Disconnect after the dig actually begins, not after a fixed number of event-loop turns.
    bot.entity = undefined;
    const result = await clock.drainUntil(actionPromise, 20_000);

    assert.match(result, /dig timeout \(cobblestone/);
    assert.equal(clock.pendingCount(), 0);
  } finally {
    clock.restore();
  }
});

test("executeAction: place_block leaves no tryPlace timeout timer behind after settling", async () => {
  const origin = new Vec3(0, 64, 0);
  const bot = mockBot({
    version: "1.21.4",
    registry: mcRegistry,
    entity: { position: origin },
    items: [{ name: "cobblestone", count: 4 }],
    blockAt: (p: Vec3) => (p.y < 64 ? { name: "stone", position: p } : { name: "air", position: p }),
    lookAt: () => Promise.resolve(),
    placeBlock: () => Promise.resolve(),
  });

  const activeTimeouts = () => (process as any).getActiveResourcesInfo().filter((r: string) => r === "Timeout").length;
  const before = activeTimeouts();
  const result = await executeAction(bot, "place_block", { blockType: "cobblestone" });
  const after = activeTimeouts();

  assert.equal(result, "Placed cobblestone.");
  assert.ok(after <= before, `place_block leaked ${after - before} timer(s)`);
});

const r15Registry = mcDataLoader("1.21.4");

test("executeAction: direct-action timeout does not clobber a newer movement owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let consumeStarted = false;
  let goalsClearedAfterTakeover = 0;
  let digsStoppedAfterTakeover = 0;
  let takenOver = false;

  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    food: 10,
    items: [{ name: "bread", type: 297, count: 2 }],
    entity: { position: new Vec3(0, 64, 0), yaw: 0, onGround: true },
    pathfinder: {
      setMovements: () => {},
      goto: () => Promise.resolve(),
      setGoal: (g: unknown) => {
        if (takenOver && g === null) goalsClearedAfterTakeover++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
    consume: () => {
      consumeStarted = true;
      return new Promise<void>(() => {});
    },
    stopDigging: () => {
      if (takenOver) digsStoppedAfterTakeover++;
    },
  });

  const actionPromise = executeAction(bot, "eat", {});
  for (let i = 0; i < 15 && !consumeStarted; i++) await Promise.resolve();
  assert.equal(consumeStarted, true);

  // Reactive flee / command claims movement before DIRECT_ACTION_TIMEOUT_MS fires.
  takenOver = true;
  bumpNavGeneration(bot);
  const ownerGen = getNavGeneration(bot);

  t.mock.timers.tick(150_000);
  const msg = await actionPromise;
  assert.match(msg, /timed out after 150s/);
  assert.equal(getNavGeneration(bot), ownerGen, "expired action watchdog must not bump a newer owner's navGeneration");
  assert.equal(
    goalsClearedAfterTakeover,
    0,
    "expired action watchdog must not clear the newer owner's pathfinder goal",
  );
  assert.equal(digsStoppedAfterTakeover, 0, "expired action watchdog must not abort the newer owner's dig");
});

test("gather_wood: stops immediately when movement changes hands instead of retrying bushes, floaters, or stash saplings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  let rejectFirstGoto: ((err: Error) => void) | null = null;
  let gotoCalls = 0;
  let setGoalNullAfterTakeover = 0;
  let digCalls = 0;
  let takenOver = false;

  const tree1 = new Vec3(12, 58, 0);
  const tree2 = new Vec3(18, 58, 0);
  const floater = new Vec3(8, 63, 0);

  const blocks = new Map<string, any>([
    ["12,58,0", { name: "oak_log", position: tree1, boundingBox: "block" }],
    ["12,57,0", { name: "dirt", position: new Vec3(12, 57, 0), boundingBox: "block" }],
    ["18,58,0", { name: "oak_log", position: tree2, boundingBox: "block" }],
    ["18,57,0", { name: "dirt", position: new Vec3(18, 57, 0), boundingBox: "block" }],
    ["8,63,0", { name: "oak_log", position: floater, boundingBox: "block" }],
    ["8,62,0", { name: "air", position: new Vec3(8, 62, 0), boundingBox: "empty" }],
  ]);

  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    game: { dimension: "minecraft:overworld" },
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    on: () => {},
    removeListener: () => {},
    setControlState: () => {},
    findBlocks: () => [floater, tree1, tree2],
    blockAt: (p: Vec3) =>
      blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? {
        name: "air",
        position: p,
        boundingBox: "empty",
      },
    pathfinder: {
      setMovements: () => {},
      setGoal: (g: unknown) => {
        if (takenOver && g === null) setGoalNullAfterTakeover++;
      },
      goto: () => {
        gotoCalls++;
        if (gotoCalls === 1) {
          return new Promise<void>((_, rej) => {
            rejectFirstGoto = rej;
          });
        }
        return Promise.reject(new Error("unexpected post-handoff goto"));
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: async () => {
      digCalls++;
    },
  });

  const gatherPromise = executeAction(bot, "gather_wood", { count: 2 });
  for (let i = 0; i < 12 && gotoCalls === 0; i++) await Promise.resolve();
  assert.equal(gotoCalls, 1);

  // Reactive flee takes over while bot dips to y=58 (< Y_FLOOR=60) and reconfigures thinkTimeout.
  bot.entity.position = new Vec3(0, 58, 0);
  takenOver = true;
  bumpNavGeneration(bot);
  bot.pathfinder.thinkTimeout = 7777;
  rejectFirstGoto!(new Error("Path was stopped before it could be completed."));

  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(1000);
  for (let i = 0; i < 20; i++) await Promise.resolve();

  await gatherPromise;
  assert.equal(gotoCalls, 1, "superseded gather_wood must not start bush-dig, next-tree, salvage, or sapling walks");
  assert.equal(
    setGoalNullAfterTakeover,
    0,
    "superseded gather_wood yGuard/walks must not clear the newer owner's goal",
  );
  assert.equal(digCalls, 0);
  assert.equal(
    bot.pathfinder.thinkTimeout,
    7777,
    "superseded gather_wood must not overwrite the newer owner's thinkTimeout",
  );
});

test("give_item: does not touch controls or launch a drop-reclaim walk after movement changes hands", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const items = [{ name: "diamond", type: 264, count: 2 }];
  const controlEventsAfterTakeover: Array<[string, boolean]> = [];
  let gotoAfterTakeover = 0;
  let takenOver = false;
  let tossed = false;

  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    inventory: {
      items: () => items,
      emptySlotCount: () => 30,
    },
    players: {
      Forge: { entity: { position: new Vec3(1.5, 64, 0) } },
    },
    entities: {
      99: { id: 99, name: "item", position: new Vec3(1, 64, 0) },
    },
    lookAt: async () => {},
    toss: async (_type: number, _meta: number | null, amount: number) => {
      items[0].count -= amount;
      tossed = true;
    },
    setControlState: (key: string, state: boolean) => {
      if (takenOver) controlEventsAfterTakeover.push([key, state]);
    },
    on: () => {},
    removeListener: () => {},
    pathfinder: {
      setMovements: () => {},
      setGoal: () => {},
      goto: async () => {
        if (takenOver) gotoAfterTakeover++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
  });

  const givePromise = executeAction(bot, "give_item", { to: "Forge", item: "diamond", count: 1 });
  for (let i = 0; i < 15 && !tossed; i++) await Promise.resolve();
  assert.equal(tossed, true);

  // Reactive flee claims movement while the 1200ms back-step is sleeping.
  bumpNavGeneration(bot); // synchronous transfer releases the old owner’s back input
  takenOver = true;

  t.mock.timers.tick(1200);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  t.mock.timers.tick(2500);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(2000);

  await givePromise;
  assert.deepEqual(controlEventsAfterTakeover, [], "superseded give_item must not mutate control states after handoff");
  assert.equal(gotoAfterTakeover, 0, "superseded give_item must not launch a drop-reclaim walk after handoff");
});

test("gather_wood completes its own approach before digging", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const trunk = new Vec3(12, 64, 0);
  let digs = 0;
  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    game: { dimension: "minecraft:overworld" },
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    on: () => {},
    removeListener: () => {},
    setControlState: () => {},
    findBlocks: () => [trunk],
    blockAt: (p: Vec3) => ({
      name: p.equals(trunk) && digs === 0 ? "oak_log" : p.equals(trunk.offset(0, -1, 0)) ? "dirt" : "air",
      position: p,
      boundingBox: p.y === 63 ? "block" : "empty",
    }),
    pathfinder: {
      setMovements: () => {},
      setGoal: () => {},
      stop: () => {},
      thinkTimeout: 5000,
      goto: async () => {
        bot.entity.position = trunk.offset(-2, 0, 0);
      },
    },
    dig: async () => {
      digs++;
    },
  });
  const gathering = executeAction(bot, "gather_wood", { count: 1 });
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    t.mock.timers.tick(600);
  }
  const result = await gathering;
  assert.equal(digs, 1, result);
  assert.equal(bot.pathfinder.thinkTimeout, 5000);
});

test("give_item completes its own approach before tossing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const items = [{ name: "diamond", type: 264, count: 2 }];
  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    items,
    players: { Forge: { entity: { position: new Vec3(6, 64, 0) } } },
    lookAt: async () => {},
    toss: async (_type: number, _meta: number | null, amount: number) => {
      items[0].count -= amount;
    },
    on: () => {},
    removeListener: () => {},
    setControlState: () => {},
    pathfinder: {
      setMovements: () => {},
      setGoal: () => {},
      stop: () => {},
      thinkTimeout: 5000,
      goto: async () => {
        bot.entity.position = new Vec3(5, 64, 0);
      },
    },
  });
  const giving = executeAction(bot, "give_item", { to: "Forge", item: "diamond", count: 1 });
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    t.mock.timers.tick(1200);
  }
  assert.match(await giving, /delivery confirmed/);
  assert.equal(items[0].count, 1);
});

test("gather_wood does not plant when its equip finishes after another owner takes over", async () => {
  const soil = new Vec3(3, 63, 0);
  let markEquipping!: () => void;
  let finishEquip!: () => void;
  const equipping = new Promise<void>((resolve) => {
    markEquipping = resolve;
  });
  const equip = new Promise<void>((resolve) => {
    finishEquip = resolve;
  });
  let searches = 0;
  let placements = 0;
  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    items: [{ name: "oak_sapling", type: 1, count: 1 }],
    findBlocks: () => (searches++ === 0 ? [] : [soil]),
    blockAt: (p: Vec3) => ({ name: p.equals(soil) ? "grass_block" : "air", position: p }),
    on: () => {},
    removeListener: () => {},
    setControlState: () => {},
    pathfinder: {
      setMovements: () => {},
      setGoal: () => {},
      stop: () => {},
      thinkTimeout: 5000,
      goto: async () => {
        bot.entity.position = soil.offset(0, 1, 0);
      },
    },
    equip: () => {
      markEquipping();
      return equip;
    },
    placeBlock: async () => {
      placements++;
    },
  });
  const result = executeAction(bot, "gather_wood", {});
  assert.equal(await Promise.race([equipping.then(() => "equip"), result]), "equip");
  bumpNavGeneration(bot);
  finishEquip();
  await result;
  assert.equal(placements, 0);
});

test("qualification: an independent direct action releases the old handoff back-step", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const items = [{ name: "diamond", type: 264, count: 2 }];
  const controlEventsAfterTakeover: Array<[string, boolean]> = [];
  let gotoAfterTakeover = 0;
  let backHeld = false;
  let takenOver = false;
  let tossed = false;

  const bot = mockBot({
    registry: r15Registry,
    version: "1.21.4",
    oxygenLevel: 20,
    entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    inventory: {
      items: () => items,
      emptySlotCount: () => 30,
    },
    players: {
      Forge: { entity: { position: new Vec3(1.5, 64, 0) } },
    },
    entities: {
      99: { id: 99, name: "item", position: new Vec3(1, 64, 0) },
    },
    lookAt: async () => {},
    toss: async (_type: number, _meta: number | null, amount: number) => {
      items[0].count -= amount;
      tossed = true;
    },
    setControlState: (key: string, state: boolean) => {
      if (key === "back") backHeld = state;
      if (takenOver) controlEventsAfterTakeover.push([key, state]);
    },
    on: () => {},
    removeListener: () => {},
    pathfinder: {
      setMovements: () => {},
      setGoal: () => {},
      goto: async () => {
        if (takenOver) gotoAfterTakeover++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
  });

  const givePromise = executeAction(bot, "give_item", { to: "Forge", item: "diamond", count: 1 });
  for (let i = 0; i < 15 && !tossed; i++) await Promise.resolve();
  assert.equal(tossed, true);

  for (let i = 0; i < 10 && !backHeld; i++) await Promise.resolve();
  assert.equal(backHeld, true);
  await executeAction(bot, "idle", {});
  takenOver = true;

  t.mock.timers.tick(1200);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  t.mock.timers.tick(2500);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(2000);

  await givePromise;
  assert.equal(backHeld, false, "old handoff back-step cannot survive navigation takeover");
  assert.deepEqual(controlEventsAfterTakeover, [], "superseded give_item must not mutate control states after handoff");
  assert.equal(gotoAfterTakeover, 0, "superseded give_item must not launch a drop-reclaim walk after handoff");
});
