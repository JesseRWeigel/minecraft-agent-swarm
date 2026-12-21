// Offline only. Usage: node tools/pilot/score-advancement-archive.mjs < archive.json
// Schema v1: {schemaVersion:1, expected, before, after}; expected is the trusted
// roster scorer configuration; each phase row contains the receipt coordinates,
// catalog SHA256, and decoded Java 1.21.4 advancement JSON under `save`.
// The archive must be independently collected; this CLI does not authenticate it.
import { completedJavaAdvancements, scoreFreshRosterAdvancementReceipt } from "./advancement-receipt.mjs";

const MAX_BYTES = 8 * 1024 * 1024;
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error("Archive exceeds 8 MiB");
    chunks.push(chunk);
  }
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (manifest?.schemaVersion !== 1) throw new Error("Expected archive schemaVersion 1");
  const decode = (rows) => {
    if (!Array.isArray(rows) || rows.length > 128) throw new Error("Invalid archive roster");
    return rows.map(({ save, ...receipt }) => ({
      ...receipt,
      completed: completedJavaAdvancements(save),
    }));
  };
  const scored = scoreFreshRosterAdvancementReceipt(
    manifest.expected, decode(manifest.before), decode(manifest.after),
  );
  const { trialId, serverInstanceId, loadedWorldSha256, startTick, endTick } = manifest.expected;
  const trial = { trialId, serverInstanceId, loadedWorldSha256, startTick, endTick };
  console.log(JSON.stringify({ status: "scored", trial, ...scored, count: scored.earned.length }));
} catch (error) {
  console.error(JSON.stringify({ status: "unscored", reason: error.message }));
  process.exitCode = 1;
}
