# Minecraft Agent Swarm

Five AI agents share a Minecraft survival world. Atlas scouts, Flora farms, Forge mines and smelts, Mason builds, and Blade handles combat. They share supplies through a chest stash and see what their teammates are doing through a shared status board.

The goal is to earn every non-recipe advancement in Minecraft Java 1.21.4. The bots use local models through Ollama, plus authored skills and game rules for things like eating, reacting to danger, and staying within their roles. This project started as the single-bot `mineflayer-chatgpt`.

[![Five Minecraft agents in separate snapshots from the survival run](docs/media/minecraft-agent-swarm-trailer.jpg)](https://youtu.be/q0usF9qJ1Tg)

[Watch the 92-second trailer](https://youtu.be/q0usF9qJ1Tg). The footage shows the bots in a local survival session.

## What the swarm has done

The [advancement ledger](https://jesseweigel.com/minecraft-advancements) records **42 of 122 advancements** as of September 28, 2026. It is a dated snapshot from Paper's advancement files, not a live counter. The [project page](https://jesseweigel.com/workshop/minecraft-agent-swarm) has devlogs and historical session stats.

Bots earn advancements in-game: no item handouts or teleport rescues. The historical advancement run documented `keepInventory` as its one concession, so deaths there did not wipe a bot's gear. Bots respawn where the server puts them and can set their own respawn point with a bed.

| Bot | Looks after | Home radius |
| --- | --- | ---: |
| Atlas | Exploring, scouting, finding ores and biomes | 500 blocks |
| Flora | Farming, breeding and crafting | 150 blocks |
| Forge | Mining, digging and smelting | 250 blocks |
| Mason | Building, lighting and keeping the stash usable | 150 blocks |
| Blade | Fighting, hunting and patrols | 300 blocks |

## Run it locally

Start with a **disposable Minecraft world** on your own machine. Use `MC_AUTH=offline` only for an isolated, loopback-restricted server. Do not give the bots operator permissions. The viewer, dashboard and overlays are unauthenticated; keep them local or firewalled. Do not commit your `.env`.

You will need:

- Node.js **22.13 or later within 22.x**.
- [Ollama](https://ollama.com/) running locally, with a model available on your hardware.
- A running Minecraft Java Edition **1.21.4** server. Allow five free player slots to run the full team.
- Python 3.10+ if you want the optional combat helper. Without it, combat falls back to in-game bot logic.

From Bash or WSL:

```bash
git clone https://github.com/JesseRWeigel/minecraft-agent-swarm.git
cd minecraft-agent-swarm
npm ci
cp .env.example .env
ollama pull qwen3.6:35b-a3b
```

The repository defaults to `qwen3.6:35b-a3b`. If you use another installed Ollama model, set both `OLLAMA_MODEL` and `OLLAMA_FAST_MODEL` to its name. The five-agent trailer run used `gpt-oss:20b` in both slots; that's a recorded setup, not the default.

Edit the corresponding keys in `.env` for a private test world:

```dotenv
MC_HOST=127.0.0.1
MC_PORT=25565
MC_VERSION=1.21.4
MC_AUTH=offline
SWARM_BIND_HOST=127.0.0.1
LLM_PROVIDER=ollama
OLLAMA_HOST=http://127.0.0.1:11434
ENABLE_MULTI_BOT=false
BOT_COUNT=1
ALLOW_INTERVENTIONS=false
GENERATED_SKILLS_ENABLED=false
TWITCH_CHANNEL=
YOUTUBE_VIDEO_ID=
TTS_ENABLED=false
```

Leave the optional Twitch, YouTube and speech settings off unless you want to use them. With the server and Ollama already running:

```bash
npm start
```

1. Check that Atlas joins and watch it in the local viewer at `http://127.0.0.1:3000`. See the process logs if the viewer does not start.
2. Stop the process before switching to `ENABLE_MULTI_BOT=true` and `BOT_COUNT=5`. Restart with `npm start`. The five identities in `.env.example` are staggered 10 seconds apart.
3. Open local Mission Control at `http://127.0.0.1:3010` in multi-bot mode for team status, the stash and viewer switching.

Interventions default off; ordinary strategy rules default on. That is why the bots can use non-model behavior without being given resources. The original world's stash and role locations may not make sense on a new map. See the [operator guide](docs/swarm-operations.md) before using another world, exposing any ports, or leaving a hosted model running.

## How it works

- Each bot's [decision loop](src/bot/brain.ts) handles strategy, immediate threats, action review and chat. Role checks and skills control which Minecraft actions it can take.
- The bots share status through the [team bulletin](src/bot/bulletin.ts) and move supplies through shared chests. Each bot keeps its own memory. There is no separate coordinator bot.
- [Authored skills](docs/skill-authoring-guide.md) cover work like finding materials, smelting and building. Generated JavaScript is off by default. When enabled, it can produce a quarantined candidate, not install or run one without operator approval.
- The [architecture notes](docs/swarm-architecture.md) map the main components and record earlier model experiments.

## Contribute

Bug reports and pull requests are welcome. Include the Minecraft version, local model, one-bot or team mode, and small steps to reproduce. Please don't include secrets or private world/log contents. For code changes:

```bash
npm test
npm run typecheck
npm run build
```

Use `npm run dev` for development with watch and trusted-skill reload, not as the normal start command. The [skill authoring guide](docs/skill-authoring-guide.md) covers how to add and test a skill; the [fine-tuning notes](finetune/README.md) document the trajectory workflow.

## Other setups and research

- [Operator guide](docs/swarm-operations.md): model providers, cost, optional combat, test-world setup, port map, streaming and generated-skill review.
- [Paper 26.3 bridge](docs/paper-26.3-test.md): experimental 26.1 client translation, not native 26.3 support.
- [Research index](docs/research/README.md): separate, controlled tests with protected world copies and server-checked results. Scripted collection and failure controls are evidence about the test harness, not proof of model learning or robotics transfer.
- [Benchmark release checklist](docs/research/benchmark-release-checklist.md) and [study protocol](docs/pilot-study-protocol.md). [Recompute and verify an offline benchmark report](docs/benchmark-pilot.md#run-the-fixture).

## Credits

Built by Jesse Weigel and contributors, on [Mineflayer](https://github.com/PrismarineJS/mineflayer) and Ollama. The Voyager skill library comes from [MineDojo/Voyager](https://github.com/MineDojo/Voyager).

[MIT license](LICENSE)
