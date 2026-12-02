import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BulletinBoard,
  inferWorkClaim,
  updateBulletin,
  getBotStatus,
  getTeamStatus,
  formatTeamBulletin,
  formatCoordinationAdvice,
  getCoordinationSnapshot,
} from "./bulletin.js";
import type { BotStatus } from "./bulletin.js";

const NOW = 1_700_000_000_000;

function status(name: string, action = "mining iron", thought = "digging", timestamp = NOW): BotStatus {
  return {
    name,
    action,
    position: { x: 12.4, y: 64.2, z: -8.7 },
    thought,
    health: 20,
    food: 18,
    timestamp,
  };
}

test("bulletin: status writes are readable and teammates exclude the requester", () => {
  const board = new BulletinBoard();
  board.updateStatus(status("Forge"));
  board.updateStatus(status("Flora", "smelting", "tending the furnace"));

  assert.deepEqual(board.getStatus("Forge"), status("Forge"));
  assert.deepEqual(board.getTeamStatus("Forge"), [status("Flora", "smelting", "tending the furnace")]);
  assert.equal(board.getTeamStatus("Flora").length, 1);
  assert.equal(board.getStatus("Mason"), undefined);
});

test("bulletin: a later status replaces the earlier entry", () => {
  const board = new BulletinBoard();
  board.updateStatus(status("Forge", "mining iron", "first vein"));
  board.updateStatus(status("Forge", "smelting", "at the furnace", NOW + 1000));

  assert.equal(board.getStatus("Forge")?.action, "smelting");
  assert.equal(board.getStatus("Forge")?.thought, "at the furnace");
});

test("bulletin: formatted team status marks older entries as stale", () => {
  const board = new BulletinBoard();
  board.updateStatus(status("Forge", "mining iron", "digging", NOW));
  board.updateStatus(status("Flora", "smelting", "furnace", NOW - 40_000));

  const text = board.formatTeamBulletin("Mason", NOW);
  assert.match(text, /TEAM STATUS \(live\):/);
  assert.match(text, /- Forge: mining iron at \(12, 64, -9\) — "digging"/);
  assert.match(text, /- Flora: smelting at \(12, 64, -9\) — "furnace" \[stale\]/);
  assert.doesNotMatch(text, /Mason/);
});

test("bulletin: work claims collide only on the same activity and target", () => {
  const board = new BulletinBoard();
  board.claimWork("Forge", { activity: "mining", target: "iron_ore" }, NOW);
  board.claimWork("Flora", { activity: "mining", target: "raw_iron" }, NOW);

  const snapshot = board.snapshot("Flora", NOW);
  assert.deepEqual(
    snapshot.duplicates.map((entry) => entry.name),
    ["Forge"],
  );
  assert.equal(snapshot.duplicates[0].claim.target, "iron_ore");

  board.claimWork("Flora", { activity: "mining", target: "coal" }, NOW);
  assert.equal(board.snapshot("Flora", NOW).duplicates.length, 0, "a different ore is not duplicate work");

  board.claimWork("Forge", { activity: "mining", target: "coal" }, NOW);
  assert.equal(board.snapshot("Flora", NOW).duplicates.length, 1, "coal miners now overlap");

  board.releaseWork("Forge");
  assert.equal(board.snapshot("Flora", NOW).duplicates.length, 0);
});

test("bulletin: stale and targetless claims never count as duplicate work", () => {
  const board = new BulletinBoard();
  board.claimWork("Forge", { activity: "mining", target: "iron" }, NOW - 31_000);
  board.claimWork("Atlas", { activity: "mining" }, NOW);
  board.claimWork("Flora", { activity: "mining", target: "iron" }, NOW);

  assert.equal(board.snapshot("Flora", NOW).duplicates.length, 0);
  assert.equal(board.getWorkClaim("Forge", NOW), undefined, "an expired claim is pruned on read");
});

test("bulletin: duplicate work is phrased as a decision hint", () => {
  const board = new BulletinBoard();
  board.claimWork("Forge", { activity: "mining", target: "iron" }, NOW);
  board.claimWork("Flora", { activity: "mining", target: "iron" }, NOW);

  const advice = board.formatCoordinationAdvice("Flora", NOW);
  assert.match(advice, /AVOID DUPLICATE WORK:/);
  assert.match(advice, /- Forge is already mining iron; pick another target or support them/);
  assert.doesNotMatch(advice, /Flora is already/);
  const idleAdvice = board.formatCoordinationAdvice("Mason", NOW);
  assert.doesNotMatch(idleAdvice, /AVOID DUPLICATE WORK:/, "an idle teammate gets no duplicate hint");
  assert.match(idleAdvice, /ACTIVE TEAM WORK:\n- Forge is mining iron/);
});

test("bulletin: replaces only an identical request and clears it independently", () => {
  const board = new BulletinBoard();
  board.requestResource("Flora", { resource: "raw_iron", count: 8, reason: "smelting" }, NOW);
  board.requestResource("Flora", { resource: "iron_ore", count: 2 }, NOW + 1000);
  board.requestResource("Flora", { resource: " raw_iron ", count: 4 }, NOW + 1000);
  board.requestResource("Flora", { resource: "wood", count: 4 }, NOW);

  const snapshot = board.snapshot("Forge", NOW + 1000);
  const iron = snapshot.requests.filter((entry) => entry.request.resource === "iron_ore");
  assert.equal(iron.length, 1);
  assert.equal(iron[0].request.count, 2);
  assert.deepEqual(
    snapshot.requests.filter((entry) => entry.request.resource === "raw_iron").map(({ request }) => request.count),
    [4],
  );
  assert.equal(snapshot.requests.filter((entry) => entry.request.resource === "wood").length, 1);

  board.clearResourceRequest("Flora", "iron_ore");
  assert.deepEqual(
    board
      .snapshot("Forge", NOW + 1000)
      .requests.map(({ request }) => request.resource)
      .sort(),
    ["raw_iron", "wood"],
  );
});

test("bulletin: one offer per resource and clearing does not touch other offers", () => {
  const board = new BulletinBoard();
  board.offerResource("Forge", { resource: "raw_iron", count: 3 }, NOW);
  board.offerResource("Forge", { resource: "raw_iron", count: 8, location: { x: 1, y: 2, z: 3 } }, NOW + 1000);
  board.offerResource("Forge", { resource: "cobblestone", count: 16 }, NOW);
  board.requestResource("Flora", { resource: "raw_iron", count: 8 }, NOW);

  let snapshot = board.snapshot("Flora", NOW + 1000);
  const iron = snapshot.handoffs.filter((entry) => entry.resource === "raw_iron");
  assert.equal(iron.length, 1);
  assert.equal(iron[0].offer.count, 8);

  board.clearResourceOffer("Forge", "iron_ore");
  assert.equal(board.snapshot("Flora", NOW + 1000).handoffs.length, 1);
  board.clearResourceOffer("Forge", "raw_iron");
  snapshot = board.snapshot("Flora", NOW + 1000);
  assert.equal(snapshot.handoffs.filter((entry) => entry.resource === "raw_iron").length, 0);
  assert.equal(snapshot.handoffs.length, 0);
});

test("bulletin: a teammate's offer fills my request and appears in the advice", () => {
  const board = new BulletinBoard();
  board.updateStatus(status("Forge", "deposit_stash", "banking ore"));
  board.requestResource("Flora", { resource: "raw_iron", count: 8, reason: "smelting" }, NOW);
  board.offerResource("Forge", { resource: "raw_iron", count: 8, location: { x: 278, y: 64, z: -314 } }, NOW);

  const snapshot = board.snapshot("Flora", NOW);
  assert.equal(snapshot.handoffs.length, 1);
  assert.equal(snapshot.handoffs[0].from, "Forge");
  assert.equal(snapshot.handoffs[0].to, "Flora");

  const advice = board.formatCoordinationAdvice("Flora", NOW);
  assert.match(advice, /HANDOFF OPPORTUNITIES:/);
  assert.match(advice, /- Forge has 8 raw_iron at \(278, 64, -314\) for Flora/);
});

test("bulletin: my offer can satisfy a teammate's request in the other direction", () => {
  const board = new BulletinBoard();
  board.offerResource("Forge", { resource: "raw_iron", count: 4 }, NOW);
  board.requestResource("Flora", { resource: "raw_iron", count: 4, reason: "smelting" }, NOW);

  const handoffs = board.snapshot("Forge", NOW).handoffs;
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].from, "Forge");
  assert.equal(handoffs[0].to, "Flora");
  assert.match(board.formatCoordinationAdvice("Forge", NOW), /for Flora/);
});

test("bulletin: advice lists other bots' requests but never my own", () => {
  const board = new BulletinBoard();
  board.requestResource("Forge", { resource: "wood", count: 6, reason: "building" }, NOW);
  board.requestResource("Flora", { resource: "iron", count: 2 }, NOW);

  const advice = board.formatCoordinationAdvice("Forge", NOW);
  assert.match(advice, /TEAM REQUESTS:/);
  assert.match(advice, /- Flora needs iron x2/);
  assert.doesNotMatch(advice, /Forge needs wood/);
});

test("bulletin: expired requests, offers and work claims produce no advice", () => {
  const board = new BulletinBoard();
  board.requestResource("Flora", { resource: "wood", count: 4 }, NOW - 121_000);
  board.offerResource("Forge", { resource: "raw_iron", count: 2 }, NOW - 121_000);
  board.claimWork("Forge", { activity: "mining", target: "coal" }, NOW - 31_000);

  assert.equal(board.formatCoordinationAdvice("Flora", NOW), "");
  assert.deepEqual(board.snapshot("Flora", NOW), { duplicates: [], handoffs: [], requests: [] });
});

test("bulletin: inferWorkClaim uses the action, its params, then the goal", () => {
  assert.deepEqual(inferWorkClaim({ action: "mine_block", params: { blockType: "iron_ore" } }), {
    activity: "mining",
    target: "iron",
  });
  assert.deepEqual(inferWorkClaim({ action: "mine_block", goal: "mine diamond" }), {
    activity: "mining",
    target: "diamond",
  });
  assert.deepEqual(inferWorkClaim({ action: "gather_wood", params: {} }), {
    activity: "gathering",
    target: "wood",
  });
  assert.deepEqual(inferWorkClaim({ action: "craft", params: { item: "stone_pickaxe" } }), {
    activity: "crafting",
    target: "stone_pickaxe",
  });
  assert.deepEqual(inferWorkClaim({ action: "build_shelter", params: {} }), { activity: "building" });
  assert.deepEqual(inferWorkClaim({ action: "attack", params: {} }), { activity: "fighting" });
  assert.equal(inferWorkClaim({ action: "eat", params: {} }), null);
  assert.equal(inferWorkClaim({ action: "go_to", goal: "mine iron" }), null);
});

test("bulletin: module exports share the singleton board used by the bots", () => {
  updateBulletin(status("Tester", "mining iron", "testing"));
  assert.equal(getBotStatus("Tester")?.action, "mining iron");
  assert.equal(
    getTeamStatus("Other").some((entry) => entry.name === "Tester"),
    true,
  );
  assert.equal(
    getTeamStatus("Tester").some((entry) => entry.name === "Tester"),
    false,
  );
  assert.match(formatTeamBulletin("Other", NOW), /Tester: mining iron/);
  assert.equal(getCoordinationSnapshot("Tester", NOW).requests.length >= 0, true);
  assert.equal(typeof formatCoordinationAdvice("Tester", NOW), "string");
});
