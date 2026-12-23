import { constants, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const cmd=fileURLToPath(new URL("./score-advancement-archive.mjs",import.meta.url));
const a="11111111-1111-1111-1111-111111111111", b="22222222-2222-2222-2222-222222222222", ids=["minecraft:story/mine_stone","minecraft:story/upgrade_tools"];
const catalogSha256=createHash("sha256").update(JSON.stringify(ids)).digest("hex");
const expected={trialId:"test",serverInstanceId:"server",loadedWorldSha256:"a".repeat(64),startTick:0,endTick:5,playerUuids:[a,b],catalog:ids};
const row=(playerUuid,phase,list=[])=>({playerUuid,phase,tick:phase==="before"?0:5,trialId:"test",serverInstanceId:"server",loadedWorldSha256:"a".repeat(64),complete:true,catalogSha256,save:{DataVersion:4189,...Object.fromEntries(list.map(id=>[id,{done:true,criteria:{ok:"stamp"}}]))}});
const fixture={schemaVersion:1,expected,before:[row(a,"before"),row(b,"before")],after:[row(a,"after",ids),row(b,"after",[ids[0]])]};
const invoke=(x,valid,count)=>{const r=spawnSync(process.execPath,[cmd],{input:typeof x==="string"?x:JSON.stringify(x),encoding:"utf8"}); assert.equal(r.status,valid?0:1,r.stderr); if(valid)assert.equal(JSON.parse(r.stdout).count,count); else {assert.equal(r.stdout,"");assert.equal(JSON.parse(r.stderr).status,"unscored")}};
invoke(fixture,true,2);
invoke({...fixture,after:[row(a,"after"),row(b,"after")]},true,0);
invoke({...fixture,after:[fixture.after[0]]},false);
invoke({...fixture,after:[fixture.after[0],fixture.after[0]]},false);
invoke({...fixture,after:[{...fixture.after[0],completed:ids,save:{DataVersion:1}},fixture.after[1]]},false);
invoke({...fixture,after:[{...fixture.after[0],catalogSha256:"a".repeat(64)},fixture.after[1]]},false);
invoke({...fixture,after:[{...fixture.after[0],loadedWorldSha256:"b".repeat(64)},fixture.after[1]]},false);
invoke({...fixture,before:[row(a,"before",[ids[0]]),row(b,"before")]},false);
invoke("{",false);
invoke({...fixture,schemaVersion:2},false);
const malformed = Buffer.from(JSON.stringify(fixture));
malformed[0] = 255;
const malformedRun = spawnSync(process.execPath, [cmd], { input: malformed, encoding: "utf8" });
assert.equal(malformedRun.status, 1);
assert.equal(JSON.parse(malformedRun.stderr).status, "unscored");
const oversized = spawnSync(process.execPath, [cmd], { input: Buffer.alloc(8 * 1024 * 1024 + 1, 32), encoding: "utf8" });
assert.equal(oversized.status, 1);
assert.match(JSON.parse(oversized.stderr).reason, /exceeds 8 MiB/);

const coordinates = {
  trialId: "other-trial", serverInstanceId: "other-server",
  loadedWorldSha256: "b".repeat(64), startTick: 10, endTick: 20,
};
const bind = (rows, tick) => rows.map((entry) => ({
  ...entry, trialId: coordinates.trialId, serverInstanceId: coordinates.serverInstanceId,
  loadedWorldSha256: coordinates.loadedWorldSha256, tick,
}));
const other = {
  ...fixture,
  expected: { ...fixture.expected, ...coordinates },
  before: bind(fixture.before, coordinates.startTick),
  after: bind(fixture.after, coordinates.endTick),
};
const result = (entry) => {
  const r = spawnSync(process.execPath, [cmd], { input: JSON.stringify(entry), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const firstResult = result(fixture), otherResult = result(other);
assert.deepEqual(firstResult.earned, otherResult.earned);
assert.deepEqual(firstResult.trial, {
  trialId: "test", serverInstanceId: "server", loadedWorldSha256: "a".repeat(64), startTick: 0, endTick: 5,
});
assert.deepEqual(otherResult.trial, coordinates);

// A complete capture can contain game progress without earning any scored ID.
const unscoredRecipe = "minecraft:recipes/tools/stone_pickaxe";
const recipeProgress = row(a, "after", [unscoredRecipe]);
const zeroArchive = {
  ...fixture,
  after: [
    {
      ...recipeProgress,
      save: {
        ...recipeProgress.save,
        [ids[0]]: { done: false, criteria: { started: "stamp" } },
      },
    },
    row(b, "after"),
  ],
};
assert.deepEqual(result(zeroArchive), {
  status: "scored",
  trial: firstResult.trial,
  earned: [],
  players: [{ playerUuid: a, earned: [] }, { playerUuid: b, earned: [] }],
  catalogSha256,
  count: 0,
});
// Otherwise identical saves from the wrong terminal tick must not become zero.
const wrongTick = {
  ...zeroArchive,
  after: [{ ...zeroArchive.after[0], tick: expected.endTick - 1 }, zeroArchive.after[1]],
};
const wrongTickRun = spawnSync(process.execPath, [cmd], {
  input: JSON.stringify(wrongTick), encoding: "utf8",
});
assert.equal(wrongTickRun.status, 1);
assert.equal(wrongTickRun.stdout, "");
assert.deepEqual(JSON.parse(wrongTickRun.stderr), {
  status: "unscored",
  reason: "Mismatched or incomplete after advancement snapshot",
});

console.log("16 archived scorer CLI subprocess checks passed");

// A separately held digest binds the exact artifact, even if a replacement
// archive is internally consistent and would otherwise receive a score.
const pinnedInput = Buffer.from(JSON.stringify(fixture));
const pin = createHash("sha256").update(pinnedInput).digest("hex");
const pinned = (input, args = ["--archive-sha256", pin]) =>
  spawnSync(process.execPath, [cmd, ...args], { input, encoding: "utf8" });
const pinnedResult = pinned(pinnedInput);
assert.equal(pinnedResult.status, 0, pinnedResult.stderr);
assert.deepEqual(JSON.parse(pinnedResult.stdout), { ...firstResult, archiveSha256: pin });
const zeroBytes = Buffer.from(JSON.stringify(zeroArchive));
const zeroPin = createHash("sha256").update(zeroBytes).digest("hex");
const pinnedZero = pinned(zeroBytes, ["--archive-sha256", zeroPin]);
assert.equal(pinnedZero.status, 0, pinnedZero.stderr);
assert.deepEqual(JSON.parse(pinnedZero.stdout), { ...result(zeroArchive), archiveSha256: zeroPin });
const rejectPin = (run, reason) => {
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(JSON.parse(run.stderr).reason, reason);
};
rejectPin(pinned(JSON.stringify(other)), /does not match independently pinned digest/);
rejectPin(pinned(JSON.stringify(zeroArchive)), /does not match independently pinned digest/);
rejectPin(pinned(Buffer.concat([pinnedInput, Buffer.from("\n")])), /does not match independently pinned digest/);
rejectPin(pinned(pinnedInput, ["--archive-sha256"]), /Expected no arguments/);
rejectPin(pinned(pinnedInput, ["--archive-sha256", "a".repeat(63)]), /Expected no arguments/);
rejectPin(pinned(pinnedInput, ["--archive-sha256", "a".repeat(64) + "\n"]), /Expected no arguments/);
rejectPin(pinned(pinnedInput, ["--unexpected", pin]), /Expected no arguments/);
console.log("10 pinned artifact scorer CLI subprocess checks passed (including unpinned zero comparison)");
// A correct independent pin must not turn contradictory evidence into a score.
const archiveText = JSON.stringify(fixture);
for (const ambiguous of [
  archiveText.replace('"done":true', '"done":false,"done":true'),
  archiveText.replace('"done":true', '"d\\u006fne":false,"done":true'),
  archiveText.replace('"trialId":"test"', '"trialId":"wrong","trialId" : "test"'),
  archiveText.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
]) {
  const ambiguousPin = createHash("sha256").update(ambiguous).digest("hex");
  rejectPin(pinned(ambiguous, ["--archive-sha256", ambiguousPin]), /Duplicate JSON object member/);
  invoke(ambiguous, false);
}
// Repeated names in different objects and structural characters inside
// escaped strings are legitimate and must not be mistaken for duplicates.
const escapedValue = structuredClone(fixture);
escapedValue.after[0].save[ids[0]].criteria.ok = 'value "}\\{ [ ] : "done"';
invoke(escapedValue, true, 2);
console.log("9 duplicate-member scorer checks passed");

if (process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" &&
    typeof constants.O_NONBLOCK === "number") {
  // Exercise the scorer with two separately staged Java save directories.
  // This fixture models host custody only; it does not observe live server ticks.
  const captureRoot = mkdtempSync(join(tmpdir(), "swarm-advancement-capture-"));
  try {
    const savePath = (phase, uuid) => join(captureRoot, phase, uuid + ".json");
    const advancement = ids[0];
    const record = { done: true, criteria: { get_stone: "2026-12-22 06:09:23 +0000" } };
    for (const phase of ["before", "after"]) {
      mkdirSync(join(captureRoot, phase));
      for (const uuid of [a, b]) {
        const save = { DataVersion: 4189 };
        if (phase === "after" && uuid === b) save[advancement] = record;
        writeFileSync(savePath(phase, uuid), JSON.stringify(save));
      }
    }
    const collector = fileURLToPath(new URL("./collect-advancement-archive.mjs", import.meta.url));
    const metadata = join(captureRoot, "expected.json");
    const beforeDir = join(captureRoot, "before");
    const afterDir = join(captureRoot, "after");
    writeFileSync(metadata, JSON.stringify(expected));
    const collect = (before = beforeDir, after = afterDir) =>
      spawnSync(process.execPath, [collector, metadata, before, after], { encoding: "utf8" });
    const collected = collect();
    assert.equal(collected.status, 0, collected.stderr);
    assert.equal(collected.stderr, "");
    const scored = spawnSync(process.execPath, [cmd], { input: collected.stdout, encoding: "utf8" });
    assert.equal(scored.status, 0, scored.stderr);
    const score = JSON.parse(scored.stdout);
    const capturePin = createHash("sha256").update(collected.stdout).digest("hex");
    const pinnedCapture = pinned(collected.stdout, ["--archive-sha256", capturePin]);
    assert.equal(pinnedCapture.status, 0, pinnedCapture.stderr);
    assert.deepEqual(JSON.parse(pinnedCapture.stdout), { ...score, archiveSha256: capturePin });
    assert.equal(score.count, 1);
    assert.deepEqual(score.earned, [advancement]);
    assert.deepEqual(score.players, [{ playerUuid: a, earned: [] }, { playerUuid: b, earned: [advancement] }]);

    // A missing save is not equivalent to an empty save for the same roster.
    rmSync(savePath("after", a));
    const invalid = (run, reason) => {
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.deepEqual(JSON.parse(run.stderr), { status: "uncollected", reason });
    };
    invalid(collect(), "Missing phase save");
    symlinkSync(savePath("before", a), savePath("after", a));
    invalid(collect(), "Unexpected phase directory entry");
    rmSync(savePath("after", a));
    writeFileSync(savePath("after", a), JSON.stringify({ DataVersion: 4189 }));
    writeFileSync(join(afterDir, "unexpected.json"), "{}");
    invalid(collect(), "Unexpected phase directory entry");
    rmSync(join(afterDir, "unexpected.json"));
    invalid(collect(beforeDir, beforeDir), "Expected distinct, non-symlink phase directories");
    // The collector must reject ambiguous Java save bytes before normalizing
    // them into a new archive; a subsequent scorer could not recover the loss.
    writeFileSync(savePath("after", a),
      '{"DataVersion":4189,"' + advancement + '":{"done":false,"done":true,"criteria":{"ok":"stamp"}}}');
    invalid(collect(), "Duplicate JSON object member in advancement evidence");
    writeFileSync(savePath("after", a), JSON.stringify({ DataVersion: 4189 }));
    writeFileSync(metadata, JSON.stringify(expected).replace('"trialId":"test"', '"trialId":"wrong","trialId":"test"'));
    invalid(collect(), "Duplicate JSON object member in advancement evidence");
    writeFileSync(metadata, JSON.stringify(expected));
    writeFileSync(savePath("after", a), "{");
    invalid(collect(), "Invalid UTF-8 JSON archive input");
    writeFileSync(savePath("after", a), Buffer.from([0xc0, 0x80]));
    invalid(collect(), "Invalid UTF-8 JSON archive input");
    writeFileSync(metadata, JSON.stringify({ ...expected, playerUuids: ["../expected", b] }));
    invalid(collect(), "Invalid trusted roster or catalog");
    writeFileSync(metadata, JSON.stringify(expected));
    truncateSync(savePath("after", a), 8 * 1024 * 1024 + 1);
    invalid(collect(), "Non-regular or oversized archive input");
    const other = join(captureRoot, "alias");
    renameSync(afterDir, other);
    symlinkSync(other, afterDir);
    invalid(collect(), "Expected distinct, non-symlink phase directories");
  } finally {
    rmSync(captureRoot, { recursive: true, force: true });
  }

  console.log("14 additional disk-backed collector/scorer subprocess checks passed");
} else {
  console.log("Disk-backed collector checks skipped: safe open flags unavailable");
}
