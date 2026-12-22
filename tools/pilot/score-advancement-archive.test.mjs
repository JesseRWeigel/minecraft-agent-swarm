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

console.log("16 archived CLI subprocess checks passed");
