import type { Bot } from "mineflayer";
import pkg from "mineflayer-pathfinder";
import { ownsCurrentNavigation, safeGoto } from "../bot/navigation.js";

const { goals } = pkg;

/**
 * Bake raw potatoes at the nearest furnace. Run 609: the village trip
 * brought 28 potatoes home and three bots ate them raw at one hunger each;
 * a baked potato restores five. The stash holds thousands of coal.
 * Returns the number of baked potatoes taken out of the furnace.
 */
export async function bakePotatoes(bot: Bot, maxCount = 16): Promise<number> {
  if (!ownsCurrentNavigation(bot)) return 0;
  const count = (name: string) =>
    bot.inventory
      .items()
      .filter((i) => i.name === name)
      .reduce((n, i) => n + i.count, 0);
  const potatoes = Math.min(maxCount, count("potato"));
  const fuel = bot.inventory.items().find((i) => i.name === "coal" || i.name === "charcoal");
  if (potatoes < 1 || !fuel) return 0;
  let furnaceBlock = bot.findBlock({
    matching: (b) => b.name === "furnace" || b.name === "lit_furnace",
    maxDistance: 24,
  });
  if (!furnaceBlock) {
    console.log(`[Bake] ${bot.username}: no furnace within 24 blocks`);
    return 0;
  }
  const fp = furnaceBlock.position;
  await safeGoto(bot, new goals.GoalNear(fp.x, fp.y, fp.z, 2), 30_000, 8_000).catch(() => {});
  if (!ownsCurrentNavigation(bot)) return 0;
  if (bot.entity.position.distanceTo(fp) > 4.5) {
    console.log(`[Bake] ${bot.username}: could not reach the furnace at ${fp}`);
    return 0;
  }
  furnaceBlock = bot.findBlock({
    matching: (b) => b.name === "furnace" || b.name === "lit_furnace",
    maxDistance: 6,
  });
  if (!furnaceBlock) return 0;
  let baked = 0;
  let furnaceRef: Awaited<ReturnType<typeof bot.openFurnace>> | null = null;
  try {
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    const openPromise = bot.openFurnace(furnaceBlock);
    let openExpired = false;
    openPromise
      .then((lateFurnace) => {
        if (openExpired && ownsCurrentNavigation(bot) && bot.currentWindow === lateFurnace) {
          try {
            lateFurnace.close();
          } catch {
            /* ignore close failure on late window */
          }
        }
      })
      .catch(() => {});
    const furnace = (await Promise.race([
      openPromise,
      new Promise((_, rej) => {
        openTimer = setTimeout(() => {
          openExpired = true;
          rej(new Error("openFurnace timeout"));
        }, 10_000);
        openTimer.unref?.();
      }),
    ]).finally(() => {
      if (openTimer !== undefined) clearTimeout(openTimer);
    })) as Awaited<ReturnType<typeof bot.openFurnace>>;
    // A pending open may resolve with a successor's window. Only take
    // responsibility for cleanup once the opening skill still owns navigation.
    const canUseFurnace = () => ownsCurrentNavigation(bot) && bot.currentWindow === furnace;
    if (!canUseFurnace()) return 0;
    furnaceRef = furnace;

    try {
      if (furnace.outputItem()) await furnace.takeOutput();
      if (!canUseFurnace()) return 0;
      const jammedInput = furnace.inputItem();
      if (jammedInput && jammedInput.name !== "potato") await furnace.takeInput();
      if (!canUseFurnace()) return 0;
      const jammedFuel = furnace.fuelItem();
      if (jammedFuel && jammedFuel.name !== "coal" && jammedFuel.name !== "charcoal") await furnace.takeFuel();
    } catch {
      /* best effort */
    }
    if (!canUseFurnace()) return 0;

    const existingCoal =
      furnace.fuelItem() && (furnace.fuelItem()!.name === "coal" || furnace.fuelItem()!.name === "charcoal")
        ? furnace.fuelItem()!.count
        : 0;
    const fuelMax = bot.registry?.items?.[fuel.type]?.stackSize ?? 64;
    const fuelRoom = Math.max(0, fuelMax - existingCoal);
    const fuelNeeded = Math.max(0, Math.ceil(potatoes / 8) - existingCoal);
    const fuelToPut = Math.min(fuelNeeded, fuel.count, fuelRoom);
    if (fuelToPut > 0) {
      await furnace.putFuel(fuel.type, null, fuelToPut);
    }
    if (!canUseFurnace()) return 0;
    const totalBurnCapacity = (existingCoal + fuelToPut) * 8;
    const spud = bot.inventory.items().find((i) => i.name === "potato");
    const existingInput = furnace.inputItem()?.name === "potato" ? furnace.inputItem()!.count : 0;
    const spudMax = spud ? (bot.registry?.items?.[spud.type]?.stackSize ?? 64) : 64;
    const spudRoom = Math.max(0, spudMax - existingInput);
    const targetBatch = Math.min(potatoes, Math.max(1, totalBurnCapacity));
    const spudToPut = spud ? Math.min(Math.max(0, targetBatch - existingInput), spud.count, spudRoom) : 0;
    if (spud && spudToPut > 0) {
      await furnace.putInput(spud.type, null, spudToPut);
    }
    if (!canUseFurnace()) return 0;
    const expectedOutput = existingInput + spudToPut;
    if (expectedOutput < 1) return 0;

    const waitMs = Math.min(expectedOutput * 10_500 + 3_000, 180_000);
    const start = Date.now();
    while (Date.now() - start < waitMs && canUseFurnace()) {
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((r) => {
        pollTimer = setTimeout(r, 2_500);
      });
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      if (!canUseFurnace()) break;
      const out = furnace.outputItem();
      if (out && out.count >= expectedOutput) break;
    }
    if (canUseFurnace()) {
      const out = furnace.outputItem();
      if (out && out.name === "baked_potato") {
        const countOut = out.count;
        await furnace.takeOutput();
        baked = countOut;
      }
    }
  } catch (err) {
    console.log(`[Bake] ${bot.username}: ${String(err).slice(0, 100)}`);
  } finally {
    if (furnaceRef && bot.currentWindow === furnaceRef) {
      try {
        furnaceRef.close();
      } catch {
        /* ignore close failure */
      }
      furnaceRef = null;
    }
  }
  console.log(`[Bake] ${bot.username} baked ${baked} potatoes (had ${potatoes} raw, fuel ${fuel.name})`);
  return baked;
}
