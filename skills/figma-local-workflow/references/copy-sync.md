# Copy and external sync

1. Confirm the requested scope, authoritative source, direction and ordering. A canvas-only request grants no external write permission. Fetch current source content when reconciling. Preserve unrelated wording, comments, production notes and metadata.
2. Identify frame IDs and read the surrounding frame or spread in order. Call `figma_read_copy` for up to 20 frames with `includeHidden:false`. Compare visible text by stable ID and report ambiguities. For conditional content check effective visibility, hidden counts and full `allCopy`. Avoid changing hidden variants unless targeted.
3. Change one visible layer in place using `figma_update_text` and the latest `expectedText`. Verify it, then use `figma_apply_copy_updates` for a small guarded group. For long copy, multiple frames or a slow connection, use serial updates. Skip unchanged nodes. Never duplicate a layout, hide its predecessor or set opacity to zero to solve a copy change.
4. Re-read the frame or spread and run `figma_audit_text_overflow` for wrapping, clipping and fit. Check adjacent columns and image relationships visually when needed. Ordinary text verification needs no export. For external writes, re-fetch and compare the approved changes and check any affected comments.
5. If a source version or guard changes, re-read both sides and recompute only missing changes. Never overwrite concurrent work. Follow [connection recovery](bridge-upgrades.md#after-an-interruption) after a timeout.

## Stored text and presentation

Use natural sentence or title case for generated headings, labels, buttons and navigation. Set `textCase` for appearance. For a case-only change call `figma_set_text_case` and confirm stored characters are unchanged. Preserve meaningful acronyms, supplied character-level casing and ambiguous existing copy. Keep UI labels native and editable.

Use named styles, styled spans or `figma_copy_style_from_node` for emphasis, decoration, font, size, line height and letter spacing. Read styled segments before a mixed-style edit. A description update via `figma_set_description` replaces the complete value. Read and merge the intended wording first, including Markdown where applicable. If the full original is unavailable, avoid a partial overwrite.
