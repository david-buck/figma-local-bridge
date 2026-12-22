---
name: figma-local-workflow
description: Use the local figma_local MCP bridge to inspect, analyse, edit, copy-sync, re-layout, compose, archive, style, use design-system components and confirmed user preferences, read or write review comments, add approved images to, or export the Figma Design file currently open in Figma Desktop. Trigger for requests to review artboards, spreads or comments, sync copy with an external source, read or revise copy, inspect or replace layouts, use linked components/styles/tokens, audit text overflow, export frame PNGs, or make controlled canvas changes through the Local MCP Bridge plugin.
---

# Local Figma workflow

Use an inspect-first sequence. Do not begin by querying arbitrary page nodes or editing the current selection.

## Required sequence

1. Call `figma_bridge_status`. Continue only when exactly one plugin is connected, and use its reported page name to confirm the expected Figma context.
2. Call `figma_get_user_preferences` before choosing components, styles, tokens, typography, layout conventions, or copy patterns. Treat only returned confirmed preferences as durable user guidance.
3. When review feedback is relevant, call `figma_comment_status`, then `figma_list_comments` before editing. Comment access is optional; if it is unavailable, report the missing REST setup without blocking unrelated canvas work.
4. Call `figma_list_design_system_assets`, then `figma_list_artboards`. Discover verified component/style/token candidates and stable artboard IDs; never guess IDs or recreate an appropriate available component. If the relevant artboard is absent, call `figma_list_pages`, navigate with `figma_navigate_to_page`, then repeat discovery.
5. Identify the relevant artboard or page pair:
   - Call `figma_read_frame_content` with `detail: summary` for one artboard.
   - Call `figma_read_spread_content` with `detail: summary` for a spread, passing `nodeIds` in the order returned by `figma_list_artboards`.
   - Request `detail: full` only when hierarchy or hidden variants are needed.
6. For routine copy-only work, use the structured read and `figma_audit_text_overflow`; do not export or screenshot by default. Export or screenshot only when layout, imagery, geometry or uncertain wrapping needs visual judgement.
7. Analyse copy and layout before proposing or making changes. Call `figma_audit_text_overflow` when text fit, truncation, clipping, or typography may matter.
8. Only then edit identified nodes. Prefer the narrowest appropriate mutation tool and preserve unrelated content.
9. Verify after editing:
   - Re-read affected frame or spread content.
   - Re-run the overflow audit when text or dimensions changed.
   - Capture a screenshot only for uncertain wraps, adjacency or visual hierarchy; export a PNG only for a full-page/layout review, imagery or retained comparison.

## Fast review path

After artboard discovery, use `figma_prepare_review` only for a visual page/spread review. It reads the copy and optionally audits overflow in one plugin operation, then writes the PNG exports locally without leaving document edits. For copy reconciliation, prefer `figma_read_copy` and overflow auditing so routine work does not consume image tokens.

## Review comments

Comments use Figma's REST API rather than the live plugin connection. Canvas tools remain token-free; `figma_comment_status` reports whether the optional token and file key are configured without revealing the token.

- If comment access is unavailable, direct the user to **Figma API access** in the connected plugin. Never ask them to paste a token into chat or an MCP tool call. The plugin can save it to secure OS storage and verify read access; write access is verified only by an intentional comment write.

- List comments before editing when the user refers to review feedback. Preserve returned comment IDs, parent IDs, author, resolved state, node/canvas position and timestamps as source data.
- Post a root comment only at a verified frame ID or explicit canvas coordinates. Reply using the identified root comment ID; do not invent a thread relationship.
- The API does not offer edit or resolve operations through this bridge. Never claim a comment was edited or resolved. Post a correction/reply or ask the user to resolve it in Figma.
- Delete only a comment the user explicitly identifies, and pass the deletion confirmation guard. Deletion is permanent.
- Re-list comments after a write when verification matters. Treat a successful REST response as comment verification; it does not prove a canvas edit.

## Layout responsibility and evidence cost

Use the bridge for deterministic mechanics: frame geometry, hierarchy, components, named styles, text bounds, overflow, alignment and mutations. Use this skill for editorial hierarchy, page purpose, content density, print-reading judgement and deciding when an image review is worth its cost.

Use Figma sections to organise a working board, exploration or reference area. Reserve frames for actual design surfaces, reusable layout containers, clipping regions or content that needs its own coordinate system; do not wrap a board in an otherwise empty frame just for organisation.

Reference boards and new canvas areas must use native Figma structure: create a `SECTION` with `figma_create_section`, then place native frames, components and editable text inside it. Never use an imported SVG group as a board, panel system, UI layout, or editable label. Reserve `figma_import_svg` for approved logos, icons and isolated vector artwork.

### Build editable components

For new component definitions, nested controls or variant planning, read [Choosing a Figma component model](references/component-model.md). Reuse a verified main first; use variants for distinct design or prototype states, text/Boolean/swap properties for supported local overrides, and variable modes for proven shared inheritance.

In `figma_bridge_status`, check that the MCP owner and Figma development plugin report matching versions and both advertise `design-system-v1`. If `mcpProcess.role` is `proxy`, another client can still own the port after a restart. Check [the listener PID and parent](../../docs/reference.md#identify-the-bridge-owner-on-macos) and resolve any mismatch warnings. Verify instances in Figma before describing them as linked components.

For these standalone edits and read-only `figma_query_page_nodes` checks with exact `nodeIds`, confirm `design-system-v2` on both sides. See the [Desktop retest](../../docs/reference.md#desktop-retest-on-a-scratch-page).

- With `figma_set_variable_mode`, check parent and child with `collectionId`. Confirm switching only with two distinct modes, a visible bound fill and separate explicit and resolved IDs. A single mode leaves switching unverified.
- `figma_set_instance_exposure` verifies the definition flag. Its list belongs to the edited layer. Query a placed instance of the containing component, then follow actual `exposedInstances` IDs and verify `mainComponentId` and `propertyKeys` at each level.
- After an uncertain `figma_add_variant_interactions` result, query the source variant. Inspect `interactions` for the destinations, duplicates and conflicts. Add only missing connections and verify hover and press reversion in Present.

1. Inspect existing components, variables and styles first. On an approved scratch page or duplicate, create only the missing tokens, text/paint/effect styles and auto-layout frames. Use semantic aliases for shared values. Bind them with `figma_bind_variables`.
2. Convert sibling frames or groups with `figma_create_components`. Avoid targets inside components, sets or instances. For variants, give each sibling the same property names and a unique combination such as `Size=Small, State=Default`. Combine them with `figma_combine_as_variants`. Add TEXT, BOOLEAN or INSTANCE_SWAP properties with `figma_component_properties` and link each property to the actual layers in every relevant variant.
3. Insert a real instance using the set ID and `variantProperties`. Use the exposed keys from Figma, including their suffixes, for `figma_set_instance_properties`. Verify linkage, try a long label and a boolean override, switch variants and back, and inspect the returned `componentProperties` for the same instance ID. Check visual bounds and any remaining uncertainty in Figma.
4. Conversion can replace frame IDs. Chain with the returned `createdNodeIds` in input order or use `{"from":"convert","index":0}` for the first output of a `createComponents` step named `convert`. Conversion and combining variants can already have changed the document when Figma reports an error. Inspect the returned IDs and retry only missing work. Do not delete or reconvert originals to simulate rollback.

For intentional token edits, match the IDs, names, types and `collectionId` in `figma_list_design_system_assets` → `variables.local` to `variables.localCollections` and its `modes`. Check the values in `figma_list_page_tokens` → `variables[].valuesByMode` using those mode IDs. When the collection name, variable name and type match, `figma_create_variables` keeps the variable ID. Supply only the mode values or same-type aliases you want to change. Omitted modes retain their values. Leave `scopes` and `description` out unless those should change too. A misspelled collection, variable or declared mode name can create a new entry. Recheck the ID and values after editing.

Use `figma_get_component_keys` when configuring preferred swaps; use `noFill` for intentionally unfilled shapes. Import approved, trusted local SVG artwork by exact absolute path (`figma_import_svg_files` or `figma_import_svg`); the bridge screens common unsupported content but is not an SVG sandbox. Never send an entire document or an unrelated file.

Before creating or restructuring a complex component, [model its property contract](references/component-model.md#model-properties-for-complex-components): separate inherited tokens, independent overrides, nested parts and mutually exclusive choices; verify the allowed combinations on placed instances.

### Resize reusable overlays

For a focus ring, inset border, badge or other overlay, identify the layer and its containing frame or component. Confirm `constraints-v1` on both owner and plugin in `figma_bridge_status`. With `design-system-v2`, use `figma_query_page_nodes` with exact `nodeIds` to check `constraints` and `layoutPositioning` where supported. A top-level layer has no containing frame. For groups or Boolean operations, inspect the individual children.

1. In auto layout, only take a layer out of flow when intended. Explicitly use `figma_set_layout` with `layoutPositioning:"ABSOLUTE"` first and recheck bounds. This change can move the child and resize its parent. Set any intended size or offsets separately.
2. Give `figma_set_constraints` exactly `nodeId`, `horizontal` and `vertical`. Choose `MIN`, `CENTER`, `MAX`, `STRETCH` or `SCALE` per axis. To keep all four offsets of a focus ring, use `{"nodeId":"4:2","horizontal":"STRETCH","vertical":"STRETCH"}` with the actual layer ID. For a top-right badge, use `MAX` and `MIN`.
3. Compare `previous` and the verified `value`. A matching pair needs no write. Re-read the ID before retrying an uncertain edit. On an approved scratch instance, vary width and height, toggle optional overlays, and check offsets, clipping and sibling spacing. A visual ring alone provides no keyboard focus behaviour.

In a batch, `setConstraints` needs the same capability and accepts a literal ID or a reference such as `{"from":"ring","index":0}`. Reference the creation step for both `setLayout` and `setConstraints`. See the [ordered overlay example](../../docs/reference.md#constrain-an-overlay-in-a-batch).

### Group native actions in one call

Use `figma_run_batch` when several small, known-safe edits depend on one another. Read `figma_bridge_status` first; copy its `plugin.batchContextId` to `contextId` and confirmed `plugin.pageId` to `pageId`. Both the bridge and plugin need the `ordered-batch-v1` capability. A reconnect requires a new status read.

Use `{id, action, input}` for each step. Give it a unique ID and nest its arguments in `input`. In a target or parent field, use an existing page-local ID or `{"from":"earlierStep","index":0}` for the first node created by a compatible earlier step in this call. For example, `createFrame → createComponents → createComponentInstance` creates a linked instance. You can also apply `setLayout` to an explicit node, use `renameNodes` with `expectedName` or group sibling components with `combineAsVariants`. Select variants with `variantProperties`. Instance overrides require exact exposed keys and swaps require literal local component IDs on this page. With ordered-batch-v3 on the owner and plugin, use up to 24 ordered steps and 48 direct node writes (12 targets per direct action). Older versions allow 12 steps and 32 writes. Group dependent edits and keep exact recovery IDs rather than splitting at every step. No document switches, custom code, library imports or deletion.

When both capability lists include `ordered-batch-v2`, prefer `detail:"summary"` and set `includeIds` to the step IDs needed next. Import one trusted SVG group (up to 100 files, 2 MiB each, 24 MiB total) with `importSvgFiles`, then use `createComponents` with `nodeIds:{"allFrom":"art"}` for import step `art` and ordered names and descriptions. This group has a separate write limit. Use `setInstanceProperties` with exact exposed keys and `expectedComponentId` for a known local main. Check `verifiedCount` on these steps. Inspect only missing evidence, such as visual fidelity or specific component keys. Never replay writes to get IDs.

#### Pack the work, not the prompt

- Start with the requested result, the confirmed page and targets, what must stay untouched, and the minimum evidence you need back. Read targets and exact property keys once. Do not send a separate call per item or copy the same plan into multiple prompts.
- Use one list for edits that share a native action. For example, put up to 12 guarded instance updates in one `setInstanceProperties` step, not 12 steps. This saves steps, not direct writes: budget both (and the 64 KiB step-metadata cap). Use the operation’s actual limit, not a guessed limit based on batch size.
- For a new icon or flag library, use a trusted file manifest in input order: path, placement, component name and search description. Map that list to one `importSvgFiles` step and one `createComponents` step using `allFrom`. Sixty flags can fit in those two steps when within the SVG and metadata limits; do not embed 60 SVG strings or model each import and conversion separately.
- For dependent edits, use short step IDs and `from` references instead of reading the page between steps. Ask for compact results and retain IDs for the final outputs and anything needed for the next call. Use a targeted readback or one representative visual check, not a full page export.
- If the task still exceeds a limit or is slow in practice, split at a verified boundary, such as a completed component family. Run writes to the same page in series. On interruption, resume only confirmed missing items; grouping is not an automatic retry, deduplication or rollback guarantee.

If it stops, use `completed`, `failed` and `unattempted` to recover. Earlier writes remain and the failed action may have partially applied. Inspect the same page, including `failed.uncertainNodeIds`, before retrying only what's missing. A timeout, disconnect or inconsistent reply after dispatch leaves the outcome unknown. An `undoWarning` means Figma could not confirm the undo boundary. Keep the reported IDs in either case.

Do not ask image output to prove routine text updates. Treat text bounds, re-read copy and overflow results as sufficient unless a change may alter adjacent elements, column balance, image relationship or hierarchy. Prefer one targeted screenshot over a PNG export when a visual check is necessary.

## Design-system preferences and tie-breaks

Treat the bridge preference store as explicit per-user memory, not automatic learning.

- Query it with `figma_get_user_preferences`. The user may ask in natural language what is known, why a choice is preferred, or which scope it applies to; answer from the returned records.
- Prefer assets in this order: a confirmed scoped user choice; an appropriate linked-system component already used in the file; another verified component instance; a named style or bound variable; a verified source-node style; raw construction only when none applies.
- Use `figma_create_component_instance` for a verified component ID/key and `figma_apply_design_style` for a verified style ID/key. Preserve component linkage and variables instead of detaching or copying raw values.
- When two or more systems or assets remain equally plausible, call `figma_resolve_design_choice`. If it returns `needsClarification: true`, make no edit and ask the returned question with a concise candidate list. Never settle the tie from visual similarity, current selection, or library order.
- After the user answers a tie, use that choice for the current task. Offer to save it with an appropriate project, document-type, or context scope; do not save unless the user explicitly confirms.
- Create or update a record with `figma_set_user_preference` only from explicit user guidance. Read first and pass `expectedRevision`. Use the same revision guard for delete or revert operations.
- Do not convert a one-off canvas choice into an ongoing preference. Do not silently infer taste from existing documents, generated layouts, or repeated tool calls.
- A linked library must already be enabled by the user in the Figma file. If an expected library is unavailable, explain that boundary rather than approximating its assets.

## Delegation and model choice

- Do quick lookups, short diffs and known batches directly. Delegate only independent work large enough for parallelism to save time after briefing, retries and review. Keep dependent steps together. If subagents are unavailable, do the work directly.
- Use the client's subagent tool when available and authorised. For each packet, select the fastest, lowest-cost available model or effort that can do it reliably. Use lighter agents for mechanical read-only work (copy diffs, asset inventories or metadata checks). Keep ambiguous decisions, linked edits and recovery with the lead; escalate if evidence is missing or a result fails verification. Don't hard-code a model name.
- Brief each helper with the goal, approved scope, authoritative source, protected content, a compact snapshot with stable IDs, and acceptance checks. Ask for only changed IDs, exact current and proposed values, the evidence, and unresolved conflicts. No bridge calls, canvas edits or final sign-off.
- The lead checks proposals against the source and fresh target IDs, resolves overlaps, and is the only live writer. Apply serial batches with stale guards and verify the result, including linkage, overrides, fit and untouched neighbours where relevant. Re-read before retrying a failed write.

## External copy-sync recipe

Use this flow only after the user identifies which source is authoritative and the intended sync direction:

1. Confirm the bridge/page and list artboards. Identify the exact target frame IDs.
2. Call `figma_read_copy` with those frame IDs and `includeHidden: false`. Use its text IDs and copy as the Figma side of the diff; do not request full hierarchy unless the compact result is ambiguous.
3. Fetch the latest external source, then diff it against the visible Figma text IDs in the user-requested direction. Omit unchanged nodes and preserve source-specific metadata that the user did not ask to replace.
4. Re-fetch or stop on a source conflict. Never overwrite a newer external or Figma change blindly.
5. Preserve `expectedText` from the compact Figma read for every proposed Figma update. Keep hidden text excluded unless the source explicitly targets a hidden variant.
6. For a small, known-safe Figma batch, call `figma_apply_copy_updates`. For longer copy, several frames or a bridge that has been slow, use serial `figma_update_text` calls instead.
7. Audit and inspect after layout-affecting Figma edits. Use a re-read and overflow audit for routine copy-only edits; use a screenshot for uncertain wraps and a PNG export for layout, imagery, full-page review or retained comparison.
8. Re-read compact copy when an `expectedText` guard fails or verification is incomplete. Never overwrite a concurrent edit from stale source data.

### Timeout recovery

For a tracked composition, keep its operation ID and call `figma_operation_status` after interruption or caller timeout. If it is queued or running, wait; if it succeeded, use the returned result; if it failed, diagnose that error. Reuse the same operation ID to resume the request and never start a duplicate while its outcome remains available or unknown.

Recovery IDs are also included in composition error responses. If status reports no operation for that ID, inspect the affected document before starting again; a restarted bridge may have lost its in-memory history. An unknown outcome always requires inspection, not a new blind composition.

For an untracked mutation batch, do not retry immediately. Reconnect the plugin if needed, then re-read the affected visible text and determine which updates landed. Apply only the remaining changes with fresh `expectedText` guards. Do not create an alternate frame, hide the old one or issue a second blind batch to recover.

## Native creation fallback

If this chat has no usable composition tool but exposes the needed local native creation tools, continue with small, serial batches. This is a fallback for missing tools, not for a timed-out or failed composition whose outcome is uncertain.

1. Follow the inspect-first sequence. Collision-check the planned placement, then create the intended section or root frame. Use the returned parent ID for each child.
2. Build one logical frame or group of elements at a time with `figma_create_frame`, `figma_create_text`, and other exposed native creation tools. Record each returned ID against the planned element, and check its parent, type and bounds before dependent writes. Leave existing content intact.
3. If a response is blank, a call times out, or placement differs from the plan, pause dependent writes. Inspect the target parent and its children to establish what landed. Reuse verified nodes and resume only work confirmed missing. If the outcome remains uncertain, stop that batch and report its verified IDs and the blocker.
4. Re-read the completed frames, audit text overflow, check sibling collisions, and inspect a screenshot or export for layout. Preserve any predecessor until the replacement passes those checks, including visual confirmation of required images. Archive only explicitly identified siblings within the authorized scope.

If the needed creation or verification tools or a verified connection are missing, report the exact blocker. Do not bypass the local MCP with raw bridge calls or use SVG as a layout substitute.

## Re-layout a page recipe

Use this deterministic flow when replacing an existing brochure page or artboard layout:

1. Confirm the bridge/page, list artboards, read the exact target with `detail: summary`, and export its current PNG before changing anything.
2. Use `figma_list_design_system_assets` and `figma_list_page_tokens` to discover verified components, variables, styles, colours, and fonts. Prefer an appropriate component instance or named style; use `figma_copy_style_from_node` when a known source node is the clearest brand reference. Never approximate a value already present in the file.
3. Define one clearly named replacement frame. Use `figma_start_composition` for a potentially slow board, then poll `figma_operation_status`; use `figma_compose_frame` directly only when a blocking call is appropriate. Keep keys unique and declare parent elements before their children. If neither route is available, use the [native creation fallback](#native-creation-fallback).
4. Build ordered native frame/rectangle/text elements and use styled spans for mixed emphasis. With a composer, reuse an approved image via `imageSourceNodeId` and mark necessary images with `imageRequired: true`. In the fallback, use `figma_copy_image_fill` for an approved existing fill when available and verify required images visually.
5. With a composer, prefer supplying explicit previous sibling IDs in `archiveNodeIds`. The composer archives them only after text/export/image verification succeeds. If verification is incomplete, inspect `imageAudit`, preserve the previous layout, and fix the replacement before retrying or archiving separately. With the fallback, verify the replacement before any authorized archival.
6. Inspect the compact audits and local PNG returned by the composer, or run the equivalent checks with the fallback. Use a full read only when the summary lacks necessary hierarchy.
7. Re-read the replacement in summary mode and, if archived, confirm the archive name/replacement relationship. Do not delete the archived group unless the user later identifies it for permanent removal.

## Reference-board recipe

1. Call `figma_inspect_canvas_layout` without a target to read native sections and the occupied top-level canvas envelope. Figma pages are unbounded; do not mistake that envelope for a page boundary.
2. Collision-check the proposed section rectangle. Create it with `figma_create_section` only when the result is clear, or when the user explicitly accepts an intentional overlap.
3. Compose with the new section ID as `frame.parentId`; use `figma_start_composition` plus status polling when the board may be slow. If no composition route is available, use the [native creation fallback](#native-creation-fallback) under the verified section. Build panels from native frames/components and labels from editable natural-case Figma text with `textCase` styling.
4. Treat a blank response, `COMPOSITION_EMPTY_OR_INCOMPLETE`, or any other composition failure as a hard stop. Inspect and retry the native path; never switch to an SVG layout workaround.
5. Call `figma_inspect_canvas_layout` with the created node ID to verify sibling collisions. Use a targeted screenshot when adjacency or visual overlap still requires judgement.

## Working rules

- Treat artboard IDs and text-node IDs returned by read tools as the source of truth.
- Read a whole frame or spread before changing individual text nodes; surrounding copy determines meaning and fit.
- Keep spread order explicit. Do not infer left/right order from node names.
- Treat `copy` as effectively visible text. Check `allCopy`, `hiddenTextCount`, and each text item's `effectiveVisible` value when hidden variants or conditional content matter.
- Before every text creation or replacement, distinguish stored content from visual casing. Author generated headings, labels, buttons and navigation copy in natural sentence/title case, then apply `textCase` during creation or call `figma_set_text_case` for an existing layer. Never send all-caps characters merely to make text look uppercase.
- Never put UI-label copy into SVG paths or SVG text. Keep it as native, editable Figma text in natural case and use `textCase` for presentation.
- Preserve exact all-caps characters only when they are semantically meaningful, supplied by an authoritative source, or explicitly requested as character-level copy. If an existing source is ambiguous, preserve it rather than guessing the natural capitalization.
- Treat emphasis, case, decoration, line height, letter spacing, font family/style, and size as typography—not copy. Prefer verified Figma text styles, `figma_copy_style_from_node`, or styled-span options over manually altering characters or splitting text into extra layers.
- Preserve design-system linkage. Prefer `figma_create_component_instance`, `figma_apply_design_style`, and bound variables over detached copies or hand-built imitations.
- Use `figma_update_text` only for an identified text node. If the intended change is presentation-only casing, do not call it; call `figma_set_text_case` and verify that the stored characters remain unchanged. Use structural tools only after inspecting hierarchy and bounds.
- Keep batches small and inspect the results before continuing.
- For frame or layer renaming, use `figma_rename_nodes` with each node's current name as `expectedName` from the latest `figma_list_artboards` or node query; it applies nothing if any guard fails. Re-read `figma_list_artboards` afterwards to verify. If that tool is unavailable, when native Figma UI control is available, select verified IDs with `figma_set_selection` and use the native rename UI (`Cmd+R` on macOS). Inspect the full multi-layer rename preview and verify every ID-to-name mapping; rename individually when the preview is ambiguous. Re-read `figma_list_artboards` after each batch. If neither path is available, report the missing capability.
- For copy-only work, overwrite the existing visible text layers. Do not create duplicate layouts, hide existing layers, or reduce old nodes to zero opacity. Use replacement/archival only for an explicitly requested layout change, and state the result clearly.
- Prefer `figma_archive_nodes` or `figma_supersede_layout` over opacity-zero superseded layers. Archive only explicit siblings and always record the replacement when one exists.
- Prefer `figma_start_composition` plus `figma_operation_status` for a potentially slow board. Use `figma_compose_frame` for a bounded composition that is expected to finish within the blocking call, or the [native creation fallback](#native-creation-fallback) when neither composition route is available. Treat text, export, and required-image checks as completion evidence.
- Reuse an existing approved Figma image with a composed element's `imageSourceNodeId`. Mark visually necessary image areas with `imageRequired: true`; never call a board finished or archive its predecessor while `imageAudit.warningCount` is non-zero.
- Before placing a new section or top-level frame, inspect canvas bounds and collision-check the proposed rectangle. After placement, collision-check the actual node and visually inspect any uncertain adjacency; coordinate assumptions alone are not verification.
- Use `figma_place_local_image` only for an absolute local image path the user explicitly placed in scope or an HTTPS image URL the user explicitly approved. URL fetches are limited to public IP destinations, revalidated across at most five redirects, capped at 25 MB, and checked by image signature. Prefer `figma_copy_image_fill` when an approved image already exists in Figma.
- Place images at their intended final dimensions before applying custom crops. Resizing a CROP-filled node to a different aspect ratio switches it to centered FILL. Composition and image-copy tools also normalise an inherited CROP when source and target proportions differ, unless an explicit crop mode or transform was supplied. Review reported adjustments and the focal point afterwards; do not assume the old custom crop survives.
- A required image must be visible: hidden or transparent image paints, elements and ancestors fail the image audit and preserve the previous layout. Inspect warnings before calling a replacement complete.
- Delete only a clearly stray element that the user identified. Otherwise preserve it, including superseded or hidden elements.
- Use `figma_screenshot` for a targeted, one-off visual check. Use `figma_export_frame_png` only for a full-page/layout review, imagery, comparison or an artefact that needs to be retained; do not export routine copy-only changes.
- Keep bridge calls serial and in one task. A newer open plugin deliberately takes over the single local connection; the displaced plugin stops retrying.
- If the `figma_local` tools are absent from the task, stop and report that Codex has not loaded the configured MCP server. Do not substitute the hosted Figma MCP without the user's permission.
