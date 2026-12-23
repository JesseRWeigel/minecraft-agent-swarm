// Offline, host-owned staging only. No tick, capture, or custody attestation.
// Usage: node tools/pilot/collect-advancement-archive.mjs expected.json before-dir after-dir
import { constants, lstatSync, openSync, fstatSync, readSync, closeSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { completedJavaAdvancements, parseAdvancementJson, scoreFreshRosterAdvancementReceipt } from "./advancement-receipt.mjs";

const MAX_BYTES = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
let remaining = MAX_BYTES;

function readRecord(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > remaining) throw new Error("Non-regular or oversized archive input");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const got = readSync(fd, bytes, length, bytes.length - length, null);
      if (!got) break;
      length += got;
    }
    if (length !== stat.size) throw new Error("Archive input size changed");
    remaining -= length;
    try {
      return parseAdvancementJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    } catch (error) {
      if (error.message === "Duplicate JSON object member in advancement evidence") throw error;
      throw new Error("Invalid UTF-8 JSON archive input");
    }
  } finally {
    closeSync(fd);
  }
}

try {
  if (process.argv.length !== 5) throw new Error("Expected metadata file and distinct before/after directories");
  if (process.platform === "win32" || typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
    throw new Error("This platform does not expose safe file open flags");
  }
  const [config, beforeDir, afterDir] = process.argv.slice(2);
  const { playerUuids, catalog, trialId, serverInstanceId, loadedWorldSha256, startTick, endTick } = readRecord(config);
  const expected = { playerUuids, catalog, trialId, serverInstanceId, loadedWorldSha256, startTick, endTick };
  if (!Array.isArray(playerUuids) || playerUuids.length < 1 || playerUuids.length > 128 ||
      !playerUuids.every((id) => typeof id === "string" && UUID.test(id)) ||
      new Set(playerUuids).size !== playerUuids.length ||
      !Array.isArray(catalog) || catalog.length < 1 || catalog.length > 4096) {
    throw new Error("Invalid trusted roster or catalog");
  }
  const dirs = [beforeDir, afterDir].map((path) => lstatSync(path));
  if (!dirs.every((entry) => entry.isDirectory()) ||
      (dirs[0].dev === dirs[1].dev && dirs[0].ino === dirs[1].ino)) {
    throw new Error("Expected distinct, non-symlink phase directories");
  }
  const catalogSha256 = createHash("sha256").update(JSON.stringify([...catalog].sort())).digest("hex");
  function collect(path, phase, tick) {
    const files = new Set(playerUuids.map((uuid) => uuid + ".json"));
    const handle = opendirSync(path);
    try {
      for (let entry; (entry = handle.readSync()); ) {
        if (!entry.isFile() || !files.delete(entry.name)) throw new Error("Unexpected phase directory entry");
      }
      if (files.size) throw new Error("Missing phase save");
    } finally {
      handle.closeSync();
    }
    return [...playerUuids].sort().map((playerUuid) => ({
      phase, tick, playerUuid, trialId, serverInstanceId, loadedWorldSha256, catalogSha256,
      complete: true, save: readRecord(join(path, playerUuid + ".json")),
    }));
  }
  const before = collect(beforeDir, "before", startTick);
  const after = collect(afterDir, "after", endTick);
  const decode = (rows) => rows.map(({ save, ...row }) => ({ ...row, completed: completedJavaAdvancements(save) }));
  scoreFreshRosterAdvancementReceipt(expected, decode(before), decode(after));
  const payload = JSON.stringify({ schemaVersion: 1, expected, before, after }) + "\n";
  if (Buffer.byteLength(payload) > MAX_BYTES) throw new Error("Collected archive exceeds 8 MiB");
  process.stdout.write(payload);
} catch (error) {
  process.stderr.write(JSON.stringify({ status: "uncollected", reason: error.message }) + "\n");
  process.exitCode = 1;
}
