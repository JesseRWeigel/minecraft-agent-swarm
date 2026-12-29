import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendSnapshot } from "./advancement-log.js";
import { offlineUUID, readTeamEarned } from "./advancement-progress.js";
import { TOTAL_ADVANCEMENTS } from "./advancement-tree.js";
import { BOT_ROSTER } from "./role.js";

const reportScript = fileURLToPath(new URL("../../scripts/advancement-report.ts", import.meta.url));

function reportFor(extra: Record<string, unknown>, teammateTimes: Record<string, string | null> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "swarm-advancement-report-"));
  try {
    const progress = path.join(root, "server", "fixture-world", "advancements");
    mkdirSync(progress, { recursive: true });
    writeFileSync(path.join(root, "server", "server.properties"), "level-name=fixture-world\n");
    const completion = { done: true, criteria: { test: "2026-01-01 10:00:00 +0000" } };
    writeFileSync(
      path.join(progress, offlineUUID("Atlas") + ".json"),
      JSON.stringify({ "minecraft:story/mine_stone": completion, ...extra }),
    );
    for (const [bot, time] of Object.entries(teammateTimes)) {
      writeFileSync(
        path.join(progress, offlineUUID(bot) + ".json"),
        JSON.stringify({ "minecraft:story/mine_stone": { done: true, criteria: time ? { test: time } : {} } }),
      );
    }
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), reportScript], {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    const report = JSON.parse(result.stdout);
    // The same server records drive the running swarm's curriculum and CSV.
    // A public report that is correct on its own is not enough if those two
    // other consumers silently count out-of-catalog achievements.
    const roster = BOT_ROSTER.map((role) => role.name);
    const serverDir = path.join(root, "server");
    const earned = readTeamEarned(roster, serverDir);
    const csv = path.join(root, "progress.csv");
    // appendSnapshot reads the default server directory; the synthetic
    // fixture is the only world in this temporary working directory.
    const cwd = process.cwd();
    try {
      process.chdir(root);
      appendSnapshot(roster, new Date("2026-01-01T12:00:00Z"), csv);
    } finally {
      process.chdir(cwd);
    }
    const [header, row] = readFileSync(csv, "utf8").trim().split("\n");
    const fields = Object.fromEntries(header.split(",").map((key, index) => [key, row.split(",")[index]]));
    assert.equal(Number(fields.total), report.earned);
    assert.equal(Number(fields.possible), report.total);
    for (const category of ["story", "nether", "end", "adventure", "husbandry"]) {
      assert.equal(Number(fields[category]), report.categories[category].earned, category);
    }
    assert.deepEqual([...earned].sort(), report.entries.map(({ id }: { id: string }) => id).sort());
    return report;
  } finally {
    rmSync(root, { recursive: true });
  }
}

for (const id of [
  "minecraft:story/future_advancement",
  "minecraft:future/new_root",
  "custom:story/root",
  "story/root",
  "minecraft:recipes/misc/charcoal",
]) {
  test(`advancement report excludes ${id} from the tracked total`, () => {
    const report = reportFor({
      [id]: { done: true, criteria: { test: "2026-01-01 11:00:00 +0000" } },
    });
    assert.equal(report.earned, 1);
    assert.equal(report.total, TOTAL_ADVANCEMENTS);
    assert.equal(report.categories.story.earned, 1);
    assert.equal(Object.hasOwn(report.categories, "future"), false);
    assert.deepEqual(
      report.entries.map(({ id }: { id: string }) => id),
      ["story/mine_stone"],
    );
    assert.deepEqual(report.entries[0].by, ["Atlas"]);
  });
}

test("advancement report orders everyone credited by completion time, with unknown times last", () => {
  const report = reportFor(
    {},
    {
      Flora: "2026-01-01 12:00:00 +0000",
      Forge: "2026-01-01 14:00:00 +0300",
      Mason: null,
      Blade: "2026-01-01 10:00:00 +0000",
    },
  );
  assert.equal(report.earned, 1);
  assert.equal(report.entries[0].earnedAt, "2026-01-01 10:00:00 +0000");
  assert.deepEqual(report.entries[0].by, ["Atlas", "Blade", "Forge", "Flora", "Mason"]);
});

test("advancement report only credits explicitly completed advancement records", () => {
  const report = reportFor({
    "minecraft:story/root": { done: "false", criteria: { test: "2026-01-01 09:00:00 +0000" } },
    "minecraft:story/upgrade_tools": null,
  });
  assert.equal(report.earned, 1);
  assert.equal(report.entries[0].id, "story/mine_stone");
});
