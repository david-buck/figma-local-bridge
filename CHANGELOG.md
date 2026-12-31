# Changelog

## Unreleased

## 1.3.1 — 2026-12-31

- Clarified workflow guidance for rechecking the active page before standalone creation or composition and verifying the resulting parent, reading client-saved results instead of rerunning calls, locating imported SVG vector children, and unsupported asset/page deletions. Documented the optional local project conventions file and preserving it across skill upgrades. Documentation only; no bridge or plugin tool changes.

## 1.3.0 — 2026-12-31

- Added [`figma_replace_vector_shapes`](docs/reference.md#replace-vector-shapes-in-place) with `vector-replacement-v1` on both sides. Replace simple local SVG vector geometry on the original Figma layer without recreating the layer or detaching its instances. Matching tight bounds are the default; intrinsic dimensions and outlining an unfilled stroke are explicit options.
- Guard all targets, rehearse each edit on temporary artwork, verify cleanup and report precisely which writes completed or remain uncertain. Accept Figma’s explicitly invisible SVG wrapper fills while continuing to reject visible/mixed wrapper fills and compound artwork.
- Native Figma Desktop command tests passed same-size, intrinsic-size and outlined-stroke changes on three mains and six placed instances. All nine vector IDs, constraints and fills/aliases survived; unsupported compound artwork was refused with no changes or debris. Pixel checks confirmed true shape changes and a variable-colour update changed inherited paint only.
- The earlier independent native geometry experiment survived a full draft reopen. Native undo restored the prior rendered pixels exactly, with IDs and node count unchanged. The new command’s cloud-sync/reopen check remains outstanding; use a disposable draft to verify this before wider use. See the [manual vector test](docs/reference.md#manual-vector-test). Restart bridge and plugin together.

## 1.2.0 — 2026-12-29

- Place, duplicate or reorder individual layers by final child index with `layer-index-v1`. See [supported tools and the Desktop check](docs/reference.md#layer-order).
- Added bounded field projections, count-only queries, read-only component definitions and optional standalone write summaries. See [smaller reads and results](docs/reference.md#smaller-reads-and-results).
- Documented the [scratch-only vector feasibility check](docs/reference.md#vector-replacement-feasibility-check). Separate scratch experiments preserved vector identity, inherited and overridden fills, variables and constraints across a complete Desktop close/reopen. The new replacement command itself is not included in this release.
- Extended ordered batches with movement, duplication and variable binding. Fixed placed library overrides and allowed verified same-file component sources. See the [batch scratch check](docs/reference.md#scratch-check-for-batch-moves).
- Added [read-only structural previews](docs/reference.md#structural-previews-and-warnings), guards for possible text or override loss and verified variant property links on duplication.
- Distinguished same-client reconnects from takeovers. Preserved pending command errors, guarded stale sessions and added [bounded reconnect history and recovery guidance](docs/reference.md#connection-recovery).
- Shortened the [local workflow](skills/figma-local-workflow/SKILL.md) and moved specialist guidance into portable references.

Desktop smoke checks passed final-index movement, duplication and reparenting, ordered batch moves and variable binding, compact reads, component conversion, properties and instance creation. Other new paths have automated regression coverage. Restart both the bridge owner and Figma development plugin after updating.

## 1.1.0 — 2026-12-19

**Build components in fewer calls.** An ordered batch can now import up to 100 approved local SVGs and turn them into named, described Figma components. Later steps can refer to earlier results, and the batch can apply guarded property overrides to an existing instance. Check that both the bridge and plugin report `ordered-batch-v2` before using these actions.

**Keep large responses small.** Use `detail: "summary"` for counts and verification details, and `includeIds` for the results you need next. Full results remain the default. If a step fails, the response still tells you which steps ran and what to inspect before retrying. See the [batch examples](docs/reference.md).

**Updated workflow skill for Claude Code and Codex.** Handle quick jobs directly. Delegate substantial, independent preparation to a suitably sized read-only helper, and have one lead verify the results and make the canvas edits.

Restart the MCP server and reload the Figma development plugin together. The updated batch path was tested through the bundled bridge with a simulated Figma host; native Desktop testing is still pending.

## 1.0.0 — 2026-12-18

**Build editable design systems from the local bridge.** Create variables with modes and aliases (`figma_create_variables`), bind them to layers, and create reusable text, paint and effect styles. Convert frames or groups with `figma_create_components`, build sets with `figma_combine_as_variants`, and expose editable text, visibility and swap controls with `figma_component_properties`. Place a linked instance with `figma_create_component_instance` and override its exposed properties with `figma_set_instance_properties`. This release also adds guarded layer renaming and finer auto-layout controls.

**Update existing tokens in place.** Check local IDs and exact collection, variable and mode names with `figma_list_design_system_assets`. Inspect values by mode ID with `figma_list_page_tokens`. When the collection name, variable name and type match, `figma_create_variables` keeps the variable ID and changes only the mode values or same-type aliases you supply. Omitted modes keep their values. A typo in a collection, variable or declared mode name can create a new entry.

**Turn existing artwork into variants.** Use `figma_import_svg_files` to import approved local SVGs as editable vectors. For example, import four light/dark logo files, name the resulting components `Theme=Light, Mark=Wordmark`, `Theme=Light, Mark=Icon`, and their dark equivalents, then combine them into one Logo set. Place an instance with `variantProperties: {"Theme":"Dark","Mark":"Icon"}` to check the result.

**Group the steps you need.** `figma_run_batch` runs up to 12 supported actions in the order you supply. After confirming the connection and page with `figma_bridge_status`, refer to a node created earlier with `{"from":"convert","index":0}`. Conversion, combination and instance placement can run in one call after the SVG import. A batch stops at the first failure. Completed edits remain and the failed step may have changed the page. Check the reported IDs and inspect the page before retrying.

**Updated workflow skill.** The shared skill now walks through building and verifying real component instances, using guarded renames and ordered batches, and inspecting partial results before retrying. See the [tool reference](docs/reference.md) for supported actions and a full example. Restart the MCP and reopen the Figma development plugin after updating.

## 0.14.3 — 2026-11-11

- The shared workflow skill can build in small batches with native Figma tools when composition tools aren’t exposed. It records node IDs, verifies placement and layout, and checks uncertain writes before retrying.

## 0.14.2 — 2026-10-29

- Required image areas now check paint visibility and opacity, plus element and ancestor visibility. Invisible images no longer pass verification or allow previous content to be archived. Reload the updated plugin: compositions require the new image-audit capability.
- Composition recovery IDs are assigned before dispatch and retained in errors, including when the owner accepts a request but its reply is lost. Retrying the same ID retrieves the original operation rather than creating another.
- A plugin whose initial heartbeat confirms session replacement stops before executing the command. Long compositions also check that replacement signal at progress boundaries.
- Composition and image-copy tools switch inherited CROP fills to centered FILL when source and target proportions differ, and report the adjustment. Explicit crop modes/transforms and proportional copies are preserved.
- Updated the shared workflow with clearer delegation timing, source-neutral copy reconciliation, native renaming, and crop/recovery guidance. Routine copy checks no longer request PNGs by default in MCP instructions. Personal source-system policies remain outside the published skill.
- Added regression coverage for invisible images, lost replies, displaced sessions and inherited/explicit crops.

## 0.14.1 — 2026-10-01

- Resizing a CROP-filled node to a different aspect ratio switches that image fill to centered FILL before resizing, preventing image distortion; the resize result reports the adjustment.
- Crop correction supports mixed image/pattern fill stacks and detects proportional changes in very narrow or tall images. Failed resizes restore the original fills; custom crop positions are reset on successful aspect changes.
- Added regression coverage for crop correction, proportional resizing, mixed fills, and failure recovery.

## 0.14.0 — 2026-10-01

- Added tracked compositions with retained operation IDs, phase/percentage updates, idempotent resume, and `figma_operation_status`. A caller timeout no longer discards a later composition result.
- Added `figma_start_composition` for non-blocking board creation. The plugin status panel now shows composition progress while Figma works.
- Composed frames and rectangles can copy an existing image fill directly with `imageSourceNodeId`, including scale mode and crop transform controls.
- Added `imageRequired` and a structured image audit. Empty required image areas leave `verificationComplete` false and preserve any previous layout instead of archiving it.
- Composition checks plugin and bridge-owner capabilities before dispatch, preventing older processes from bypassing image verification or operation tracking. Missing or inconsistent completion evidence requires document inspection.
- A lost final progress update preserves the committed replacement and archive. Session replacement cancels queued work and marks dispatched work as unknown until the document is inspected.

## 0.13.4 — 2026-09-30

- `figma_place_local_image` now accepts an approved HTTPS image URL as well as an absolute local image path. Provide exactly one source; PNG, JPEG, GIF, and WebP remain supported.
- URL downloads are capped at 25 MB, reject embedded credentials and non-public destinations, and recheck each destination across up to five redirects. The bridge checks image signatures before sending bytes to Figma and omits URL query strings from returned source metadata.
- Added offline checks for source validation, DNS and redirect restrictions, image signatures, transfer limits, and Node's DNS lookup callback modes.
- Updated the tool reference and workflow guidance for approved URL images. Reload the MCP server and Figma development plugin after updating.

## 0.13.3 — 2026-09-23

- Replaced the temporary mark with the supplied icon in the Codex plugin listing, composer, README, and Figma plugin status panel. All placements use the same unmodified PNG.
- Canvas commands and MCP tool behavior are unchanged.

## 0.13.2 — 2026-09-23

- Added a matching icon to the Codex plugin listing, composer, README, and Figma plugin status panel. The vector master and square PNG exports are in `assets/`.
- Aligned the Codex and Claude package versions with the bridge and Figma plugin. Canvas commands and MCP tool behavior are unchanged.

## 0.13.1 — 2026-09-23

- `figma_prepare_review` now reads ordered copy and runs optional overflow audits in one packaged plugin command, then exports one PNG per artboard. With two artboards and audits, the plugin handles three commands instead of five.
- The public MCP tool name, inputs, and output shape stay the same. The plugin runs only its built-in JavaScript; it does not accept agent-written code.
- Upgrade both parts: restart the MCP server and reload the Figma development plugin. Check that `figma_bridge_status` reports bridge and plugin version `0.13.1` before a live review.

## 0.13.0 — September 2026

- Added native section and frame composition safeguards, including collision checks and verified replacement before archiving prior layouts.
- Repaired design-system asset discovery and tightened timeout, rollback, credential-removal, instance-cleanup, and style-batch failure reporting.
