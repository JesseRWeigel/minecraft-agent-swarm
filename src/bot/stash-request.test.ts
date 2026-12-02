import { test } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { executeAction } from "./actions.js";
import { getCoordinationSnapshot } from "./bulletin.js";

test("withdraw_stash only advertises an observed shortfall and clears on fulfillment", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spot = new Vec3(0, 64, 0);
  let opens = 0;
  let held: any[] = [];
  const diamond = { type: 1, name: "diamond", count: 3 };
  const create = (sawChest: boolean, contents: any[] = [], fail = false) => ({
    entity: { position: spot },
    username: "Mason",
    food: 20,
    inventory: { items: () => held, emptySlotCount: () => 4 },
    registry: { itemsByName: { diamond } },
    findBlock: () => (sawChest ? { position: spot, name: "chest" } : null),
    findBlocks: () => [],
    blockAt: () => ({ name: "air" }),
    openContainer: async () => {
      opens++;
      return {
        containerItems: () => contents,
        inventoryStart: 27,
        close() {},
        withdraw: async () => {
          if (fail) throw new Error("fixture failure");
          held = [diamond];
        },
      };
    },
    pathfinder: { goto: async () => {}, setGoal: () => {} },
    on() {},
    off() {},
    removeListener() {},
  });
  const empty = await executeAction(
    create(true) as any,
    "withdraw_stash",
    { stashPos: spot, item: "diamond", count: 3 },
    "Mason",
  );
  const noObservation = await executeAction(
    create(false) as any,
    "withdraw_stash",
    { stashPos: spot, item: "diamond", count: 3 },
    "Mason",
  );
  assert.equal(opens, 1, JSON.stringify([empty, noObservation]));
  assert.equal(empty, "No diamond in the stash. Gather it yourself instead.");
  assert.equal(noObservation, empty);
  assert.deepEqual(
    getCoordinationSnapshot("Forge").requests.map(({ request }) => request.count),
    [3],
  );
  await executeAction(
    create(true, [diamond], true) as any,
    "withdraw_stash",
    { stashPos: spot, item: "diamond", count: 2 },
    "Harbor",
  );
  assert.deepEqual(
    getCoordinationSnapshot("Forge").requests.map(({ name }) => name),
    ["Mason"],
  );
  await executeAction(
    create(true, [diamond]) as any,
    "withdraw_stash",
    { stashPos: spot, item: "diamond", count: 3 },
    "Mason",
  );
  assert.deepEqual(getCoordinationSnapshot("Forge").requests, []);
  await executeAction(create(false) as any, "withdraw_stash", { stashPos: spot, item: "diamond", count: 3 }, "Mason");
  assert.deepEqual(getCoordinationSnapshot("Forge").requests, []);
});
