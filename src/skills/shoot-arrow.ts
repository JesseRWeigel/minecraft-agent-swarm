import type { Bot } from "mineflayer";
import type { Skill, SkillResult } from "./types.js";
import pkg from "mineflayer-pathfinder";
const { goals } = pkg;
import mcDataLoader from "minecraft-data";
import { baseMoves, ownsCurrentNavigation, safeGoto } from "../bot/navigation.js";

/**
 * shoot_arrow — Take Aim, deterministically.
 *
 * The armory already banks 63 arrows; the bow is 3 sticks + 3 string at a
 * table. This skill assembles whatever is missing from the stash, walks to
 * the nearest passive animal, and fires one full-draw shot from close range.
 * Success is read from a server-echoed signal only: the entityHurt event for
 * the target (or its death) within two seconds of release.
 */

const TARGETS = new Set(["sheep", "chicken", "pig", "cow", "rabbit", "horse", "donkey"]);
/**
 * Who's the Pillager Now wants a pillager KILLED with a crossbow, so this one
 * target is hunted rather than plinked. Run 778 had forty pillager lines at
 * the village, Mason shot dead by one three times, and five crossbows in the
 * armoury, so the raiders are here and the tool is banked.
 */
const HOSTILE_TARGET = "pillager";

function count(bot: Bot, name: string): number {
  return bot.inventory
    .items()
    .filter((i) => i.name === name)
    .reduce((s, i) => s + i.count, 0);
}

export const shootArrowSkill: Skill = {
  name: "shoot_arrow",
  description:
    "Craft a bow if needed (3 sticks + 3 string, stash-first), take arrows from the stash, and shoot a nearby animal — earns the Take Aim advancement.",
  params: {},

  estimateMaterials(): Record<string, number> {
    return {};
  },

  async execute(bot, _params, signal, onProgress): Promise<SkillResult> {
    const step = (message: string, progress: number) =>
      onProgress({ skillName: "shoot_arrow", phase: "Aim", progress, message, active: true });
    const resumable = (msg: string) => `${msg} invoke_skill {"skill":"shoot_arrow"} again to continue.`;
    const interrupted = () => signal.aborted || !ownsCurrentNavigation(bot);
    const yielded = (): SkillResult => ({
      success: false,
      message: resumable("Interrupted while aiming."),
    });

    const { withdrawStash } = await import("./stash.js");
    const { STASH_POS } = await import("../bot/role.js");
    const nearStash = () => Math.hypot(bot.entity.position.x - STASH_POS.x, bot.entity.position.z - STASH_POS.z) < 60;

    // --- Crossbow first ---
    // Run 748: the armoury holds crossbows and no string, and this skill
    // returned "Bow needs 3 string (have 1)" before it ever reached the
    // crossbow code further down. A crossbow does everything a bow does
    // here, so fetch one before spending string the swarm does not have.
    if (count(bot, "crossbow") < 1 && nearStash()) {
      if (interrupted()) return yielded();
      step("Checking the armoury for a crossbow...", 0.1);
      await withdrawStash(bot, STASH_POS, "crossbow", 1, 30_000).catch(() => {});
      if (interrupted()) return yielded();
    }
    const haveCrossbowEarly = count(bot, "crossbow") > 0;

    // --- Bow ---
    if (!haveCrossbowEarly && count(bot, "bow") < 1) {
      step("No bow yet — checking the stash...", 0.1);
      if (nearStash()) {
        if (interrupted()) return yielded();
        await withdrawStash(bot, STASH_POS, "bow", 1, 30_000).catch(() => {});
        if (interrupted()) return yielded();
      }
    }
    if (!haveCrossbowEarly && count(bot, "bow") < 1) {
      if (count(bot, "string") < 3 && nearStash()) {
        if (interrupted()) return yielded();
        await withdrawStash(bot, STASH_POS, "string", 3 - count(bot, "string"), 30_000).catch(() => {});
        if (interrupted()) return yielded();
      }
      if (count(bot, "stick") < 3 && nearStash()) {
        if (interrupted()) return yielded();
        await withdrawStash(bot, STASH_POS, "stick", 3, 30_000).catch(() => {});
        if (interrupted()) return yielded();
      }
      if (count(bot, "string") < 3) {
        return { success: false, message: resumable(`Bow needs 3 string (have ${count(bot, "string")}).`) };
      }
      if (interrupted()) return yielded();
      step("Crafting the bow...", 0.3);
      const mc = mcDataLoader(bot.version);
      const table = bot.findBlock({ matching: (b) => b.name === "crafting_table", maxDistance: 48 });
      if (!table) return { success: false, message: resumable("No crafting table in range for the bow.") };
      await safeGoto(bot, new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2), 20_000).catch(
        () => {},
      );
      if (interrupted()) return yielded();
      const recipe = bot.recipesFor(mc.itemsByName.bow.id, null, 1, table)[0];
      if (!recipe) return { success: false, message: resumable("Bow recipe unavailable (missing materials?).") };
      try {
        await bot.craft(recipe, 1, table);
      } catch (e) {
        return { success: false, message: resumable(`Bow craft failed: ${(e as Error).message}.`) };
      }
    }

    // --- Arrows ---
    if (count(bot, "arrow") < 1 && nearStash()) {
      if (interrupted()) return yielded();
      step("Taking arrows from the stash...", 0.5);
      await withdrawStash(bot, STASH_POS, "arrow", 8, 30_000).catch(() => {});
      if (interrupted()) return yielded();
    }
    if (count(bot, "arrow") < 1) {
      return { success: false, message: resumable("Have the bow but no arrows in reach.") };
    }
    if (interrupted()) return yielded();

    // --- Target ---
    // A caller chasing the pillager point asks for one by name. Fall back to
    // an animal, because a missing raider should not waste the whole trip.
    const wantPillager = _params?.prefer === HOSTILE_TARGET;
    // No animal fallback when a pillager was asked for. Take Aim and Ol'
    // Betsy are earned by then, so an animal shot shows a success message and
    // earns nothing: run 780 spent thirteen runs on donkeys and horses.
    const target = wantPillager
      ? bot.nearestEntity((e) => e.name === HOSTILE_TARGET)
      : bot.nearestEntity((e) => TARGETS.has(e.name ?? ""));
    if (!target) {
      return {
        success: false,
        message: resumable(
          wantPillager
            ? "Crossbow ready — no pillager or animal in sight."
            : "Bow and arrows ready — no animal in sight to shoot.",
        ),
      };
    }
    const hunting = target.name === HOSTILE_TARGET;
    // Close on an animal, keep away from a raider.
    //
    // Run 779 found pillagers twice and lost both: "The pillager slipped away
    // before the shot". The approach walked to within four blocks of a moving
    // patrol that shoots back, which is slow, dangerous and unnecessary,
    // because a crossbow reaches far further than that. Stand off instead,
    // and only walk if the target is out of range.
    const closeTo = hunting ? 12 : 4;
    const giveUpAt = hunting ? 24 : 8;
    step(`Stalking a ${target.name} (${bot.entity.position.distanceTo(target.position).toFixed(0)} blocks)...`, 0.6);
    if (interrupted()) return yielded();
    bot.pathfinder.setMovements(baseMoves(bot));
    if (bot.entity.position.distanceTo(target.position) > closeTo) {
      await safeGoto(bot, new goals.GoalFollow(target, closeTo), 30_000).catch(() => {});
    }
    if (interrupted()) return yielded();
    if (!target.isValid || bot.entity.position.distanceTo(target.position) > giveUpAt) {
      return { success: false, message: resumable(`The ${target.name} slipped away before the shot.`) };
    }

    // --- Pick the weapon ---
    // Ol' Betsy wants a crossbow fired, and the armoury already holds five of
    // them next to 119 arrows while the ledger has never counted it. A
    // crossbow also satisfies everything a bow does here, so prefer one when
    // it is reachable; a crossbow is loaded first and fired second, where a
    // bow draws and looses in a single hold.
    const crossbow = bot.inventory.items().find((i) => i.name === "crossbow");
    const bow = crossbow ?? bot.inventory.items().find((i) => i.name === "bow");
    if (!bow) return { success: false, message: resumable("Bow vanished before the shot.") };
    if (interrupted()) return yielded();
    await bot.equip(bow, "hand");
    if (interrupted()) return yielded();
    const usingCrossbow = !!crossbow;

    let itemActive = false;
    const activate = () => {
      itemActive = true;
      bot.activateItem();
    };
    const deactivate = () => {
      if (!itemActive) return;
      itemActive = false;
      try {
        bot.deactivateItem();
      } catch {
        /* disconnected */
      }
    };

    let shots = 0;
    let hit = false;
    let crossbowLoaded = false;
    // A hit earns Take Aim and Ol' Betsy. The pillager point needs the thing
    // DEAD, so keep firing while it lives, within a bounded number of shots.
    const maxShots = hunting ? 12 : 4;
    const done = () => (hunting ? !target.isValid : hit);

    try {
      if (usingCrossbow) {
        // Load it: hold, then release. The arrow stays on the string.
        activate();
        await new Promise((r) => setTimeout(r, 1_500));
        deactivate();
        if (interrupted()) return yielded();
        crossbowLoaded = true;
        await new Promise((r) => setTimeout(r, 300));
        if (interrupted()) return yielded();
        console.log(`[AimDebug] ${bot.username}: crossbow loaded, firing at ${target.name}`);
      }

      while (!done() && shots < maxShots && !interrupted()) {
        if (hunting && !target.isValid) break;
        if (usingCrossbow && !crossbowLoaded) {
          // Reload before the next crossbow shot so multi-shot pillager hunts
          // actually chamber a fresh bolt and single-hit animal plinks do not
          // waste an extra post-hit reload.
          activate();
          await new Promise((r) => setTimeout(r, 1_500));
          deactivate();
          if (interrupted() || done()) break;
          crossbowLoaded = true;
          await new Promise((r) => setTimeout(r, 300));
          if (interrupted() || done()) break;
        }
        shots++;
        step(`Full draw on the ${target.name} (shot ${shots})...`, 0.7 + shots * 0.05);
        let cleanupHurt = () => {};
        const hurtPromise = new Promise<boolean>((resolve) => {
          const onHurt = (e: { id: number }) => {
            if (e.id === target.id) {
              cleanupHurt();
              resolve(true);
            }
          };
          const timer = setTimeout(() => {
            bot.removeListener("entityHurt" as any, onHurt);
            resolve(false);
          }, 2_500);
          cleanupHurt = () => {
            clearTimeout(timer);
            bot.removeListener("entityHurt" as any, onHurt);
          };
          bot.on("entityHurt" as any, onHurt);
        });
        try {
          await bot.lookAt(target.position.offset(0, (target.height ?? 1.4) * 0.85, 0), true);
          if (interrupted()) {
            cleanupHurt();
            break;
          }
          activate();
          // A loaded crossbow fires on the click; a bow needs the draw held.
          await new Promise((r) => setTimeout(r, usingCrossbow ? 250 : 1_400));
          if (!interrupted() && target.isValid) {
            await bot.lookAt(target.position.offset(0, (target.height ?? 1.4) * 0.85, 0), true);
          }
          deactivate();
          if (usingCrossbow) crossbowLoaded = false;
          if (interrupted()) {
            cleanupHurt();
            break;
          }
          const shotHit = await hurtPromise;
          hit = hit || shotHit || !target.isValid;
        } finally {
          cleanupHurt();
          deactivate();
        }
        if (!done() && shots < maxShots && !interrupted()) {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    } finally {
      deactivate();
    }

    console.log(`[AimDebug] ${bot.username} vs ${target.name}: shots=${shots} hit=${hit} valid=${target.isValid}`);
    if (hunting && !target.isValid) {
      return {
        success: true,
        message: `Shot the pillager down with a ${usingCrossbow ? "crossbow" : "bow"} after ${shots} shots.`,
        stats: { shots },
      };
    }
    if (!hunting && hit) {
      return {
        success: true,
        message: `Arrow struck the ${target.name} from a ${usingCrossbow ? "crossbow" : "bow"}${usingCrossbow ? " — Ol' Betsy too" : ""}!`,
        stats: { shots },
      };
    }
    if (interrupted()) return yielded();
    if (hit) {
      return {
        success: true,
        message: `Arrow struck the ${target.name} from a ${usingCrossbow ? "crossbow" : "bow"}${usingCrossbow ? " — Ol' Betsy too" : ""}!`,
        stats: { shots },
      };
    }
    return { success: false, message: resumable(`${shots} arrows missed the ${target.name} — will retry.`) };
  },
};
