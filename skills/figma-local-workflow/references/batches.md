# Ordered batches

After verifying one representative item, group known-safe dependent edits. Confirm the current page and connection in `figma_bridge_status`. Give `figma_run_batch` the exact `plugin.batchContextId` as `contextId`, `plugin.pageId` as `pageId`, and `steps`. Recheck after any reconnect.

## Choose the supported actions

- Require `ordered-batch-v1` on owner and plugin. Each step has a unique `id`, an `action` and arguments inside `input`. Use literal current-page targets or a compatible earlier creation output. A layout or rename step produces no new node. Use explicit IDs for `setLayout` and fresh `expectedName` for `renameNodes`. Give sibling mains unique variant combinations for `combineAsVariants`.
- With `ordered-batch-v2` use `detail:"summary"` and `includeIds` for outputs needed later. Check `verifiedCount` for grouped imports, group conversion and instance overrides. Keep exact exposed property keys and `expectedComponentId` when known. Swaps require literal local component IDs on the confirmed page. Select variants with `variantProperties` and use standalone editing for variant changes.
- With `ordered-batch-v3` on both sides budget 24 steps and 48 direct writes. Otherwise use 12 steps and 32 writes. Keep each direct action to 12 targets and all step metadata within 64 KiB. A list of 12 instance edits saves steps but still costs 12 writes. Combining also writes the new set.
- With `ordered-batch-edits-v1` add `moveResizeReparent`, `duplicateNode` and `bindVariables`. Each binding costs a write. Reference the copy after duplication and the original creation after a move. Set `requireExtendedActions:true` on the batch for a same-file local component on another page or an override on a placed library instance. Check the verified main and actual placement. Keep all mutations on the confirmed page. No page switching, custom code, library imports or deletion.
- With `layer-index-v1` a standalone action's `index` means final sibling position. Batch indices require extended actions too. Zero is the back, the last index is the front. In a parent with N children use at most N−1 to reorder or N to insert. Re-read order and auto-layout geometry.
- With `constraints-v1` use `setConstraints` after explicit absolute positioning for [overlays](components.md#resize-reusable-overlays).

## Rename layers

Use `figma_rename_nodes` with a fresh `expectedName` for each target. A failed guard stops the group. Re-read every name and ID afterwards. If the tool is missing and native UI control is authorised, use `figma_set_selection` with verified IDs and the native rename preview (Cmd+R on macOS). Check every ID, dimension and generated suffix. Rename individually if the mapping is ambiguous. Re-list artboards or re-query the layers. Report a missing capability if neither path is available.

## Chain outputs

These steps illustrate a frame, conversion and linked instance on approved scratch space. Check the coordinates first. The index inside `from` selects an output of a step, independent of layer order.

```json
[
  {"id":"source","action":"createFrame","input":{"name":"Card","x":0,"y":0}},
  {"id":"convert","action":"createComponents","input":{"nodeIds":[{"from":"source","index":0}]}},
  {"id":"place","action":"createComponentInstance","input":{"componentId":{"from":"convert","index":0},"x":400,"y":0}}
]
```

For an approved icon family, prepare an ordered manifest of trusted absolute SVG paths, positions, component names and descriptions. With v2, a single `importSvgFiles` step named `art` can feed `createComponents` via `nodeIds:{"allFrom":"art"}` once. Keep the group unmodified until conversion and reference the replacement IDs afterwards. This group has separate limits of 100 files, 2 MiB each and 24 MiB total. Sixty assets can fit in two steps if metadata fits. Avoid embedding SVG strings. Screening is best effort. For older pairs, use standalone `figma_import_svg_files` then `figma_create_components` only when the first write's outcome is known.

## Recover and coordinate

Keep recovery IDs even when compacting. A failed or interrupted action may have applied some edits. Read `completed`, `failed`, `failed.uncertainNodeIds` and `unattempted`. Inspect the same targets. Treat `undoWarning` as an unconfirmed undo boundary. Resume only missing items at a verified boundary such as a completed family. Never replay for IDs, assume rollback or run concurrent writes.

Handle quick lookups and short diffs directly. If authorised helpers are available, delegate only independent preparation large enough to justify briefing and review. Choose the least expensive reliable model and effort for each job. Share a compact snapshot, approved scope, source, protected content, stable IDs and acceptance checks. Ask for changed IDs, exact before and proposed values, evidence and conflicts only. Helpers make no bridge calls or canvas edits. One lead resolves overlaps, verifies fresh IDs and source, handles ambiguity and recovery, writes serially and signs off.
