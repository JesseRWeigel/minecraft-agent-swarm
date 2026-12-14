import type { Bot } from "mineflayer";
import type { Skill, SkillResult } from "./types.js";
import pkg from "mineflayer-pathfinder";
const { goals } = pkg;
import {
  baseMoves,
  holdManualNavigationKeys,
  holdNavigationItem,
  ownsCurrentNavigation,
  safeGoto,
} from "../bot/navigation.js";
import { Vec3 } from "vec3";

/**
 * bucket_fish — earn "Tactical Fishing" (husbandry/tactical_fishing): scoop a
 * live fish into a water bucket. An RCON census on 2026-09-17 found 18 salmon
 * within 150 blocks of the village and three bots carrying water buckets, so
 * the point is a short swim away. The skill fills an empty bucket from nearby
 * water when needed, walks to the nearest fish in view, and uses the bucket on
 * it the way a player right-clicks a fish.
 */

const FISH = new Set(["salmon", "cod", "tropical_fish", "pufferfish"]);
const FISH_BUCKETS = /^(salmon|cod|tropical_fish|pufferfish)_bucket$/;

function has(bot: Bot, name: string): boolean {
  return bot.inventory.items().some((i) => i.name === name);
}

function fishBucket(bot: Bot): string | undefined {
  return bot.inventory.items().find((i) => FISH_BUCKETS.test(i.name))?.name;
}

function sleepWhileOwned(bot: Bot, signal: AbortSignal, totalMs: number): Promise<boolean> {
  if (signal.aborted || !ownsCurrentNavigation(bot)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watcher);
      signal.removeEventListener("abort", onAbort);
      resolve(ok && !signal.aborted && ownsCurrentNavigation(bot));
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), totalMs);
    const watcher = setInterval(() => {
      if (signal.aborted || !ownsCurrentNavigation(bot)) finish(false);
    }, 100);
    watcher.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function nearestFish(bot: Bot, radius = 64) {
  const me = bot.entity?.position;
  if (!me) return null;
  let best: ReturnType<Bot["nearestEntity"]> = null;
  let bestD = radius;
  for (const e of Object.values(bot.entities)) {
    if (!e.name || !FISH.has(e.name) || !e.position) continue;
    const d = e.position.distanceTo(me);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

export const bucketFishSkill: Skill = {
  name: "bucket_fish",
  description:
    "Scoop a live fish (salmon, cod) into a water bucket for the Tactical Fishing advancement. Needs a bucket and a fish in view; rivers near the village have salmon.",
  params: {},
  timeoutMs: 180_000,

  estimateMaterials() {
    return {};
  },

  async execute(bot, _params, signal, onProgress): Promise<SkillResult> {
    const step = (progress: number, message: string) =>
      onProgress({ skillName: "bucket_fish", phase: "Fishing", progress, message, active: true });
    if (!ownsCurrentNavigation(bot)) {
      return { success: false, message: "bucket_fish yielded after movement changed hands." };
    }
    bot.pathfinder.setMovements(baseMoves(bot));
    const submergedMs = makeSubmersionClock(bot);

    if (fishBucket(bot)) {
      return { success: true, message: `Already holding a ${fishBucket(bot)} (Tactical Fishing).` };
    }

    // A water bucket, or an empty bucket filled from the nearest water.
    if (!has(bot, "water_bucket")) {
      if (!has(bot, "bucket")) {
        return {
          success: false,
          message: "No bucket aboard. Craft one (3 iron ingots) or withdraw one from the stash first.",
        };
      }
      const water = bot.findBlock({ matching: (b) => b.name === "water", maxDistance: 24 });
      if (!water) return { success: false, message: "Have an empty bucket but no water within 24 blocks to fill it." };
      step(0.1, "Filling the bucket...");
      await safeGoto(
        bot,
        new goals.GoalNear(water.position.x, water.position.y + 1, water.position.z, 2),
        30_000,
      ).catch(() => {});
      if (signal.aborted || !ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      const bucket = bot.inventory.items().find((i) => i.name === "bucket");
      if (bucket) await bot.equip(bucket, "hand").catch(() => {});
      if (signal.aborted || !ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      await bot.lookAt(water.position.offset(0.5, 0.5, 0.5), true).catch(() => {});
      if (signal.aborted || !ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      const releaseItem = holdNavigationItem(bot);
      try {
        if (!(await sleepWhileOwned(bot, signal, 600))) {
          return { success: false, message: "bucket_fish yielded after movement changed hands." };
        }
      } finally {
        releaseItem();
      }
      if (!(await sleepWhileOwned(bot, signal, 400))) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      if (!has(bot, "water_bucket"))
        return { success: false, message: "Could not fill the bucket from the water here." };
    }

    const nearSurface = (e: { position: Vec3 }) =>
      [1, 2, 3, 4, 5, 6].some((dy) => /air/.test(bot.blockAt(e.position.offset(0, dy, 0))?.name ?? ""));
    const shoreSpot = (e: { position: Vec3 }): Vec3 | null => {
      const c = e.position.floored();
      let best: Vec3 | null = null;
      let bestD = 3.4;
      for (let dx = -4; dx <= 4; dx++)
        for (let dz = -4; dz <= 4; dz++)
          for (let dy = -1; dy <= 3; dy++) {
            const feet = c.offset(dx, dy, dz);
            const under = bot.blockAt(feet.offset(0, -1, 0));
            const at = bot.blockAt(feet);
            const head = bot.blockAt(feet.offset(0, 1, 0));
            if (!under || under.boundingBox !== "block") continue;
            if (!at || (at.name !== "air" && at.name !== "water") || !head || head.name !== "air") continue;
            const d = feet.offset(0.5, 1.6, 0.5).distanceTo(e.position);
            if (d < bestD) {
              bestD = d;
              best = feet;
            }
          }
      return best;
    };
    let fish = nearestFish(bot);
    if (!fish) {
      return {
        success: false,
        message:
          "No fish in view. Walk to a river or lake first (salmon live in rivers near the village), then try again.",
      };
    }

    const deadline = Date.now() + 120_000;
    let tries = 0;
    const tried = new Set<number>();
    let skippedDeep = 0;
    while (fish && Date.now() < deadline && !signal.aborted && tries < 6) {
      if (!ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      tries++;
      tried.add(fish.id);
      if (!nearSurface(fish)) {
        skippedDeep++;
        fish = nearestFishExcept(bot, tried);
        continue;
      }
      const spot = shoreSpot(fish);
      let approached = false;
      if (spot) {
        step(
          0.2 + tries * 0.1,
          `Walking to the shore beside a ${fish.name} ${fish.position.distanceTo(bot.entity.position).toFixed(0)} blocks away...`,
        );
        await safeGoto(bot, new goals.GoalBlock(spot.x, spot.y, spot.z), 30_000).catch(() => {});
        if (!ownsCurrentNavigation(bot)) {
          return { success: false, message: "bucket_fish yielded after movement changed hands." };
        }
        approached = fish.isValid && fish.position.distanceTo(bot.entity.position.offset(0, 1.6, 0)) <= 3.5;
      }
      if (!approached && fish.isValid) {
        approached = await surfaceSwimTo(bot, fish, signal, step, tries, submergedMs);
        if (!ownsCurrentNavigation(bot)) {
          return { success: false, message: "bucket_fish yielded after movement changed hands." };
        }
      }
      if (!fish.isValid || !approached || submergedMs() > 8000) {
        const gap = fish.isValid ? fish.position.distanceTo(bot.entity.position.offset(0, 1.6, 0)) : 99;
        console.log(
          `[FishDebug] ${bot.username}: ${fish.isValid ? fish.name : "fish"} out of reach (gap ${gap.toFixed(1)}, under ${submergedMs()} ms, depth ${fish.isValid ? depthBelowSurface(bot, fish.position) : "?"}); next fish`,
        );
        fish = nearestFishExcept(bot, tried);
        continue;
      }
      const wb = bot.inventory.items().find((i) => i.name === "water_bucket");
      if (!wb) return { success: false, message: "Lost the water bucket on the way." };
      await bot.equip(wb, "hand").catch(() => {});
      if (!ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      await bot.lookAt(fish.position.offset(0, 0.2, 0), true).catch(() => {});
      if (!ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }

      const releaseFloat = /water/.test(bot.blockAt(bot.entity.position)?.name ?? "")
        ? holdManualNavigationKeys(bot, "jump")
        : () => {};
      try {
        for (let swing = 0; swing < 3 && fish.isValid && !fishBucket(bot) && ownsCurrentNavigation(bot); swing++) {
          try {
            await bot.activateEntityAt(fish, fish.position);
          } catch {
            /* fall through to the plain interact */
          }
          if (!(await sleepWhileOwned(bot, signal, 300))) break;
          if (!fishBucket(bot) && ownsCurrentNavigation(bot)) {
            try {
              await bot.activateEntity(fish);
            } catch {
              /* the fish moved; try again */
            }
          }
          if (!(await sleepWhileOwned(bot, signal, 700))) break;
          console.log(
            `[FishDebug] ${bot.username}: swing ${swing + 1} at ${fish.name} gap ${fish.position.distanceTo(bot.entity.position.offset(0, 1.6, 0)).toFixed(1)} held=${bot.heldItem?.name ?? "none"} result=${fishBucket(bot) ?? "nothing"}`,
          );
        }
      } finally {
        releaseFloat();
      }
      if (!ownsCurrentNavigation(bot)) {
        return { success: false, message: "bucket_fish yielded after movement changed hands." };
      }
      const got = fishBucket(bot);
      if (got) {
        console.log(`[Fish] ${bot.username}: scooped a ${fish.name} into a bucket at ${fish.position.floored()}`);
        return { success: true, message: `Scooped a ${fish.name} into a bucket (Tactical Fishing).`, stats: { tries } };
      }
      fish = nearestFishExcept(bot, tried);
    }
    if (!ownsCurrentNavigation(bot)) {
      return { success: false, message: "bucket_fish yielded after movement changed hands." };
    }
    return {
      success: false,
      message: `Tried ${tries} fish (${skippedDeep} too deep to reach from shore) and none went into the bucket. invoke_skill {"skill":"bucket_fish"} again to retry.`,
    };
  },
};

function nearestFishExcept(bot: Bot, skip: Set<number>) {
  const me = bot.entity?.position;
  if (!me) return null;
  let best: ReturnType<Bot["nearestEntity"]> = null;
  let bestD = 64;
  for (const e of Object.values(bot.entities)) {
    if (!e.name || !FISH.has(e.name) || !e.position || skip.has(e.id)) continue;
    const d = e.position.distanceTo(me);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

export function makeSubmersionClock(bot: Bot): () => number {
  let since = 0;
  return () => {
    const head = bot.blockAt(bot.entity.position.offset(0, 1.6, 0));
    const under = !!head && /water/.test(head.name);
    if (!under) {
      since = 0;
      return 0;
    }
    if (!since) since = Date.now();
    return Date.now() - since;
  };
}

function depthBelowSurface(bot: Bot, p: Vec3): number {
  for (let dy = 1; dy <= 8; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0));
    if (!b || !/water/.test(b.name)) return dy - 1;
  }
  return 8;
}

async function surfaceSwimTo(
  bot: Bot,
  fish: { position: Vec3; isValid: boolean; name?: string },
  signal: AbortSignal,
  step: (progress: number, message: string) => void,
  tries: number,
  submergedMs: () => number,
): Promise<boolean> {
  if (!ownsCurrentNavigation(bot)) return false;
  const inWater = () => /water/.test(bot.blockAt(bot.entity.position)?.name ?? "");
  const depth = depthBelowSurface(bot, fish.position);
  if (depth > 6) {
    console.log(`[FishDebug] ${bot.username}: ${fish.name} is ${depth} blocks under the surface; too deep to dive for`);
    return false;
  }
  if (!inWater()) {
    let water = bot.findBlock({ matching: (b) => b.name === "water", maxDistance: 24 });
    if (!water) {
      step(
        0.2 + tries * 0.1,
        `Walking toward a ${fish.name} ${fish.position.distanceTo(bot.entity.position).toFixed(0)} blocks away...`,
      );
      await safeGoto(bot, new goals.GoalNearXZ(fish.position.x, fish.position.z, 6), 45_000).catch(() => {});
      if (!ownsCurrentNavigation(bot)) return false;
      water = bot.findBlock({ matching: (b) => b.name === "water", maxDistance: 24 });
      if (!water) {
        console.log(
          `[FishDebug] ${bot.username}: no water within 24 blocks after walking toward the ${fish.name} (now ${fish.isValid ? fish.position.distanceTo(bot.entity.position).toFixed(0) : "?"} away)`,
        );
        return false;
      }
    }
    step(0.2 + tries * 0.1, `Wading in toward a ${fish.name}...`);
    await safeGoto(bot, new goals.GoalNear(water.position.x, water.position.y + 1, water.position.z, 1), 20_000).catch(
      () => {},
    );
    if (!ownsCurrentNavigation(bot)) return false;
  }

  bot.pathfinder.setGoal(null);
  const startPos = bot.entity.position.clone();
  const end = Date.now() + 60_000;
  let reached = false;
  let bestFlat = Infinity;
  let lastGainAt = Date.now();
  let releaseSwim: (() => void) | null = null;
  try {
    while (Date.now() < end && fish.isValid && !signal.aborted && ownsCurrentNavigation(bot)) {
      if (submergedMs() > 8000) break;
      const me = bot.entity.position;
      const flat = Math.hypot(fish.position.x - me.x, fish.position.z - me.z);
      if (flat <= 1.2) {
        reached = true;
        break;
      }
      if (flat < bestFlat - 1) {
        bestFlat = flat;
        lastGainAt = Date.now();
      } else if (Date.now() - lastGainAt > 6000) {
        const keys =
          Object.entries(bot.controlState ?? {})
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join("+") || "none";
        const vel = bot.entity.velocity ? Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z).toFixed(2) : "?";
        const pf = bot.pathfinder as unknown as { goal?: unknown };
        console.log(
          `[FishDebug] ${bot.username}: swim stalled at ${flat.toFixed(1)} blocks from the ${fish.name} (in water: ${inWater()}, moved ${bot.entity.position.distanceTo(startPos).toFixed(1)} since the wade, keys=${keys}, vel=${vel}, goal=${pf.goal ? "set" : "none"}, feet=${bot.blockAt(bot.entity.position)?.name ?? "?"}, head=${bot.blockAt(bot.entity.position.offset(0, 1.6, 0))?.name ?? "?"}, yaw=${bot.entity.yaw.toFixed(2)})`,
        );
        break;
      }
      const surfaceY = fish.position.y + depthBelowSurface(bot, fish.position) + 0.5;
      await bot.lookAt(new Vec3(fish.position.x, surfaceY, fish.position.z), true).catch(() => {});
      if (!ownsCurrentNavigation(bot)) break;
      if (!releaseSwim) {
        bot.setControlState("sprint", false);
        releaseSwim = holdManualNavigationKeys(bot, "forward", "jump");
      }
      if (!(await sleepWhileOwned(bot, signal, 400))) break;
    }
  } finally {
    releaseSwim?.();
  }

  if (!ownsCurrentNavigation(bot) || !reached || !fish.isValid) {
    return false;
  }

  if (fish.position.distanceTo(bot.entity.position) > 10) return false;
  const eyes = () => bot.entity.position.offset(0, 1.6, 0);
  if (fish.position.distanceTo(eyes()) > 3.2 && submergedMs() < 1500) {
    const diveEnd = Date.now() + 6500;
    const releaseDive = holdManualNavigationKeys(bot, "sneak", "forward");
    try {
      while (
        Date.now() < diveEnd &&
        fish.isValid &&
        !signal.aborted &&
        ownsCurrentNavigation(bot) &&
        submergedMs() < 6000
      ) {
        if (fish.position.distanceTo(eyes()) <= 3.0) break;
        await bot.lookAt(fish.position, true).catch(() => {});
        if (!ownsCurrentNavigation(bot)) return false;
        if (!(await sleepWhileOwned(bot, signal, 250))) return false;
      }
    } finally {
      releaseDive();
    }
  }
  if (!ownsCurrentNavigation(bot)) return false;
  const gap = fish.position.distanceTo(eyes());
  console.log(
    `[FishDebug] ${bot.username}: surface swim reached ${fish.name}, gap ${gap.toFixed(1)}, depth ${depth}, under ${submergedMs()} ms`,
  );
  return gap <= 3.5;
}
