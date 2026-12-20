import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { completedJavaAdvancements, scoreAdvancementReceipt, scoreFreshRosterAdvancementReceipt } from "./advancement-receipt.mjs";

const expected = {
  trialId: "trial-11",
  serverInstanceId: "server-1",
  loadedWorldSha256: "a".repeat(64),
  playerUuid: "12345678-0000-4000-8000-000000000001",
  startTick: 100,
  endTick: 140,
};
const stone = "minecraft:story/mine_stone";
const tools = "minecraft:story/upgrade_tools";
const iron = "minecraft:story/smelt_iron";
const before = { ...expected, phase: "before", tick: 100, complete: true, completed: [stone] };
const after = { ...expected, phase: "after", tick: 140, complete: true, completed: [tools, stone, iron] };

test("counts only newly earned IDs and sorts them", () => {
  assert.deepEqual(scoreAdvancementReceipt(expected, before, after), { earned: [iron, tools] });
  assert.deepEqual(scoreAdvancementReceipt(expected, before, { ...after, completed: [stone] }), { earned: [] });
});

test("rejects foreign, stale, late or incomplete evidence", () => {
  for (const changes of [
    { trialId: "trial-12" },
    { serverInstanceId: "server-2" },
    { loadedWorldSha256: "b".repeat(64) },
    { playerUuid: "12345678-0000-4000-8000-000000000002" },
    { phase: "before" }, { tick: 139 }, { tick: 141 }, { complete: false },
  ]) {
    assert.throws(() => scoreAdvancementReceipt(expected, before, { ...after, ...changes }), /snapshot/);
  }
  assert.throws(() => scoreAdvancementReceipt(expected, { ...before, complete: false }, after), /before/);
});

test("rejects duplicate IDs, malformed lists and revocations", () => {
  for (const completed of [[stone, stone], ["Story/Mine_stone"], [true], [stone + "\n"], null]) {
    assert.throws(() => scoreAdvancementReceipt(expected, before, { ...after, completed }), /list/);
  }
  assert.throws(() => scoreAdvancementReceipt(expected, before, { ...after, completed: [iron] }), /disappeared/);
});

test("rejects malformed declared window", () => {
  assert.throws(() => scoreAdvancementReceipt({ ...expected, endTick: 99 }, before, after), /trusted/);
});

const criterion = { criteria: { collected: "2026-12-20 02:00:00 +0000" } };
const savedStone = { ...criterion, done: true };
const savedTools = { ...criterion, done: true };

test("pinned Java save contributes only genuinely completed IDs to an existing receipt", () => {
  const prior = completedJavaAdvancements({ DataVersion: 4189, [stone]: savedStone });
  const later = completedJavaAdvancements({
    DataVersion: 4189, [stone]: savedStone, [tools]: savedTools, [iron]: { ...criterion, done: false },
    "minecraft:story/root": { done: false },
  });
  assert.deepEqual(scoreAdvancementReceipt(expected, { ...before, completed: prior },
    { ...after, completed: later }), { earned: [tools] });
  assert.deepEqual(completedJavaAdvancements({ DataVersion: 4189 }), []);
});

test("unversioned, wrong-version or corrupt saves do not become empty or successful observations", () => {
  for (const input of [null, [], {}, { DataVersion: 4188 }, { DataVersion: "4189" }]) {
    assert.throws(() => completedJavaAdvancements(input), /DataVersion 4189/);
  }
  for (const bad of [null, {}, { ...criterion, done: "true" },
    { done: true }, { done: false, criteria: null }, { done: true, criteria: {} }, { done: true, criteria: { collected: 1 } }]) {
    assert.throws(() => completedJavaAdvancements({ DataVersion: 4189, [stone]: bad }), /Malformed/);
  }
  assert.throws(() => completedJavaAdvancements({ DataVersion: 4189, done: savedStone }), /Malformed/);
});

const secondUuid = "12345678-0000-4000-8000-000000000002";
const roster = { ...expected, playerUuids: [secondUuid, expected.playerUuid], catalog: [tools, stone] };
const catalogSha256 = createHash("sha256").update(JSON.stringify([stone, tools])).digest("hex");
const snapshotsBefore = [
  { ...before, completed: [], catalogSha256 },
  { ...before, playerUuid: secondUuid, completed: [], catalogSha256 },
];
const snapshotsAfter = [
  { ...after, completed: [stone, iron], catalogSha256 },
  { ...after, playerUuid: secondUuid, completed: [tools, stone], catalogSha256 },
];

test("scores unique catalog IDs across the exact roster and retains per-player details", () => {
  assert.deepEqual(scoreFreshRosterAdvancementReceipt(roster, [...snapshotsBefore].reverse(), snapshotsAfter), {
    earned: [stone, tools],
    players: [
      { playerUuid: expected.playerUuid, earned: [stone] },
      { playerUuid: secondUuid, earned: [stone, tools] },
    ],
    catalogSha256,
  });
});

test("a fully observed score of zero differs from unscored evidence", () => {
  assert.deepEqual(scoreFreshRosterAdvancementReceipt(roster, snapshotsBefore,
    snapshotsAfter.map((snapshot) => ({ ...snapshot, completed: [] }))).earned, []);
  for (const bad of [
    [snapshotsAfter[0]],
    [snapshotsAfter[0], snapshotsAfter[0]],
    [...snapshotsAfter, snapshotsAfter[0]],
    [snapshotsAfter[0], { ...snapshotsAfter[1], playerUuid: "12345678-0000-4000-8000-000000000003" }],
  ]) {
    assert.throws(() => scoreFreshRosterAdvancementReceipt(roster, snapshotsBefore, bad), /roster/);
    assert.throws(() => scoreFreshRosterAdvancementReceipt(roster, bad, snapshotsAfter), /roster/);
  }
});

test("rejects mismatched trial coordinates, catalog, incompleteness and carried-in credit", () => {
  for (const changes of [
    { trialId: "trial-12" }, { serverInstanceId: "server-2" },
    { loadedWorldSha256: "b".repeat(64) }, { tick: 139 }, { complete: false },
    { catalogSha256: "c".repeat(64) },
  ]) {
    assert.throws(() => scoreFreshRosterAdvancementReceipt(roster, snapshotsBefore,
      [snapshotsAfter[0], { ...snapshotsAfter[1], ...changes }]), /snapshot|catalog/);
  }
  assert.throws(() => scoreFreshRosterAdvancementReceipt(roster,
    [{ ...snapshotsBefore[0], completed: [stone] }, snapshotsBefore[1]], snapshotsAfter), /previously completed/);
  for (const wrong of [{ playerUuids: [secondUuid, secondUuid] }, { catalog: [stone, stone] }]) {
    assert.throws(() => scoreFreshRosterAdvancementReceipt({ ...roster, ...wrong },
      snapshotsBefore, snapshotsAfter), /trusted/);
  }
});
