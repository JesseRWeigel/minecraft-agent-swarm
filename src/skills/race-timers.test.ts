import { test } from "node:test";
import assert from "node:assert/strict";
import mcDataLoader from "minecraft-data";
import { Vec3 } from "vec3";
import { lightAreaSkill } from "./light-area.js";
import { stripMineSkill } from "./strip-mine.js";
import { withdrawStash } from "./stash.js";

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
    hasLongTimer: () => [...scheduled.values()].some(({ dueMs }) => dueMs - nowMs >= 59_000),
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
    flushAsync: () => new Promise<void>((r) => realSetTimeout(r, 0)),
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      scheduled.clear();
    },
  };
}

test("light_area clears settled walk and placement timers so an early torch walk never cancels a later walk", async () => {
  const clock = installFakeTimeouts();
  try {
    const torchStack = { name: "torch", count: 2 };
    const allowedSpots = new Set(["5,64,0", "10,64,0"]);
    let activeWalkReject: ((err: Error) => void) | null = null;
    let setGoalNullCalls = 0;
    let walkCount = 0;
    let placed = 0;

    const bot: any = {
      version: "1.21.4",
      registry: mcRegistry,
      username: "Mason",
      entity: { position: new Vec3(0, 64, 0) },
      inventory: {
        items: () => (torchStack.count > 0 ? [torchStack] : []),
      },
      blockAt: (p: Vec3) => {
        const aboveKey = `${p.x},${p.y + 1},${p.z}`;
        if (p.y === 63 && allowedSpots.has(aboveKey)) return { name: "stone", position: p };
        if (p.y === 64 && allowedSpots.has(`${p.x},${p.y},${p.z}`)) return { name: "air", position: p };
        return { name: "air", position: p };
      },
      equip: async () => {},
      lookAt: async () => {},
      placeBlock: async () => {
        placed++;
        torchStack.count--;
      },
      pathfinder: {
        setMovements: () => {},
        setGoal: (goal: unknown) => {
          if (goal === null) {
            setGoalNullCalls++;
            if (activeWalkReject) {
              const rej = activeWalkReject;
              activeWalkReject = null;
              rej(new Error("The goal was changed"));
            }
          }
        },
        goto: (goal: { x: number; y: number; z: number }) => {
          walkCount++;
          const durationMs = walkCount === 1 ? 1_000 : 7_500;
          return new Promise<void>((resolve, reject) => {
            activeWalkReject = reject;
            setTimeout(() => {
              activeWalkReject = null;
              bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
              resolve();
            }, durationMs);
          });
        },
      },
    };

    const result = await clock.drainUntil(
      lightAreaSkill.execute(bot, {}, new AbortController().signal, () => {}),
      20_000,
    );

    assert.equal(setGoalNullCalls, 0, "settled first torch walk timer must not reset goal during second walk");
    assert.equal(placed, 2);
    assert.equal(result.success, true);
    assert.equal(clock.pendingCount(), 0, "light_area must clear all walk and placement timers");
  } finally {
    clock.restore();
  }
});

test("strip_mine clears settled descent and dig timers when pathfinder succeeds", () => checkStripMineTimers(false));
test("strip_mine clears the rejected descent timer before fallback", () => checkStripMineTimers(true));

async function checkStripMineTimers(descentRejects: boolean) {
  const clock = installFakeTimeouts();
  try {
    // Cover both possible X-axis headings (+X or -X) chosen by strip_mine's tiebreak.
    const blocks = new Map<string, any>();
    const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
    for (const sign of [1, -1]) {
      for (let step = 0; step <= 6; step++) {
        const x = 500 + sign * step;
        blocks.set(key(x, 14, 500), { name: "stone", boundingBox: "block", position: new Vec3(x, 14, 500) });
      }
      blocks.set(key(500 + sign * 1, 15, 500), {
        name: "stone",
        boundingBox: "block",
        position: new Vec3(500 + sign * 1, 15, 500),
      });
      blocks.set(key(500 + sign * 2, 15, 500), {
        name: "stone",
        boundingBox: "block",
        position: new Vec3(500 + sign * 2, 15, 500),
      });
      blocks.set(key(500 + sign * 3, 15, 500), {
        name: "stone",
        boundingBox: "block",
        position: new Vec3(500 + sign * 3, 15, 500),
      });
      blocks.set(key(500 + sign * 4, 15, 500), {
        name: "bedrock",
        boundingBox: "block",
        position: new Vec3(500 + sign * 4, 15, 500),
      });
    }

    let activeDigReject: ((err: Error) => void) | null = null;
    let activeWalkReject: ((err: Error) => void) | null = null;
    let stopDiggingCalls = 0;
    let setGoalNullCalls = 0;
    let fellBack = false;
    let staleTimerInFallback = false;

    const bot: any = {
      version: "1.21.4",
      registry: mcRegistry,
      username: "Forge",
      entity: { position: new Vec3(500, 30, 500), yaw: -Math.PI / 2, isInWater: false, onGround: true },
      entities: {},
      inventory: {
        items: () => [
          { name: "iron_pickaxe", count: 1, durabilityUsed: 0 },
          { name: "iron_pickaxe", count: 1, durabilityUsed: 0 },
          { name: "diamond", count: 3 },
        ],
        emptySlotCount: () => 30,
      },
      blockAt: (p: Vec3) => {
        if (descentRejects && !fellBack && p.equals(new Vec3(500, 30, 500))) {
          fellBack = true;
          staleTimerInFallback = clock.hasLongTimer();
          // End the synthetic descent at the expected depth without modeling shaft physics.
          bot.entity.position = new Vec3(500, 15, 500);
        }
        return (
          blocks.get(key(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) ?? {
            name: "air",
            boundingBox: "empty",
            position: p,
          }
        );
      },
      findBlocks: () => [],
      findBlock: () => null,
      equip: async () => {},
      getControlState: () => false,
      setControlState: () => {},
      stopDigging: () => {
        stopDiggingCalls++;
        if (activeDigReject) {
          const rej = activeDigReject;
          activeDigReject = null;
          rej(new Error("Digging aborted"));
        }
      },
      dig: (b: any) => {
        // Step 0 (|dx|===1) digs in 500ms; Step 2 (|dx|===3) digs for 8_000ms across
        // Step 0's original 12_000ms digSafe deadline.
        const durationMs = Math.abs(b.position.x - 500) === 3 ? 8_000 : 500;
        return new Promise<void>((resolve, reject) => {
          activeDigReject = reject;
          setTimeout(() => {
            activeDigReject = null;
            blocks.delete(key(b.position.x, b.position.y, b.position.z));
            resolve();
          }, durationMs);
        });
      },
      pathfinder: {
        setMovements: () => {},
        stop: () => {},
        setGoal: (goal: unknown) => {
          if (goal === null) {
            setGoalNullCalls++;
            if (activeWalkReject) {
              const rej = activeWalkReject;
              activeWalkReject = null;
              rej(new Error("The goal was changed"));
            }
          }
        },
        goto: (goal: any) => {
          if (typeof goal.y === "number" && goal.x === undefined) {
            // GoalY(15) descent settles at 500ms; its 60s timeout must be cleared.
            return new Promise<void>((resolve, reject) => {
              activeWalkReject = reject;
              setTimeout(() => {
                activeWalkReject = null;
                if (descentRejects) return reject(new Error("No path"));
                bot.entity.position = new Vec3(500, goal.y, 500);
                resolve();
              }, 500);
            });
          }
          return new Promise<void>((resolve, reject) => {
            activeWalkReject = reject;
            setTimeout(() => {
              activeWalkReject = null;
              bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
              resolve();
            }, 5_000);
          });
        },
      },
    };

    const result = await clock.drainUntil(
      stripMineSkill.execute(bot, {}, new AbortController().signal, () => {}),
      60_000,
    );

    assert.equal(stopDiggingCalls, 0, "settled earlier digSafe timers must not abort later tunnel digs");
    assert.equal(
      setGoalNullCalls,
      descentRejects ? 1 : 0,
      "settled GoalY descent timer must not clear tunnel pathfinder goals",
    );
    assert.equal(fellBack, descentRejects);
    assert.equal(staleTimerInFallback, false, "rejected descent must clear its timer before entering fallback");
    assert.match(result.message, /Hit bedrock at step 3! Mined 3 blocks\./);
    assert.equal(clock.pendingCount(), 0, "strip_mine must leave no pending timeout handles after settling");

    // Advance past the 60s GoalY descent window after completion to verify it was cleared.
    clock.tick(60_000);
    assert.equal(setGoalNullCalls, descentRejects ? 1 : 0);
  } finally {
    clock.restore();
  }
}

test("withdrawStash clears timers without letting an expired open close a live request", async () => {
  const spot = new Vec3(0, 64, 0);
  const chestBlock = { position: spot, name: "chest", getProperties: () => ({ type: "single" }) };
  const diamond = { type: 1, name: "diamond", count: 2 };

  // 1. Real-timer check: fast openContainer leaves zero 10s Timeout handles behind.
  const fastBot: any = {
    version: "1.21.4",
    registry: mcRegistry,
    entity: { position: spot, onGround: true },
    username: "Mason",
    food: 20,
    inventory: { items: () => [], emptySlotCount: () => 10 },
    findBlock: () => chestBlock,
    findBlocks: () => [spot],
    blockAt: (other: Vec3) =>
      other.equals(spot) ? chestBlock : { name: "air", boundingBox: "empty", position: other },
    openContainer: async () => ({
      containerItems: () => [diamond],
      inventoryStart: 27,
      withdraw: async () => {},
      close: () => {},
    }),
    pathfinder: { goto: async () => {}, setGoal: () => {}, setMovements: () => {} },
    on() {},
    off() {},
    removeListener() {},
  };

  const activeTimeouts = () => (process as any).getActiveResourcesInfo().filter((r: string) => r === "Timeout").length;
  const before = activeTimeouts();
  await withdrawStash(fastBot, spot, "diamond", 2);
  const after = activeTimeouts();
  assert.ok(after <= before, `withdrawStash leaked ${after - before} openContainerTimed timer(s)`);

  // 2. A timed-out listener and a new listener can receive the same windowOpen event.
  const clock = installFakeTimeouts();
  try {
    const lateResolvers: Array<(container: any) => void> = [];
    let closeCalls = 0;
    let withdrawn = 0;

    const slowBot: any = {
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: spot, onGround: true },
      username: "Mason",
      food: 20,
      inventory: { items: () => [], emptySlotCount: () => 10 },
      findBlock: () => chestBlock,
      findBlocks: () => [spot],
      blockAt: (other: Vec3) =>
        other.equals(spot) ? chestBlock : { name: "air", boundingBox: "empty", position: other },
      openContainer: () =>
        new Promise((resolve) => {
          lateResolvers.push(resolve);
        }),
      pathfinder: { goto: async () => {}, setGoal: () => {}, setMovements: () => {} },
      on() {},
      off() {},
      removeListener() {},
    };

    const waitForOpen = async (previous: number) => {
      for (let attempt = 0; lateResolvers.length <= previous && attempt < 100; attempt++) {
        await clock.flushAsync();
        if (lateResolvers.length <= previous) clock.tick(50);
      }
      assert.ok(lateResolvers.length > previous, "stash request must reach openContainer");
    };
    const slowPromise = withdrawStash(slowBot, spot, "diamond", 2);
    await waitForOpen(0);
    // Simulate bot entity disappearing mid-open before the 10s timeout fires.
    slowBot.entity = undefined;
    const msg = await clock.drainUntil(slowPromise, 35_000);
    assert.equal(typeof msg, "string");
    assert.equal(clock.pendingCount(), 0);

    const expired = [...lateResolvers];
    slowBot.entity = { position: spot, onGround: true };
    const current = withdrawStash(slowBot, spot, "diamond", 2);
    await waitForOpen(expired.length);
    const window = {
      containerItems: () => [diamond],
      inventoryStart: 27,
      withdraw: async () => {
        if (closeCalls) throw new Error("Another request closed this window");
        withdrawn++;
      },
      close: () => {
        closeCalls++;
      },
    };
    for (const resolve of lateResolvers) resolve(window);
    await clock.drainUntil(current);
    assert.equal(withdrawn, 1, "the live request can use its shared window");
    assert.equal(closeCalls, 1, "only the live request may close the shared window");
    assert.equal(clock.pendingCount(), 0);
  } finally {
    clock.restore();
  }
});
