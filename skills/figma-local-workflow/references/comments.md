# Review comments

1. For review feedback call `figma_comment_status`, confirm the intended file, then `figma_list_comments` before editing. Comments use optional REST access. Canvas tools remain token-free. If unavailable, explain the gap and continue unrelated canvas work.
2. Use **Figma API access** in the connected plugin for credentials. Never request a token in chat or in an MCP call. Save and test checks reading. Only an intentional authorised write can demonstrate write access.
3. Keep IDs, root relationships, author, resolution, pin position and timestamps with each source comment. Confirm the affected frame and exact requested change. A comment alone does not grant permission to publish or modify other files.
4. On explicit request use `figma_post_comment` with a verified frame ID or canvas coordinates for a root. Use the real root `replyToCommentId` for replies. The bridge cannot edit or resolve an existing comment. Offer a correction or leave resolution to the reviewer.
5. Deletion is permanent. Use `figma_delete_comment` only for an explicitly identified comment created by the authenticated user, with `confirmed:true`. Re-list to verify writes and check canvas changes separately.
