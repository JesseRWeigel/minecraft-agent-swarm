// scripts/advancement-report.ts
//
// Emit the swarm's advancement ledger as JSON, from the server's own files.
//
// The one rule: nothing in this report is self-reported by a bot. Paper writes
// advancement completion to disk as the authority, and this reads those files
// directly — the same ground truth the curriculum uses. Timestamps are the
// earliest recorded criterion time across the team; credit goes to every bot that has
// the advancement, ordered by recorded time (unknown last). Totals cover
// the tracked catalog, not custom or newer server-only advancements.
//
// Usage:
//   npx tsx scripts/advancement-report.ts            # JSON to stdout
//   npx tsx scripts/advancement-report.ts --out FILE # write to FILE

import fs from "node:fs";
import { offlineUUID, levelName } from "../src/bot/advancement-progress.js";
import {
  ALL_ADVANCEMENTS,
  TOTAL_ADVANCEMENTS,
  getAdvancement,
  getTrackedServerAdvancement,
} from "../src/bot/advancement-tree.js";
import { BOT_ROSTER } from "../src/bot/role.js";

interface Entry {
  id: string;
  title: string;
  description: string;
  category: string;
  earnedAt: string; // original server timestamp of the earliest criterion, or empty if unknown
  by: string[]; // bots holding it, earliest first
}

interface RecordedTime {
  text: string;
  ms: number;
}

function recordedTime(text: string): RecordedTime | undefined {
  // Paper uses a space-delimited timestamp with a numeric UTC offset. Convert
  // it for ordering only; keep the original spelling in the report.
  const iso = text.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/, "$1T$2$3:$4");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(iso)) return;
  const ms = Date.parse(iso);
  if (Number.isFinite(ms)) return { text, ms };
}

function compareTimes(a?: RecordedTime, b?: RecordedTime): number {
  if (!a) return b ? 1 : 0;
  if (!b) return -1;
  return a.ms - b.ms;
}

const lvl = levelName("server");
const holders = new Map<string, Array<{ bot: string; time?: RecordedTime }>>();

for (const b of BOT_ROSTER.map((r) => r.name)) {
  const file = `server/${lvl}/advancements/${offlineUUID(b)}.json`;
  if (!fs.existsSync(file)) continue;
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
    string,
    { done?: unknown; criteria?: Record<string, string> } | null
  >;
  for (const [rawId, v] of Object.entries(data)) {
    const tracked = getTrackedServerAdvancement(rawId);
    if (!tracked || v?.done !== true) continue;
    const id = tracked.id;
    let earliest: RecordedTime | undefined;
    for (const stamp of Object.values(v.criteria ?? {})) {
      const time = typeof stamp === "string" ? recordedTime(stamp) : undefined;
      if (compareTimes(time, earliest) < 0) earliest = time;
    }
    const credited = holders.get(id) ?? [];
    credited.push({ bot: b, time: earliest });
    holders.set(id, credited);
  }
}

const sorted: Entry[] = [...holders]
  .map(([id, credited]) => {
    const node = getAdvancement(id)!;
    credited.sort((a, b) => compareTimes(a.time, b.time));
    return {
      id,
      title: node.title,
      description: node.description,
      category: node.category,
      earnedAt: credited[0].time?.text ?? "",
      by: credited.map(({ bot }) => bot),
    };
  })
  .sort((a, b) => compareTimes(recordedTime(a.earnedAt), recordedTime(b.earnedAt)));

const categories: Record<string, { earned: number; total: number }> = {};
for (const a of ALL_ADVANCEMENTS) {
  const c = (categories[a.category] ??= { earned: 0, total: 0 });
  c.total++;
}
for (const e of sorted) categories[e.category].earned++;

const report = {
  generatedAt: new Date().toISOString(),
  earned: sorted.length,
  total: TOTAL_ADVANCEMENTS,
  categories,
  entries: sorted,
};

const outFlag = process.argv.indexOf("--out");
const json = JSON.stringify(report, null, 2);
if (outFlag !== -1 && process.argv[outFlag + 1]) {
  fs.writeFileSync(process.argv[outFlag + 1], json);
  console.log(`Wrote ${sorted.length}/${TOTAL_ADVANCEMENTS} advancements to ${process.argv[outFlag + 1]}`);
} else {
  console.log(json);
}
