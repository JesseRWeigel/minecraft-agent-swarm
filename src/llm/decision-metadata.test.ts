import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EpisodeEventRecorder, setEpisodeEventRecorderForTests } from "../data/episode-events.js";
import { clearGeneratedSkills, registerGeneratedSkill } from "../skills/registry.js";

import { ProviderCallError, type ProviderResponseMetadata } from "./provider.js";
import {
  fallbackDecision,
  parseProviderDecision,
  queryCritic,
  queryReactive,
  queryStrategic,
  setChatClientForTests,
} from "./index.js";

setEpisodeEventRecorderForTests(
  new EpisodeEventRecorder({ rootDir: mkdtempSync(path.join(tmpdir(), "decision-events-")), runId: "decision-run" }),
);

const metadata: ProviderResponseMetadata = {
  requestId: "request-metadata",
  provider: "ollama",
  model: "requested-model",
  providerModel: "served-model",
  providerRequestId: null,
  durationMs: 25,
  usage: { inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null },
  origin: "provider",
};

test("a non-JSON provider response remains linked to its request metadata", () => {
  const decision = parseProviderDecision("plain prose", "Atlas", metadata);
  assert.equal(decision.action, "idle");
  assert.equal(decision.metadata?.requestId, "request-metadata");
  assert.equal(decision.metadata?.origin, "local_fallback");
  assert.equal(decision.metadata?.provider?.providerModel, "served-model");
});

test("a local fallback records its origin and the failed provider request without invented usage", () => {
  const error = new ProviderCallError(new Error("offline"), metadata);
  const decision = fallbackDecision("Planning...", "idle", error);
  assert.equal(decision.metadata?.origin, "local_fallback");
  assert.equal(decision.metadata?.requestId, "request-metadata");
  assert.deepEqual(decision.metadata?.provider?.usage, {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
  });
});

function response(content: string): { message: { content: string }; metadata: ProviderResponseMetadata } {
  return { message: { content }, metadata };
}

test("public decision queries preserve provider provenance on synthesized parse fallbacks", async () => {
  const cases = [
    { content: "plain prose", expectedAction: "idle" },
    { content: '{"thought":"x","action": nope}', expectedAction: "flee" },
    { content: '{"thought":"wait","params":{}}', expectedAction: "idle" },
  ];
  for (const current of cases) {
    setChatClientForTests(async () => response(current.content));
    const decision = await queryReactive("Atlas", "danger");
    assert.equal(decision.action, current.expectedAction);
    assert.equal(decision.metadata?.origin, "local_fallback");
    assert.equal(decision.metadata?.requestId, "request-metadata");
    assert.equal(decision.metadata?.provider?.usage, metadata.usage);
  }
  setChatClientForTests(null);
});

test("critic parse fallbacks retain the response request and are not provider verdicts", async () => {
  for (const content of ["plain prose", '{"success": nope}']) {
    setChatClientForTests(async () => response(content));
    const verdict = await queryCritic("Atlas", "action result");
    assert.equal(verdict.metadata?.origin, "local_fallback");
    assert.equal(verdict.metadata?.requestId, "request-metadata");
    assert.equal(verdict.metadata?.provider?.usage, metadata.usage);
  }
  setChatClientForTests(null);
});

test("unclosed <think> reasoning containing JSON never becomes a provider decision or critic verdict", async () => {
  const truncatedReasoning =
    '<think>If I choose {"action":"attack","params":{"target":"creeper"}} at 4 HP I will die, so instead';
  const parsed = parseProviderDecision(truncatedReasoning, "Atlas", metadata);
  assert.equal(parsed.action, "idle");
  assert.equal(parsed.metadata?.origin, "local_fallback");
  assert.equal(parsed.metadata?.requestId, "request-metadata");

  setChatClientForTests(async () => response(truncatedReasoning));
  const reactive = await queryReactive("Atlas", "danger");
  assert.equal(reactive.action, "idle");
  assert.equal(reactive.metadata?.origin, "local_fallback");

  setChatClientForTests(async () =>
    response('<think>Checking whether {"success":true,"goalComplete":true} holds before verifying inventory'),
  );
  const verdict = await queryCritic("Atlas", "action result");
  assert.equal(verdict.success, false);
  assert.equal(verdict.metadata?.origin, "local_fallback");

  const leakedInField = parseProviderDecision(
    '{"thought":"<think>leaked inside thought","action":"flee","params":{}}',
    "Atlas",
    metadata,
  );
  assert.equal(leakedInField.action, "flee");
  assert.equal(leakedInField.metadata?.origin, "provider");
  setChatClientForTests(null);
});

test("registered skills are not rewritten by prefix heuristics while unregistered shorthands still normalize", async () => {
  try {
    for (const skill of ["mine_frontier", "craft_bucket", "craft_flint_and_steel", "craft_gear"]) {
      const decision = parseProviderDecision(
        JSON.stringify({ thought: "run registered skill", action: skill, params: {} }),
        "Forge",
        metadata,
      );
      assert.equal(decision.action, skill);
      assert.deepEqual(decision.params, {});
    }

    setChatClientForTests(async () => response('{"thought":"ferry east","action":"mine_frontier","params":{}}'));
    const strategic = await queryStrategic("pos 286,70,-314", [], "", {
      name: "Forge",
      personality: "miner",
      allowedSkills: ["mine_frontier"],
    });
    assert.equal(strategic.action, "mine_frontier");
    assert.deepEqual(strategic.params, {});

    registerGeneratedSkill({
      name: "scan_ridge",
      description: "Approved generated ridge skill",
      params: {},
      estimateMaterials: () => ({}),
      execute: async () => ({ success: true, message: "ok" }),
    });
    const generated = parseProviderDecision(
      '{"thought":"use approved generated skill","action":"scan_ridge","params":{}}',
      "Atlas",
      metadata,
    );
    assert.equal(generated.action, "scan_ridge");
    assert.deepEqual(generated.params, {});

    const mineShorthand = parseProviderDecision(
      '{"thought":"mine iron","action":"mine_iron_ore","params":{}}',
      "Forge",
      metadata,
    );
    assert.equal(mineShorthand.action, "mine_block");
    assert.deepEqual(mineShorthand.params, { blockType: "iron_ore" });

    const craftShorthand = parseProviderDecision(
      '{"thought":"make furnace","action":"craft_furnace","params":{}}',
      "Forge",
      metadata,
    );
    assert.equal(craftShorthand.action, "craft");
    assert.deepEqual(craftShorthand.params, { item: "furnace" });

    const observeShorthand = parseProviderDecision(
      '{"thought":"look around","action":"look_around","params":{}}',
      "Atlas",
      metadata,
    );
    assert.equal(observeShorthand.action, "explore");
  } finally {
    clearGeneratedSkills();
    setChatClientForTests(null);
  }
});
