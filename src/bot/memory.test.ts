import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import { BotMemoryStore, isPreconditionFailure } from "./memory.js";

// ── Helper: create a store backed by a temp file ────────────────────────────
// Each test gets a completely fresh store with its own temp file.

function tmpStore(): { store: BotMemoryStore; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memtest-"));
  const file = path.join(dir, "test-memory.json");
  const store = new BotMemoryStore("test-memory.json");
  // Override the private memoryFile to point to our temp location
  (store as any).memoryFile = file;
  return {
    store,
    file,
    cleanup: () => {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore cleanup errors */
      }
      try {
        fs.rmdirSync(dir);
      } catch {
        /* ignore cleanup errors */
      }
    },
  };
}

// ── Save and load ───────────────────────────────────────────────────────────

test("memory: save and load round-trip", () => {
  const { store, file, cleanup } = tmpStore();
  try {
    store.addStructure("house", 10, 64, 20, "cozy cabin");
    assert.ok(fs.existsSync(file), "Memory file should exist after save");

    const store2 = new BotMemoryStore();
    (store2 as any).memoryFile = file;
    const loaded = store2.load();
    assert.equal(loaded.structures.length, 1);
    assert.equal(loaded.structures[0].type, "house");
    assert.equal(loaded.structures[0].notes, "cozy cabin");
  } finally {
    cleanup();
  }
});

// ── Structures ──────────────────────────────────────────────────────────────

test("memory: addStructure records location and type", () => {
  const { store, cleanup } = tmpStore();
  try {
    const added = store.addStructure("farm", 50, 63, 100);
    assert.equal(added, true);
    assert.equal(store.getStats().structures, 1);
  } finally {
    cleanup();
  }
});

test("memory: addStructure rejects duplicate nearby structure", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.addStructure("house", 10, 64, 20);
    const added = store.addStructure("house", 15, 64, 22); // within 10 blocks
    assert.equal(added, false);
    assert.equal(store.getStats().structures, 1);
  } finally {
    cleanup();
  }
});

test("memory: addStructure allows same type far away", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.addStructure("house", 10, 64, 20);
    const added = store.addStructure("house", 100, 64, 200);
    assert.equal(added, true);
    assert.equal(store.getStats().structures, 2);
  } finally {
    cleanup();
  }
});

test("memory: hasStructureNearby finds nearby structure", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.addStructure("mine", 50, 30, 50);
    assert.equal(store.hasStructureNearby("mine", 55, 30, 55), true);
    assert.equal(store.hasStructureNearby("mine", 200, 30, 200), false);
  } finally {
    cleanup();
  }
});

test("memory: getNearestStructure returns closest match", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.addStructure("house", 10, 64, 10);
    store.addStructure("house", 100, 64, 100);
    const nearest = store.getNearestStructure("house", 15, 15);
    assert.ok(nearest);
    assert.equal(nearest.x, 10);
  } finally {
    cleanup();
  }
});

test("memory: getNearestStructure returns null when no match", () => {
  const { store, cleanup } = tmpStore();
  try {
    const nearest = store.getNearestStructure("house", 0, 0);
    assert.equal(nearest, null);
  } finally {
    cleanup();
  }
});

// ── Deaths ──────────────────────────────────────────────────────────────────

test("memory: recordDeath stores death with cause", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordDeath(100, 64, 200, "zombie");
    assert.equal(store.getStats().deaths, 1);
  } finally {
    cleanup();
  }
});

test("memory: deaths are capped at 50 entries", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 55; i++) {
      store.recordDeath(i, 64, 0, `death_${i}`);
    }
    assert.equal(store.getStats().deaths, 50);
  } finally {
    cleanup();
  }
});

test("memory: shouldAvoidLocation detects death zone", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordDeath(100, 64, 200, "creeper");
    assert.equal(store.shouldAvoidLocation(102, 64, 202), true);
    assert.equal(store.shouldAvoidLocation(500, 64, 500), false);
  } finally {
    cleanup();
  }
});

// ── Ore discoveries ─────────────────────────────────────────────────────────

test("memory: recordOre stores unique discoveries", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordOre("diamond_ore", 10, 12, 10);
    store.recordOre("iron_ore", 20, 40, 20);
    assert.equal(store.getStats().ores, 2);
  } finally {
    cleanup();
  }
});

test("memory: recordOre deduplicates nearby same-type ore", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordOre("diamond_ore", 10, 12, 10);
    store.recordOre("diamond_ore", 12, 12, 12); // within 5 blocks
    assert.equal(store.getStats().ores, 1);
  } finally {
    cleanup();
  }
});

test("memory: recordOre allows same type far away", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordOre("diamond_ore", 10, 12, 10);
    store.recordOre("diamond_ore", 100, 12, 100); // far away
    assert.equal(store.getStats().ores, 2);
  } finally {
    cleanup();
  }
});

// ── Skill history ───────────────────────────────────────────────────────────

test("memory: recordSkillAttempt tracks success and failure", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordSkillAttempt("build_house", true, 30, "built successfully");
    store.recordSkillAttempt("build_house", false, 10, "no materials");
    const rate = store.getSkillSuccessRate("build_house");
    assert.equal(rate.totalAttempts, 2);
    assert.equal(rate.successRate, 50);
  } finally {
    cleanup();
  }
});

test("memory: getSkillSuccessRate returns -1 for unknown skill", () => {
  const { store, cleanup } = tmpStore();
  try {
    const rate = store.getSkillSuccessRate("nonexistent_skill");
    assert.equal(rate.successRate, -1);
    assert.equal(rate.totalAttempts, 0);
  } finally {
    cleanup();
  }
});

test("memory: getSkillSuccessRate computes avg duration", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordSkillAttempt("mine", true, 10, "ok");
    store.recordSkillAttempt("mine", true, 20, "ok");
    const rate = store.getSkillSuccessRate("mine");
    assert.equal(rate.avgDuration, 15);
  } finally {
    cleanup();
  }
});

test("memory: skill history capped at 100 entries", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 110; i++) {
      store.recordSkillAttempt("test_skill", true, 5, `attempt ${i}`);
    }
    assert.equal(store.getStats().skills, 100);
  } finally {
    cleanup();
  }
});

test("memory: skill with 5+ real failures is marked broken", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 6; i++) {
      store.recordSkillAttempt("dynamic_bad_skill", false, 5, "crashed hard");
    }
    const broken = store.getBrokenSkills();
    assert.ok(broken.has("dynamic_bad_skill"));
  } finally {
    cleanup();
  }
});

test("memory: precondition failures don't count as real failures for broken detection", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 6; i++) {
      store.recordSkillAttempt("dynamic_tree_skill", false, 5, "No trees found nearby");
    }
    const broken = store.getBrokenSkills();
    assert.ok(!broken.has("dynamic_tree_skill"));
  } finally {
    cleanup();
  }
});

test("memory: a missing-item refusal is a precondition, not a broken skill", () => {
  // The exact message that retired build_nether_portal at 0/9 — every one of
  // those failures was a flint shortage, not a code bug.
  assert.equal(isPreconditionFailure("Not ready for a portal: missing flint_and_steel. Craft those first."), true);
  assert.equal(isPreconditionFailure("Still missing bucket: have 0, need 1."), true);
  // Crashes stay real failures even when the trace mentions "missing".
  assert.equal(isPreconditionFailure("Crashed: Cannot read properties of undefined (missing block)"), false);
});

test("memory: portal siting and partial-frame reports are preconditions too", () => {
  // These re-retired build_nether_portal the day after the flint shortage did.
  assert.equal(
    isPreconditionFailure("No clear 4x5 space for a portal within 6 blocks. Move somewhere open and retry."),
    true,
  );
  assert.equal(
    isPreconditionFailure("Portal stalled: frame is not complete after acquiring and placing obsidian."),
    true,
  );
  assert.equal(
    isPreconditionFailure("Frame unfinished so far (Cast 3 of 15) — retry to continue this same frame."),
    true,
  );
});

test("memory: static skills are never marked broken; generated skills still are", () => {
  const { store, cleanup } = tmpStore();
  try {
    // Run 678: hunt_food and build_farm were written into brokenSkillNames
    // mid-run after five bad outings and the prompt then called them
    // "historically broken" while the swarm starved. Static skills are fixed
    // in code; only generated skills can be retired here.
    for (let i = 0; i < 6; i++) {
      store.recordSkillAttempt("build_house", false, 5, "crashed");
      store.recordSkillAttempt("hunt_food", false, 5, "The sheep got away after 0 swings.");
      store.recordSkillAttempt("craftABedUsing3WoolAnd3Planks", false, 5, "crashed");
    }
    const broken = store.getBrokenSkills();
    assert.ok(!broken.has("build_house"), "static skills never enter brokenSkillNames");
    assert.ok(!broken.has("hunt_food"), "hunt_food never enters brokenSkillNames");
    assert.ok(broken.has("craftABedUsing3WoolAnd3Planks"), "generated skills still retire after five real failures");
  } finally {
    cleanup();
  }
});

// ── Corrupted file handling ─────────────────────────────────────────────────

test("memory: corrupted JSON file is handled gracefully", () => {
  const { store, file, cleanup } = tmpStore();
  try {
    fs.writeFileSync(file, "NOT VALID JSON {{{");
    const loaded = store.load();
    assert.equal(loaded.structures.length, 0);
    assert.equal(loaded.deaths.length, 0);
  } finally {
    cleanup();
  }
});

test("memory: missing file returns default memory", () => {
  const { store, cleanup } = tmpStore();
  try {
    const loaded = store.load();
    assert.equal(loaded.structures.length, 0);
    assert.equal(loaded.skillHistory.length, 0);
  } finally {
    cleanup();
  }
});

// ── Lessons ─────────────────────────────────────────────────────────────────

test("memory: addLesson stores and caps at 20", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 25; i++) {
      store.addLesson(`Lesson ${i}`);
    }
    const ctx = store.getMemoryContext();
    assert.ok(ctx.includes("Lesson 24"));
    assert.ok(!ctx.includes("Lesson 0"));
  } finally {
    cleanup();
  }
});

// ── Season goal ─────────────────────────────────────────────────────────────

test("memory: season goal set and get", () => {
  const { store, cleanup } = tmpStore();
  try {
    assert.equal(store.getSeasonGoal(), undefined);
    store.setSeasonGoal("Build a castle");
    assert.equal(store.getSeasonGoal(), "Build a castle");
    store.clearSeasonGoal();
    assert.equal(store.getSeasonGoal(), undefined);
  } finally {
    cleanup();
  }
});

// ── getMemoryContext ────────────────────────────────────────────────────────

test("memory: getMemoryContext returns 'No memory yet.' when empty", () => {
  const { store, cleanup } = tmpStore();
  try {
    const ctx = store.getMemoryContext();
    assert.equal(ctx, "No memory yet.");
  } finally {
    cleanup();
  }
});

test("memory: getMemoryContext includes recent actions", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.recordSkillAttempt("gather_wood", true, 10, "got 5 logs");
    const ctx = store.getMemoryContext();
    assert.ok(ctx.includes("LAST"));
    assert.ok(ctx.includes("gather_wood"));
  } finally {
    cleanup();
  }
});

test("memory: getMemoryContext shows houses built", () => {
  const { store, cleanup } = tmpStore();
  try {
    store.addStructure("house", 10, 64, 20);
    const ctx = store.getMemoryContext();
    assert.ok(ctx.includes("HOUSES BUILT"));
  } finally {
    cleanup();
  }
});

// ── Static skill healing on load ────────────────────────────────────────────

test("memory: static skills are healed from brokenSkillNames on load", () => {
  const { store, file, cleanup } = tmpStore();
  try {
    const data = {
      structures: [],
      deaths: [],
      oreDiscoveries: [],
      skillHistory: [],
      lessons: [],
      lastUpdated: new Date().toISOString(),
      brokenSkillNames: ["build_house", "some_dynamic_skill"],
    };
    fs.writeFileSync(file, JSON.stringify(data));
    const loaded = store.load();
    assert.ok(!loaded.brokenSkillNames.includes("build_house"));
    assert.ok(loaded.brokenSkillNames.includes("some_dynamic_skill"));
  } finally {
    cleanup();
  }
});

// ── healBrokenSkillsFromRegistry ────────────────────────────────────────────

test("memory: healBrokenSkillsFromRegistry removes registered skills", () => {
  const { store, file, cleanup } = tmpStore();
  try {
    const data = {
      structures: [],
      deaths: [],
      oreDiscoveries: [],
      skillHistory: [],
      lessons: [],
      lastUpdated: new Date().toISOString(),
      brokenSkillNames: ["my_dynamic_skill", "other_skill"],
    };
    fs.writeFileSync(file, JSON.stringify(data));
    store.load();
    store.healBrokenSkillsFromRegistry(new Set(["my_dynamic_skill"]));
    const broken = store.getPersistentBrokenSkillNames();
    assert.ok(!broken.has("my_dynamic_skill"));
    assert.ok(broken.has("other_skill"));
  } finally {
    cleanup();
  }
});

test("a resumable hand-back is progress banked, never a failure", () => {
  // build_nether_portal re-retired itself on its own honest walking messages
  // and the gate then blocked forty invocations from a fully kitted bot. The
  // "again to continue" marker is the same protocol the auto-continue loop
  // grants — the classifier must honor it too.
  assert.equal(
    isPreconditionFailure(
      'Walking to lava at 350,-4,-308 — still 19 blocks away. invoke_skill {"skill":"build_nether_portal"} again to continue from here.',
    ),
    true,
  );
  assert.equal(
    isPreconditionFailure("Frame unfinished so far (Cast 3 of 10) — retry to continue this same frame."),
    true,
  );
  // A crash stays a crash even if the message somehow carries the marker.
  assert.equal(isPreconditionFailure("Crashed: boom again to continue"), false);
});

test("no lava nearby is the world's shortage, never the skill's defect", () => {
  assert.equal(
    isPreconditionFailure(
      'No lava source within 96 blocks even at y=67. Explore sideways through caves, then invoke_skill {"skill":"build_nether_portal"} again.',
    ),
    true,
  );
});

test("memory: two new bots do not inherit each other's local observations", () => {
  const first = tmpStore();
  const second = tmpStore();
  try {
    first.store.addLesson("fictional-private-lesson");
    first.store.addStructure("farm", 50, 63, 100);
    first.store.recordDeath(1, 60, 1, "fictional cause");
    first.store.recordOre("iron_ore", 5, 12, 5);
    first.store.recordSkillAttempt("example", true, 1, "done");
    assert.deepEqual(second.store.getStats(), { structures: 0, deaths: 0, ores: 0, skills: 0 });
    assert.equal(second.store.getMemoryContext(), "No memory yet.");
    second.store.setSeasonGoal("fictional second goal");
    assert.doesNotMatch(fs.readFileSync(second.file, "utf8"), /fictional-private-lesson|fictional cause/);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("memory: recovering from an invalid file starts empty without importing a peer's memories", () => {
  const first = tmpStore();
  const second = tmpStore();
  try {
    first.store.addLesson("fictional-canary");
    fs.writeFileSync(second.file, "not-json");
    assert.deepEqual(second.store.load().lessons, []);
    assert.equal(second.store.getMemoryContext(), "No memory yet.");
    assert.match(first.store.getMemoryContext(), /fictional-canary/);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("memory: a correction is recalled after restart and does not revive the previous value", () => {
  const { store, file, cleanup } = tmpStore();
  try {
    store.setSeasonGoal("Collect red wool");
    store.setSeasonGoal("Collect blue wool");
    const reopened = new BotMemoryStore();
    (reopened as any).memoryFile = file;
    reopened.load();
    assert.equal(reopened.getSeasonGoal(), "Collect blue wool");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /red wool/);
  } finally {
    cleanup();
  }
});

test("memory: crashed dynamic skills cannot hide behind precondition keywords in broken and context views", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 3; i++) {
      store.recordSkillAttempt("craftChest", false, 5, "craftChest failed: Cannot find crafting_table nearby");
      store.recordSkillAttempt("lightCave", false, 5, "lightCave failed: No torches in inventory");
    }

    const broken = store.getBrokenSkills();
    assert.ok(broken.has("craftChest"));
    assert.ok(broken.has("skill:craftChest"));
    assert.ok(broken.has("lightCave"));

    const ctx = store.getMemoryContext();
    assert.match(ctx, /BROKEN SKILLS[^.]*craftChest/);
    assert.doesNotMatch(ctx, /SKILLS WAITING FOR RESOURCES[^.]*craftChest/);

    const sessionBlocks = store.getSessionPreconditionBlocks();
    assert.equal(sessionBlocks.has("lightCave"), false);
  } finally {
    cleanup();
  }
});

test("memory: resumable hand-backs do not mark a dynamic skill broken in context or broken views", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (let i = 0; i < 3; i++) {
      store.recordSkillAttempt(
        "walkToLava",
        false,
        5,
        'Walking to lava at 350,-4,-308 — still 19 blocks away. invoke_skill {"skill":"walkToLava"} again to continue from here.',
      );
    }

    const broken = store.getBrokenSkills();
    assert.equal(broken.has("walkToLava"), false);

    const ctx = store.getMemoryContext();
    assert.doesNotMatch(ctx, /BROKEN SKILLS[^.]*walkToLava/);
    assert.match(ctx, /SKILLS READY TO CONTINUE[^.]*walkToLava/);
    assert.doesNotMatch(ctx, /SKILLS WAITING FOR RESOURCES[^.]*walkToLava/);
  } finally {
    cleanup();
  }
});

test("memory: resumable progress with a resource phrase never seeds a restart block", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (const skill of ["light_area", "build_farm"]) {
      store.recordSkillAttempt(skill, false, 5, "No torches in inventory.");
    }
    store.recordSkillAttempt("light_area", false, 5, "No torches used; first area finished — retry to continue.");
    store.recordSkillAttempt("build_farm", false, 5, "No water found within 96 blocks.");
    const blocks = store.getSessionPreconditionBlocks();
    assert.equal(blocks.has("light_area"), false);
    assert.match(blocks.get("build_farm") ?? "", /No water found/);
  } finally {
    cleanup();
  }
});

test("memory: repeat warning refers only to the current consecutive streak", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (const skill of ["scout", "chop", "scout", "smelt", "scout"]) {
      store.recordSkillAttempt(skill, false, 5, "no progress");
    }
    assert.doesNotMatch(store.getMemoryContext(), /WARNING/);
    for (let i = 0; i < 2; i++) store.recordSkillAttempt("scout", false, 5, "no progress");
    assert.match(store.getMemoryContext(), /called 'scout' 3 times in a row/);
  } finally {
    cleanup();
  }
});

test("memory: repeated clean hand-backs prompt a progress check instead of abandoning the skill", () => {
  const { store, cleanup } = tmpStore();
  try {
    for (const blocks of [30, 19, 8]) {
      store.recordSkillAttempt("walkToLava", false, 5, `Still ${blocks} blocks away; retry to continue.`);
    }
    const ctx = store.getMemoryContext();
    assert.match(ctx, /called 'walkToLava' 3 times in a row — CHECK WHETHER PROGRESS IS CHANGING/);
    assert.match(ctx, /SKILLS READY TO CONTINUE[^.]*walkToLava/);
    assert.doesNotMatch(ctx, /DO SOMETHING DIFFERENT/);
  } finally {
    cleanup();
  }
});
