---
name: figma-local-workflow
description: Inspect, review and edit Figma Design through the local figma_local MCP bridge and Figma Desktop plugin. Use for known layers, copy and spreads, comments, layouts, reference boards, images, exports, components, variants, styles, tokens, batch edits and connection recovery.
---

# Local Figma workflow

## Connect

Call `figma_bridge_status`. Confirm one connected plugin, the intended file context and the active page ID and name. Check the calling tool's schema and **both** `bridge.capabilities` and `plugin.capabilities` before using an option. Matching version numbers alone prove nothing. If the local tools are missing, report the gap. Do not substitute a hosted service or raw bridge calls.

## Inspect

- **Known layer** — With `design-system-v2`, pass one verified `nodeIds` entry to `figma_query_page_nodes`. Add `fields` with `compact-nodes-v1` when you need just the parent, bounds, text, paints or main ID. Omit fields and detail to inspect constraints, interactions, exposed keys or nested links. For precise text and styled runs use `figma_read_text`. Skip unrelated discovery.
- **Unknown target** — Use `figma_list_artboards` or a narrow selector and small limit. On large pages prefer exact IDs, or count matches with `countOnly:true` before requesting fields. Avoid broad hierarchy reads. If needed, use `figma_list_pages` and `figma_navigate_to_page` within scope, then confirm status again. Never infer a target from selection alone.
- **Large results** — Prefer supported `fields`, `detail:"summary"` or `countOnly:true` to avoid large responses. If the client saves a result to a local file, read that file rather than repeating the call.
- **Before choosing assets or conventions**, check `figma_get_user_preferences` and `figma_list_design_system_assets`. Resolve ties with `figma_resolve_design_choice`. Ask when it requests clarification. Save preferences only on explicit confirmation.
- **Before changing a main**, record the affected placed instance IDs, text, overrides, bindings, geometry and main links. Use `figma_preview_structure` for supported risks. Combining variants can reset inherited text, moving children out can discard overrides, and duplicating a variant can drop property links. Treat incomplete coverage as unknown.

## Edit

Stay within the approved scope. Try **one item first**, verify it, then group repetitions. Use fresh `expectedText`, `expectedName` and exact property keys. Description writes replace the whole text, so preserve unrelated wording. Keep linked instances and native editable text. Archive only explicit siblings when authorised. Delete only a specifically identified stray layer on request.

The active page can change mid-session. Immediately before each standalone create or compose call, re-check `figma_bridge_status` and confirm the intended page and parent. After creation or composition, check the returned parent (or re-read the created ID if omitted) against that target. Stop on a mismatch rather than repeating the write.

Run one writer at a time. For `figma_run_batch`, copy fresh `plugin.batchContextId` and `plugin.pageId` into `contextId` and `pageId`. Require `ordered-batch-v1`. Use up to 24 steps and 48 direct writes with `ordered-batch-v3` on both sides, otherwise 12 and 32. Allow at most 12 targets per direct action and 64 KiB of step metadata. With `ordered-batch-v2`, select summary results and retain needed IDs.

## Verify

Re-read the changed IDs and parent. Compare the same placed instances and untouched neighbours against your before-state. Verify property keys, overrides, paint aliases and actual main links. For copy, read the surrounding frame or spread before and after, then run `figma_audit_text_overflow`. Use a targeted screenshot for uncertain wrapping, adjacency or imagery. Export a PNG for full layout review or a retained comparison. Say which checks still need Desktop.

## Recover

Keep completed, failed, uncertain and unattempted IDs. A failed action can leave earlier changes in place. An undo warning means the undo boundary is uncertain. After a disconnect, recheck status, page and context. Distinguish unsent commands from acknowledged results. For unknown outcomes inspect first, then resume only verified missing work. Never replay for IDs. Check `figma_operation_status` with the original operation ID for tracked work.

## Read as needed

- If the local `references/project.md` exists, read it before project work for naming rules and conventions. It is optional and not shipped with this skill.
- [Bridge upgrades and recovery](references/bridge-upgrades.md) when a tool is missing, versions differ, calls stall or the connection changes.
- [Ordered batches](references/batches.md) before chaining outputs, importing a group or coordinating repeated edits.
- [Components and tokens](references/components.md) before editing a main, preferences, variables, exposures, constraints or interactions.
- [Choosing a component model](references/component-model.md) when designing variants or nested controls.
- [Copy sync](references/copy-sync.md) when changing text, typography or reconciling an external source.
- [Comments](references/comments.md) before acting on feedback or writing a thread.
- [Brochures and spreads](references/brochures.md) for artboard reviews, multi-page layout and replacement.
- [Reference boards and native creation](references/reference-boards.md) for new sections, images, collision checks or composition fallback.
