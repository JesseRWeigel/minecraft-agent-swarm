/** Use the same wood-family aliases for stash scans and handoff suggestions. */
export function stashWithdrawalMatchName(itemName: string): string {
  if (/^([a-z]+_)*logs?$|^wood$/.test(itemName) || itemName.endsWith("_log")) return "_log";
  if (/^([a-z]+_)*planks?$/.test(itemName) || itemName.endsWith("_planks")) return "_planks";
  return itemName;
}

/**
 * Head-token match for stash lookups, minus non-interchangeable variants.
 * Exact names always match, leading/trailing "_" wildcards match suffix/prefix
 * families ("_log", "_planks"), and generic head nouns ("cod" -> "cooked_cod",
 * "potato" -> "baked_potato", "bucket" -> "water_bucket") match `_*` variants
 * without confusing substrings like "chest" -> "iron_chestplate", "bow" -> "bowl",
 * "diamond" -> "diamond_sword", "leather" -> "leather_boots", or "coal" -> "charcoal".
 */
export function stashItemMatches(name: string, matchName: string): boolean {
  if (!matchName) return false;
  if (name.startsWith("poisonous_") && !matchName.startsWith("poisonous_")) return false;
  if (matchName.startsWith("_")) return name.endsWith(matchName);
  if (matchName.endsWith("_")) return name.startsWith(matchName);
  if (name === matchName) return true;
  if (!name.endsWith(`_${matchName}`)) return false;
  if (matchName === "stick" && (name.endsWith("_on_a_stick") || name === "debug_stick")) return false;
  if (matchName === "chest" && name === "ender_chest") return false;
  if (matchName === "glass" && (name === "tinted_glass" || name.endsWith("_stained_glass"))) return false;
  return true;
}
