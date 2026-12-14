import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import mcDataLoader from "minecraft-data";
import { Vec3 } from "vec3";
import { bumpNavGeneration, captureNavigationScope, withNavigationScope } from "../bot/navigation.js";
import { shootArrowSkill } from "./shoot-arrow.js";
import { breedAnimalsSkill } from "./breed-animals.js";
import { harvestHoneySkill } from "./harvest-honey.js";

const mcRegistry = mcDataLoader("1.21.4");

function flatBlockAt(floorY: number) {
  return (p: Vec3) =>
    p.y < floorY
      ? { name: "stone", boundingBox: "block", position: p, shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) }
      : { name: "air", boundingBox: "empty", position: p, shapes: [], getProperties: () => ({}) };
}

function installFakeTimeouts() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realDateNow = Date.now;
  const baseDateMs = realDateNow();
  let nowMs = 0;
  let nextId = 1;
  const scheduled = new Map<number, { dueMs: number; delayMs: number; callback: () => void }>();

  Date.now = () => baseDateMs + nowMs;

  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    const id = nextId++;
    const d = Math.max(0, Number(delay) || 0);
    const bound = AsyncResource.bind(callback);
    scheduled.set(id, {
      dueMs: nowMs + d,
      delayMs: d,
      callback: () => bound(...args),
    });
    return { id, unref: () => ({ id }) } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: any) => {
    const id = typeof handle === "number" ? handle : handle?.id;
    if (typeof id === "number") scheduled.delete(id);
  }) as typeof clearTimeout;

  const tickNext = (maxStepMs: number) => {
    let earliestId: number | null;
    let earliestDue = Infinity;
    earliestId = null;
    for (const [id, entry] of scheduled) {
      if (entry.dueMs < earliestDue) {
        earliestDue = entry.dueMs;
        earliestId = id;
      }
    }
    if (earliestId === null || earliestDue > nowMs + maxStepMs) {
      nowMs += maxStepMs;
      return;
    }
    const entry = scheduled.get(earliestId)!;
    scheduled.delete(earliestId);
    nowMs = entry.dueMs;
    entry.callback();
  };

  return {
    now: () => nowMs,
    pendingCount: () => scheduled.size,
    hasLongTimer: (minDelayMs = 25_000) => [...scheduled.values()].some(({ delayMs }) => delayMs >= minDelayMs),
    drainUntil: async <T>(promise: Promise<T>, maxMs = 1_500_000, stepMs = 500): Promise<T> => {
      let settled = false;
      promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const limitMs = nowMs + maxMs;
      while (!settled && nowMs < limitMs) {
        for (let m = 0; m < 12 && !settled; m++) await Promise.resolve();
        if (settled) break;
        await new Promise<void>((r) => realSetTimeout(r, 0));
        if (settled) break;
        tickNext(stepMs);
      }
      if (!settled) throw new Error(`drainUntil exceeded ${maxMs}ms fake clock`);
      return await promise;
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      Date.now = realDateNow;
      scheduled.clear();
    },
  };
}

test("shoot_arrow reloads a crossbow across multi-shot pillager hunts and avoids a wasted post-hit reload on animals", async () => {
  const clock = installFakeTimeouts();
  try {
    const emitter = new EventEmitter();
    let arrows = 8;
    let crossbowLoaded = false;
    let holdStartMs: number | null = null;
    let loadCount = 0;
    let pillagerHits = 0;

    const pillager: any = {
      id: 99,
      name: "pillager",
      height: 1.95,
      isValid: true,
      position: new Vec3(210, 64, 200),
    };

    const bot: any = Object.assign(emitter, {
      username: "Blade",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(200, 64, 200), velocity: new Vec3(0, 0, 0), onGround: true },
      blockAt: flatBlockAt(64),
      inventory: {
        items: () => [{ name: "crossbow", count: 1 }, ...(arrows > 0 ? [{ name: "arrow", count: arrows }] : [])],
      },
      nearestEntity: (pred: (e: any) => boolean) => (pred(pillager) ? pillager : null),
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: () => {},
        stop: () => {},
        goto: async () => {},
      },
      equip: async () => {},
      lookAt: async () => {},
      setControlState: () => {},
      activateItem: () => {
        holdStartMs = clock.now();
      },
      deactivateItem: () => {
        if (holdStartMs === null) return;
        const heldMs = clock.now() - holdStartMs;
        holdStartMs = null;
        if (!crossbowLoaded && heldMs >= 1_200 && arrows > 0) {
          crossbowLoaded = true;
          loadCount++;
        } else if (crossbowLoaded && heldMs < 600) {
          crossbowLoaded = false;
          arrows--;
          pillagerHits++;
          if (pillagerHits >= 3) {
            pillager.isValid = false;
          }
          emitter.emit("entityHurt", { id: pillager.id });
        }
      },
    });

    const scope = captureNavigationScope(bot);
    const huntRes = await clock.drainUntil(
      withNavigationScope(scope, () =>
        shootArrowSkill.execute(bot, { prefer: "pillager" }, new AbortController().signal, () => {}),
      ),
    );
    assert.equal(huntRes.success, true, `expected 3-shot pillager kill, got: ${huntRes.message}`);
    assert.equal(pillagerHits, 3);
    assert.equal(loadCount, 3, "crossbow should load once per fired bolt with no extra post-kill reload");
    assert.equal(clock.pendingCount(), 0);

    // Single-shot animal plink should load once, fire once, and NOT reload after hitting.
    crossbowLoaded = false;
    loadCount = 0;
    const sheep: any = {
      id: 105,
      name: "sheep",
      height: 1.3,
      isValid: true,
      position: new Vec3(203, 64, 200),
    };
    bot.nearestEntity = (pred: (e: any) => boolean) => (pred(sheep) ? sheep : null);
    const origDeactivate = bot.deactivateItem;
    bot.deactivateItem = () => {
      if (holdStartMs !== null && crossbowLoaded && clock.now() - holdStartMs < 600) {
        crossbowLoaded = false;
        arrows--;
        holdStartMs = null;
        emitter.emit("entityHurt", { id: sheep.id });
        return;
      }
      origDeactivate();
    };

    const plinkRes = await clock.drainUntil(
      withNavigationScope(captureNavigationScope(bot), () =>
        shootArrowSkill.execute(bot, {}, new AbortController().signal, () => {}),
      ),
    );
    assert.equal(plinkRes.success, true);
    assert.equal(loadCount, 1, "should not reload crossbow after a single-hit animal shot succeeds");
    assert.equal(clock.pendingCount(), 0);
  } finally {
    clock.restore();
  }
});

test("shoot_arrow yields when movement changes hands mid-stalk without equipping or drawing a weapon", async () => {
  const clock = installFakeTimeouts();
  try {
    const emitter = new EventEmitter();
    let equippedAfterTakeover = 0;
    let activatedAfterTakeover = 0;
    let takeoverActive = false;

    const sheep: any = {
      id: 44,
      name: "sheep",
      height: 1.3,
      isValid: true,
      position: new Vec3(206, 64, 200),
    };

    const bot: any = Object.assign(emitter, {
      username: "Blade",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(200, 64, 200), velocity: new Vec3(0, 0, 0), onGround: true },
      blockAt: flatBlockAt(64),
      inventory: {
        items: () => [
          { name: "bow", count: 1 },
          { name: "arrow", count: 4 },
        ],
      },
      nearestEntity: (pred: (e: any) => boolean) => (pred(sheep) ? sheep : null),
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: (g: unknown) => {
          bot.pathfinder.goal = g;
        },
        stop: () => {},
        goto: async () => {
          bot.entity.position = new Vec3(203, 64, 200);
          takeoverActive = true;
          bumpNavGeneration(bot);
          throw new Error("GoalChanged");
        },
      },
      equip: async () => {
        if (takeoverActive) equippedAfterTakeover++;
      },
      lookAt: async () => {},
      setControlState: () => {},
      activateItem: () => {
        if (takeoverActive) activatedAfterTakeover++;
      },
      deactivateItem: () => {},
    });

    const scope = captureNavigationScope(bot);
    const res = await clock.drainUntil(
      withNavigationScope(scope, () => shootArrowSkill.execute(bot, {}, new AbortController().signal, () => {})),
    );
    assert.equal(res.success, false);
    assert.equal(equippedAfterTakeover, 0, "must not equip weapon over takeover owner");
    assert.equal(activatedAfterTakeover, 0, "must not draw bow over takeover owner");
    assert.equal(clock.pendingCount(), 0);
  } finally {
    clock.restore();
  }
});

for (const item of ["bow", "crossbow"]) {
  test(`shoot_arrow releases the held ${item} before a new owner starts using an item`, async () => {
    const clock = installFakeTimeouts();
    try {
      const sheep = { id: 123, name: "sheep", isValid: true, position: new Vec3(203, 64, 200) };
      let heldBy: "archery" | "new owner" | undefined;
      const releases: Array<typeof heldBy> = [];
      const bot: any = Object.assign(new EventEmitter(), {
        username: "Blade",
        version: "1.21.4",
        registry: mcRegistry,
        entity: { position: new Vec3(200, 64, 200), velocity: new Vec3(0, 0, 0), onGround: true },
        blockAt: flatBlockAt(64),
        inventory: {
          items: () => [
            { name: item, count: 1 },
            { name: "arrow", count: 4 },
          ],
        },
        nearestEntity: (pred: (e: unknown) => boolean) => (pred(sheep) ? sheep : null),
        pathfinder: { setMovements: () => {} },
        equip: async () => {},
        lookAt: async () => {},
        activateItem: () => {
          heldBy = "archery";
          setTimeout(() => {
            bumpNavGeneration(bot);
            heldBy = "new owner";
          }, 50);
        },
        deactivateItem: () => {
          releases.push(heldBy);
          heldBy = undefined;
        },
      });
      const result = await clock.drainUntil(
        withNavigationScope(captureNavigationScope(bot), () =>
          shootArrowSkill.execute(bot, {}, new AbortController().signal, () => {}),
        ),
      );
      assert.equal(result.success, false);
      assert.deepEqual(releases, ["archery"]);
      assert.equal(heldBy, "new owner");
      assert.equal(bot.listenerCount("entityHurt"), 0);
      assert.equal(clock.pendingCount(), 0);
    } finally {
      clock.restore();
    }
  });
}

test("breed_animals clears settled 30s stash timers and stops luring when navigation changes hands", async () => {
  const clock = installFakeTimeouts();
  try {
    let takeoverActive = false;
    let gotoCallsAfterTakeover = 0;
    let activateEntityAfterTakeover = 0;

    const cowA: any = { id: 1, name: "cow", isValid: true, position: new Vec3(298, 70, -314) };
    const cowB: any = { id: 2, name: "cow", isValid: true, position: new Vec3(304, 70, -314) };

    const bot: any = Object.assign(new EventEmitter(), {
      username: "Flora",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(286, 70, -314), velocity: new Vec3(0, 0, 0), onGround: true },
      blockAt: flatBlockAt(70),
      entities: { 1: cowA, 2: cowB },
      inventory: {
        items: () => [{ name: "wheat", count: 4 }],
      },
      findBlocks: () => [],
      findBlock: () => null,
      equip: async () => {},
      lookAt: async () => {},
      setControlState: () => {},
      activateEntity: async () => {
        if (takeoverActive) activateEntityAfterTakeover++;
      },
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: (g: unknown) => {
          bot.pathfinder.goal = g;
        },
        stop: () => {},
        goto: async (g: any) => {
          // Only trigger takeover once walkTo starts chasing cowA (x >= 295),
          // letting tryWithdraw's stash walks resolve cleanly first so we verify
          // both 30s tryWithdraw timer cleanup AND walkTo takeover fencing.
          const gx = g?.x ?? 0;
          if (gx < 295) {
            if (typeof g?.x === "number" && typeof g?.z === "number") {
              bot.entity.position = new Vec3(g.x, g.y ?? 70, g.z);
            }
            return;
          }
          if (takeoverActive) {
            gotoCallsAfterTakeover++;
            throw new Error("GoalChanged");
          }
          takeoverActive = true;
          bumpNavGeneration(bot);
          throw new Error("GoalChanged");
        },
      },
    });

    const scope = captureNavigationScope(bot);
    const res = await clock.drainUntil(
      withNavigationScope(scope, () => breedAnimalsSkill.execute(bot, {}, new AbortController().signal, () => {})),
    );
    assert.equal(res.success, false);
    assert.equal(takeoverActive, true, "walkTo should have reached cowA navigation before takeover fired");
    assert.equal(gotoCallsAfterTakeover, 0, "walkTo must not re-issue safeGoto after navigation takeover");
    assert.equal(activateEntityAfterTakeover, 0);
    assert.equal(
      clock.hasLongTimer(25_000),
      false,
      "30s tryWithdraw race timers must be cleared once withdraw settles",
    );
  } finally {
    clock.restore();
  }
});

test("harvest_honey imports standalone without circular TDZ, clears settled 40s/45s stash timers, and stops after takeover", async () => {
  assert.equal(harvestHoneySkill.name, "harvest_honey");
  const clock = installFakeTimeouts();
  try {
    let takeoverActive = false;
    let activatedAfterTakeover = 0;
    let equippedAfterTakeover = 0;

    const bot: any = Object.assign(new EventEmitter(), {
      username: "Flora",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(286, 70, -314), velocity: new Vec3(0, 0, 0), onGround: true },
      inventory: {
        items: () => [
          { name: "glass_bottle", count: 1 },
          { name: "coal", count: 1 },
        ],
      },
      findBlocks: () => [],
      findBlock: () => null,
      blockAt: (p: Vec3) => {
        if (p.x === 474 && p.y === 77 && p.z === -323) {
          return {
            name: "bee_nest",
            boundingBox: "block",
            position: p,
            getProperties: () => ({ honey_level: 5 }),
          };
        }
        if (p.x === 474 && p.y === 76 && p.z === -323) {
          return {
            name: "campfire",
            boundingBox: "block",
            position: p,
            getProperties: () => ({ lit: true }),
          };
        }
        return p.y < 77
          ? { name: "stone", boundingBox: "block", position: p, getProperties: () => ({}) }
          : { name: "air", boundingBox: "empty", position: p, getProperties: () => ({}) };
      },
      equip: async () => {
        if (takeoverActive) equippedAfterTakeover++;
      },
      lookAt: async () => {},
      setControlState: () => {},
      activateBlock: async () => {
        if (takeoverActive) activatedAfterTakeover++;
      },
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: (g: unknown) => {
          bot.pathfinder.goal = g;
        },
        stop: () => {},
        goto: async (g: any) => {
          // Let Phase A stash walks resolve so 40s timers settle, then fire
          // takeover on the Phase B march toward the bee nest (x >= 350).
          const gx = g?.x ?? 0;
          if (gx < 350) {
            if (typeof g?.x === "number" && typeof g?.z === "number") {
              bot.entity.position = new Vec3(g.x, g.y ?? 70, g.z);
            }
            return;
          }
          bot.entity.position = new Vec3(474, 77, -321);
          takeoverActive = true;
          bumpNavGeneration(bot);
          throw new Error("GoalChanged");
        },
      },
    });

    const scope = captureNavigationScope(bot);
    const res = await clock.drainUntil(
      withNavigationScope(scope, () => harvestHoneySkill.execute(bot, {}, new AbortController().signal, () => {})),
    );
    assert.equal(res.success, false);
    assert.equal(takeoverActive, true, "Phase B nest walk should have triggered takeover after Phase A stash withdraw");
    assert.equal(equippedAfterTakeover, 0, "must not equip bottle over takeover owner");
    assert.equal(activatedAfterTakeover, 0, "must not activate bee_nest after navigation takeover");
    assert.equal(clock.hasLongTimer(35_000), false, "40s/45s stash race timers must be cleared once withdraw settles");
  } finally {
    clock.restore();
  }
});
