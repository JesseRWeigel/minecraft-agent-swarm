# Offline coordination benchmark pilot

This package is a deterministic benchmark foundation for frozen mock and replay observations. It does not connect to Minecraft, reset a world, invoke RCON, call a model provider, start a server, or establish that coordination or coaching improves live behavior.

The committed mock-pilot fixture exercises the reporting pipeline. Its completion rates and paired intervals are synthetic test outputs, not empirical Minecraft results.

## Run the fixture

From the repository root:

~~~bash
python3 -m unittest discover -s tools/benchmark -p 'test_*.py'
python3 -m tools.benchmark.runner validate \
  --manifest tools/benchmark/fixtures/mock-pilot/experiment.json
python3 -m tools.benchmark.runner run \
  --manifest tools/benchmark/fixtures/mock-pilot/experiment.json \
  --output /tmp/mock-benchmark-report.json
~~~

The run command refuses to overwrite an existing output. Both commands read JSON only. Each manifest must be a regular non-symlink file no larger than 16 MiB. The loader checks the opened file against the inspected file, bounds the actual read, and rejects detected changes during inspection or reading, so a stale size check cannot bypass the limit. Use a stable local bundle; this is not a concurrent-writer or hostile-filesystem sandbox. The runner has no live adapter and contains no server, RCON, provider, world-reset, or shell execution path.

To independently check a shared report against its frozen bundle and the exact
pinned evaluator, use:

~~~bash
python3 -m tools.benchmark.verify_report \
  --manifest tools/benchmark/fixtures/mock-pilot/experiment.json \
  --report /tmp/mock-benchmark-report.json
~~~

The verifier checks file identity and write-sensitive metadata before and after
reading the report. If a concurrent writer modifies the report or replaces its
path during verification, detected changes invalidate the result even when the
read bytes match. Verify stable local files; no filesystem lock is taken.

For a short, shareable Markdown view of a verified report, add `--summary`:

~~~bash
python3 -m tools.benchmark.verify_report \
  --manifest tools/benchmark/fixtures/mock-pilot/experiment.json \
  --report /tmp/mock-benchmark-report.json --summary
~~~

This prints a digest-bound summary with planned and scored denominators,
completion sensitivity to missing evidence, whole-seed uncertainty, and a
scenario-by-condition breakdown. It only prints after exact canonical
verification, includes no model prose, and clearly labels synthetic/replay
results as non-live evidence. Keep the original JSON and pinned manifest
alongside the Markdown for independent verification of detailed metrics.

For evidence collection review, use the machine-readable queue:

~~~bash
python3 -m tools.benchmark.verify_report \
  --manifest tools/benchmark/fixtures/mock-pilot/experiment.json \
  --report /tmp/mock-benchmark-report.json --review-queue
~~~

The queue locates every unscored trial (interrupted, missing telemetry, invalid
initial state) by its original observation digest and record index; it also
locates both ends of each paired comparison with different or unavailable
recorded actor starts. Scored failures and timeouts are not retry candidates.
This output is an inspection aid, not an instruction to rerun individual trials,
alter the planned denominator, or silently replace evidence. Retain the original
report and preregister a new experiment if repeating the study. The queue is
digest-bound to the same canonical report, is emitted only on successful
verification, and does not execute or contact any live system.
It is separate from `--summary`, and omits model-generated prose.

The verifier recomputes the entire report rather than trusting its included
summary, results, or provenance. It compares the **exact canonical report
bytes** produced by the run command and prints their SHA-256 on success.
Tampered, truncated, reformatted or mismatched reports and invalid input pins
exit nonzero; the supplied report is never rewritten. Supply a regular report
file, not a symlink or special file; a replacement detected between inspecting
and opening the report is also rejected. Keep the original report
bytes and pinned evaluator revision when sharing an experiment. This checks
reproducibility against the supplied observations, not whether those
observations originated from real Minecraft or whether a model's claims are true.

## Frozen experiment bundle

experiment.json uses schema version 1 and pins every input by a relative path and SHA-256:

- scenario_manifest defines task IDs and objective state predicates.
- reset_manifest identifies the world snapshot and server version. The offline runner validates this manifest's bytes; it does not restore or independently verify a world archive.
- model_manifest identifies provider, model, and version. The mock fixture records that no inference billing occurred.
- observation_manifest contains the complete frozen run matrix.
- case_study_manifest links one matched baseline failure to one simulated change and successful post-state.
- Each condition pins its own config. The config repeats its condition ID and kind so a coordination config cannot be silently labeled as the baseline.
- code, collection_context, seeds, and budgets are required. The evaluator entry pins the exact SHA-256 of `manifest.py`, `predicates.py`, and `runner.py`; the loader checks those installed source bytes and reports both the declared and observed fingerprints. The mock controller is explicitly `synthetic_fixture` with identity `unavailable`, and its collection-context Git commit is null. Replay controller commits must be real full object IDs and must agree with collection context. World IDs must agree with the reset manifest.

References must stay within the bundle, must be regular files rather than symlinks, and must match their declared hash. A changed reset, condition, model, scenario, case-study, or observation file invalidates the experiment. The manifest accepts only mock and replay; live is rejected. If a recorded trial has malformed telemetry, the CLI identifies its zero-based index in the observation file and its run ID, and does not write a score report.

The fixture covers baseline, coordination, and coaching with the same four seeds for five scenarios (60 synthetic trials). The runner requires exactly one observation for every scenario-condition-seed tuple and rejects missing, duplicate, or extra runs.

## Independent completion predicates

The evaluator ignores model_self_report when assigning status. The report retains that field so contradictory claims remain inspectable.

Five bounded predicates operate only on observed initial and final state:

- navigate_to_region requires a named actor to start outside and finish inside a closed XYZ region in the declared Minecraft dimension. Missing or wrong dimension cannot satisfy the goal.
- acquire_item treats count as the target final inventory. The actor must start below that count, finish at or above it, and have a positive observed gain.
- craft_item requires no target item at reset, independently observed recipe events matching the declared observer, actor, recipe, and item, and enough output in final inventory. Pickup, the wrong recipe, and a participant’s claim cannot substitute for recipe evidence. An absent observation stream is different from an observed stream with no matching events.
- shared_resource_handoff requires distinct donor and recipient actors, matching inventory movement for the named item, and an independently observed transfer event bound to donor, recipient, item, observer, and count. Duplicate transfer event IDs or missing, malformed, or whitespace-padded transfer identities are invalid; they do not become scored negatives. Coincidental inventory changes or moving a different item cannot satisfy the goal.
- recover_after_injected_failure requires one independently observed injection with the declared actor, kind, step, and interruption outcome; a separately observed recovery attempt linked to that injection; a recovered outcome; the declared final operational state; and recovery latency within the fixed limit. Missing observer streams are missing telemetry. If no matching injection was observed even though a nominally completed, within-budget trial reached its scheduled step, the trial is unscored as missing telemetry. A trial that ends normally before that step remains a noncompletion. In either case, malformed records in a supplied recovery-attempt array invalidate the observation bundle rather than being hidden by the missing injection. Once an injection is verified, an absent or unlinked attempt, a failed outcome, or a late recovery fails the predicate. The evaluator uses the earliest finishing successful attempt; ties use earliest start, then event ID, so the selected evidence does not depend on record order.

For craft, handoff, and recovery, an event ID present in the initial snapshot is pre-reset evidence and does not count toward the target, even if repeated in the final snapshot. A supplied reset event stream must be an array of objects with unique, nonempty event IDs. Supplied observer streams are validated even when another stream or required actor measurement is missing, or when a goal was already fulfilled at reset. Malformed supplied events invalidate the bundle rather than being masked by those unscored outcomes. A missing reset stream is compatible with a trial-scoped observer that only records post-reset events; cumulative observers must include their reset event IDs.

An initially fulfilled inventory or location goal becomes invalid_initial; it never receives completion credit. Missing predicate observations become missing_telemetry. The fixture includes a foreign-item handoff, an initially met goal, prose claiming success despite a failed position predicate, and prose claiming recovery when the evaluator observed no recovery attempt.

Run status is one of:

- completed
- failed
- timed_out
- interrupted
- missing_telemetry
- invalid_initial

Missing telemetry, unavailable enforced-budget measurements, terminal execution state, and budget violations remain explicit. A completed action report cannot override those states or the independent predicate.

## Budgets and measurements

Every experiment records positive limits for steps, wall time, provider requests, input tokens, and output tokens. A reported overrun cannot count as completion. Steps are validated for every terminal state. Missing wall-time, request, input-token, or output-token measurements make the trial budget unverifiable and therefore missing_telemetry. A matching observer injection beyond the reported run step count is classified as missing_telemetry: these records disagree about how far the trial ran. A linked attempt finishing later than the entire trial wall time allows is likewise missing telemetry. This uses the elapsed time from injection to the latest linked finish, including failed attempts and attempts after the earliest verified recovery. These contradictions make the trial unscored even when the recovery predicate would otherwise fail, for example when no attempt followed an impossible injection or the recorded recovery missed the deadline. The comparison uses elapsed durations, so observer and runner timestamps do not need a common origin.

Other unknown quantities remain JSON null; the runner does not replace them with zero or estimate them. Measurements stay in three groups:

- inference: provider requests, input tokens, output tokens, and estimated API-equivalent cost
- runtime_resources: trial wall time, CPU time, peak resident memory, and energy
- engineering: human labor time and infrastructure cost

Trial wall time is not engineering labor. Each aggregate reports known and missing counts. A mean is null when every value is missing. The mock fixture deliberately leaves cost, energy, labor, and infrastructure cost unavailable. Subscription cost and energy cannot be derived from token fields.

## Summaries and uncertainty

The report includes condition totals and condition-by-seed totals. Each completion rate has a descriptive Wilson 95% interval over all recorded trials, including failures, timeouts, interruptions, missing telemetry, and invalid initial states in the denominator.

The `condition_scenario` breakdown shows each task within each condition, so a hard task cannot be hidden in a pooled score. Condition, seed and task breakdowns all include status counts, a `scored_trials` denominator, and a `scored_completion_rate` diagnostic conditional on an adjudicated result (completed, failed or timed out). The diagnostic excludes interruptions, missing telemetry and invalid starts, and is null if none could be scored. The primary completion rate and any Wilson intervals still use every trial.

Each of these breakdowns also reports `unscored_completion_sensitivity` on the planned denominator. The lower bound treats every unscored trial as a noncompletion; the upper bound treats every unscored trial as a completion. They coincide when every trial was scored and span 0 to 1 if none were scored. For example, one completion in four planned trials with one unscored trial gives a 25% primary rate but an upper bound of 50%. That matrix cannot establish strictly sub-50% performance regardless of missing outcomes. These bounds address incomplete evidence, not sampling uncertainty or performance on new seeds.

Condition differences use matched scenario_id plus seed pairs. They report wins, losses, ties, mean paired completion delta, and a deterministic paired bootstrap percentile interval. They do not calculate a difference from two independent-binomial standard errors. The delta and interval retain every planned pair, treating any noncompletion as zero. The `pair_coverage` breakdown counts pairs with both, only baseline, only candidate, or neither result scored. The separate `scored_pair_completion_delta` is a descriptive diagnostic for pairs with both results scored (null when none); it does not use the all-pair interval and may be biased when missing results differ across conditions. The additional `seed_cluster_uncertainty` diagnostic resamples entire seeds (all paired scenarios together) to retain within-seed dependence; it reports the number of seed clusters and uses the same all-planned-pair treatment. A small cluster count or dependence between seeds limits interpretation, and neither interval establishes generalization to new worlds. These intervals describe fixture variability; the mock report labels itself synthetic_mock and says it does not claim live Minecraft outcomes.

A shared scenario and seed do not prove equal starting conditions. Each run
reports a `recorded_actor_start_sha256` over the key-sorted recorded initial
actor objects, or null when those objects are missing or structurally empty.
`recorded_actor_start_coverage` counts matching, different and unavailable
starts among every planned pair. The separate
`matching_start_scored_pair_completion_delta` uses only pairs with both outcomes
scored and matching recorded actor state; `matching_start_scored_pairs` gives
its denominator (the delta is null when no pair qualifies). This exposes, for
example, a candidate that was already closer to an inventory goal at reset.
The `scored_pair_outcomes` counts distinguish both completed, candidate-only
completed, baseline-only completed, and neither completed; they exclude pairs
where either outcome is unscored. The analogous
`matching_start_scored_pair_outcomes` counts further exclude different or
unavailable recorded starting actor states. These four-cell counts sum to
their respective eligible denominators, and are zero when none qualify. The
verified Markdown summary displays the latter counts so a reader can distinguish
observed improvements from observed regressions and shared failures. The original
planned wins/losses/ties remain unchanged and can include unscored observations
as noncompletions; they are not equivalent to observed joint outcomes.

These additional diagnostics leave the planned comparison and all individual
scores intact. Matching recorded state is not proof of a complete or equal
world reset, identical memory or other unrecorded conditions, or a causal effect.

The `unscored_pair_sensitivity` bounds answer a different question: how much
could the all-pair delta move if each unscored outcome were allowed to be
either a completion or a noncompletion? They hold scored outcomes fixed and
keep the planned denominator. A range that includes zero does not establish
which condition would win if the unscored outcomes were resolved. These
are worst-case sensitivity bounds, not confidence intervals or estimates of
what happened in those trials.

A real pilot needs enough prespecified seeds for useful uncertainty. Four synthetic seeds verify the machinery and are not a power analysis.

## Failure-to-fix case-study template

case-study.json must identify:

~~~json
{
  "schema_version": 1,
  "evidence_class": "synthetic_mock",
  "scenario_id": "navigate",
  "seed": 11,
  "before_run_id": "navigate-baseline-11",
  "after_run_id": "navigate-coordination-11",
  "diagnosed_failure": "Observed failure stated without model prose.",
  "simulated_change": "The isolated change represented by the second condition.",
  "claim_limit": "Why this pair does not establish a live or causal result."
}
~~~

The runner verifies that both run IDs exist, share a scenario and seed, use baseline before and a non-baseline condition after, and link a recorded failure or timeout to an independently verified completion. Missing telemetry, invalid initial states, and interruptions cannot serve as the baseline evidence for this claim, but remain visible in the trial results and summaries. The designated case-study pair must also have non-null, equal recorded actor start digests; the report includes those digests in both case records. A different or unavailable recorded start invalidates that case-study selection, even if both runs have individually adjudicated outcomes. Select a case with matching recorded starts rather than using an unequally reset pair as isolated failure-to-fix evidence. Other trial pairs retain the ordinary coverage diagnostics and planned outcomes described above. Matching recorded actors does not prove a complete world reset or a causal improvement. The committed example is a simulator wiring demonstration only.

## Requirements for a future live adapter

No live adapter is implemented here. Before one can produce benchmark evidence, it must add and independently test all of the following:

1. Restore a reviewed immutable world snapshot before every trial and verify the archive and post-reset manifest hashes.
2. Record exact Minecraft server, bot config, source commit, dirty diff, provider, model, and model-version provenance before execution.
3. Refuse trials with absent provenance. It must not infer collection context from the runner's checkout. The supplied current-data audit found 2,155 events and 644 collection-context records with null Git or mode fields; those records do not satisfy this contract.
4. Enforce wall-time, action, request, and token budgets while counting failed and interrupted work.
5. Capture pre-state, post-state, dimensions, and transfer events from an evaluator boundary unavailable to model self-report, with observer identity and observation time.
6. Require healthy complete telemetry for the whole scenario, including cancellation and process interruption reconciliation.
7. Run the same frozen tasks and seeds for every condition without carrying memory, inventory, bulletin state, or coaching data between trials.
8. Measure API-equivalent inference cost from pinned pricing only when usage exists, and measure runtime resources, engineering effort, and energy with separate instrumentation.
9. Record exact operator commands and reset evidence without placing credentials or private chat in a report.
10. Prespecify exclusions, seed count, paired comparison method, and negative controls before inspecting condition outcomes.

Historical replay input can exercise evaluation on an immutable observation export, but the offline runner still sets claims_live_minecraft_outcomes to false. Promoting replay or live results to evidence requires a separate provenance and study-protocol review.

For a proposed longer-horizon task, see the [Diamond Return v0
protocol](research/diamond-return-v0.md). Its separate synthetic witness
checker is not registered in this evaluator and has no live collector.


### Optional per-actor budget receipts

An offline observation may include an `actor_budget` object keyed by actor ID.
Each receipt contains non-negative integer `steps`, `provider_requests`,
`input_tokens`, and `output_tokens`. Summed actor counters must match the
enforced run totals. A mismatch makes the run unscored (missing telemetry);
a missing field or malformed count makes the observation invalid. Group wall
time remains a whole-run measurement, not a sum of overlapping actor durations.

Legacy observations can omit this object. The evaluator checks reconciliation,
not whether the collector listed every participant or enforced the limits live.
For a matched-budget comparison, the collector must capture all participating
actors and apply the same aggregate limits to each condition.

### Offline advancement receipt comparison

`tools/pilot/advancement-receipt.mjs` checks two complete server-side
snapshot records against a separately trusted trial ID, server instance ID,
loaded-world digest, player UUID, and exact start/end ticks. It returns newly
earned IDs only. Missing fields, wrong identities, revocations, duplicates, and
snapshots outside the declared boundary cannot yield a score.

The comparison is synthetic-tested only. It does not collect advancements,
authenticate snapshot provenance, qualify a Minecraft server or provide live
benchmark results. The future independent collector must establish loaded-world
identity, read complete player progress, and capture both boundary snapshots
outside participant control. Do not pass agent output to this comparator.

For an independently captured per-player Java 1.21.4 advancement save,
`completedJavaAdvancements(JSON.parse(text))` normalizes positive completion
records into the `completed` list. It rejects malformed records and any
`DataVersion` other than 4189 instead of silently producing a partial score. Vanilla may omit empty criteria for incomplete records.
It is not a substitute for a trusted capture, bounded and unambiguous JSON
decoding, or the observer's run/identity/completeness checks. The caller is
responsible for pinning the advancement catalog and excluding unscored IDs.
The archive report is unchanged. The adapter has only synthetic test evidence.

To package synthetic or already captured saves from **private, host-owned,
quiescent staging** on Linux, provide a trusted metadata file (the same
`expected` object described below) and two distinct phase directories. Each
directory must contain exactly one regular `<uuid>.json` Java advancement save
per roster member and no other entries. For a new scratch output path:

```sh
node tools/pilot/collect-advancement-archive.mjs expected.json before/ after/ > archive.json &&
  node tools/pilot/score-advancement-archive.mjs < archive.json
```

The packager rejects missing or extra saves, symlink entries, and input or
output above 8 MiB. It records the supplied trial coordinates; it does not
acquire saves, observe their ticks, authenticate their origin, or make a live
directory stable. Use logs and independent capture for those guarantees.
Never point the packager at a running world or an agent-writable directory.

To score a separately collected fresh-roster archive without launching a server,
run:

```sh
node tools/pilot/score-advancement-archive.mjs < archive.json
```

Both archive entry points reject duplicate JSON object members (including escaped aliases), rather than silently keeping the last value. A matching artifact digest does not make contradictory JSON evidence valid.

Use UTF-8 JSON (up to 8 MiB) with `schemaVersion: 1`, `expected` (trusted trial
coordinates, start/end ticks, player UUID roster and scored catalog), and
`before` and `after` arrays. Each row contains the per-player receipt coordinates,
the SHA-256 of the sorted catalog encoded as a JSON array, and the vanilla save
under `save`. The command returns one count of distinct new catalog IDs across
players and the per-player lists. The `trial` object echoes the validated trial
ID, server instance ID, loaded-world digest and start/end ticks so a score can
be matched to its run even when outcomes are identical. This is not proof of
provenance. A complete archive may score zero; incomplete
or mismatched evidence exits nonzero. Generate this archive from trusted collector
records, not participant input. The CLI checks consistency only; it does not
authenticate records or modify the benchmark report or any world.


An external verifier can additionally require the exact SHA-256 digest of the
archive bytes, received through an independent host-controlled artifact
manifest or channel (not from the archive or participant). For example:

```sh
node tools/pilot/score-advancement-archive.mjs --archive-sha256 "$TRUSTED_ARCHIVE_SHA256" < archive.json
```

The digest must be supplied as 64 lowercase hexadecimal characters. A mismatch
exits nonzero with no score, even when the substituted archive is internally
consistent or contains another trial with identical outcomes. Successful pinned
scoring returns the verified `archiveSha256` alongside the existing score.
The original unpinned invocation remains available for fixture/replay analysis.
The pin must be computed and retained by the trusted collector or artifact
custodian before the verifier receives the potentially substituted archive;
hashing the supplied archive and accepting that hash as the pin proves nothing
about its origin. This is artifact integrity binding, not proof of live capture,
tick accuracy, collector independence, a signed attestation, or contest
submission readiness.

### Matched resource comparisons

Condition resource means can compare different sets of tasks when measurements
are missing, trials fail early, or initial observations differ. The paired
report entry `matching_start_resource_comparison` therefore provides two
descriptive subsets: `both_scored` (both outcomes adjudicated) and
`both_completed` (both independently completed), requiring matching non-null
recorded actor-start hashes in either case. Each subset reports its eligible
pair count. Within each metric, baseline and candidate means and mean
candidate-minus-baseline delta use only pairs where **both** values are known.
Coverage counts distinguish both known, only baseline known, only candidate
known, and neither known; an empty paired measurement yields null means.
A negative latency/token/cost delta represents lower measured expenditure on
the candidate's eligible paired runs, not proof of a general efficiency
improvement. The success-only subset can be selective, does not replace the
primary completion or budget results, and matching recorded actors do not
prove equal world states. The mock fixture does not measure real model cost.
