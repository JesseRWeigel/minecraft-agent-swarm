import { test } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { forgetChest, snapshotChest } from "./stash-ledger.js";
import { depositStash, withdrawStash, type StashDepositObservation } from "./stash.js";

test("stash deposits report only agreeing inventory and chest observations", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pos = new Vec3(0, 64, 0);
  const chest = { position: pos, name: "chest" };
  const mineral = { type: 1, name: "diamond", count: 3 };
  const bread = { type: 2, name: "bread", count: 6 };
  async function run(transfer: "exact" | "unchanged" | "unmatched" | "rejected", fallback: boolean) {
    const observed: StashDepositObservation[] = [];
    const inChest = { ...mineral, count: 1 };
    let held = { ...mineral };
    let called = 0;
    const bot = {
      entity: { position: pos },
      username: "DepositFixture",
      food: 20,
      inventory: { items: () => (held.count ? [held, bread] : [bread]), emptySlotCount: () => 4 },
      findBlock: () => chest,
      findBlocks: () => (fallback ? [] : [pos]),
      blockAt: (at: Vec3) => (at.equals(pos) && !fallback ? chest : { name: "air", boundingBox: "empty" }),
      openContainer: async () => ({
        containerItems: () => [inChest],
        inventoryStart: 27,
        deposit: async (type: number, _metadata: unknown, count: number) => {
          assert.equal(type, 1);
          assert.equal(count, 3);
          called += 1;
          if (transfer !== "unchanged") inChest.count += count;
          if (transfer === "exact" || transfer === "rejected") held = { ...held, count: held.count - count };
          if (transfer === "rejected") throw new Error("transfer rejected");
        },
        close() {},
      }),
      pathfinder: { goto: async () => {}, setGoal: () => {} },
      on() {},
      off() {},
      removeListener() {},
    };
    const result = await depositStash(bot as any, pos, [], 0, undefined, undefined, undefined, (e) => {
      observed.push(e);
    });
    assert.equal(called, 1, result);
    const peer = {
      ...bot,
      username: "WithdrawalFixture",
      findBlocks: () => [pos],
      blockAt: (at: Vec3) => (at.equals(pos) ? chest : { name: "air", boundingBox: "empty" }),
      openContainer: async () => ({
        containerItems: () => [inChest],
        inventoryStart: 27,
        withdraw: async (_type: number, _metadata: unknown, count: number) => {
          inChest.count -= count;
        },
        close() {},
      }),
    };
    return { observed, result, peer };
  }
  for (const fallback of [false, true]) {
    const exact = await run("exact", fallback);
    assert.match(exact.result, /banked 3|deposited 3/i);
    const [observation] = exact.observed;
    assert.equal(observation.isCurrent(), true);
    assert.equal(observation.isCurrent(observation.observedAtMs - 1), false);
    assert.equal(observation.isCurrent(observation.observedAtMs + 120_000), false);
    // A new revision with the exact same quantity still expires the evidence.
    snapshotChest(pos, [{ name: "diamond", count: 4 }]);
    assert.equal(observation.isCurrent(), false);
    const removed = await run("exact", fallback);
    assert.equal(removed.observed[0].isCurrent(), true);
    forgetChest(pos);
    assert.equal(removed.observed[0].isCurrent(), false);
    const available = await run("exact", fallback);
    assert.equal(available.observed[0].isCurrent(), true);
    await withdrawStash(available.peer as any, pos, "diamond", 2);
    assert.equal(available.observed[0].isCurrent(), false);
    assert.deepEqual(
      exact.observed.map(({ chest, item, count, observedAtMs }) => ({
        chest,
        item,
        count,
        timed: Number.isSafeInteger(observedAtMs) && observedAtMs > 0,
      })),
      [{ chest: { x: 0, y: 64, z: 0 }, item: "diamond", count: 3, timed: true }],
    );
  }
  for (const transfer of ["unchanged", "unmatched", "rejected"] as const) {
    assert.deepEqual((await run(transfer, false)).observed, []);
  }
});
