/** Use the same wood-family aliases for stash scans and handoff suggestions. */
export function stashWithdrawalMatchName(itemName: string): string {
  if (/^([a-z]+_)?logs?$|^wood$/.test(itemName) || itemName.endsWith("_log")) return "_log";
  if (/^([a-z]+_)?planks?$/.test(itemName) || itemName.endsWith("_planks")) return "_planks";
  return itemName;
}

/**
 * Substring match for stash lookups, minus the poisonous variant. Run 627:
 * "potato" counted and withdrew 3 poisonous_potato for a starving Flora,
 * and the eat action rightly refused them.
 */
export function stashItemMatches(name: string, matchName: string): boolean {
  // Run 848: the pantry asked for "cod" at health 1, the withdraw took a fish
  // bucket, and the meal after it found "No food in inventory!". A food
  // request never means the bucket the fish rides in.
  if (name.endsWith("_bucket") && !matchName.includes("bucket")) return false;
  return name.includes(matchName) && !name.startsWith("poisonous_");
}
