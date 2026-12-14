import RegistryLoader from "prismarine-registry";
const mcRegistry = RegistryLoader("1.21.4");
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { bumpNavGeneration, captureNavigationScope, withNavigationScope } from "../bot/navigation.js";
import { brewPotionSkill } from "./brew-potion.js";
import { bucketFishSkill } from "./bucket-fish.js";
import { tameAnimalSkill } from "./tame-animal.js";

function withFastTimers<T>(fn: (activeLongTimers: Set<unknown>) => Promise<T>): Promise<T> {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeLongTimers = new Set<unknown>();
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const delay = ms ?? 0;
    const track = delay >= 1_000 && delay !== 5_000;
    const bound = AsyncResource.bind(cb);
    const handle: unknown = origSetTimeout(
      (...a: unknown[]) => {
        activeLongTimers.delete(handle);
        bound(...a);
      },
      delay >= 200 ? 5 : delay,
      ...args,
    );
    if (track) activeLongTimers.add(handle);
    return handle as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((h: Parameters<typeof clearTimeout>[0]) => {
    activeLongTimers.delete(h);
    return origClearTimeout(h);
  }) as typeof clearTimeout;

  return fn(activeLongTimers).finally(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });
}

test("bucket_fish releases held bucket before a takeover owner uses an item and never strands jump=true on exit", async () => {
  await withFastTimers(async () => {
    let heldBy: "bucket_fish" | "new_owner" | undefined;
    const deactivatedWhileHeldBy: Array<typeof heldBy> = [];
    const waterPos = new Vec3(2, 63, 0);

    const botTakeover: any = Object.assign(new EventEmitter(), {
      username: "Mason",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
      entities: {},
      controlState: {},
      inventory: {
        items: () => [{ name: "bucket", count: 1 }],
      },
      findBlock: () => ({ name: "water", position: waterPos, boundingBox: "empty" }),
      blockAt: (p: Vec3) =>
        p.y <= 63
          ? { name: "water", position: p, boundingBox: "empty" }
          : { name: "air", position: p, boundingBox: "empty" },
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: () => {},
        stop: () => {},
        goto: async () => {},
      },
      setControlState: (k: string, v: boolean) => {
        botTakeover.controlState[k] = v;
      },
      clearControlStates: () => {
        botTakeover.controlState = {};
      },
      equip: async () => {},
      lookAt: async () => {},
      activateItem: () => {
        heldBy = "bucket_fish";
        bumpNavGeneration(botTakeover);
        heldBy = "new_owner";
      },
      deactivateItem: () => {
        deactivatedWhileHeldBy.push(heldBy);
        heldBy = undefined;
      },
    });

    const res1 = await withNavigationScope(captureNavigationScope(botTakeover), () =>
      bucketFishSkill.execute(botTakeover, {}, new AbortController().signal, () => {}),
    );
    assert.equal(res1.success, false);
    assert.deepEqual(
      deactivatedWhileHeldBy,
      ["bucket_fish"],
      "bucket_fish must release its held bucket synchronously on takeover before the successor uses an item",
    );
    assert.equal(heldBy, "new_owner", "bucket_fish must not deactivate the successor owner's item after 600ms");

    // Second check: when standing in shallow water and all scoop swings miss, jump must NOT remain stuck true after exit.
    const salmon: any = { id: 77, name: "salmon", isValid: true, position: new Vec3(1.5, 63.5, 0.5) };
    const controls: Record<string, boolean> = {};
    const botMiss: any = Object.assign(new EventEmitter(), {
      username: "Mason",
      version: "1.21.4",
      registry: mcRegistry,
      entity: { position: new Vec3(0.5, 63.2, 0.5), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
      entities: { 77: salmon },
      controlState: controls,
      inventory: {
        items: () => [{ name: "water_bucket", count: 1 }],
      },
      blockAt: (p: Vec3) => {
        const fy = Math.floor(p.y);
        if (fy < 63) return { name: "stone", position: p, boundingBox: "block" };
        if (fy === 63) return { name: "water", position: p, boundingBox: "empty" };
        return { name: "air", position: p, boundingBox: "empty" };
      },
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: () => {},
        stop: () => {},
        goto: async () => {},
      },
      setControlState: (k: string, v: boolean) => {
        controls[k] = v;
      },
      clearControlStates: () => {
        for (const k of Object.keys(controls)) controls[k] = false;
      },
      equip: async () => {},
      lookAt: async () => {},
      activateEntityAt: async () => {},
      activateEntity: async () => {},
    });

    const res2 = await withNavigationScope(captureNavigationScope(botMiss), () =>
      bucketFishSkill.execute(botMiss, {}, new AbortController().signal, () => {}),
    );
    assert.equal(res2.success, false);
    assert.notEqual(controls.jump, true, "bucket_fish must not leave jump=true stuck after returning failure");
  });
});

test("bucket_fish dive releases sneak and forward synchronously on drown/flee takeover without clobbering successor jump", async () => {
  await withFastTimers(async () => {
    // Deep salmon 4 blocks under open water with no shore block within 4 blocks -> triggers surfaceSwimTo + dive!
    const salmon: any = { id: 88, name: "salmon", isValid: true, position: new Vec3(10.5, 59.5, 10.5) };
    const controls: Record<string, boolean> = {};
    let sneakReleasedAtTakeover = false;

    const bot: any = Object.assign(new EventEmitter(), {
      username: "Mason",
      version: "1.21.4",
      registry: mcRegistry,
      // Start already in water at the surface right above the salmon (flat <= 1.2) so surfaceSwimTo enters the dive!
      entity: { position: new Vec3(10.5, 63.0, 10.5), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: false },
      entities: { 88: salmon },
      controlState: controls,
      inventory: {
        items: () => [{ name: "water_bucket", count: 1 }],
      },
      blockAt: (p: Vec3) => {
        const fy = Math.floor(p.y);
        if (fy <= 57) return { name: "stone", position: p, boundingBox: "block" };
        if (fy <= 63) return { name: "water", position: p, boundingBox: "empty" };
        return { name: "air", position: p, boundingBox: "empty" };
      },
      pathfinder: {
        goal: null,
        setMovements: () => {},
        setGoal: (g: unknown) => {
          bot.pathfinder.goal = g;
        },
        stop: () => {},
        goto: async () => {},
      },
      setControlState: (k: string, v: boolean) => {
        controls[k] = v;
      },
      clearControlStates: () => {
        for (const k of Object.keys(controls)) controls[k] = false;
      },
      equip: async () => {},
      lookAt: async () => {
        if (controls.sneak === true) {
          // Drown-rescue / survival flee takes over mid-dive!
          bumpNavGeneration(bot);
          sneakReleasedAtTakeover = !Reflect.get(controls, "sneak");
          controls.jump = true;
          controls.forward = true;
          bot.pathfinder.goal = { escape: true };
        }
      },
      activateEntityAt: async () => {
        throw new Error("must not swing after takeover");
      },
      activateEntity: async () => {
        throw new Error("must not swing after takeover");
      },
    });

    const res = await withNavigationScope(captureNavigationScope(bot), () =>
      bucketFishSkill.execute(bot, {}, new AbortController().signal, () => {}),
    );
    assert.equal(res.success, false);
    assert.equal(
      sneakReleasedAtTakeover,
      true,
      "dive sneak must release synchronously when takeover bumps nav generation",
    );
    assert.equal(controls.jump, true, "must not clobber successor jump control");
    assert.equal(controls.forward, true, "must not clobber successor forward control");
    assert.deepEqual(bot.pathfinder.goal, { escape: true }, "must not wipe successor pathfinder goal");
  });
});

for (const replacement of [false, true]) {
  test(`brew_potion leaves the successor window alone on takeover (replacement: ${replacement})`, async () => {
    await withFastTimers(async (activeLongTimers) => {
      const chestPos = new Vec3(286, 70, -314); // near STASH_POS
      const standPos = new Vec3(287, 70, -314);
      const inv: Array<{ name: string; type: number; count: number; slot: number }> = [
        { name: "blaze_powder", type: 377, count: 1, slot: 36 },
        { name: "potion", type: 373, count: 1, slot: 37 },
      ];
      let closedWindowCount = 0;
      const successor = { id: 2 };

      const bot: any = Object.assign(new EventEmitter(), {
        username: "Flora",
        version: "1.21.4",
        entity: { position: new Vec3(286, 70, -314), velocity: new Vec3(0, 0, 0), onGround: true },
        registry: mcRegistry,
        lookAt: async () => {},
        inventory: {
          items: () => inv,
          emptySlotCount: () => 20,
        },
        findBlock: ({ matching }: { matching: (b: { name: string }) => boolean }) => {
          if (matching({ name: "brewing_stand" })) {
            return { name: "brewing_stand", position: standPos, boundingBox: "block" };
          }
          return null;
        },
        findBlocks: () => [chestPos],
        blockAt: (p: Vec3) => {
          if (p.equals(chestPos)) return { name: "chest", position: chestPos, boundingBox: "block" };
          if (p.equals(standPos)) return { name: "brewing_stand", position: standPos, boundingBox: "block" };
          return { name: "stone", position: p, boundingBox: "block" };
        },
        pathfinder: {
          goal: null,
          setMovements: () => {},
          setGoal: () => {},
          stop: () => {},
          goto: async () => {},
        },
        openContainer: async () => ({
          containerItems: () => [{ name: "sugar", type: 353, count: 2 }],
          withdraw: async (itemType: number, _meta: null, count: number) => {
            if (itemType === 353) {
              inv.push({ name: "sugar", type: 353, count, slot: 38 });
            }
          },
          close: () => {},
        }),
        openBlock: async () => {
          const slots: Array<{ name: string; count: number; slot: number } | null> = [null, null, null, null, null];
          return {
            slots,
            findInventoryItem: (id: number) => {
              const match = inv.find(
                (i) =>
                  (i.name === "blaze_powder" && id > 0) ||
                  i.type === id ||
                  (i.name === "sugar" && slots[4] && slots[0]) ||
                  (i.name === "potion" && slots[4] && !slots[0]),
              );
              return match ?? null;
            },
            close: () => {},
          };
        },
        moveSlotItem: async (srcSlot: number, dest: number) => {
          const item = inv.find((i) => i.slot === srcSlot);
          if (item && currentWin) {
            currentWin.slots[dest] = { name: item.name, count: 1, slot: dest };
            if (dest === 3) {
              // Once ingredient (sugar) is loaded, simulate survival takeover during the 35s brew wait!
              setTimeout(() => {
                bumpNavGeneration(bot);
                if (replacement) bot.currentWindow = successor;
              }, 2);
            }
          }
        },
        clickWindow: async () => {},
        closeWindow: () => {
          closedWindowCount++;
          bot.currentWindow = null;
        },
      });

      let currentWin: any = null;
      const origOpenBlock = bot.openBlock;
      bot.openBlock = async () => {
        currentWin = await origOpenBlock();
        bot.currentWindow = currentWin;
        // Match mcDataLoader("1.21.4") item IDs for blaze_powder, potion, sugar
        currentWin.findInventoryItem = (id: number) => {
          for (const it of inv) {
            if (destForItem(it.name, id)) return it;
          }
          return null;
        };
        return currentWin;
      };

      const mcData = (await import("minecraft-data")).default("1.21.4");
      function destForItem(name: string, id: number): boolean {
        return mcData.itemsByName[name]?.id === id;
      }

      const res = await withNavigationScope(captureNavigationScope(bot), () =>
        brewPotionSkill.execute(bot, {}, new AbortController().signal, () => {}),
      );
      assert.equal(
        inv.some((i) => i.name === "sugar"),
        true,
        "brew_potion must withdraw banked sugar from the stash when sugar_cane is absent",
      );
      assert.equal(
        res.success,
        false,
        "brew_potion must yield on takeover instead of claiming failure/success after 35s",
      );
      assert.match(res.message, /movement changed hands/i);
      assert.equal(closedWindowCount, replacement ? 0 : 1, "close only the original window");
      assert.equal(bot.currentWindow, replacement ? successor : null);
      assert.equal(activeLongTimers.size, 0, "1s brew wait timer must be cleared on takeover");
    });
  });
}

for (const replacement of [false, true]) {
  test(`tame_animal only dismounts its own target on takeover (replacement: ${replacement})`, async () => {
    await withFastTimers(async (activeLongTimers) => {
      const horse1: any = { id: 51, name: "horse", isValid: true, position: new Vec3(8, 64, 0) };
      let mountCalls1 = 0;

      const botApproachTakeover: any = Object.assign(new EventEmitter(), {
        username: "Atlas",
        version: "1.21.4",
        registry: mcRegistry,
        entity: { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true },
        vehicle: null,
        inventory: { items: () => [] },
        blockAt: (p: Vec3) => ({ name: "stone", position: p, boundingBox: "block" }),
        nearestEntity: () => horse1,
        unequip: async () => {},
        pathfinder: {
          goal: null,
          setMovements: () => {},
          setGoal: () => {},
          stop: () => {},
          goto: async () => {
            // Survival flee takes over during approach!
            bumpNavGeneration(botApproachTakeover);
          },
        },
        mount: () => {
          mountCalls1++;
        },
        dismount: () => {},
      });

      const res1 = await withNavigationScope(captureNavigationScope(botApproachTakeover), () =>
        tameAnimalSkill.execute(botApproachTakeover, {}, new AbortController().signal, () => {}),
      );
      assert.equal(res1.success, false);
      assert.equal(mountCalls1, 0, "tame_animal must not mount after losing navigation ownership during approach");

      // Second check: takeover occurs 2ms after mounting during the 6,000ms saddle check -> dismount immediately and clear timers!
      const horse2: any = { id: 52, name: "horse", isValid: true, position: new Vec3(1, 64, 0) };
      let dismountCalls2 = 0;
      const successorHorse = { ...horse2, id: 53 };
      const botSaddleTakeover: any = Object.assign(new EventEmitter(), {
        username: "Atlas",
        version: "1.21.4",
        registry: mcRegistry,
        entity: { position: new Vec3(1, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true },
        vehicle: null,
        inventory: { items: () => [] },
        blockAt: (p: Vec3) => ({ name: "stone", position: p, boundingBox: "block" }),
        nearestEntity: () => horse2,
        unequip: async () => {},
        pathfinder: {
          goal: null,
          setMovements: () => {},
          setGoal: () => {},
          stop: () => {},
          goto: async () => {},
        },
        mount: () => {
          botSaddleTakeover.vehicle = horse2;
          setTimeout(() => {
            bumpNavGeneration(botSaddleTakeover);
            if (replacement) botSaddleTakeover.vehicle = successorHorse;
          }, 1);
        },
        dismount: () => {
          dismountCalls2++;
          botSaddleTakeover.vehicle = null;
        },
      });

      const res2 = await withNavigationScope(captureNavigationScope(botSaddleTakeover), () =>
        tameAnimalSkill.execute(botSaddleTakeover, {}, new AbortController().signal, () => {}),
      );
      assert.equal(res2.success, false);
      assert.equal(dismountCalls2, replacement ? 0 : 1, "only dismount the horse this skill mounted");
      assert.equal(botSaddleTakeover.vehicle, replacement ? successorHorse : null);
      assert.equal(activeLongTimers.size, 0, "6s saddle wait timer must be cleared immediately on takeover");
    });
  });
}
