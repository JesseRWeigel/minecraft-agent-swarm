import { test } from "node:test";
import assert from "node:assert/strict";
import { stashItemMatches } from "./stash-ledger.js";
import { stashWithdrawalMatchName } from "./stash-item-match.js";

test("run 848: a food request for cod or salmon skips the fish buckets", () => {
  assert.equal(stashItemMatches("cod_bucket", "cod"), false);
  assert.equal(stashItemMatches("salmon_bucket", "salmon"), false);
  assert.equal(stashItemMatches("cod", "cod"), true);
  assert.equal(stashItemMatches("cooked_cod", "cod"), true);
});

test("a bucket request still finds every bucket", () => {
  assert.equal(stashItemMatches("water_bucket", "water_bucket"), true);
  assert.equal(stashItemMatches("water_bucket", "bucket"), true);
  assert.equal(stashItemMatches("bucket", "bucket"), true);
});

test("poisonous potatoes stay out of a potato request", () => {
  assert.equal(stashItemMatches("poisonous_potato", "potato"), false);
  assert.equal(stashItemMatches("baked_potato", "potato"), true);
});

test("material and gear lookups do not match unrelated items that only share a substring", () => {
  assert.equal(stashItemMatches("iron_chestplate", "chest"), false);
  assert.equal(stashItemMatches("ender_chest", "chest"), false);
  assert.equal(stashItemMatches("chest", "chest"), true);
  assert.equal(stashItemMatches("trapped_chest", "chest"), true);

  assert.equal(stashItemMatches("bowl", "bow"), false);
  assert.equal(stashItemMatches("crossbow", "bow"), false);
  assert.equal(stashItemMatches("bow", "bow"), true);

  assert.equal(stashItemMatches("diamond_sword", "diamond"), false);
  assert.equal(stashItemMatches("diamond_ore", "diamond"), false);
  assert.equal(stashItemMatches("diamond_block", "diamond"), false);
  assert.equal(stashItemMatches("diamond", "diamond"), true);

  assert.equal(stashItemMatches("leather_boots", "leather"), false);
  assert.equal(stashItemMatches("leather_helmet", "leather"), false);
  assert.equal(stashItemMatches("leather", "leather"), true);

  assert.equal(stashItemMatches("charcoal", "coal"), false);
  assert.equal(stashItemMatches("coal_ore", "coal"), false);
  assert.equal(stashItemMatches("coal_block", "coal"), false);
  assert.equal(stashItemMatches("coal", "coal"), true);

  assert.equal(stashItemMatches("wheat_seeds", "wheat"), false);
  assert.equal(stashItemMatches("wheat", "wheat"), true);

  assert.equal(stashItemMatches("glass_bottle", "glass"), false);
  assert.equal(stashItemMatches("glass_pane", "glass"), false);
  assert.equal(stashItemMatches("spyglass", "glass"), false);
  assert.equal(stashItemMatches("tinted_glass", "glass"), false);
  assert.equal(stashItemMatches("white_stained_glass", "glass"), false);
  assert.equal(stashItemMatches("glass", "glass"), true);

  assert.equal(stashItemMatches("carrot_on_a_stick", "carrot"), false);
  assert.equal(stashItemMatches("carrot_on_a_stick", "stick"), false);
  assert.equal(stashItemMatches("warped_fungus_on_a_stick", "stick"), false);
  assert.equal(stashItemMatches("debug_stick", "stick"), false);
  assert.equal(stashItemMatches("stick", "stick"), true);
});

test("multi-word wood plural aliases normalize to wood family matchers", () => {
  assert.equal(stashWithdrawalMatchName("dark_oak_logs"), "_log");
  assert.equal(stashWithdrawalMatchName("pale_oak_logs"), "_log");
  assert.equal(stashWithdrawalMatchName("stripped_oak_logs"), "_log");
  assert.equal(stashWithdrawalMatchName("dark_oak_plank"), "_planks");
  assert.equal(stashWithdrawalMatchName("pale_oak_plank"), "_planks");
  assert.equal(stashItemMatches("oak_log", stashWithdrawalMatchName("dark_oak_logs")), true);
  assert.equal(stashItemMatches("spruce_planks", stashWithdrawalMatchName("dark_oak_plank")), true);
});
