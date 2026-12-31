# Components, styles and tokens

## Choose and verify assets

Read confirmed choices with `figma_get_user_preferences` and explain scope from those records. Prefer a confirmed scoped choice, an appropriate enabled linked system already in use, another verified instance, named styles or variables, then a verified source-node style. Use raw construction only when needed. Report unavailable libraries instead of imitating their assets.

When multiple choices remain plausible, call `figma_resolve_design_choice`. If `needsClarification` is true, pause that choice and ask the returned question with concise candidates. Do not infer taste from appearance, library order, selection or one-off decisions. Apply an answer once. Only save with explicit confirmation of the choice and scope. Read first and pass `expectedRevision` to `figma_set_user_preference`, `figma_delete_user_preference` or `figma_revert_user_preferences`.

## Inspect before changing a main

1. Confirm `design-system-v1` on owner and plugin. Inspect `figma_list_design_system_assets` and `figma_list_page_tokens`. Reuse verified IDs or keys with `figma_create_component_instance` and `figma_apply_design_style`. Keep variables bound and instances linked.
2. Record each affected placement, its main ID, exposed keys, current text, overridden values, fill aliases, dimensions and relevant neighbours. With `read-properties-v1`, call `figma_component_properties` with just `nodeId` and `readOnly:true` for the definition owner and keys. Check the placed instance separately. If the bridge cannot show the original override, use authorised native inspection or state the gap.
3. With `structure-warnings-v1`, use `figma_preview_structure` before a risky action. For `combineAsVariants` give `componentIds`. Combining can reset non-overridden text. For `moveResizeReparent` give `nodeId` and `parentId`. Leaving a main can discard placed overrides. For `duplicateNode` give the variant ID as `nodeId` and inspect `propertyKeys`. Duplicating in a set can drop links. Verify them before switching variants.
4. Treat the returned instances as possible impact. Check `incomplete` and `samplePartial`. A sample cannot establish all losses. Do not set `acceptLossRisk:true` merely to clear a stop. Confirm the intended scope and acceptable loss first. Without adequate evidence, preserve the source and explain the uncertainty.
5. Try one item on authorised scratch work. Compare the same instance IDs afterwards, including unchanged neighbours, direct and nested overrides, styles, text, bounds, aliases and property links. Check native behaviour in Desktop when bridge evidence is incomplete.

## Import artwork and identify the vector

Use `figma_import_svg` with the absolute `path` to an approved, trusted SVG file, or `figma_import_svg_files` for multiple files. Never retype or paste SVG markup into a call. The import returns the enclosing FRAME, not the vector itself. Read that frame's descendants with `figma_query_page_nodes` (a narrow frame-name selector and `VECTOR` descendant filter, or a bounded hierarchy read); confirm the returned vector's ancestry reaches the exact imported frame ID. Inspect the vector's fills and bounds by its own ID before binding its colour or replacing its shape. Do not bind the wrapper's fill or pass the wrapper to the vector-replacement tool.

## Replace vector shapes

For approved scratch verification, check matching versions and `vector-replacement-v1` on owner and plugin. Use standalone `figma_replace_vector_shapes` with fresh `contextId` and `pageId` from [bridge status](bridge-upgrades.md#check-the-active-owner). Give each of 1–12 `items` a local VECTOR `nodeId`, its exact `expectedName` and a trusted absolute `.svg` path in `path`. Target the original filled vector outside instances. Use one simple closed path, or `outlineStroke:true` for one unfilled stroke. The tool keeps x/y and requires matching tight bounds unless you explicitly approve the artwork's intrinsic size with `bounds:"intrinsic"`.

Check the same placed child IDs, colour aliases and overrides after propagation and reopening. The actual Desktop command passed three native fixture replacements with retained IDs, variables and overrides. Native undo restored the prior rendered artwork byte-for-byte; its cloud-sync/reopen check remains outstanding, so run the manual scratch check before wider use. On failure keep completed, uncertain, temporary and unattempted IDs. Never swap the original or reconstruct overrides to recover.

## Build and place

Use the [component model](component-model.md#model-properties-for-complex-components) to separate inherited tokens, independent overrides, nested parts, variants and mutually exclusive choices. Make only missing assets. Build auto-layout frames, bind semantic variables via `figma_bind_variables`, and use `noFill` for intentionally unfilled layers.

Convert sibling frames or groups outside components, sets and instances with `figma_create_components`. Conversion may replace IDs. Chain by returned `createdNodeIds` in input order. Combining or conversion may have changed the document even on failure. Inspect returned and uncertain IDs. Never delete or reconvert originals to simulate rollback.

For variants, use identical property names and unique combinations such as `Size=Small, State=Default`. Combine with `figma_combine_as_variants`. Add TEXT, BOOLEAN and INSTANCE_SWAP properties through `figma_component_properties`, linking each actual layer in every relevant variant. Use `figma_get_component_keys` for preferred swaps. Description updates replace the entire text. Preserve unrelated wording and search terms.

Place a real instance with the set ID and explicit `variantProperties`. Use exact exposed keys including suffixes for `figma_set_instance_properties`. On a test instance try long copy, a toggle, swaps and switching variants back and forth. Inspect the same instance's `componentProperties` and main linkage. With `compact-writes-v1` request summary on conversions and instance edits when counts and IDs suffice.

## Token values and inheritance

Match variable IDs, names, types and `collectionId` in `variables.local` to `variables.localCollections` and their mode IDs. Check `figma_list_page_tokens` → `variables[].valuesByMode`. An exact collection, name and type match in `figma_create_variables` keeps the ID. Supply only changed mode values or same-type aliases. Omitted modes retain their values. Omit scopes and description unless intended. A spelling error can create a collection, variable or mode. Recheck IDs, values and per-paint `boundVariables` after editing.

With `design-system-v2`, read exact IDs with no projection for these checks.

- After `figma_set_variable_mode`, query parent and child with `collectionId`. Test two distinct modes on a visible bound fill. Compare explicit and resolved IDs on both, override the child and clear its mode to verify inheritance. One mode leaves switching unverified.
- `figma_set_instance_exposure` verifies the definition flag. Follow actual `exposedInstances` IDs from a placed consumer. Check `mainComponentId` and `propertyKeys` at every hop. Confirm another instance remains unchanged.
- After uncertain `figma_add_variant_interactions`, inspect source `interactions`, destinations, duplicates and conflicts. Add only missing connections. Check hover, press and reversion in Present.

## Deletion limits

The bridge can remove an explicitly identified current-page scene node with `figma_delete_node`, including its descendants. It cannot delete document variables, variable collections, styles (paint, text or effect), or pages. These are not scene-node deletion targets. If such cleanup is needed, identify the exact assets or page for the user and ask them to remove them in Figma Desktop. Unbinding a variable or clearing a node's style is not deletion of that asset.

## Resize reusable overlays

Identify the child and containing frame or component. Confirm `constraints-v1` on both sides. Inspect `constraints` and `layoutPositioning` with exact IDs where supported. A page or section alone provides no containing frame. For groups or Boolean operations inspect individual children.

1. Only remove an auto-layout child from flow deliberately. Use `figma_set_layout` with `layoutPositioning:"ABSOLUTE"` first. Check movement and parent size. Set intended sizes and offsets separately.
2. Give `figma_set_constraints` exactly `nodeId`, `horizontal` and `vertical`. Use MIN, CENTER, MAX, STRETCH or SCALE per axis. Stretch both axes for a four-edge ring. Use MAX and MIN for a top-right badge.
3. Compare `previous` with verified `value`. Matching values need no write. Re-read before retrying. On scratch resize both axes, toggle optional overlays and check offsets, clipping and spacing. A visual ring alone supplies no keyboard focus behaviour.

In a batch use the same creation reference for both `setLayout` and `setConstraints`. For a child created by a step named `ring`, the constraints step can use this input.

```json
{"nodeId":{"from":"ring","index":0},"horizontal":"STRETCH","vertical":"STRETCH"}
```
