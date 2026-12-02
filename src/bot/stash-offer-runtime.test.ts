import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import { executeAction } from "./actions.js";
import { BotBrain } from "./brain.js";
import { getCoordinationSnapshot } from "./bulletin.js";
import { getStashSession, trackStashSession } from "./stash-session.js";
import { forgetChest, snapshotChest, stashCount } from "../skills/stash-ledger.js";

test("runtime stash handoff requires a proven same-session deposit and stays revision-bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const pos = new Vec3(0, 65, 0);
  const diamond = { type: 1, name: "diamond", count: 3 };
  const bread = { type: 2, name: "bread", count: 6 };
  let stock = 0;
  let chestType = "single";
  let allowDeposit: (() => void) | undefined;
  let delayed = false;
  const chest = { position: pos, name: "chest", getProperties: () => ({ type: chestType }) };
  const makeBot = (name: string, initial: number, world = "minecraft:overworld", seed = 123n) => {
    let held = initial;
    const bot: any = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      username: name,
      entity: { position: pos },
      game: { dimension: "overworld" },
      food: 20,
      inventory: {
        items: () => [...(held >= 6 ? [diamond, diamond] : held ? [{ ...diamond, count: held }] : []), bread],
        emptySlotCount: () => 4,
      },
      registry: { itemsByName: { diamond } },
      findBlock: () => chest,
      findBlocks: () => [pos],
      blockAt: (other: Vec3) => (other.equals(pos) ? chest : { name: "air", boundingBox: "empty" }),
      openContainer: async () => ({
        containerItems: () => (stock ? [{ ...diamond, count: stock }] : []),
        inventoryStart: 27,
        deposit: async (_type: number, _metadata: unknown, count: number) => {
          if (delayed)
            await new Promise<void>((resolve) => {
              allowDeposit = resolve;
            });
          stock += count;
          held -= count;
        },
        withdraw: async (_type: number, _metadata: unknown, count: number) => {
          stock -= count;
          held += count;
        },
        close() {},
      }),
      pathfinder: { goto: async () => {}, setGoal() {} },
      stopDigging() {},
    });
    trackStashSession(bot, "test", 25565);
    bot._client.emit("login", { worldState: { name: world, dimension: 0, hashedSeed: seed } });
    return bot;
  };
  const alice = makeBot("OfferAlice", 3);
  const bob = makeBot("OfferBob", 0);
  const elsewhere = makeBot("OfferElsewhere", 0, "custom:overworld");
  const otherSeed = makeBot("OfferOtherSeed", 0, "minecraft:overworld", 456n);
  const withdraw = (bot: any) =>
    executeAction(bot, "withdraw_stash", { stashPos: pos, item: "diamond", count: 3 }, bot.username);
  const deposit = (bot: any) =>
    executeAction(bot, "deposit_stash", { stashPos: pos, materialReserve: 0 }, bot.username);
  const handoffs = (bot: any) =>
    getCoordinationSnapshot(bot.username, Date.now(), getStashSession(bot)?.world).handoffs;
  const clearChest = () => {
    stock = 0;
    forgetChest(pos);
  };
  t.after(() => {
    for (const bot of [alice, bob, elsewhere, otherSeed]) bot.emit("end");
    forgetChest(pos);
  });

  await withdraw(bob);
  await withdraw(elsewhere);
  await withdraw(otherSeed);
  assert.deepEqual(handoffs(bob), []);
  assert.match(await deposit(alice), /Deposited 3/);
  assert.deepEqual(
    handoffs(bob).map(({ from, to, offer }) => [from, to, offer.count]),
    [["OfferAlice", "OfferBob", 3]],
  );
  assert.deepEqual(
    handoffs(alice).map(({ to }) => to),
    ["OfferBob"],
  );
  assert.deepEqual(handoffs(elsewhere), []);
  assert.deepEqual(handoffs(otherSeed), []);
  await withdraw(bob);
  assert.deepEqual(handoffs(bob), []);

  clearChest();
  const paired = makeBot("OfferPaired", 3);
  await withdraw(bob);
  chestType = "left";
  assert.match(await deposit(paired), /Deposited 3/);
  assert.deepEqual(handoffs(bob), []);
  paired.emit("end");
  chestType = "single";

  clearChest();
  const fresh = makeBot("OfferFresh", 6);
  await withdraw(bob);
  await deposit(fresh);
  assert.deepEqual(
    handoffs(bob).map(({ offer }) => offer.count),
    [3],
  );
  snapshotChest(pos, [{ ...diamond, count: 6 }]);
  assert.deepEqual(handoffs(bob), []);
  fresh.emit("end");

  clearChest();
  const expiry = makeBot("OfferExpiry", 3);
  await withdraw(bob);
  await deposit(expiry);
  assert.equal(handoffs(bob).length, 1);
  t.mock.timers.tick(120_000);
  assert.deepEqual(handoffs(bob), []);
  expiry.emit("end");

  clearChest();
  const timeout = makeBot("OfferTimeout", 3);
  delayed = true;
  const completion = deposit(timeout);
  for (let i = 0; !allowDeposit && i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(allowDeposit);
  t.mock.timers.tick(150_000);
  assert.match(await completion, /timed out/);
  await withdraw(bob); // make a new eligible request before completing the old action.
  allowDeposit();
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stock, 3);
  assert.deepEqual(handoffs(bob), []);
  timeout.emit("end");

  for (const interrupt of ["pause-and-resume", "death", "stop"] as const) {
    clearChest();
    await withdraw(bob);
    allowDeposit = undefined;
    const donor = makeBot(`OfferBrain-${interrupt}`, 3);
    t.after(() => donor.emit("end"));
    const brain = Object.assign(Object.create(BotBrain.prototype), {
      bot: donor,
      roleConfig: { name: donor.username },
      interruptionGeneration: 0,
      interruptionHistory: [],
      resetIdleTimer() {},
      triggerReplan() {},
      actionExecutor: executeAction,
    });
    const action = brain.executeActionUnlessPaused("deposit_stash", { stashPos: pos, materialReserve: 0 }, false);
    for (let i = 0; !allowDeposit && i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    const completeDeposit = allowDeposit as (() => void) | undefined;
    assert.ok(completeDeposit, interrupt);
    if (interrupt === "pause-and-resume") {
      brain.pause();
      brain.resume();
    } else if (interrupt === "stop") {
      brain.stop();
    } else {
      brain.markDeathInterruption();
    }
    completeDeposit();
    assert.match(await action, /Deposited 3/);
    assert.equal(stock, 3, "a confirmed physical deposit remains in the chest");
    assert.equal(stashCount("diamond", pos.y), 3, "ledger records the observed stock");
    assert.deepEqual(handoffs(bob), [], `${interrupt} must not publish an offer`);
  }
});
