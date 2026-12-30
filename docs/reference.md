# Detailed workflows and tool reference

The [README](../README.md) has setup and the quickest review path. The bundled [workflow skill](../skills/figma-local-workflow/SKILL.md) gives agents the inspect-first sequence.

## Workflows

### Identify the bridge owner on macOS

In `figma_bridge_status`, `bridge` describes the listener and `mcpProcess` describes this client's server. When `mcpProcess.role` is `proxy`, restarting that client alone can leave an older owner running in another client. Compare both versions, `plugin.pluginVersion` and the required capabilities. Builds with the same version can have different capabilities. A connected plugin can still lack a tool.

For the default port, run these read-only checks. Replace `PID,PPID` with the listener and parent numbers from the first command.

```sh
lsof -nP -R -iTCP:3846 -sTCP:LISTEN
ps -p PID,PPID -o pid,ppid,etime,command
```

Match the PID to `bridge.processId` and confirm the parent client and bundle path. Let active edits finish. Restart the verified owner's `figma_local` server with the updated bundle through that client. Other proxies can take over, so recheck the PID and warnings. If the plugin is stale, reopen it from the matching development manifest. Confirm one connection, the intended page and both capability lists. Refresh `plugin.batchContextId` after reconnecting. Leave unrelated processes and global configuration alone.

### Design-system preference workflow

`figma_get_user_preferences` returns only choices the user explicitly confirmed. When choosing assets, prefer a matching scoped preference, then a linked component already used in the file, then another verified component/style/token, and construct from raw values only as a fallback. Use `figma_create_component_instance` and `figma_apply_design_style` to preserve linkage.

If multiple systems remain equally plausible, call `figma_resolve_design_choice`. A tie returns `needsClarification: true` with candidate details and must not trigger an edit. Ask the user which system to use; apply that answer once, or save it with `figma_set_user_preference` only after explicit confirmation. Preferences can be queried, updated, deleted, and reverted in ordinary LLM conversation. Revision guards prevent two MCP tasks from silently overwriting each other.

Preferences are private to the local OS user and stored at `~/.figma-local-bridge/preferences.json` by default. Set `FIGMA_PREFERENCES_DIR` to relocate the store. The bridge never infers or saves preferences from the canvas automatically.

### External copy-sync workflow

When the user identifies an external system as the source of truth:

1. List artboards and call `figma_read_copy` for the exact target frame IDs.
2. Diff external fields against the returned text IDs and `copy`. Omit unchanged nodes.
3. Call `figma_apply_copy_updates` once, passing each prior value as `expectedText`, and include affected frames in both `auditFrames` and `exportFrames`.
4. Inspect the local PNGs and audits returned by that call. Use `figma_set_text_frame` or `figma_split_text_block` only when changed hierarchy or fit requires it, then verify again.

Delete only a clearly stray element identified by the user. Preserve all other nodes, including hidden or superseded content.

### Page re-layout workflow

1. List artboards, read the target in `summary` mode, and export its current PNG.
2. Call `figma_list_design_system_assets` and `figma_list_page_tokens`. Prefer verified linked components, named styles, and variables; use `figma_copy_style_from_node` against an on-brand source node when needed. Do not approximate available assets, fonts, or colours.
3. Call `figma_compose_frame` with one named replacement frame and ordered frame/rectangle/text elements. Use styled spans for mixed emphasis and typographic case inside a single text layer; keep the stored copy in natural case. A frame or rectangle can set `imageSourceNodeId` to reuse an existing image fill and `imageRequired: true` to make an empty image area fail completion verification.
4. For a potentially slow board, call `figma_start_composition`, then poll `figma_operation_status`. Reuse its operation ID after interruption; errors also include the recovery ID. Never start a second composition while the first is queued, running or unknown. If the bridge restarted and lost its history, inspect the document before starting again.
5. Prefer passing explicit `archiveNodeIds` to the composer. Previous sibling content is grouped and hidden only when text/export/image verification is complete; otherwise it is preserved and the result explains why archival was skipped.
6. Inspect the returned compact overflow audit, image audit, and local PNG. Re-read in `full` mode only when hierarchy or hidden variants require diagnosis.

Required images must have a visible image paint with positive opacity on an effectively visible element. Hidden or transparent paints, elements and ancestors fail verification and leave previous content in place. This check does not prove that a visible image is unobscured or appropriately composed; inspect the visual preview when that matters.

Compositions and `figma_copy_image_fill` switch an inherited CROP to centered FILL when source and target proportions differ. They report the adjustment in `imageFillAdjustments` or `image.adjustment`. A supplied crop mode or transform is preserved; review that explicit crop at its final dimensions. `figma_move_resize_reparent` likewise reports crop resets in `imageResizeAdjustments`.

### Colour-token workflow

When a prompt names colours, call `figma_create_color_tokens` before creating artwork. Preserve the supplied names exactly (for example, `Ink`, `Accent` and `Surface`) and provide their hex values. Use the returned `fillTokenId` or `strokeTokenId` on frames and shapes, and `fillTokenId` on text. This keeps the artwork bound to one reusable source of truth instead of scattering raw hex values across layers.

### Design-system build workflow

Keep the IDs returned at each step when building a design system.

1. `figma_create_page` for each area (foundations, components), then `figma_create_variables` for colour, spacing, radius and string/boolean variables, with modes and aliases (primitives first, then semantic variables that alias them).
2. `figma_create_text_styles`, `figma_create_effect_styles` and `figma_create_paint_styles`; use `figma_apply_styles` to attach them to nodes.
3. Build each component as a frame with `figma_create_frame`/`figma_set_layout`, bind its spacing, radius and fills with `figma_bind_variables`, then use `figma_create_components`. Conversion preserves position but can replace IDs. Each `components[i]` pairs the old `sourceNodeId` with the resulting `id`. Chain with `createdNodeIds[i]` in input order. In a [batch](#ordered-batch-example), use `{"from":"master","index":0}` for the first output of the conversion step named `master`. Include that step in `includeIds` for summary output.
4. Name variants `Property=Value, Property=Value` with `figma_rename_nodes`, then `figma_combine_as_variants`, and add and link TEXT/BOOLEAN/INSTANCE_SWAP properties with `figma_component_properties`.

Try the workflow on an approved scratch page first. Input checks catch many mistakes before a write, but a Figma error may leave completed edits and part of the failed step in place. Inspect the page before retrying. Automated tests simulate the Figma API.

### Resize reusable overlays

Check the page and look for `constraints-v1` in both `bridge.capabilities` and `plugin.capabilities` from `figma_bridge_status`. This capability covers `figma_set_constraints` and the ordered `setConstraints` action. For targeted reads, also check `design-system-v2`. If either side is stale, [identify the owner](#identify-the-bridge-owner-on-macos) and reload the affected build before editing.

Use `figma_query_page_nodes` with `{"nodeIds":["4:2"]}` to inspect the overlay's `constraints` and `layoutPositioning` where supported. Substitute a verified current-page child ID. A page or section alone provides no containing frame. Groups and Boolean operations lack their own [constraints](https://developers.figma.com/docs/plugins/api/properties/nodes-constraints/). Inspect the individual layers inside them.

In auto layout, an overlay must already be out of flow. If that change is intended, first call `figma_set_layout` with `{"nodeId":"4:2","layoutPositioning":"ABSOLUTE"}`. Changing [layoutPositioning](https://developers.figma.com/docs/plugins/api/properties/nodes-layoutpositioning/) can change the child's coordinates and the parent's size. Check the resulting bounds and establish the intended offsets separately. An ordinary frame with auto layout off needs no positioning change.

For a focus ring that keeps its offsets from all four edges, pass exactly these three fields to `figma_set_constraints`.

```json
{"nodeId":"4:2","horizontal":"STRETCH","vertical":"STRETCH"}
```

Each axis accepts one [native value](https://developers.figma.com/docs/plugins/api/Constraints/). `MIN` pins to the left or top, `CENTER` preserves the centre offset, `MAX` pins to the right or bottom, `STRETCH` keeps both edge offsets and `SCALE` resizes proportionally. For example, use `MAX` / `MIN` for a top-right badge or `STRETCH` / `MAX` for a bottom rule.

Only the native constraint pair is assigned. Coordinates, sizing, layout and clipping stay under separate control. Check `previous` and the verified `value`. A matching pair returns an empty `mutatedNodeIds` and creates no undo boundary. Re-read the same ID after an uncertain result. Test the overlay at multiple parent sizes on an approved scratch instance and check clipping and sibling spacing.

### Modes, nested instances and interactive variants

Check the page in `figma_bridge_status`. Both `bridge.capabilities` and `plugin.capabilities` must include `design-system-v2`. These three tools operate on current-page nodes in standalone calls. Replace the example IDs with verified IDs from the file.

#### Override a mode or restore inheritance

Find the collection ID and its `modes[].modeId` in `figma_list_design_system_assets` → `variables.localCollections`. Call `figma_set_variable_mode` with one node and one collection.

```json
{"nodeId":"1:2","collectionId":"VariableCollectionId:2:1","modeId":"2:3"}
```

Pass `"modeId":null` to clear the override. Omitting the field is an error. The plugin looks up the [VariableCollection object](https://github.com/figma/plugin-typings/blob/master/plugin-api.d.ts#L10764-L10798) and passes it to the native set or clear method. It never creates a mode. Compare `previous` with the returned `explicitModeId` and `resolvedModeId`. A null explicit ID allows inheritance. A null resolved ID means Figma returned no entry for this collection. If `collectionModeCount` is one, `modeNote` explains the limitation. Successfully setting Light alone leaves switching unverified.

#### Expose a nested instance

Call `figma_set_instance_exposure` with the ID of the nearest local main component or individual variant and the ID of the primary instance layer inside it. Frames and groups may intervene. A set ID, an outer component past a nearer component or a path through another instance fails validation.

```json
{"componentId":"3:1","instanceId":"3:5","exposed":true}
```

Use `false` to unexpose. The write verifies the **definition layer's** `isExposedInstance` flag. `exposedInstancesOf` equals the target `instanceId`. Its `exposedInstances` lists children that this layer itself exposes. A leaf can return `true` and `[]` together. [Figma defines this list on instances](https://developers.figma.com/docs/plugins/api/InstanceNode/). A component main has no such list.

Verify the **consumer** separately. Query a placed instance of `componentId`, check `mainComponentId`, then follow its actual `exposedInstances[].id` values. At each level `exposureOwner` identifies the nearest enclosing component, set or instance through wrappers, or is null for a free-standing placement. Use the nested consumer's own ID and exact `propertyKeys` for overrides. No child keys are inferred on the parent.

#### Connect variants

Use `figma_get_component_keys` to identify sibling variants in one local set. Call `figma_add_variant_interactions` for one source and one or both triggers.

```json
{"sourceId":"4:1","connections":[
  {"trigger":"ON_HOVER","destinationId":"4:2"},
  {"trigger":"ON_PRESS","destinationId":"4:3"}
]}
```

Figma's [trigger reference](https://developers.figma.com/docs/plugins/api/Trigger/) specifies that hover reverts on pointer exit and press reverts on release. No reverse edges are needed. Each [reaction](https://developers.figma.com/docs/plugins/api/Reaction/) uses one [NODE action](https://developers.figma.com/docs/plugins/api/Action/) with `navigation: "CHANGE_TO"` and `transition: null` for an instant change. The plugin preflights both triggers, preserves unrelated actions in order and sends the full list once via [setReactionsAsync](https://github.com/figma/plugin-typings/blob/master/plugin-api.d.ts#L9509-L9513).

A matching trigger and destination return `added: false`. A legacy `action` alone is accepted, and a mirror must agree with the first entry of `actions`. Writes use `actions`. For one instant hover or press change, the bridge treats omitted and `false` values alike only for `preserveScrollPosition`, `resetScrollPosition`, `resetVideoPosition` and `resetInteractiveComponents`. This is a narrow comparison rule for [Figma's optional action fields](https://developers.figma.com/docs/plugins/api/Action/#node-action). The exact serialization in a given Desktop build needs a live check.

Duplicate requested triggers, mismatched destinations or mirrors, true flags, extra fields, animations and extra actions on a requested trigger block the edit. The bridge checks the full ordered list after writing and before attempting recovery. It accepts no custom action payload.

#### Readback and recovery

For a read-only check, call `figma_query_page_nodes` with 1–10 distinct current-page `nodeIds` in the desired order. Omit filters and hierarchy. Add `collectionId` only for mode checks.

```json
{"nodeIds":["1:1","1:2"],"collectionId":"VariableCollectionId:2:1"}
```

| Pass as `nodeIds` | What to check |
| --- | --- |
| Overlay layer, e.g. `["4:2"]` | With `constraints-v1`, check `constraints.horizontal`, `constraints.vertical` and `layoutPositioning` where the layer exposes them. Missing fields give no evidence of a default. |
| Set and source variant, e.g. `["4:0","4:1"]` | `variantCount` and the first 10 `variants` give sibling IDs and names. For more, use `figma_get_component_keys`. Check `componentSetId`, total `reactionCount`, hover/press `interactionCount` and the first 10 `interactions`. |
| Placed card, then each returned child | Compare `mainComponentId` and `exposureOwner`. Check `exposedInstanceCount` against the first 10 exposed IDs and names. `propertyKeys` includes up to 20 own keys of at most 300 characters. Check `propertyCount` for omissions. |

For a lost interaction reply, read the source first. Inspect `trigger`, `destinationId`, `actionForm`, `actionCount` and any serialized `flags`. A null destination with `issue`, a `duplicate` or a different destination needs inspection in Figma. Leave existing edges intact. If hover landed and press is absent, request only press. The query omits unrelated action payloads and instance property values.

An empty `mutatedNodeIds` means the requested state already matched. Each edit verifies native readback. If a setter fails, the plugin attempts to restore the previous value only while it can still identify its exact write. An unknown outcome, lost reply or `undoWarning` warrants inspecting the original page and target IDs before retrying. Another edit may have landed in the meantime.

#### Desktop retest on a scratch page

These checks are pending. Use an approved scratch file or page. Offline tests use synthetic data.

**Modes.** Pick a fresh collection name and call `figma_create_variables` once.

```json
{"collectionName":"Scratch modes","modes":["Light","Dark"],"variables":[
  {"name":"Swatch","type":"COLOR","values":{"Light":"#FFFFFF","Dark":"#111111"}}
]}
```

Confirm two distinct mode IDs in `variables.localCollections` and distinct `valuesByMode` in `figma_list_page_tokens`. [Figma limits modes by plan](https://help.figma.com/hc/en-us/articles/15343816063383-Modes-for-variables). If Figma explicitly limits the file to one mode, record **blocked by plan** and repeat in an eligible scratch file. One existing mode alone says nothing about entitlement. If setup fails, record the error and inspect what exists. With two valid modes, report setter, binding or readback errors separately.

Create a parent frame with a visible, opaque, solid-filled child rectangle. Call `figma_bind_variables` with `{"bindings":[{"nodeId":"<child>","field":"fills","paintIndex":0,"variableId":"<Swatch ID>"}]}`. Confirm the binding. Use `figma_set_variable_mode` with the actual IDs, then query both IDs with `collectionId` and inspect the fill after each step. Pairs below are explicit / resolved.

| Set or clear | Parent | Child | Visible fill |
| --- | --- | --- | --- |
| Parent Light, child `null` | Light / Light | null / Light | White |
| Parent Dark | Dark / Dark | null / Dark | Near black |
| Child Light | Dark / Dark | Light / Light | White |
| Child `null` | Dark / Dark | null / Dark | Near black |

**Two levels of exposure.** Link TEXT and BOOLEAN properties on a Label main. Put a Label instance in the Row main and a Row instance in the Card main. Expose Label in Row, then Row in Card, using each definition's IDs. Place two linked Cards. Query Card A → its Row → its Label. Check the IDs and main links at both hops. Use `figma_set_instance_properties` on A's nested Label with its exact keys. Verify changed text and visibility, native controls and unchanged Card B and mains. Unexpose Row in Card, then recheck the placed Cards and the independent Label flag in Row.

**Interactions.** Read a default variant, add hover and press to distinct siblings and read again. After a confirmed match repeat once. Expect `added:false`, no mutated IDs and an unchanged count. In Present, check exit from hover, release from press and release while still hovering on a placed instance. Record the actual restored states.

### Imported artwork and searchable components

Use `figma_import_svg_files` or `figma_import_svg` with `path` for approved, trusted local artwork. The server reads absolute `.svg` paths directly (UTF-8, at most 2 MB per file, 24 MB total and 100 files per call). It drops a leading byte-order mark. Screening for common active content and external references is best effort. A file rejected by screening stops the call before import. Supplying just `width` or `height` preserves the proportions. If Figma fails during import, the plugin attempts to remove the new nodes and reports IDs where cleanup is uncertain.

Convert the results with `figma_create_components`, naming them with a slash path such as `flags/NZ` (Figma groups components by the part before the slash) and giving each a `description` containing the words people will search for. Use `figma_set_description` to add or fix descriptions on existing components, component sets, styles and variables.

## Tool reference

An in-place conversion or newly combined set may remain after a later failure. Check the reported component and set IDs and continue from the last confirmed state.

The following tools expose specific Figma operations.

- `figma_run_batch` — make one round trip on a verified page and connection. When both the bridge owner and plugin advertise `ordered-batch-v3`, a batch can contain up to 24 ordered steps and 48 direct node writes. Otherwise, the limits are 12 steps and 32 direct node writes. Choose from `createFrame`, `setLayout`, `renameNodes`, `createComponents`, `combineAsVariants`, and `createComponentInstance`. With `ordered-batch-v2` you can also use `importSvgFiles`, `setInstanceProperties` and compact results. With `constraints-v1` on both sides, add [`setConstraints`](#constrain-an-overlay-in-a-batch). Copy `plugin.batchContextId` as `contextId` and `plugin.pageId` as `pageId` from `figma_bridge_status`. See [extended actions](#extended-ordered-actions) for moves, duplication, binding and verified component sources.

- `figma_create_variables` — create or update up to 200 local COLOR, FLOAT, STRING or BOOLEAN variables in one collection per call. Get exact collection and mode names from `figma_list_design_system_assets` → `variables.localCollections`. Match `variables.local[].collectionId` and check values by mode ID with `figma_list_page_tokens`. Matching the collection name, variable name and type keeps the ID. Supply just the mode values or same-type aliases you intend to change. Other modes retain their values. Aliases accept local IDs or names, including forward references within this variable list. A typo in a collection, variable or declared mode name can create a new entry.
- `figma_bind_variables` — bind variables to numeric, boolean, text and paint properties (`fills`/`strokes` take COLOR variables). Validate first; inspect affected fields after a write failure.
- `figma_set_variable_mode` — [set or clear an explicit mode](#override-a-mode-or-restore-inheritance) and read the resolved mode.
- `figma_create_text_styles` / `figma_create_effect_styles` / `figma_create_paint_styles` — create or update named local styles in batches, matched by name. Text styles load their fonts first; paint styles can bind a colour variable.
- `figma_apply_styles` — apply local text, effect, fill and stroke styles to one node by ID. Mixed style IDs require range-aware editing. Restoring an ID alone may leave changes to local formatting after a failure.
- `figma_create_components` — convert frames or groups (including imported SVG frames) in place, with optional `names`, `descriptions` and `descriptionMarkdowns`. Targets must be outside instances, components and sets. Avoid including both a container and its descendant.
- `figma_set_description` — replace the entire searchable description on up to 100 components, component sets, styles or variables by ID. Preserve any unrelated wording.
- `figma_combine_as_variants` — combine sibling components named `Property=Value, ...` into a component set, validating the properties and optionally laying the variants out in a padded white grid.
- `figma_preview_structure` — [inspect possible override and property-link loss](#structural-previews-and-warnings) without editing.
- `figma_component_properties` — read definitions with `readOnly:true` or add or edit TEXT, BOOLEAN and INSTANCE_SWAP properties and link them to layers using the keys Figma returns. Existing VARIANT definitions support renaming only.
- `figma_set_instance_exposure` — [expose or unexpose a nested instance](#expose-a-nested-instance) on its containing main or variant.
- `figma_add_variant_interactions` — [add hover or press connections](#connect-variants) between siblings in one component set.
- `figma_create_page` — create a page, optionally switching to it.
- `figma_set_layout` — change only the supplied auto-layout fields (direction, axis sizing and alignment, spacing, wrap, padding, strokes) and child layout fields (sizing, positioning, grow, align). `figma_set_auto_layout` still works for the simple case.
- `figma_set_constraints` — [set both resize constraints](#resize-reusable-overlays) on a supported child by exact `nodeId`. Requires `horizontal` and `vertical`.
- `figma_create_component_instance` — also accepts a variant's component ID, or a component set ID with `variantProperties` such as `{size: "md", state: "default"}` (unspecified properties keep the default variant); returns `instanceId` and the instance's own exposed `componentProperties`. `figma_list_design_system_assets` reads a variant's definitions from its component set.
- `figma_set_instance_properties` — set variant properties and exposed TEXT, BOOLEAN and INSTANCE_SWAP properties on up to 100 instances, so composites can override labels, toggles and swaps.
- `figma_unbind_variables` — remove bindings using the same fields as `figma_bind_variables`. Check the resolved value after editing. Mixed text bindings require range-aware editing.
- `figma_get_component_keys` — keys for component and component set IDs, or for a name prefix such as `flags/`, with variant IDs and ready-made `preferredValue` entries for instance-swap properties.
- `figma_duplicate_node` — optional `parentId`, `x` and `y` place the copy in the right parent. `figma_create_rectangle`, `figma_create_ellipse` and `figma_create_frame` accept `noFill`, and `fillOpacity: 0` without a colour also removes the fill; `fillOpacity`/`strokeOpacity` now apply to bound token paints.
- `figma_query_page_nodes` — `selector` now works: TYPE, `*`, `[name=..]`, `[name*=..]`, `[name^=..]`, `[name$=..]`, `[type=..]`, `[visible=..]`, with space (descendant) and `>` (child). Figma's plugin API has no built-in selector engine, so anything else is rejected with an error.
- `figma_replace_vector_shapes` — [replace existing vector geometry from local SVGs](#replace-vector-shapes-in-place) on a confirmed page.
- `figma_import_svg_files` — import up to 100 SVG files from absolute paths, read and screened by the server, returning node IDs per file. `figma_import_svg` also accepts `path` instead of inline `svg`.

- `figma_create_frame` — exact dimensions, solid fill/stroke, clipping, auto-layout, and optional parent.
- `figma_create_rectangle` / `figma_create_ellipse` — graphic blocks, CTA backgrounds, and simple devices.
- `figma_create_text` — editable text with colour, wrapping, alignment, line height, letter spacing, typographic case, styled spans, opacity, and optional parent.
- `figma_style_node` — apply a constrained visual style to an existing node.
- `figma_create_color_tokens` — create/update local Figma colour variables using the prompt's colour names verbatim, then return token IDs for binding.
- `figma_import_svg` — place a validated SVG string as editable vectors.
- `figma_list_fonts` — discover installed typefaces and style names.
- `figma_list_pages` / `figma_navigate_to_page` — inspect and switch the active page.
- `figma_query_page_nodes` — inspect node IDs, bounds, ancestry, child counts and visual metadata. Pass exact `nodeIds` for [compact design-system readback](#readback-and-recovery) or [select fields and count matches](#smaller-reads-and-results).
- `figma_inspect_canvas_layout` — list native sections and the occupied canvas envelope, or collision-check an existing/proposed placement against visible siblings.
- `figma_screenshot` — return a PNG for a selected node or the visible page.
- `figma_move_resize_reparent`, `figma_set_selection`, `figma_duplicate_node` — controlled structural editing. Check [layer order](#layer-order) and [loss warnings](#structural-previews-and-warnings) first.
- `figma_rename_nodes` — rename up to 100 frames or layers after preflight. Supply each current `expectedName` to guard against stale names. This guard is required in `figma_run_batch` and optional in a standalone call.
- `figma_read_text` / `figma_update_text` — inspect and replace existing editable text with its current fonts loaded first.
- `figma_set_text_case` — display existing natural-case copy as uppercase, lowercase, title case, small caps, or original without rewriting its characters.
- `figma_read_copy` — compact, ordered text IDs/copy/bounds/visibility for external-source diffing.
- `figma_apply_copy_updates` — guarded style-preserving updates plus overflow audits and local PNG verification in one response.
- `figma_set_text_frame` — set text width, height, auto-resize, truncation, and line limits without replacing copy.
- `figma_split_text_block` — split one styled text layer into heading and body while preserving each range's typography.
- `figma_delete_node` — permanently remove one identified node and its descendants; use only on an explicit user request.
- `figma_read_frame_content` / `figma_read_spread_content` — ordered editorial copy with text-node IDs and hierarchy paths.
- `figma_list_artboards` — clean page-level and section-level artboard list, excluding nested implementation frames.
- `figma_create_section` — create a native reference-board/artboard section with collision rejection by default.
- `figma_audit_text_overflow` — bounds and natural-size checks with actionable overflow and clipping warnings.
- `figma_export_frame_png` — write a PNG to `~/Pictures/Figma MCP Exports` and return only its absolute path and dimensions.
- `figma_prepare_review` — read and optionally audit one to eight ordered artboards in one packaged plugin operation, then export them locally in the same MCP call.
- `figma_archive_nodes` / `figma_supersede_layout` — hide explicit prior siblings in a named reversible group and record the replacement relationship.
- `figma_compose_frame` — create a tracked native frame in the page or a section, with root auto-layout, panels/dividers, styled-span text, direct reuse of existing image fills, and required-image verification.
- `figma_start_composition` / `figma_operation_status` — start a long composition without blocking, then inspect its phase, percentage, warnings, error, or completed result before retrying.
- `figma_copy_style_from_node` / `figma_list_page_tokens` — inherit verified on-brand styling and discover local variables/styles plus page usage.
- `figma_list_design_system_assets` — discover components, styles, and variables verified in the current file, including remote assets currently used and enabled linked-library variable collections.
- `figma_create_component_instance` / `figma_apply_design_style` — create a linked instance or apply a named local/library style by verified ID or key.
- `figma_get_user_preferences` / `figma_set_user_preference` / `figma_delete_user_preference` / `figma_revert_user_preferences` — manage explicit, revision-guarded per-user design-system guidance.
- `figma_resolve_design_choice` — score candidates against confirmed scoped preferences and require clarification rather than guessing when they tie.
- `figma_copy_image_fill` / `figma_place_local_image` — reuse/crop an existing Figma image or place an explicitly approved local raster image. `figma_place_local_image` accepts exactly one absolute local path or HTTPS URL, caps transfers at 25 MB, follows at most five redirects, validates every destination as public, and checks image bytes before importing.
- `figma_comment_status` / `figma_list_comments` — check optional REST setup and read file comments, with resolved comments excluded by default.
- `figma_post_comment` — post a canvas- or frame-pinned comment, or reply to an existing comment.
- `figma_delete_comment` — permanently delete one identified comment behind an explicit confirmation guard.

For brand assets, read a trusted SVG file locally and pass its content to `figma_import_svg`; do not redraw logo artwork as text or paths. SVG import is only for approved logos, icons and isolated vector artwork—not boards, UI layouts, panels or editable labels.

## Optional comment setup

Figma does not expose comments to its Plugin API, so comment tools are the one part of the bridge that needs REST credentials. Open **Figma API access** in the connected plugin, paste a personal access token and the file URL, then choose **Save & test**. Grant `file_comments:read`; add `file_comments:write` if you also want to post, reply, or delete.

The bridge saves the token in macOS Keychain, Windows user-scoped DPAPI encryption, or Linux Secret Service. If secure system storage is unavailable, it says so and keeps the token only for the current bridge session—there is no plaintext fallback. The plugin immediately clears the password field and never puts the token in the Figma document, plugin storage, logs, or MCP output.

**Save & test** safely verifies comment-read access against the chosen file. Figma does not provide scope introspection, so write access remains “not tested” until you intentionally post a comment. As an advanced alternative, set `FIGMA_ACCESS_TOKEN` and `FIGMA_FILE_KEY` privately in the MCP server environment; environment-managed credentials cannot be changed in the plugin.

## Security model

The canvas bridge listens only on localhost (`127.0.0.1`), so it is not reachable over your network. Browser requests are accepted only without an Origin header or from Figma origins; unrelated web pages cannot use its CORS surface. It intentionally removes the former shared bridge token to make the local Figma workflow frictionless. Other local processes running as your OS user could still call its port while the MCP is open, so do not use it on a shared, untrusted computer.

If comment support is enabled, the server sends the saved token only to Figma's configured API endpoint in an `X-Figma-Token` header. The plugin UI passes a newly entered token directly to the authenticated localhost bridge, clears the field immediately, and never sends it through the plugin main thread or stores it in the Figma document. Secure storage is macOS Keychain, Windows CurrentUser DPAPI, or Linux Secret Service; when none is usable, the UI reports a session-only fallback. Environment variables remain available for managed setups. Grant only the comment scopes you need. Canvas tools continue to work without a token.

The preference store is created with user-only file permissions. It contains guidance you explicitly ask the LLM to remember, not Figma document contents. No preference is learned or written automatically.

## Ordered batch example

Give each step a unique ID. In `nodeId`, `nodeIds`, `componentId`, `componentIds` and `parentId`, supply a page-local ID or a reference to a compatible node created earlier in this call. Inside a `from` reference, the zero-based output `index` defaults to zero. A separate action-level `index` sets final sibling order. References cannot read other result fields, access another batch, or use a layout or rename action as a source. Forward references and repeated targets within an action fail validation.

```json
{
  "contextId": "<plugin.batchContextId from bridge status>",
  "pageId": "<plugin.pageId from bridge status>",
  "steps": [
    {"id": "draft", "action": "createFrame", "input": {"name": "Button", "width": 120, "height": 44}},
    {"id": "master", "action": "createComponents", "input": {"nodeIds": [{"from": "draft"}]}},
    {"id": "instance", "action": "createComponentInstance", "input": {"componentId": {"from": "master"}, "x": 300}}
  ]
}
```

The server checks action shapes, supported references and limits before dispatch (24 steps, 48 direct node writes, 64 KiB of step metadata including paths). Each handler checks actual canvas state when its turn arrives. Specify an explicit layout target and an `expectedName` for every rename. Use `variantProperties` for variants. In `componentProperties`, use exact exposed keys and literal component IDs on the confirmed page for instance swaps. Library imports by key require a separate call.

The first failure stops the batch. Read `completed`, `failed` and `unattempted`. Inspect `createdNodeIds`, `mutatedNodeIds` and `uncertainNodeIds` on the failed step. An `undoWarning` means Figma could not confirm the undo boundary. Completed edits remain. A timeout, disconnect or inconsistent reply after dispatch leaves the outcome unknown. Recheck the same page and retry only work confirmed missing.

### Constrain an overlay in a batch

With `ordered-batch-v1` and `constraints-v1` on both sides, these steps target the layer created by `ring` inside a verified auto-layout component. Use them only when taking the overlay out of flow is intended. Verify the resulting offsets separately.

```json
[
  {"id":"ring","action":"createFrame","input":{"parentId":"4:1","name":"Focus ring","width":128,"height":48,"noFill":true,"strokeColor":"#3161FF","strokeWeight":2}},
  {"id":"position","action":"setLayout","input":{"nodeId":{"from":"ring"},"layoutPositioning":"ABSOLUTE"}},
  {"id":"pin","action":"setConstraints","input":{"nodeId":{"from":"ring","index":0},"horizontal":"STRETCH","vertical":"STRETCH"}}
]
```

`setConstraints` accepts a literal ID or a reference to a created layer, counts as one direct write and creates no referenceable output. The full step result includes the resolved `nodeId`, `previous`, `value` and `mutatedNodeIds`. In summary mode retain the creation step's IDs for verification. A rejected step stops the batch and leaves earlier completed edits in place.

### Import and convert an asset group

Check that the MCP tool schema, bridge owner and connected plugin support the new options. Both capability lists in `figma_bridge_status` must include `ordered-batch-v2`. If either side only supports v1, use `figma_import_svg_files` followed by `figma_create_components`. Never retry a dispatched batch through the fallback until its outcome is known.

```json
{
  "contextId": "<plugin.batchContextId>",
  "pageId": "<plugin.pageId>",
  "detail": "summary",
  "includeIds": ["masters"],
  "steps": [
    {"id": "art", "action": "importSvgFiles", "input": {"files": [
      {"path": "/assets/sun.svg", "width": 24, "x": 0, "y": 0},
      {"path": "/assets/moon.svg", "width": 24, "x": 40, "y": 0}
    ]}},
    {"id": "masters", "action": "createComponents", "input": {
      "nodeIds": {"allFrom": "art"},
      "names": ["Icon/Sun", "Icon/Moon"],
      "descriptions": ["Daylight", "Night mode"]
    }}
  ]
}
```

Use absolute paths to trusted SVGs. The MCP reads and screens the whole group before dispatch. Screening is best effort. Only the markup and placement fields reach Figma. The optional shared `parentId` goes beside `files` and must resolve to an ordinary frame outside components and instances. Omit it for the current page. Auto Layout controls positioning in a layout parent.

One group of up to 100 SVGs (2 MiB each, 24 MiB total) and one conversion of that group have separate limits from the 48 direct writes. Both count toward 24 steps. Broadening past 12 steps or 32 direct writes requires ordered-batch-v3 on the bridge owner and Figma plugin. Individual direct actions still allow up to 12 targets. `allFrom` consumes an entire earlier, unmodified import once. Names and descriptions follow file order. Refer to the resulting components with `{"from":"masters","index":1}`. Conversion can retire the original frame IDs. For example, combine two suitably named components as variants and place a linked instance using its set.

### Update linked instances

After confirming the instance and its main, use a `setInstanceProperties` step. Replace the example IDs and keys with the values read from the target page.

```json
{"id": "label", "action": "setInstanceProperties", "input": {"items": [
  {"nodeId": "1:2", "expectedComponentId": "1:1", "properties": {"Label#1:1": "Transfer", "Show#1:2": false}}
]}}
```

Use up to 12 items. An instance can also come from a preceding `createComponentInstance` step. Supply `expectedComponentId` to guard the exact main component, including the specific variant when applicable. The batch requires exact exposed TEXT, BOOLEAN or INSTANCE_SWAP keys and local swap targets on the confirmed page. For a linked library main or one on another page, check [extended actions](#extended-ordered-actions). Use the standalone instance tool for variant changes.

### Read results and recover

By default, each completed step returns its created and mutated IDs. Set `detail` to `summary` to get counts on success. Use `includeIds` to retain IDs from selected steps for placement or a targeted read such as `figma_get_component_keys`. Never replay a successful batch to request more detail.

The new import, group conversion and override steps report `verifiedCount` after checking their native fields at that step. Checks cover import names, parent and bounds, local component identity and requested metadata, or the instance main and requested values. Check visual appearance separately when it matters. Later steps may change earlier results. Failures and undo warnings always keep the full ID lists. The batch has no rollback guarantee.

## Layer order

Check for `layer-index-v1` in both capability lists and `index` in the calling tool's schema. Older callers may discard unknown fields. Pass an integer final child position to `figma_move_resize_reparent`, `figma_duplicate_node`, `figma_create_component_instance`, `figma_create_frame`, `figma_create_rectangle`, `figma_create_ellipse`, `figma_create_text`, `figma_import_svg` or `figma_place_local_image`. Position 0 is the back. With N existing children the last position is N−1 for a reorder and N for insertion, duplication or a move from another parent. Omission preserves normal placement and duplicate offsets. For a move or copy, omit `parentId` to keep the parent or pass the confirmed page ID to move to the page.

Check the resulting parent and geometry. [Figma insertion](https://developers.figma.com/docs/plugins/api/properties/nodes-insertchild/) can reflow auto layout. The plugin checks the final slot, rejects invalid ranges before creation or mutation, and protects instance descendants, cycles and incompatible containers. Figma can still reject native changes. Inspect the ID before retrying. Local images use the native [Figma base64 decoder](https://developers.figma.com/docs/plugins/api/figma/) where available. Grouped SVG imports and composed trees have their own ordering and verification. Section creation is top-level and conversion preserves existing placement. These operations have no index option. Reorder a supported individual layer afterwards.

### Scratch check for layer order

In a disposable Design file with the intended development build, confirm one plugin and both capabilities. Make two frames with free positioning. In the first, overlap A, B and C back to front. Move A to index 2, then 0, then 1 without a parent argument. Expect B/C/A, A/B/C, B/A/C. Check the Layers panel in reverse and compare IDs, bounds and visible overlap. Copy A to index 0 and place a linked instance at the last index. Move B into the empty second frame at 0. Try 1 on B there with an x change, and try inserting inside an instance child. Confirm rejection with no x change or new layer. Repeat in auto layout and inspect reflow. Undo only the scratch changes.

## Smaller reads and results

With `compact-nodes-v1` on both sides, use `figma_query_page_nodes` with `detail:"summary"` for id, name, type, parentId, bounds and visible. An explicit `fields` array replaces that list. You can also ask for text, fills, strokes, boundVariableIds and mainComponentId. Each projected paint keeps its own `boundVariables` (including color alias IDs). Check gradient stops too. Mixed paints report "mixed". A node-wide list of IDs cannot establish which paint is bound.

- For one known layer, use `{"nodeIds":["1:2"],"fields":["fills","boundVariableIds"]}` with the verified ID. Exact inspection keeps id, type, order and requested collection modes. Omit projection options for the original constraints, exposure, variant and interaction evidence.
- For an inventory use `{"selector":"FRAME > TEXT","countOnly":true}`. This counts every flat match regardless of limit. Omit fields, detail, hierarchy and nodeIds. A normal flat count still describes the returned slice.
- A flat scan stops at the requested result limit or rejects after 20,000 visits, depth 128 or 100,000 selector checks. Hierarchy limits roots separately and rejects above 2,000 returned nodes. Plugin and MCP reads reject above 1 MiB. Reduce fields, limit or maxDepth. Use exact IDs if a scan exceeds budget. A failed count is unknown.
- With `read-properties-v1` use `figma_component_properties` with `nodeId` and `readOnly:true` alone. It reports the owner ID and actual definitions, including a variant's set, without selection, edits or undo.
- With `compact-writes-v1` pass `detail:"summary"` to standalone `figma_set_instance_properties` or `figma_create_components`. Successful calls retain every updated or created ID in input order. Omit detail for per-item results. After failure, inspect requested IDs, any replacement IDs and uncertain targets before retrying.

## Replace vector shapes in place

Use `figma_replace_vector_shapes` for approved edits to existing local artwork. This standalone tool writes geometry on the original VECTOR. It never replaces the layer, detaches an instance or reapplies an override. Editing a main can affect placements throughout the file. Record the affected instance and child IDs, main links, bounds, constraints, fill aliases and overrides before changing it.

Confirm one Design plugin, the intended file and current page with `figma_bridge_status`. Check the tool schema, matching client, owner and plugin versions and `vector-replacement-v1` in **both** capability lists. Copy `plugin.batchContextId` and `plugin.pageId` from that status. Refresh both after a reconnect. Substitute verified IDs and absolute paths in this example.

```json
{
  "contextId": "efe3ff54-eb40-406d-aeee-de719010c181",
  "pageId": "0:1",
  "items": [
    {"nodeId": "4:2", "expectedName": "Mark", "path": "/assets/triangle.svg"},
    {"nodeId": "5:2", "path": "/assets/wide.svg", "bounds": "intrinsic"},
    {"nodeId": "6:2", "path": "/assets/stroke.svg", "outlineStroke": true, "bounds": "intrinsic"}
  ]
}
```

### Supported vectors and sizes

- Supply 1–12 distinct vector IDs on this page. Use the optional exact `expectedName` guard. Choose visible, unlocked, free-positioned vectors with one closed contour, one solid fill (including a colour variable), no stroke, no mask, no corner treatment and no width or height binding. Local main and variant children are eligible. Ancestors must be local frames, components, component sets or sections. In auto layout the target must already be absolute. Instance descendants, library mains, groups, Boolean operations and slots are excluded.
- Use trusted local UTF-8 `.svg` files only. Both the supplied and resolved paths must end in `.svg`. The existing screening and limits apply (2 MiB each, 24 MiB total). Only screened markup reaches Figma. Screening is best effort. Supply a plain `<svg>` with one direct `<path>`, a single contour and no transforms, CSS, references, masks or other elements. Use dimensions in px or a `viewBox` with matching dimensions if both are present. Keep each dimension at most 10,000 px, absolute coordinate values at most 100,000 and paths within 10,000 points.
- Use one closed fill with no stroke, or explicitly set `outlineStroke:true` for one solid stroke with `fill="none"`. Use three- or six-digit hex colours, black, white or currentColor. Figma outlines only the temporary input. A compound outline, multiple paths or a mixed fill and stroke fails preflight. The original layer supplies all paint.
- Only translations are supported. The tool discards SVG canvas padding and the temporary vector's offset. It anchors the tight geometry at the target's existing parent-relative x/y. It never scales, stretches or centres it. Default `bounds:"match"` requires both dimensions to agree within 0.001 px. Explicit `bounds:"intrinsic"` allows the tight artwork size to change, including after outlining. Check clearance and clipping. Equal-size fills and outlines use `vectorPaths`. Different-size fills use `setVectorNetworkAsync` with geometry alone. Exact matches skip the original write.

[Figma can adjust vector bounds as vertices change](https://developers.figma.com/docs/plugins/api/VectorNode/). The plugin preflights every target, imports and rehearses each change on temporary artwork, and verifies removal by ID before the first original write. It rechecks the session, page and snapshots, then writes in order and reads back geometry, bounds, ID, parent, name, constraints, paints, styles and bindings. Each `completed` entry includes the ID, method, outline flag and before/after bounds. These checks cover the targets. Verify propagation and placed colours separately.

**Recovery.** A preflight or import failure leaves the original setters uncalled for the affected and remaining items. Inspect `failed.nodeId`, `phase` and `error`, including `uncertainTemporaryNodeIds` for unconfirmed removal or unexplained creations. A setter can throw after changing a vector. Earlier verified entries remain in `completed`, the attempted ID goes in `uncertainNodeIds`, and `unattemptedNodeIds` lists targets still awaiting a write or no-op check. There is no rollback. Keep any `undoWarning`. On a lost or inconsistent response inspect every requested ID and check the page for leftover artwork before retrying only confirmed missing changes.

### Desktop evidence and remaining acceptance

A separate native experiment in a disposable private draft passed three cases on three mains. A same-size triangle used `vectorPaths`, a 55×30 triangle used `setVectorNetworkAsync`, and a temporary outlined stroke used `vectorPaths`. Each original and both placed children retained IDs, names, constraints and fills as geometry changed. The inherited variable colour and explicit red override survived closing and reopening the entire draft in all three cases. The actual 1.3.0 MCP command also passed three native Desktop replacements and a compound-path refusal on a disposable page: all nine vector IDs, paints, aliases and constraints survived with no temporary nodes left. Rendered pixels confirmed transparent corners and retained override colours; updating the variable changed inherited paint only. One native undo restored both rendered PNGs byte-for-byte, with all nine vector records and the 18-node page count unchanged. The command-specific full cloud-sync/reopen check remains outstanding. Other shapes and override combinations remain unproven.

### Manual vector test

1. Run `node test/support/vector-fixtures.mjs --scratch` in this checkout. It writes five small SVGs to a fresh temporary directory and prints an MCP template. Use a **new disposable private Design draft** with an authorised development build. Check status as above.
2. Make three separate 80×80 local mains. In each, use the VECTOR from `square.svg` as a direct child named Mark at (10,10), 40×40, MIN/MIN. Bind its solid fill to a local blue variable. Place two instances per main. Keep one inherited and override the other child's fill to red. Record all nine vector IDs, the six main links, names, constraints, aliases, positions, bounds, appearance and page contents.
3. Substitute the main **child** IDs in the template. Try the second item without `bounds` and expect a size rejection. With the original template, substitute `multiple.svg` for the last file and expect rejection. Confirm no original changes or leftover imports. Also try targeting an instance child and expect refusal.
4. Call the printed three-item request with fresh context. Expect three verified results in order, two triangles and a filled outline. Check exact x/y, sizes, all nine appearances and IDs, aliases, constraints, main links and overrides. Check for stray frames, vectors or outlines. Close and reopen the draft and compare again. Change the blue variable and confirm only inherited colours follow. On a fresh scratch copy check one undo restores the original geometry without debris. Record any discrepancy and stop before wider use.

## Extended ordered actions

Check both capability lists. Use `ordered-batch-v1` for basic steps, v2 for summaries, grouped import or placed overrides, v3 for more than 12 steps or 32 writes. Maximums remain 24 steps, 48 direct writes, 12 targets per direct action and 64 KiB of step metadata. A binding consumes one direct write even when several fields target one layer.

With `ordered-batch-edits-v1`, add `moveResizeReparent`, `duplicateNode` and `bindVariables`. Use their standalone fields inside `input`. An action-level `index` on moves, duplication, frame creation or instance creation also needs `layer-index-v1`. Only a creation, including a duplicate, produces a referenceable node. Use the original reference after moving it. Bind different fields or paint indices once each and check `verifiedCount`. Use literal local variable IDs.

When placing from a verified local main or set on another page of this file, or editing a linked library instance, set top-level `requireExtendedActions:true`. This checks both sides before dispatch, including for steps whose IDs alone cannot distinguish those cases. Current builds negotiate this support automatically when available. Without it, older pairs retain their page-local checks and may stop at the affected step. A library main is read only through the placed instance. No key imports, changes to other pages, arbitrary scripts, page switching or deletion.

### Scratch check for batch moves

Use the layer-order fixture above. Confirm the current context and page, replace all placeholders with returned IDs, and use a local BOOLEAN variable set to true. Inspect A's original parent and the empty destination.

```json
{
  "contextId": "<fresh batchContextId>",
  "pageId": "<active page>",
  "steps": [
    {"id":"copy","action":"duplicateNode","input":{"nodeId":"<A>","index":0}},
    {"id":"move","action":"moveResizeReparent","input":{"nodeId":{"from":"copy"},"parentId":"<destination>","index":0,"x":8,"y":8}},
    {"id":"bind","action":"bindVariables","input":{"bindings":[{"nodeId":{"from":"copy"},"field":"visible","variableId":"<local boolean>"}]}}
  ]
}
```

Compare the copy ID with both mutated IDs, re-read its parent, geometry and bound variable, and check sibling order in Desktop. Confirm the original is unchanged. Undo on scratch, then try an out-of-range move. Expect the first copy to remain, the failed move to identify its target and the binding to be unattempted. Inspect before cleanup. Separately place from a local component on another page, then edit a pre-existing linked library instance with its exact main guard. Check linkage, overrides, untouched siblings and active page.

## Structural previews and warnings

Check `structure-warnings-v1` on both sides. Run the read-only `figma_preview_structure` before a risky edit. Supply `action:"combineAsVariants"` and `componentIds`, `action:"moveResizeReparent"` with `nodeId` and destination `parentId`, or `action:"duplicateNode"` with `nodeId` and optional `parentId`.

- Combining may reset non-overridden placed text. Moving out of a main may discard overrides. The bridge uses [native instance lookup](https://developers.figma.com/docs/plugins/api/ComponentNode/) on up to 12 relevant mains. Each native call returns its whole instance array. The bridge samples at most 12 IDs total and does no page-wide search for placements. `observedInstanceCount` counts placements found, never confirmed losses. `incomplete` flags skipped or failed lookups. `samplePartial` also flags a shortened list. Record relevant text and overrides before editing and compare afterwards.
- The write rechecks risk and stops before that action for any possible impact or incomplete coverage. Only pass `acceptLossRisk:true` to that action when that risk is in scope. A stopped batch retains earlier edits. Review IDs before resuming. Acknowledged warnings keep full batch results even under summary.
- For a variant duplicated inside its set, preview `propertyKeys`. The plugin snapshots up to 500 descendants, 40 levels and 100 linked layers, excluding internals of nested instances. It restores dropped references on matching cloned layers and verifies exact keys. If verification fails, it reports unretained keys and attempts to remove only the new copy. An oversized source stops before cloning.

Desktop check on scratch only. Create a set with linked label, visibility and instance-swap properties. Duplicate one variant and toggle all three on a placed copy. Separately place both inherited and overridden text instances of two standalone mains. Preview combining, then moving a child out of a main. Check the sample against the actual placements. Verify an unacknowledged stop, then compare each instance before and after any authorised scratch edit. Native losses or retention must be observed separately.

## Connection recovery

With `reconnect-diagnostics-v1` the owner and plugin exchange a bounded error summary only for a reconnect. The original command error and the delivery error go to the matching pending request. A same-client reconnect rotates the session and batch context. A different client takes ownership and the displaced plugin stops. The old context cannot authorise another batch. An older plugin may have no diagnostic to send and an older owner may still describe any reconnect as a replacement.

`figma_bridge_status` shows up to eight `bridge.recentReconnects` from the last five minutes, with time and phase only. Two or more produce an instability warning. Pause new writes, confirm one connection and the intended page, then refresh IDs, guards and batch context. The history is local to the owner process.

- A queued command removed before dispatch was never sent.
- A success received by the owner is acknowledged. Use its returned IDs and verify the intended change. A lost acknowledgement back to the plugin does not justify repeating a successful edit.
- A dispatched command without an acknowledged result has an unknown outcome, even if there is an error report. Read back the affected IDs. For tracked compositions check `figma_operation_status` with the existing operation ID. Resume only missing work. No automatic replay occurs.
