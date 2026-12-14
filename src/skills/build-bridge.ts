import type { Skill, SkillResult } from "./types.js";
import { Vec3 } from "vec3";
import { holdManualNavigationKeys, ownsCurrentNavigation } from "../bot/navigation.js";

const MAX_BRIDGE_LENGTH = 30;

/** Block types usable for bridge building. */
const BRIDGE_BLOCKS = [
  "cobblestone",
  "stone",
  "deepslate",
  "dirt",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "cherry_planks",
  "mangrove_planks",
];

const NON_SOLID_GAP_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "bubble_column",
  "short_grass",
  "tall_grass",
  "seagrass",
  "tall_seagrass",
  "kelp",
  "kelp_plant",
  "fern",
  "large_fern",
  "vine",
  "snow",
]);

export const buildBridgeSkill: Skill = {
  name: "build_bridge",
  description:
    "Build a bridge across water or a gap in the direction you're facing. Uses cobblestone or planks from inventory. Max 30 blocks.",
  params: {},

  estimateMaterials(_bot, _params) {
    return {};
  },

  async execute(bot, _params, signal, onProgress): Promise<SkillResult> {
    const blockCount = bot.inventory
      .items()
      .filter((i) => BRIDGE_BLOCKS.includes(i.name))
      .reduce((s, i) => s + i.count, 0);

    if (blockCount < 3) {
      return { success: false, message: "Need building blocks for a bridge! Get cobblestone or planks first." };
    }

    if (!ownsCurrentNavigation(bot)) {
      return { success: false, message: "build_bridge yielded after movement changed hands." };
    }

    // Determine direction from bot's facing
    const forward = getCardinalDirection(bot.entity.yaw);
    const dirStr = dirName(forward);

    onProgress({
      skillName: "build_bridge",
      phase: "Building bridge",
      progress: 0,
      message: `Bridging ${dirStr}...`,
      active: true,
    });

    let placed = 0;
    let yieldedOnTakeover = false;

    // Lease sneak via holdManualNavigationKeys so bumpNavGeneration releases it
    // synchronously on survival flee / drown-rescue takeover and stale cleanup
    // never clobbers the successor owner's controls.
    const releaseSneak = holdManualNavigationKeys(bot, "sneak");

    try {
      for (let step = 0; step < MAX_BRIDGE_LENGTH && !signal.aborted; step++) {
        if (!ownsCurrentNavigation(bot)) {
          yieldedOnTakeover = true;
          break;
        }

        const pos = bot.entity.position.floored();
        const nextPos = pos.offset(forward.x, 0, forward.z);
        const belowNext = nextPos.offset(0, -1, 0);
        const belowCurrent = pos.offset(0, -1, 0);

        // If solid ground ahead and we've bridged some distance, we're done
        const belowNextBlock = bot.blockAt(belowNext);
        if (placed > 2 && belowNextBlock && isSolidBridgeSupport(belowNextBlock)) {
          break;
        }

        // Check if the next position is blocked by a wall
        const nextBlock = bot.blockAt(nextPos);
        if (nextBlock && isSolidBridgeSupport(nextBlock)) {
          break;
        }

        // If there's no ground below the next position, place a block
        if (!belowNextBlock || !isSolidBridgeSupport(belowNextBlock)) {
          const bridgeItem = bot.inventory.items().find((i) => BRIDGE_BLOCKS.includes(i.name));
          if (!bridgeItem) break;

          const currentBelow = bot.blockAt(belowCurrent);
          if (!currentBelow || !isSolidBridgeSupport(currentBelow)) {
            // Can't place without a reference block under our feet
            break;
          }

          try {
            await bot.equip(bridgeItem, "hand");
            if (!ownsCurrentNavigation(bot) || signal.aborted) {
              yieldedOnTakeover = !ownsCurrentNavigation(bot);
              break;
            }
            await bot.lookAt(belowNext.offset(0.5, 0.5, 0.5));
            if (!ownsCurrentNavigation(bot) || signal.aborted) {
              yieldedOnTakeover = !ownsCurrentNavigation(bot);
              break;
            }
            let placeTimer: ReturnType<typeof setTimeout> | undefined;
            const ok = await Promise.race([
              bot
                .placeBlock(currentBelow, forward)
                .then(() => true)
                .catch(() => false),
              new Promise<boolean>((r) => {
                placeTimer = setTimeout(() => r(false), 2000);
                placeTimer.unref?.();
              }),
            ]).finally(() => {
              if (placeTimer !== undefined) clearTimeout(placeTimer);
            });
            if (!ownsCurrentNavigation(bot)) {
              yieldedOnTakeover = true;
              break;
            }
            if (ok) {
              placed++;
            } else {
              break;
            }
          } catch {
            break;
          }
        }

        if (!ownsCurrentNavigation(bot) || signal.aborted) {
          yieldedOnTakeover = !ownsCurrentNavigation(bot);
          break;
        }

        // Walk forward one block using a leased manual key
        const releaseForward = holdManualNavigationKeys(bot, "forward");
        try {
          await bot.waitForTicks(5);
        } finally {
          releaseForward();
        }
        if (!ownsCurrentNavigation(bot) || signal.aborted) {
          yieldedOnTakeover = !ownsCurrentNavigation(bot);
          break;
        }
        await bot.waitForTicks(3);

        if (step % 3 === 0) {
          onProgress({
            skillName: "build_bridge",
            phase: "Building bridge",
            progress: step / MAX_BRIDGE_LENGTH,
            message: `${placed} blocks placed heading ${dirStr}`,
            active: true,
          });
        }
      }
    } finally {
      releaseSneak();
    }

    if (yieldedOnTakeover) {
      return {
        success: placed > 0,
        message:
          placed > 0
            ? `Placed ${placed} bridge blocks heading ${dirStr} before yielding after movement changed hands.`
            : "build_bridge yielded after movement changed hands.",
        stats: { blocksPlaced: placed },
      };
    }

    if (placed === 0) {
      return {
        success: false,
        message: "Couldn't place any bridge blocks. Stand at the edge of water/gap facing across, then try again.",
      };
    }

    return {
      success: true,
      message: `Bridge built! ${placed} blocks heading ${dirStr}. Safe crossing!`,
      stats: { blocksPlaced: placed },
    };
  },
};

export function isSolidBridgeSupport(block: { name: string; boundingBox?: string }): boolean {
  if (NON_SOLID_GAP_BLOCKS.has(block.name)) return false;
  if (block.boundingBox !== undefined && block.boundingBox !== "block") return false;
  return true;
}

function getCardinalDirection(yaw: number): Vec3 {
  const n = ((yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  if (n >= Math.PI * 0.25 && n < Math.PI * 0.75) return new Vec3(-1, 0, 0);
  if (n >= Math.PI * 0.75 && n < Math.PI * 1.25) return new Vec3(0, 0, -1);
  if (n >= Math.PI * 1.25 && n < Math.PI * 1.75) return new Vec3(1, 0, 0);
  return new Vec3(0, 0, 1);
}

function dirName(dir: Vec3): string {
  if (dir.z === -1) return "north";
  if (dir.z === 1) return "south";
  if (dir.x === -1) return "west";
  return "east";
}
