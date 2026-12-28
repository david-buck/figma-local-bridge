# Reference boards and native creation

1. Use `figma_inspect_canvas_layout` without a target to find native sections and occupied space. The canvas is unbounded. Collision-check a proposed rectangle before adding a top-level frame or section. Allow overlap only when intentionally accepted.
2. Organise boards with a native `SECTION` via `figma_create_section`. Reserve frames for design surfaces, layout, clipping or local coordinates. Compose inside the section using its ID as `frame.parentId`. Use tracked composition and status polling for slow boards.
3. Use native components, panels and editable text with natural casing and `textCase`. Limit `figma_import_svg` and trusted file imports to approved isolated artwork such as logos and icons. Never build boards or labels as imported SVGs.
4. After placement check the actual section or frame ID for sibling collisions and inspect uncertain adjacency visually. A blank reply, `COMPOSITION_EMPTY_OR_INCOMPLETE` or other failure means pause and [recover](bridge-upgrades.md#after-an-interruption) before continuing.

## Native creation fallback

When composition tools are unavailable and local native tools exist, use small serial calls. Create one verified root after collision checks. Record each returned ID from `figma_create_frame`, `figma_create_text` and other native creation tools. Check parent, type and bounds before child writes. If placement differs, inspect the hierarchy and reuse only confirmed nodes. Never switch paths while the first operation's outcome is uncertain.

Re-read the completed frames and check overflow, sibling collisions and a visual comparison. Keep any predecessor until images and layout pass. If essential tools or evidence are missing, report the precise gap.

## Approved images

Prefer `figma_copy_image_fill` for an existing approved image. Use `figma_place_local_image` only for an explicitly scoped absolute path or approved HTTPS URL. URL fetches check public destinations at each of up to five redirects. Images are limited to 25 MB and checked by signature.

Place images at final dimensions before custom cropping. An aspect-changing resize can reset CROP to centred FILL. Composition and image copying normalise inherited crops when proportions differ unless an explicit crop mode or transform is supplied. Inspect adjustment reports and focal points. Hidden or transparent paints, layers or ancestors can fail the required image check. Never archive a predecessor while `imageAudit.warningCount` is nonzero.
