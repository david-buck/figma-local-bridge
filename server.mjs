import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createCredentialStore } from "./credential-store.mjs";

const host = process.env.FIGMA_BRIDGE_HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.FIGMA_BRIDGE_PORT ?? "3846", 10);
const launchParentPid = process.ppid;
const sessionFreshnessMs = 35_000;
const replacedSessionRetentionMs = 5 * 60_000;
const proxyHealthIntervalMs = 2_000;
const operationRetentionMs = 60 * 60_000;
const operationHardTimeoutMs = 30 * 60_000;
const bridgeVersion = "1.3.0";
const trackedCompositionCapability = "tracked-composition-v1";
const compositionImageCapability = "composition-image-audit-v2";
const sharedCapabilities = ["design-system-v1", "design-system-v2", "ordered-batch-v1", "ordered-batch-v2", "ordered-batch-v3", "constraints-v1", "compact-nodes-v1", "compact-writes-v1", "read-properties-v1", "layer-index-v1", "ordered-batch-edits-v1", "structure-warnings-v1", "reconnect-diagnostics-v1", "vector-replacement-v1"];
const exportDirectory = process.env.FIGMA_EXPORT_DIR ?? join(homedir(), "Pictures", "Figma MCP Exports");
const preferencesDirectory = process.env.FIGMA_PREFERENCES_DIR ?? join(homedir(), ".figma-local-bridge");
const preferencesPath = join(preferencesDirectory, "preferences.json");
const preferencesLockPath = join(preferencesDirectory, "preferences.lock");
const apiSettingsPath = join(preferencesDirectory, "api-settings.json");
const environmentFigmaAccessToken = process.env.FIGMA_ACCESS_TOKEN?.trim();
const configuredFigmaFileKey = process.env.FIGMA_FILE_KEY?.trim();
const figmaApiBaseUrl = (process.env.FIGMA_API_BASE_URL ?? "https://api.figma.com").replace(/\/$/, "");
const credentialStore = createCredentialStore({ directory: preferencesDirectory });
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error("FIGMA_BRIDGE_PORT must be a valid TCP port.");
}

const sessions = new Map();
const replacedSessions = new Map();
const recentReconnects = [];
const operations = new Map();
let bridgeRole = "starting";
let bridgeListening = false;
let stopping = false;
let electionInFlight = false;
let proxyHealthInFlight = false;
let proxyHealthTimer = null;
let lastApiCapabilityCheck = null;
let resolveInitialBridgeRole;
const initialBridgeRole = new Promise((resolve) => { resolveInitialBridgeRole = resolve; });

function setBridgeRole(role) {
  bridgeRole = role;
  if (resolveInitialBridgeRole) {
    resolveInitialBridgeRole(role);
    resolveInitialBridgeRole = null;
  }
}

function json(response, status, data) {
  const corsOrigin = response.bridgeCorsOrigin;
  response.writeHead(status, {
    ...(corsOrigin ? { "access-control-allow-origin": corsOrigin, vary: "origin" } : {}),
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(data === undefined ? "" : JSON.stringify(data));
}

function html(response, status, body) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "text/html; charset=utf-8",
  });
  response.end(body);
}

function isAllowedBrowserOrigin(origin) {
  if (!origin || origin === "null") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname) && parsed.port === String(port)) return true;
    return parsed.protocol === "https:" && (parsed.hostname === "figma.com" || parsed.hostname.endsWith(".figma.com"));
  } catch {
    return false;
  }
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 70 * 1024 * 1024) throw new Error("Request body is too large. Keep screenshots at or below the requested maximum dimension.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

function getSession(sessionId) {
  return sessions.get(sessionId) ?? null;
}

function cleanReplacedSessions(now = Date.now()) {
  for (const [sessionId, { replacedAt }] of replacedSessions) {
    if (now - replacedAt > replacedSessionRetentionMs) replacedSessions.delete(sessionId);
  }
}

function inactiveSession(response, sessionId) {
  cleanReplacedSessions();
  const prior = replacedSessions.get(sessionId);
  if (!prior) return json(response, 401, { error: "Unknown bridge session." });
  return json(response, 409, { error: prior.sameClient
    ? "This session was replaced on reconnect by the same Figma plugin."
    : "This plugin session was replaced by a newer Figma connection." });
}

function reconnectHistory(now = Date.now()) {
  return recentReconnects.filter((item) => now - item.time < 300000)
    .map(({ time, phase }) => ({ at: new Date(time).toISOString(), phase }));
}

function cleanString(value, maxLength = 200) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : undefined;
}

function cleanSessionInfo(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries({
    pluginVersion: cleanString(value.pluginVersion, 40),
    capabilities: Array.isArray(value.capabilities) ? value.capabilities.filter((item) => typeof item === "string").slice(0, 30).map((item) => item.slice(0, 100)) : undefined,
    editorType: cleanString(value.editorType, 40),
    pageId: cleanString(value.pageId),
    pageName: cleanString(value.pageName),
    fileKey: cleanString(value.fileKey, 300),
    selectionCount: Number.isSafeInteger(value.selectionCount) && value.selectionCount >= 0 ? value.selectionCount : undefined,
  }).filter(([, item]) => item !== undefined));
}

function updateSession(session, info) {
  session.lastSeenAt = Date.now();
  session.info = { ...session.info, ...cleanSessionInfo(info) };
}

function rejectSession(session, message, status = 409, rememberReplacement = false, reconnect) {
  if (rememberReplacement) replacedSessions.set(session.sessionId, { replacedAt: Date.now(), sameClient: Boolean(reconnect) });
  if (session.poll) {
    clearTimeout(session.poll.timeout);
    json(session.poll.response, status, { error: message });
    session.poll = null;
  }
  for (const [id, pending] of session.pending) {
    clearTimeout(pending.timeout);
    const queued = session.queue.some((command) => command.id === id);
    // A diagnostic is never a result or a reason to replay. Only the exact
    // dispatched command from this client's previous session sees the text.
    const details = !queued && id === reconnect?.commandId
      ? [reconnect.originalError, reconnect.transportError].map((v) => cleanString(v, 500)).filter(Boolean) : [];
    const reason = [message, ...details].join(" ");
    if (pending.operation) {
      const dispatched = pending.operation.startedAt !== null;
      settleOperation(pending.operation, dispatched ? "unknown" : "failed", new Error(dispatched
        ? `${reason} The operation was dispatched, so its outcome is unknown. Inspect the affected Figma document before retrying.`
        : `${reason} The operation was not dispatched; no changes were made by this command.`));
    }
    else if (pending.batchPageId || pending.designNodeId) {
      const kind = pending.batchPageId ? "batch" : "edit";
      pending.reject(new Error(queued
        ? `${reason} The ${kind} was not dispatched.`
        : pending.batchPageId ? `${reason} ${unknownBatchOutcome(pending.batchPageId)}`
        : `${reason} The dispatched edit outcome is unknown. Inspect node ${pending.designNodeId} before retrying.`));
    } else if (pending.vectorRecovery && !queued) pending.reject(new Error(`${reason} ${pending.vectorRecovery}`));
    else pending.reject(new Error(queued
      ? `${reason} The command was not dispatched. No write was sent.`
      : `${reason} The command was dispatched. Its outcome is unknown. Inspect the affected state before retrying.`));
  }
  session.pending.clear();
  session.queue.length = 0;
  sessions.delete(session.sessionId);
}

function activeSessions(now = Date.now()) {
  return [...sessions.values()].filter((session) => now - session.lastSeenAt < sessionFreshnessMs || session.pending.size > 0);
}

function bridgeStatusSnapshot() {
  const active = activeSessions();
  const session = active.length === 1 ? active[0] : null;
  return {
    connected: active.length === 1,
    activePluginCount: active.length,
    bridge: {
      host, port, version: bridgeVersion, role: "owner", processId: process.pid, parentProcessId: launchParentPid,
      capabilities: [trackedCompositionCapability, ...sharedCapabilities],
      recentReconnects: reconnectHistory(),
    },
    ...(session ? {
      plugin: {
        ...session.info,
        batchContextId: session.batchContextId,
        connectedAt: new Date(session.connectedAt).toISOString(),
        lastSeenAt: new Date(session.lastSeenAt).toISOString(),
        pendingCommandCount: session.pending.size,
        activeOperations: [...session.pending.values()]
          .filter((pending) => pending.operation)
          .map((pending) => operationSnapshot(pending.operation, false)),
      },
    } : {}),
  };
}

const statusPage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Local Figma MCP Bridge</title>
    <style>
      :root { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
      body { display: grid; min-height: 100vh; margin: 0; place-items: center; background: #f4f4f2; color: #20201e; }
      main { width: min(520px, calc(100vw - 48px)); padding: 28px; border: 1px solid #d8d8d2; border-radius: 18px; background: #fff; box-shadow: 0 16px 40px #00000012; }
      h1 { margin: 0 0 18px; font-size: 22px; }
      .state { display: flex; gap: 10px; align-items: center; margin-bottom: 20px; font-size: 17px; font-weight: 650; }
      .dot { width: 11px; height: 11px; border-radius: 50%; background: #b87600; box-shadow: 0 0 0 4px #b8760018; }
      .connected .dot { background: #16834b; box-shadow: 0 0 0 4px #16834b18; }
      dl { display: grid; grid-template-columns: 130px 1fr; gap: 9px 14px; margin: 0; font-size: 14px; }
      dt { color: #6b6b66; } dd { margin: 0; overflow-wrap: anywhere; }
      p { margin: 20px 0 0; color: #6b6b66; font-size: 13px; line-height: 1.45; }
      @media (prefers-color-scheme: dark) { body { background: #171716; color: #f3f3ef; } main { background: #222220; border-color: #3a3a36; box-shadow: none; } dt, p { color: #aaa9a1; } }
    </style>
  </head>
  <body>
    <main>
      <h1>Local Figma MCP Bridge</h1>
      <div id="state" class="state"><span class="dot"></span><span id="label">Checking…</span></div>
      <dl>
        <dt>Bridge</dt><dd id="bridge">—</dd>
        <dt>Figma page</dt><dd id="page">—</dd>
        <dt>Plugin</dt><dd id="plugin">—</dd>
        <dt>Operation</dt><dd id="operation">—</dd>
        <dt>Last seen</dt><dd id="seen">—</dd>
      </dl>
      <p>Open the Local MCP Bridge development plugin in the target Figma Desktop file and leave its panel open. This page refreshes automatically.</p>
    </main>
    <script>
      const state = document.getElementById('state');
      const set = (id, value) => { document.getElementById(id).textContent = value ?? '—'; };
      async function refresh() {
        try {
          const response = await fetch('/v1/status', { cache: 'no-store' });
          const data = await response.json();
          state.className = data.connected ? 'state connected' : 'state';
          set('label', data.connected ? 'Figma plugin connected' : 'Waiting for Figma plugin');
          set('bridge', 'v' + data.bridge.version + ' on ' + data.bridge.host + ':' + data.bridge.port);
          set('page', data.plugin?.pageName);
          set('plugin', data.plugin?.pluginVersion ? 'v' + data.plugin.pluginVersion : null);
          const operation = data.plugin?.activeOperations?.[0];
          set('operation', operation ? operation.progress.message + ' (' + operation.progress.percent + '%) — ' + operation.operationId : null);
          set('seen', data.plugin?.lastSeenAt ? new Date(data.plugin.lastSeenAt).toLocaleTimeString() : null);
        } catch {
          set('label', 'Bridge unavailable');
        }
      }
      refresh(); setInterval(refresh, 2000);
    </script>
  </body>
</html>`;

function cleanOperations(now = Date.now()) {
  for (const [operationId, operation] of operations) {
    const terminal = ["succeeded", "failed", "unknown"].includes(operation.state);
    if (terminal && now - operation.updatedAt > operationRetentionMs) operations.delete(operationId);
  }
}

function operationErrorMessage(error) {
  return error instanceof Error && error.message ? error.message : String(error);
}

function operationSnapshot(operation, includeResult = true) {
  return {
    operationId: operation.id,
    name: operation.name,
    state: operation.state,
    createdAt: new Date(operation.createdAt).toISOString(),
    updatedAt: new Date(operation.updatedAt).toISOString(),
    startedAt: operation.startedAt ? new Date(operation.startedAt).toISOString() : null,
    completedAt: operation.completedAt ? new Date(operation.completedAt).toISOString() : null,
    progress: operation.progress,
    ...(operation.error ? { error: operation.error } : {}),
    ...(includeResult && operation.state === "succeeded" ? { result: operation.result } : {}),
  };
}

function getOperation(operationId) {
  cleanOperations();
  const operation = operations.get(operationId);
  if (!operation) throw new Error(`No tracked Figma operation exists with ID ${operationId}. It may have expired after one hour.`);
  return operation;
}

function setOperationProgress(operation, value) {
  if (!operation || ["succeeded", "failed", "unknown"].includes(operation.state)) return;
  const total = Number.isFinite(value?.total) && value.total > 0 ? value.total : 100;
  const current = Number.isFinite(value?.current) ? Math.max(0, Math.min(total, value.current)) : 0;
  const percent = Number.isFinite(value?.percent) ? Math.max(0, Math.min(100, value.percent)) : Math.round((current / total) * 100);
  operation.state = "running";
  operation.startedAt ??= Date.now();
  operation.updatedAt = Date.now();
  operation.progress = {
    phase: cleanString(value?.phase, 80) ?? "running",
    message: cleanString(value?.message, 500) ?? "Figma is processing the operation.",
    current,
    total,
    percent,
  };
}

function settleOperation(operation, state, value) {
  if (!operation || ["succeeded", "failed", "unknown"].includes(operation.state)) return;
  operation.state = state;
  operation.updatedAt = Date.now();
  operation.completedAt = Date.now();
  operation.progress = {
    phase: state,
    message: state === "succeeded" ? "Operation complete." : state === "unknown" ? "Operation outcome is unknown." : "Operation failed.",
    current: state === "succeeded" ? 100 : operation.progress.current,
    total: 100,
    percent: state === "succeeded" ? 100 : operation.progress.percent,
  };
  if (state === "succeeded") {
    operation.result = value;
    operation.resolve(value);
  } else {
    operation.error = operationErrorMessage(value);
    operation.reject(value instanceof Error ? value : new Error(operation.error));
  }
}

function createTrackedOperation(session, name, input, requestedId) {
  cleanOperations();
  const operationId = requestedId ?? randomUUID();
  const fingerprint = JSON.stringify(input);
  const existing = operations.get(operationId);
  if (existing) {
    if (existing.name !== name || existing.inputFingerprint !== fingerprint) throw new Error(`Operation ID ${operationId} is already assigned to a different request.`);
    return { operation: existing, created: false };
  }
  let resolve;
  let reject;
  const completion = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  completion.catch(() => {});
  const now = Date.now();
  const operation = {
    id: operationId,
    name,
    inputFingerprint: fingerprint,
    requestedElementCount: Array.isArray(input.elements) ? input.elements.length : null,
    requiredImageCount: (input.elements ?? []).filter((element) => element.imageRequired || element.imageSourceNodeId).length,
    state: "queued",
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    progress: { phase: "queued", message: "Waiting for the Figma plugin.", current: 0, total: 100, percent: 0 },
    result: null,
    error: null,
    completion,
    resolve,
    reject,
  };
  const command = { id: operationId, operationId, name, input };
  const timeout = setTimeout(() => {
    session.pending.delete(operationId);
    const queuedIndex = session.queue.findIndex((queued) => queued.id === operationId);
    if (queuedIndex !== -1) session.queue.splice(queuedIndex, 1);
    const error = new Error(queuedIndex !== -1
      ? `Tracked Figma operation ${operationId} was never dispatched and expired.`
      : `Tracked Figma operation ${operationId} exceeded its 30-minute safety limit. Its final outcome is unknown; inspect the document before retrying.`);
    settleOperation(operation, queuedIndex === -1 ? "unknown" : "failed", error);
  }, operationHardTimeoutMs);
  operations.set(operationId, operation);
  session.pending.set(operationId, { operation, timeout });
  session.queue.push(command);
  completePoll(session);
  return { operation, created: true };
}

async function waitForOperation(operation, timeoutMs) {
  if (operation.state === "succeeded") return operation.result;
  if (["failed", "unknown"].includes(operation.state)) throw new Error(operation.error);
  let timeout;
  try {
    return await Promise.race([
      operation.completion,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error(`Figma operation ${operation.id} is still ${operation.state} after ${Math.round(timeoutMs / 1_000)} seconds. Call figma_operation_status with this operation ID before retrying.`);
          error.code = "OPERATION_STILL_RUNNING";
          error.operationId = operation.id;
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function completePoll(session) {
  if (!session.poll) return;
  const command = dequeuePendingCommand(session);
  if (!command) return;
  const poll = session.poll;
  session.poll = null;
  clearTimeout(poll.timeout);
  json(poll.response, 200, { command });
}

function dequeuePendingCommand(session) {
  while (session.queue.length > 0) {
    const command = session.queue.shift();
    if (session.pending.has(command.id)) {
      const operation = operations.get(command.operationId);
      if (operation) setOperationProgress(operation, { phase: "dispatched", message: "Sent to the Figma plugin.", current: 1, total: 100, percent: 1 });
      return command;
    }
  }
  return null;
}

function addSession(body) {
  cleanReplacedSessions();
  const now = Date.now();
  for (const prior of sessions.values()) {
    if (prior.clientId !== body.clientId) {
      rejectSession(prior, "A newer Figma plugin connection replaced this session.", 409, true);
      continue;
    }
    const supports = (info) => info?.capabilities?.includes("reconnect-diagnostics-v1");
    const diagnostic = supports(prior.info) && supports(cleanSessionInfo(body.info)) &&
      body.reconnect?.previousSessionId === prior.sessionId ? body.reconnect : {};
    const phase = ["poll", "result", "command"].includes(diagnostic.phase) ? diagnostic.phase : "unknown";
    recentReconnects.push({ time: now, phase });
    if (recentReconnects.length > 8) recentReconnects.shift();
    rejectSession(prior, "The same Figma plugin reconnected.", 409, true, diagnostic);
  }
  const info = cleanSessionInfo(body.info);
  const session = {
    sessionId: body.sessionId,
    clientId: body.clientId,
    batchContextId: randomUUID(),
    connectedAt: now,
    lastSeenAt: now,
    info,
    initialFileKey: info.fileKey,
    queue: [],
    pending: new Map(),
    poll: null,
  };
  sessions.set(body.sessionId, session);
  return session;
}

function authorizePluginSettings(sessionId, clientId) {
  const session = getSession(sessionId);
  if (!session || typeof clientId !== "string" || session.clientId !== clientId || !activeSessions().includes(session)) {
    throw new Error("Reconnect the Figma plugin before changing API access.");
  }
  updateSession(session, {});
  return session;
}

function validateInternalCommentRequest(body) {
  const method = body.method ?? "GET";
  if (!['GET', 'POST', 'DELETE'].includes(method)) throw new Error("Unsupported Figma comments method.");
  if (typeof body.path !== "string" || body.path.length > 2_000) throw new Error("A valid Figma comments path is required.");
  const parsed = new URL(body.path, "https://api.figma.com");
  if (!/^\/v1\/files\/[^/]+\/comments(?:\/[^/]+)?$/.test(parsed.pathname)) throw new Error("Only Figma comment routes may be proxied.");
  if ([...parsed.searchParams.keys()].some((key) => key !== "as_md")) throw new Error("Unsupported Figma comments query.");
  const hasCommentId = parsed.pathname.split("/").filter(Boolean).length === 5;
  if ((method === "GET" || method === "POST") && hasCommentId) throw new Error("This Figma comments method requires the file comments collection.");
  if (method === "DELETE" && !hasCommentId) throw new Error("Deleting a Figma comment requires its ID.");
  return { path: `${parsed.pathname}${parsed.search}`, method, body: body.body };
}

const bridge = http.createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (!isAllowedBrowserOrigin(origin)) return json(response, 403, { error: "Browser origin is not permitted by this local bridge." });
  if (origin) response.bridgeCorsOrigin = origin;
  if (request.method === "OPTIONS") return json(response, 204);
  const url = new URL(request.url, `http://${host}:${port}`);

  try {
    if (request.method === "GET" && url.pathname === "/") return html(response, 200, statusPage);
    if (request.method === "GET" && url.pathname === "/v1/status") return json(response, 200, bridgeStatusSnapshot());

    if (request.method === "GET" && url.pathname === "/v1/api-credentials/status") {
      authorizePluginSettings(url.searchParams.get("sessionId"), url.searchParams.get("clientId"));
      return json(response, 200, await ownerApiCredentialStatus());
    }

    if (request.method === "POST" && url.pathname === "/v1/api-credentials/save") {
      const body = await readJson(request);
      authorizePluginSettings(body.sessionId, body.clientId);
      return json(response, 200, await saveOwnerApiCredentials(body));
    }

    if (request.method === "POST" && url.pathname === "/v1/api-credentials/test") {
      const body = await readJson(request);
      authorizePluginSettings(body.sessionId, body.clientId);
      const status = await ownerApiCredentialStatus();
      if (!status.configured) throw new Error("Add a Figma API token before testing access.");
      const fileKey = body.fileKey ? normalizeFigmaFileKey(body.fileKey) : status.defaultFileKey;
      await testOwnerCommentAccess(fileKey);
      return json(response, 200, await ownerApiCredentialStatus());
    }

    if (request.method === "POST" && url.pathname === "/v1/api-credentials/clear") {
      const body = await readJson(request);
      authorizePluginSettings(body.sessionId, body.clientId);
      return json(response, 200, await clearOwnerApiCredentials());
    }

    if (request.method === "GET" && url.pathname === "/v1/api-credentials/internal-status") {
      if (origin) return json(response, 403, { error: "Internal bridge route." });
      return json(response, 200, await ownerApiCredentialStatus());
    }

    if (request.method === "POST" && url.pathname === "/v1/figma-rest/comments") {
      if (origin) return json(response, 403, { error: "Internal bridge route." });
      const operation = validateInternalCommentRequest(await readJson(request));
      return json(response, 200, { data: await ownerFigmaCommentsRequest(operation.path, { method: operation.method, body: operation.body }) });
    }

    if (request.method === "POST" && url.pathname === "/v1/mcp-command") {
      const body = await readJson(request);
      if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 200) return json(response, 400, { error: "A valid command name is required." });
      if (!body.input || typeof body.input !== "object" || Array.isArray(body.input)) return json(response, 400, { error: "Command input must be an object." });
      const timeoutMs = body.timeoutMs === undefined ? 30_000 : body.timeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) return json(response, 400, { error: "timeoutMs must be between 1000 and 600000." });
      if (body.tracked) {
        if (body.name === "runBatch") return json(response, 400, { error: "Ordered batches are synchronous commands." });
        if (designCapability(body.name, body.input) || featureCapabilities(body.name, body.input).length) return json(response, 400, { error: "Design-system commands cannot be tracked." });
        const result = await sendTrackedLocalCommand(body.name, body.input, {
          operationId: body.operationId,
          waitForCompletion: body.waitForCompletion !== false,
          timeoutMs,
        });
        return json(response, 200, { result });
      }
      return json(response, 200, { result: await sendLocalCommand(body.name, body.input, timeoutMs) });
    }

    if (request.method === "POST" && url.pathname === "/v1/mcp-operation-status") {
      const body = await readJson(request);
      if (typeof body.operationId !== "string" || body.operationId.length > 200) return json(response, 400, { error: "A valid operation ID is required." });
      return json(response, 200, { operation: operationSnapshot(getOperation(body.operationId), body.includeResult !== false) });
    }

    if (request.method === "POST" && url.pathname === "/v1/connect") {
      const body = await readJson(request);
      if (typeof body.sessionId !== "string" || !body.sessionId.trim() || body.sessionId.length > 200) return json(response, 400, { error: "A valid sessionId is required." });
      if (typeof body.clientId !== "string" || !body.clientId.trim() || body.clientId.length > 200) return json(response, 400, { error: "A valid clientId is required." });
      if (sessions.has(body.sessionId) || replacedSessions.has(body.sessionId)) {
        return json(response, 409, { error: "This session was replaced or is already active. Open a fresh plugin session." });
      }
      // A delayed retry by a displaced plugin must not evict the new owner.
      if (body.reconnect && [...sessions.values()].some((prior) => prior.clientId !== body.clientId)) {
        return json(response, 409, { error: "This plugin session was replaced by a newer Figma connection." });
      }
      addSession(body);
      return json(response, 200, { ok: true, capabilities: ["reconnect-diagnostics-v1", "vector-replacement-v1"] });
    }

    if (request.method === "GET" && url.pathname === "/v1/poll") {
      const sessionId = url.searchParams.get("sessionId");
      const session = getSession(sessionId);
      if (!session) return inactiveSession(response, sessionId);
      updateSession(session, {
        pageId: url.searchParams.get("pageId"),
        pageName: url.searchParams.get("pageName"),
        selectionCount: Number.parseInt(url.searchParams.get("selectionCount") ?? "", 10),
      });
      if (session.poll) return json(response, 409, { error: "Only one active poll is permitted per session." });
      const command = dequeuePendingCommand(session);
      if (command) return json(response, 200, { command });
      const timeout = setTimeout(() => {
        if (session.poll?.response === response) {
          session.poll = null;
          json(response, 204);
        }
      }, 25_000);
      session.poll = { response, timeout };
      // IncomingMessage's `close` fires after a normal request body completes,
      // not only when the caller disconnects. Treat only an aborted request (or
      // an unfinished response closing) as a cancelled long poll.
      const cancelPoll = () => {
        if (session.poll?.response === response) {
          clearTimeout(timeout);
          session.poll = null;
        }
      };
      request.once("aborted", cancelPoll);
      response.once("close", () => {
        if (!response.writableEnded) cancelPoll();
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/heartbeat") {
      const body = await readJson(request);
      const session = getSession(body.sessionId);
      if (!session) return inactiveSession(response, body.sessionId);
      updateSession(session, body.info);
      if (body.vectorCommandId !== undefined &&
          (!session.pending.get(body.vectorCommandId)?.vectorRecovery || session.queue.some((entry) => entry.id === body.vectorCommandId))) {
        return json(response, 409, { error: "Vector replacement is no longer active. Inspect the original page." });
      }
      return json(response, 204);
    }

    if (request.method === "POST" && url.pathname === "/v1/progress") {
      const body = await readJson(request);
      const session = getSession(body.sessionId);
      if (!session) return inactiveSession(response, body.sessionId);
      updateSession(session, body.info);
      const pending = session.pending.get(body.id);
      if (!pending?.operation) return json(response, 404, { error: "No matching tracked operation." });
      setOperationProgress(pending.operation, body.progress);
      return json(response, 204);
    }

    if (request.method === "POST" && url.pathname === "/v1/result") {
      const body = await readJson(request);
      const session = getSession(body.sessionId);
      if (!session) return inactiveSession(response, body.sessionId);
      updateSession(session, body.info);
      const pending = session.pending.get(body.id);
      if (!pending || session.queue.some((command) => command.id === body.id)) return json(response, 404, { error: "No matching command." });
      if (typeof body.ok !== "boolean") return json(response, 400, { error: "A boolean command acknowledgement is required." });
      session.pending.delete(body.id);
      clearTimeout(pending.timeout);
      if (pending.operation) {
        if (body.ok) {
          try {
            const verified = pending.operation.name === "composeFrame"
              ? requireCompositionResult(body.result, pending.operation.requestedElementCount, pending.operation.requiredImageCount)
              : body.result;
            const result = pending.operation.name === "composeFrame" ? await localizeBatchExports(verified) : verified;
            settleOperation(pending.operation, "succeeded", result);
          } catch (error) {
            error.message += " The plugin reported completion but verification failed. Inspect the affected Figma document before retrying.";
            settleOperation(pending.operation, "unknown", error);
          }
        } else {
          settleOperation(pending.operation, "failed", new Error(typeof body.error === "string" ? body.error : "The Figma plugin rejected the command."));
        }
      } else if (body.ok) pending.resolve(body.result);
      else {
        const message = typeof body.error === "string" ? body.error : "The Figma plugin rejected the command.";
        pending.reject(new Error(pending.batchPageId ? `${message} ${unknownBatchOutcome(pending.batchPageId)}`
          : pending.vectorRecovery ? `${message} ${pending.vectorRecovery}` : message));
      }
      return json(response, 204);
    }

    return json(response, 404, { error: "Not found." });
  } catch (error) {
    return json(response, 400, {
      error: error instanceof Error ? error.message : String(error),
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.operationId ? { operationId: error.operationId } : {}),
    });
  }
});

function needsDesignSystemTools(name, input = {}) {
  const added = ["createVariables", "bindVariables", "unbindVariables", "createTextStyles", "createEffectStyles", "createPaintStyles", "applyStyles", "createComponents", "combineAsVariants", "componentProperties", "setInstanceProperties", "getComponentKeys", "createPage", "setLayout", "setDescription", "importSvgFiles", "renameNodes"];
  if (added.includes(name)) return true;
  if (name === "createComponentInstance" || name === "listDesignSystemAssets") return true;
  if (name === "queryPageNodes") return Boolean(input.selector);
  if (name === "duplicateNode") return [input.x, input.y, input.parentId].some((value) => value !== undefined);
  const layout = (item = {}) => ["paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign", "noFill"].some((key) => item[key] !== undefined) || item.fillOpacity === 0 || (item.fillTokenId && item.fillOpacity !== undefined) || (item.strokeTokenId && item.strokeOpacity !== undefined);
  if (name === "composeFrame") return !!(layout(input.frame) || input.elements?.some((item) => layout(item) || (item.type === "text" && item.fillTokenId)));
  return ["createFrame", "createRectangle", "createEllipse", "styleNode"].includes(name) && layout(input);
}

// An action-specific capability supplements the batch format and size checks.
function designCapability(name, input) {
  if (name === "setConstraints" || (name === "runBatch" && Array.isArray(input?.steps) &&
      input.steps.some((step) => step?.action === "setConstraints"))) return "constraints-v1";
  if (["setVariableMode", "setInstanceExposure", "addVariantInteractions"].includes(name) ||
      (name === "queryPageNodes" && (input?.nodeIds !== undefined || input?.collectionId !== undefined))) return "design-system-v2";
}

// Independent opt-ins can occur together (including in a batch).
function featureCapabilities(name, input) {
  const required = [];
  if (name === "replaceVectorShapes") required.push("vector-replacement-v1");
  if (input?.index !== undefined && ["moveResizeReparent", "duplicateNode", "createComponentInstance",
      "createFrame", "createText", "createRectangle", "createEllipse", "importSvg", "placeLocalImage"].includes(name)) {
    required.push("layer-index-v1");
  }
  if (name === "queryPageNodes" && (input?.fields !== undefined || input?.detail !== undefined || input?.countOnly !== undefined)) required.push("compact-nodes-v1");
  if (["createComponents", "setInstanceProperties"].includes(name) && input?.detail !== undefined) required.push("compact-writes-v1");
  if (name === "readComponentProperties") required.push("read-properties-v1");
  if (name === "previewStructure" || input?.acceptLossRisk !== undefined ||
      (name === "runBatch" && Array.isArray(input?.steps) && input.steps.some((step) => step?.input?.acceptLossRisk !== undefined))) {
    required.push("structure-warnings-v1");
  }
  if (name === "runBatch" && Array.isArray(input?.steps)) {
    const indexed = input.steps.some((step) => step?.input?.index !== undefined);
    if (input.requireExtendedActions || indexed || input.steps.some((step) =>
      ["duplicateNode", "moveResizeReparent", "bindVariables"].includes(step?.action))) required.push("ordered-batch-edits-v1");
    if (indexed) required.push("layer-index-v1");
  }
  return required;
}

function designEditTarget(name, input) {
  if (name === "setVariableMode" || name === "setConstraints") return input.nodeId;
  if (name === "setInstanceExposure") return input.instanceId;
  if (name === "addVariantInteractions") return input.sourceId;
}

function needsBatchV2(input) {
  return input?.detail !== undefined || input?.includeIds !== undefined ||
    (Array.isArray(input?.steps) && input.steps.some((step) =>
      step?.action === "importSvgFiles" || step?.action === "setInstanceProperties" ||
      (step?.action === "createComponents" && !Array.isArray(step.input?.nodeIds))));
}

function unknownBatchOutcome(pageId) {
  return `Batch outcome is unknown. Inspect page ${pageId} to see what landed before retrying only missing edits.`;
}

function unknownVectorOutcome({ pageId, items }) {
  return `Vector replacement outcome is unknown. Inspect page ${pageId} for temporary artwork and uncertain nodes ${items.map((item) => item.nodeId).join(", ")} before retrying.`;
}

function batchWrites(steps) {
  return steps.reduce((count, step) => count + (batchActions[step.action]?.writes(step.input) ?? 0), 0);
}

function needsBatchV3(input) {
  return Array.isArray(input?.steps) && (input.steps.length > 12 || batchWrites(input.steps) > 32);
}

function smallBatchLimit({ steps }) {
  return `Requested ${steps.length} steps and ${batchWrites(steps)} direct writes. Split into calls of at most 12 steps and 32 direct writes. Nothing was written.`;
}

function checkDesignPlugin(name, input, info) {
  for (const capability of [designCapability(name, input), ...featureCapabilities(name, input)]) {
    if (!capability || info?.capabilities?.includes(capability)) continue;
    throw new Error(`The Figma plugin (version ${info?.pluginVersion ?? "unknown"}) lacks ${capability}. Reopen Local MCP Bridge from the updated manifest and recheck plugin.capabilities in figma_bridge_status. No command was sent.`);
  }
  if (name === "replaceVectorShapes" && info?.pluginVersion !== bridgeVersion) {
    throw new Error("Vector replacement requires matching MCP and Figma plugin versions. No command was sent.");
  }
  if (name === "runBatch" && needsBatchV3(input) && !info?.capabilities?.includes("ordered-batch-v3")) {
    throw new Error(`Larger batches require ordered-batch-v3 on the owner and plugin. ${smallBatchLimit(input)} No command was sent.`);
  }
  if (name === "runBatch" && needsBatchV2(input) && !info?.capabilities?.includes("ordered-batch-v2")) {
    throw new Error("This batch requires ordered-batch-v2. Update and reopen the Figma plugin. No command was sent.");
  }
  if (name === "runBatch" && !info?.capabilities?.includes("ordered-batch-v1")) {
    throw new Error("Reopen Local MCP Bridge in Figma to load ordered batches; no command was sent.");
  }
  if (needsDesignSystemTools(name, input) && !info?.capabilities?.includes("design-system-v1")) {
    throw new Error("The connected Figma plugin does not support the updated design-system tools. Reopen Local MCP Bridge in Figma; no command was sent.");
  }
}

function sendLocalCommand(name, input, timeoutMs = 30_000) {
  const liveSessions = activeSessions();
  if (liveSessions.length === 0) {
    throw new Error("No Figma plugin is connected. Open Local MCP Bridge in the target Figma file and leave its status panel open; it connects automatically.");
  }
  if (liveSessions.length > 1) {
    throw new Error("More than one Figma plugin is connected. Keep only the target file's bridge plugin connected.");
  }

  const session = liveSessions[0];
  checkDesignPlugin(name, input, session.info);
  if (name === "replaceVectorShapes") {
    const { contextId, pageId, items } = vectorWireSchema.parse(input);
    if (contextId !== session.batchContextId || pageId !== session.info.pageId ||
        session.initialFileKey !== session.info.fileKey || session.info.editorType !== "figma") {
      throw new Error("The Figma Design connection or page changed. Recheck figma_bridge_status. No command was sent.");
    }
    // Paths are never resolved on behalf of an HTTP caller. Screen proxy payloads again here.
    let total = 0;
    for (const { nodeId, svg } of items) {
      const size = Buffer.byteLength(svg);
      if (size > maxSvgFileBytes || (total += size) > maxSvgBatchBytes) throw new Error("SVG limit exceeded (2 MiB each, 24 MiB total).");
      assertSafeSvg(svg, `SVG for ${nodeId}`);
    }
    input = { pageId, items, fileKey: session.info.fileKey ?? null };
  } else if (name === "runBatch") {
    input = batchInputSchema.parse(input);
    if (input.contextId !== session.batchContextId || input.pageId !== session.info?.pageId) {
      throw new Error("The target Figma connection or page changed. Confirm bridge status and inspect the page before running a batch; no command was sent.");
    }
    const { contextId: _, ...canvasInput } = input;
    // Only the owner can negotiate expanded source lookup with its current session.
    input = session.info.capabilities.includes("ordered-batch-edits-v1") &&
      canvasInput.steps.some((step) => ["createComponentInstance", "setInstanceProperties"].includes(step.action))
      ? { ...canvasInput, extendedSources: true } : canvasInput;
  } else if (designCapability(name, input) || (name === "queryPageNodes" && featureCapabilities(name, input).length)) {
    input = designInputSchemas[name].parse(input);
  }
  const id = randomUUID();
  const command = { id, name, input };
  const vectorRecovery = name === "replaceVectorShapes" ? unknownVectorOutcome(input) : undefined;
  const result = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      session.pending.delete(id);
      const queuedIndex = session.queue.findIndex((queued) => queued.id === id);
      if (queuedIndex !== -1) session.queue.splice(queuedIndex, 1);
      const outcome = queuedIndex !== -1
        ? "The command was not dispatched and has been removed from the queue. Confirm the bridge plugin is still open and connected."
        : name === "runBatch" ? `The batch was dispatched. ${unknownBatchOutcome(input.pageId)}`
        : vectorRecovery ? `The command was dispatched. ${vectorRecovery}`
        : "The command was dispatched, so its outcome is unknown. Re-read the affected Figma state before retrying.";
      reject(new Error(`Figma did not respond within ${Math.round(timeoutMs / 1_000)} seconds. ${outcome}`));
    }, timeoutMs);
    session.pending.set(id, { resolve, reject, timeout, vectorRecovery, designNodeId: designEditTarget(name, input), ...(name === "runBatch" ? { batchPageId: input.pageId } : {}) });
  });
  session.queue.push(command);
  completePoll(session);
  return result;
}

function connectedSession() {
  const liveSessions = activeSessions();
  if (liveSessions.length === 0) {
    throw new Error("No Figma plugin is connected. Open Local MCP Bridge in the target Figma file and leave its status panel open; it connects automatically.");
  }
  if (liveSessions.length > 1) {
    throw new Error("More than one Figma plugin is connected. Keep only the target file's bridge plugin connected.");
  }
  return liveSessions[0];
}

async function sendTrackedLocalCommand(name, input, options = {}) {
  const session = connectedSession();
  checkDesignPlugin(name, input, session.info);
  if (!session.info?.capabilities?.includes(compositionImageCapability)) {
    const error = new Error("The connected Figma plugin does not support tracked composition image verification. Reload the updated Local MCP Bridge development plugin in Figma before composing.");
    error.code = "PLUGIN_UPDATE_REQUIRED";
    throw error;
  }
  const { operation } = createTrackedOperation(session, name, input, options.operationId);
  if (options.waitForCompletion === false) return operationSnapshot(operation, false);
  const result = await waitForOperation(operation, options.timeoutMs ?? 300_000);
  return result && typeof result === "object" && !Array.isArray(result) ? { operationId: operation.id, ...result } : { operationId: operation.id, result };
}

async function ownerRequest(pathname, options = {}, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://${host}:${port}${pathname}`, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { throw new Error(`Bridge owner returned an invalid response for ${pathname}.`); }
    }
    if (!response.ok) {
      const error = new Error(typeof data.error === "string" ? data.error : `Bridge owner returned HTTP ${response.status} for ${pathname}.`);
      error.ownerRejected = true;
      if (data.code) error.code = data.code;
      if (data.operationId) error.operationId = data.operationId;
      throw error;
    }
    return data;
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`Bridge owner did not respond within ${Math.round(timeoutMs / 1_000)} seconds.`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function bridgeStatusForMcp() {
  await initialBridgeRole;
  const role = bridgeRole;
  const status = role === "owner" ? bridgeStatusSnapshot() : await proxyOwnerStatus();
  const { bridge, plugin } = status;
  const warnings = [];
  if (bridge.recentReconnects?.length >= 2) {
    warnings.push("Unstable plugin connection. Repeated reconnects in the last five minutes. Check the active page, refresh the batch context and inspect uncertain writes before continuing.");
  }
  const missing = (side) => sharedCapabilities.filter((cap) => !side.capabilities?.includes(cap));
  const ownerMissing = missing(bridge);
  if (role === "proxy" && (bridge.version !== bridgeVersion || ownerMissing.length)) {
    const reason = ownerMissing.length ? `Owner lacks ${ownerMissing.join(", ")}.` : "Owner and proxy versions differ.";
    warnings.push(`${reason} ${ownerRestartHint(bridge, ownerMissing.length > 0)}`);
  }
  if (plugin) {
    const pluginMissing = missing(plugin);
    if (pluginMissing.length || (plugin.pluginVersion !== bridgeVersion && plugin.pluginVersion !== bridge.version)) {
      const reason = pluginMissing.length ? `Plugin lacks ${pluginMissing.join(", ")}.` : "Plugin and MCP versions differ.";
      warnings.push(`${reason} Reopen Local MCP Bridge in Figma from the matching manifest and check figma_bridge_status again.`);
    }
  }
  return {
    ...status,
    mcpProcess: {
      role, version: bridgeVersion, processId: process.pid, parentProcessId: launchParentPid,
      ...(role === "proxy" ? { ownerProcessId: bridge.processId } : {}),
    },
    ...(warnings.length ? { warnings } : {}),
  };
}

async function sendCommand(name, input, timeoutMs = 30_000) {
  await initialBridgeRole;
  if (bridgeRole === "owner") return sendLocalCommand(name, input, timeoutMs);
  await requireDesignOwner(name, input);
  try {
    const response = await ownerRequest("/v1/mcp-command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, timeoutMs }),
    }, timeoutMs + 5_000);
    return response.result;
  } catch (error) {
    if (name === "replaceVectorShapes" && !error.ownerRejected) {
      throw new Error(`${error.message} ${unknownVectorOutcome(input)}`);
    }
    if (name === "runBatch" && !error.ownerRejected) {
      throw new Error(`${error.message} ${unknownBatchOutcome(input.pageId)}`);
    }
    const target = designEditTarget(name, input);
    if (target && !error.ownerRejected) throw new Error(`${error.message} Edit outcome is unknown. Inspect node ${target} before retrying.`);
    if (!error.ownerRejected) throw new Error(`${error.message} Command outcome is unknown. Inspect the affected state before retrying writes.`);
    throw error;
  }
}

async function sendTrackedCommand(name, input, options = {}) {
  // Retain the recovery key even if the owner accepts a command but its reply is lost.
  const operationId = options.operationId ?? randomUUID();
  try {
    await initialBridgeRole;
    if (bridgeRole === "owner") return await sendTrackedLocalCommand(name, input, { ...options, operationId });
    await requireTrackedOwner();
    await requireDesignOwner(name, input);
    const timeoutMs = options.timeoutMs ?? 300_000;
    const response = await ownerRequest("/v1/mcp-command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, timeoutMs, tracked: true, operationId, waitForCompletion: options.waitForCompletion !== false }),
    }, options.waitForCompletion === false ? 10_000 : timeoutMs + 5_000);
    return response.result;
  } catch (error) {
    error.operationId = operationId;
    throw error;
  }
}

async function operationStatusForMcp(operationId, includeResult) {
  await initialBridgeRole;
  if (bridgeRole === "owner") return operationSnapshot(getOperation(operationId), includeResult);
  await requireTrackedOwner();
  const response = await ownerRequest("/v1/mcp-operation-status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operationId, includeResult }),
  });
  return response.operation;
}

function listenerCheck() {
  return `On macOS, check the listener and parent PID with lsof -nP -R -iTCP:${port} -sTCP:LISTEN.`;
}

async function proxyOwnerStatus() {
  try {
    const status = await ownerRequest("/v1/status");
    if (!status?.bridge || typeof status.bridge !== "object") throw new Error("Missing bridge status.");
    return status;
  } catch (error) {
    throw new Error(`Cannot identify the Figma bridge owner at ${host}:${port}. ${error.message} ${listenerCheck()}`);
  }
}

function ownerRestartHint(owner, missingCapability = true) {
  const restart = missingCapability
    ? "Restart the owning client's figma_local process using the updated build"
    : "Check the owner and proxy bundle paths and restart the client running the stale build";
  return `Bridge owner PID ${owner.processId ?? "unknown"} on ${host}:${port} reports version ${owner.version ?? "unknown"}. ` +
    `This MCP process is a proxy (PID ${process.pid}, version ${bridgeVersion}). Restarting only the proxy leaves the owner running. ` +
    `${listenerCheck()} ${restart}, then recheck figma_bridge_status.`;
}

async function requireDesignOwner(name, input) {
  const design = designCapability(name, input);
  const features = featureCapabilities(name, input);
  if (!features.length && !design && name !== "runBatch" && !needsDesignSystemTools(name, input)) return;
  const status = await proxyOwnerStatus();
  const requireCapability = (capability) => {
    if (status.bridge.capabilities?.includes(capability)) return;
    const limit = capability === "ordered-batch-v3" ? `${smallBatchLimit(input)} ` : "";
    throw new Error(`Owner lacks ${capability}. ${limit}${ownerRestartHint(status.bridge)} No command was sent.`);
  };
  features.forEach(requireCapability);
  if (name === "replaceVectorShapes" && (status.bridge.version !== bridgeVersion || !status.connected || !status.plugin)) {
    throw new Error("Vector replacement needs a matching owner version and one connected plugin. Check figma_bridge_status. No command was sent.");
  }
  if (design) requireCapability(design);
  if (name === "runBatch") {
    if (needsBatchV3(input)) requireCapability("ordered-batch-v3");
    if (needsBatchV2(input)) requireCapability("ordered-batch-v2");
    requireCapability("ordered-batch-v1");
  }
  else if (needsDesignSystemTools(name, input)) requireCapability("design-system-v1");
  if ((features.length || design || (name === "runBatch" && needsBatchV3(input))) && status.connected) checkDesignPlugin(name, input, status.plugin);
}
async function requireTrackedOwner() {
  const status = await proxyOwnerStatus();
  if (!status.bridge?.capabilities?.includes(trackedCompositionCapability)) {
    const error = new Error(`The running bridge owner does not support tracked compositions. ${ownerRestartHint(status.bridge)} No command was sent.`);
    error.code = "BRIDGE_UPDATE_REQUIRED";
    throw error;
  }
}

function output(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function imageOutput(data) {
  const { imageBase64, mimeType, ...metadata } = data;
  return {
    content: [
      { type: "text", text: JSON.stringify(metadata, null, 2) },
      { type: "image", data: imageBase64, mimeType },
    ],
  };
}

function safeFileStem(value) {
  const stem = String(value ?? "figma-frame")
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._ -]+/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 100);
  return stem || "figma-frame";
}

async function writePngExport(data) {
  const { imageBase64, mimeType, nodeName, ...metadata } = data;
  if (mimeType !== "image/png" || typeof imageBase64 !== "string") throw new Error("Figma did not return a valid PNG export.");
  const bytes = Buffer.from(imageBase64, "base64");
  if (bytes.length === 0) throw new Error("Figma returned an empty PNG export.");
  if (bytes.length > 50 * 1024 * 1024) throw new Error("PNG export exceeds the 50 MB local safety limit. Reduce maxDimension or scale.");
  await mkdir(exportDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${safeFileStem(nodeName)}-${timestamp}-${randomUUID().slice(0, 8)}.png`;
  const path = join(exportDirectory, filename);
  await writeFile(path, bytes, { flag: "wx" });
  return { ...metadata, nodeName, path, bytes: bytes.length };
}

function imageMimeType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

const maxImageBytes = 25 * 1024 * 1024;

function ipv4Number(address) {
  if (isIP(address) !== 4) return null;
  return address.split(".").reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    const inSubnet = (subnet, prefix) => {
      const base = ipv4Number(subnet);
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      return (value & mask) === (base & mask);
    };
    const nonPublic = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
      ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
      ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
      ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
    ];
    return !nonPublic.some(([subnet, prefix]) => inSubnet(subnet, prefix));
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    // Only global unicast 2000::/3 is allowed. This excludes loopback,
    // link-local, unique-local, multicast, and IPv4-mapped addresses.
    if (!/^2[0-9a-f]{3}:/i.test(normalized)) return false;
    if (normalized.startsWith("2001:db8:") || normalized.startsWith("2001:10:") || normalized.startsWith("2001:20:")) return false;
    return true;
  }
  return false;
}

async function requestRemoteImage(url, address) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: "GET",
      headers: {
        accept: "image/png,image/jpeg,image/gif,image/webp",
        "user-agent": "Figma Local Bridge",
      },
      lookup: (_hostname, options, callback) => options?.all
        ? callback(null, [address])
        : callback(null, address.address, address.family),
      servername: url.hostname,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        resolve({ redirect: location });
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`Image URL returned HTTP ${status}.`));
        return;
      }
      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > maxImageBytes) {
        response.resume();
        reject(new Error("Remote image exceeds the 25 MB safety limit."));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxImageBytes) {
          response.destroy(new Error("Remote image exceeds the 25 MB safety limit."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ bytes: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    request.setTimeout(15_000, () => request.destroy(new Error("Remote image request timed out.")));
    request.on("error", reject);
    request.end();
  });
}

async function readRemoteImage(inputUrl) {
  let url;
  try { url = new URL(inputUrl); } catch { throw new Error("Image URL must be a valid HTTPS URL."); }
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Image URL must use HTTPS and must not include embedded credentials.");
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new Error("Image URL must resolve only to public IP addresses.");
    }
    const response = await requestRemoteImage(url, addresses[0]);
    if (response.bytes) return { bytes: response.bytes, sourceUrl: `${url.origin}${url.pathname}` };
    if (!response.redirect || redirects === 5) throw new Error("Image URL redirected too many times or omitted its destination.");
    url = new URL(response.redirect, url);
  }
  throw new Error("Image URL redirected too many times.");
}

async function localImageInput(input) {
  const hasPath = typeof input.path === "string" && input.path.trim().length > 0;
  const hasUrl = typeof input.url === "string" && input.url.trim().length > 0;
  if (hasPath === hasUrl) throw new Error("Provide exactly one absolute local path or HTTPS image URL.");
  let bytes;
  let sourcePath;
  if (hasPath) {
    if (!isAbsolute(input.path)) throw new Error("Local image path must be absolute.");
    bytes = await readFile(input.path);
    sourcePath = input.path;
    if (bytes.length > maxImageBytes) throw new Error("The approved local image exceeds the 25 MB safety limit.");
  } else {
    const remote = await readRemoteImage(input.url.trim());
    bytes = remote.bytes;
    sourcePath = remote.sourceUrl;
  }
  if (bytes.length === 0) throw new Error("The approved image is empty.");
  const mimeType = imageMimeType(bytes);
  if (!mimeType) throw new Error("Image must be a valid PNG, JPEG, GIF, or WebP file.");
  const { path, url, ...rest } = input;
  return { ...rest, sourcePath, mimeType, imageBase64: bytes.toString("base64") };
}

async function localizeBatchExports(data) {
  const exports = [];
  for (const item of data.exports ?? []) {
    if (item.error || !item.result) {
      exports.push(item);
      continue;
    }
    try {
      exports.push({ frameId: item.frameId, result: await writePngExport(item.result) });
    } catch (error) {
      exports.push({ frameId: item.frameId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    ...data,
    exports,
    verificationComplete: data.verificationComplete !== false
      && data.audits?.every((item) => !item.error) !== false
      && (data.imageAudit?.warningCount ?? 0) === 0
      && exports.every((item) => !item.error),
  };
}

const maxSvgFileBytes = 2 * 1024 * 1024;
const maxSvgBatchBytes = 24 * 1024 * 1024;

// Rejects SVG markup that could run code or pull in anything from outside the file.
function assertSafeSvg(markup, label = "SVG") {
  const text = markup.trim();
  if (!/^(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE\s+svg[^>[]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) throw new Error(`${label} must contain an <svg> document.`);
  const rules = [
    [/<\s*script\b/i, "a <script> element"],
    [/<\s*(iframe|foreignObject|embed|object)\b/i, "an iframe, foreignObject, embed or object element"],
    [/<\s*image\b/i, "an <image> element"],
    [/\son[a-z]+\s*=/i, "an on* event attribute"],
    [/javascript\s*:/i, "a javascript: URL"],
    [/<!ENTITY/i, "an entity declaration"],
    [/@import\b/i, "a CSS @import"],
  ];
  for (const [pattern, description] of rules) if (pattern.test(text)) throw new Error(`${label} contains ${description}, which is not allowed.`);
  for (const match of text.matchAll(/(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gis)) {
    if (!match[2].trim().startsWith("#")) throw new Error(`${label} has an href to "${match[2].trim().slice(0, 60)}"; only internal #fragment references are allowed.`);
  }
  for (const match of text.matchAll(/url\(\s*(["']?)([^)"']*)\1\s*\)/gi)) {
    if (!match[2].trim().startsWith("#")) throw new Error(`${label} has a url() pointing at "${match[2].trim().slice(0, 60)}"; only internal #fragment references are allowed.`);
  }
  return text;
}

// Reads one SVG from disk exactly as stored (UTF-8, no rewriting) after the safety checks.
async function readSvgFile(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`SVG path must be absolute: ${path}`);
  if (!/\.svg$/i.test(path)) throw new Error(`SVG path must end in .svg: ${path}`);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`SVG path is not a file: ${path}`);
  if (info.size > maxSvgFileBytes) throw new Error(`${path} is ${info.size} bytes; SVG files may be at most 2 MB.`);
  const bytes = await readFile(path);
  if (bytes.length === 0) throw new Error(`${path} is empty.`);
  if (bytes.length > maxSvgFileBytes) throw new Error(`${path} is ${bytes.length} bytes; SVG files may be at most 2 MB.`);
  let markup;
  try { markup = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`${path} is not valid UTF-8.`); }
  assertSafeSvg(markup, path);
  return { svg: markup, bytes: bytes.length };
}

function svgFileStem(path) {
  return path.split(/[\\/]/).pop().replace(/\.svg$/i, "");
}

function failure(error) {
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

function structuredFailure(code, error, details = {}) {
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code, message: error instanceof Error ? error.message : String(error), ...details } }, null, 2) }],
    isError: true,
  };
}

function requireCompositionResult(data, requestedElementCount, requiredImageCount) {
  const createdCount = Array.isArray(data?.createdNodeIds) ? data.createdNodeIds.length : 0;
  const elementCount = Array.isArray(data?.elements) ? data.elements.length : 0;
  if (!data?.frame?.id || createdCount !== requestedElementCount + 1 || elementCount !== requestedElementCount) {
    const error = new Error(`Figma returned an incomplete composition: expected one root frame and ${requestedElementCount} native elements, received ${createdCount} created node IDs and ${elementCount} element records.`);
    error.code = "COMPOSITION_EMPTY_OR_INCOMPLETE";
    throw error;
  }
  const audit = data.imageAudit;
  if (!audit || !Number.isSafeInteger(audit.requiredCount) || audit.requiredCount < 0
    || !Number.isSafeInteger(audit.filledCount) || audit.filledCount < 0 || audit.filledCount > audit.requiredCount
    || !Number.isSafeInteger(audit.warningCount) || audit.warningCount < 0
    || !Array.isArray(audit.warnings) || audit.warningCount !== audit.warnings.length
    || audit.warningCount !== audit.requiredCount - audit.filledCount
    || (requiredImageCount !== undefined && audit.requiredCount !== requiredImageCount)
    || (audit.warningCount > 0 && (data.verificationComplete !== false || data.archived))) {
    const error = new Error("Figma returned missing or inconsistent required-image audit evidence.");
    error.code = "COMPOSITION_IMAGE_AUDIT_INVALID";
    throw error;
  }
  return data;
}

const nodeId = z.string().trim().min(1).max(200);
const tokenId = z.string().trim().min(1).max(300);
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex colour such as #334455.");
const opacity = z.number().finite().min(0).max(1);
const collisionPolicy = z.enum(["reject", "report", "ignore"]);
const layerIndex = z.number().int().nonnegative().optional()
  .describe("Final child position, 0 at the back. Requires layer-index-v1 on both owner and plugin. Omit to keep the usual order.");
const position = {
  x: z.number().finite().min(-100_000).max(100_000).default(0),
  y: z.number().finite().min(-100_000).max(100_000).default(0),
};
const visualStyle = {
  fillColor: hexColor.optional().describe("Solid fill colour in #RRGGBB."),
  fillTokenId: tokenId.optional().describe("Optional local Figma colour-variable ID to bind to the solid fill. Prefer this after creating named colour tokens."),
  fillOpacity: opacity.optional().describe("Fill opacity from 0 to 1, applied to a fill colour or token. A fillOpacity of 0 with no fillColor or fillTokenId removes the fill."),
  noFill: z.boolean().optional().describe("Remove all fills, for an unfilled shape or frame. Cannot be combined with fillColor or fillTokenId."),
  strokeColor: hexColor.optional().describe("Solid stroke colour in #RRGGBB."),
  strokeTokenId: tokenId.optional().describe("Optional local Figma colour-variable ID to bind to the solid stroke. Prefer this after creating named colour tokens."),
  strokeOpacity: opacity.optional().describe("Stroke opacity from 0 to 1."),
  strokeWeight: z.number().finite().min(0).max(1_000).optional(),
  opacity: opacity.optional().describe("Whole-node opacity from 0 to 1."),
  cornerRadius: z.number().finite().min(0).max(10_000).optional(),
  clipsContent: z.boolean().optional(),
};
const layoutSizing = z.enum(["FIXED", "HUG", "FILL"]);
const primaryAxisAlign = z.enum(["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]);
const counterAxisAlign = z.enum(["MIN", "CENTER", "MAX", "BASELINE"]);
const sidePaddingValue = z.number().finite().min(0).max(1_000);
const frameLayoutExtras = {
  paddingTop: sidePaddingValue.optional().describe("Per-side padding; overrides padding for this side. Needs horizontal or vertical layout."),
  paddingRight: sidePaddingValue.optional(),
  paddingBottom: sidePaddingValue.optional(),
  paddingLeft: sidePaddingValue.optional(),
  primaryAxisSizing: layoutSizing.optional().describe("Auto-layout size along the layout direction: FIXED, HUG, or FILL (FILL needs an auto-layout parent)."),
  counterAxisSizing: layoutSizing.optional().describe("Auto-layout size across the layout direction: FIXED, HUG, or FILL (FILL needs an auto-layout parent)."),
  primaryAxisAlign: primaryAxisAlign.optional().describe("Align children along the layout direction."),
  counterAxisAlign: counterAxisAlign.optional().describe("Align children across the layout direction. BASELINE needs a horizontal layout."),
};
const readDetail = z.enum(["summary", "full"]).default("summary");
const textCase = z.enum(["original", "upper", "lower", "title", "small-caps"]);
const textStyleFields = {
  fontFamily: z.string().trim().min(1).max(200).optional(),
  fontStyle: z.string().trim().min(1).max(200).optional(),
  fontSize: z.number().finite().min(1).max(1_000).optional(),
  lineHeight: z.number().finite().min(1).max(2_000).optional(),
  letterSpacing: z.number().finite().min(-1_000).max(1_000).optional(),
  textCase: textCase.optional().describe("Apply character casing typographically without changing the stored text."),
  fillColor: hexColor.optional(),
  fillOpacity: opacity.optional(),
};
const styledSpan = z.object({
  start: z.number().int().min(0).max(100_000),
  end: z.number().int().min(1).max(100_000),
  ...textStyleFields,
}).refine((span) => span.end > span.start, "Styled span end must be greater than start.");
const imageTransform = z.array(z.tuple([z.number().finite(), z.number().finite(), z.number().finite()])).length(2);
const composeImageFields = {
  imageSourceNodeId: nodeId.optional().describe("Existing Figma node whose image fill should be copied directly into this composed element."),
  imageScaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).optional(),
  imageTransform: imageTransform.optional().describe("Optional Figma 2×3 crop transform; requires imageSourceNodeId and forces CROP mode."),
  imageRequired: z.boolean().default(false).describe("Mark this as a required image area. Verification remains incomplete if it has no image fill."),
};
const composeFrameElement = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("frame"), key: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(200),
    parentKey: z.string().trim().min(1).max(100).optional(), width: z.number().finite().min(1).max(10_000), height: z.number().finite().min(1).max(10_000),
    ...position, layout: z.enum(["none", "horizontal", "vertical"]).default("none"), itemSpacing: z.number().finite().min(0).max(1_000).default(0), padding: z.number().finite().min(0).max(1_000).default(0), ...frameLayoutExtras, ...visualStyle, ...composeImageFields,
  }),
  z.object({
    type: z.literal("rectangle"), key: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(200),
    parentKey: z.string().trim().min(1).max(100).optional(), width: z.number().finite().min(1).max(10_000), height: z.number().finite().min(1).max(10_000), ...position, ...visualStyle, ...composeImageFields,
  }),
  z.object({
    type: z.literal("text"), key: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(200).optional(),
    parentKey: z.string().trim().min(1).max(100).optional(), text: z.string().max(100_000), ...position,
    width: z.number().finite().min(1).max(10_000).optional(), textAlign: z.enum(["left", "center", "right"]).optional(),
    fontFamily: z.string().trim().min(1).max(200).default("Inter"), fontStyle: z.string().trim().min(1).max(200).default("Regular"), fontSize: z.number().finite().min(1).max(1_000).default(16),
    textCase: textCase.default("original"),
    lineHeight: z.number().finite().min(1).max(2_000).optional(), letterSpacing: z.number().finite().min(-1_000).max(1_000).optional(), fillColor: hexColor.optional(), fillTokenId: tokenId.optional().describe("Optional local Figma colour-variable ID to bind to the text fill."), fillOpacity: opacity.optional(), opacity: opacity.optional(),
    spans: z.array(styledSpan).max(100).default([]),
  }),
]);

const preferenceCategory = z.enum(["component", "style", "token", "typography", "layout", "copy", "asset", "general"]);
const preferenceScope = z.object({
  project: z.string().trim().min(1).max(200).optional(),
  documentType: z.string().trim().min(1).max(200).optional(),
  context: z.string().trim().min(1).max(300).optional(),
});
const preferenceAsset = z.object({
  role: z.string().trim().min(1).max(200).optional(),
  componentId: nodeId.optional(),
  componentKey: z.string().trim().min(1).max(300).optional(),
  componentName: z.string().trim().min(1).max(300).optional(),
  styleId: nodeId.optional(),
  styleKey: z.string().trim().min(1).max(300).optional(),
  styleName: z.string().trim().min(1).max(300).optional(),
  tokenId: tokenId.optional(),
  tokenName: z.string().trim().min(1).max(300).optional(),
  variantProperties: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});
const storedPreference = z.object({
  id: z.string().uuid(),
  designSystem: z.string().trim().min(1).max(300),
  category: preferenceCategory,
  rule: z.string().trim().min(1).max(2_000),
  scope: preferenceScope,
  asset: preferenceAsset.optional(),
  rationale: z.string().trim().min(1).max(1_000).optional(),
  source: z.string().trim().min(1).max(500),
  status: z.literal("confirmed"),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
const preferenceHistoryEntry = z.object({
  revision: z.number().int().min(1),
  previousRevision: z.number().int().min(0),
  changedAt: z.string().datetime(),
  action: z.enum(["create", "update", "delete", "revert"]),
  preferenceId: z.string().uuid().nullable(),
  preferences: z.array(storedPreference).max(1_000),
});
const preferenceStore = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(0),
  updatedAt: z.string().datetime().nullable(),
  preferences: z.array(storedPreference).max(1_000),
  history: z.array(preferenceHistoryEntry).max(50),
});

function emptyPreferenceStore() {
  return { schemaVersion: 1, revision: 0, updatedAt: null, preferences: [], history: [] };
}

async function readPreferenceStore() {
  let contents;
  try {
    contents = await readFile(preferencesPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return emptyPreferenceStore();
    throw error;
  }
  try {
    return preferenceStore.parse(JSON.parse(contents));
  } catch (error) {
    throw new Error(`The local preference file is invalid and was not changed: ${preferencesPath}. ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writePreferenceStore(store) {
  await mkdir(preferencesDirectory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(preferencesDirectory, `preferences.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify(preferenceStore.parse(store), null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, preferencesPath);
}

async function withPreferenceLock(callback) {
  await mkdir(preferencesDirectory, { recursive: true, mode: 0o700 });
  let handle;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      handle = await open(preferencesLockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid} ${Date.now()}\n`);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const lockStatus = await stat(preferencesLockPath);
        if (Date.now() - lockStatus.mtimeMs > 15_000) await unlink(preferencesLockPath);
      } catch (lockError) {
        if (lockError?.code !== "ENOENT") throw lockError;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (!handle) throw new Error("The user-preference store is busy. Re-read preferences and try again.");
  try {
    return await callback();
  } finally {
    await handle.close().catch(() => {});
    await unlink(preferencesLockPath).catch(() => {});
  }
}

function assertPreferenceRevision(store, expectedRevision) {
  if (store.revision !== expectedRevision) {
    throw new Error(`Preference revision changed from ${expectedRevision} to ${store.revision}. Call figma_get_user_preferences again before updating.`);
  }
}

function preferenceSummary(item) {
  const scope = [item.scope.project, item.scope.documentType, item.scope.context].filter(Boolean);
  const role = item.asset?.role ? ` (${item.asset.role})` : "";
  return `${item.designSystem} · ${item.category}${role}${scope.length ? ` · ${scope.join(" / ")}` : ""}: ${item.rule}`;
}

function filteredPreferences(store, input) {
  const query = input.query?.toLowerCase();
  return store.preferences.filter((item) => {
    if (input.designSystem && item.designSystem.toLowerCase() !== input.designSystem.toLowerCase()) return false;
    if (input.category && item.category !== input.category) return false;
    if (!query) return true;
    return JSON.stringify(item).toLowerCase().includes(query);
  });
}

async function getUserPreferences(input) {
  const store = await readPreferenceStore();
  const preferences = filteredPreferences(store, input);
  return {
    schemaVersion: store.schemaVersion,
    revision: store.revision,
    updatedAt: store.updatedAt,
    storagePath: preferencesPath,
    count: preferences.length,
    summary: preferences.map(preferenceSummary),
    preferences,
    ...(input.includeHistory ? { history: store.history.map(({ preferences: _snapshot, ...entry }) => entry) } : {}),
  };
}

function nextPreferenceStore(store, preferences, action, preferenceId) {
  const changedAt = new Date().toISOString();
  const revision = store.revision + 1;
  const history = [...store.history, {
    revision,
    previousRevision: store.revision,
    changedAt,
    action,
    preferenceId,
    preferences,
  }].slice(-50);
  return { schemaVersion: 1, revision, updatedAt: changedAt, preferences, history };
}

async function setUserPreference(input) {
  return withPreferenceLock(async () => {
    const store = await readPreferenceStore();
    assertPreferenceRevision(store, input.expectedRevision);
    const now = new Date().toISOString();
    const existingIndex = input.preferenceId ? store.preferences.findIndex((item) => item.id === input.preferenceId) : -1;
    if (input.preferenceId && existingIndex < 0) throw new Error(`Preference ${input.preferenceId} was not found. Re-read preferences before updating.`);
    const existing = existingIndex >= 0 ? store.preferences[existingIndex] : null;
    const preference = storedPreference.parse({
      id: existing?.id ?? randomUUID(),
      designSystem: input.designSystem,
      category: input.category,
      rule: input.rule,
      scope: input.scope,
      ...(input.asset ? { asset: input.asset } : {}),
      ...(input.rationale ? { rationale: input.rationale } : {}),
      source: input.source,
      status: "confirmed",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    const preferences = [...store.preferences];
    if (existingIndex >= 0) preferences[existingIndex] = preference;
    else preferences.push(preference);
    const next = nextPreferenceStore(store, preferences, existing ? "update" : "create", preference.id);
    await writePreferenceStore(next);
    return { revision: next.revision, updatedAt: next.updatedAt, storagePath: preferencesPath, preference, summary: preferenceSummary(preference) };
  });
}

async function deleteUserPreference(input) {
  return withPreferenceLock(async () => {
    const store = await readPreferenceStore();
    assertPreferenceRevision(store, input.expectedRevision);
    const deleted = store.preferences.find((item) => item.id === input.preferenceId);
    if (!deleted) throw new Error(`Preference ${input.preferenceId} was not found. Re-read preferences before deleting.`);
    const next = nextPreferenceStore(store, store.preferences.filter((item) => item.id !== input.preferenceId), "delete", input.preferenceId);
    await writePreferenceStore(next);
    return { revision: next.revision, updatedAt: next.updatedAt, storagePath: preferencesPath, deleted, remainingCount: next.preferences.length };
  });
}

async function revertUserPreferences(input) {
  return withPreferenceLock(async () => {
    const store = await readPreferenceStore();
    assertPreferenceRevision(store, input.expectedRevision);
    const targetPreferences = input.targetRevision === 0
      ? []
      : store.history.find((entry) => entry.revision === input.targetRevision)?.preferences;
    if (!targetPreferences) throw new Error(`Preference revision ${input.targetRevision} is not retained in local history.`);
    const next = nextPreferenceStore(store, structuredClone(targetPreferences), "revert", null);
    await writePreferenceStore(next);
    return { revision: next.revision, revertedToRevision: input.targetRevision, updatedAt: next.updatedAt, storagePath: preferencesPath, count: next.preferences.length, summary: next.preferences.map(preferenceSummary) };
  });
}

const designCandidate = z.object({
  candidateId: z.string().trim().min(1).max(300),
  designSystem: z.string().trim().min(1).max(300),
  assetType: z.enum(["component", "style", "token"]),
  name: z.string().trim().min(1).max(300),
  role: z.string().trim().min(1).max(200).optional(),
  key: z.string().trim().min(1).max(300).optional(),
  nodeId: nodeId.optional(),
});

function preferenceAppliesToScope(preference, input) {
  if (preference.scope.project && preference.scope.project.toLowerCase() !== input.project?.toLowerCase()) return false;
  if (preference.scope.documentType && preference.scope.documentType.toLowerCase() !== input.documentType?.toLowerCase()) return false;
  if (preference.scope.context && preference.scope.context.toLowerCase() !== input.context?.toLowerCase()) return false;
  return true;
}

function scoreDesignCandidate(candidate, preferences, input) {
  let score = 0;
  const matchedPreferenceIds = [];
  for (const preference of preferences) {
    if (!preferenceAppliesToScope(preference, input)) continue;
    if (preference.designSystem.toLowerCase() !== candidate.designSystem.toLowerCase()) continue;
    const asset = preference.asset;
    let match = 5;
    if (asset?.role && candidate.role && asset.role.toLowerCase() === candidate.role.toLowerCase()) match += 25;
    if (asset?.componentKey && candidate.key === asset.componentKey) match += 100;
    if (asset?.styleKey && candidate.key === asset.styleKey) match += 100;
    if (asset?.tokenId && candidate.key === asset.tokenId) match += 100;
    if (asset?.componentId && candidate.nodeId === asset.componentId) match += 90;
    if (asset?.styleId && candidate.nodeId === asset.styleId) match += 90;
    if (asset?.componentName && asset.componentName.toLowerCase() === candidate.name.toLowerCase()) match += 70;
    if (asset?.styleName && asset.styleName.toLowerCase() === candidate.name.toLowerCase()) match += 70;
    if (asset?.tokenName && asset.tokenName.toLowerCase() === candidate.name.toLowerCase()) match += 70;
    const searchable = `${preference.rule} ${preference.rationale ?? ""}`.toLowerCase();
    if (candidate.role && searchable.includes(candidate.role.toLowerCase())) match += 10;
    if (searchable.includes(input.intent.toLowerCase())) match += 10;
    if (match > 5 || !asset) {
      score += match;
      matchedPreferenceIds.push(preference.id);
    }
  }
  return { candidate, score, matchedPreferenceIds };
}

async function resolveDesignChoice(input) {
  const store = await readPreferenceStore();
  const scored = input.candidates
    .map((candidate) => scoreDesignCandidate(candidate, store.preferences, input))
    .sort((left, right) => right.score - left.score || left.candidate.name.localeCompare(right.candidate.name));
  if (scored.length === 1) {
    return { revision: store.revision, resolved: true, needsClarification: false, selected: scored[0].candidate, matchedPreferenceIds: scored[0].matchedPreferenceIds, reason: "Only one candidate was supplied." };
  }
  const top = scored[0];
  const tied = scored.filter((item) => item.score === top.score);
  if (top.score > 0 && tied.length === 1) {
    return { revision: store.revision, resolved: true, needsClarification: false, selected: top.candidate, matchedPreferenceIds: top.matchedPreferenceIds, reason: "One candidate matched the confirmed user preferences more strongly." };
  }
  return {
    revision: store.revision,
    resolved: false,
    needsClarification: true,
    intent: input.intent,
    question: `Multiple design-system choices are equally plausible for “${input.intent}”. Which should be used?`,
    candidates: tied.map((item) => ({ ...item.candidate, score: item.score, matchedPreferenceIds: item.matchedPreferenceIds })),
    instruction: "Do not edit until the user chooses. After the answer, offer to save it as a confirmed scoped preference so this tie does not recur.",
  };
}

async function readApiSettings() {
  let contents;
  try { contents = await readFile(apiSettingsPath, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return { defaultFileKey: null };
    throw error;
  }
  try {
    const parsed = JSON.parse(contents);
    return { defaultFileKey: typeof parsed.defaultFileKey === "string" ? normalizeFigmaFileKey(parsed.defaultFileKey) : null };
  } catch {
    throw new Error("The local Figma API settings file is invalid. Remove it before saving new API settings.");
  }
}

async function writeApiSettings(settings) {
  await mkdir(preferencesDirectory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(preferencesDirectory, `api-settings.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify({ schemaVersion: 1, defaultFileKey: settings.defaultFileKey }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, apiSettingsPath);
}

function validateFigmaAccessToken(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 4_000 || /\s/.test(value)) {
    throw new Error("Enter a valid Figma access token without spaces or line breaks.");
  }
  return value;
}

async function ownerCredentialToken() {
  return environmentFigmaAccessToken || await credentialStore.get();
}

async function ownerApiCredentialStatus() {
  const settings = await readApiSettings();
  if (environmentFigmaAccessToken) {
    return {
      configured: true,
      source: "environment",
      storage: { backend: "environment", label: "MCP environment", persisted: true, managedExternally: true, warning: null },
      defaultFileKey: configuredFigmaFileKey || settings.defaultFileKey,
      defaultFileKeySource: configuredFigmaFileKey ? "FIGMA_FILE_KEY" : settings.defaultFileKey ? "plugin setup" : null,
      capabilities: lastApiCapabilityCheck,
    };
  }
  const storage = await credentialStore.status();
  return {
    configured: storage.configured,
    source: storage.configured ? (storage.persisted ? "secure storage" : "session") : null,
    storage: { ...storage, managedExternally: false },
    defaultFileKey: configuredFigmaFileKey || settings.defaultFileKey,
    defaultFileKeySource: configuredFigmaFileKey ? "FIGMA_FILE_KEY" : settings.defaultFileKey ? "plugin setup" : null,
    capabilities: lastApiCapabilityCheck,
  };
}

async function apiCredentialStatusForMcp() {
  await initialBridgeRole;
  if (bridgeRole === "owner") return ownerApiCredentialStatus();
  return ownerRequest("/v1/api-credentials/internal-status");
}

async function testOwnerCommentAccess(fileKey) {
  if (!fileKey) {
    lastApiCapabilityCheck = { commentsRead: "not-tested", checkedAt: new Date().toISOString(), message: "Add a default Figma file URL or key to verify comment access." };
    return lastApiCapabilityCheck;
  }
  try {
    await ownerFigmaCommentsRequest(`/v1/files/${encodeURIComponent(fileKey)}/comments?as_md=true`);
    lastApiCapabilityCheck = { commentsRead: "verified", commentsWrite: "not-tested", checkedAt: new Date().toISOString(), message: "Comment reading is verified for this file. Write access is tested only when you intentionally post a comment." };
  } catch (error) {
    lastApiCapabilityCheck = { commentsRead: "unavailable", commentsWrite: "not-tested", checkedAt: new Date().toISOString(), message: error instanceof Error ? error.message : "Figma comment access could not be verified." };
  }
  return lastApiCapabilityCheck;
}

async function saveOwnerApiCredentials(input) {
  if (environmentFigmaAccessToken) throw new Error("FIGMA_ACCESS_TOKEN is managed by the MCP environment. Remove it there before switching to plugin-managed credentials.");
  const accessToken = validateFigmaAccessToken(input.accessToken);
  const defaultFileKey = input.fileKey ? normalizeFigmaFileKey(input.fileKey) : null;
  const persistence = await credentialStore.set(accessToken);
  await writeApiSettings({ defaultFileKey });
  await testOwnerCommentAccess(defaultFileKey);
  return { ...(await ownerApiCredentialStatus()), saved: true, persisted: persistence.persisted };
}

async function clearOwnerApiCredentials() {
  if (environmentFigmaAccessToken) throw new Error("FIGMA_ACCESS_TOKEN is managed by the MCP environment and cannot be removed from the plugin.");
  await credentialStore.delete();
  await unlink(apiSettingsPath).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  lastApiCapabilityCheck = null;
  return { ...(await ownerApiCredentialStatus()), cleared: true };
}

function normalizeFigmaFileKey(value) {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try { parsed = new URL(trimmed); } catch { throw new Error("The Figma file URL is invalid."); }
    if (!(parsed.hostname === "figma.com" || parsed.hostname.endsWith(".figma.com"))) throw new Error("The file URL must be a figma.com URL.");
    const segments = parsed.pathname.split("/").filter(Boolean);
    const typeIndex = segments.findIndex((segment) => ["design", "file", "proto", "board", "slides"].includes(segment));
    if (typeIndex < 0 || !segments[typeIndex + 1]) throw new Error("The Figma file URL does not contain a file key.");
    return segments[typeIndex + 1];
  }
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) throw new Error("The Figma file key contains unsupported characters.");
  return trimmed;
}

async function commentFileConfiguration(input = {}) {
  if (input.fileKey) return { fileKey: normalizeFigmaFileKey(input.fileKey), source: "tool input" };
  if (configuredFigmaFileKey) return { fileKey: normalizeFigmaFileKey(configuredFigmaFileKey), source: "FIGMA_FILE_KEY" };
  const credentials = await apiCredentialStatusForMcp();
  if (credentials.defaultFileKey) return { fileKey: normalizeFigmaFileKey(credentials.defaultFileKey), source: credentials.defaultFileKeySource };
  try {
    const status = await bridgeStatusForMcp();
    if (status.plugin?.fileKey) return { fileKey: normalizeFigmaFileKey(status.plugin.fileKey), source: "connected private Figma plugin" };
  } catch {
    // Comment calls can still explain missing configuration when the canvas bridge is offline.
  }
  return { fileKey: null, source: null };
}

async function requireFigmaCommentToken() {
  const token = await ownerCredentialToken();
  if (!token) throw new Error("Figma comments require API access configured in the plugin or FIGMA_ACCESS_TOKEN with file_comments:read and/or file_comments:write scope. Canvas tools remain token-free.");
  return token;
}

async function requireCommentFileKey(input) {
  const configuration = await commentFileConfiguration(input);
  if (!configuration.fileKey) throw new Error("A Figma file key is required for comments. Pass fileKey (a key or Figma file URL) or set FIGMA_FILE_KEY. Public plugins cannot read the current file key.");
  return configuration;
}

async function ownerFigmaCommentsRequest(path, options = {}) {
  const token = await requireFigmaCommentToken();
  let response;
  try {
    response = await fetch(`${figmaApiBaseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: { "X-Figma-Token": token, ...(options.body ? { "content-type": "application/json" } : {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Figma comments request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 500) }; }
  }
  if (!response.ok) {
    const detail = data?.err ?? data?.message ?? response.statusText;
    const retryAfter = response.headers.get("retry-after");
    throw new Error(`Figma comments API returned ${response.status}${detail ? `: ${detail}` : ""}${retryAfter ? `. Retry after ${retryAfter} seconds.` : ""}`);
  }
  const checkedAt = new Date().toISOString();
  if ((options.method ?? "GET") === "GET") {
    lastApiCapabilityCheck = { ...(lastApiCapabilityCheck ?? {}), commentsRead: "verified", commentsWrite: lastApiCapabilityCheck?.commentsWrite ?? "not-tested", checkedAt, message: "Comment reading is verified for this file. Write access is tested only when you intentionally post or delete a comment." };
  } else {
    lastApiCapabilityCheck = { ...(lastApiCapabilityCheck ?? {}), commentsWrite: "verified", checkedAt, message: "Comment write access was verified by the completed action." };
  }
  return data;
}

async function figmaCommentsRequest(path, options = {}) {
  await initialBridgeRole;
  if (bridgeRole === "owner") return ownerFigmaCommentsRequest(path, options);
  const response = await ownerRequest("/v1/figma-rest/comments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, method: options.method ?? "GET", body: options.body }),
  }, 35_000);
  return response.data;
}

function conciseComment(comment) {
  return {
    id: comment.id,
    message: comment.message,
    parentId: comment.parent_id ?? null,
    user: comment.user ? { id: comment.user.id, handle: comment.user.handle, imageUrl: comment.user.img_url ?? null } : null,
    createdAt: comment.created_at ?? null,
    resolvedAt: comment.resolved_at ?? null,
    orderId: comment.order_id ?? null,
    clientMeta: comment.client_meta ?? null,
    reactions: comment.reactions ?? [],
  };
}

async function commentStatus(input) {
  const configuration = await commentFileConfiguration(input);
  const credentials = await apiCredentialStatusForMcp();
  return {
    available: Boolean(credentials.configured && configuration.fileKey),
    tokenConfigured: credentials.configured,
    credentialSource: credentials.source,
    storage: credentials.storage,
    fileKeyConfigured: Boolean(configuration.fileKey),
    fileKey: configuration.fileKey,
    fileKeySource: configuration.source,
    requiredScopes: ["file_comments:read", "file_comments:write"],
    capabilities: credentials.capabilities,
    note: "Figma comments use the REST API because the Plugin API cannot access file comments. Configure access in the plugin or MCP environment; canvas tools remain local and token-free.",
  };
}

async function listComments(input) {
  const configuration = await requireCommentFileKey(input);
  const data = await figmaCommentsRequest(`/v1/files/${encodeURIComponent(configuration.fileKey)}/comments?as_md=${input.asMarkdown ? "true" : "false"}`);
  const query = input.query?.toLowerCase();
  const comments = (data?.comments ?? [])
    .filter((comment) => input.includeResolved || !comment.resolved_at)
    .filter((comment) => !query || comment.message?.toLowerCase().includes(query) || comment.user?.handle?.toLowerCase().includes(query))
    .slice(0, input.limit)
    .map(conciseComment);
  return { fileKey: configuration.fileKey, fileKeySource: configuration.source, count: comments.length, comments };
}

async function postComment(input) {
  const configuration = await requireCommentFileKey(input);
  const body = input.replyToCommentId
    ? { message: input.message, comment_id: input.replyToCommentId }
    : { message: input.message, client_meta: input.nodeId ? { node_id: input.nodeId, node_offset: { x: input.x ?? 0, y: input.y ?? 0 } } : { x: input.x, y: input.y } };
  const comment = await figmaCommentsRequest(`/v1/files/${encodeURIComponent(configuration.fileKey)}/comments`, { method: "POST", body });
  return { fileKey: configuration.fileKey, fileKeySource: configuration.source, comment: conciseComment(comment) };
}

async function deleteComment(input) {
  const configuration = await requireCommentFileKey(input);
  await figmaCommentsRequest(`/v1/files/${encodeURIComponent(configuration.fileKey)}/comments/${encodeURIComponent(input.commentId)}`, { method: "DELETE" });
  return { fileKey: configuration.fileKey, fileKeySource: configuration.source, deletedCommentId: input.commentId };
}

const workflowInstructions = [
  "Use this server with the inspect-first $figma-local-workflow skill when available.",
  "For best first-pass results, always follow this order:",
  "1. figma_bridge_status — confirm exactly one Figma Desktop plugin is connected.",
  "2. figma_get_user_preferences — load confirmed per-user design-system, component, style, token, typography, layout and copy preferences before choosing assets.",
  "3. figma_list_design_system_assets and figma_list_artboards — discover verified components/styles and clean artboard IDs; never guess IDs or redraw an available appropriate component.",
  "4. figma_read_frame_content or figma_read_spread_content — read the relevant copy with hierarchy before editing.",
  "When review feedback matters, call figma_comment_status and figma_list_comments before editing. If access is unavailable, direct the user to Figma API access in the connected plugin; never ask for a token in chat or a tool call. Canvas tools remain token-free.",
  "Use detail=summary for routine reads and overflow audits; request full only when hierarchy or hidden variants are needed.",
  "For source-to-Figma copy sync, use figma_read_copy for compact IDs/copy/bounds, diff outside Figma, then use figma_apply_copy_updates for narrow writes plus audit/export verification.",
  "5. For layout, imagery or uncertain wrapping, inspect a targeted screenshot or figma_export_frame_png. For routine copy-only work, structured reads and overflow audits are sufficient; do not capture images by default.",
  "6. Analyse copy and layout together; call figma_audit_text_overflow when fit or clipping matters.",
  "Fast path after step 2: figma_prepare_review performs steps 3–5 for one to eight known artboards, writes their PNGs locally, and makes no edits.",
  "7. Only then edit identified nodes with the narrowest mutation tools.",
  "8. Re-read and re-audit affected artboards after editing. Capture another visual only when the change needs visual verification.",
  "Prefer confirmed user choices, linked-system component instances, bound variables and named Figma styles—in that order—over detached copies, manually reconstructed components or raw visual values.",
  "When multiple systems or assets are equally plausible, call figma_resolve_design_choice. If it returns needsClarification=true, do not edit: ask the user to choose, then offer to save the answer with figma_set_user_preference.",
  "Only create, update, delete or revert a stored preference after an explicit user instruction or confirmation. Never silently learn a preference from one document.",
  "Before creating or replacing text, separate content from presentation. Author generated headings, labels and buttons in natural case; display uppercase, lowercase, title case or small caps with textCase or figma_set_text_case.",
  "Never pass all-caps characters merely to make text look uppercase. Preserve exact all-caps characters only when they are semantically intended, supplied as authoritative copy, or explicitly requested by the user.",
  "For a page re-layout: inspect and export the current artboard, list page tokens or copy style from verified source nodes, then compose the named replacement. Use figma_start_composition plus figma_operation_status for a potentially slow board; use figma_compose_frame only when a blocking call is suitable.",
  "Reuse approved existing image fills inside compositions with imageSourceNodeId. Mark necessary image areas imageRequired=true, inspect imageAudit, and never call the board complete or archive its predecessor while required images are missing.",
  "If a tracked composition is interrupted or times out, call figma_operation_status with its operation ID before retrying. Reuse that ID to recover the same request; do not start a duplicate while it is queued, running, or has an unknown outcome.",
  "For a reference board or new canvas area: call figma_inspect_canvas_layout first, create a native SECTION with figma_create_section, and compose native frames inside it. Re-check the created node for collisions and use a targeted screenshot when visual overlap or adjacency matters.",
  "Never use figma_import_svg for UI layouts, panels, boards, or editable labels. Reserve it for approved logos, icons, and isolated vector artwork; create UI text in natural case and apply Figma textCase for visual casing.",
  "Treat COMPOSITION_EMPTY_OR_INCOMPLETE, any structured composition error, or a blank result as a hard stop. Do not fall back to SVG layout construction.",
  "Prefer figma_archive_nodes or figma_supersede_layout over deletion or opacity-zero superseded layers. Use approved local image paths only when the user placed that file in scope.",
  "Do not begin from arbitrary page traversal or the current selection when artboard discovery is available. Delete only a clearly stray, user-identified element; otherwise preserve it.",
].join("\n");

const server = new McpServer(
  { name: "figma-local-bridge", version: bridgeVersion },
  { instructions: workflowInstructions },
);

server.registerTool("figma_bridge_status", {
  title: "Figma local bridge status",
  description: "Check the listening bridge owner PID and port, this MCP process (owner or proxy), plugin connection, versions, capabilities and mismatch warnings. Confirm the current Figma page, last heartbeat and in-flight commands.",
  inputSchema: {},
}, async () => {
  try { return output(await bridgeStatusForMcp()); } catch (error) { return failure(error); }
});

server.registerTool("figma_operation_status", {
  title: "Check a tracked Figma operation",
  description: "Read the state, latest progress, error, or completed result for a long-running Figma operation. Always check a timed-out or still-running operation before retrying it.",
  inputSchema: {
    operationId: z.string().uuid(),
    includeResult: z.boolean().default(true),
  },
}, async (input) => {
  try { return output(await operationStatusForMcp(input.operationId, input.includeResult)); } catch (error) { return failure(error); }
});

server.registerTool("figma_comment_status", {
  title: "Check Figma comment access",
  description: "Check whether optional REST credentials and a file key are available for comment tools. Does not reveal the token or call Figma. Pass a Figma file key or URL when the public plugin cannot identify the current file.",
  inputSchema: { fileKey: z.string().trim().min(1).max(1_000).optional() },
}, async (input) => {
  try { return output(await commentStatus(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_comments", {
  title: "Read Figma comments",
  description: "Read comments and replies from a Figma file through the optional REST API connection. Returns concise IDs, authors, messages, timestamps, resolution state, reactions, parent IDs and pin metadata. Canvas access alone cannot read comments.",
  inputSchema: {
    fileKey: z.string().trim().min(1).max(1_000).optional().describe("Figma file key or full figma.com file URL. Omit when FIGMA_FILE_KEY or a private plugin file key is available."),
    asMarkdown: z.boolean().default(true),
    includeResolved: z.boolean().default(false),
    query: z.string().trim().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(1_000).default(250),
  },
}, async (input) => {
  try { return output(await listComments(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_post_comment", {
  title: "Post or reply to a Figma comment",
  description: "Post a pinned root comment or reply to an existing root comment through Figma's REST API. For a root comment, provide a frame node ID (offset defaults to its top-left) or explicit canvas x/y coordinates. This cannot edit or resolve an existing comment.",
  inputSchema: z.object({
    fileKey: z.string().trim().min(1).max(1_000).optional().describe("Figma file key or full figma.com file URL."),
    message: z.string().trim().min(1).max(10_000),
    replyToCommentId: z.string().trim().min(1).max(300).optional(),
    nodeId: nodeId.optional().describe("Frame node ID for a root comment pin."),
    x: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
    y: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
  }).refine((input) => input.replyToCommentId || input.nodeId || (input.x !== undefined && input.y !== undefined), "A root comment requires nodeId or both x and y; a reply requires replyToCommentId."),
}, async (input) => {
  try { return output(await postComment(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_delete_comment", {
  title: "Delete a Figma comment",
  description: "Permanently delete a Figma comment through the REST API. Figma permits deletion only when the authenticated user created the comment. Call only after the user explicitly requests deletion.",
  inputSchema: {
    confirmed: z.literal(true),
    fileKey: z.string().trim().min(1).max(1_000).optional().describe("Figma file key or full figma.com file URL."),
    commentId: z.string().trim().min(1).max(300),
  },
}, async (input) => {
  try { return output(await deleteComment(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_get_user_preferences", {
  title: "Get local Figma user preferences",
  description: "Load the confirmed per-user design-system preferences stored locally by this bridge. Call this immediately after bridge status and before choosing components, styles, tokens, typography or layout. Works without a connected Figma plugin.",
  inputSchema: {
    designSystem: z.string().trim().min(1).max(300).optional(),
    category: preferenceCategory.optional(),
    query: z.string().trim().min(1).max(500).optional(),
    includeHistory: z.boolean().default(false),
  },
}, async (input) => {
  try { return output(await getUserPreferences(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_user_preference", {
  title: "Set a confirmed Figma user preference",
  description: "Create or update one local per-user design-system preference. Call only after the user explicitly states or confirms the rule. Read preferences first and pass its revision to prevent concurrent overwrites.",
  inputSchema: {
    confirmed: z.literal(true).describe("Assert that the user explicitly stated or confirmed this preference."),
    expectedRevision: z.number().int().min(0),
    preferenceId: z.string().uuid().optional().describe("Provide an existing ID to update it; omit to create a new preference."),
    designSystem: z.string().trim().min(1).max(300),
    category: preferenceCategory,
    rule: z.string().trim().min(1).max(2_000),
    scope: preferenceScope.default({}),
    asset: preferenceAsset.optional(),
    rationale: z.string().trim().min(1).max(1_000).optional(),
    source: z.string().trim().min(1).max(500).default("Explicit user instruction"),
  },
}, async (input) => {
  try { return output(await setUserPreference(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_delete_user_preference", {
  title: "Delete a confirmed Figma user preference",
  description: "Delete one stored preference only after the user explicitly requests it. Read preferences first and pass its current revision.",
  inputSchema: {
    confirmed: z.literal(true),
    expectedRevision: z.number().int().min(0),
    preferenceId: z.string().uuid(),
  },
}, async (input) => {
  try { return output(await deleteUserPreference(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_revert_user_preferences", {
  title: "Revert local Figma user preferences",
  description: "Restore the retained snapshot from an earlier preference revision after explicit user confirmation. This creates a new revision and preserves history.",
  inputSchema: {
    confirmed: z.literal(true),
    expectedRevision: z.number().int().min(0),
    targetRevision: z.number().int().min(0),
  },
}, async (input) => {
  try { return output(await revertUserPreferences(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_resolve_design_choice", {
  title: "Resolve a design-system choice",
  description: "Compare plausible components, styles or tokens against confirmed user preferences. If the result needs clarification, stop and ask the returned question instead of guessing or editing.",
  inputSchema: {
    intent: z.string().trim().min(1).max(500),
    project: z.string().trim().min(1).max(200).optional(),
    documentType: z.string().trim().min(1).max(200).optional(),
    context: z.string().trim().min(1).max(500).optional(),
    candidates: z.array(designCandidate).min(1).max(50),
  },
}, async (input) => {
  try { return output(await resolveDesignChoice(input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_get_selection", {
  title: "Get Figma selection",
  description: "Return the selected nodes in the Figma file connected to the local bridge.",
  inputSchema: {},
}, async () => {
  try { return output(await sendCommand("getSelection", {})); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_pages", {
  title: "List Figma pages",
  description: "List the pages in the connected Figma file and identify the currently active page.",
  inputSchema: {},
}, async () => {
  try { return output(await sendCommand("listPages", {})); } catch (error) { return failure(error); }
});

server.registerTool("figma_navigate_to_page", {
  title: "Navigate to a Figma page",
  description: "Switch the open Figma editor to a page by ID or exact name, loading that page before any subsequent node operation.",
  inputSchema: z.object({
    pageId: nodeId.optional(),
    pageName: z.string().trim().min(1).max(200).optional(),
  }).refine((input) => input.pageId || input.pageName, "Provide pageId or pageName."),
}, async (input) => {
  try { return output(await sendCommand("navigateToPage", input)); } catch (error) { return failure(error); }
});

const queryFields = ["id", "name", "type", "parentId", "bounds", "visible", "text", "fills", "strokes", "boundVariableIds", "mainComponentId"];
const queryPageNodesSchema = z.object({
  fields: z.array(z.enum(queryFields)).min(1).max(queryFields.length).optional().describe("Only these fields. Exact IDs always retain id, type and requested mode evidence."),
  detail: z.literal("summary").optional().describe("Return id, name, type, parentId, bounds and visible unless fields are supplied."),
  countOnly: z.boolean().optional().describe("Count all flat matches without serializing nodes. Ignores limit. Fails if the scan exceeds its budget."),
  selector: z.string().trim().min(1).max(500).optional().describe("Optional simple selector, such as FRAME > TEXT[name*=Title]. Supports TYPE, *, [name=..], [name*=..], [name^=..], [name$=..], [type=..], [visible=..], space and > combinators."),
  query: z.string().trim().min(1).max(200).optional().describe("Optional case-insensitive name substring filter, applied after the selector when both are given."),
  nodeTypes: z.array(z.string().trim().min(1).max(60)).max(50).optional().describe("Optional node type filter, for example FRAME, TEXT, or RECTANGLE."),
  limit: z.number().int().min(1).max(1_000).default(250),
  includeHierarchy: z.boolean().default(false).describe("Return the top-level page tree rather than a flat filtered result."),
  maxDepth: z.number().int().min(0).max(20).default(4).describe("Maximum child depth when includeHierarchy is true."),
  nodeIds: z.array(nodeId).min(1).max(10).optional().describe("Read exact current-page IDs for constraints, layoutPositioning, variant siblings, hover/press reactions or instance exposure paths. Omit filters and hierarchy."),
  collectionId: tokenId.optional().describe("With nodeIds, also read explicit and resolved mode IDs for this collection."),
}).refine((a) => !a.fields || a.fields.length === new Set(a.fields).size, "Request each field once.")
  .refine((a) => !a.countOnly || !(a.fields || a.detail || a.nodeIds || a.includeHierarchy), "Use countOnly without fields, detail, nodeIds or hierarchy.")
  .refine(({ nodeIds, collectionId, selector, query, nodeTypes, includeHierarchy, limit }) =>
  nodeIds ? !selector && !query && !nodeTypes && !includeHierarchy && nodeIds.length <= limit && new Set(nodeIds).size === nodeIds.length
    : collectionId === undefined, "Use unique nodeIds within the limit, without filters or hierarchy. A collectionId requires nodeIds.");

server.registerTool("figma_query_page_nodes", {
  title: "Query Figma page nodes",
  description: "With compact-nodes-v1 use fields, detail=summary or countOnly to limit output. Paint fields include bound aliases. Read page nodes by selector, query or nodeTypes, or use includeHierarchy for the top-level tree. With design-system-v2, pass only nodeIds (1–10) to inspect component set variants, hover/press reactions and conflicts, or follow exposedInstances on placed instances via mainComponentId, exposureOwner and propertyKeys. With constraints-v1 these exact reads include native constraints and layoutPositioning where supported. Add collectionId for explicit and resolved modes. Read before retrying a design edit.",
  annotations: { readOnlyHint: true },
  inputSchema: queryPageNodesSchema,
}, async (input) => {
  try {
    const result = await sendCommand("queryPageNodes", input);
    const compact = input.fields || input.detail;
    if (input.countOnly && (!Number.isSafeInteger(result?.count) || result.count < 0 || result.nodes !== undefined)) throw new Error("Invalid count response.");
    return boundedReadOutput(input.nodeIds ? (compact ? requireProjectedNodes(input, result) : requireDesignNodes(input, result)) : result);
  } catch (error) { return failure(error); }
});

server.registerTool("figma_inspect_canvas_layout", {
  title: "Inspect Figma canvas layout",
  description: "List top-level canvas bounds and native sections, and optionally collision-check an existing node or proposed rectangle against visible siblings. Figma pages are unbounded; contentBounds reports the occupied canvas envelope.",
  inputSchema: z.object({
    nodeId: nodeId.optional().describe("Existing node to collision-check against its siblings."),
    proposed: z.object({
      ...position,
      width: z.number().finite().min(1).max(100_000),
      height: z.number().finite().min(1).max(100_000),
      parentId: nodeId.optional().describe("Optional section/frame parent. Coordinates are relative to this parent."),
    }).optional().describe("Proposed placement to collision-check before creating anything."),
    ignoreNodeIds: z.array(nodeId).max(250).default([]).describe("Known replacement/archive nodes to exclude from collision results."),
    includeHidden: z.boolean().default(false),
    limit: z.number().int().min(1).max(1_000).default(250),
  }).refine((input) => !(input.nodeId && input.proposed), "Pass nodeId or proposed placement, not both."),
}, async (input) => {
  try { return output(await sendCommand("inspectCanvasLayout", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_artboards", {
  title: "List Figma artboards",
  description: "Return a clean, position-ordered list of artboard-like frames on the active page. Includes page-level frames/components/instances and frames directly inside sections; excludes incidental nested frames.",
  inputSchema: {},
}, async () => {
  try { return output(await sendCommand("listArtboards", {})); } catch (error) { return failure(error); }
});

server.registerTool("figma_read_frame_content", {
  title: "Read Figma frame content",
  description: "Read text inside one frame in visual order. Summary mode returns stable IDs, visible copy, bounds, visibility, and font sizes without verbose hierarchy; full mode also returns names, hierarchy, and hidden copy.",
  inputSchema: { nodeId, detail: readDetail, includeHidden: z.boolean().default(false) },
}, async (input) => {
  try { return output(await sendCommand("readFrameContent", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_read_copy", {
  title: "Read compact Figma copy",
  description: "Return compact copy-sync data for one or more ordered frames: text IDs, copy, bounds, opacity, and effective visibility. Hidden or opacity-zero text is excluded by default. Prefer this over full frame reads when diffing external source copy.",
  inputSchema: {
    nodeIds: z.array(nodeId).min(1).max(20).describe("Frame IDs in source/spread order."),
    includeHidden: z.boolean().default(false),
  },
}, async (input) => {
  try { return output(await sendCommand("readCopy", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_read_spread_content", {
  title: "Read Figma spread content",
  description: "Read copy from a page pair or multi-artboard spread. Frames follow the supplied nodeIds order; text follows visual reading order. Returns per-frame structure, combined visible `copy`, and `allCopy` including hidden/conditional text.",
  inputSchema: { nodeIds: z.array(nodeId).min(2).max(20), detail: readDetail, includeHidden: z.boolean().default(false) },
}, async (input) => {
  try { return output(await sendCommand("readSpreadContent", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_audit_text_overflow", {
  title: "Audit Figma text overflow",
  description: "Audit visible text inside a frame for fixed-height overflow, truncation/max-line settings, missing fonts, and clipping. Invisible or opacity-zero text is skipped by default; set includeHidden only when intentionally auditing hidden variants.",
  inputSchema: { nodeId, includeHidden: z.boolean().default(false), detail: readDetail },
}, async (input) => {
  try { return output(await sendCommand("auditTextOverflow", input, 120_000)); } catch (error) { return failure(error); }
});

server.registerTool("figma_apply_copy_updates", {
  title: "Apply and verify Figma copy updates",
  description: "Apply a bounded batch of text changes, then audit and export named frames in the same plugin transaction. Uses expectedText guards and minimal character-range replacement to reduce stale writes and preserve unaffected mixed styles. Hidden text is excluded from audits by default.",
  inputSchema: {
    updates: z.array(z.object({
      nodeId,
      text: z.string().max(100_000),
      expectedText: z.string().max(100_000).optional().describe("Recommended optimistic guard: the exact copy returned by figma_read_copy."),
    })).min(1).max(50),
    auditFrames: z.array(nodeId).max(8).default([]),
    exportFrames: z.array(nodeId).max(8).default([]),
    includeHidden: z.boolean().default(false).describe("Include hidden/opacity-zero text in overflow audits."),
    maxDimension: z.number().int().min(128).max(8_192).default(4_096),
    scale: z.number().finite().min(0.1).max(4).default(2),
  },
}, async (input) => {
  try {
    return output(await localizeBatchExports(await sendCommand("applyCopyUpdates", input, 300_000)));
  } catch (error) {
    return failure(error);
  }
});

server.registerTool("figma_export_frame_png", {
  title: "Export Figma frame PNG",
  description: `Export one current-page node to a PNG file under ${exportDirectory}. Returns the absolute local path and metadata only; base64 image data is never included in the MCP response.`,
  inputSchema: {
    nodeId,
    maxDimension: z.number().int().min(128).max(8_192).default(4_096).describe("Maximum longest image dimension in pixels."),
    scale: z.number().finite().min(0.1).max(4).default(2),
  },
}, async (input) => {
  try { return output(await writePngExport(await sendCommand("exportFramePng", input, 120_000))); } catch (error) { return failure(error); }
});

server.registerTool("figma_prepare_review", {
  title: "Prepare Figma artboards for review",
  description: "After figma_list_artboards, prepare one artboard or an ordered spread for copy/layout review in one call. Reads structured copy and optionally audits text overflow in one plugin operation, then writes each artboard to a local PNG. It never leaves document edits.",
  inputSchema: {
    nodeIds: z.array(nodeId).min(1).max(8).describe("One to eight artboard IDs in the exact review/spread order returned by figma_list_artboards."),
    auditOverflow: z.boolean().default(true),
    detail: readDetail,
    maxDimension: z.number().int().min(128).max(8_192).default(4_096).describe("Maximum longest dimension for each local PNG."),
    scale: z.number().finite().min(0.1).max(4).default(2),
  },
}, async (input) => {
  try {
    const { content, overflowAudits } = await sendCommand("prepareReviewData", {
      nodeIds: input.nodeIds,
      detail: input.detail,
      auditOverflow: input.auditOverflow,
    }, input.auditOverflow ? Math.min(600_000, 120_000 * input.nodeIds.length) : 30_000);
    const exports = [];
    for (const reviewNodeId of input.nodeIds) {
      exports.push(await writePngExport(await sendCommand("exportFramePng", {
        nodeId: reviewNodeId,
        maxDimension: input.maxDimension,
        scale: input.scale,
      }, 120_000)));
    }
    return output({
      nodeIds: input.nodeIds,
      content,
      exports,
      ...(input.auditOverflow ? { overflowAudits } : {}),
      nextStep: "Inspect every exported PNG together with the structured copy before proposing or making edits.",
    });
  } catch (error) {
    return failure(error);
  }
});

server.registerTool("figma_screenshot", {
  title: "Screenshot a Figma node or page",
  description: "Return a PNG screenshot of one current-page node, or a rendered composite of the visible current page. Page screenshots use a temporary local frame which is removed before the result is returned.",
  inputSchema: z.object({
    target: z.enum(["node", "page"]).default("node"),
    nodeId: nodeId.optional().describe("Required when target is node."),
    maxDimension: z.number().int().min(128).max(4_096).default(2_048).describe("Longest returned-image dimension in pixels."),
    scale: z.number().finite().min(0.1).max(4).default(1),
  }).refine((input) => input.target === "page" || input.nodeId, "nodeId is required when target is node."),
}, async (input) => {
  try { return imageOutput(await sendCommand("screenshot", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_selection", {
  title: "Set Figma selection",
  description: "Set the active selection to existing nodes on the current page and bring them into view. Pass an empty array to clear the selection.",
  inputSchema: { nodeIds: z.array(nodeId).max(100) },
}, async (input) => {
  try { return output(await sendCommand("setSelection", input)); } catch (error) { return failure(error); }
});

const acceptLossRisk = z.literal(true).optional().describe("Proceed only after inspecting figma_preview_structure and accepting the possible loss of instance text or overrides.");
const moveFields = {
    acceptLossRisk,
    nodeId,
    index: layerIndex, parentId: nodeId.optional().describe("Optional new current-page parent ID."),
    x: z.number().finite().min(-100_000).max(100_000).optional(),
    y: z.number().finite().min(-100_000).max(100_000).optional(),
    width: z.number().finite().min(1).max(100_000).optional(),
    height: z.number().finite().min(1).max(100_000).optional(),
  };
const hasMovement = (input) => input.parentId || input.index !== undefined || input.x !== undefined || input.y !== undefined || input.width !== undefined || input.height !== undefined;

server.registerTool("figma_move_resize_reparent", {
  title: "Move, resize, or reparent a Figma node",
  description: "Before moving out of a main component, check figma_preview_structure for possible override loss. Update an existing current-page node's x/y position, dimensions, and/or parent. Coordinates are relative to the resulting parent. If a CROP image fill is resized to a different aspect ratio, it switches to centered FILL so the image stays undistorted; the result reports this adjustment. Reparenting can be rejected by Figma for protected structures such as instance children.",
  inputSchema: z.object(moveFields).refine(hasMovement, "Provide at least one mutation."),
}, async (input) => {
  try { return output(await sendCommand("moveResizeReparent", input)); } catch (error) { return failure(error); }
});

const renameNodesSchema = z.object({
    renames: z.array(z.strictObject({
      nodeId,
      name: z.string().trim().min(1).max(500).describe("The new layer name, stored exactly as supplied apart from surrounding whitespace."),
      expectedName: z.string().max(500).optional().describe("Recommended guard: the current name from the latest read."),
    })).min(1).max(100),
  });

server.registerTool("figma_rename_nodes", {
  title: "Rename Figma nodes",
  description: "Rename one or more existing current-page frames or layers in one batch. Supply expectedName from the latest artboard or node listing; if any target is missing, duplicated, blank, or no longer has its expected name, nothing is renamed. Returns previous and new names. Names only; content, geometry and styling are untouched.",
  inputSchema: renameNodesSchema,
}, async (input) => {
  try { return output(await sendCommand("renameNodes", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_read_text", {
  title: "Read Figma text",
  description: "Read the complete characters and styled text segments from an existing text node on the current Figma page.",
  inputSchema: { nodeId },
}, async (input) => {
  try { return output(await sendCommand("readText", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_update_text", {
  title: "Update Figma text",
  description: "Replace stored copy using a minimal character-range edit so unaffected mixed styles survive. Write generated copy in natural case and use figma_set_text_case for visual casing; never send capital letters merely as an uppercase treatment. Supply expectedText from the latest compact read to prevent overwriting a newer Figma edit.",
  inputSchema: { nodeId, text: z.string().max(100_000), expectedText: z.string().max(100_000).optional() },
}, async (input) => {
  try { return output(await sendCommand("updateText", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_text_case", {
  title: "Set Figma typographic case",
  description: "Change how an existing text layer displays case without changing its stored characters. Use this for visual uppercase, lowercase, title case, or small caps instead of rewriting natural-case copy as capitals.",
  inputSchema: {
    nodeId,
    textCase: textCase.describe("The typographic case modifier to apply to the whole text layer."),
    expectedText: z.string().max(100_000).optional().describe("Exact stored characters from the latest read. The change stops if the copy has changed."),
  },
}, async (input) => {
  try { return output(await sendCommand("setTextCase", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_text_frame", {
  title: "Set Figma text-frame sizing",
  description: "Adjust an existing text node's width, height, auto-resize mode, ellipsis truncation, or maximum lines without replacing its copy or typography.",
  inputSchema: z.object({
    nodeId,
    width: z.number().finite().min(1).max(100_000).optional(),
    height: z.number().finite().min(1).max(100_000).optional(),
    autoResize: z.enum(["fixed", "height", "width-and-height"]).optional(),
    truncate: z.boolean().optional(),
    maxLines: z.number().int().min(1).max(1_000).nullable().optional().describe("A number enables ending truncation; null removes the line limit."),
  }).refine((input) => input.width !== undefined || input.height !== undefined || input.autoResize !== undefined || input.truncate !== undefined || Object.prototype.hasOwnProperty.call(input, "maxLines"), "Provide at least one text-frame change."),
}, async (input) => {
  try { return output(await sendCommand("setTextFrame", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_split_text_block", {
  title: "Split a Figma text block",
  description: "Split one mixed-style text node into heading and body layers at a UTF-16 character boundary. Clones then deletes ranges so each half retains its existing typography. Rejects instance children and horizontal auto-layout parents.",
  inputSchema: {
    nodeId,
    splitAt: z.number().int().min(1).max(100_000).describe("Zero-based index where the body begins, using the exact string returned by a read tool."),
    trimBoundary: z.boolean().default(true).describe("Remove whitespace around the split boundary."),
    gap: z.number().finite().min(0).max(10_000).default(8).describe("Vertical gap for non-auto-layout parents."),
    headingName: z.string().trim().min(1).max(200).optional(),
    bodyName: z.string().trim().min(1).max(200).optional(),
    autoResize: z.enum(["preserve", "height"]).default("height"),
  },
}, async (input) => {
  try { return output(await sendCommand("splitTextBlock", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_archive_nodes", {
  title: "Archive Figma nodes",
  description: "Move explicit sibling nodes into one hidden, named archive group and record what replaced them. This is reversible and preferred over deletion or accumulating opacity-zero layers.",
  inputSchema: {
    nodeIds: z.array(nodeId).min(1).max(100),
    replacementNodeId: nodeId.optional(),
    archiveName: z.string().trim().min(1).max(200).default("Previous layout"),
    reason: z.string().trim().min(1).max(500).optional(),
  },
}, async (input) => {
  try { return output(await sendCommand("archiveNodes", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_supersede_layout", {
  title: "Supersede a Figma layout",
  description: "Archive explicit previous-layout nodes into a hidden named group after a verified replacement frame already exists, recording the replacement relationship for reversal and audit.",
  inputSchema: {
    previousNodeIds: z.array(nodeId).min(1).max(100),
    replacementNodeId: nodeId,
    archiveName: z.string().trim().min(1).max(200).default("Previous layout"),
    reason: z.string().trim().min(1).max(500).default("Superseded by replacement layout"),
  },
}, async (input) => {
  try { return output(await sendCommand("archiveNodes", { nodeIds: input.previousNodeIds, replacementNodeId: input.replacementNodeId, archiveName: input.archiveName, reason: input.reason })); } catch (error) { return failure(error); }
});

const compositionInputSchema = {
  operationId: z.string().uuid().optional().describe("Optional idempotency key. Reuse the same ID to resume or recover the same composition instead of creating a duplicate."),
  frame: z.object({
    name: z.string().trim().min(1).max(200), width: z.number().finite().min(1).max(10_000), height: z.number().finite().min(1).max(10_000), ...position,
    parentId: nodeId.optional().describe("Optional native section or frame parent for the composed root frame."),
    layout: z.enum(["none", "horizontal", "vertical"]).default("none"), itemSpacing: z.number().finite().min(0).max(1_000).default(0), padding: z.number().finite().min(0).max(1_000).default(0),
    ...frameLayoutExtras,
    ...visualStyle,
  }),
  elements: z.array(composeFrameElement).min(1).max(100),
  archiveNodeIds: z.array(nodeId).max(100).default([]),
  archiveName: z.string().trim().min(1).max(200).default("Previous layout"),
  archiveReason: z.string().trim().min(1).max(500).default("Superseded by composed layout"),
  audit: z.boolean().default(true),
  export: z.boolean().default(true),
  maxDimension: z.number().int().min(128).max(8_192).default(4_096),
  scale: z.number().finite().min(0.1).max(4).default(2),
  collisionPolicy: collisionPolicy.default("reject").describe("Reject sibling overlap by default. Use report only for an intentional overlap; ignore suppresses the guard."),
};

function compositionCommandInput(input) {
  const { operationId, ...commandInput } = input;
  return { operationId, commandInput };
}

server.registerTool("figma_compose_frame", {
  title: "Compose and verify a Figma frame",
  description: "Create one frame plus ordered native panels, image-filled areas, dividers, and styled-span text in one tracked command. Required image areas participate in verification, and previous nodes are archived only after verification succeeds. For proactive progress polling, use figma_start_composition.",
  inputSchema: compositionInputSchema,
}, async (input) => {
  const { operationId, commandInput } = compositionCommandInput(input);
  try {
    const result = requireCompositionResult(await sendTrackedCommand("composeFrame", commandInput, { operationId, waitForCompletion: true, timeoutMs: 300_000 }), input.elements.length);
    return output(result);
  } catch (error) {
    return structuredFailure(error?.code ?? "COMPOSITION_FAILED", error, { requestedElementCount: input.elements.length, ...(error?.operationId ? { operationId: error.operationId } : {}) });
  }
});

server.registerTool("figma_start_composition", {
  title: "Start a tracked Figma composition",
  description: "Start a long native-frame composition and return immediately with an operation ID. Poll figma_operation_status for phase, percentage, warnings, and the final result; reuse the same operationId rather than starting a duplicate.",
  inputSchema: compositionInputSchema,
}, async (input) => {
  const { operationId, commandInput } = compositionCommandInput(input);
  try {
    return output(await sendTrackedCommand("composeFrame", commandInput, { operationId, waitForCompletion: false, timeoutMs: 300_000 }));
  } catch (error) {
    return structuredFailure(error?.code ?? "COMPOSITION_START_FAILED", error, { requestedElementCount: input.elements.length, ...(error?.operationId ? { operationId: error.operationId } : {}) });
  }
});

server.registerTool("figma_copy_style_from_node", {
  title: "Copy Figma style from node",
  description: "Copy selected visual or typography properties from a known on-brand source node to one or more targets. Text targets load the source font before mutation; content and dimensions are preserved.",
  inputSchema: {
    sourceNodeId: nodeId,
    targetNodeIds: z.array(nodeId).min(1).max(100),
    aspects: z.array(z.enum(["fills", "strokes", "effects", "corners", "opacity", "typography"])).min(1).max(6).default(["fills", "strokes", "effects", "corners", "opacity", "typography"]),
    textSource: z.enum(["whole", "first-span"]).default("first-span"),
  },
}, async (input) => {
  try { return output(await sendCommand("copyStyleFromNode", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_page_tokens", {
  title: "List Figma page tokens and styles",
  description: "List local variables, paint/text/effect styles, and concise colours/fonts actually used on the current page so new work can inherit verified brand values instead of approximating them.",
  inputSchema: { includePageUsage: z.boolean().default(true), limit: z.number().int().min(1).max(1_000).default(250) },
}, async (input) => {
  try { return output(await sendCommand("listPageTokens", input, 120_000)); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_design_system_assets", {
  title: "List available Figma design-system assets",
  description: "Discover components, component sets, named styles and variables verified in the open file, including remote assets already used on the page and linked library variable collections enabled by the user. Use before constructing UI from raw values.",
  inputSchema: {
    includeLinkedLibraries: z.boolean().default(true),
    limit: z.number().int().min(1).max(1_000).default(250),
    scanLimit: z.number().int().min(1).max(10_000).default(2_000),
  },
}, async (input) => {
  try { return output(await sendCommand("listDesignSystemAssets", input, 120_000)); } catch (error) { return failure(error); }
});

const createInstanceSchema = z.object({
    componentId: nodeId.optional(),
    componentKey: z.string().trim().min(1).max(300).optional(),
    variantProperties: z.record(z.string(), z.string()).optional().describe("Pick a variant by its property values, such as {size: \"md\", state: \"default\"}. With a component set ID, unspecified properties use the set's default variant. With a variant's ID, they keep that variant's values."),
    componentProperties: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
    index: layerIndex, parentId: nodeId.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    ...position,
  }).refine((input) => Number(Boolean(input.componentId)) + Number(Boolean(input.componentKey)) === 1, "Provide exactly one of componentId or componentKey.");

server.registerTool("figma_create_component_instance", {
  title: "Create a Figma component instance",
  description: "Create an instance from a verified local component ID (a standalone component, one variant, or a component set plus optional variantProperties) or an enabled/importable library component key. Prefer this over manually reconstructing a component. Returns instanceId, the matched variant's properties, and the instance's own exposed property keys (componentProperties) for figma_set_instance_properties. Resolve design-system ties before calling.",
  inputSchema: createInstanceSchema,
}, async (input) => {
  try { return output(await sendCommand("createComponentInstance", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_apply_design_style", {
  title: "Apply a verified Figma style",
  description: "Apply a named local or library style to existing nodes by ID or key. Prefer this over copying raw paint, effect or typography values. Resolve design-system ties before calling.",
  inputSchema: z.object({
    targetNodeIds: z.array(nodeId).min(1).max(100),
    styleId: nodeId.optional(),
    styleKey: z.string().trim().min(1).max(300).optional(),
    aspect: z.enum(["fill", "stroke", "effect", "text"]),
  }).refine((input) => Number(Boolean(input.styleId)) + Number(Boolean(input.styleKey)) === 1, "Provide exactly one of styleId or styleKey."),
}, async (input) => {
  try { return output(await sendCommand("applyDesignStyle", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_copy_image_fill", {
  title: "Copy or crop a Figma image fill",
  description: "Copy the first existing image fill from a source node to a target node, optionally changing FILL/FIT/CROP/TILE mode and supplying a Figma 2×3 crop transform. An inherited CROP switches to centered FILL when proportions differ, reporting image.adjustment; explicit crop modes/transforms are preserved. The underlying approved image remains in Figma.",
  inputSchema: {
    sourceNodeId: nodeId,
    targetNodeId: nodeId,
    scaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).optional(),
    imageTransform: imageTransform.optional(),
  },
}, async (input) => {
  try { return output(await sendCommand("copyImageFill", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_place_local_image", {
  title: "Place an approved local image in Figma",
  description: "Place an explicitly approved PNG/JPEG/GIF/WebP image from one absolute local path or HTTPS URL (maximum 25 MB) as an image-filled rectangle in the current Figma page or parent. URL fetches are restricted to public IPs and revalidated across redirects.",
  inputSchema: {
    path: z.string().trim().min(1).max(4_096).optional(),
    url: z.string().trim().min(1).max(8_192).optional().describe("HTTPS URL to an image. Only public IP destinations are fetched, with redirects revalidated."),
    name: z.string().trim().min(1).max(200), width: z.number().finite().min(1).max(10_000), height: z.number().finite().min(1).max(10_000),
    ...position, index: layerIndex, parentId: nodeId.optional(), scaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).default("FILL"), imageTransform: imageTransform.optional(), cornerRadius: z.number().finite().min(0).max(10_000).optional(), opacity: opacity.optional(),
  },
}, async (input) => {
  try { return output(await sendCommand("placeLocalImage", await localImageInput(input), 120_000)); } catch (error) { return failure(error); }
});

const duplicateFields = {
    nodeId,
    name: z.string().trim().min(1).max(200).optional(),
    offsetX: z.number().finite().min(-100_000).max(100_000).default(16),
    offsetY: z.number().finite().min(-100_000).max(100_000).default(16),
    index: layerIndex, parentId: nodeId.optional().describe("Optional current-page parent for the copy."),
    x: z.number().finite().min(-100_000).max(100_000).optional().describe("Absolute x in the resulting parent."),
    y: z.number().finite().min(-100_000).max(100_000).optional().describe("Absolute y in the resulting parent."),
  };

server.registerTool("figma_duplicate_node", {
  title: "Duplicate a Figma node",
  description: "Duplicate an existing node or frame. Inside a variant set, preview property links via figma_preview_structure before copying. By default the copy stays in its current parent, offset by offsetX/offsetY. Give parentId to place the copy in another frame, group, component or section, and x/y to position it there (coordinates relative to that parent; the offset is then not applied). The returned node ID identifies the duplicate.",
  inputSchema: duplicateFields,
}, async (input) => {
  try { return output(await sendCommand("duplicateNode", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_delete_node", {
  title: "Delete a Figma node",
  description: "Permanently remove one existing current-page node and its descendants. Use only when the user explicitly asks to delete that specific node; return the node's identity before deleting it.",
  inputSchema: { nodeId },
}, async (input) => {
  try { return output(await sendCommand("deleteNode", input)); } catch (error) { return failure(error); }
});

const createFrameSchema = z.object({
    name: z.string().trim().min(1).max(200),
    width: z.number().finite().min(1).max(10_000).default(320),
    height: z.number().finite().min(1).max(10_000).default(180),
    ...position,
    index: layerIndex, parentId: nodeId.optional().describe("Optional frame, group, component, or section on the current page. Omit to create on the page."),
    layout: z.enum(["none", "horizontal", "vertical"]).default("none"),
    itemSpacing: z.number().finite().min(0).max(1_000).default(0),
    padding: z.number().finite().min(0).max(1_000).default(0),
    ...frameLayoutExtras,
    ...visualStyle,
  });

server.registerTool("figma_create_frame", {
  title: "Create Figma frame",
  description: "Create a styled frame on the current Figma page. Supports exact size, solid fill/stroke or bound colour tokens, opacity, corner radius, clipping, and optional parenting. When a prompt names colours, create those named tokens first and bind them here. Use vertical or horizontal auto-layout only when explicitly requested; it also accepts per-side padding, axis sizing (FIXED/HUG/FILL) and axis alignment.",
  inputSchema: createFrameSchema,
}, async (input) => {
  try { return output(await sendCommand("createFrame", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_create_section", {
  title: "Create Figma section",
  description: "Create a native, page-level Figma section for organising reference boards or related artboards. Collision is rejected by default; inspect the canvas first and use report only for intentional overlap.",
  inputSchema: {
    name: z.string().trim().min(1).max(200),
    width: z.number().finite().min(1).max(100_000),
    height: z.number().finite().min(1).max(100_000),
    ...position,
    fillColor: hexColor.optional(),
    fillOpacity: opacity.optional(),
    opacity: opacity.optional(),
    collisionPolicy: collisionPolicy.default("reject"),
  },
}, async (input) => {
  try { return output(await sendCommand("createSection", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_create_text", {
  title: "Create Figma text",
  description: "Create styled, editable text on the current Figma page. Supports typographic text case without rewriting the stored copy, styled spans, colour or a bound colour token, parent frame, fixed-width wrapping, alignment, line height, letter spacing, and opacity. It uses Inter Regular unless a different installed Figma font is supplied.",
  inputSchema: {
    text: z.string().max(10_000),
    name: z.string().trim().min(1).max(200).optional(),
    fontFamily: z.string().trim().min(1).max(200).default("Inter"),
    fontStyle: z.string().trim().min(1).max(200).default("Regular"),
    fontSize: z.number().finite().min(1).max(1_000).default(16),
    textCase: textCase.default("original").describe("Figma typographic case. Keep the text value in natural case and use this for uppercase, lowercase, title case, or small caps."),
    ...position,
    index: layerIndex, parentId: nodeId.optional().describe("Optional frame, group, component, or section on the current page. Omit to create on the page."),
    width: z.number().finite().min(1).max(10_000).optional().describe("Sets a fixed text width and wraps content to height."),
    textAlign: z.enum(["left", "center", "right"]).optional(),
    lineHeight: z.number().finite().min(1).max(2_000).optional(),
    letterSpacing: z.number().finite().min(-1_000).max(1_000).optional(),
    fillColor: hexColor.optional().describe("Text colour in #RRGGBB."),
    fillTokenId: tokenId.optional().describe("Optional local Figma colour-variable ID to bind to the text fill."),
    fillOpacity: opacity.optional().describe("Text-fill opacity from 0 to 1."),
    opacity: opacity.optional().describe("Whole-node opacity from 0 to 1."),
    spans: z.array(styledSpan).max(100).default([]).describe("Optional UTF-16 ranges with font, size, text-case, or colour overrides inside this single text layer."),
  },
}, async (input) => {
  try { return output(await sendCommand("createText", input)); } catch (error) { return failure(error); }
});

const shapeSchema = {
  name: z.string().trim().min(1).max(200),
  width: z.number().finite().min(1).max(10_000),
  height: z.number().finite().min(1).max(10_000),
  ...position,
  index: layerIndex, parentId: nodeId.optional().describe("Optional frame, group, component, or section on the current page. Omit to create on the page."),
  ...visualStyle,
};

server.registerTool("figma_create_rectangle", {
  title: "Create Figma rectangle",
  description: "Create a styled rectangle for backgrounds, CTA buttons, dividers, and blocks. Supports solid fill/stroke or bound colour tokens, opacity, corner radius, and parenting.",
  inputSchema: shapeSchema,
}, async (input) => {
  try { return output(await sendCommand("createRectangle", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_create_ellipse", {
  title: "Create Figma ellipse",
  description: "Create a styled ellipse for simple graphic devices. Supports solid fill/stroke or bound colour tokens, opacity, and parenting.",
  inputSchema: shapeSchema,
}, async (input) => {
  try { return output(await sendCommand("createEllipse", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_import_svg", {
  title: "Import SVG into Figma",
  description: "Place an approved logo, icon, or isolated SVG vector asset on the current page, from inline markup (svg) or from an absolute .svg file path on disk (path, max 2 MB, read by the server so the SVG text never passes through the model). Provide exactly one of svg or path. Never use this for UI layouts, panels, reference boards, or editable labels; use native sections, frames, components, and natural-case Figma text instead. Use trusted assets only. Markup screening for scripts, event handlers, images and external references is best effort. For many files use figma_import_svg_files.",
  inputSchema: z.object({
    name: z.string().trim().min(1).max(200),
    svg: z.string().trim().min(20).max(200_000)
      .refine((value) => /^<svg[\s>]/i.test(value), "SVG content must begin with an <svg> element.")
      .refine((value) => !/<\s*(script|iframe|foreignObject)\b/i.test(value), "SVG may not contain scripts, iframes, or foreignObject elements.")
      .refine((value) => !/\son\w+\s*=/i.test(value), "SVG may not contain event handlers.")
      .optional(),
    path: z.string().trim().min(1).max(1_000).optional().describe("Absolute path to an .svg file, as an alternative to inline svg."),
    ...position,
    index: layerIndex, parentId: nodeId.optional().describe("Optional frame, group, component, or section on the current page. Omit to create on the page."),
    width: z.number().finite().min(1).max(10_000).optional().describe("Target width. If only one of width and height is given, the other follows the SVG's proportions."),
    height: z.number().finite().min(1).max(10_000).optional(),
    opacity: opacity.optional(),
  }).refine((input) => Number(input.svg !== undefined) + Number(input.path !== undefined) === 1, "Provide exactly one of svg or path."),
}, async (input) => {
  try {
    const { path, ...rest } = input;
    if (path !== undefined) rest.svg = (await readSvgFile(path)).svg;
    else assertSafeSvg(rest.svg);
    return output(await sendCommand("importSvg", rest));
  } catch (error) { return failure(error); }
});

const svgFileFields = {
  path: z.string().trim().min(1).max(1_000).describe("Absolute path ending in .svg."),
  name: z.string().trim().min(1).max(200).optional().describe("Layer name. Defaults to the file name without .svg."),
  parentId: nodeId.optional(),
  x: z.number().finite().min(-100_000).max(100_000).optional(),
  y: z.number().finite().min(-100_000).max(100_000).optional(),
  width: z.number().finite().min(1).max(10_000).optional(),
  height: z.number().finite().min(1).max(10_000).optional(),
};

// Only the local tool handler resolves paths. Neither the proxy route nor
// the plugin accepts file paths in an ordered batch.
async function readSvgFiles(specs) {
  const files = [];
  let total = 0;
  for (const file of specs) {
    let read;
    try { read = await readSvgFile(file.path); }
    catch (error) { throw new Error(`No SVG files were imported: ${error instanceof Error ? error.message : String(error)}`); }
    total += read.bytes;
    if (total > maxSvgBatchBytes) throw new Error("No SVG files were imported: the batch exceeds 24 MB. Split it into several calls.");
    const { path, ...spec } = file;
    files.push({ ...spec, name: file.name ?? svgFileStem(path), svg: read.svg });
  }
  return files;
}

server.registerTool("figma_import_svg_files", {
  title: "Import many SVG files from disk into Figma",
  description: "Import up to 100 .svg files in one validated batch. The server reads each absolute path itself (UTF-8, max 2 MB each, 24 MB total), screens for common active content and external links, and sends the markup directly to Figma. Use trusted assets only. Screening is best effort. Every file is checked before anything is imported; if any import fails, the plugin attempts to remove any imports already created. If only one of width and height is given the other follows the SVG's proportions. Returns the created node IDs per file. Name defaults to the file name without .svg; convert results to components with figma_create_components.",
  inputSchema: {
    files: z.array(z.object(svgFileFields)).min(1).max(100),
  },
}, async (input) => {
  try {
    const files = await readSvgFiles(input.files);
    return output(await sendCommand("importSvgFiles", { files }, 120_000));
  } catch (error) { return failure(error); }
});

// This is a standalone operation. Only the invoking MCP process can read a path.
const vectorOptions = {
  nodeId,
  expectedName: z.string().max(1000).optional(),
  bounds: z.enum(["match", "intrinsic"]).describe("Match the target size (default), or explicitly adopt the artwork's tight native size at the original x/y."),
  outlineStroke: z.boolean().describe("Only for stroke-only input. Outline the temporary stroke before extracting geometry."),
};
function vectorRequest(item) {
  return z.strictObject({
    contextId: z.uuid().describe("Fresh plugin.batchContextId from figma_bridge_status."),
    pageId: nodeId.describe("Confirmed plugin.pageId from the same status."),
    items: z.array(z.strictObject(item)).min(1).max(12)
      .refine((items) => new Set(items.map((entry) => entry.nodeId)).size === items.length, "Duplicate vector target."),
  });
}
const vectorWireSchema = vectorRequest({ ...vectorOptions, svg: z.string().min(1).max(maxSvgFileBytes) });
const vectorSize = z.number().positive().max(10_000);
const vectorBox = z.strictObject({ x: z.number(), y: z.number(), width: vectorSize, height: vectorSize });
const vectorReply = z.strictObject({
  ok: z.boolean(), pageId: nodeId,
  completed: z.array(z.strictObject({
    nodeId, name: z.string(), outlined: z.boolean(), method: z.enum(["vectorPaths", "setVectorNetworkAsync", "unchanged"]),
    before: vectorBox, after: vectorBox,
  })).max(12),
  failed: z.strictObject({ nodeId, phase: z.enum(["preflight", "import", "write"]), error: z.string().trim().min(1) }).optional(),
  uncertainNodeIds: z.array(nodeId).max(1),
  uncertainTemporaryNodeIds: z.array(nodeId),
  unattemptedNodeIds: z.array(nodeId).max(12),
  undoWarning: z.string().min(1).optional(),
});

function requireVectorResult(input, reply) {
  const result = vectorReply.safeParse(reply).data;
  const invalid = () => { throw new Error("Inconsistent Figma readback. " + unknownVectorOutcome(input)); };
  if (!result || result.pageId !== input.pageId) invalid();
  const { completed, failed, uncertainNodeIds, unattemptedNodeIds, uncertainTemporaryNodeIds: temporary } = result;
  const ids = input.items.map((entry) => entry.nodeId);
  const next = completed.length;
  const attempted = next + uncertainNodeIds.length;
  if (attempted + unattemptedNodeIds.length !== ids.length ||
      unattemptedNodeIds.some((id, i) => id !== ids[attempted + i]) ||
      temporary.some((id) => ids.includes(id)) || new Set(temporary).size !== temporary.length) invalid();
  for (const [i, entry] of completed.entries()) {
    const item = input.items[i];
    const { before, after, method, outlined } = entry;
    const sameSize = Math.abs(before.width - after.width) <= 0.001 && Math.abs(before.height - after.height) <= 0.001;
    if (entry.nodeId !== item.nodeId || (item.expectedName !== undefined && item.expectedName !== entry.name) ||
        item.outlineStroke !== outlined || before.x !== after.x || before.y !== after.y ||
        (!sameSize && (item.bounds !== "intrinsic" || method === "unchanged")) ||
        (method !== "unchanged" && method !== (sameSize || outlined ? "vectorPaths" : "setVectorNetworkAsync"))) invalid();
  }
  if (result.ok) {
    if (failed || next !== ids.length || temporary.length) invalid();
  } else {
    if (!failed || !ids.includes(failed.nodeId) || next === ids.length) invalid();
    if (failed.phase === "write") {
      if (failed.nodeId !== ids[next] || uncertainNodeIds[0] !== ids[next] || temporary.length) invalid();
    } else if (uncertainNodeIds.length || (next && failed.nodeId !== ids[next]) ||
        (failed.phase === "import" ? next !== 0 : temporary.length)) invalid();
  }
  return result;
}

server.registerTool("figma_replace_vector_shapes", {
  title: "Replace vector shapes in place from local SVGs",
  description: "Requires vector-replacement-v1 on matching owner and plugin. Replace 1–12 verified local VECTOR geometries on the confirmed page. Use trusted absolute .svg paths only (2 MiB each, 24 MiB total). One simple filled path or outlineStroke=true for one unfilled stroke. Preserves original layer, paint, bindings, constraints and x/y. No scaling. Default bounds=match rejects size changes, intrinsic takes tight artwork size. Preflights the entire list. Inspect completed, uncertain and unattempted IDs after failure. Verify placed instance overrides separately.",
  inputSchema: vectorRequest({
    ...vectorOptions, bounds: vectorOptions.bounds.optional(), outlineStroke: vectorOptions.outlineStroke.optional(),
    path: svgFileFields.path.refine((path) => isAbsolute(path) && /\.svg$/i.test(path), "Use an absolute local .svg path."),
  }),
}, async ({ contextId, pageId, items }) => {
  try {
    const prepared = { contextId, pageId, items: [] };
    let total = 0;
    for (const { path, nodeId, bounds = "match", outlineStroke = false, expectedName } of items) {
      try {
        const { svg, bytes } = await readSvgFile(await realpath(path));
        if ((total += bytes) > maxSvgBatchBytes) throw new Error("SVG files exceed 24 MiB total.");
        prepared.items.push({ nodeId, bounds, outlineStroke, expectedName, svg });
      } catch (error) {
        throw new Error(`SVG for ${nodeId}: ${error.message} No command was sent.`);
      }
    }
    const result = requireVectorResult(prepared, await sendCommand("replaceVectorShapes", prepared, 120_000));
    return result.ok ? output(result) : { ...output(result), isError: true };
  } catch (error) { return failure(error); }
});

server.registerTool("figma_style_node", {
  title: "Style a Figma node",
  description: "Apply a constrained visual style to one existing visible node on the current page: solid fill/stroke or bound colour tokens, opacity, corner radius, and frame clipping. This does not alter node content or delete anything.",
  inputSchema: {
    nodeId,
    ...visualStyle,
  },
}, async (input) => {
  try { return output(await sendCommand("styleNode", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_create_color_tokens", {
  title: "Create named Figma colour tokens",
  description: "Create or update named local Figma colour variables in one collection. Preserve the supplied names exactly, such as Ink, Accent and Surface. Bind the returned token IDs to fills, strokes or text.",
  inputSchema: {
    collectionName: z.string().trim().min(1).max(200).default("Campaign colours"),
    modeName: z.string().trim().min(1).max(200).default("Default"),
    colors: z.array(z.object({
      name: z.string().trim().min(1).max(200).describe("Use the colour name from the prompt exactly."),
      value: hexColor.describe("The colour's #RRGGBB value."),
    })).min(1).max(100),
  },
}, async (input) => {
  try { return output(await sendCommand("createColorTokens", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_list_fonts", {
  title: "List Figma fonts",
  description: "List installed Figma font families and styles before choosing typography for local-bridge text creation.",
  inputSchema: {
    query: z.string().trim().min(1).max(200).optional().describe("Optional case-insensitive family-name filter."),
    limit: z.number().int().min(1).max(500).default(100),
  },
}, async (input) => {
  try { return output(await sendCommand("listFonts", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_auto_layout", {
  title: "Set Figma auto-layout",
  description: "Apply or remove auto-layout on a selected frame, component, or instance. This is destructive only to the node's layout settings, not its children.",
  inputSchema: {
    nodeId: z.string().trim().min(1).max(200).optional().describe("Target node ID. Omit only when exactly one compatible node is selected."),
    direction: z.enum(["none", "horizontal", "vertical"]),
    itemSpacing: z.number().finite().min(0).max(1_000).default(0),
    padding: z.number().finite().min(0).max(1_000).default(0),
  },
}, async (input) => {
  try { return output(await sendCommand("setAutoLayout", input)); } catch (error) { return failure(error); }
});

// ---- Design-system tools: variables, styles, components, pages, layout ----

const hexColorAlpha = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/, "Use #RRGGBB or #RRGGBBAA, such as #336699 or #33669980.");
const variableType = z.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"]);
const variableScope = z.enum([
  "ALL_SCOPES", "TEXT_CONTENT", "CORNER_RADIUS", "WIDTH_HEIGHT", "GAP", "ALL_FILLS", "FRAME_FILL", "SHAPE_FILL", "TEXT_FILL",
  "STROKE_COLOR", "STROKE_FLOAT", "EFFECT_FLOAT", "EFFECT_COLOR", "OPACITY", "FONT_FAMILY", "FONT_STYLE", "FONT_WEIGHT",
  "FONT_SIZE", "LINE_HEIGHT", "LETTER_SPACING", "PARAGRAPH_SPACING", "PARAGRAPH_INDENT",
]);
const variableAlias = z.object({ alias: z.string().trim().min(1).max(300).describe("Variable name (same collection first, then other local collections) or variable ID.") });
const variableValue = z.union([z.string().max(10_000), z.number().finite(), z.boolean(), variableAlias]);
const variableSpec = z.object({
  name: z.string().trim().min(1).max(300).describe("Variable name; slashes create groups, such as color/brand/primary."),
  type: variableType,
  values: z.record(z.string().trim().min(1).max(200), variableValue).describe("One entry per mode name: a literal (#RRGGBB or #RRGGBBAA, number, string, boolean) or {alias: \"variable name or id\"}."),
  scopes: z.array(variableScope).max(30).optional(),
  description: z.string().max(1_000).optional(),
}).superRefine((variable, context) => {
  const entries = Object.entries(variable.values);
  if (entries.length === 0) context.addIssue({ code: "custom", message: `Variable "${variable.name}" needs at least one mode value.` });
  for (const [mode, value] of entries) {
    if (typeof value === "object") continue;
    const ok = variable.type === "COLOR" ? typeof value === "string" && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(value)
      : variable.type === "FLOAT" ? typeof value === "number"
      : variable.type === "STRING" ? typeof value === "string"
      : typeof value === "boolean";
    if (!ok) context.addIssue({ code: "custom", message: `Variable "${variable.name}", mode "${mode}": value does not match type ${variable.type}.` });
  }
});

server.registerTool("figma_create_variables", {
  title: "Create Figma variables with modes and aliases",
  description: "Create or update up to 200 local COLOR, FLOAT, STRING or BOOLEAN variables. Inspect exact collection, variable and mode names first. An existing variable matching collection, name and type keeps its ID. Supply only the mode values or same-type aliases you want to change. Unknown names and modes can create new entries. A type mismatch fails the call. Alias by local variable ID or by name, searching this collection first. Returns IDs for figma_bind_variables.",
  inputSchema: {
    collectionName: z.string().trim().min(1).max(200),
    modes: z.array(z.string().trim().min(1).max(200)).min(1).max(40).refine((modes) => new Set(modes).size === modes.length, "Mode names must be unique."),
    variables: z.array(variableSpec).min(1).max(200),
  },
}, async (input) => {
  try { return output(await sendCommand("createVariables", input)); } catch (error) { return failure(error); }
});

const constraintType = z.enum(["MIN", "CENTER", "MAX", "STRETCH", "SCALE"]);
const constraintPair = z.strictObject({ horizontal: constraintType, vertical: constraintType });
const layoutPositioning = z.enum(["AUTO", "ABSOLUTE"]);
const variantConnection = z.strictObject({
  trigger: z.enum(["ON_HOVER", "ON_PRESS"]),
  destinationId: nodeId.describe("A different variant in the source component set."),
});
const designInputSchemas = {
  queryPageNodes: queryPageNodesSchema,
  setConstraints: z.strictObject({ nodeId, ...constraintPair.shape }),
  setVariableMode: z.strictObject({
    nodeId, collectionId: tokenId,
    modeId: tokenId.nullable().describe("A mode ID from this collection, or null to clear the explicit mode and inherit."),
  }),
  setInstanceExposure: z.strictObject({
    componentId: nodeId.describe("Nearest containing main component or individual variant ID."),
    instanceId: nodeId.describe("Primary instance inside that component, outside any other instance."),
    exposed: z.boolean(),
  }).refine(({ componentId, instanceId }) => componentId !== instanceId, "The instance and containing component must be different nodes."),
  addVariantInteractions: z.strictObject({
    sourceId: nodeId,
    connections: z.array(variantConnection).min(1).max(2),
  }).refine(({ sourceId, connections }) => connections.every((c) => c.destinationId !== sourceId) &&
    new Set(connections.map((c) => c.trigger)).size === connections.length, "Each trigger must be unique and must target a different variant from the source."),
};

const designResult = z.strictObject({
  pageId: nodeId, mutatedNodeIds: z.array(nodeId).max(1), undoWarning: z.string().max(1000).optional(),
});
const modeState = z.strictObject({ explicitModeId: tokenId.nullable(), resolvedModeId: tokenId.nullable() });
const namedNode = z.strictObject({ id: nodeId, name: z.string().max(120) });
const exposureFields = {
  isExposedInstance: z.boolean(), exposedInstanceCount: z.number().int().nonnegative(),
  exposedInstances: z.array(namedNode).max(10),
};
const inspectedNode = namedNode.extend({
  type: z.string().min(1).max(60), collectionId: tokenId.optional(), ...modeState.partial().shape,
  constraints: constraintPair.optional(), layoutPositioning: layoutPositioning.optional(),
});
const inspectedInteraction = variantConnection.extend({
  destinationId: nodeId.nullable(),
  actionForm: z.enum(["none", "action", "actions", "both"]), actionCount: z.number().int().nonnegative(),
  flags: z.strictObject({
    preserveScrollPosition: z.boolean(), resetScrollPosition: z.boolean(),
    resetVideoPosition: z.boolean(), resetInteractiveComponents: z.boolean(),
  }).partial().optional(),
  duplicate: z.literal(true).optional(),
  issue: z.enum(["invalid-reaction", "multiple-actions", "not-change-to", "invalid-destination", "non-instant", "non-default-fields"]).optional(),
}).refine((item) => item.destinationId === null ? !!item.issue :
  !item.issue && item.actionCount === 1 && item.actionForm !== "none" && !Object.values(item.flags ?? {}).some(Boolean));
const inspectedNodes = z.strictObject({
  page: namedNode, count: z.number().int().min(1).max(10),
  nodes: z.array(z.union([
    inspectedNode.extend({
      type: z.literal("INSTANCE"), ...exposureFields,
      mainComponentId: nodeId.nullable(),
      exposureOwner: z.strictObject({ id: nodeId, type: z.enum(["COMPONENT", "COMPONENT_SET", "INSTANCE"]) }).nullable(),
      propertyCount: z.number().int().nonnegative(), propertyKeys: z.array(z.string().max(300)).max(20),
    }),
    inspectedNode.extend({
      type: z.literal("COMPONENT_SET"), variantCount: z.number().int().nonnegative(), variants: z.array(namedNode).max(10),
    }),
    inspectedNode.extend({
      type: z.literal("COMPONENT"), componentSetId: nodeId, reactionCount: z.number().int().nonnegative(),
      interactionCount: z.number().int().nonnegative(),
      interactions: z.array(inspectedInteraction).max(10),
    }),
    inspectedNode.refine((node) => !["INSTANCE", "COMPONENT_SET"].includes(node.type)),
  ])).min(1).max(10),
});

function standaloneOutput(input, data) {
  if (input.detail !== "summary" || data?.ok === false || data?.partial) return output(data);
  const requested = input.nodeIds ?? input.items.map((item) => item.nodeId);
  const returned = input.nodeIds ? data?.createdNodeIds : data?.mutatedNodeIds;
  const count = input.nodeIds ? data?.createdCount : data?.updatedCount;
  if (!Array.isArray(returned) || count !== requested.length || returned.length !== count || new Set(returned).size !== count ||
      returned.some((id, i) => !nodeId.safeParse(id).success || (!input.nodeIds && requested[i] !== id))) {
    return structuredFailure("INCOMPLETE_WRITE_RESULT", new Error("Incomplete result. Inspect the requested and returned IDs before retrying."), { requested, result: data });
  }
  return output(data);
}

function boundedReadOutput(data) {
  const response = output(data);
  if (Buffer.byteLength(response.content[0].text) > 1024 * 1024) throw new Error("Read exceeds 1 MiB. Narrow the query, fields, limit or maxDepth.");
  return response;
}

function requireProjectedNodes(input, reply) {
  const allowed = new Set(["id", "type", ...(input.fields ?? ["name", "parentId", "bounds", "visible"])]);
  if (input.collectionId) for (const key of ["collectionId", "explicitModeId", "resolvedModeId"]) allowed.add(key);
  const invalid = () => { throw new Error("Incomplete or inconsistent design-system inspection. Check exact IDs, fields and modes."); };
  if (!namedNode.safeParse(reply?.page).success || !Array.isArray(reply.nodes) || reply.count !== input.nodeIds.length || reply.nodes.length !== reply.count) invalid();
  for (const [i, node] of reply.nodes.entries()) {
    if (!node || node.id !== input.nodeIds[i] || typeof node.type !== "string" || !node.type || node.type.length > 60 ||
        Object.keys(node).length !== allowed.size || Object.keys(node).some((key) => !allowed.has(key))) invalid();
    if (input.collectionId && (node.collectionId !== input.collectionId ||
        !modeState.safeParse({ explicitModeId: node.explicitModeId, resolvedModeId: node.resolvedModeId }).success ||
        (node.explicitModeId !== null && node.explicitModeId !== node.resolvedModeId))) invalid();
  }
  return reply;
}

function requireDesignNodes(input, reply) {
  const result = inspectedNodes.safeParse(reply).data;
  const invalid = () => { throw new Error("Incomplete or inconsistent design-system inspection. Confirm the page and node IDs, then check figma_bridge_status for a stale owner or plugin."); };
  if (!result || result.count !== input.nodeIds.length || result.nodes.length !== result.count) invalid();
  for (const [i, node] of result.nodes.entries()) {
    if (node.id !== input.nodeIds[i] || node.collectionId !== input.collectionId) invalid();
    if (input.collectionId && (node.explicitModeId === undefined || node.resolvedModeId === undefined ||
        (node.explicitModeId !== null && node.explicitModeId !== node.resolvedModeId))) invalid();
    if (node.type === "INSTANCE" && (node.exposedInstances.length !== Math.min(10, node.exposedInstanceCount) ||
        node.propertyKeys.length > node.propertyCount || node.exposureOwner?.id === node.id)) invalid();
    if (node.type === "COMPONENT_SET" && node.variants.length !== Math.min(10, node.variantCount)) invalid();
    if (node.interactions && (node.interactions.length !== Math.min(10, node.interactionCount) ||
        node.interactionCount > node.reactionCount)) invalid();
  }
  return result;
}

const constraintReadback = { nodeId, previous: constraintPair, value: constraintPair };
const designResultSchemas = {
  setConstraints: designResult.extend(constraintReadback),
  setVariableMode: designResult.extend({
    nodeId, collectionId: tokenId, collectionModeCount: z.number().int().positive(), previous: modeState, ...modeState.shape,
  }),
  setInstanceExposure: designResult.extend({
    componentId: nodeId, instanceId: nodeId, previous: z.boolean(), exposedInstancesOf: nodeId, ...exposureFields,
  }),
  addVariantInteractions: designResult.extend({
    sourceId: nodeId, componentSetId: nodeId, reactionCount: z.number().int().positive(),
    connections: z.array(variantConnection.extend({ added: z.boolean() })).min(1).max(2),
  }),
};

function constraintsChanged(input, { previous, value }, invalid) {
  if (value.horizontal !== input.horizontal || value.vertical !== input.vertical) invalid();
  return previous.horizontal !== value.horizontal || previous.vertical !== value.vertical;
}

// Never report a write as verified on the strength of a partial or unrelated reply.
function designEdit(name) {
  return async (input) => {
    try {
      const reply = await sendCommand(name, input);
      const result = designResultSchemas[name].safeParse(reply).data;
      const target = designEditTarget(name, input);
      const invalid = () => { throw new Error(`Inconsistent Figma readback. Outcome is unknown. Inspect node ${target} with figma_query_page_nodes and nodeIds before retrying.`); };
      if (!result || designEditTarget(name, result) !== target) invalid();
      let changed;
      if (name === "setConstraints") {
        changed = constraintsChanged(input, result, invalid);
      } else if (name === "setVariableMode") {
        if (result.collectionId !== input.collectionId || result.explicitModeId !== input.modeId ||
            (input.modeId !== null && result.resolvedModeId !== input.modeId)) invalid();
        changed = result.previous.explicitModeId !== input.modeId;
        if (result.collectionModeCount === 1) {
          result.modeNote = "This collection has one mode. To test switching, bind a visible fill to a variable with distinct values in two modes.";
        }
      } else if (name === "setInstanceExposure") {
        if (result.componentId !== input.componentId || result.exposedInstancesOf !== target || result.isExposedInstance !== input.exposed ||
            result.exposedInstances.length !== Math.min(result.exposedInstanceCount, 10)) invalid();
        changed = result.previous !== input.exposed;
      } else {
        if (result.reactionCount < input.connections.length || result.connections.length !== input.connections.length ||
            result.connections.some((c, i) => c.trigger !== input.connections[i].trigger || c.destinationId !== input.connections[i].destinationId)) invalid();
        changed = result.connections.some((c) => c.added);
      }
      if (result.mutatedNodeIds.length !== Number(changed) || (changed && result.mutatedNodeIds[0] !== target)) invalid();
      return output(result);
    } catch (error) { return failure(error); }
  };
}

server.registerTool("figma_set_constraints", {
  title: "Set Figma layer constraints",
  description: "Set both native resize constraints on one current-page layer inside a frame. Requires constraints-v1. For an auto-layout child, explicitly use figma_set_layout with layoutPositioning ABSOLUTE first. Leaves position, size and layout unchanged. Use STRETCH on both axes for a focus ring. Returns previous and verified value. Inspect with figma_query_page_nodes using nodeIds.",
  inputSchema: designInputSchemas.setConstraints,
}, designEdit("setConstraints"));

server.registerTool("figma_set_variable_mode", {
  title: "Set or clear a node's explicit variable mode",
  description: "Set a current-page node's explicit mode or pass modeId null to resume inheritance. Use IDs from figma_list_design_system_assets. Returns collectionModeCount and previous/current explicitModeId and resolvedModeId. To test switching, check a bound fill and read parent and child with figma_query_page_nodes using nodeIds and collectionId.",
  inputSchema: designInputSchemas.setVariableMode,
}, designEdit("setVariableMode"));

server.registerTool("figma_set_instance_exposure", {
  title: "Expose or hide nested instance properties",
  description: "Set the definition layer's isExposedInstance inside its nearest local main component or variant. Use exposed=false to unexpose. Cannot cross another instance. exposedInstancesOf identifies whose exposedInstances are listed. An empty list on the edited layer is valid. Verify separately with figma_query_page_nodes using nodeIds of a placed instance of the owner, then its exposed children.",
  inputSchema: designInputSchemas.setInstanceExposure,
}, designEdit("setInstanceExposure"));

server.registerTool("figma_add_variant_interactions", {
  title: "Add hover or press interactions between Figma variants",
  description: "Add an instant CHANGE_TO for ON_HOVER, ON_PRESS or both from one local variant to siblings in the same set. Preserves unrelated reactions, skips equivalent actions and rejects conflicts before writing. Inspect the source with figma_query_page_nodes and nodeIds before retrying. Verify reversion in Present.",
  inputSchema: designInputSchemas.addVariantInteractions,
}, designEdit("addVariantInteractions"));

const bindableField = z.enum([
  "cornerRadius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius",
  "itemSpacing", "counterAxisSpacing", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom",
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight",
  "strokeWeight", "opacity", "fontSize", "lineHeight", "letterSpacing", "visible", "characters", "fills", "strokes",
]);

const bindingFields = {
      nodeId,
      field: bindableField,
      variableId: tokenId,
      paintIndex: z.number().int().min(0).max(20).optional().describe("For fills/strokes: which paint to bind. Defaults to 0."),
    };

server.registerTool("figma_bind_variables", {
  title: "Bind Figma variables to node properties",
  description: "Bind local variables to node properties: numeric fields (corner radius, spacing, padding, size limits, stroke weight, opacity, font size, line height, letter spacing), visible (BOOLEAN), characters (STRING), and fills/strokes (COLOR, solid paints). Every binding is validated first (node, field applicability, variable type) and the batch attempts to restore earlier bindings if a later one fails. cornerRadius binds all four corners. Max 200 bindings.",
  inputSchema: {
    bindings: z.array(z.object(bindingFields)).min(1).max(200),
  },
}, async (input) => {
  try { return output(await sendCommand("bindVariables", input)); } catch (error) { return failure(error); }
});

const styleName = z.string().trim().min(1).max(300).describe("Style name; slashes create groups, such as Heading/H1.");
const styleDescription = z.string().max(1_000).optional();
const measure = z.union([z.number().finite(), z.object({ unit: z.enum(["PIXELS", "PERCENT"]), value: z.number().finite() })]);

server.registerTool("figma_create_text_styles", {
  title: "Create Figma text styles",
  description: "Create or update named local text styles in one batch (matched by name). Loads every font first and fails before any change if one is missing; use figma_list_fonts to check. lineHeight and letterSpacing take pixels or {unit: PIXELS | PERCENT, value}; lineHeight also accepts \"auto\". Returns style IDs for figma_apply_styles.",
  inputSchema: {
    styles: z.array(z.object({
      name: styleName,
      fontFamily: z.string().trim().min(1).max(200),
      fontStyle: z.string().trim().min(1).max(200),
      fontSize: z.number().finite().min(1).max(1_000),
      lineHeight: z.union([measure, z.literal("auto")]).optional(),
      letterSpacing: measure.optional(),
      textCase: z.enum(["original", "upper", "lower", "title", "small-caps"]).optional(),
      textDecoration: z.enum(["none", "underline", "strikethrough"]).optional(),
      description: styleDescription,
    })).min(1).max(100),
  },
}, async (input) => {
  try { return output(await sendCommand("createTextStyles", input)); } catch (error) { return failure(error); }
});

const effectSpec = z.object({
  type: z.enum(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]),
  color: hexColorAlpha.optional().describe("Shadow colour, #RRGGBB or #RRGGBBAA. Defaults to black."),
  opacity: opacity.optional().describe("Shadow alpha 0 to 1; overrides any alpha in color."),
  offsetX: z.number().finite().min(-10_000).max(10_000).optional(),
  offsetY: z.number().finite().min(-10_000).max(10_000).optional(),
  radius: z.number().finite().min(0).max(10_000),
  spread: z.number().finite().min(-10_000).max(10_000).optional(),
  visible: z.boolean().optional(),
  blendMode: z.string().trim().min(1).max(50).optional(),
}).superRefine((effect, context) => {
  if ((effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW") && (effect.offsetX === undefined || effect.offsetY === undefined)) {
    context.addIssue({ code: "custom", message: `${effect.type} needs offsetX and offsetY.` });
  }
});

server.registerTool("figma_create_effect_styles", {
  title: "Create Figma effect styles",
  description: "Create or update named local effect styles (drop shadow, inner shadow, layer blur, background blur) in one batch, matched by name. Each style holds one or more effects. Validated before any change; returns style IDs for figma_apply_styles.",
  inputSchema: {
    styles: z.array(z.object({
      name: styleName,
      effects: z.array(effectSpec).min(1).max(8),
      description: styleDescription,
    })).min(1).max(100),
  },
}, async (input) => {
  try { return output(await sendCommand("createEffectStyles", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_create_paint_styles", {
  title: "Create Figma paint styles",
  description: "Create or update named local solid paint (colour) styles in one batch, matched by name. Optionally bind each style's colour to a local COLOR variable so it follows variable modes. Validated before any change; returns style IDs for figma_apply_styles.",
  inputSchema: {
    styles: z.array(z.object({
      name: styleName,
      color: hexColorAlpha,
      opacity: opacity.optional().describe("Paint opacity 0 to 1; overrides any alpha in color."),
      colorVariableId: tokenId.optional().describe("Optional local COLOR variable ID to bind to the paint."),
      description: styleDescription,
    })).min(1).max(100),
  },
}, async (input) => {
  try { return output(await sendCommand("createPaintStyles", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_apply_styles", {
  title: "Apply Figma styles to a node",
  description: "Apply local text, effect, fill and/or stroke styles to one node by style ID (from the create-style tools or figma_list_design_system_assets). Checks every style exists, has the right type, and suits the node before changing anything, and attempts to restore earlier changes if one fails. For library styles by key, use figma_apply_design_style.",
  inputSchema: z.object({
    nodeId,
    textStyleId: tokenId.optional(),
    effectStyleId: tokenId.optional(),
    fillStyleId: tokenId.optional(),
    strokeStyleId: tokenId.optional(),
  }).refine((input) => input.textStyleId || input.effectStyleId || input.fillStyleId || input.strokeStyleId, "Provide at least one style ID."),
}, async (input) => {
  try { return output(await sendCommand("applyStyles", input)); } catch (error) { return failure(error); }
});

const writeSummary = z.literal("summary").optional().describe("With compact-writes-v1 return counts and all IDs on success, omitting per-node detail.");
const createComponentsSchema = z.object({
    nodeIds: z.array(nodeId).min(1).max(100),
    names: z.array(z.string().trim().min(1).max(300)).min(1).max(100).optional().describe("Optional new names, one per node ID, in the same order. Slashes are kept, so \"flags/NZ\" is grouped under \"flags\" in Figma."),
    descriptions: z.array(z.string().max(10_000)).min(1).max(100).optional().describe("Optional component descriptions, one per node ID. Figma searches descriptions, so include terms people will look for."),
    descriptionMarkdowns: z.array(z.string().max(10_000)).min(1).max(100).optional().describe("Optional rich-text descriptions, one per node ID, set where Figma supports descriptionMarkdown."),
  });

server.registerTool("figma_create_components", {
  title: "Convert Figma frames into components",
  description: "Convert up to 100 current-page frames or groups in place, including imported SVGs. Checks all targets and ancestry first. Conversion can replace IDs. Each component pairs sourceNodeId with its resulting id. Use createdNodeIds in input order, or reference the createComponents step with from in a batch. Inspect reported IDs after a partial failure.",
  inputSchema: createComponentsSchema.extend({ detail: writeSummary }),
}, async (input) => {
  for (const field of ["names", "descriptions", "descriptionMarkdowns"]) {
    if (input[field] && input[field].length !== input.nodeIds.length) return failure(new Error(`${field} must have one entry per node ID.`));
  }
  try { return standaloneOutput(input, await sendCommand("createComponents", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_description", {
  title: "Set descriptions on components, styles and variables",
  description: "Set the description (searchable in Figma) on existing components, component sets, styles or variables by ID, up to 100 per call. Every ID is resolved and checked first and the batch attempts to restore earlier descriptions if a write fails. Variable IDs start with VariableID:, style IDs with S:, anything else is a node ID.",
  inputSchema: {
    items: z.array(z.object({
      id: tokenId,
      description: z.string().max(10_000),
      descriptionMarkdown: z.string().max(10_000).optional().describe("Optional rich-text description, set only where Figma supports it."),
    })).min(1).max(100),
  },
}, async (input) => {
  try { return output(await sendCommand("setDescription", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_set_instance_properties", {
  title: "Set properties on component instances",
  description: "On existing instances, set variant properties and exposed TEXT, BOOLEAN and INSTANCE_SWAP properties with instance.setProperties, for up to 100 instances per call. Use it to override labels, toggles and swaps in composites (a button inside a dialog, a flag inside a row). Property names may be the exposed key (for example \"Label#1:0\") or the plain name. Every instance and value is checked first (property exists, value type, variant option, swap target is a component) and the batch attempts to restore earlier values if a write fails. Read the keys from figma_create_component_instance's componentProperties.",
  inputSchema: {
    detail: writeSummary,
    items: z.array(z.object({
      nodeId,
      properties: z.record(z.string().trim().min(1).max(300), z.union([z.string().max(10_000), z.boolean()])).refine((value) => Object.keys(value).length > 0, "Provide at least one property."),
    })).min(1).max(100),
  },
}, async (input) => {
  try { return standaloneOutput(input, await sendCommand("setInstanceProperties", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_unbind_variables", {
  title: "Remove Figma variable bindings",
  description: "Remove variable bindings from node properties, the reverse of figma_bind_variables (same nodeId, field and optional paintIndex; variableId is not needed). The property keeps its current resolved value as a literal. cornerRadius unbinds all four corners. Every binding is checked first. Re-read affected fields after a failure. Max 200.",
  inputSchema: {
    bindings: z.array(z.object({
      nodeId,
      field: bindableField,
      paintIndex: z.number().int().min(0).max(20).optional().describe("For fills/strokes: which paint to unbind. Defaults to 0."),
    })).min(1).max(200),
  },
}, async (input) => {
  try { return output(await sendCommand("unbindVariables", input)); } catch (error) { return failure(error); }
});

server.registerTool("figma_get_component_keys", {
  title: "Get component and component set keys",
  description: "Return each component's or component set's key (and, for sets, the variant IDs, keys, names and properties) so instance-swap preferredValues can be built: each result has preferredValue {type, key}. Pass up to 100 ids, a namePrefix such as \"flags/\" to search local components on every page (variants are folded into their set), or both.",
  inputSchema: z.object({
    ids: z.array(nodeId).max(100).optional(),
    namePrefix: z.string().trim().min(1).max(300).optional().describe("Case-insensitive name prefix, such as flags/."),
    limit: z.number().int().min(1).max(500).default(100).describe("Maximum name-prefix matches."),
  }).refine((input) => (input.ids?.length ?? 0) > 0 || input.namePrefix, "Provide ids or namePrefix."),
}, async (input) => {
  try { return output(await sendCommand("getComponentKeys", input, 60_000)); } catch (error) { return failure(error); }
});

server.registerTool("figma_preview_structure", {
  title: "Preview component and instance risks",
  description: "Read only. For combineAsVariants supply componentIds. For moveResizeReparent supply nodeId and destination parentId. For duplicateNode supply nodeId and optional parentId. Reports possibly affected instances or exact variant link keys, with coverage limits. Requires structure-warnings-v1.",
  annotations: { readOnlyHint: true },
  inputSchema: z.strictObject({
    action: z.enum(["combineAsVariants", "moveResizeReparent", "duplicateNode"]),
    componentIds: z.array(nodeId).min(1).max(200).optional(),
    nodeId: nodeId.optional(), parentId: nodeId.optional(),
  }).refine((a) => a.action === "combineAsVariants"
    ? a.componentIds && !a.nodeId && !a.parentId && new Set(a.componentIds).size === a.componentIds.length
    : a.nodeId && !a.componentIds && (a.parentId || a.action === "duplicateNode"), "Provide just the targets for this action."),
}, async (input) => {
  try { return boundedReadOutput(await sendCommand("previewStructure", input)); } catch (error) { return failure(error); }
});

const combineVariantsSchema = z.object({
    acceptLossRisk,
    componentIds: z.array(nodeId).min(1).max(200),
    name: z.string().trim().min(1).max(300),
    layout: z.strictObject({
      columns: z.number().int().min(1).max(50),
      gapX: z.number().finite().min(0).max(1_000).default(16),
      gapY: z.number().finite().min(0).max(1_000).default(16),
      padding: z.number().finite().min(0).max(1_000).default(24),
    }).optional(),
  });

server.registerTool("figma_combine_as_variants", {
  title: "Combine components into a variant set",
  description: "Preview via figma_preview_structure first. Combining can reset non-overridden instance text. Combine standalone components into a component set. Each component name must already be in \"Property=Value, Property=Value\" form with the same property names across all components and no duplicate combinations; this is validated first and the parsed properties are returned. Optionally arrange the variants in a grid with padding and a white fill so the set reads as a labelled grid.",
  inputSchema: combineVariantsSchema,
}, async (input) => {
  try { return output(await sendCommand("combineAsVariants", input)); } catch (error) { return failure(error); }
});

const componentPropertyAdd = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(["TEXT", "BOOLEAN", "INSTANCE_SWAP"]),
  defaultValue: z.union([z.string().max(10_000), z.boolean()]).describe("TEXT takes a string, BOOLEAN takes true or false, and INSTANCE_SWAP takes a component ID."),
  preferredValues: z.array(z.object({ type: z.enum(["COMPONENT", "COMPONENT_SET"]), key: z.string().trim().min(1).max(300) })).max(100).optional().describe("INSTANCE_SWAP only: preferred components by key."),
}).superRefine((property, context) => {
  const ok = property.type === "BOOLEAN" ? typeof property.defaultValue === "boolean" : typeof property.defaultValue === "string";
  if (!ok) context.addIssue({ code: "custom", message: `Property "${property.name}": defaultValue does not match type ${property.type}.` });
  if (property.preferredValues && property.type !== "INSTANCE_SWAP") context.addIssue({ code: "custom", message: "Only INSTANCE_SWAP accepts preferredValues." });
});

server.registerTool("figma_component_properties", {
  title: "Read, add or link Figma component properties",
  description: "With read-properties-v1 pass readOnly=true and nodeId alone to read definitions. Add TEXT, BOOLEAN or INSTANCE_SWAP properties on a component or component set and link them to characters, visible or mainComponent on its child layers. Use a layer inside a variant for a component set. Existing VARIANT properties support renaming only. Use figma_combine_as_variants to create variants. Returns Figma's actual property keys. Inspect affected layers after any failure.",
  inputSchema: z.object({
    nodeId,
    readOnly: z.boolean().optional(),
    add: z.array(componentPropertyAdd).max(50).default([]),
    edit: z.array(z.object({
      propertyName: z.string().trim().min(1).max(300).describe("Existing property name or full key."),
      newName: z.string().trim().min(1).max(200).optional(),
      defaultValue: z.union([z.string().max(10_000), z.boolean()]).optional(),
      preferredValues: z.array(z.object({ type: z.enum(["COMPONENT", "COMPONENT_SET"]), key: z.string().trim().min(1).max(300) })).max(100).optional(),
    })).max(50).default([]),
    references: z.array(z.object({
      layerId: nodeId,
      property: z.enum(["characters", "visible", "mainComponent"]),
      propertyName: z.string().trim().min(1).max(300).describe("Name of a property being added in this call, or an existing property name or key."),
    })).max(200).default([]),
  }).refine((input) => Boolean(input.add.length + input.edit.length + input.references.length) !== Boolean(input.readOnly),
    "Provide add, edit or references, or use readOnly alone."),
}, async ({ readOnly, ...input }) => {
  try {
    if (readOnly) return boundedReadOutput(await sendCommand("readComponentProperties", { nodeId: input.nodeId }));
    return output(await sendCommand("componentProperties", input));
  } catch (error) { return failure(error); }
});

server.registerTool("figma_create_page", {
  title: "Create a Figma page",
  description: "Create a new page in the open Figma file. Fails if a page with that exact name exists. Optionally switch to the new page. Use figma_list_pages to check existing pages and figma_navigate_to_page to move between them.",
  inputSchema: {
    name: z.string().trim().min(1).max(200),
    switchTo: z.boolean().default(false).describe("Make the new page current."),
  },
}, async (input) => {
  try { return output(await sendCommand("createPage", input)); } catch (error) { return failure(error); }
});

const layoutPadding = z.union([
  z.number().finite().min(0).max(1_000),
  z.strictObject({ top: sidePaddingValue.optional(), right: sidePaddingValue.optional(), bottom: sidePaddingValue.optional(), left: sidePaddingValue.optional() })
    .refine((sides) => Object.keys(sides).length > 0, "Provide at least one padding side."),
]);
const layoutFieldNames = [
  "direction", "primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign", "itemSpacing", "counterAxisSpacing",
  "wrap", "padding", "strokesIncludedInLayout", "layoutSizingHorizontal", "layoutSizingVertical", "layoutPositioning", "layoutGrow", "layoutAlign",
];

const setLayoutSchema = z.strictObject({
    nodeId: nodeId.optional().describe("Target node ID. Omit only when exactly one node is selected."),
    direction: z.enum(["none", "horizontal", "vertical"]).optional(),
    primaryAxisSizing: layoutSizing.optional(),
    counterAxisSizing: layoutSizing.optional(),
    primaryAxisAlign: primaryAxisAlign.optional(),
    counterAxisAlign: counterAxisAlign.optional(),
    itemSpacing: z.number().finite().min(0).max(1_000).optional(),
    counterAxisSpacing: z.number().finite().min(0).max(1_000).optional(),
    wrap: z.boolean().optional(),
    padding: layoutPadding.optional(),
    strokesIncludedInLayout: z.boolean().optional(),
    layoutSizingHorizontal: layoutSizing.optional().describe("Child sizing on the horizontal axis regardless of layout direction."),
    layoutSizingVertical: layoutSizing.optional().describe("Child sizing on the vertical axis regardless of layout direction."),
    layoutPositioning: layoutPositioning.optional(),
    layoutGrow: z.union([z.literal(0), z.literal(1)]).optional(),
    layoutAlign: z.enum(["MIN", "CENTER", "MAX", "STRETCH", "INHERIT"]).optional(),
  }).refine((input) => layoutFieldNames.some((field) => input[field] !== undefined), "Provide at least one layout field to change.");

server.registerTool("figma_set_layout", {
  title: "Set Figma auto-layout and child sizing",
  description: "Fine-grained auto-layout control on a frame, component or instance, plus layout settings for children. Only provided fields change. Container fields: direction (none/horizontal/vertical), primaryAxisSizing and counterAxisSizing (FIXED/HUG/FILL; FILL needs an auto-layout parent), primaryAxisAlign, counterAxisAlign, itemSpacing, counterAxisSpacing (needs wrap), wrap (horizontal only), padding (number or per-side object), strokesIncludedInLayout. Child fields: layoutSizingHorizontal/Vertical, layoutPositioning (AUTO/ABSOLUTE), layoutGrow, layoutAlign. Validated before changing; a failed write attempts to restore earlier values. figma_set_auto_layout remains available for the simple case.",
  inputSchema: setLayoutSchema,
}, async (input) => {
  try { return output(await sendCommand("setLayout", input)); } catch (error) { return failure(error); }
});

// Only node-ID fields opt in to references. No JSON paths, general expressions,
// SDK eval, dynamic tool routing or access to arbitrary other tool arguments.
const batchStepId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/);
const batchNodeRef = z.strictObject({ from: batchStepId, index: z.number().int().min(0).max(99).default(0) });
const batchNode = z.union([nodeId, batchNodeRef]);
const batchParallelFields = ["names", "descriptions", "descriptionMarkdowns"];
const batchVariants = combineVariantsSchema.shape;
const batchFrame = createFrameSchema.shape;
const batchInstance = createInstanceSchema.shape;
const batchLayout = setLayoutSchema.shape;
const { path: svgPath, parentId: _svgParent, ...svgPlacement } = svgFileFields;
const batchImport = (wire) => z.strictObject({
  parentId: batchNode.optional(),
  files: z.array(z.strictObject(wire
    ? { ...svgPlacement, name: z.string().min(1).max(1_000), svg: z.string().min(1).max(maxSvgFileBytes) }
    : { ...svgPlacement, path: svgPath })).min(1).max(100, {
      error: ({ input, maximum }) => `Received ${input.length} SVG files. Use one group of up to ${maximum} files per call. Nothing was written.`,
    }),
});
const batchActions = {
  moveResizeReparent: {
    schema: z.strictObject({ ...moveFields, nodeId: batchNode, parentId: batchNode.optional() }).refine(hasMovement, "Provide at least one mutation."),
    refs: (a) => [a.nodeId, a.parentId], writes: () => 1, outputs: () => 0,
  },
  duplicateNode: {
    schema: z.strictObject({ ...duplicateFields, nodeId: batchNode, parentId: batchNode.optional() }),
    refs: (a) => [a.nodeId, a.parentId], writes: () => 1, outputs: () => 1,
  },
  bindVariables: {
    schema: z.strictObject({ bindings: z.array(z.strictObject({ ...bindingFields, nodeId: batchNode })).min(1).max(12) }),
    refs: (a) => a.bindings.map((b) => b.nodeId), writes: (a) => a.bindings.length, outputs: () => 0,
  },
  importSvgFiles: {
    schema: batchImport(false), wireSchema: batchImport(true),
    refs: (a) => [a.parentId], writes: () => 0, outputs: (a) => a.files.length,
  },
  setInstanceProperties: {
    schema: z.strictObject({ items: z.array(z.strictObject({
      nodeId: batchNode,
      expectedComponentId: nodeId.optional(),
      properties: z.record(z.string().min(1).max(300), z.union([z.string().max(10_000), z.boolean()]))
        .refine((p) => Object.keys(p).length > 0, "Provide at least one property."),
    })).min(1).max(12) }),
    refs: (a) => a.items.map((item) => item.nodeId), writes: (a) => a.items.length, outputs: () => 0,
  },
  createFrame: { schema: z.strictObject({ ...batchFrame, parentId: batchNode.optional() }), refs: (a) => [a.parentId], writes: () => 1, outputs: () => 1 },
  setConstraints: { schema: designInputSchemas.setConstraints.extend({ nodeId: batchNode }), refs: (a) => [a.nodeId], writes: () => 1, outputs: () => 0 },
  setLayout: { schema: z.strictObject({ ...batchLayout, nodeId: batchNode }).refine((a) => layoutFieldNames.some((f) => a[f] !== undefined), "Provide at least one field to change."), refs: (a) => [a.nodeId], writes: () => 1, outputs: () => 0 },
  renameNodes: {
    schema: z.strictObject({ renames: z.array(z.strictObject({ ...renameNodesSchema.shape.renames.element.shape, nodeId: batchNode, expectedName: z.string().max(500) })).min(1).max(12) }),
    refs: (a) => a.renames.map((r) => r.nodeId), writes: (a) => a.renames.length, outputs: () => 0,
  },
  createComponents: {
    schema: z.strictObject({ ...createComponentsSchema.shape, nodeIds: z.union([
      z.array(batchNode).min(1).max(12), z.strictObject({ allFrom: batchStepId }),
    ]) }),
    refs: (a) => Array.isArray(a.nodeIds) ? a.nodeIds : [],
    writes: (a) => a.nodeIds.length ?? 0,
    outputs: (a, previous) => a.nodeIds.length ?? previous.get(a.nodeIds.allFrom)?.count ?? 0,
  },
  combineAsVariants: { schema: z.strictObject({ ...batchVariants, componentIds: z.array(batchNode).min(1).max(12) }), refs: (a) => a.componentIds, writes: (a) => a.componentIds.length + 1, outputs: () => 1 },
  createComponentInstance: {
    // Never accept an import key. The plugin verifies document ancestry.
    schema: z.strictObject({ index: layerIndex, name: batchInstance.name, x: batchInstance.x, y: batchInstance.y, componentId: batchNode, parentId: batchNode.optional(),
      variantProperties: batchInstance.variantProperties, componentProperties: batchInstance.componentProperties }),
    refs: (a) => [a.componentId, a.parentId], writes: () => 1, outputs: () => 1,
  },
};
const batchStep = (wire) => z.discriminatedUnion("action", Object.entries(batchActions).map(([action, spec]) =>
  z.strictObject({ id: batchStepId, action: z.literal(action), input: wire && spec.wireSchema ? spec.wireSchema : spec.schema }),
));

// Reject mistakes that can be identified without consulting the canvas.
function validateBatchFields({ action, input }, issue) {
  if (action === "createFrame") {
    if (input.noFill && (input.fillColor !== undefined || input.fillTokenId !== undefined)) issue("noFill conflicts with a fill colour or token.");
    if (input.layout === "none" && Object.keys(frameLayoutExtras).some((key) => input[key] !== undefined)) issue("Frame layout options require auto-layout.");
    if (input.counterAxisAlign === "BASELINE" && input.layout !== "horizontal") issue("BASELINE requires horizontal layout.");
    if (!input.parentId && [input.primaryAxisSizing, input.counterAxisSizing].includes("FILL")) issue("FILL requires an auto-layout parent.");
  }
  if (action === "setLayout") {
    if (input.direction === "none" && ["padding", "itemSpacing", "counterAxisSpacing", "wrap", "primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign", "strokesIncludedInLayout"].some((key) => input[key] !== undefined)) issue("Container fields conflict with direction none.");
    if (input.direction === "vertical" && (input.wrap !== undefined || input.counterAxisAlign === "BASELINE")) issue("Wrapping and BASELINE require horizontal layout.");
    if (input.counterAxisSpacing !== undefined && (input.wrap === false || input.direction === "vertical")) issue("counterAxisSpacing requires wrapping.");
  }
}

function acceptsBatchSource(action, fieldIndex, source) {
  // A duplicate keeps its source type. Its native type is checked at use.
  if (source === "duplicateNode") return true;
  if (["moveResizeReparent", "duplicateNode"].includes(action) && fieldIndex === 1) return ["createFrame", "createComponents"].includes(source);
  if (action === "importSvgFiles" || action === "createComponents") return source === "createFrame";
  if (action === "setInstanceProperties") return source === "createComponentInstance";
  if (action === "combineAsVariants") return source === "createComponents";
  if (action === "createComponentInstance" && fieldIndex === 0) return source === "createComponents" || source === "combineAsVariants";
  if (action === "createComponentInstance" || action === "createFrame") return source === "createFrame" || source === "createComponents";
  return true;
}

const batchSchema = (wire) => z.strictObject({
  requireExtendedActions: z.literal(true).optional().describe("Require ordered-batch-edits-v1 before dispatch for same-file components on another page or placed library instances."),
  contextId: z.uuid().describe("Copy plugin.batchContextId from a fresh figma_bridge_status result. Expires on reconnect."),
  pageId: nodeId.describe("The page ID confirmed by figma_bridge_status."),
  steps: z.array(batchStep(wire)).min(1).max(24, {
    error: ({ input, maximum }) => `Received ${input.length} steps. Group compatible edits or split into calls of at most ${maximum} steps. Nothing was written.`,
  }).describe("Every step requires id, action and input. Put action arguments inside input."),
  detail: z.literal("summary").optional().describe("Compact successful steps. Failures always retain full ID lists."),
  includeIds: z.array(batchStepId).min(1).max(24).optional().describe("Retain IDs for these step IDs in a summary."),
}).superRefine(({ steps, detail, includeIds, pageId }, ctx) => {
  const previous = new Map();
  const consumed = new Set();
  let imports = 0;
  let editedImport = false;
  let svgBytes = 0;
  steps.forEach((step, index) => {
    const spec = batchActions[step.action];
    const issue = (message) => ctx.addIssue({ code: "custom", path: ["steps", index], message });
    if (previous.has(step.id)) issue(`Duplicate step ID "${step.id}".`);
    validateBatchFields(step, issue);
    const count = spec.outputs(step.input, previous);
    if (step.action === "importSvgFiles") {
      if (++imports > 1) issue("Use one SVG import group per call, up to 100 files. Nothing was written.");
      if (wire) for (const file of step.input.files) {
        const size = Buffer.byteLength(file.svg);
        if (size > maxSvgFileBytes || (svgBytes += size) > maxSvgBatchBytes) {
          issue("SVG payload exceeds 2 MiB per file or 24 MiB total.");
          break;
        }
        try { assertSafeSvg(file.svg, "Batch SVG"); } catch (error) { issue(error.message); }
      }
    }
    if (step.action === "createComponents") {
      const source = step.input.nodeIds.allFrom;
      if (source) {
        if (previous.get(source)?.action !== "importSvgFiles" || editedImport || consumed.has(source)) issue("allFrom requires an earlier, unmodified importSvgFiles group.");
        consumed.add(source);
      }
      if (batchParallelFields.some((f) => step.input[f] !== undefined && step.input[f].length !== count)) issue("Names and descriptions must match the number of input nodes.");
    }
    const targets = new Set();
    for (const [fieldIndex, value] of spec.refs(step.input).entries()) {
      if (value === undefined) continue;
      const binding = step.input.bindings?.[fieldIndex];
      const key = binding ? JSON.stringify([value, binding.field, ["fills", "strokes"].includes(binding.field) ? binding.paintIndex ?? 0 : 0]) : JSON.stringify(value);
      if (targets.has(key)) issue("A batch action cannot repeat the same target.");
      targets.add(key);
      if (typeof value === "string") continue;
      const source = previous.get(value.from);
      if (source?.action === "importSvgFiles") editedImport = true;
      if (consumed.has(value.from)) issue("An import was already converted. Reference its component outputs instead.");
      if (!source || value.index >= source.count) issue(`Reference ${value.from}[${value.index}] must refer to a created node from an earlier step.`);
      else if (!acceptsBatchSource(step.action, fieldIndex, source.action)) issue(`Incompatible reference from ${source.action} to ${step.action}.`);
      else if (step.action === "setConstraints" && source.topLevel) issue("A top-level layer has no containing frame for constraints. Specify a parentId when creating the layer.");
    }
    if (step.action === "moveResizeReparent" && step.input.parentId && step.input.nodeId?.from) {
      const original = previous.get(step.input.nodeId.from);
      if (original && original.count === 1) original.topLevel = step.input.parentId === pageId;
    }
    const topLevel = step.input.parentId === pageId ||
      (["createFrame", "createComponentInstance", "importSvgFiles"].includes(step.action) && !step.input.parentId);
    previous.set(step.id, { action: step.action, count, topLevel });
  });
  const writes = batchWrites(steps);
  if (writes > 48) ctx.addIssue({ code: "custom", path: ["steps"], message: `Requested ${writes} direct writes. Split into calls of at most 48 direct writes. Nothing was written.` });
  if (includeIds && (!detail || new Set(includeIds).size !== includeIds.length || includeIds.some((id) => !previous.has(id)))) {
    ctx.addIssue({ code: "custom", path: ["includeIds"], message: "Select unique step IDs in summary mode." });
  }
  const metadata = JSON.stringify(wire ? steps.map((step) => step.action === "importSvgFiles"
    ? { ...step, input: { ...step.input, files: step.input.files.map(({ svg, ...file }) => file) } }
    : step) : steps);
  const bytes = Buffer.byteLength(metadata);
  if (bytes > 65_536) ctx.addIssue({ code: "custom", path: ["steps"], message: `Step metadata is ${bytes} bytes. Shorten it or split into calls of at most 64 KiB. Nothing was written.` });
  if (!wire && ctx.issues.length) return explainBatchLimits(steps, writes, bytes, ctx.issues);
});

// Keep the advertised array maxima. The MCP SDK reports these issues before the handler runs.
async function explainBatchLimits(steps, writes, bytes, issues) {
  const oversized = issues.filter((issue) => issue.code === "too_big" && issue.origin === "array" && issue.maximum === 12);
  if (!oversized.length) return;
  let required = steps.length;
  for (const issue of oversized) {
    const { action } = steps[issue.path[1]];
    issue.message = `${action} received ${issue.input.length} targets, limit ${issue.maximum} per step. Nothing was written.`;
    required += Math.ceil(issue.input.length / issue.maximum) - 1;
  }
  // Only suggest splitting list edits with no referenceable outputs: splitting
  // creation can break later from/index references, and a variant set is atomic.
  if (oversized.length !== issues.length || oversized.some((issue) =>
    !["renameNodes", "setInstanceProperties"].includes(steps[issue.path[1]].action))) return;
  // Reserve enough metadata for each new action envelope and its unique ID.
  if (bytes + (required - steps.length) * 128 > 65_536) {
    oversized[0].message += " Splitting inside this call may exceed the 64 KiB metadata limit. Reduce metadata or use smaller calls.";
    return;
  }
  if (required > 12 || writes > 32) {
    const status = await bridgeStatusForMcp().catch(() => null);
    const large = [status?.bridge, status?.plugin].every((side) => side?.capabilities?.includes("ordered-batch-v3"));
    if (required > (large ? 24 : 12) || writes > (large ? 48 : 32)) {
      oversized[0].message += ` Splitting needs ${required} steps and ${writes} direct writes. Use separate calls within ${large ? "24 steps and 48 writes" : "12 steps and 32 writes"} each.`;
      return;
    }
  }
  for (const issue of oversized) {
    issue.message += ` Use ${Math.ceil(issue.input.length / issue.maximum)} steps in the same call (${required} steps and ${writes} direct writes total).`;
  }
}

const batchInputSchema = batchSchema(true);
const batchToolSchema = batchSchema(false);
async function prepareBatch(input) {
  const steps = [];
  for (const step of input.steps) {
    if (step.action !== "importSvgFiles") { steps.push(step); continue; }
    const files = await readSvgFiles(step.input.files).catch((error) => { throw new Error(`${error.message} Nothing was written.`); });
    steps.push({ ...step, input: { ...step.input, files } });
  }
  return { ...input, steps };
}

const batchConstraintReadback = z.object(constraintReadback);

function requireBatchResult(input, result) {
  const invalid = () => {
    throw new Error(`Incomplete or inconsistent batch reply. ${unknownBatchOutcome(input.pageId)}`);
  };
  const ids = (values) => Array.isArray(values) && values.every((id) => typeof id === "string" && id.trim()) && new Set(values).size === values.length;
  const matches = (entry, step) => step && entry?.id === step.id && entry.action === step.action;
  if (typeof result?.ok !== "boolean" || result.pageId !== input.pageId || !Array.isArray(result.completed) || !Array.isArray(result.unattempted)) invalid();
  const known = new Map();
  const strict = needsBatchV2(input) || designCapability("runBatch", input) !== undefined || featureCapabilities("runBatch", input).length > 0;
  const resolve = (ref) => typeof ref === "object" ? known.get(ref.from)?.ids[ref.index] : ref;
  for (const [i, entry] of result.completed.entries()) {
    const step = input.steps[i];
    if (!matches(entry, step) || !ids(entry.createdNodeIds) || !ids(entry.mutatedNodeIds)) invalid();
    const spec = batchActions[step.action];
    const count = spec.outputs(step.input, known);
    if (entry.createdNodeIds.length !== count) invalid();
    const verified = step.action === "bindVariables" ? step.input.bindings.length
      : step.action === "setInstanceProperties" ? step.input.items.length
      : step.action === "importSvgFiles" || step.input.nodeIds?.allFrom ? count : undefined;
    if (strict && (entry.verifiedCount !== verified || entry.uncertainNodeIds !== undefined || entry.error !== undefined || entry.ok === false)) invalid();
    const targets = spec.refs(step.input).map(resolve);
    let expected = step.action === "moveResizeReparent" ? [targets[0]]
      : step.action === "bindVariables" ? [...new Set(targets)]
      : step.action === "combineAsVariants" ? [...entry.createdNodeIds, ...targets]
      : ["setLayout", "renameNodes", "setInstanceProperties"].includes(step.action) ? targets : [];
    if (step.action === "setConstraints") {
      const readback = batchConstraintReadback.safeParse(entry).data;
      if (!readback || readback.nodeId !== targets[0]) invalid();
      expected = constraintsChanged(step.input, readback, invalid) ? targets : [];
    }
    if (entry.mutatedNodeIds.some((id) => !expected.includes(id)) || (step.action !== "renameNodes" && entry.mutatedNodeIds.length !== expected.length)) invalid();
    if (["setInstanceProperties", "bindVariables"].includes(step.action) && entry.mutatedNodeIds.some((id, i) => id !== expected[i])) invalid();
    known.set(step.id, { count, ids: entry.createdNodeIds });
  }
  const firstIncomplete = result.completed.length;
  if (result.ok) {
    if (strict && (result.uncertainNodeIds !== undefined || result.error !== undefined)) invalid();
    if (firstIncomplete !== input.steps.length || result.failed !== undefined || result.unattempted.length) invalid();
  } else {
    const failed = result.failed;
    if (!matches(failed, input.steps[firstIncomplete]) || typeof failed.error !== "string" || !failed.error.trim() || typeof failed.mayHaveChangedCanvas !== "boolean") invalid();
    for (const field of ["createdNodeIds", "mutatedNodeIds", "uncertainNodeIds"]) if (failed[field] !== undefined && !ids(failed[field])) invalid();
    if (strict) {
      const step = input.steps[firstIncomplete];
      const created = failed.createdNodeIds ?? [];
      const mutated = failed.mutatedNodeIds ?? [];
      const uncertain = failed.uncertainNodeIds ?? [];
      if (created.length > batchActions[step.action].outputs(step.input, known)) invalid();
      if (!failed.mayHaveChangedCanvas && (created.length || mutated.length || uncertain.length)) invalid();
      if (["setInstanceProperties", "setConstraints", "moveResizeReparent", "bindVariables"].includes(step.action)) {
        const targets = batchActions[step.action].refs(step.input).map(resolve);
        if (step.action === "moveResizeReparent") targets.length = 1;
        if ([...mutated, ...uncertain].some((id) => !targets.includes(id))) invalid();
      }
    }
    const remaining = input.steps.slice(firstIncomplete + 1);
    if (result.unattempted.length !== remaining.length || result.unattempted.some((entry, i) => !matches(entry, remaining[i]))) invalid();
  }
  return result;
}

// Only compact a fully validated success. Never discard recovery information.
function batchOutput(input, result) {
  if (!result.ok) return { ...output(result), isError: true };
  if (!input.detail || result.undoWarning || result.completed.some((step) => step.warning)) return output(result);
  const completed = result.completed.map(({ id, action, createdNodeIds, mutatedNodeIds, verifiedCount }) => ({
    id, action, created: createdNodeIds.length, mutated: mutatedNodeIds.length, verifiedCount,
    ...(input.includeIds?.includes(id) ? { createdNodeIds, mutatedNodeIds } : {}),
  }));
  return { content: [{ type: "text", text: JSON.stringify({ ...result, completed }) }] };
}

server.registerTool("figma_run_batch", {
  title: "Run ordered Figma actions in one batch",
  description: "Run 1-24 ordered actions and up to 48 direct node writes after figma_bridge_status. Above 12 steps or 32 writes requires ordered-batch-v3 on the bridge owner and plugin. Group repeated edits in one step when the action supports a list. Each step is {id, action, input}. Nest arguments in input, e.g. {id:'name', action:'renameNodes', input:{renames:[...]}}. Use a verified ID or {from: 'earlierStep', index: 0} in node target or parent fields for a compatible earlier output. Use setConstraints with constraints-v1 on both sides. With ordered-batch-edits-v1 use moveResizeReparent, duplicateNode or bindVariables. Indexed positioning also requires layer-index-v1. Set requireExtendedActions=true for local components on another page of this file or overrides on placed library instances. All writes stay on the confirmed page. For auto-layout overlays, explicitly set layoutPositioning to ABSOLUTE with setLayout first. Require expectedName for renames. With ordered-batch-v2, importSvgFiles can feed createComponents via nodeIds:{allFrom:stepId} once for up to 100 files. Use setInstanceProperties to edit linked instances and detail=summary with includeIds for selected steps. For instance overrides, use exact keys and literal local component IDs on this page for swaps. Select variants with variantProperties. Stops at the first failure with full recovery IDs and skipped steps. Earlier edits remain. Inspect what landed before retrying. Does not run scripts, switch pages, import libraries, or delete nodes.",
  inputSchema: batchToolSchema,
}, async (input) => {
  try {
    const prepared = await prepareBatch(input);
    const result = requireBatchResult(prepared, await sendCommand("runBatch", prepared, 120_000));
    return batchOutput(prepared, result);
  } catch (error) { return failure(error); }
});

async function connectMcp() {
  await server.connect(new StdioServerTransport());
  // A stdio MCP process must never outlive its client. Some desktop-app
  // updates can orphan children rather than terminating them, so monitor the
  // parent PID as a final lifecycle guard.
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}

function clearProxyHealthTimer() {
  if (!proxyHealthTimer) return;
  clearInterval(proxyHealthTimer);
  proxyHealthTimer = null;
}

async function checkOwnerAndElect() {
  if (stopping || bridgeRole === "owner" || electionInFlight || proxyHealthInFlight) return;
  proxyHealthInFlight = true;
  let healthy = false;
  try {
    const status = await ownerRequest("/v1/status", {}, Math.min(proxyHealthIntervalMs, 1_500));
    healthy = status.bridge?.version === bridgeVersion && status.bridge?.role === "owner";
  } catch {
    healthy = false;
  } finally {
    proxyHealthInFlight = false;
  }
  if (!healthy) tryBecomeOwner();
}

function scheduleProxyHealthChecks() {
  if (proxyHealthTimer || stopping || bridgeRole === "owner") return;
  proxyHealthTimer = setInterval(checkOwnerAndElect, proxyHealthIntervalMs);
  proxyHealthTimer.unref();
}

function tryBecomeOwner() {
  if (stopping || bridgeListening || electionInFlight) return;
  electionInFlight = true;

  const onError = (error) => {
    electionInFlight = false;
    if (stopping) return;
    setBridgeRole("proxy");
    scheduleProxyHealthChecks();
    if (error.code !== "EADDRINUSE") {
      process.stderr.write(`figma-local bridge owner election failed on ${host}:${port}: ${error.message}\n`);
    }
  };

  bridge.once("error", onError);
  try {
    bridge.listen(port, host, () => {
      bridge.off("error", onError);
      electionInFlight = false;
      bridgeListening = true;
      clearProxyHealthTimer();
      setBridgeRole("owner");
    });
  } catch (error) {
    bridge.off("error", onError);
    onError(error);
  }
}

function stop(exitProcess = false) {
  if (stopping) return;
  stopping = true;
  clearProxyHealthTimer();
  for (const session of sessions.values()) rejectSession(session, "Bridge is stopping.", 503);
  const finish = () => {
    bridgeListening = false;
    if (exitProcess) process.exit(0);
  };
  if (bridgeListening) bridge.close(finish);
  else finish();
}

process.once("SIGINT", () => stop(true));
process.once("SIGTERM", () => stop(true));
process.once("disconnect", () => stop(true));

const orphanWatchdog = setInterval(() => {
  if (process.ppid === 1 && launchParentPid !== 1) stop(true);
}, 1_000);
orphanWatchdog.unref();

connectMcp().catch((error) => {
  process.stderr.write(`figma-local bridge could not start MCP: ${error instanceof Error ? error.message : String(error)}\n`);
  stop(true);
});
tryBecomeOwner();
