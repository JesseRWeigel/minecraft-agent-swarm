import assert from "node:assert/strict";
import test from "node:test";
import { completedJavaAdvancements, scoreAdvancementReceipt } from "./advancement-receipt.mjs";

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
