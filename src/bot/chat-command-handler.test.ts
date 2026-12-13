import assert from "node:assert/strict";
import { test } from "node:test";
import { executeChatCommand, type CommandContext } from "./chat-command-handler.js";

function setup() {
  const messages: string[] = [];
  const calls: string[] = [];
  let goal: string | undefined = "build";
  const context: CommandContext = {
    bot: {
      health: 17,
      food: 12,
      inventory: { items: () => [{ name: "iron_pickaxe", count: 1 }] },
      chat: (message) => messages.push(message),
    },
    brain: {
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
      triggerReplan: () => calls.push("replan"),
      getStatus: () => ({ paused: false, action: "mining", goal: goal ?? "none" }),
    },
    memory: {
      getSeasonGoal: () => goal,
      setSeasonGoal: (value) => {
        goal = value;
        calls.push("set-goal");
      },
      clearSeasonGoal: () => {
        goal = undefined;
        calls.push("clear-goal");
      },
    },
    abortActiveSkill: () => calls.push("abort"),
    stopMovement: () => calls.push("stop"),
    goToPlayer: async (username) => {
      calls.push(`goto:${username}`);
    },
  };
  return { context, messages, calls, getGoal: () => goal };
}

test("status and inventory report live bot state", async () => {
  const state = setup();
  await executeChatCommand({ name: "status" }, "Owner", state.context);
  await executeChatCommand({ name: "inventory" }, "Owner", state.context);
  assert.deepEqual(state.messages, [
    "Active | action: mining | health: 17/20 | food: 12/20 | goal: build",
    "Inventory: iron_pickaxe x1",
  ]);
});

test("inventory is split into bounded chat messages without dropping items", async () => {
  const state = setup();
  state.context.bot.inventory.items = () =>
    Array.from({ length: 24 }, (_, index) => ({ name: `item_${index.toString().padStart(2, "0")}`, count: index + 1 }));
  await executeChatCommand({ name: "inventory" }, "Owner", state.context);
  assert.ok(state.messages.length > 1);
  assert.ok(state.messages.every((message) => message.length <= 240));
  for (let index = 0; index < 24; index++) {
    assert.ok(
      state.messages.some((message) => message.includes(`item_${index.toString().padStart(2, "0")} x${index + 1}`)),
    );
  }
});

test("come reports both navigation success and failure", async () => {
  const success = setup();
  await executeChatCommand({ name: "come" }, "Owner", success.context);
  assert.deepEqual(success.calls, ["pause", "abort", "stop", "goto:Owner", "resume"]);
  assert.deepEqual(success.messages, ["Arrived near Owner."]);

  const failure = setup();
  failure.context.goToPlayer = async () => {
    throw new Error("player is not visible");
  };
  await executeChatCommand({ name: "come" }, "Owner", failure.context);
  assert.deepEqual(failure.messages, ["Could not reach Owner: player is not visible"]);
  assert.deepEqual(failure.calls, ["pause", "abort", "stop", "resume"]);

  const alreadyPaused = setup();
  alreadyPaused.context.brain.getStatus = () => ({ paused: true, action: "idle", goal: "build" });
  await executeChatCommand({ name: "come" }, "Owner", alreadyPaused.context);
  assert.deepEqual(alreadyPaused.calls, ["pause", "abort", "stop", "goto:Owner"]);
});

test("stay pauses before aborting movement and resume restarts autonomy", async () => {
  const state = setup();
  await executeChatCommand({ name: "stay" }, "Owner", state.context);
  await executeChatCommand({ name: "resume" }, "Owner", state.context);
  assert.deepEqual(state.calls, ["pause", "abort", "stop", "resume"]);
});

test("goal commands update memory and request a fresh plan", async () => {
  const state = setup();
  await executeChatCommand({ name: "goal", operation: "set", text: "find diamonds" }, "Owner", state.context);
  assert.equal(state.getGoal(), "find diamonds");
  await executeChatCommand({ name: "goal", operation: "show" }, "Owner", state.context);
  await executeChatCommand({ name: "goal", operation: "clear" }, "Owner", state.context);
  assert.equal(state.getGoal(), undefined);
  assert.deepEqual(state.calls, ["set-goal", "replan", "clear-goal", "replan"]);
});

test("stay issued during an in-flight !come walk keeps the bot paused instead of resuming autonomy", async () => {
  const state = setup();
  let paused = false;
  state.context.brain.pause = () => {
    paused = true;
    state.calls.push("pause");
  };
  state.context.brain.resume = () => {
    paused = false;
    state.calls.push("resume");
  };
  state.context.brain.getStatus = () => ({ paused, action: paused ? "idle" : "mining", goal: "build" });

  let finishWalk!: (err?: Error) => void;
  state.context.goToPlayer = () =>
    new Promise<void>((resolve, reject) => {
      state.calls.push("goto:Owner");
      finishWalk = (err) => (err ? reject(err) : resolve());
    });
  state.context.stopMovement = () => {
    state.calls.push("stop");
    if (finishWalk) finishWalk(new Error("navigation cancelled"));
  };

  const comePromise = executeChatCommand({ name: "come" }, "Owner", state.context);
  await executeChatCommand({ name: "stay" }, "Owner", state.context);
  await comePromise;

  assert.equal(paused, true);
  assert.ok(!state.calls.includes("resume"));
  assert.deepEqual(state.messages, ["Paused. I will hold position until !resume."]);
});

test("overlapping !come commands do not resume autonomy mid-walk and still resume once the latest walk finishes", async () => {
  const state = setup();
  let paused = false;
  state.context.brain.pause = () => {
    paused = true;
    state.calls.push("pause");
  };
  state.context.brain.resume = () => {
    paused = false;
    state.calls.push("resume");
  };
  state.context.brain.getStatus = () => ({ paused, action: paused ? "idle" : "mining", goal: "build" });

  const resolvers: Array<() => void> = [];
  state.context.goToPlayer = (username) =>
    new Promise<void>((resolve) => {
      state.calls.push(`goto:${username}`);
      resolvers.push(resolve);
    });
  state.context.stopMovement = () => {
    state.calls.push("stop");
    if (resolvers.length === 1) {
      const first = resolvers.shift()!;
      first();
    }
  };

  const firstCome = executeChatCommand({ name: "come" }, "Alice", state.context);
  const secondCome = executeChatCommand({ name: "come" }, "Bob", state.context);
  await firstCome;

  // Autonomy must remain paused while Bob's superseding !come walk is still in flight.
  assert.equal(paused, true);
  assert.ok(!state.calls.includes("resume"));

  resolvers.shift()!();
  await secondCome;

  assert.equal(paused, false);
  assert.equal(state.calls.filter((c) => c === "resume").length, 1);
  assert.deepEqual(state.messages, ["Arrived near Bob."]);
});

test("latest !come restores pre-walk unpaused state even when it fails before an older deferred walk settles", async () => {
  const state = setup();
  let paused = false;
  state.context.brain.pause = () => {
    paused = true;
    state.calls.push("pause");
  };
  state.context.brain.resume = () => {
    paused = false;
    state.calls.push("resume");
  };
  state.context.brain.getStatus = () => ({ paused, action: paused ? "idle" : "mining", goal: "build" });

  let settleAlice!: (err?: Error) => void;
  state.context.goToPlayer = (username) => {
    state.calls.push(`goto:${username}`);
    if (username === "Alice") {
      return new Promise<void>((resolve, reject) => {
        settleAlice = (err) => (err ? reject(err) : resolve());
      });
    }
    return Promise.reject(new Error("player not visible"));
  };
  // Deferred cancellation: stopMovement returns before Alice's walk promise settles.
  state.context.stopMovement = () => {
    state.calls.push("stop");
  };

  const aliceCome = executeChatCommand({ name: "come" }, "Alice", state.context);
  const bobCome = executeChatCommand({ name: "come" }, "Bob", state.context);

  // Bob's walk fails first while Alice's deferred cancellation is still pending.
  await bobCome;
  assert.equal(paused, true);
  assert.deepEqual(state.messages, ["Could not reach Bob: player not visible"]);

  // When Alice's superseded walk finally settles second, no walk remains active so autonomy resumes.
  settleAlice(new Error("navigation cancelled"));
  await aliceCome;

  assert.equal(paused, false);
  assert.equal(state.calls.filter((c) => c === "resume").length, 1);
  assert.deepEqual(state.messages, ["Could not reach Bob: player not visible"]);
});

test("overlapping !come preserves pre-existing paused state when bot was already paused before first !come", async () => {
  const state = setup();
  let paused = true;
  state.context.brain.pause = () => {
    paused = true;
    state.calls.push("pause");
  };
  state.context.brain.resume = () => {
    paused = false;
    state.calls.push("resume");
  };
  state.context.brain.getStatus = () => ({ paused, action: "idle", goal: "build" });

  let settleAlice!: (err?: Error) => void;
  state.context.goToPlayer = (username) => {
    if (username === "Alice") {
      return new Promise<void>((resolve, reject) => {
        settleAlice = (err) => (err ? reject(err) : resolve());
      });
    }
    return Promise.reject(new Error("player not visible"));
  };
  state.context.stopMovement = () => {};

  const aliceCome = executeChatCommand({ name: "come" }, "Alice", state.context);
  const bobCome = executeChatCommand({ name: "come" }, "Bob", state.context);
  await bobCome;
  settleAlice(new Error("navigation cancelled"));
  await aliceCome;

  assert.equal(paused, true);
  assert.ok(!state.calls.includes("resume"));
});
