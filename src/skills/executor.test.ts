import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import mcDataLoader from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { executeAction } from "../bot/actions.js";
import { BotBrain } from "../bot/brain.js";
import type { BotMemoryStore, SkillAttempt } from "../bot/memory.js";
import { bumpNavGeneration, collectNearbyDrops, getNavGeneration, safeGoto } from "../bot/navigation.js";
import { EpisodeEventRecorder, setEpisodeEventRecorderForTests } from "../data/episode-events.js";
import {
  abortActiveSkill,
  getActiveSkillName,
  isSkillRunning,
  registerBotMemory,
  runSkill,
  takeSkillOutcome,
} from "./executor.js";
import { clearGeneratedSkills, registerGeneratedSkill } from "./registry.js";
import type { Skill } from "./types.js";

const registry = mcDataLoader("1.21.4");

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockBot(overrides: Record<string, any> = {}) {
  const attempts: SkillAttempt[] = [];
  const items: Array<{ name: string; count: number }> = overrides.items ?? [];
  let goalsCleared = 0;
  let digsStopped = 0;

  const bot = {
    username: "TestBot",
    version: "1.21.4",
    registry,
    health: 20,
    food: 20,
    game: { dimension: "minecraft:overworld" },
    world: {},
    entity: { position: new Vec3(0, 64, 0) },
    entities: {},
    inventory: {
      items: () => items,
      slots: [],
    },
    chat: () => {},
    findBlock: () => null,
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
    pathfinder: {
      setMovements: () => {},
      goto: () => Promise.resolve(),
      setGoal: (goal: unknown) => {
        if (goal === null) goalsCleared++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: () => Promise.resolve(),
    stopDigging: () => {
      digsStopped++;
    },
    equip: () => Promise.resolve(),
    craft: () => Promise.resolve(),
    recipesFor: () => [],
    ...overrides,
  } as unknown as Bot;

  const memStore = {
    getDeaths: () => [],
    getSkillHistory: () => attempts,
    recordSkillAttempt: (skill: string, success: boolean, durationSeconds: number, notes: string) => {
      attempts.push({
        skill,
        success,
        durationSeconds,
        notes,
        timestamp: new Date().toISOString(),
      });
    },
  } as unknown as BotMemoryStore;

  registerBotMemory(bot, memStore);
  return {
    bot,
    attempts,
    items,
    getGoalsCleared: () => goalsCleared,
    getDigsStopped: () => digsStopped,
  };
}

test("runSkill: tracks active slot and blocks concurrent runs while Phase 1 material gathering is in flight", async () => {
  const walkStarted = deferred();
  const finishWalk = deferred();
  const { bot, items } = createMockBot({
    findBlock: () => ({ name: "oak_log", position: new Vec3(4, 64, 0) }),
    pathfinder: {
      setMovements: () => {},
      goto: () => {
        walkStarted.resolve();
        return finishWalk.promise;
      },
      setGoal: () => {},
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: async () => {
      items.push({ name: "oak_log", count: 1 });
    },
  });

  let executeCalls = 0;
  const skill: Skill = {
    name: "phase1_slot_test",
    description: "Tests Phase 1 slot ownership",
    params: {},
    estimateMaterials: () => ({ oak_log: 1 }),
    execute: async () => {
      executeCalls++;
      return { success: true, message: "Built!" };
    },
  };

  const running = runSkill(bot, skill, {});
  await walkStarted.promise;

  assert.equal(isSkillRunning(bot), true, "bot must report active skill during Phase 1 gathering");
  assert.equal(getActiveSkillName(bot), "phase1_slot_test");

  const concurrent = await runSkill(bot, skill, {});
  assert.equal(concurrent, 'Already running skill "phase1_slot_test". Wait for it to finish.');

  finishWalk.resolve();
  const result = await running;
  assert.equal(result, "Built!");
  assert.equal(executeCalls, 1);
  assert.equal(isSkillRunning(bot), false);
  assert.equal(getActiveSkillName(bot), null);
  assert.equal(takeSkillOutcome(bot, "phase1_slot_test"), true);
});

test("runSkill: abortActiveSkill during Phase 1 dig stops digging, skips Phase 2, and records false outcome", async () => {
  const digStarted = deferred();
  const neverEndingDig = deferred();
  const { bot, getDigsStopped } = createMockBot({
    findBlock: () => ({ name: "oak_log", position: new Vec3(2, 64, 0) }),
    dig: () => {
      digStarted.resolve();
      return neverEndingDig.promise;
    },
  });

  let phase2Ran = false;
  const skill: Skill = {
    name: "phase1_abort_test",
    description: "Tests Phase 1 cancellation during block digging",
    params: {},
    estimateMaterials: () => ({ oak_log: 1 }),
    execute: async () => {
      phase2Ran = true;
      return { success: true, message: "Should not run" };
    },
  };

  const running = runSkill(bot, skill, {});
  await digStarted.promise;
  assert.equal(isSkillRunning(bot), true);

  abortActiveSkill(bot);
  const result = await running;

  assert.equal(result, "Skill phase1_abort_test was interrupted.");
  assert.equal(phase2Ran, false);
  assert.equal(getDigsStopped(), 1);
  assert.equal(isSkillRunning(bot), false);
  assert.equal(takeSkillOutcome(bot, "phase1_abort_test"), false);
});

test("runSkill: hard watchdog enforces timeoutMs across Phase 1 material gathering", async () => {
  const neverEndingDig = deferred();
  const { bot, attempts, getGoalsCleared, getDigsStopped } = createMockBot({
    findBlock: () => ({ name: "stone", position: new Vec3(2, 64, 0) }),
    dig: () => neverEndingDig.promise,
  });

  let phase2Ran = false;
  const skill: Skill = {
    name: "phase1_timeout_test",
    description: "Tests watchdog during Phase 1 hung dig",
    params: {},
    timeoutMs: 40,
    estimateMaterials: () => ({ cobblestone: 1 }),
    execute: async () => {
      phase2Ran = true;
      return { success: true, message: "Should not run" };
    },
  };

  const result = await runSkill(bot, skill, {});
  assert.match(result, /^phase1_timeout_test timed out after 0\.04s — aborted to free the bot\.$/);
  assert.equal(phase2Ran, false);
  assert.ok(getGoalsCleared() >= 1);
  assert.ok(getDigsStopped() >= 1);
  assert.equal(isSkillRunning(bot), false);
  assert.equal(takeSkillOutcome(bot, "phase1_timeout_test"), false);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].success, false);
});

test("runSkill: Phase 1 failures and estimateMaterials crashes overwrite stale outcomes across auto-continue legs", async () => {
  const { bot, attempts } = createMockBot({ findBlock: () => null });
  let leg = 0;

  registerGeneratedSkill({
    name: "resumable_phase1_fail_test",
    description: "Succeeds with resumable cue on leg 1, then fails Phase 1 on leg 2",
    params: {},
    estimateMaterials: (): Record<string, number> => (leg === 0 ? {} : { oak_log: 2 }),
    execute: async () => {
      leg++;
      return {
        success: true,
        message: "Leg 1 banked — run resumable_phase1_fail_test again to continue.",
      };
    },
  });

  const crashingEstimateSkill: Skill = {
    name: "estimate_crash_test",
    description: "Throws inside estimateMaterials",
    params: {},
    estimateMaterials: () => {
      throw new TypeError("bad params shape");
    },
    execute: async () => ({ success: true, message: "Unreachable" }),
  };

  try {
    const resumedResult = await executeAction(bot, "resumable_phase1_fail_test", {});
    assert.match(resumedResult, /^Skill resumable_phase1_fail_test failed: Can't find oak_log to mine nearby\.$/);
    assert.equal(
      takeSkillOutcome(bot, "resumable_phase1_fail_test"),
      false,
      "leg 2 Phase 1 failure must overwrite leg 1's unconsumed true outcome",
    );

    const crashResult = await runSkill(bot, crashingEstimateSkill, {});
    assert.equal(crashResult, "Skill estimate_crash_test crashed: bad params shape");
    assert.equal(takeSkillOutcome(bot, "estimate_crash_test"), false);
    assert.equal(isSkillRunning(bot), false);
    const crashAttempt = attempts.find((a) => a.skill === "estimate_crash_test");
    assert.ok(crashAttempt);
    assert.equal(crashAttempt.success, false);
    assert.equal(crashAttempt.notes, "Crashed: bad params shape");
  } finally {
    clearGeneratedSkills();
  }
});

test("BotBrain.executeActionUnlessPaused: concurrency rejection does not consume or report stale skill outcome", async () => {
  const recorder = new EpisodeEventRecorder({
    rootDir: mkdtempSync(path.join(tmpdir(), "executor-brain-events-")),
    runId: "executor-brain-run",
  });
  setEpisodeEventRecorderForTests(recorder);

  let outcomeReads = 0;
  const brain: any = Object.create(BotBrain.prototype);
  brain.bot = {
    username: "Atlas",
    health: 20,
    food: 20,
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: "minecraft:overworld" },
    inventory: { items: () => [], slots: [] },
    time: { timeOfDay: 1000 },
    blockAt: () => ({ name: "air" }),
  };
  brain.roleConfig = { name: "Atlas", allowedActions: [], allowedSkills: ["build_house"] };
  brain.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  brain.paused = false;
  brain.stopped = false;
  brain.activeAction = "";
  brain.navFailStreak = 0;
  brain.interruptionGeneration = 0;
  brain.interruptionHistory = [];
  brain.actionExecutor = async () => 'Already running skill "build_house". Wait for it to finish.';
  brain.skillOutcomeReader = () => {
    outcomeReads++;
    return true;
  };

  const result = await brain.executeActionUnlessPaused("invoke_skill", { skill: "build_house" });
  assert.equal(result, 'Already running skill "build_house". Wait for it to finish.');
  assert.equal(outcomeReads, 0, "concurrency rejection must not consume skillOutcomeReader");

  const records = readFileSync(recorder.eventPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .map((event) => ({
      event,
      payload: JSON.parse(readFileSync(recorder.payloadPath(event.payloadRef), "utf8")),
    }));
  const execObs = records.find(({ payload }) => payload.stage === "execution_result")!;
  const finished = records.find(({ event }) => event.kind === "action_finished")!;
  assert.equal(execObs.payload.reportedSuccess, null);
  assert.equal(finished.payload.outcome.status, "blocked");
  assert.equal(finished.payload.outcome.reasonCode, "skill_already_running");
});

test("timed-out gathering cannot start a late drop walk during the next skill", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mining = deferred();
  const nextDone = deferred();
  const goals: string[] = [];
  const { bot } = createMockBot({
    on: () => {},
    removeListener: () => {},
    inventory: { items: () => [], slots: [], emptySlotCount: () => 27 },
    entities: { 1: { id: 1, name: "item", position: new Vec3(3, 64, 0) } },
    findBlock: () => ({ name: "oak_log", position: new Vec3(2, 64, 0) }),
    pathfinder: {
      setMovements: () => {},
      goto: async (goal: object) => {
        goals.push(goal.constructor.name);
      },
      setGoal: () => {},
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: async () => {
      mining.resolve();
    },
  });
  const gathering: Skill = {
    name: "expire_during_drop_settle",
    description: "Times out while the dropped item is falling",
    params: {},
    timeoutMs: 900,
    estimateMaterials: () => ({ oak_log: 1 }),
    execute: async () => ({ success: false, message: "unreachable" }),
  };
  const next: Skill = {
    name: "next_skill_owns_bot",
    description: "Keeps the next skill active for the handoff",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      await nextDone.promise;
      return { success: true, message: "Done" };
    },
  };

  const expired = runSkill(bot, gathering, {});
  await mining.promise;
  for (let i = 0; i < 8; i++) await Promise.resolve();
  t.mock.timers.tick(400);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  t.mock.timers.tick(500);
  assert.match(await expired, /timed out/);
  const running = runSkill(bot, next, {});
  t.mock.timers.tick(301);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  try {
    assert.equal(getActiveSkillName(bot), next.name);
    assert.deepEqual(goals, ["GoalNear"], "the previous skill must not dispatch a GoalBlock pickup walk");
  } finally {
    nextDone.resolve();
    await running;
  }
});

test("a canceled pickup walk does not start leaf recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signal = new AbortController();
  const walking = deferred();
  const finishWalk = deferred();
  let digs = 0;
  const { bot } = createMockBot({
    inventory: { items: () => [], slots: [], emptySlotCount: () => 27 },
    entities: { 1: { id: 1, name: "item", position: new Vec3(3, 64, 0) } },
    blockAt: () => ({ name: "oak_leaves", position: new Vec3(3, 64, 0) }),
    dig: async () => {
      digs++;
    },
  });
  const collection = collectNearbyDrops(bot, 6, 5000, {
    signal: signal.signal,
    walk: () => {
      walking.resolve();
      return finishWalk.promise;
    },
  });
  t.mock.timers.tick(800);
  await walking.promise;
  signal.abort();
  finishWalk.reject(new Error("walk ended after another action took over"));
  await collection;
  assert.equal(digs, 0);
});

test("ordinary pickup keeps the walk and does not stop a later dig after successful leaf recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signal = new AbortController();
  const dug = deferred();
  const { bot, getDigsStopped } = createMockBot({
    inventory: { items: () => [], slots: [], emptySlotCount: () => 27 },
    entities: { 1: { id: 1, name: "item", position: new Vec3(3, 64, 0) } },
    blockAt: () => ({ name: "oak_leaves", position: new Vec3(3, 64, 0) }),
    dig: async () => {
      delete bot.entities[1];
      dug.resolve();
    },
  });
  let walks = 0;
  const collection = collectNearbyDrops(bot, 6, 5000, {
    signal: signal.signal,
    walk: async () => {
      walks++;
      throw new Error("simulated blocked pickup walk");
    },
  });
  t.mock.timers.tick(800);
  await dug.promise;
  for (let i = 0; i < 8; i++) await Promise.resolve();
  t.mock.timers.tick(600);
  await collection;
  t.mock.timers.tick(5100);
  assert.equal(walks, 1);
  assert.equal(getDigsStopped(), 0);
});

test("an equip finishing after the gathering timeout cannot place a crafting table", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const equipping = deferred();
  const doneEquip = deferred();
  let placements = 0;
  const { bot } = createMockBot({
    items: [
      { name: "crafting_table", count: 1 },
      { name: "oak_planks", count: 8 },
    ],
    equip: () => {
      equipping.resolve();
      return doneEquip.promise;
    },
    blockAt: ({ y }: Vec3) => ({ name: y === 63 ? "stone" : "air" }),
    placeBlock: async () => {
      placements++;
    },
  });
  const expired = runSkill(
    bot,
    {
      name: "expire_during_equip",
      description: "Withhold table placement after an equip completing late",
      params: {},
      timeoutMs: 40,
      estimateMaterials: () => ({ chest: 1 }),
      execute: async () => ({ success: false, message: "unreachable" }),
    },
    {},
  );
  await equipping.promise;
  t.mock.timers.tick(40);
  assert.match(await expired, /timed out/);
  doneEquip.resolve();
  // Give the old coroutine a turn, including any dynamic import of vec3.
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(placements, 0);
});

test("runSkill: hard watchdog frees the skill slot without resetting a newer movement owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const started = deferred();
  let goalsClearedAfterTakeover = 0;
  let digsStoppedAfterTakeover = 0;
  let takenOver = false;

  const { bot } = createMockBot({
    pathfinder: {
      setMovements: () => {},
      goto: () => Promise.resolve(),
      setGoal: (goal: unknown) => {
        if (takenOver && goal === null) goalsClearedAfterTakeover++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
    stopDigging: () => {
      if (takenOver) digsStoppedAfterTakeover++;
    },
  });

  const hungSkill: Skill = {
    name: "hung_skill_after_flee_takeover",
    description: "Hangs after a reactive flee takes over movement",
    params: {},
    timeoutMs: 250,
    estimateMaterials: () => ({}),
    execute: async () => {
      started.resolve();
      return await new Promise(() => {});
    },
  };

  const running = runSkill(bot, hungSkill, {});
  await started.promise;

  // Reactive flee claims pathfinder before the skill's 250ms watchdog expires.
  takenOver = true;
  bumpNavGeneration(bot);
  const fleeGen = getNavGeneration(bot);

  t.mock.timers.tick(250);
  const outcome = await running;
  assert.match(outcome, /timed out/);
  assert.equal(isSkillRunning(bot), false);
  assert.equal(getNavGeneration(bot), fleeGen, "expired skill watchdog must not bump a newer owner's navGeneration");
  assert.equal(goalsClearedAfterTakeover, 0, "expired skill watchdog must not clear the newer owner's pathfinder goal");
  assert.equal(digsStoppedAfterTakeover, 0, "expired skill watchdog must not stop the newer owner's dig");
});

for (const replacement of [false, true]) {
  test(`runSkill: watchdog ${replacement ? "leaves an independent walk alone" : "still owns cleanup after its own walk"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const beganWork = deferred();
    const { bot, getGoalsCleared, getDigsStopped } = createMockBot({ on: () => {}, removeListener: () => {} });
    const goal = { isEnd: () => false, heuristic: () => 0 };
    const skill: Skill = {
      name: "walk_then_hang",
      description: "Models a walk followed by work waiting on a server response",
      params: {},
      timeoutMs: 250,
      estimateMaterials: () => ({}),
      execute: async () => {
        await safeGoto(bot, goal);
        beganWork.resolve();
        return await new Promise(() => {});
      },
    };

    const running = runSkill(bot, skill, {});
    await beganWork.promise;
    if (replacement) await safeGoto(bot, goal);
    const clearBefore = getGoalsCleared();
    const stopsBefore = getDigsStopped();
    t.mock.timers.tick(250);
    assert.match(await running, /timed out/);
    assert.equal(getGoalsCleared() - clearBefore, replacement ? 0 : 1);
    assert.equal(getDigsStopped() - stopsBefore, replacement ? 0 : 1);
  });
}

test("qualification: registered skill uses its watchdog after its own walk", async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  let triggerOuter: (() => void) | undefined;
  t.mock.method(globalThis, "setTimeout", (fn: (...args: any[]) => void, ms: number, ...args: any[]) => {
    if (ms === 500) triggerOuter = () => fn(...args);
    return realSetTimeout(fn, ms, ...args);
  });
  const walked = deferred(),
    finish = deferred();
  const { bot, getGoalsCleared, getDigsStopped } = createMockBot({ on: () => {}, removeListener: () => {} });
  const goal = { isEnd: () => false, heuristic: () => 0 };
  const name = "qualified_nested_walk_timeout";
  registerGeneratedSkill({
    name,
    description: "nested test",
    params: {},
    timeoutMs: 500,
    estimateMaterials: () => ({}),
    execute: async () => {
      await safeGoto(bot, goal);
      walked.resolve();
      await finish.promise;
      return { success: true, message: "Done" };
    },
  });
  try {
    const a = executeAction(bot, name, {});
    await walked.promise;
    const prior = [getGoalsCleared(), getDigsStopped()];
    clearGeneratedSkills(); // Do not request refinement for a synthetic timeout.
    assert.ok(triggerOuter);
    triggerOuter();
    assert.match(await a, /timed out after 0.5s/);
    assert.deepEqual([getGoalsCleared() - prior[0], getDigsStopped() - prior[1]], [1, 1]);
  } finally {
    finish.resolve();
    clearGeneratedSkills();
  }
});

test("qualification: a completed material dig cannot let Phase 2 reclaim newer movement", async () => {
  const digging = deferred(),
    finish = deferred();
  const { bot, items } = createMockBot({
    findBlock: () => ({ name: "oak_log", position: new Vec3(4, 64, 0) }),
    dig: async () => {
      digging.resolve();
      await finish.promise;
      items.push({ name: "oak_log", count: 1 });
    },
  });
  let executeCalls = 0;
  const running = runSkill(
    bot,
    {
      name: "phase_transition_qual",
      description: "phase test",
      params: {},
      estimateMaterials: () => ({ oak_log: 1 }),
      execute: async () => {
        executeCalls++;
        return { success: true, message: "Built!" };
      },
    },
    {},
  );
  assert.equal(await Promise.race([digging.promise.then(() => "dig"), running]), "dig");
  bumpNavGeneration(bot);
  const generation = getNavGeneration(bot);
  finish.resolve();
  assert.match(await running, /interrupt|abort/i);
  assert.equal(executeCalls, 0);
  assert.equal(getNavGeneration(bot), generation);
});

test("gatherMaterials: stops retrying additional blocks and leaves a newer owner's goal/dig intact after takeover", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const walkStarted = deferred();
  let finishFirstGoto!: (err?: Error) => void;
  let takenOver = false;
  let gotoCallsAfterTakeover = 0;
  let setMovementsAfterTakeover = 0;
  let goalsClearedAfterTakeover = 0;

  const { bot } = createMockBot({
    findBlock: () => ({ name: "oak_log", position: new Vec3(6, 64, 0) }),
    pathfinder: {
      setMovements: () => {
        if (takenOver) setMovementsAfterTakeover++;
      },
      goto: () => {
        if (takenOver) {
          gotoCallsAfterTakeover++;
          return Promise.reject(new Error("Path was stopped"));
        }
        walkStarted.resolve();
        return new Promise<void>((_, reject) => {
          finishFirstGoto = (err?: Error) => reject(err ?? new Error("Path was stopped"));
        });
      },
      setGoal: (goal: unknown) => {
        if (takenOver && goal === null) goalsClearedAfterTakeover++;
      },
      stop: () => {},
      thinkTimeout: 5000,
    },
  });

  const running = runSkill(
    bot,
    {
      name: "gather_takeover_fence",
      description: "Needs two logs while flee takes over during first walk",
      params: {},
      estimateMaterials: () => ({ oak_log: 2 }),
      execute: async () => ({ success: true, message: "unreachable" }),
    },
    {},
  );

  await walkStarted.promise;
  // Reactive flee claims movement while safeGotoWithSignal's 15s timeout and 1s stallCheck are armed.
  takenOver = true;
  bumpNavGeneration(bot);
  const fleeGen = getNavGeneration(bot);

  // Advance timers past the 5s stall detector and 15s walk timeout before the old goto settles.
  t.mock.timers.tick(16_000);
  finishFirstGoto(new Error("Path was stopped"));

  const outcome = await running;
  assert.match(outcome, /interrupt/i);
  assert.equal(goalsClearedAfterTakeover, 0, "superseded safeGotoWithSignal must not clear the newer owner's goal");
  assert.equal(setMovementsAfterTakeover, 0, "superseded gatherMaterials must not overwrite movements on retry");
  assert.equal(gotoCallsAfterTakeover, 0, "superseded gatherMaterials must not launch retry walks after takeover");
  assert.equal(getNavGeneration(bot), fleeGen);
});

test("gatherMaterials: craftItem does not place a crafting table or walk after movement changes hands during equip", async () => {
  const equipping = deferred();
  const releaseEquip = deferred();
  let placementsAfterTakeover = 0;
  let takenOver = false;

  const { bot } = createMockBot({
    items: [
      { name: "crafting_table", count: 1 },
      { name: "oak_planks", count: 8 },
    ],
    equip: () => {
      equipping.resolve();
      return releaseEquip.promise;
    },
    blockAt: ({ y }: Vec3) => ({ name: y === 63 ? "stone" : "air" }),
    placeBlock: async () => {
      if (takenOver) placementsAfterTakeover++;
    },
  });

  const running = runSkill(
    bot,
    {
      name: "craft_takeover_fence",
      description: "Crafts chest when movement changes hands mid-equip",
      params: {},
      estimateMaterials: () => ({ chest: 1 }),
      execute: async () => ({ success: true, message: "unreachable" }),
    },
    {},
  );

  await equipping.promise;
  takenOver = true;
  bumpNavGeneration(bot);
  const fleeGen = getNavGeneration(bot);
  releaseEquip.resolve();

  const outcome = await running;
  assert.equal(placementsAfterTakeover, 0, "superseded craftItem must not place a crafting table after takeover");
  assert.match(outcome, /interrupt/i);
  assert.equal(getNavGeneration(bot), fleeGen);
});
