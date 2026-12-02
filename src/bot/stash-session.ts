import type { Bot } from "mineflayer";

interface StashSession {
  /** Compared only in memory; never included in model prompts or logs. */
  world: string;
}

const sessions = new WeakMap<Bot, StashSession>();

/** Only the fixed endpoint's actual login/respawn packets establish a session. */
export function trackStashSession(bot: Bot, host: string, port: number): void {
  function update(packet: unknown): void {
    const p = packet as { worldState?: { name?: unknown; dimension?: unknown; hashedSeed?: unknown } } | null;
    const world = p?.worldState;
    sessions.delete(bot);
    // The current protocol exposes the level name separately from its dimension type.
    const seed = world?.hashedSeed;
    const seedKey =
      typeof seed === "bigint"
        ? String(seed)
        : Array.isArray(seed) && seed.length === 2 && seed.every(Number.isSafeInteger)
          ? seed.join(",")
          : null;
    if (typeof world?.name !== "string" || !world.name || !Number.isSafeInteger(world.dimension) || seedKey === null)
      return;
    sessions.set(bot, { world: JSON.stringify([host, port, world.name, world.dimension, seedKey]) });
  }
  bot._client.on("login", update);
  bot._client.on("respawn", update);
  bot.once("end", () => {
    sessions.delete(bot);
    bot._client.removeListener("login", update);
    bot._client.removeListener("respawn", update);
  });
}

export function getStashSession(bot: Bot): StashSession | undefined {
  const dimension = bot.game?.dimension;
  return dimension === "overworld" ? sessions.get(bot) : undefined;
}
