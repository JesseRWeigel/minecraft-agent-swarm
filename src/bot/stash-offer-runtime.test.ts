import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import { executeAction } from "./actions.js";
import { BotBrain } from "./brain.js";
import { getCoordinationSnapshot } from "./bulletin.js";
import { getStashSession, trackStashSession } from "./stash-session.js";
import { forgetChest, snapshotChest, stashCount } from "../skills/stash-ledger.js";

test("stash handoff needs a proven same-session deposit and current revision", { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const pos = new Vec3(0, 65, 0);
  const diamond = { type: 1, name: "diamond", count: 3 };
  const bread = { type: 2, name: "bread", count: 6 };
  let stock = 0;
  let chestType = "single";
  const signal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const pauseDeposit = () => ({ started: signal(), resume: signal(), closed: signal() });
  const waitForDeposit = (pending: ReturnType<typeof pauseDeposit>, action: Promise<string>) =>
    Promise.race([
      pending.started.promise,
      action.then((result) => {
        assert.fail(`Action finished before the deposit started: ${result}`);
      }),
    ]);
  const chest = { position: pos, name: "chest", getProperties: () => ({ type: chestType }) };
  const makeBot = (
    name: string,
    initial: number,
    world = "minecraft:overworld",
    seed = 123n,
    pending?: ReturnType<typeof pauseDeposit>,
  ) => {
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
          if (pending) {
            pending.started.resolve();
            await pending.resume.promise;
          }
          stock += count;
          held -= count;
        },
        withdraw: async (_type: number, _metadata: unknown, count: number) => {
          stock -= count;
          held += count;
        },
        close: () => pending?.closed.resolve(),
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
  const late = pauseDeposit();
  const timeout = makeBot("OfferTimeout", 3, undefined, undefined, late);
  const completion = deposit(timeout);
  await waitForDeposit(late, completion);
  t.mock.timers.tick(150_000);
  assert.match(await completion, /timed out/);
  await withdraw(bob); // make a new eligible request before completing the old action.
  late.resume.resolve();
  // The close comes after the ledger snapshot; let the completion microtasks drain.
  await late.closed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stock, 3);
  assert.deepEqual(handoffs(bob), []);
  timeout.emit("end");

  for (const interrupt of ["pause-and-resume", "death", "stop"] as const) {
    clearChest();
    await withdraw(bob);
    const pending = pauseDeposit();
    const donor = makeBot(`OfferBrain-${interrupt}`, 3, undefined, undefined, pending);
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
    await waitForDeposit(pending, action);
    if (interrupt === "pause-and-resume") {
      brain.pause();
      brain.resume();
    } else if (interrupt === "stop") {
      brain.stop();
    } else {
      brain.markDeathInterruption();
    }
    pending.resume.resolve();
    assert.match(await action, /Deposited 3/);
    assert.equal(stock, 3, "a confirmed physical deposit remains in the chest");
    assert.equal(stashCount("diamond", pos.y), 3, "ledger records the observed stock");
    assert.deepEqual(handoffs(bob), [], `${interrupt} must not publish an offer`);
  }
});
