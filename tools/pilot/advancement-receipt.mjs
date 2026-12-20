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
