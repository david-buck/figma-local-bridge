# Bridge upgrades and recovery

## Preserve local project guidance

Before updating or reinstalling the workflow skill, preserve any existing local `references/project.md` and restore it unchanged in the updated skill. It contains project-specific naming and conventions, is optional, and is deliberately not shipped. Do not include it in the repository or release package, or overwrite it with generic guidance.

## Check the active owner

Run `figma_bridge_status`. Compare the calling tool schema, `mcpProcess.role`, `bridge.processId`, owner and plugin versions, capabilities and warnings. A proxy can restart while an old listener stays active. On macOS, check the actual port and substitute the listener and parent PIDs in the second command.

```sh
lsof -nP -R -iTCP:3846 -sTCP:LISTEN
ps -p PID,PPID -o pid,ppid,etime,command
```

Match the owner, client and bundle path before proposing any restart. Let active edits finish. Only with permission, restart the owning client's local MCP server or reopen the stale development plugin from the intended manifest. Leave unrelated processes, installs and global configuration alone. Another proxy may become owner. Recheck the PID, capabilities, page and fresh batch context.

| Need | Required on both sides |
| --- | --- |
| Components, styles, selectors, variables | `design-system-v1` |
| Exact IDs, modes, exposures, variant interactions | `design-system-v2` |
| Constraints, including ordered actions | `constraints-v1` |
| Fields, summary and count queries | `compact-nodes-v1` |
| Read-only component definitions | `read-properties-v1` |
| Standalone write summaries | `compact-writes-v1` |
| Final layer index | `layer-index-v1` |
| [In-place vector shapes](components.md#replace-vector-shapes) | `vector-replacement-v1` and matching versions |
| Structural previews and loss guards | `structure-warnings-v1` |
| Basic, compact and larger [batches](batches.md) | `ordered-batch-v1`, `ordered-batch-v2`, `ordered-batch-v3` respectively |
| Extended ordered actions and component sources | `ordered-batch-edits-v1` |
| Detailed same-client reconnect reporting | `reconnect-diagnostics-v1` |

Use supported older inputs only when they preserve the intended operation. Never assume an old schema rejects unknown fields. Avoid a write if a missing feature would change its meaning.

## After an interruption

1. A different open plugin can take over the single connection. The displaced plugin stops. A reconnect of the same client also invalidates the batch context. Older owners can report both as replacement. Repeated entries in `bridge.recentReconnects` warrant pausing edits and checking the listener.
2. For an acknowledged result, use the returned IDs. A command removed before dispatch did no work. For a dispatched command without a result, inspect the affected page and IDs before deciding what remains. A delivery failure alone says nothing about whether Figma applied the change.
3. Keep a tracked composition's operation ID, including IDs returned with errors. The owner needs `tracked-composition-v1` and the plugin needs `composition-image-audit-v2`. Poll `figma_operation_status` while queued or running. Use a succeeded result, investigate a failure and reuse the same ID when resuming the same known request. If missing after restart or unknown, inspect the document before doing anything else.
4. Re-read visible text and exact properties. Refresh stale guards. Never create an alternate frame, hide an original or replay a batch to recover. Report unresolved IDs and stop dependent work when evidence is missing.
