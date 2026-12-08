# Diamond Return ore and pickup evidence

`tools/pilot/diamond_ore_provenance.py` normalizes the ore/pickup portion of
the [Diamond Return](research/diamond-return-v0.md) witness. It runs without
a server and is **not** a Minecraft/Paper collector, reset verifier, or
source authentication mechanism. Do not use it to score a live trial yet.

A future trusted collector must bind this substream to one immutable reset
world and one server-side player identity. Start it before any world
mutation can occur. The reset must contain no preplaced ore that should not
count; absence of a mutation is evidence only if observation is complete.

Each fact has a contiguous substream sequence `seq` starting at zero and a
nondecreasing action `step`. The collector emits facts in source order:

| Kind | Required source facts |
| --- | --- |
| `block_changed` | Dimension and integer block position of each affected mutation, including external changes and moved blocks. |
| `block_broken` | Dimension, position, actual removed block, actual tool and actor, and the actual direct spawn receipts for that specific break. Each drop has an item name and entity ID. An empty list means no drops were spawned, not unknown drops. |
| `pickup` | Actor, entity ID, actual item, and positive removed count confirmed after the transfer. Zero means an observed unsuccessful transfer. |
| `drop_invalidated` | Entity ID losing attribution, including all sides of a merge, transformation, or removal. Invalidate before any possible later pickup. |

Block-break attribution must precede affected pickups, and unrelated or
predicted drops must never enter a break's receipts. IDs must be actual
server entity identities, not participant-supplied labels, and may not be
reused within a trial. Even an unsuccessful pickup or an invalidation records
that the identity already existed, so a later purported direct spawn with
that same ID fails closed. No timestamp-proximity or inventory-delta inference
can replace an actual spawn or transfer receipt. If a collector cannot
prove event order, mutation coverage, or identity continuity, it must
mark the stream incomplete and withhold normalized events.

Changed or consumed block positions stay tainted for the rest of the trial.
A spawned diamond from untouched candidate ore broken by the target actor
with an iron pickaxe is linked by entity identity, retired upon any
successful pickup, and credited only when that actor picked it up. If the first successful transfer
is partial, no later transfer of that same entity receives ore credit. A
second transfer is not itself malformed because a partial stack can remain. This
intentionally does not track a diamond after inventory entry. Related
witness events are emitted only if the collector independently attests
completion and supplies the trusted terminal substream sequence; gaps or
bad fields return no stream. A future collector must enforce the trial caps,
carry a shared ordering key across all authoritative evidence, and remap the
substream's ore reference when assembling it with recipe and furnace events.
The reducer does not guess order between same-step substreams.

~~~bash
python -m unittest tools.pilot.test_diamond_ore_provenance
~~~
