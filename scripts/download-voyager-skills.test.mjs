import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const revision = "55e45a880755d0c8c66ca7fb5fe7962ac8974f89";
const source = "function example() {}\n";
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(source)}\0`).update(source).digest("hex");
const directory = "skill_library/trial1/skill/code";
const listing = `https://api.github.com/repos/MineDojo/Voyager/contents/${directory}?ref=${revision}`;
const raw = `https://raw.githubusercontent.com/MineDojo/Voyager/${revision}/${directory}/example.js`;

function run(t, scenario, existing) {
  const root = mkdtempSync(path.join(tmpdir(), "voyager-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = path.join(root, "skills/voyager");
  mkdirSync(dest, { recursive: true });
  mkdirSync(path.join(root, "scripts"));
  const entry = path.join(root, "scripts/download-voyager-skills.mjs");
  copyFileSync(new URL("./download-voyager-skills.mjs", import.meta.url), entry);
  if (existing !== undefined) writeFileSync(path.join(dest, "example.js"), existing);
  const mock = path.join(root, "fetch.mjs");
  writeFileSync(mock, `
    globalThis.fetch = async (url) => {
      if (url.startsWith("https://api.github.com/")) {
        if (${JSON.stringify(scenario)} === "pin" && url !== ${JSON.stringify(listing)}) throw Error("unpinned listing");
        return new Response(JSON.stringify([{name:"example.js",type:"file",sha:${JSON.stringify(blob)},download_url:${JSON.stringify(raw)}}]));
      }
      if (url !== ${JSON.stringify(raw)}) throw Error("unexpected raw URL");
      return new Response(${JSON.stringify(scenario)} === "corrupt" ? "different bytes" : ${JSON.stringify(source)}, {status:${scenario === "http" ? 503 : 200}});
    };
  `);
  const result = spawnSync(process.execPath, ["--import", mock, entry], { encoding: "utf8" });
  return { result, files: readdirSync(dest), read: () => readFileSync(path.join(dest, "example.js"), "utf8") };
}

test("pinned upstream imports exact content into an unused name", t => {
  const { result, files, read } = run(t, "pin");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(files, ["example.js"]);
  assert.equal(read(), source);
});

for (const scenario of ["http", "corrupt"]) {
  test(`rejects ${scenario} response before writing executable files`, t => {
    const { result, files } = run(t, scenario);
    assert.notEqual(result.status, 0);
    assert.deepEqual(files, []);
  });
}

test("preserves locally authored content instead of replacing it", t => {
  const { result, read } = run(t, "ok", "// local reviewed code\n");
  assert.notEqual(result.status, 0);
  assert.equal(read(), "// local reviewed code\n");
});

test("already installed exact content succeeds without replacing it", t => {
  const { result, read } = run(t, "ok", source);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(), source);
});
