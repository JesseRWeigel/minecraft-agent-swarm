import { test } from "node:test";
import assert from "node:assert/strict";
import { executeAction } from "./actions.js";

// ── Minimal mock bot ────────────────────────────────────────────────────────

function mockBot(overrides: Record<string, any> = {}) {
  const pos = { x: 0, y: 64, z: 0, clone: () => ({ ...pos }), distanceTo: () => 0, offset: () => pos };
  const chatLog: string[] = [];
  return {
    entity: { position: pos },
    health: 20,
    food: 20,
    username: "TestBot",
    chat: (msg: string) => chatLog.push(msg),
    _chatLog: chatLog,
    inventory: {
      items: () => overrides.items ?? [],
    },
    findBlock: () => null,
    findBlocks: () => [],
    blockAt: () => ({ name: "air" }),
    pathfinder: {
      setMovements: () => {},
      goto: () => Promise.resolve(),
      stop: () => {},
      thinkTimeout: 5000,
    },
    dig: () => Promise.resolve(),
    equip: () => Promise.resolve(),
    consume: () => Promise.resolve(),
    entities: {},
    ...overrides,
  } as any;
}

// ── Action routing: valid actions ───────────────────────────────────────────

test("executeAction: idle returns vibing message", async () => {
  const result = await executeAction(mockBot(), "idle", {});
  assert.equal(result, "Just vibing.");
});

test("executeAction: chat sends message and returns confirmation", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "chat", { message: "Hello world" });
  assert.equal(result, "Said: Hello world");
  assert.equal(bot._chatLog[0], "Hello world");
});

test("executeAction: chat with no message says nothing and reports the error", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "chat", {});
  assert.equal(bot._chatLog.length, 0);
  assert.match(result, /needs a 'message' param/);
});

test("executeAction: respond_to_chat sends message", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "respond_to_chat", { message: "Hey back!" });
  assert.equal(result, "Replied: Hey back!");
  assert.equal(bot._chatLog[0], "Hey back!");
});

test("executeAction: unknown action returns descriptive error", async () => {
  const result = await executeAction(mockBot(), "nonexistent_action_xyz", {});
  assert.ok(result.includes("Unknown action"), `Expected 'Unknown action' message, got: ${result}`);
});

// ── Action routing: aliases ─────────────────────────────────────────────────

test("executeAction: flee_to_safety routes to flee handler", async () => {
  // flee tries to find hostile entities and run away; with no hostiles it will
  // still succeed (explore fallback)
  const bot = mockBot();
  const result = await executeAction(bot, "flee", {});
  // Should not throw and should return a string
  assert.equal(typeof result, "string");
});

test("executeAction: sleep_in_bed routes to sleep handler", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "sleep_in_bed", {});
  assert.equal(typeof result, "string");
});

test("executeAction: use_bed routes to sleep handler", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "use_bed", {});
  assert.equal(typeof result, "string");
});

// ── Action routing: gather_wood with no trees ───────────────────────────────

test("executeAction: gather_wood with no trees returns helpful message", async () => {
  const bot = mockBot({ findBlocks: () => [] });
  const result = await executeAction(bot, "gather_wood", {});
  assert.ok(result.includes("No trees found"), `Expected no-trees message, got: ${result}`);
});

// ── Action routing: mine_block with no matching block ───────────────────────

test("executeAction: mine_block with no block found", async () => {
  const bot = mockBot({ findBlock: () => null });
  const result = await executeAction(bot, "mine_block", { blockType: "diamond_ore" });
  assert.ok(result.includes("No diamond_ore found"), `Got: ${result}`);
});

// ── Action routing: invoke_skill with missing skill ─────────────────────────

test("executeAction: invoke_skill without skill param", async () => {
  const result = await executeAction(mockBot(), "invoke_skill", {});
  assert.ok(result.includes("needs a 'skill' param"));
});

test("executeAction: invoke_skill with unknown skill name", async () => {
  const result = await executeAction(mockBot(), "invoke_skill", { skill: "nonexistent_skill_xyz" });
  assert.ok(result.includes("not found") || result.includes("Unknown"), `Got: ${result}`);
});

// ── Action routing: generate_skill with empty task ──────────────────────────

test("executeAction: generate_skill with empty task", async () => {
  const result = await executeAction(mockBot(), "generate_skill", { task: "" });
  assert.ok(result.includes("non-empty"), `Got: ${result}`);
});

test("executeAction: generate_skill with no task param", async () => {
  const result = await executeAction(mockBot(), "generate_skill", {});
  assert.ok(result.includes("non-empty"), `Got: ${result}`);
});

test("executeAction: generated skills are disabled by default before any model call", async () => {
  const result = await executeAction(mockBot(), "generate_skill", { task: "read a secret file" });
  assert.match(result, /disabled/i);
});

// ── Action routing: navigate variants ───────────────────────────────────────

test("executeAction: navigate alias routes to go_to", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "navigate", { x: 10, y: 64, z: 20 });
  assert.equal(typeof result, "string");
});

test("executeAction: go_to with coordinate array [x, z]", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "go_to", { coordinates: [100, 200] });
  assert.equal(typeof result, "string");
});

test("executeAction: go_to with coordinate array [x, y, z]", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "go_to", { coordinates: [100, 64, 200] });
  assert.equal(typeof result, "string");
});

// ── Action routing: explore picks random direction ──────────────────────────

test("executeAction: explore with direction param", async () => {
  const bot = mockBot();
  const result = await executeAction(bot, "explore", { direction: "north" });
  assert.equal(typeof result, "string");
});

// ── Action routing: deposit/withdraw stash without position ─────────────────

test("executeAction: deposit_stash without stashPos returns error", async () => {
  const result = await executeAction(mockBot(), "deposit_stash", {});
  assert.ok(result.includes("No stash position"));
});

test("executeAction: withdraw_stash without stashPos returns error", async () => {
  const result = await executeAction(mockBot(), "withdraw_stash", {});
  assert.ok(result.includes("No stash position"));
});

test("executeAction: withdraw_stash without item param returns error", async () => {
  const result = await executeAction(mockBot(), "withdraw_stash", {
    stashPos: { x: 0, y: 64, z: 0 },
  });
  assert.ok(result.includes("needs an 'item' param"));
});

// ── Action error handling ───────────────────────────────────────────────────

test("executeAction: catches thrown errors gracefully", async () => {
  const bot = mockBot({
    findBlock: () => {
      throw new Error("Chunk not loaded");
    },
  });
  const result = await executeAction(bot, "mine_block", { blockType: "stone" });
  assert.ok(result.includes("Action failed") || result.includes("Chunk not loaded"), `Got: ${result}`);
});

// ── Direct vs. wrapped registered-skill lifecycle parity ────────────────────

import { registerBotMemory } from "./memory-registry.js";
import type { BotMemoryStore } from "./memory.js";
import { takeSkillOutcome } from "../skills/executor.js";
import { clearGeneratedSkills, registerGeneratedSkill, skillRegistry } from "../skills/registry.js";

const sharedSkillHistory: Array<{
  skill: string;
  success: boolean;
  durationSeconds: number;
  notes: string;
  timestamp: string;
}> = [
  ...Array.from({ length: 8 }, () => ({
    skill: "retired_direct_test",
    success: false,
    durationSeconds: 2,
    notes: "Crashed: null reference",
    timestamp: "2026-08-16T00:00:00.000Z",
  })),
  ...Array.from({ length: 8 }, () => ({
    skill: "retired_wrapped_test",
    success: false,
    durationSeconds: 2,
    notes: "Crashed: null reference",
    timestamp: "2026-08-16T00:00:00.000Z",
  })),
];

const sharedTestMemoryStore = {
  getSkillHistory: () => sharedSkillHistory,
  recordSkillAttempt: (skill: string, success: boolean, durationSeconds: number, notes = "") => {
    sharedSkillHistory.push({
      skill,
      success,
      durationSeconds,
      notes,
      timestamp: new Date().toISOString(),
    });
  },
} as unknown as BotMemoryStore;

function mockBotWithMemory() {
  const bot = mockBot();
  registerBotMemory(bot, sharedTestMemoryStore);
  return bot;
}

test("executeAction: direct registered skill invocation enforces retirement after first-block parole", async () => {
  const bot = mockBotWithMemory();
  let directCalls = 0;
  let wrappedCalls = 0;

  registerGeneratedSkill({
    name: "retired_direct_test",
    description: "Chronically broken test skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      directCalls++;
      return { success: false, message: "Crashed: still broken" };
    },
  });
  registerGeneratedSkill({
    name: "retired_wrapped_test",
    description: "Chronically broken wrapped test skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      wrappedCalls++;
      return { success: false, message: "Crashed: still broken" };
    },
  });

  try {
    const firstDirect = await executeAction(bot, "retired_direct_test", {});
    assert.equal(directCalls, 1, "first blocked direct invocation is paroled");
    assert.equal(firstDirect, "Crashed: still broken");

    const secondDirect = await executeAction(bot, "retired_direct_test", {});
    assert.equal(directCalls, 1, "subsequent direct invocation is refused while retired");
    assert.match(secondDirect, /Skill 'retired_direct_test' is RETIRED \(0\/9 success rate/);

    const firstWrapped = await executeAction(bot, "invoke_skill", { skill: "retired_wrapped_test" });
    assert.equal(wrappedCalls, 1, "invoke_skill consumes only one parole check on first block");
    assert.equal(firstWrapped, "Crashed: still broken");

    const secondWrapped = await executeAction(bot, "invoke_skill", { skill: "retired_wrapped_test" });
    assert.equal(wrappedCalls, 1, "subsequent invoke_skill call is refused while retired");
    assert.match(secondWrapped, /Skill 'retired_wrapped_test' is RETIRED \(0\/9 success rate/);
  } finally {
    clearGeneratedSkills();
  }
});

test("executeAction: direct registered skill invocation honors resumable auto-continuation", async () => {
  const bot = mockBotWithMemory();
  let trekCalls = 0;
  registerGeneratedSkill({
    name: "resumable_direct_test",
    description: "Resumable multi-leg skill",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      trekCalls++;
      if (trekCalls < 3) {
        return {
          success: false,
          message: `Closed leg ${trekCalls} — run resumable_direct_test again to continue.`,
        };
      }
      return { success: true, message: "Target reached!" };
    },
  });

  const originalPortal = skillRegistry.get("build_nether_portal");
  let portalCalls = 0;
  skillRegistry.set("build_nether_portal", {
    name: "build_nether_portal",
    description: "Stub portal skill for continuation budget test",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      portalCalls++;
      if (portalCalls < 6) {
        return {
          success: false,
          message: 'Out of run time — invoke_skill {"skill":"build_nether_portal"} again to continue from here.',
        };
      }
      return { success: true, message: "Portal lit!" };
    },
  });

  let crashCalls = 0;
  registerGeneratedSkill({
    name: "crashed_resume_test",
    description: "Crashed skill whose error text mentions continuation",
    params: {},
    estimateMaterials: () => ({}),
    execute: async () => {
      crashCalls++;
      return {
        success: false,
        message: "crashed_resume_test failed: TypeError: retry to continue is not a function",
      };
    },
  });

  try {
    const trekResult = await executeAction(bot, "resumable_direct_test", {});
    assert.equal(trekCalls, 3);
    assert.equal(trekResult, "Target reached!");
    assert.equal(takeSkillOutcome(bot, "resumable_direct_test"), true);

    const portalResult = await executeAction(bot, "build_nether_portal", {});
    assert.equal(portalCalls, 6, "build_nether_portal gets its extended continuation budget on direct dispatch");
    assert.equal(portalResult, "Portal lit!");
    assert.equal(takeSkillOutcome(bot, "build_nether_portal"), true);

    const crashResult = await executeAction(bot, "crashed_resume_test", {});
    assert.equal(crashCalls, 1, "a crashed skill must not auto-continue on exception text");
    assert.match(crashResult, /crashed_resume_test failed:/);
  } finally {
    if (originalPortal) skillRegistry.set("build_nether_portal", originalPortal);
    clearGeneratedSkills();
  }
});
