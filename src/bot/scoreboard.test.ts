import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getSessionStats, recordAction, startScoreboard } from "./scoreboard.js";

test("periodic scoreboard retains the last complete snapshot and retries failed persistence", (t) => {
  const cwd = process.cwd();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-scoreboard-"));
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  process.chdir(scratch);
  t.mock.timers.enable({ apis: ["setInterval"] });
  startScoreboard();
  const target = path.join(scratch, "logs", "sessions", getSessionStats().sessionId + ".json");
  recordAction("Atlas", "mine", "Done", true);
  t.mock.timers.tick(60_000);
  const before = fs.readFileSync(target, "utf8");
  recordAction("Atlas", "mine", "Done", true);

  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, "writeFileSync", (file: Parameters<typeof write>[0]) => {
    write(file, '{"partial":');
    throw new Error("synthetic write failure");
  });
  t.mock.timers.tick(60_000);
  fault.mock.restore();

  assert.equal(fs.readFileSync(target, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
  // No new actions: the failed snapshot alone must stay dirty for retry.
  t.mock.timers.tick(60_000);
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).perBot.Atlas.actions, 2);
});
