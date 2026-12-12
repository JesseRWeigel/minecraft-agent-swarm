import { test } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { executeAction } from "./actions.js";
import { BulletinBoard } from "./bulletin.js";

test("handoff advice agrees with withdraw_stash on concrete chest items", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spot = new Vec3(0, 64, 0);
  const cases = [
    { requested: "raw_iron", stored: "iron_ore", matches: false },
    { requested: "oak_log", stored: "birch_log", matches: true },
    { requested: "cod", stored: "cod_bucket", matches: false },
    { requested: "potato", stored: "poisonous_potato", matches: false },
    { requested: "chest", stored: "iron_chestplate", matches: false },
    { requested: "bow", stored: "bowl", matches: false },
    { requested: "diamond", stored: "diamond_sword", matches: false },
    { requested: "leather", stored: "leather_boots", matches: false },
    { requested: "stick", stored: "carrot_on_a_stick", matches: false },
    { requested: "dark_oak_logs", stored: "oak_log", matches: true },
  ];

  for (const { requested, stored, matches } of cases) {
    const stack = { type: 1, name: stored, count: 2 };
    let calls = 0;
    const bot = {
      username: "Fixture",
      entity: { position: spot },
      food: 20,
      inventory: { items: () => [], emptySlotCount: () => 4 },
      findBlock: () => ({ position: spot, name: "chest" }),
      findBlocks: () => [],
      blockAt: () => ({ name: "air" }),
      openContainer: async () => ({
        containerItems: () => [stack],
        inventoryStart: 27,
        close() {},
        withdraw: async () => {
          calls++;
        },
      }),
      pathfinder: { goto: async () => {}, setGoal: () => {} },
      on() {},
      off() {},
      removeListener() {},
    };
    const result = await executeAction(bot as any, "withdraw_stash", { stashPos: spot, item: requested, count: 2 });
    assert.equal(calls, matches ? 1 : 0, result);
    const board = new BulletinBoard();
    board.requestResource("Buyer", { resource: requested, count: 2 });
    board.offerResource("Donor", { resource: stored, count: 2 });
    assert.equal(board.snapshot("Buyer").handoffs.length, calls, `${requested} from ${stored}`);
    assert.equal(board.snapshot("Donor").handoffs.length, calls, `${stored} for ${requested}`);
    assert.equal(board.formatCoordinationAdvice("Buyer").includes("HANDOFF OPPORTUNITIES:"), matches);
  }
});
