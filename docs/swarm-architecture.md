# Swarm architecture

The program starts a Minecraft client for each selected role. Each bot reads the world through Mineflayer, consults its own memory and the team's bulletin, and picks from role-limited actions. A shared stash gives the bots a way to exchange resources without a separate coordinator.

| Component | Location | What it does |
| --- | --- | --- |
| Startup and roster | [src/index.ts](../src/index.ts), [roles](../src/bot/role.ts) | Spawns Atlas alone or starts the team in order |
| Brain and actions | [decision loop](../src/bot/brain.ts), [actions](../src/bot/actions.ts), [navigation](../src/bot/navigation.ts) | Responds to idle time, danger, outcomes and chat; runs actions with time limits |
| Team and memory | [bulletin](../src/bot/bulletin.ts), [memory](../src/bot/memory.ts), [stash](../src/skills/stash.ts) | Shares status and resources, retains each bot's observations |
| Model adapters | [src/llm](../src/llm), [config](../src/config.ts) | Routes structured decisions to native Ollama or an OpenAI-compatible API |
| Skills | [registry](../src/skills/registry.ts), [executor](../src/skills/executor.ts), [Voyager-style skills](../skills/voyager) | Runs authored skills such as crafting gear, smelting ores and building |
| Generated candidates | [generator](../src/skills/generator.ts), [operator guide](swarm-operations.md#generated-skill-lifecycle) | Quarantines candidates and binds approval to the reviewed version |
| Evidence | [scoreboard](../src/bot/scoreboard.ts), [trajectory capture](../src/bot/trajectory.ts), [curriculum](../src/bot/curriculum.ts) | Records outcomes, inventory-based goals and per-session milestones |
| Presentation | [viewer](../src/stream/unified-viewer.ts), [dashboard](../src/stream/dashboard.ts), [overlay](../src/stream/overlay.ts) | Exposes local observation and stream surfaces |

A bot cycles between longer-horizon planning and quicker reactions. An action can finish without completing the bot's goal. The critic, when enabled, checks the outcome and can trigger another plan; the server-backed research scorer is a separate system. Authored rules for survival and role behavior run alongside model decisions by design. Do not infer that a specific movement was model-selected just because the same session recorded model calls.

Each bot stores structures, discoveries, deaths, skill history and goals in local memory. Session logs and trajectories let maintainers compare runs and curate skills, but do not on their own prove that the underlying models learn. See the [fine-tuning notes](../finetune/README.md) for extraction and training.

## Model history

The first single-bot version used a hosted model; later versions moved to Ollama. Experiments included a strategic/reactive Qwen pair, single-model Qwen, a Qwen3-8B gameplay LoRA, and a July 2026 comparison of `gpt-oss:20b`, `nemotron-3-nano`, and `qwen3.6:27b`. The LoRA was tried and reverted. The current default is `qwen3.6:35b-a3b` for both decision slots. The December 18 trailer was captured with `gpt-oss:20b` in both slots.

Local-only, head to head, same world and prompts, with `qwen3.6:27b` as the baseline.

| Metric | gpt-oss:20b | nemotron-3-nano | qwen3.6:27b |
|--------|-------------|-----------------|-------------|
| Eats / hour | **10** | 1.6 | 0.7 |
| Action-failure rate | **31%** | n/a | 61% |
| Decisions / hour | **~1,700** (≈8× qwen) | n/a | baseline |
| VRAM | 13GB | n/a | n/a |

`gpt-oss:20b` had more frequent eating, fewer action failures, and higher decision throughput in this run. The measured death rate also rose from 2 to 5 per hour as action volume increased; these measures describe different outcomes.

**Reasoning-native gotcha.** `qwen3.6` needs `think: false` or it burns its whole
token budget reasoning. `gpt-oss` is the reverse: with `think: false` under
`format: "json"` it terminates with empty content on roughly a third of queries
(14 of 44 in a historical test). `thinkFor(model)` in `src/llm/index.ts` picks the level
per model (`"low"` for gpt-oss, `false` for qwen). Same flag, opposite settings.

These are observations from specific configurations, not general benchmarks or current hardware requirements.

## Contributing components

Read the [skill authoring guide](skill-authoring-guide.md) before adding a trusted skill. TypeScript skills register through the skill registry and must be allowed by the role. Trusted Voyager JavaScript files use matching file and function names. Adding a bot also needs a role config, a roster entry, and a distinct Minecraft login in `.env`.

See the [research index](research/README.md) for controlled tests. Its results are distinct from normal gameplay and require server-observed outcome evidence.
