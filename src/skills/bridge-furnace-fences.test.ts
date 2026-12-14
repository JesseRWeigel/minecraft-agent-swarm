import mcDataLoader from "minecraft-data";
import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { Vec3 } from "vec3";
import { bumpNavGeneration, captureNavigationScope, withNavigationScope } from "../bot/navigation.js";
import { buildBridgeSkill, isSolidBridgeSupport } from "./build-bridge.js";
import { bakePotatoes } from "./bake-potatoes.js";
import { smeltOresSkill } from "./smelt-ores.js";

test("isSolidBridgeSupport rejects cave_air, flowing fluids, bubble columns, and aquatic plants", () => {
  for (const gap of [
    "air",
    "cave_air",
    "void_air",
    "water",
    "flowing_water",
    "lava",
    "flowing_lava",
    "bubble_column",
    "kelp",
    "kelp_plant",
    "seagrass",
    "tall_seagrass",
  ]) {
    assert.equal(isSolidBridgeSupport({ name: gap }), false, `${gap} must not be treated as solid bridge support`);
  }
  assert.equal(isSolidBridgeSupport({ name: "cobblestone", boundingBox: "block" }), true);
  assert.equal(isSolidBridgeSupport({ name: "oak_planks" }), true);
  assert.equal(isSolidBridgeSupport({ name: "torch", boundingBox: "empty" }), false);
});

test("build_bridge places blocks over cave_air and flowing_lava and releases sneak synchronously on takeover without clobbering successor forward", async () => {
  const world = new Map<string, { name: string; position: Vec3; boundingBox: string }>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  // Solid starting ledge at (0, 63, 0); ravine cave_air at (0, 63, 1), flowing_lava at (0, 63, 2).
  world.set(key(0, 63, 0), { name: "stone", position: new Vec3(0, 63, 0), boundingBox: "block" });
  world.set(key(0, 63, 1), { name: "cave_air", position: new Vec3(0, 63, 1), boundingBox: "empty" });
  world.set(key(0, 63, 2), { name: "flowing_lava", position: new Vec3(0, 63, 2), boundingBox: "empty" });

  const controls = new Map<string, boolean>();
  let placedBlocks = 0;
  let releasedSneakAtTakeover = true;

  const bot: any = {
    username: "Mason",
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0 }, // yaw=0 faces +z (south)
    inventory: {
      items: () => [{ name: "cobblestone", count: 10 }],
    },
    blockAt: (p: Vec3) =>
      world.get(key(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) ?? {
        name: "air",
        position: p,
        boundingBox: "empty",
      },
    setControlState: (k: string, v: boolean) => {
      controls.set(k, v);
    },
    equip: async () => {},
    lookAt: async () => {},
    placeBlock: async (refBlock: { position: Vec3 }, face: Vec3) => {
      placedBlocks++;
      const target = refBlock.position.offset(face.x, face.y, face.z);
      world.set(key(target.x, target.y, target.z), {
        name: "cobblestone",
        position: target,
        boundingBox: "block",
      });
    },
    waitForTicks: async (ticks: number) => {
      if (ticks === 5) {
        if (placedBlocks === 1) {
          bot.entity.position = bot.entity.position.offset(0, 0, 1);
        } else if (placedBlocks === 2) {
          // Reactive survival flee takes over mid-step!
          bumpNavGeneration(bot);
          releasedSneakAtTakeover = controls.get("sneak") === false;
          // Successor owner holds forward to flee.
          controls.set("forward", true);
        }
      }
    },
  };

  const scope = captureNavigationScope(bot);
  const res = await withNavigationScope(scope, () =>
    buildBridgeSkill.execute(bot, {}, new AbortController().signal, () => {}),
  );

  assert.equal(placedBlocks, 2, "must bridge over both cave_air and flowing_lava");
  assert.equal(releasedSneakAtTakeover, true, "sneak must release synchronously at takeover");
  assert.equal(controls.get("forward"), true, "build_bridge cleanup must not clobber the takeover owner's forward key");
  assert.match(res.message, /movement changed hands/);
});

test("smelt_ores banks full inventory BEFORE opening the furnace and closes the furnace window if putInput fails or takeover occurs", async () => {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<any>();
  globalThis.setTimeout = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const bound = AsyncResource.bind(cb);
    const h: any = origSetTimeout(
      (...a: any[]) => {
        activeTimers.delete(h);
        bound(...a);
      },
      ms && ms >= 1000 ? 5 : ms,
      ...args,
    );
    if ((ms ?? 0) >= 9_000) activeTimers.add(h);
    return h;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((h: any) => {
    activeTimers.delete(h);
    return origClearTimeout(h);
  }) as typeof clearTimeout;

  try {
    const events: string[] = [];
    let emptySlots = 0;
    let furnaceOpen = false;
    let furnaceClosedCount = 0;
    const furnacePos = new Vec3(2, 64, 0);
    const stashPos = { x: 18, y: 64, z: 0 };

    const bot: any = {
      username: "Forge",
      version: "1.21.4",
      entity: { position: new Vec3(2, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true },
      registry: mcDataLoader("1.21.4"),
      inventory: {
        emptySlotCount: () => emptySlots,
        items: () => [
          { name: "raw_iron", type: 1, count: 2 },
          { name: "coal", type: 2, count: 2 },
        ],
      },
      blockAt: (p: Vec3) =>
        p.x === 18 && p.y === 64 && p.z === 0
          ? { name: "chest", position: p, boundingBox: "block" }
          : p.y < 64
            ? { name: "stone", position: p, boundingBox: "block" }
            : { name: "air", position: p, boundingBox: "empty" },
      findBlock: ({ maxDistance }: { maxDistance: number }) =>
        bot.entity.position.distanceTo(furnacePos) <= maxDistance ? { name: "furnace", position: furnacePos } : null,
      findBlocks: () => [new Vec3(18, 64, 0)],
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: (g: any) => {
          bot.pathfinder.goal = g;
        },
        stop: () => {},
        goto: async (goal: any) => {
          bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
          events.push(`goto:${goal.x}`);
        },
      },
      openContainer: async () => {
        events.push("openChest");
        if (furnaceOpen) {
          // Server invalidates any open furnace when opening a chest!
          furnaceOpen = false;
          events.push("serverInvalidatedFurnace");
        }
        emptySlots = 6;
        return {
          containerItems: () => [],
          deposit: async () => {},
          close: () => {
            events.push("closeChest");
          },
        };
      },
      openFurnace: async () => {
        assert.ok(
          bot.entity.position.distanceTo(furnacePos) <= 4.5,
          "must walk back within reach of the furnace before calling openFurnace",
        );
        events.push("openFurnace");
        furnaceOpen = true;
        let outCount = 0;
        return {
          inputItem: () => null,
          fuelItem: () => null,
          outputItem: () => (outCount > 0 ? { name: "iron_ingot", count: outCount } : null),
          putFuel: async () => {
            assert.equal(furnaceOpen, true, "furnace window must still be live during putFuel");
            events.push("putFuel");
          },
          putInput: async (_t: number, _m: null, count: number) => {
            assert.equal(furnaceOpen, true, "furnace window must still be live during putInput");
            outCount = count;
            events.push("putInput");
          },
          takeOutput: async () => {
            outCount = 0;
          },
          takeInput: async () => {},
          takeFuel: async () => {},
          close: () => {
            furnaceOpen = false;
            furnaceClosedCount++;
            events.push("closeFurnace");
          },
        };
      },
      on: () => {},
      removeListener: () => {},
    };

    const scope = captureNavigationScope(bot);
    const res = await withNavigationScope(scope, () =>
      smeltOresSkill.execute(bot, { stashPos }, new AbortController().signal, () => {}),
    );

    assert.equal(res.success, true);
    assert.equal(events.includes("serverInvalidatedFurnace"), false, "chest banking must happen before openFurnace");
    assert.ok(furnaceClosedCount >= 1, "furnace must be closed on completion");
    assert.equal(activeTimers.size, 0, "settled openFurnace timers must be cleared");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("bakePotatoes caps input to fuel burn capacity, clears openFurnace timer, and closes furnace immediately on takeover", async () => {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<any>();
  globalThis.setTimeout = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const bound = AsyncResource.bind(cb);
    const h: any = origSetTimeout(
      (...a: any[]) => {
        activeTimers.delete(h);
        bound(...a);
      },
      ms && ms >= 1000 ? 5 : ms,
      ...args,
    );
    if ((ms ?? 0) >= 9_000) activeTimers.add(h);
    return h;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((h: any) => {
    activeTimers.delete(h);
    return origClearTimeout(h);
  }) as typeof clearTimeout;

  try {
    let putInputCount = 0;
    let closed = 0;
    const furnacePos = new Vec3(1, 64, 0);
    const bot: any = {
      username: "Flora",
      entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true },
      registry: { items: { 10: { stackSize: 64 }, 11: { stackSize: 64 } } },
      inventory: {
        // 16 potatoes but only 1 coal (burns 8 items max)
        items: () => [
          { name: "potato", type: 10, count: 16 },
          { name: "coal", type: 11, count: 1 },
        ],
      },
      blockAt: (p: Vec3) => ({ name: "stone", position: p, boundingBox: "block" }),
      findBlock: () => ({ name: "furnace", position: furnacePos }),
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: () => {},
        stop: () => {},
        goto: async () => {
          bot.entity.position = new Vec3(1, 64, 1);
        },
      },
      openFurnace: async () => ({
        inputItem: () => null,
        fuelItem: () => null,
        outputItem: () => null,
        putFuel: async () => {},
        putInput: async (_t: number, _m: null, count: number) => {
          putInputCount = count;
          // Survival takeover right as smelting begins
          bumpNavGeneration(bot);
        },
        takeOutput: async () => {},
        takeInput: async () => {},
        takeFuel: async () => {},
        close: () => {
          closed++;
        },
      }),
      on: () => {},
      removeListener: () => {},
    };

    const scope = captureNavigationScope(bot);
    const baked = await withNavigationScope(scope, () => bakePotatoes(bot, 16));
    assert.equal(putInputCount, 8, "1 coal must cap the potato batch to 8 instead of stranding 8 unburnable potatoes");
    assert.equal(baked, 0);
    assert.equal(closed, 1, "furnace window must be closed immediately when yielding on takeover");
    assert.equal(activeTimers.size, 0, "openFurnace race timer must be cleared");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
