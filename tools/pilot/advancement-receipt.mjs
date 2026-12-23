import { createHash } from "node:crypto";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;
const PLAYER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
const DIGEST = /^[a-f0-9]{64}(?![\s\S])/;
const ADVANCEMENT = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?![\s\S])/;
const IDENTITY = {
  trialId: ID,
  serverInstanceId: ID,
  loadedWorldSha256: DIGEST,
  playerUuid: PLAYER,
};

function readSnapshot(snapshot, expected, phase, tick) {
  if (
    snapshot?.phase !== phase ||
    snapshot?.tick !== tick ||
    snapshot?.complete !== true ||
    Object.keys(IDENTITY).some((key) => snapshot[key] !== expected[key])
  ) {
    throw new Error(`Mismatched or incomplete ${phase} advancement snapshot`);
  }
  const { completed } = snapshot;
  if (
    !Array.isArray(completed) ||
    completed.length > 4096 ||
    ![...completed].every((id) => typeof id === "string" && id.length <= 256 && ADVANCEMENT.test(id)) ||
    new Set(completed).size !== completed.length
  ) {
    throw new Error(`Invalid ${phase} advancement list`);
  }
  return new Set(completed);
}

// Call only on records from the independent server-side observer, never agent output.
// This pure check does not collect evidence or authenticate the observer.
export function scoreAdvancementReceipt(expected, before, after) {
  if (
    Object.entries(IDENTITY).some(([key, pattern]) => {
      return typeof expected?.[key] !== "string" || !pattern.test(expected[key]);
    }) ||
    !Number.isSafeInteger(expected.startTick) ||
    !Number.isSafeInteger(expected.endTick) ||
    expected.startTick < 0 ||
    expected.endTick <= expected.startTick
  ) {
    throw new Error("Invalid trusted advancement trial identity or scoring window");
  }
  const initial = readSnapshot(before, expected, "before", expected.startTick);
  const final = readSnapshot(after, expected, "after", expected.endTick);
  for (const id of initial) {
    if (!final.has(id)) throw new Error("Previously completed advancement disappeared");
  }
  return { earned: [...final].filter((id) => !initial.has(id)).sort() };
}

// JSON.parse accepts duplicate object member names and keeps only the last
// value. For evidence, contradictory fields must not silently earn credit.
// First use the native parser for syntax and then inspect the original text
// for duplicate decoded keys, scoped to each object. No recursive parsing.
export function parseAdvancementJson(text) {
  const result = JSON.parse(text);
  const stack = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "{") stack.push(new Set());
    else if (char === "[") stack.push(null);
    else if (char === "}" || char === "]") stack.pop();
    else if (char === '"') {
      const start = index++;
      // Native parsing already established balanced quotes and valid escapes.
      while (text[index] !== '"') {
        if (text[index] === "\\") index++;
        index++;
      }
      let next = index + 1;
      while (next < text.length && /[ \t\n\r]/.test(text[next])) next++;
      if (text[next] === ":") {
        const key = JSON.parse(text.slice(start, index + 1));
        const keys = stack[stack.length - 1];
        if (keys.has(key)) throw new Error("Duplicate JSON object member in advancement evidence");
        keys.add(key);
      }
    }
  }
  return result;
}

const JAVA_1_21_4_DATA_VERSION = 4189;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Pass decoded, independently collected single-player save data. This
// translates content only; it cannot establish identity, tick or completeness.
export function completedJavaAdvancements(save) {
  if (!isRecord(save) || !Object.hasOwn(save, "DataVersion") ||
      save.DataVersion !== JAVA_1_21_4_DATA_VERSION) {
    throw new Error("Expected a Java 1.21.4 advancement save (DataVersion 4189)");
  }
  const entries = Object.entries(save).filter(([id]) => id !== "DataVersion");
  if (entries.length > 4096) throw new Error("Advancement save exceeds record limit");
  const completed = [];
  for (const [id, record] of entries) {
    if (id.length > 256 || !ADVANCEMENT.test(id) || !isRecord(record) ||
        !Object.hasOwn(record, "done") || typeof record.done !== "boolean" ||
        (Object.hasOwn(record, "criteria") && !isRecord(record.criteria))) {
      throw new Error("Malformed advancement save record");
    }
    // Java 1.21.4 omits criteria when the codec’s default empty map applies.
    const stamps = Object.hasOwn(record, "criteria") ? Object.values(record.criteria) : [];
    if (stamps.some((stamp) => typeof stamp !== "string" || stamp.length === 0) ||
        (record.done && stamps.length === 0)) {
      throw new Error("Malformed advancement criteria");
    }
    if (record.done) completed.push(id);
  }
  return completed.sort();
}

// Trusted run metadata supplies the exact roster and scored catalog. Phase
// snapshots must come from the independent observer, not the agents.
export function scoreFreshRosterAdvancementReceipt(expected, before, after) {
  const { playerUuids, catalog } = expected ?? {};
  if (
    !Array.isArray(playerUuids) || playerUuids.length === 0 || playerUuids.length > 128 ||
    ![...playerUuids].every((id) => typeof id === "string" && PLAYER.test(id)) ||
    new Set(playerUuids).size !== playerUuids.length ||
    !Array.isArray(catalog) || catalog.length === 0 || catalog.length > 4096 ||
    ![...catalog].every((id) => typeof id === "string" && id.length <= 256 && ADVANCEMENT.test(id)) ||
    new Set(catalog).size !== catalog.length
  ) {
    throw new Error("Invalid trusted advancement roster or catalog");
  }
  const roster = new Set(playerUuids);
  const scored = new Set(catalog);
  const catalogSha256 = createHash("sha256").update(JSON.stringify([...scored].sort())).digest("hex");
  const index = (snapshots, phase) => {
    if (!Array.isArray(snapshots) || snapshots.length !== roster.size) {
      throw new Error(`Missing or extra ${phase} roster evidence`);
    }
    const entries = new Map();
    for (const snapshot of snapshots) {
      if (!roster.has(snapshot?.playerUuid) || entries.has(snapshot.playerUuid) ||
          snapshot.catalogSha256 !== catalogSha256) {
        throw new Error(`Mismatched ${phase} roster or catalog evidence`);
      }
      entries.set(snapshot.playerUuid, snapshot);
    }
    return entries;
  };
  const initial = index(before, "before");
  const final = index(after, "after");
  const unique = new Set();
  const players = [...roster].sort().map((playerUuid) => {
    const prior = initial.get(playerUuid);
    const { earned } = scoreAdvancementReceipt({ ...expected, playerUuid }, prior, final.get(playerUuid));
    if (prior.completed.some((id) => scored.has(id))) {
      throw new Error("Fresh roster has a previously completed scored advancement");
    }
    const scoredEarned = earned.filter((id) => scored.has(id));
    for (const id of scoredEarned) unique.add(id);
    return { playerUuid, earned: scoredEarned };
  });
  return { earned: [...unique].sort(), players, catalogSha256 };
}
