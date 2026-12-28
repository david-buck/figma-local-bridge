# Brochures and spreads

## Review

Confirm the page, list artboards and identify the actual frame IDs. Keep the verified left-to-right sequence explicit. Check the order returned by `figma_list_artboards` against the brief and never infer it from names. Use `figma_read_frame_content` or `figma_read_spread_content` with summary detail. Request full hierarchy only when needed. For copy alone use [copy sync](copy-sync.md).

For visual review, `figma_prepare_review` combines reading and optional overflow checks and writes local PNGs. Evaluate page purpose, density, hierarchy, print readability, alignment and the balance between copy and imagery. Use `figma_screenshot` for a single uncertain area and `figma_export_frame_png` for a full comparison.

## Replace a layout only when requested

1. Capture the existing layout and its exact sibling IDs. Inspect design assets, page tokens, typography, approved images and available space. Reuse verified instances, named styles and source-node styles.
2. Define one clearly named replacement frame. Use `figma_start_composition` and poll `figma_operation_status` for slow work. Use `figma_compose_frame` for bounded blocking work. Keep element keys unique and parents ahead of children. If composition tools are absent, follow [native creation](reference-boards.md#native-creation-fallback).
3. Build native frames, rectangles and text, preserving mixed emphasis with spans. Reuse approved fills via `imageSourceNodeId`, mark required images with `imageRequired:true` and check final crops. Inspect text, overflow, export, placement and `imageAudit` before accepting the result.
4. Keep the predecessor until verification passes. Only include explicit authorised sibling IDs in `archiveNodeIds`. For separate archival use `figma_archive_nodes` or `figma_supersede_layout` and record the replacement. Re-read the replacement and verify the archive name and relationship. Leave archived layers intact.
