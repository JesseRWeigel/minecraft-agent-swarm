import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createGeneratedCandidate, promoteGeneratedCandidate, recordGeneratedVerification } from "./generated-store.js";
import { loadApprovedGeneratedSkills, verifyGeneratedCandidate } from "./generated-runtime.js";
import { bumpNavGeneration } from "../bot/navigation.js";
import { clearGeneratedSkills, skillRegistry } from "./registry.js";

async function approvedFixture(policyHash = "policy-v1") {
  const root = await mkdtemp(path.join(os.tmpdir(), "swarm-generated-runtime-"));
  const candidate = await createGeneratedCandidate(root, {
    name: "approvedFixture",
    code: "async function approvedFixture(api) { return await api.observe({}); }",
    provenance: { kind: "generation", task: "fixture", model: "fixture-model" },
  });
  await recordGeneratedVerification(root, {
    candidateId: candidate.id,
    sha256: candidate.sha256,
    policyHash,
    passed: true,
    checks: [{ name: "isolated execution", passed: true }],
  });
  await promoteGeneratedCandidate(root, {
    candidateId: candidate.id,
    expectedSha256: candidate.sha256,
    policyHash,
  });
  return { root, candidate };
}

test("approved generated skills stay absent while the feature is disabled", async () => {
  const f = await approvedFixture();
  try {
    const loaded = await loadApprovedGeneratedSkills({
      enabled: false,
      root: f.root,
      policyHash: "policy-v1",
      bwrapPath: "/unused",
      nodePath: "/unused",
    });
    assert.deepEqual(loaded, []);
    assert.equal(skillRegistry.has("approvedFixture"), false);
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("only exact-policy approved skills register and execute through the isolated runner", async () => {
  const f = await approvedFixture();
  let capturedCode = "";
  try {
    const loaded = await loadApprovedGeneratedSkills({
      enabled: true,
      root: f.root,
      policyHash: "policy-v1",
      bwrapPath: "/fixture/bwrap",
      nodePath: "/fixture/node",
      runner: async (options) => {
        assert.equal(options.expectedPolicyHash, "policy-v1");
        capturedCode = options.code.toString();
        return {
          success: true,
          value: "done",
          requests: 1,
          sha256: f.candidate.sha256,
          policyHash: "policy-v1",
        };
      },
    });
    assert.deepEqual(loaded, ["approvedFixture"]);
    const result = await skillRegistry
      .get("approvedFixture")!
      .execute({ entity: { position: { x: 0, y: 64, z: 0 } } } as any, {}, new AbortController().signal, () => {});
    assert.equal(result.success, true);
    assert.match(capturedCode, /api\.observe/);
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed re-verification revokes an already-loaded skill before execution", async () => {
  const f = await approvedFixture();
  let runnerCalls = 0;
  try {
    await loadApprovedGeneratedSkills({
      enabled: true,
      root: f.root,
      policyHash: "policy-v1",
      bwrapPath: "/fixture/bwrap",
      nodePath: "/fixture/node",
      runner: async () => {
        runnerCalls++;
        throw new Error("runner must not start");
      },
    });
    await recordGeneratedVerification(f.root, {
      candidateId: f.candidate.id,
      sha256: f.candidate.sha256,
      policyHash: "policy-v1",
      passed: false,
      checks: [{ name: "isolated execution", passed: false, detail: "later verification failed" }],
    });
    const result = await skillRegistry
      .get("approvedFixture")!
      .execute({ entity: { position: { x: 0, y: 64, z: 0 } } } as any, {}, new AbortController().signal, () => {});
    assert.equal(result.success, false);
    assert.match(result.message, /verification did not pass/i);
    assert.equal(runnerCalls, 0);
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("stale-policy approvals fail closed instead of entering the registry", async () => {
  const f = await approvedFixture("old-policy");
  try {
    await assert.rejects(
      loadApprovedGeneratedSkills({
        enabled: true,
        root: f.root,
        policyHash: "new-policy",
        bwrapPath: "/unused",
        nodePath: "/unused",
      }),
      /different sandbox policy/i,
    );
    assert.equal(skillRegistry.has("approvedFixture"), false);
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("verification records the runner policy and exact candidate hash", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "swarm-generated-verify-"));
  try {
    const candidate = await createGeneratedCandidate(root, {
      name: "verifyFixture",
      code: "async function verifyFixture() { return 'ok'; }",
      provenance: { kind: "generation", task: "fixture", model: "fixture-model" },
    });
    const verification = await verifyGeneratedCandidate({
      root,
      candidateId: candidate.id,
      bwrapPath: "/fixture/bwrap",
      nodePath: "/fixture/node",
      runner: async () => ({
        success: true,
        value: "ok",
        requests: 0,
        sha256: candidate.sha256,
        policyHash: "current-policy",
      }),
    });
    assert.equal(verification.passed, true);
    assert.equal(verification.sha256, candidate.sha256);
    assert.equal(verification.policyHash, "current-policy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generatedSkill teardown does not clear pathfinder goal or stop digging after movement changes hands", async () => {
  const f = await approvedFixture();
  let goalsCleared = 0;
  let digsStopped = 0;
  const bot: any = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    pathfinder: {
      setGoal: (g: unknown) => {
        if (g === null) goalsCleared++;
      },
      stop: () => {},
    },
    stopDigging: () => {
      digsStopped++;
    },
  };
  try {
    await loadApprovedGeneratedSkills({
      enabled: true,
      root: f.root,
      policyHash: "policy-v1",
      bwrapPath: "/fixture/bwrap",
      nodePath: "/fixture/node",
      runner: async () => {
        // Movement changes hands (e.g. reactive flee) right before the sandbox runner returns and triggers finally cleanup.
        bumpNavGeneration(bot);
        return {
          success: true,
          value: "done",
          requests: 1,
          sha256: f.candidate.sha256,
          policyHash: "policy-v1",
        };
      },
    });
    const result = await skillRegistry.get("approvedFixture")!.execute(bot, {}, new AbortController().signal, () => {});
    assert.equal(result.success, true);
    assert.equal(goalsCleared, 0, "generatedSkill finally teardown must not clear a newer owner's pathfinder goal");
    assert.equal(digsStopped, 0, "generatedSkill finally teardown must not stop a newer owner's dig");
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("clean worker close does not stop a bot after its last capability has finished", async () => {
  const f = await approvedFixture();
  const termination = new AbortController();
  let waits = 0;
  let stops = 0;
  const bot: any = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    pathfinder: {
      setGoal: () => {
        stops++;
      },
    },
    stopDigging: () => {
      stops++;
    },
    waitForTicks: async () => {
      waits++;
    },
  };
  try {
    await loadApprovedGeneratedSkills({
      enabled: true,
      root: f.root,
      policyHash: "policy-v1",
      bwrapPath: "/fixture/bwrap",
      nodePath: "/fixture/node",
      runner: async ({ capabilityHandler }) => {
        await capabilityHandler("wait", { ticks: 1 }, termination.signal);
        // The real runner aborts its transport signal on child close, including
        // normal exit. A finished capability no longer has bot work to stop.
        termination.abort();
        return { success: true, value: "done", requests: 1, sha256: f.candidate.sha256, policyHash: "policy-v1" };
      },
    });
    const result = await skillRegistry.get("approvedFixture")!.execute(bot, {}, new AbortController().signal, () => {});
    assert.equal(result.success, true);
    assert.equal(waits, 1);
    assert.equal(stops, 0);
  } finally {
    clearGeneratedSkills();
    await rm(f.root, { recursive: true, force: true });
  }
});
