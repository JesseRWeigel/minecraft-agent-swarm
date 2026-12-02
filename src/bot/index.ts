import { trackStashSession } from "./stash-session.js";
import mineflayer from "mineflayer";
import { applyStartupGamerules } from "./startup-gamerules.js";
import { STASH_POS } from "./role.js";
import { bedTooFarFromHome } from "./bed-safety.js";
import { installPhysicsEpsilon } from "./physics-epsilon.js";
import { Vec3 } from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
const { pathfinder, goals } = pathfinderPkg;
import customPvpPkg from "@nxg-org/mineflayer-custom-pvp";
const customPvp = (customPvpPkg as any).default ?? customPvpPkg;
import { loader as autoEat } from "mineflayer-auto-eat";
import { config } from "../config.js";
import { registerBot as registerViewerBot, isUnifiedViewerStarted } from "../stream/unified-viewer.js";
import { startViewer } from "../stream/viewer.js";
import { addChatMessage, setCurrentBot } from "../stream/overlay.js";
import { abortActiveSkill, getActiveSkillName } from "../skills/executor.js";
import { registerBotMemory } from "./memory-registry.js";
import { skillRegistry } from "../skills/registry.js";
import { BotMemoryStore } from "./memory.js";
import { BotRoleConfig, ATLAS_CONFIG } from "./role.js";
import { spawn } from "node:child_process";
import path from "path";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { isNeuralServerRunning } from "../neural/bridge.js";
import { appendSnapshot } from "./advancement-log.js";
import { BOT_ROSTER } from "./role.js";
import { BotBrain, type ChatMessage, type BrainEvents } from "./brain.js";
import { parseChatCommand } from "./chat-commands.js";
import { executeChatCommand } from "./chat-command-handler.js";
import { bumpNavGeneration, safeGoto, safeMoves, pathfinderDeadMs } from "./navigation.js";
import { recordDeath, startScoreboard } from "./scoreboard.js";
import { createFallTracker, isFallDeath } from "./fall-tracker.js";
import { shouldFleeOnRespawn } from "./respawn-safety.js";
import { isHostile } from "./perception.js";

// Re-export types used by src/index.ts
export type { ChatMessage, BrainEvents as BotEvents };

async function ensureNeuralServer(): Promise<void> {
  if (await isNeuralServerRunning()) {
    console.log("[Bot] Neural server already running.");
    return;
  }
  console.log("[Bot] Starting neural server...");
  const proc = spawn("python3", [path.resolve(__dirname, "../../neural_server.py")], { stdio: "pipe" });
  proc.stdout?.on("data", (d) => console.log(`[Neural] ${d.toString().trim()}`));
  proc.stderr?.on("data", (d) => console.log(`[Neural] ${d.toString().trim()}`));
  proc.on("exit", (code) => console.log(`[Neural] Server exited (${code})`));

  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isNeuralServerRunning()) {
      console.log("[Bot] Neural server ready.");
      return;
    }
  }
  console.warn("[Bot] Neural server timed out — combat fallback active.");
}

// createBot runs once per bot, and again on every reconnect (up to
// MAX_RESTARTS times each) — none of that is "swarm start". Gate on a
// module-level flag so the snapshot fires exactly once per process, on
// whichever bot happens to spin up first, rather than once per bot or once
// per restart.
let advancementSnapshotLogged = false;
// Stall-breaker cooldown per bot name; survives the reconnect it triggers.
const stallRelogAt = new Map<string, number>();

export async function createBot(events: BrainEvents, roleConfig: BotRoleConfig = ATLAS_CONFIG) {
  if (installPhysicsEpsilon()) console.log("[Physics] collision epsilon installed (1e-7)");
  startScoreboard();
  ensureNeuralServer().catch((e) => console.warn("[Bot] Neural spawn error:", e));

  // One row per swarm start. Cheap, and it is the only record of whether any
  // of this works. Must never take the swarm down with it — a missing server
  // directory (fresh checkout, server not yet provisioned) reads as zero
  // progress, not a crash.
  if (!advancementSnapshotLogged) {
    advancementSnapshotLogged = true;
    // One row per start AND one per hour. The "hourly" history in the CSV was
    // an artifact of hourly maintenance restarts; once runs started surviving
    // multiple hours, the chart silently starved.
    const snap = () => {
      try {
        appendSnapshot(
          BOT_ROSTER.map((b) => b.name),
          new Date(),
        );
      } catch (e) {
        console.warn("[Bot] Advancement snapshot failed:", e);
      }
    };
    snap();
    setInterval(snap, 60 * 60 * 1000).unref();
  }

  // Load memory — register with executor so skill results go to this bot's file.
  const memStore = new BotMemoryStore(roleConfig.memoryFile);
  memStore.load();
  memStore.healBrokenSkillsFromRegistry(new Set(skillRegistry.keys()));

  console.log(`[Bot] Connecting to ${config.mc.host}:${config.mc.port} as ${roleConfig.username}...`);

  const bot = mineflayer.createBot({
    host: config.mc.host,
    port: config.mc.port,
    username: roleConfig.username,
    version: config.mc.protocolVersion,
    auth: config.mc.auth,
    checkTimeoutInterval: 120_000,
  });

  trackStashSession(bot, config.mc.host, config.mc.port);
  registerBotMemory(bot, memStore);

  // Base height, for the furniture placement guard. Bots were placing chests and
  // crafting tables at y=119-123 -- 50 blocks above the stash -- and then falling
  // off them. See place-guard.ts.
  if (roleConfig.stashPos) {
    (bot as unknown as { swarmBaseY?: number }).swarmBaseY = roleConfig.stashPos.y;
  }

  // Load plugins
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(customPvp);
  bot.loadPlugin(autoEat);
  // BOUND the A* search. The default searchRadius is unlimited, and a goal
  // with a huge or unreachable frontier allocates nodes until V8 dies — the
  // three "heap out of memory" crashes all fired seconds after a bot in open
  // water pathed for the shore, with heapUsed at 173MB on the last reading
  // and 8GB moments later. The longest legitimate walk in the swarm is the
  // ~210-block breeding scout; 256 covers everything real and caps the bomb.
  // (searchRadius is real in the runtime — index.js line 41, default -1 —
  // but absent from the plugin's type declarations, hence the cast.)
  // 1500ms of A* think, down from the plugin's 5000ms default. The radius
  // cap alone did NOT stop the heap bombs: a water-movement search packs
  // millions of nodes into a 5-second think, and goto-retry churn across
  // five bots stacks those contexts faster than GC reclaims them (216MB to
  // 8GB between two heap readings, crash #4). Shorter thinks mean partial
  // paths recomputed as the bot walks — same destinations, bounded cost.
  //
  // FAIL-CLOSED: apply the caps the moment the plugin exists rather than
  // inside a spawn hook alone — a missed event must not leave the pathfinder
  // running with unlimited search. Immediate attempt, inject_allowed
  // fallback, and a spawn-time reapply as the belt over the braces.
  const capPathfinder = (): boolean => {
    const pf = bot.pathfinder as unknown as { searchRadius: number; thinkTimeout: number } | undefined;
    if (!pf) return false;
    pf.searchRadius = 256;
    pf.thinkTimeout = 1500;
    return true;
  };
  if (!capPathfinder()) {
    bot.once("inject_allowed", () => {
      capPathfinder();
    });
  }
  // Network handshake diagnostics (run 539: the server held Flora's
  // position, rotation and hotbar slot frozen for hours while her client
  // walked and crafted; the server discards movement until the client
  // confirms its last teleport, so count both directions).
  {
    const net = { posSent: 0, confirmSent: 0, tpRecv: 0, last: "" };
    const tpTimes: number[] = [];
    let lastStormLog = 0;
    let stormClaims = 0;
    let stormSince = 0;
    let lastStormBreak = 0;
    let lastStormRelog = 0;
    // Long-stall breaker (run 667: Atlas spent the whole hour within one
    // block at (515, 81, -612) with 112 stall reports, 21 dig-outs and 9
    // climb-outs, while the pathfinder held a partial path and never pressed a
    // key; the server saw diggable dirt and an allowed three-block drop. A
    // rejoin gave the storm cases a clean client; give a pinned bot the same.)
    const stallSamples: { t: number; p: Vec3 }[] = [];
    const stallTimer = setInterval(() => {
      const p = bot.entity?.position;
      if (!p) return;
      const now = Date.now();
      stallSamples.push({ t: now, p: p.clone() });
      while (stallSamples.length && stallSamples[0]!.t < now - 600_000) stallSamples.shift();
      if (stallSamples.length < 18) return; // ten minutes of 30 s samples
      const spread = Math.max(...stallSamples.map((s) => s.p.distanceTo(p)));
      // Run 695: Mason's planner took a goal every few seconds for 24 minutes
      // and never produced a path, with no error in the log; he drifted a few
      // blocks on nudges, so the spread test below never fired. A dead
      // planner is a dead client: rejoin the same way, same cooldown.
      const deadMs = pathfinderDeadMs(bot);
      if (deadMs > 0 && now - (stallRelogAt.get(roleConfig.name) ?? 0) >= 1_800_000 && !bot.targetDigBlock) {
        stallRelogAt.set(roleConfig.name, now);
        console.log(
          `[StallBreak] ${roleConfig.name}: goals set but no path computed for ${Math.round(deadMs / 1000)} s at ${p.floored()}; rejoining for a fresh client`,
        );
        setTimeout(() => bot.quit(), 200);
        return;
      }
      // Run 668: five rejoins in an hour for Forge, each ten minutes apart,
      // because this cooldown lived in the bot instance and a reconnect
      // reset it; each rejoin also threw away a long dig in progress.
      if (spread > 3 || now - (stallRelogAt.get(roleConfig.name) ?? 0) < 1_800_000) return;
      if ((bot as unknown as { isSleeping?: boolean }).isSleeping) return;
      if (getActiveSkillName(bot) === "go_fishing") return; // a cast session stands still on purpose
      if (bot.targetDigBlock) return; // a long dig out of a sealed spot is progress
      stallRelogAt.set(roleConfig.name, now);
      console.log(
        `[StallBreak] ${roleConfig.name}: within ${spread.toFixed(1)} blocks of ${p.floored()} for ten minutes; rejoining for a fresh client`,
      );
      setTimeout(() => bot.quit(), 200);
    }, 30_000);
    bot.once("end", () => clearInterval(stallTimer));
    const client = bot._client as unknown as {
      write: (name: string, params: unknown) => void;
      on: (ev: string, fn: (p: any) => void) => void;
    };
    const origWrite = client.write.bind(client);
    client.write = (name: string, params: unknown) => {
      if (name === "position" || name === "position_look" || name === "look") net.posSent++;
      else if (name === "teleport_confirm") net.confirmSent++;
      return origWrite(name, params);
    };
    client.on("position", (p: any) => {
      net.tpRecv++;
      // Run 655: Blade drew 190 teleports at 217.3,45.0,-307.5 with the
      // epsilon in place. Record the exact claim the server refused, with
      // what the client thought it stood in, for the first three of a storm.
      if (tpTimes.length >= 20 && stormClaims < 3 && bot.entity?.position) {
        stormClaims++;
        const e = bot.entity;
        const c = e.position;
        const blockName = (dx: number, dy: number, dz: number) => bot.blockAt(c.offset(dx, dy, dz))?.name ?? "?";
        const ctrl = Object.entries(bot.controlState ?? {})
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join("+");
        console.log(
          `[StormClaim] ${roleConfig.name}: claim ${c.x.toFixed(3)},${c.y.toFixed(3)},${c.z.toFixed(3)} -> server ${Number(p?.x).toFixed(3)},${Number(p?.y).toFixed(3)},${Number(p?.z).toFixed(3)} vel ${e.velocity.x.toFixed(3)},${e.velocity.y.toFixed(3)},${e.velocity.z.toFixed(3)} ground=${e.onGround} ctrl=${ctrl || "none"} feet=${blockName(0, 0, 0)} head=${blockName(0, 1, 0)} above=${blockName(0, 2, 0)} below=${blockName(0, -1, 0)} x-=${blockName(-1, 0, 0)} x+=${blockName(1, 0, 0)} z-=${blockName(0, 0, -1)} z+=${blockName(0, 0, 1)}`,
        );
      }
      if (tpTimes.length < 5) stormClaims = 0;
      // Storm breaker (run 656: Forge drew 620 teleports in two water storms
      // with no controls pressed and drowned in both; a clean probe at the
      // same spot drew none, so the fault was in his client's state). Stop
      // the walk first; if the server is still refusing twenty seconds later,
      // rejoin for a fresh world and physics, the way a player would relog.
      const now = Date.now();
      if (tpTimes.length >= 40) {
        if (!stormSince) stormSince = now;
        if (now - lastStormBreak > 5_000) {
          lastStormBreak = now;
          try {
            bot.pathfinder?.setGoal(null);
            bot.clearControlStates();
          } catch {
            /* nothing to clear */
          }
          console.log(
            `[StormBreak] ${roleConfig.name}: ${tpTimes.length} teleports in 10 s; cleared the goal and controls`,
          );
        }
        if (now - stormSince > 20_000 && now - lastStormRelog > 300_000) {
          lastStormRelog = now;
          console.log(
            `[StormBreak] ${roleConfig.name}: still ${tpTimes.length} teleports in 10 s after ${Math.round((now - stormSince) / 1000)} s at ${net.last}; rejoining for a fresh world`,
          );
          setTimeout(() => bot.quit(), 200);
        }
      } else if (tpTimes.length < 5) {
        stormSince = 0;
      }
      // Run 652: 16,000 teleports in an hour is a client walking into blocks
      // the server still has. Name the moment it starts, once a minute.
      tpTimes.push(Date.now());
      while (tpTimes.length && tpTimes[0]! < Date.now() - 10_000) tpTimes.shift();
      if (tpTimes.length >= 40 && Date.now() - lastStormLog > 60_000) {
        lastStormLog = Date.now();
        console.log(
          `[TeleportStorm] ${roleConfig.name}: ${tpTimes.length} server teleports in 10 s to ${net.last}; client at ${bot.entity?.position?.floored()}, held ${bot.heldItem?.name ?? "nothing"}, digging ${bot.targetDigBlock ? `${bot.targetDigBlock.name} at ${bot.targetDigBlock.position}` : "nothing"}`,
        );
      }
      net.last = `${Number(p?.x).toFixed(1)},${Number(p?.y).toFixed(1)},${Number(p?.z).toFixed(1)} id=${p?.teleportId}`;
      if (net.tpRecv <= 3 || net.tpRecv % 25 === 0) {
        console.log(`[NetDebug] ${roleConfig.name} server teleport #${net.tpRecv}: ${net.last}`);
      }
    });
    const timer = setInterval(() => {
      const e = bot.entity?.position;
      console.log(
        `[NetDebug] ${roleConfig.name}: sent pos=${net.posSent} confirm=${net.confirmSent} recv teleports=${net.tpRecv} (last ${net.last || "none"}) client at ${e ? e.floored() : "?"}`,
      );
      net.posSent = 0;
      net.confirmSent = 0;
    }, 120_000);
    bot.once("end", () => clearInterval(timer));
  }

  // Dig confirmation guard (run 652: Mason stood inside the server's stone
  // floor for two hours while the server put him back five times a second,
  // 16,000 teleports in the hour. A clean probe client at the same spot
  // walked freely, and the server's copy of the tunnel still had the blocks
  // his client had "dug". mineflayer marks a dug block air the moment its
  // own timer ends; the server answers an honoured dig with a block update
  // about 60 ms later (probe dig, 2026-09-16). Trust the server: when no
  // update reaches this position within 1.5 s, put the block back so the
  // pathfinder stops walking into it, and say so.)
  {
    type UpdateFn = (point: Vec3, stateId: number) => void;
    const patched = bot as unknown as { _updateBlockState: UpdateFn };
    const orig = patched._updateBlockState;
    let restoring = false;
    let audited = 0;
    let unconfirmed = 0;
    patched._updateBlockState = (point: Vec3, stateId: number) => {
      if (restoring || stateId !== 0) {
        orig(point, stateId);
        return;
      }
      const pos = point.floored();
      const before = bot.blockAt(pos);
      orig(point, stateId);
      if (!before || before.type === 0) return;
      let confirmed = false;
      const ev = `blockUpdate:${pos}`;
      const onServer = () => {
        confirmed = true;
      };
      const emitter = bot as unknown as {
        on: (event: string, fn: () => void) => void;
        removeListener: (event: string, fn: () => void) => void;
      };
      emitter.on(ev, onServer);
      setTimeout(() => {
        emitter.removeListener(ev, onServer);
        audited++;
        if (confirmed) return;
        const now = bot.blockAt(pos);
        if (!now || now.type !== 0) return;
        unconfirmed++;
        restoring = true;
        try {
          orig(pos, before.stateId);
        } finally {
          restoring = false;
        }
        console.log(
          `[DigAudit] ${roleConfig.name}: no server update for the dig of ${before.name} at ${pos} within 1.5 s; restored it (client at ${bot.entity.position.floored()}, held ${bot.heldItem?.name ?? "nothing"}, ${unconfirmed} unconfirmed of ${audited} digs)`,
        );
      }, 1500);
    };
  }

  bot.once("spawn", () => {
    capPathfinder();
  });

  // ── Create the event-driven brain ──
  const brain = new BotBrain(bot, roleConfig, events, memStore);

  // ── Spawn safety ──────────────────────────────────────────────────────────
  let spawnSafetyRunning = false;
  let resolveSpawnSafetyDone!: () => void;
  const spawnSafetyDone = new Promise<void>((r) => {
    resolveSpawnSafetyDone = r;
  });

  async function runSpawnSafety() {
    if (spawnSafetyRunning) return;
    spawnSafetyRunning = true;
    await new Promise((r) => setTimeout(r, 800));
    const p = bot.entity.position;
    console.log(
      `[Bot] ${roleConfig.name} spawned at ${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)} — no spawn commands (honest-spawn era)`,
    );
    // A death loop means the bed itself is the trap. Run 573: Atlas slept in
    // a frontier bed at (531, 62, -600) beside a pond with a drowned in it
    // and died nine times in forty minutes, twenty seconds apart, while this
    // handler only logged. Breaking our own bed is ordinary play: the next
    // death respawns at world spawn, and the village bed-claim reflex runs
    // again. First get clear of whatever is standing over the bed.
    try {
      const hostile = bot.nearestEntity(
        (e) => e.type === "hostile" || /drowned|zombie|skeleton|creeper|spider|pillager/.test(String(e.name ?? "")),
      );
      if (hostile && hostile.position.distanceTo(bot.entity.position) < 10) {
        const away = bot.entity.position.minus(hostile.position);
        await bot.lookAt(bot.entity.position.offset(away.x * 4, 0, away.z * 4), true).catch(() => {});
        bot.setControlState("sprint", true);
        bot.setControlState("forward", true);
        bot.setControlState("jump", true);
        await new Promise((r) => setTimeout(r, 3500));
        bot.clearControlStates();
        console.log(`[Bot] ${roleConfig.name} respawn scatter: ran from ${hostile.name} for 3.5s`);
      }
      const bed = bot.findBlock({ matching: (b) => b.name.endsWith("_bed"), maxDistance: 10 });
      // Only a bed the deaths cluster around is the trap. Run 574: four bots
      // broke the shared village bed at (307, 63, -321) after four unrelated
      // deaths in fifteen minutes (falls, zombies, a drowning elsewhere).
      const clustered = bed
        ? recentDeathSpots.filter((d) => Math.hypot(d.x - bed.position.x, d.z - bed.position.z) <= 16).length
        : 0;
      // A bed far from the village is a bad respawn point whatever the death
      // count: it keeps the bot out there with the night mobs and away from
      // its work. Runs 803 and 804, Forge at the plains village bed 650
      // blocks east, sixteen deaths in two hours.
      const home = roleConfig.stashPos ?? STASH_POS;
      const farBed = !!bed && bedTooFarFromHome(bed.position, home);
      if (bed && farBed) {
        console.log(
          `[Bot] ${roleConfig.name} respawned at a bed ${Math.round(Math.hypot(bed.position.x - home.x, bed.position.z - home.z))} blocks from the village at ${bed.position} — breaking it so the next respawn is home`,
        );
      }
      if (bed && clustered < 3 && !farBed) {
        console.log(
          `[Bot] ${roleConfig.name} death loop but only ${clustered} of the recent deaths were near the bed at ${bed.position} — keeping it`,
        );
      } else if (bed) {
        if (bed.position.distanceTo(bot.entity.position) > 4) {
          await safeGoto(bot, new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2), 15_000).catch(
            () => {},
          );
        }
        if (bed.position.distanceTo(bot.entity.position) <= 5) {
          // Run 618: "broke the lethal bed at (286, 70, -375)" was logged 144
          // times in one hour. Check the block after the dig so a bed the
          // server keeps is visible in the log instead of a phantom success.
          await bot.dig(bed);
          brain.resetBedClaim();
          const after = bot.blockAt(bed.position)?.name ?? "?";
          console.log(
            `[Bot] ${roleConfig.name} broke the lethal bed at ${bed.position} (block now ${after}) — respawn resets to world spawn, village bed-claim rearmed`,
          );
        } else {
          console.log(`[Bot] ${roleConfig.name} could not reach the lethal bed at ${bed.position}`);
        }
      } else {
        console.log(`[Bot] ${roleConfig.name} death loop with no bed within 10 blocks — nothing to break`);
      }
    } catch (e) {
      console.warn(`[Bot] ${roleConfig.name} lethal-respawn handling failed:`, (e as Error).message);
    }
    spawnSafetyRunning = false;
    resolveSpawnSafetyDone();
  }

  // ── Event handlers ────────────────────────────────────────────────────────

  // In-game chat — ignore self. Other bots are heard ONLY when they address this
  // bot by name, and at most once per sender per cooldown window. This enables
  // team coordination ("Mason! Craft a chest!") without runaway feedback loops.
  const BOT_USERNAMES = new Set(["Atlas", "Flora", "Forge", "Mason", "Blade"]);
  const BOT_CHAT_COOLDOWN_MS = 45_000;
  const lastBotChatHeard = new Map<string, number>();
  bot.on("chat", async (username, message) => {
    if (!username || username === bot.username) return;
    if (BOT_USERNAMES.has(username)) {
      const mentionsMe = message.toLowerCase().includes(roleConfig.name.toLowerCase());
      const last = lastBotChatHeard.get(username) ?? 0;
      if (!mentionsMe || Date.now() - last < BOT_CHAT_COOLDOWN_MS) return;
      lastBotChatHeard.set(username, Date.now());
      brain.queueChat({ source: "minecraft", username, message, timestamp: Date.now() });
      return;
    }
    // Ignore server system messages (gamerule results, TP confirmations, etc.)
    if (message.startsWith("Gamerule ") || message.startsWith("Set spawn") || message.startsWith("Teleported ")) return;
    console.log(`[MC Chat] ${username}: ${message}`);

    // Eval commands
    if (message.startsWith("/eval ") || message === "/eval") {
      if (!config.bot.commandWhitelist.includes(username)) {
        console.warn(`[EVAL] Ignored untrusted eval request from ${username}`);
        return;
      }
      const parts = message.trim().split(/\s+/);
      const { evalSkill, evalAll } = await import("../eval/runner.js");
      if (parts[1] === "all") {
        evalAll(bot, parts[2]).catch((e: any) => bot.chat(`[EVAL] Error: ${e.message}`));
      } else if (parts[1]) {
        evalSkill(bot, parts[1]).catch((e: any) => bot.chat(`[EVAL] Error: ${e.message}`));
      } else {
        bot.chat("[EVAL] Usage: /eval <skillname>  or  /eval all [filter]");
      }
      return;
    }

    const parsedCommand = parseChatCommand(username, message, config.bot.commandWhitelist);
    if (parsedCommand.kind === "denied") return;
    if (parsedCommand.kind === "invalid") {
      bot.chat(parsedCommand.message);
      return;
    }
    if (parsedCommand.kind === "command") {
      await executeChatCommand(parsedCommand.command, username, {
        bot,
        brain,
        memory: memStore,
        abortActiveSkill: () => abortActiveSkill(bot),
        stopMovement: () => {
          bumpNavGeneration(bot);
          bot.pathfinder.setGoal(null); // synchronous reset; stop() only raises a flag that kills the NEXT walk
          bot.clearControlStates();
        },
        goToPlayer: async (playerName) => {
          const player = bot.players[playerName]?.entity;
          if (!player) throw new Error("player is not visible");
          const { x, y, z } = player.position;
          bot.pathfinder.setMovements(safeMoves(bot));
          await safeGoto(bot, new goals.GoalNear(x, y, z, 2), 15_000);
        },
      });
      return;
    }

    // Queue for the brain to process
    brain.queueChat({
      source: "minecraft",
      username,
      message,
      timestamp: Date.now(),
    });
    addChatMessage(username, message, "free");
  });

  // Death cause capture — the server's death message ("X drowned", "X
  // suffocated in a wall", "X fell from a high place"…) arrives as chat just
  // before/with the death event. Recording the real cause (was hardcoded
  // "unknown") lets us diagnose recurring death-traps and feeds the bots'
  // death-location avoidance.
  let lastDeathMessage = "";
  // Respawn-camp breaker state: a mob parked on the spawnpoint has now
  // massacred two bots on two days (Forge, 9 pillager deaths; Mason, 40
  // zombie deaths at ~12s a life). The bot respawns INTO the kill zone and
  // dies before the brain takes a single decision.
  const recentDeathTimes: number[] = [];
  const DEATH_RE =
    /\b(drowned|suffocat|fell|hit the ground|tried to swim in lava|burned|went up in flames|walked into fire|was slain|was shot|was blown up|blew up|was killed|starv|was pricked|was squashed|was impaled|was struck|froze|magma|withered|didn'?t want to live)/i;
  bot.on("messagestr", (msg: string) => {
    if (msg.includes(roleConfig.username) && DEATH_RE.test(msg)) lastDeathMessage = msg.trim();
  });

  // Death
  //
  // RESPAWN-LOOP BREAKER. Spawn safety runs once at connect and sets
  // /spawnpoint wherever the bot lands. Nothing re-validates it afterwards, so a
  // bot that dies while on a ledge or self-built pillar gets that spot as its
  // PERMANENT respawn point — and then respawns into the same fatal drop
  // forever. Mason did exactly this: 55 falls in one hour, 58 of the swarm's 95
  // deaths, every one "fell from a high place. Respawning...".
  //
  // The loop is self-reinforcing and cannot break on its own, so detect it by
  // repetition and clear the spawnpoint back to a safe landing.
  let recentDeaths: number[] = [];
  let recentDeathSpots: { x: number; y: number; z: number; t: number }[] = [];
  let respawnFixing = false;
  // Sized against a measured loop, not a guess. Atlas died 460 times in three
  // days at a median of 235s between deaths — so a 4-in-180s window could never
  // close, and the breaker sat silent through the worst death loop the project
  // has had. 12 of 49 gaps were under 60s, so the old window caught only the
  // bursts and missed the steady bleed entirely.
  //
  // 4 deaths in 15 minutes is still far outside healthy (the whole swarm runs
  // 2-6/hr), and it catches a 235s cadence with room to spare.
  const LOOP_WINDOW_MS = 900_000;
  const LOOP_THRESHOLD = 4;

  // Highest ground the bot last stood on, and when. Falls are the top killer
  // (13 of 33 deaths this session, 9 of them Atlas) and every movement config
  // already caps maxDropDown at 3, so the pathfinder is not routing them off
  // ledges — two of the sampled falls happened right after `idle` and `eat`,
  // with no navigation running at all. Two hypotheses died against the source
  // before this: allowFreeMotion only engages for entity goals (pathfinder
  // index.js:421) so it never applies to explore's coordinate goals, and the
  // teleport fallback is gated off by default. Record the actual drop instead
  // of guessing a third time.
  //
  // The first version of this logged nothing across two real fall deaths: it
  // recorded ground height on every grounded tick, but a falling bot LANDS
  // before it dies, and that landing overwrote the height with the bottom of the
  // fall. See fall-tracker.ts — the origin is captured on the ground->airborne
  // transition so it survives the landing tick.
  const fallTracker = createFallTracker(bot.entity?.position.y ?? 0);

  // How does a bot get 48 blocks above its own base?
  //
  // 13 of 26 falls this session came from one small volume at x=284-286,
  // y=118-120, z=-320 to -322. That is the stash's x, 48 blocks up: the
  // cobblestone tower the pathfinder built while escaping being stuck. Every
  // sample reads controls=none pathing=false, so the bot is stationary at the
  // top when it comes off.
  //
  // Four hypotheses have died here — allowFreeMotion (entity goals only), the
  // teleport unstick (gated off), neural combat (never runs), and the
  // underground rescue (0 fires this session). The missing fact is not why he
  // falls, it is how he ASCENDS, and nothing records that. Log the crossing.
  const ASCENT_TRIGGER_ABOVE_BASE = 30;
  let wasHigh = false;
  bot.on("move", () => {
    if (!bot.entity) return;
    const baseY = roleConfig.stashPos?.y;
    if (baseY !== undefined) {
      const p = bot.entity.position;
      const high = p.y > baseY + ASCENT_TRIGGER_ABOVE_BASE;
      if (high && !wasHigh) {
        console.log(
          `[Ascent] ${roleConfig.name} rose to y=${p.y.toFixed(0)} at ${p.x.toFixed(0)},${p.z.toFixed(0)} ` +
            `(${(p.y - baseY).toFixed(0)} above base) onGround=${bot.entity.onGround}`,
        );
      } else if (!high && wasHigh) {
        console.log(`[Ascent] ${roleConfig.name} back down to y=${p.y.toFixed(0)}`);
      }
      wasHigh = high;
    }
    // Three mechanism hypotheses died against the source before this, each
    // plausible and each never actually firing: allowFreeMotion (only read for
    // entity goals), the teleport unstick (gated off), and neural combat's raw
    // sprint+strafe (0 runs all session). Atlas is 7-for-7 on fall deaths, three
    // from y=116. Stop guessing what moves him and record it: whatever holds the
    // controls at the instant he leaves the ground is the answer.
    const held = Object.entries(bot.controlState)
      .filter(([, on]) => on)
      .map(([k]) => k)
      .join("+");
    // What the bot was standing on, and where.
    //
    // Atlas has died 460 times in three days, every ~4 minutes, clustered 2-10
    // blocks from the stash between y=71 and y=95, alternating "fell from a high
    // place" and "fell off a ladder". Every sample says controls=none
    // pathing=false, so he is not climbing when he comes off — but nothing
    // records WHAT he leaves or WHERE, so the mechanism is still guesswork after
    // three dead hypotheses. Position plus footing is the missing fact.
    const p = bot.entity.position;
    const at = bot.blockAt(p)?.name ?? "?";
    const below = bot.blockAt(p.offset(0, -1, 0))?.name ?? "?";
    const ctx =
      `controls=${held || "none"} pathing=${bot.pathfinder?.isMoving?.() ?? "?"} ` +
      `vel=${bot.entity.velocity.y.toFixed(2)} at=${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)} ` +
      `in=${at} on=${below}`;
    // Report whether the block below is genuinely solid, separately from what
    // bot.entity.onGround claims. Three fall records showed vel=-0.08 (one tick
    // of gravity) at the last tick the flag said true, so the flag lags and the
    // world is the more reliable witness.
    const belowBlock = bot.blockAt(p.offset(0, -1, 0));
    const onSolid = belowBlock?.boundingBox === "block";
    const feet = p.floored();
    fallTracker.update(bot.entity.position.y, bot.entity.onGround, Date.now(), ctx, onSolid, {
      x: feet.x,
      y: feet.y,
      z: feet.z,
    });
  });

  // Run before resuming, if something lethal is standing where you woke up.
  //
  // The first action after a death was explore 23 times, go_to 13, mine_block 5
  // and flee ZERO times across one 9h session. Bots respawn at the base and walk
  // straight back into whatever killed them. Flora died three times in 76
  // seconds that way at y=69, two blocks from the stash, and her role has flee
  // but no attack, so running is her only defence and nothing ever chose it.
  //
  // Fleeing works when picked (119 successful flees in the same session). The
  // gap was that nothing looked for danger at the instant a bot is most exposed:
  // freshly respawned, unarmoured, unarmed.
  //
  // Hooked to "spawn", not "respawn". mineflayer emits `respawn` when the server
  // sends the respawn PACKET, at which point isAlive is false and the entity is
  // not yet placed; `spawn` fires once health is restored and the bot is really
  // in the world (see mineflayer/lib/plugins/health.js). The first version
  // listened on `respawn` and fired zero times across 29 deaths.
  //
  // Both branches log. The first version only logged when it decided to flee,
  // so a zero count could not distinguish "never ran" from "ran and found
  // nothing", which is the same observability gap that cost days on the fall
  // and deposit investigations.
  bot.on("spawn", () => {
    setTimeout(() => {
      try {
        if (!bot.entity) return;
        const hostile = bot.nearestEntity((e) => e !== bot.entity && isHostile(e));
        const dist = hostile ? hostile.position.distanceTo(bot.entity.position) : null;
        if (shouldFleeOnRespawn(dist)) {
          console.log(
            `[Respawn] ${roleConfig.name} woke up ${dist!.toFixed(1)} blocks from ${hostile!.name ?? "a hostile"} — fleeing before resuming`,
          );
          brain.executeDeterministicAction("flee", {}, "Respawn hostile reflex").catch(() => {});
        } else {
          console.log(
            `[Respawn] ${roleConfig.name} spawn check: nearest hostile ${dist === null ? "none" : dist.toFixed(1) + " blocks"} — resuming`,
          );
        }
      } catch (err) {
        // Never let the safety check itself break a spawn, but do not swallow
        // it silently either: a thrown check is indistinguishable from a quiet
        // one in the log, and that is how the first version hid.
        console.log(`[Respawn] ${roleConfig.name} spawn check failed: ${(err as Error).message}`);
      }
    }, 1200); // let the spawn settle so position and entities are current
  });

  bot.on("death", () => {
    const pos = bot.entity.position;
    const cause = lastDeathMessage || "unknown";
    memStore.recordDeath(pos.x, pos.y, pos.z, cause, String(bot.game?.dimension ?? ""));
    // Runs 699-700: Mason fell 28 blocks from the same Nether ledge lip at
    // y=57 into lava twice in an hour. The death spot sits at the bottom, so
    // the route cost around it never touched the lip. Record the fall's
    // starting height as a second spot, so the lip itself is priced.
    {
      const dropNow = fallTracker.dropFrom(pos.y);
      if (dropNow > 3) {
        const originY = fallTracker.originY();
        memStore.recordDeath(
          pos.x,
          originY,
          pos.z,
          `${cause} (fall origin, ${dropNow.toFixed(0)} blocks above the death)`,
          String(bot.game?.dimension ?? ""),
        );
      }
    }
    recordDeath(roleConfig.name);
    recentDeathTimes.push(Date.now());
    while (recentDeathTimes.length > 12) recentDeathTimes.shift();

    // What was it WEARING when it died?
    //
    // Deaths ran 19-22/hr with "was shot by" dominant, and I could not tell from
    // the log whether bots were armoured: grepping for "armor" only matched the
    // LLM's own chatter about hunting iron, not the equipment state. equipBestArmor
    // logs when it equips something, which says nothing about what is worn at the
    // moment of death — an unarmoured bot that never found armour logs nothing at
    // all. Record the slots directly so the next spike is answerable.
    const worn = [5, 6, 7, 8].map((slot) => bot.inventory.slots[slot]?.name ?? "-").join(",");
    const drop = fallTracker.dropFrom(pos.y);
    // A fall death ALWAYS prints its record, however small the computed drop.
    // Gating on drop > 1 meant Blade's "fell from a high place" produced nothing
    // while a 1.1 block drop on Forge's zombie death produced a full record --
    // the instrument silent on the one case the investigation is waiting for.
    // When the tracker is confused, its own number cannot be the gate.
    const fallInfo =
      drop > 1 || isFallDeath(cause)
        ? ` Fell ${drop.toFixed(1)} blocks from y=${fallTracker.originY().toFixed(0)} ` +
          `(airborne ${(fallTracker.airborneMs(Date.now()) / 1000).toFixed(1)}s, ${fallTracker.originContext()})` +
          // Sampled one tick earlier, while still standing. The departure sample
          // above reads the block below a bot that is already over the gap, so
          // its on= is air for any fall at all and answers nothing.
          ` [stood ${fallTracker.originFooting() || "NEVER ON SOLID GROUND"}` +
          ` ${fallTracker.footingAgeMs(Date.now())}ms before leaving]`
        : "";
    console.log(`[Bot] I died! Cause: ${cause}. Armor: ${worn}.${fallInfo} Respawning...`);
    // Read the spot the bot left, as it is NOW. Run 752: two of Mason's lava
    // deaths were 2.0 and 3.5 block drops off gravel into lava while the
    // planner was walking. Gravel falls when its support goes, so the support
    // reading "air" here, with lava under it, says the ground collapsed, while
    // the support still standing says the planner walked off a safe block onto
    // a lava landing. Those want opposite fixes.
    if (fallInfo) {
      const fp = fallTracker.originFootingPos();
      if (fp) {
        const nameAt = (dy: number) => bot.blockAt(new Vec3(fp.x, fp.y + dy, fp.z))?.name ?? "?";
        console.log(
          `[FallColumn] ${roleConfig.name} footing ${fp.x},${fp.y},${fp.z} ` +
            `feet=${nameAt(0)} support=${nameAt(-1)} under=${nameAt(-2)}/${nameAt(-3)}/${nameAt(-4)}`,
        );
      }
    }
    lastDeathMessage = "";
    brain.markDeathInterruption();
    abortActiveSkill(bot);

    // RESYNC the inventory after respawn. Deaths (lava especially) can leave
    // mineflayer's client-side inventory stale — twice now a bot's own view
    // went blind to items the server said it held, and every count-reading
    // override silently declined for hours (the 5-diamond endgame, the dive,
    // the pickless re-arm). Opening any container makes the server resend the
    // full window including the player inventory section, which is the one
    // reliable in-protocol refresh. Bots respawn at the village where chests
    // are everywhere; if none is in range the next natural chest visit heals
    // it instead.
    setTimeout(() => {
      void (async () => {
        try {
          const chest = bot.findBlock({ matching: (b) => b.name === "chest", maxDistance: 12 });
          if (!chest) return;
          const win = await bot.openContainer(chest);
          await new Promise((r) => setTimeout(r, 500));
          win.close();
          console.log(`[Bot] ${roleConfig.name} post-death inventory resync via chest at ${chest.position}`);
        } catch {
          /* best effort — a missed resync just waits for the next chest */
        }
      })();
    }, 4000);

    const now = Date.now();
    recentDeaths = recentDeaths.filter((t) => now - t < LOOP_WINDOW_MS);
    recentDeaths.push(now);
    recentDeathSpots = recentDeathSpots.filter((d) => now - d.t < LOOP_WINDOW_MS);
    recentDeathSpots.push({ x: pos.x, y: pos.y, z: pos.z, t: now });

    if (recentDeaths.length >= LOOP_THRESHOLD && !respawnFixing) {
      respawnFixing = true;
      console.warn(
        `[Bot] ${roleConfig.name} died ${recentDeaths.length}x in ${LOOP_WINDOW_MS / 1000}s — respawn point looks lethal, resetting it`,
      );
      recentDeaths = [];
      // Re-run the same landing routine used at connect: spreadplayers to a
      // topmost safe block, then set the spawnpoint where it actually lands.
      setTimeout(() => {
        runSpawnSafety()
          .catch((e) => console.warn(`[Bot] respawn reset failed:`, e))
          .finally(() => {
            respawnFixing = false;
          });
      }, 2000);
    }
  });

  // Kicked
  bot.on("kicked", (reason) => {
    console.log(`[Bot] Kicked: ${JSON.stringify(reason)}`);
    brain.stop();
  });

  // Errors
  bot.on("error", (err) => {
    console.error("[Bot] Error:", err);
  });

  // Re-run spawn safety on every respawn
  // Only the first bot (Atlas) sends gamerule commands to avoid disconnect.spam kicks
  bot.on("spawn", async () => {
    // Run 618: Forge died 153 times in one hour, once every twenty seconds,
    // every time "fell 27 blocks from y=50" within 0.2 s of respawning at
    // the world spawn after the death-loop rule had broken his bed. Hold
    // the client still until the chunks around the spawn point have
    // arrived, and record what it is standing on, so the next loop is
    // readable from the log.
    try {
      const b = bot as unknown as { physicsEnabled: boolean };
      b.physicsEnabled = false;
      await Promise.race([bot.waitForChunksToLoad(), new Promise((r) => setTimeout(r, 8_000))]);
      b.physicsEnabled = true;
      const p = bot.entity.position.floored();
      const under = [1, 2, 3].map((dy) => bot.blockAt(p.offset(0, -dy, 0))?.name ?? "?").join("/");
      console.log(`[Respawn] ${roleConfig.name} at ${p} standing over ${under}`);
    } catch (e) {
      (bot as unknown as { physicsEnabled: boolean }).physicsEnabled = true;
      console.log(`[Respawn] ${roleConfig.name} chunk wait failed: ${(e as Error).message}`);
    }
    await applyStartupGamerules(bot, roleConfig.username, config.bot.allowInterventions, config.mc.version);
    runSpawnSafety().catch((e) => console.warn("[Bot] Spawn safety error:", e));

    // Camp breaker: after 3+ deaths inside 5 minutes, the first move on
    // respawn is LEAVING — sprint 25 blocks away from the visible hostile
    // (or just away) before the camper lands its next hit. Runs after spawn
    // safety has placed the bot, since that placement is the kill zone.
    const rapidDeaths = recentDeathTimes.filter((t) => Date.now() - t < 300_000).length;
    if (rapidDeaths >= 3) {
      setTimeout(() => {
        try {
          const HOSTILES = new Set(["zombie", "skeleton", "pillager", "creeper", "spider", "drowned", "husk"]);
          const hostile = bot.nearestEntity((e) => HOSTILES.has(e.name ?? ""));
          const p = bot.entity.position;
          let dx = 25;
          let dz = 0;
          if (hostile && p.distanceTo(hostile.position) < 20) {
            const vx = p.x - hostile.position.x;
            const vz = p.z - hostile.position.z;
            const m = Math.hypot(vx, vz) || 1;
            dx = (vx / m) * 25;
            dz = (vz / m) * 25;
          }
          console.log(
            `[CampBreaker] ${roleConfig.name}: ${rapidDeaths} deaths in 5min — sprinting clear` +
              (hostile ? ` of the ${hostile.name}` : ""),
          );
          bot.pathfinder.setMovements(safeMoves(bot));
          bot.pathfinder.setGoal(new goals.GoalXZ(p.x + dx, p.z + dz));
        } catch (e) {
          console.log(`[CampBreaker] failed: ${(e as Error).message}`);
        }
      }, 2_500);
    }
  });

  // One-time setup on first spawn
  bot.once("spawn", () => {
    console.log("[Bot] Spawned! Starting event-driven brain...");

    // KIT-DELTA LOGGER. Forge assembled a full Nether kit at 00:15 and an hour
    // later held one lump of coal — with keepInventory on, the keep-rule live,
    // and no deposit in sight. Three ground-truth sweeps this week contradicted
    // three inferences about where kit items were; this ends the guessing:
    // every gain/loss of a kit-relevant item logs the moment, the place, and
    // what the bot was doing when it happened.
    // gold_ingot + golden_boots joined the watchlist 2026-09-08: Blade's piglin
    // payroll has now vanished from his pocket three times with three different
    // partial explanations — the next disappearance gets caught on tape.
    const KIT_ITEMS = new Set([
      "bucket",
      "water_bucket",
      "lava_bucket",
      "flint_and_steel",
      "iron_ingot",
      "flint",
      "gold_ingot",
      "golden_boots",
      // Wax On kit (2026-09-11): a crafted copper block, shears and a harvested
      // honeycomb vanished from Forge's pack twice with keepInventory on and
      // no deposit logged; watch them so the next loss names the action.
      "copper_block",
      "honeycomb",
      "shears",
      "campfire",
    ]);
    bot.inventory.on("updateSlot", (slot: number, oldItem: any, newItem: any) => {
      const was = oldItem && KIT_ITEMS.has(oldItem.name) ? `${oldItem.count}x ${oldItem.name}` : null;
      const now = newItem && KIT_ITEMS.has(newItem.name) ? `${newItem.count}x ${newItem.name}` : null;
      if (!was && !now) return;
      if (was === now) return;
      const p = bot.entity?.position?.floored();
      const doing = getActiveSkillName(bot) ?? "no-skill";
      console.log(
        `[Kit] ${roleConfig.name} slot ${slot}: ${was ?? "(empty)"} -> ${now ?? "(empty)"} at ${p?.x},${p?.y},${p?.z} during ${doing}`,
      );
    });

    // Start browser viewer — use unified viewer if available, fall back to per-bot viewer
    if (isUnifiedViewerStarted()) {
      registerViewerBot(roleConfig.name, bot);
    } else {
      startViewer(bot, roleConfig.viewerPort);
    }

    // Pathfinder config
    bot.pathfinder.thinkTimeout = 10000;

    // BOUND THE SEARCH. This is the fourth OOM crash's root cause.
    //
    // mineflayer-pathfinder defaults to searchRadius = -1, documented in the
    // library as "don't limit the search", and nothing here ever set it. A*
    // then expands in every direction with only a timer to stop it, while
    // closedDataSet and openDataMap accumulate for the whole thinkTimeout.
    // gatherWood raises that to 30s, so an unreachable target means 30 seconds
    // of unbounded node growth.
    //
    // That is why raising the heap ceiling from 4GB to 8GB did not help: with no
    // spatial bound the search simply fills whatever memory exists and dies at
    // the new limit. The crash reached 8,185MB of an 8,192MB ceiling.
    //
    // It also explains the profile — heap flat at ~300MB, then instant death.
    // Nothing accumulates until one pathfind targets somewhere unreachable, and
    // that search never converges.
    //
    // 96. The progression here was measured, not guessed:
    //   128  OOMed at 8,184MB within minutes (volume ~8.5M positions)
    //    64  memory solved (heap max 285MB) but starved navigation:
    //        ACTION_SUCCESS_PCT 63 -> 38, "No path to the goal" 15/hr -> 80/hr,
    //        stuck 15/hr -> 166/hr, items 300/hr -> 154/hr
    //    96  ~3.4x the node budget of 64, so roughly 970MB worst case against
    //        an 8GB ceiling, while restoring reach for bots that explore ~119
    //        blocks per hop against a 200-block wood leash.
    //
    // A* only exhausts its bound when the goal is UNREACHABLE,
    // and then it explores the whole permitted volume. Node count scales with
    // the cube of the radius, so 128 blocks is roughly 8.5M candidate positions
    // (~850MB of nodes) per search, times five bots searching at once. That is
    // why searchRadius=128 still OOMed at 8,184MB within minutes.
    //
    // I sized the first bound like a travel distance instead of a memory
    // budget, then over-corrected into one too tight to navigate with. Node
    // count scales with the cube of radius, so the safe window is wide: 96 buys
    // back reach at a fraction of the ceiling.
    // Cast: the bundled @types/mineflayer-pathfinder predates searchRadius, but
    // the runtime reads it (index.js:41 sets the -1 default, :75 consumes it).
    (bot.pathfinder as unknown as { searchRadius: number }).searchRadius = 96;
    console.log(`[Pathfinder] ${roleConfig.name}: searchRadius=96 thinkTimeout=${bot.pathfinder.thinkTimeout}ms`);

    // Auto-eat config
    bot.autoEat.opts = {
      priority: "foodPoints",
      minHunger: 14,
      minHealth: 6,
      bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato"],
      returnToLastItem: true,
      offhand: false,
      eatingTimeout: 3000,
      strictErrors: false,
    };

    // Start the brain after spawn safety completes
    spawnSafetyDone
      .then(() => {
        brain.start();
      })
      .catch((e) => {
        console.error("[Bot] Brain start failed:", e);
      });
  });

  return {
    bot,
    queueChat: (msg: ChatMessage) => brain.queueChat(msg),
    stop: () => {
      brain.stop();
      bot.quit();
    },
  };
}
