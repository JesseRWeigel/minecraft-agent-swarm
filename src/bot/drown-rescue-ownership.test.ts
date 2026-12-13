// Behaviour tests for who owns the movement keys during a drowning.
//
// Baseline run: the drown reflex held jump at air 8 while the bot bobbed from
// y 61.49 to 62.85, and the DrownKeys trace named the releaser:
//   jump released by bot.clearControlStates <- resetPath <- setGoal (safeGoto attempt)
// The walk's wait gate only read headUnderWater(), which is false at the top
// of a bob, so the waiting walk restarted and reset the path mid-rescue. Its
// stall recovery likewise cleared the keys while the rescue ran.
//
// These drive the real escapeWaterIfDrowning and safeGoto against a fake bot
// whose pathfinder clears the control states on setGoal, exactly as
// mineflayer-pathfinder's resetPath does.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import {
  bumpNavGeneration,
  DROWN_RESCUE_GRACE_MS,
  DROWN_RESCUE_MAX_MS,
  drownRescueActive,
  escapeWaterIfDrowning,
  safeGoto,
} from "./navigation.js";
import { moveToPosition } from "../skills/strip-mine.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function advance(ms: number, step = 50): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    mock.timers.tick(step);
    await flush();
  }
}

function track(p: Promise<unknown>) {
  const o: { state: "pending" | "resolved" | "rejected"; error: unknown } = { state: "pending", error: undefined };
  p.then(
    () => {
      o.state = "resolved";
    },
    (e) => {
      o.state = "rejected";
      o.error = e;
    },
  );
  return o;
}

function goal() {
  return { x: 10, y: 60, z: 10, isEnd: () => true };
}

function fakeWorld() {
  const state = {
    submerged: true,
    explodeBlockAt: false,
    ticks: "hold" as "hold" | "auto",
    onSetGoal: null as null | (() => void),
  };
  const calls = { setGoal: 0, goto: 0 };
  const pendingTicks: Array<() => void> = [];
  const jumpAtStopDigging: boolean[] = [];
  let gotoSettle: { resolve: () => void; reject: (e: Error) => void } | null = null;
  const listeners = new Map<string, Set<(...a: any[]) => void>>();
  const block = (name: string) => ({ name, boundingBox: "empty", getProperties: () => ({}) });

  const bot: any = {
    username: "Tester",
    food: 20,
    health: 20,
    oxygenLevel: 8,
    entity: {
      position: new Vec3(0.5, 61.49, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: false,
      eyeHeight: 1.62,
    },
    controlState: { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false },
    targetDigBlock: null,
    heldItem: null,
    currentWindow: null,
    game: { dimension: "overworld" },
    blockAt(_v: Vec3) {
      if (state.explodeBlockAt) throw new Error("chunk unloaded");
      return block(state.submerged ? "water" : "air");
    },
    findBlock: () => null,
    setControlState(control: string, value: boolean) {
      bot.controlState[control] = value;
    },
    getControlState(control: string) {
      return !!bot.controlState[control];
    },
    // mineflayer releases each key through setControlState.
    clearControlStates() {
      for (const k of Object.keys(bot.controlState)) bot.setControlState(k, false);
    },
    // The takeover calls this right after its path reset, so it sees the
    // keys exactly as the takeover left them, before the swim step.
    stopDigging() {
      jumpAtStopDigging.push(!!bot.controlState.jump);
    },
    async lookAt() {},
    async equip() {},
    waitForTicks() {
      if (state.ticks === "auto") return Promise.resolve();
      return new Promise<void>((resolve) => pendingTicks.push(resolve));
    },
    on(ev: string, fn: (...a: any[]) => void) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
      return bot;
    },
    removeListener(ev: string, fn: (...a: any[]) => void) {
      listeners.get(ev)?.delete(fn);
      return bot;
    },
    pathfinder: {
      goal: null as unknown,
      searchRadius: 64,
      // resetPath('goal_updated') clears every control state; a live goto
      // rejects with "goal was changed".
      setGoal(g: unknown) {
        calls.setGoal++;
        const prior = gotoSettle;
        gotoSettle = null;
        bot.pathfinder.goal = g;
        prior?.reject(new Error("The goal was changed before it could be completed!"));
        bot.clearControlStates();
        state.onSetGoal?.();
      },
      goto(g: unknown) {
        calls.goto++;
        bot.pathfinder.goal = g;
        return new Promise<void>((resolve, reject) => {
          gotoSettle = {
            resolve: () => {
              bot.pathfinder.goal = null;
              resolve();
            },
            reject,
          };
        });
      },
      isMoving: () => false,
      isMining: () => false,
      isBuilding: () => false,
    },
  };

  return {
    bot,
    asBot: bot as unknown as Bot,
    state,
    calls,
    jumpAtStopDigging,
    releaseTicks() {
      for (const r of pendingTicks.splice(0)) r();
    },
    /** Release only the oldest pending swim wait (the earliest rescue call). */
    releaseOldestTick() {
      pendingTicks.shift()?.();
    },
    finishGoto() {
      const g = gotoSettle;
      gotoSettle = null;
      g?.resolve();
    },
  };
}

function withClock(fn: () => Promise<void>) {
  return async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
    try {
      await fn();
    } finally {
      mock.timers.reset();
    }
  };
}

test(
  "a walk waiting on a drown rescue does not reset the path when the head bobs above water",
  withClock(async () => {
    const w = fakeWorld();
    const rescue = escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(w.bot.controlState.jump, true, "the rescue holds jump");
    assert.equal(drownRescueActive(w.asBot), true);

    const walk = safeGoto(w.asBot, goal(), 15_000);
    const outcome = track(walk);
    await flush();
    assert.equal(w.calls.setGoal, 0);

    // Top of the bob: eye and head in air, air still 8, rescue still running.
    w.state.submerged = false;
    await advance(1_000);
    assert.equal(w.calls.setGoal, 0, "the walk must not reset the path while the rescue owns the keys");
    assert.equal(w.calls.goto, 0, "the walk must not hand the keys back to the pathfinder mid-rescue");
    assert.equal(w.bot.controlState.jump, true, "jump must survive the bob");

    // The rescue's period ends with the head out; it releases its own keys.
    w.releaseTicks();
    assert.equal(await rescue, true);
    assert.equal(drownRescueActive(w.asBot), true, "air 8 is still short: grace until the next reflex tick");
    await advance(1_000);
    assert.equal(w.calls.goto, 0, "the walk keeps waiting while air is short");

    // Breathing again: the claim lets go and the walk resumes on its own.
    w.bot.oxygenLevel = 20;
    await advance(600);
    assert.equal(drownRescueActive(w.asBot), false);
    assert.equal(w.calls.setGoal, 1);
    assert.equal(w.calls.goto, 1, "the walk resumes once the bot breathes");
    w.finishGoto();
    await walk;
    assert.equal(outcome.state, "resolved");
    assert.equal(drownRescueActive(w.asBot), false, "nothing is left claimed after a successful rescue");
  }),
);

test(
  "stall recovery and the walk timeout do not clear the keys while the rescue owns them",
  withClock(async () => {
    const w = fakeWorld();
    const rescue = escapeWaterIfDrowning(w.asBot);
    await flush();

    const outcome = track(safeGoto(w.asBot, goal(), 15_000));
    // The bot is pinned in place: before the fix the stall check reached its
    // 5s verdict here and called setGoal(null), releasing jump.
    await advance(7_000);
    assert.equal(outcome.state, "pending", "a walk waiting out a rescue is not stalled");
    assert.equal(w.calls.setGoal, 0);
    assert.equal(w.bot.controlState.jump, true);

    // Cancellation still works: the walk times out on schedule.
    await advance(8_500);
    assert.equal(outcome.state, "rejected");
    assert.match(String((outcome.error as Error)?.message), /Navigation timed out/);
    assert.equal(w.calls.setGoal, 0, "the timeout must not reset a path the walk does not own");
    assert.equal(w.bot.controlState.jump, true, "the timeout must not release the rescue's jump");

    // The rescue finishes with the head still under: it keeps swimming.
    w.state.ticks = "auto";
    w.releaseTicks();
    assert.equal(await rescue, true);
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(drownRescueActive(w.asBot), true, "still under with short air: grace");
    await advance(DROWN_RESCUE_GRACE_MS + 100);
    assert.equal(drownRescueActive(w.asBot), false, "the grace is capped in time even while still under");
  }),
);

test(
  "a rescue that throws after the takeover still ends its claim",
  withClock(async () => {
    const w = fakeWorld();
    w.bot.pathfinder.goal = goal(); // a skill's walk is live when the reflex fires
    w.state.onSetGoal = () => {
      w.state.explodeBlockAt = true; // the shore scan throws next
    };
    await assert.rejects(escapeWaterIfDrowning(w.asBot), /chunk unloaded/);
    w.state.explodeBlockAt = false;
    w.state.onSetGoal = null;
    assert.equal(drownRescueActive(w.asBot), true, "short air: grace after the abort");
    await advance(DROWN_RESCUE_GRACE_MS);
    assert.equal(drownRescueActive(w.asBot), false, "an aborted rescue cannot hold the keys");
  }),
);

test(
  "a rescue that never returns cannot lock walks out for good",
  withClock(async () => {
    const w = fakeWorld();
    void escapeWaterIfDrowning(w.asBot); // hangs in its swim wait forever
    await flush();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;

    const walk = safeGoto(w.asBot, goal(), 60_000);
    const outcome = track(walk);
    await advance(DROWN_RESCUE_MAX_MS - 1_000);
    assert.equal(w.calls.goto, 0, "within the cap the rescue still owns the keys");
    await advance(1_500);
    assert.equal(drownRescueActive(w.asBot), false);
    assert.equal(w.calls.goto, 1, "past the cap the walk proceeds");
    w.finishGoto();
    await walk;
    assert.equal(outcome.state, "resolved");
  }),
);

test(
  "a reflex call that returns early (head dry) does not release a rescue still running",
  withClock(async () => {
    const w = fakeWorld();
    const first = escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(drownRescueActive(w.asBot), true);

    // Top of the bob with air refilled: a second call returns at once.
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    assert.equal(await escapeWaterIfDrowning(w.asBot), false, "head dry: nothing to rescue");
    assert.equal(drownRescueActive(w.asBot), true, "a call that never claimed must not settle the running rescue");

    const walk = track(safeGoto(w.asBot, goal(), 15_000));
    await advance(1_000);
    assert.equal(w.calls.goto, 0, "the walk still waits on the running rescue");

    // The rescue that did claim settles its own claim.
    w.releaseTicks();
    assert.equal(await first, true);
    assert.equal(drownRescueActive(w.asBot), false, "breathing: the owner's settlement releases it");
    await advance(600);
    assert.equal(w.calls.goto, 1);
    w.finishGoto();
    await advance(50);
    assert.equal(walk.state, "resolved");
  }),
);

test(
  "an older rescue finishing late does not settle a newer rescue's claim",
  withClock(async () => {
    const w = fakeWorld();
    const older = escapeWaterIfDrowning(w.asBot);
    await flush();
    const newer = escapeWaterIfDrowning(w.asBot); // overlaps: takes its own claim
    await flush();
    assert.equal(drownRescueActive(w.asBot), true);

    // Breathing, so a wrong settlement would delete the claim outright.
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    assert.equal(w.bot.controlState.jump, true, "the newer rescue holds jump");
    w.bot.controlState.forward = true; // and a heading, as a shore swim would
    w.releaseOldestTick();
    assert.equal(await older, true);
    assert.equal(drownRescueActive(w.asBot), true, "the newer rescue still owns the keys");
    assert.equal(w.bot.controlState.jump, true, "a superseded call must not release the owner's jump");
    assert.equal(w.bot.controlState.forward, true, "a superseded call must not release the owner's heading");

    w.releaseTicks();
    assert.equal(await newer, true);
    assert.equal(drownRescueActive(w.asBot), false, "the newer rescue settles its own claim");
    assert.equal(w.bot.controlState.jump, false, "the owner's own head-dry cleanup still releases jump");
    assert.equal(w.bot.controlState.forward, false, "and the heading");
    assert.equal(w.bot.controlState.sprint, false);
  }),
);

test(
  "an unclaimed high-air call finishing late does not release a later low-air rescue's keys",
  withClock(async () => {
    const w = fakeWorld();
    // Head under at full air: no takeover, no claim, but it still swims.
    w.bot.oxygenLevel = 20;
    const unclaimed = escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(drownRescueActive(w.asBot), false, "air 20 takes no claim");

    // Air drops while that call is still in its swim wait: a new call claims.
    w.bot.oxygenLevel = 8;
    const claimed = escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(drownRescueActive(w.asBot), true);
    w.bot.controlState.forward = true; // the owner's heading

    // Head dry and breathing, so a wrong cleanup or settlement would show.
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    w.releaseOldestTick();
    assert.equal(await unclaimed, true);
    assert.equal(w.bot.controlState.jump, true, "an unclaimed call must not release the owner's jump");
    assert.equal(w.bot.controlState.forward, true, "nor the owner's heading");
    assert.equal(drownRescueActive(w.asBot), true, "nor settle the owner's claim");

    w.releaseTicks();
    assert.equal(await claimed, true);
    assert.equal(drownRescueActive(w.asBot), false, "the owner settles its own claim");
    assert.equal(w.bot.controlState.jump, false, "the owner's head-dry cleanup releases jump");
    assert.equal(w.bot.controlState.forward, false);

    // With no live owner, an unclaimed call cleans up as it always did.
    w.state.submerged = true;
    const lone = escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(drownRescueActive(w.asBot), false);
    assert.equal(w.bot.controlState.jump, true, "the lone call swims");
    w.state.submerged = false;
    w.releaseTicks();
    assert.equal(await lone, true);
    assert.equal(w.bot.controlState.jump, false, "no rival owner: normal head-dry cleanup");
  }),
);

test(
  "the takeover presses jump after resetting a live goal, not before",
  withClock(async () => {
    const w = fakeWorld();
    w.bot.pathfinder.goal = goal(); // a skill's walk holds the pathfinder
    void escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(w.calls.setGoal, 1, "the takeover still resets the live goal");
    assert.deepEqual(w.jumpAtStopDigging, [true], "jump held from the takeover, not only the swim step");
    assert.equal(w.bot.controlState.jump, true);
  }),
);

test(
  "with no rescue running, stall recovery and timeout still stop the pathfinder",
  withClock(async () => {
    const stalled = fakeWorld();
    stalled.state.submerged = false;
    stalled.bot.oxygenLevel = 20;
    const s = track(safeGoto(stalled.asBot, goal(), 15_000));
    await flush();
    assert.equal(stalled.calls.goto, 1);
    stalled.bot.controlState.forward = true; // the pathfinder's keys
    await advance(5_500);
    assert.equal(s.state, "rejected");
    assert.match(String((s.error as Error)?.message), /Stuck/);
    assert.equal(stalled.calls.setGoal, 2, "the stall verdict resets the path");
    assert.equal(stalled.bot.controlState.forward, false);

    const timed = fakeWorld();
    timed.state.submerged = false;
    timed.bot.oxygenLevel = 20;
    const t = track(safeGoto(timed.asBot, goal(), 3_000, 10_000));
    await advance(3_500);
    assert.equal(t.state, "rejected");
    assert.match(String((t.error as Error)?.message), /Navigation timed out/);
    assert.equal(timed.calls.setGoal, 2, "the timeout resets the path");
  }),
);

// --- strip_mine's tunnel-step walk (moveToPosition) ---
// The fake bot has no registry for baseMoves, so the movement setup is
// stubbed; everything else is the real helper.
const noMoves = { prepareMovements: () => {} };
const stepCell = () => new Vec3(1, 61, 0);

function dryWorld() {
  const w = fakeWorld();
  w.state.submerged = false;
  w.bot.oxygenLevel = 20;
  return w;
}

test(
  "strip_mine step: a successful goto leaves no timer to reset a later walk",
  withClock(async () => {
    const w = dryWorld();
    const step = moveToPosition(w.asBot, stepCell(), noMoves);
    await flush();
    assert.equal(w.calls.goto, 1);
    w.finishGoto();
    assert.equal(await step, "arrived");

    // The next walk (or a rescue) owns the pathfinder and keys afterwards.
    const later = track(w.bot.pathfinder.goto(goal()));
    w.bot.controlState.jump = true;
    w.bot.controlState.forward = true;
    await advance(10_000);
    assert.equal(w.calls.setGoal, 0, "the 8s timer must not fire after the step arrived");
    assert.equal(later.state, "pending", "a later walk is not killed by the old step's timer");
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(w.bot.controlState.forward, true);
  }),
);

test(
  "strip_mine step: a rescue already running at entry gets no walk, reset or keys",
  withClock(async () => {
    const w = fakeWorld(); // submerged, air 8
    void escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(drownRescueActive(w.asBot), true);
    assert.equal(w.bot.controlState.jump, true);

    assert.equal(await moveToPosition(w.asBot, stepCell(), noMoves), "rescue");
    assert.equal(w.calls.goto, 0, "no goto while the rescue owns the keys");
    assert.equal(w.calls.setGoal, 0);
    assert.equal(w.bot.controlState.forward, false, "no manual nudge");
    await advance(10_000);
    assert.equal(w.calls.setGoal, 0, "no timer was armed");
    assert.equal(w.bot.controlState.jump, true, "the rescue's jump survives");
  }),
);

test(
  "strip_mine step: a rescue that rejects the goto gets no manual fallback and no late reset",
  withClock(async () => {
    const w = dryWorld();
    const step = moveToPosition(w.asBot, stepCell(), noMoves);
    await flush();
    assert.equal(w.calls.goto, 1);

    // Air runs short mid-step: the reflex claims, resets the live goal (which
    // rejects the step's goto) and holds jump.
    w.state.submerged = true;
    w.bot.oxygenLevel = 8;
    void escapeWaterIfDrowning(w.asBot);
    assert.equal(await step, "rescue");
    assert.equal(w.calls.setGoal, 1, "only the rescue's own reset");
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(w.bot.controlState.forward, false, "the manual fallback did not run");

    await advance(10_000);
    assert.equal(w.calls.setGoal, 1, "the cleared timer never resets the rescue");
    assert.equal(w.bot.controlState.jump, true, "jump survives past the old 8s mark");
  }),
);

test(
  "strip_mine step: a rescue starting during the fallback's lookAt gets no forward press",
  withClock(async () => {
    const w = dryWorld();
    const look: { release?: () => void } = {};
    w.bot.lookAt = () => new Promise<void>((resolve) => (look.release = resolve));
    const p = moveToPosition(w.asBot, stepCell(), noMoves);
    const step = track(p);
    await advance(8_050); // pathfinder budget spent: fallback starts
    assert.equal(w.calls.setGoal, 1, "no rescue yet: the timeout still resets the path");
    assert.ok(look.release, "the fallback is aiming");

    w.bot.lookAt = async () => {};
    w.state.submerged = true;
    w.bot.oxygenLevel = 8;
    void escapeWaterIfDrowning(w.asBot);
    await flush();
    assert.equal(w.bot.controlState.jump, true);
    look.release!();
    await flush();
    assert.equal(step.state, "resolved");
    assert.equal(await p, "rescue");
    assert.equal(w.bot.controlState.forward, false, "forward never pressed under the rescue");
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(w.calls.setGoal, 1);
  }),
);

test(
  "strip_mine step: a rescue starting during the fallback's tick wait keeps its forward key",
  withClock(async () => {
    const w = dryWorld();
    const step = moveToPosition(w.asBot, stepCell(), noMoves);
    await advance(8_050);
    assert.equal(w.calls.setGoal, 1);
    assert.equal(w.bot.controlState.forward, true, "the nudge is pressing forward");

    w.state.submerged = true;
    w.bot.oxygenLevel = 8;
    void escapeWaterIfDrowning(w.asBot);
    await flush();
    w.bot.controlState.forward = true; // the rescue's shore heading
    w.releaseOldestTick(); // the step's 8-tick wait was queued first
    assert.equal(await step, "rescue");
    assert.equal(w.bot.controlState.forward, true, "the step must not release the rescue's heading");
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(w.calls.setGoal, 1);
  }),
);

test(
  "strip_mine step: with no rescue, a stuck goto is still bounded and cleaned up",
  withClock(async () => {
    const w = dryWorld();
    w.state.ticks = "auto";
    const p = moveToPosition(w.asBot, stepCell(), noMoves);
    const step = track(p);
    await advance(7_900);
    assert.equal(step.state, "pending");
    assert.equal(w.calls.setGoal, 0);
    await advance(200);
    assert.equal(step.state, "resolved", "the step ends on schedule");
    assert.equal(await p, "fallback");
    assert.equal(w.calls.setGoal, 1, "the timeout resets the path");
    assert.equal(w.bot.controlState.forward, false, "the manual nudge released forward");
  }),
);

test(
  "strip_mine step: rescue claimed before successful goto continuation wins",
  withClock(async () => {
    const w = dryWorld();
    const step = moveToPosition(w.asBot, stepCell(), noMoves);
    await flush();
    w.finishGoto();
    // Before the resolved goto's continuation runs, the reflex takes ownership.
    w.state.submerged = true;
    w.bot.oxygenLevel = 8;
    void escapeWaterIfDrowning(w.asBot);
    assert.equal(await step, "rescue");
    assert.equal(w.bot.controlState.jump, true);
  }),
);

test(
  "a queued navigation retry cannot reset a newer walk",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    const old = track(safeGoto(w.asBot, goal(), 15_000));
    assert.equal(w.calls.goto, 1);
    // A transient external reset schedules a retry without taking ownership.
    w.bot.pathfinder.setGoal(null);
    await flush();
    assert.equal(old.state, "pending");

    const nextGoal = { ...goal(), x: 20 };
    const next = safeGoto(w.asBot, nextGoal, 15_000);
    void next.catch(() => {});
    assert.equal(w.calls.goto, 2);
    const resets = w.calls.setGoal;
    await advance(3_000);
    assert.equal(w.calls.setGoal, resets, "the stale retry must not touch the newer path");
    assert.equal(w.calls.goto, 2);
    assert.equal(w.bot.pathfinder.goal, nextGoal);
    assert.equal(old.state, "rejected");
    w.finishGoto();
    await next;
  }),
);

test(
  "a deliberate stop during retry backoff leaves movement stopped",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    const old = track(safeGoto(w.asBot, goal(), 15_000));
    w.bot.pathfinder.setGoal(null);
    await flush();
    assert.equal(old.state, "pending");

    bumpNavGeneration(w.asBot);
    w.bot.pathfinder.setGoal(null);
    const resets = w.calls.setGoal;
    await advance(3_000);
    assert.equal(w.calls.setGoal, resets);
    assert.equal(w.calls.goto, 1);
    assert.equal(w.bot.pathfinder.goal, null);
    assert.equal(old.state, "rejected");
  }),
);

test(
  "a transient interruption still retries when no newer owner takes over",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    const target = goal();
    const walk = safeGoto(w.asBot, target, 15_000);
    void walk.catch(() => {});
    w.bot.pathfinder.setGoal(null);
    await flush();
    await advance(2_950);
    assert.equal(w.calls.goto, 1);
    await advance(50);
    assert.equal(w.calls.goto, 2);
    assert.equal(w.bot.pathfinder.goal, target);
    w.finishGoto();
    await walk;
  }),
);

test(
  "an expired walk timeout cannot reset a newer walk that superseded its retry",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    const old = track(safeGoto(w.asBot, goal(), 1_500));
    assert.equal(w.calls.goto, 1);
    // Transient external reset queues a 3s retry while the 1.5s timeout is still running.
    w.bot.pathfinder.setGoal(null);
    await flush();
    assert.equal(old.state, "pending");

    const nextGoal = { ...goal(), x: 24 };
    const next = safeGoto(w.asBot, nextGoal, 15_000);
    void next.catch(() => {});
    assert.equal(w.calls.goto, 2);
    const resets = w.calls.setGoal;

    await advance(1_600);
    assert.equal(old.state, "rejected");
    assert.equal(w.calls.setGoal, resets, "the superseded walk timeout must not clear the newer goal");
    assert.equal(w.bot.pathfinder.goal, nextGoal);
    w.finishGoto();
    await next;
  }),
);

test(
  "a walk waiting out drown rescue yields when a newer walk takes over",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = true;
    w.bot.oxygenLevel = 8;
    const old = track(safeGoto(w.asBot, goal(), 15_000));
    // Underwater at low air: walk defers on a 500ms retry without starting goto yet.
    assert.equal(w.calls.goto, 0);

    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    const nextGoal = { ...goal(), x: 30 };
    const next = safeGoto(w.asBot, nextGoal, 15_000);
    void next.catch(() => {});
    assert.equal(w.calls.goto, 1);
    const resets = w.calls.setGoal;

    await advance(600);
    assert.equal(w.calls.setGoal, resets, "the deferred drown-wait walk must not overwrite the newer walk");
    assert.equal(w.calls.goto, 1);
    assert.equal(w.bot.pathfinder.goal, nextGoal);
    assert.equal(old.state, "rejected");
    w.finishGoto();
    await next;
  }),
);

test(
  "an active stall-hop stops pressing or releasing keys when movement changes hands",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    w.bot.blockAt = (v: Vec3) => {
      const f = v.floored();
      if (f.y < 61)
        return { name: "stone", boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) };
      if (f.x === 0 && f.y === 61 && f.z === 0) {
        return { name: "chest", boundingBox: "block", shapes: [[0, 0, 0, 1, 0.875, 1]], getProperties: () => ({}) };
      }
      return { name: "air", boundingBox: "empty", shapes: [], getProperties: () => ({}) };
    };

    const old = track(safeGoto(w.asBot, goal(), 15_000));
    assert.equal(w.calls.goto, 1);
    // Two 1s stall ticks on a chest trigger hopPending + 700ms jump/forward hold.
    await advance(2_050);
    assert.equal(w.bot.controlState.jump, true);
    assert.equal(w.bot.controlState.forward, true);

    const nextGoal = { ...goal(), x: 40 };
    const next = safeGoto(w.asBot, nextGoal, 15_000);
    void next.catch(() => {});
    // Simulate the new owner holding forward without jump.
    w.bot.controlState.forward = true;
    w.bot.controlState.jump = false;
    const resets = w.calls.setGoal;
    const gotos = w.calls.goto;

    await advance(1_300);
    assert.equal(w.bot.controlState.forward, true, "stale hop completion must not release the new owner's forward key");
    assert.equal(w.bot.controlState.jump, false, "stale hop interval must not re-press jump over the new owner");
    assert.equal(w.calls.setGoal, resets, "stale post-hop retry must not reset the newer walk");
    assert.equal(w.calls.goto, gotos);
    assert.equal(w.bot.pathfinder.goal, nextGoal);
    assert.equal(old.state, "rejected");
    w.finishGoto();
    await next;
  }),
);

test(
  "a timeout mid-hop stops the hop interval and releases keys cleanly",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    w.bot.blockAt = (v: Vec3) => {
      const f = v.floored();
      if (f.y < 61)
        return { name: "stone", boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) };
      if (f.x === 0 && f.y === 61 && f.z === 0) {
        return { name: "chest", boundingBox: "block", shapes: [[0, 0, 0, 1, 0.875, 1]], getProperties: () => ({}) };
      }
      return { name: "air", boundingBox: "empty", shapes: [], getProperties: () => ({}) };
    };

    const walk = track(safeGoto(w.asBot, goal(), 2_250));
    await advance(2_050);
    assert.equal(w.bot.controlState.jump, true);
    await advance(300);
    assert.equal(walk.state, "rejected");
    await advance(200);
    assert.equal(w.bot.controlState.jump, false, "timed-out walk must not keep pressing jump via leaked hop interval");
    assert.equal(w.bot.controlState.forward, false);
  }),
);

test(
  "phantom recovery does not dig or press controls after its walk times out",
  withClock(async () => {
    const w = fakeWorld();
    w.state.submerged = false;
    w.bot.oxygenLevel = 20;
    w.bot.blockAt = () => ({ name: "dirt" });
    w.bot.canDigBlock = () => true;
    const target = { ...goal(), isEnd: () => false };
    for (let i = 0; i < 2; i++) {
      const warm = safeGoto(w.asBot, target, 15_000);
      void warm.catch(() => {});
      w.finishGoto();
      await flush();
      await advance(750);
      await assert.rejects(warm, /No route/);
    }
    let digs = 0;
    let finishDig!: () => void;
    w.bot.dig = async () => {
      digs++;
      if (digs === 1) await new Promise<void>((resolve) => (finishDig = resolve));
    };

    const timedOut = track(safeGoto(w.asBot, target, 400));
    w.finishGoto();
    await flush();
    assert.equal(digs, 1);
    await advance(450);
    assert.equal(timedOut.state, "rejected");
    assert.match(String(timedOut.error), /timed out/);

    finishDig();
    await flush();
    assert.equal(digs, 1, "timed-out recovery must not start another dig");
    assert.equal(w.bot.controlState.forward, false);
    assert.equal(w.bot.controlState.jump, false);
  }),
);
