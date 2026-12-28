# Swarm operator guide

Start with the [local quick start](../README.md#run-it-locally) in a disposable world. Keep unauthenticated HTTP services isolated. Use distinct authenticated bot accounts for online-mode servers; use offline mode only on a private loopback-restricted setup. Leave `ALLOW_INTERVENTIONS=false` and don't give bots OP in a normal survival run. The flag does not reset existing gamerules or turn off in-game scripted strategies.

## Model configuration

Native Ollama is the default. See [the config](../src/config.ts) and [example environment](../.env.example) for options. If using local Ollama, keep `LLM_PROVIDER=ollama`; do not send Qwen to Ollama via its OpenAI-compatible endpoint just to use a different URL. See the [model notes](swarm-architecture.md#model-history) for the earlier reasoning-control findings.

To use a hosted API, use its current compatible URL and available model IDs:

```dotenv
LLM_PROVIDER=openai
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_API_KEY=your-local-key
OPENAI_MODEL=your-strategic-model-id
OPENAI_FAST_MODEL=your-fast-model-id
```

`OPENAI_MODEL` has no default; startup fails without it. The fast model defaults to the strategic one if omitted. Keep the API key in your local environment, not in Git. The endpoint must support the JSON mode requested by the decision loop (`response_format: {"type":"json_object"}`). The OpenAI-compatible request timeout defaults to 60 seconds including body reads; set `OPENAI_REQUEST_TIMEOUT_MS` to a positive whole number of milliseconds if your provider needs longer. This does not change native Ollama timeouts.

| Provider | Base URL |
| --- | --- |
| OpenAI | `https://api.openai.com/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Together | `https://api.together.ai/v1` |
| Self-hosted OpenAI-compatible server | Your endpoint, including `/v1` if required |

Self-hosted gateways still require a nonempty `OPENAI_API_KEY` in the swarm's configuration, even if the gateway ignores it. Model names and compatibility vary; check the provider's current docs. The `.env.example` contains historical example model IDs and a Together hostname; prefer the current table above.

**Cost:** A past five-bot run recorded roughly 900–1,000 actions per hour with strategy and action review making repeated calls. Treat that as a workload example, not a price forecast. Start with one bot and check metered usage before leaving the swarm on. `OPENAI_FAST_MODEL` serves the faster paths, and `BOT_CRITIC_ENABLED=false` can reduce calls at the cost of dropping the critic step.

## Server setup and acceptance

- Use 1.21.4 for native gameplay. The [Paper 26.3 procedure](paper-26.3-test.md) covers the experimental 26.1 client bridge and its limitations. The upstream [Mineflayer client-tick fix](https://github.com/PrismarineJS/mineflayer/pull/4137) is included by the pin; it does not establish native 26.3 compatibility.
- Start with Atlas in a separate test world. Observe login, sustained connection, walking, gathering, crafting and placing. Verify all five identities, stash actions and logs separately when you enable the team. Adapt role coordinates and stash placement to your map.
- The process attempts to start the optional [Python combat helper](../neural_server.py) on boot. If it is unavailable, combat falls back to the in-game Mineflayer implementation. The default heuristic needs no extra Python packages; the optional VPT/MineStudio dependencies in [requirements-neural.txt](../requirements-neural.txt) are separate. That optional stack was not qualified on Python 3.14.
- Review dependency advisories, your host firewall and the credentials each integration needs before exposing anything outside your private test environment.

## Viewer, dashboard and streaming

The unified viewer normally runs on port 3000. Mission Control runs on 3010 in multi-bot mode and shows health, actions, per-bot views and shared supplies. Select agents with 1–5, or toggle auto-cycle with C in Mission Control. The per-bot viewer ports below are the fallback. The overlay endpoint is for OBS.

| Bot | Fallback viewer | Overlay |
| --- | ---: | ---: |
| Atlas | 3000 | 3001 |
| Flora | 3002 | 3003 |
| Forge | 3004 | 3005 |
| Mason | 3006 | 3007 |
| Blade | 3008 | 3009 |

Twitch chat and speech are optional. Set only the integrations you need. Check [the environment example](../.env.example) and [stream code](../src/stream) for details.

- **OBS overlays** — Per-bot WebSocket overlay showing health, food, position, inventory, thought, action
**Speech:** Bot thoughts can be converted to speech and played through the overlay. Set `TTS_ENABLED=false` for a silent local run.

Generated clips use collision-resistant UUID filenames and are ignored by Git. Legacy generated MP3s are removed from tracking without rewriting history; existing local files remain available to the normal retention policy. In-progress files use exclusive staging names outside cleanup, then publish without overwriting an existing path. Cleanup uses file modification times for UUID and legacy numeric/scientific filenames: published clips have a 10-minute grace period for deferred overlay playback, clips older than 24 hours are removed, and clips outside the grace period are trimmed toward a 10-file target. Each overlay queues at most 10 waiting clips and drops a queued URL after nine minutes, before the file-retention grace period expires. The entire `thought-*.mp3` namespace is retention-managed, so use other names for manually maintained audio. Staging files left by a crashed process are intentionally preserved; inspect and remove stale `.thought-*.mp3.part` files only while TTS writers are stopped.

Use `BOT_COMMAND_WHITELIST` to permit specific Minecraft usernames to give in-game commands. Empty disables commands. Supported commands include `!status`, `!come`, `!stay`, `!resume`, `!goal set <text>`, `!goal show`, `!goal clear` and `!inventory`.

## Generated skill lifecycle

The optional `npm run download-skills` command imports trusted Voyager JavaScript from a fixed upstream commit, verifies the listed Git blob identity against each downloaded file, and refuses to replace differing local skills. Run it only with the swarm stopped, review newly imported code before execution, and update the upstream pin deliberately after reviewing changes. Existing modified skills are not restored automatically.

Generated JavaScript is disabled by default. Generation and refinement both create quarantined candidates. They do not replace existing code or create `.bak` copies. Authored TypeScript and Voyager skills are on a different, trusted path. Enable this only on Linux x64 after the required Bubblewrap qualification. Approved candidates run separately with no network or inherited environment, a minimal read-only filesystem, and syscall and resource limits; their game capabilities are bounded.

```bash
sudo apt-get install bubblewrap
GENERATED_SKILLS_BWRAP=/usr/bin/bwrap npm run test:sandbox
```

Then set `GENERATED_SKILLS_ENABLED=true`. Generation creates an inert candidate and prints its ID and SHA; it never installs or reloads the code. Use the operator CLI to review and advance it:

```bash
npm run generated-skill -- list
npm run generated-skill -- verify <candidate-id>
npm run generated-skill -- promote <candidate-id> <exact-sha256>
npm run generated-skill -- rollback <skill-name>
```

Verification, promotion, runtime loading, and each execution bind the same candidate hash and current sandbox-policy fingerprint. A policy/runtime change or later failed verification revokes execution. Restart the swarm after promote or rollback so the registry picks up the selected version. Promotion/rollback uses an exclusive fail-closed lock; after a crash, inspect the store and remove a stale `.lock` only while all generated-skill operator commands are stopped.

The containment boundary trusts the host kernel, Node executable, Bubblewrap,
`prlimit`, seccomp installation, and the local operator. It does not protect
against the same local account or root modifying the store, runtime, or policy,
and authored TypeScript/Voyager code remains trusted. The allowed capabilities
can deliberately change the Minecraft world within their distance and quota
limits. Candidate verification is a deterministic isolated smoke test of the
protocol and completion path; it does not prove that a skill is useful or
correct on a live server, so review the code and exact hash before promotion.

For authored skills, start with the [skill authoring guide](skill-authoring-guide.md).

## Gameplay limitations

Gathering and drop collection are attempts, not guarantees. Bots can still get stuck, miss a drop, run out of food, or fail on a map their skills were not designed for. The watchdogs bound several actions and help the decision loop recover, but don't make freezes impossible. Farms need reachable water. Combat policy behavior and five-bot cooperation should be checked in the actual world you intend to use.
