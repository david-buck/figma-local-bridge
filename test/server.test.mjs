import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { z } from "zod";
import { vectors } from "./support/vector-fixtures.mjs";

const onePixelPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function imageHarness(overrides = {}) {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const sandbox = {
    Buffer, URL, isIP: net.isIP,
    isAbsolute: (path) => path.startsWith("/"),
    readFile: async () => Buffer.from(onePixelPng, "base64"),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    ...overrides,
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("function imageMimeType("), source.indexOf("async function localizeBatchExports(")), sandbox);
  return sandbox;
}

test("image input validates one approved source and preserves local image bytes", async () => {
  const harness = await imageHarness();
  await assert.rejects(harness.localImageInput({}), /exactly one/);
  await assert.rejects(harness.localImageInput({ path: "/image.png", url: "https://example.com/image.png" }), /exactly one/);
  await assert.rejects(harness.localImageInput({ path: "image.png" }), /absolute/);
  await assert.rejects(harness.localImageInput({ url: "http://example.com/image.png" }), /HTTPS/);
  await assert.rejects(harness.localImageInput({ url: "https://user:password@example.com/image.png" }), /embedded credentials/);
  const image = await harness.localImageInput({ path: "/image.png", name: "Approved" });
  assert.equal(image.imageBase64, onePixelPng);
  assert.equal(image.sourcePath, "/image.png");
  assert.equal(image.path, undefined);
});

test("remote image validation rejects mixed public/private DNS and rechecks redirects", async () => {
  let requests = 0;
  const harness = await imageHarness({ lookup: async () => [
    { address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 },
  ] });
  harness.requestRemoteImage = async () => { requests += 1; return { redirect: "https://private.example/image.png" }; };
  await assert.rejects(harness.readRemoteImage("https://example.com/image.png"), /public IP/);
  assert.equal(requests, 0);
  harness.lookup = async (hostname) => [{ address: hostname === "private.example" ? "10.0.0.1" : "93.184.216.34", family: 4 }];
  await assert.rejects(harness.readRemoteImage("https://example.com/image.png"), /public IP/);
  assert.equal(requests, 1);
});

test("remote images redact URL queries, validate image bytes, and bound redirects", async () => {
  const harness = await imageHarness();
  harness.requestRemoteImage = async () => ({ bytes: Buffer.from(onePixelPng, "base64") });
  const image = await harness.localImageInput({ url: "https://example.com/image.png?token=private#fragment" });
  assert.equal(image.sourcePath, "https://example.com/image.png");
  assert.equal(image.imageBase64, onePixelPng);
  assert.equal(image.url, undefined);
  harness.requestRemoteImage = async () => ({ bytes: Buffer.from("not an image") });
  await assert.rejects(harness.localImageInput({ url: "https://example.com/image.png" }), /valid PNG/);
  let requests = 0;
  harness.requestRemoteImage = async () => { requests += 1; return { redirect: "/again" }; };
  await assert.rejects(harness.readRemoteImage("https://example.com/image.png"), /too many/);
  assert.equal(requests, 6);
});

test("HTTPS image transport pins validated DNS in both Node lookup modes and rejects oversized responses", async () => {
  const address = { address: "93.184.216.34", family: 4 };
  let declaredLength = Buffer.from(onePixelPng, "base64").length;
  const harness = await imageHarness({ https: { request(_url, options, respond) {
    options.lookup("example.com", { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.equal(addresses.length, 1);
      assert.equal(addresses[0].address, address.address);
    });
    options.lookup("example.com", {}, (error, ip, family) => {
      assert.equal(error, null);
      assert.equal(ip, address.address);
      assert.equal(family, address.family);
    });
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { "content-length": String(declaredLength) };
      response.resume = () => {};
      respond(response);
      response.emit("data", Buffer.from(onePixelPng, "base64"));
      response.emit("end");
    };
    return request;
  } } });
  const result = await harness.requestRemoteImage(new URL("https://example.com/image.png"), address);
  assert.equal(result.bytes.toString("base64"), onePixelPng);
  declaredLength = 26 * 1024 * 1024;
  await assert.rejects(harness.requestRemoteImage(new URL("https://example.com/image.png"), address), /25 MB/);
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      socket.close(() => resolve(address.port));
    });
  });
}

async function waitForBridge(url) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      await fetch(url);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

function rpcClient(child) {
  let buffer = "";
  let nextId = 1;
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const newline = buffer.indexOf("\n");
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });

  return {
    request(method, params = {}) {
      const id = nextId;
      nextId += 1;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
  };
}

async function postJson(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function toolJson(result) {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
}

test("bridge advertises and orchestrates review and copy-sync workflows", async (context) => {
  const port = await freePort();
  const commentsPort = await freePort();
  const exportDirectory = await mkdtemp(join(tmpdir(), "figma-local-bridge-test-"));
  const preferencesDirectory = await mkdtemp(join(tmpdir(), "figma-local-bridge-preferences-test-"));
  const commentRequests = [];
  const commentsApi = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;
    commentRequests.push({ method: request.method, url: request.url, token: request.headers["x-figma-token"], body });
    if (request.method === "GET" && request.url === "/v1/files/test-file/comments?as_md=true") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ comments: [
        { id: "comment-1", message: "Tighten this heading", user: { id: "user-1", handle: "Reviewer" }, created_at: "2026-08-21T00:00:00Z", client_meta: { node_id: "1:1", node_offset: { x: 12, y: 16 } } },
        { id: "comment-2", parent_id: "comment-1", message: "Agreed", user: { id: "user-2", handle: "Editor" }, created_at: "2026-08-21T00:01:00Z" },
        { id: "comment-3", message: "Already fixed", resolved_at: "2026-08-21T00:02:00Z", user: { id: "user-1", handle: "Reviewer" } },
      ] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/files/test-file/comments") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "comment-new", message: body.message, parent_id: body.comment_id, user: { id: "test-user", handle: "Test user" }, client_meta: body.client_meta, created_at: "2026-08-21T00:03:00Z" }));
      return;
    }
    if (request.method === "DELETE" && request.url === "/v1/files/test-file/comments/comment-new") {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ err: "Not found" }));
  });
  await new Promise((resolve, reject) => {
    commentsApi.once("error", reject);
    commentsApi.listen(commentsPort, "127.0.0.1", resolve);
  });
  const child = spawn(process.execPath, [new URL(process.env.FIGMA_TEST_BUNDLED === "1" ? "../dist/server.mjs" : "../server.mjs", import.meta.url).pathname], {
    cwd: new URL("../..", import.meta.url).pathname,
    env: {
      ...process.env,
      FIGMA_BRIDGE_PORT: String(port), FIGMA_EXPORT_DIR: exportDirectory, FIGMA_PREFERENCES_DIR: preferencesDirectory,
      FIGMA_ACCESS_TOKEN: "test-token", FIGMA_FILE_KEY: "test-file", FIGMA_API_BASE_URL: `http://127.0.0.1:${commentsPort}`,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  context.after(async () => {
    if (child.exitCode === null) {
      child.stdin.end();
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (child.exitCode === null) child.kill("SIGTERM");
    }
    await rm(exportDirectory, { recursive: true, force: true });
    await rm(preferencesDirectory, { recursive: true, force: true });
    await new Promise((resolve) => commentsApi.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForBridge(`${baseUrl}/health`);
  const dashboard = await fetch(`${baseUrl}/`);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Local Figma MCP Bridge/);
  const initialHttpStatus = await (await fetch(`${baseUrl}/v1/status`)).json();
  assert.equal(initialHttpStatus.connected, false);
  const rpc = rpcClient(child);
  const initialized = await rpc.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "figma-bridge-test", version: "1.0.0" },
  });
  const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  assert.equal(initialized.serverInfo.version, packageVersion);
  assert.match(initialized.instructions, /figma_prepare_review/);
  assert.match(initialized.instructions, /figma_apply_copy_updates/);
  rpc.notify("notifications/initialized");

  const listed = await rpc.request("tools/list");
  const toolNames = new Set(listed.tools.map((tool) => tool.name));
  for (const [, body] of await workflowFiles()) {
    for (const [, name] of body.matchAll(/`(figma_[a-z_]+)`/g)) {
      if (name !== "figma_local") assert.ok(toolNames.has(name), "Workflow refers to missing tool " + name);
    }
  }
  for (const name of [
    "figma_prepare_review", "figma_read_copy", "figma_apply_copy_updates", "figma_set_text_frame", "figma_split_text_block",
    "figma_archive_nodes", "figma_supersede_layout", "figma_compose_frame", "figma_start_composition", "figma_operation_status", "figma_copy_style_from_node", "figma_list_page_tokens", "figma_copy_image_fill", "figma_place_local_image",
    "figma_get_user_preferences", "figma_set_user_preference", "figma_delete_user_preference", "figma_revert_user_preferences", "figma_resolve_design_choice",
    "figma_list_design_system_assets", "figma_create_component_instance", "figma_apply_design_style",
    "figma_comment_status", "figma_list_comments", "figma_post_comment", "figma_delete_comment",
    "figma_set_text_case", "figma_inspect_canvas_layout", "figma_create_section", "figma_rename_nodes",
    "figma_create_variables", "figma_bind_variables", "figma_create_text_styles", "figma_create_effect_styles", "figma_create_paint_styles", "figma_apply_styles",
    "figma_create_components", "figma_set_description", "figma_combine_as_variants", "figma_component_properties", "figma_create_page", "figma_set_layout",
    "figma_import_svg", "figma_import_svg_files", "figma_replace_vector_shapes", "figma_set_constraints",
    "figma_set_instance_properties", "figma_unbind_variables", "figma_get_component_keys", "figma_duplicate_node", "figma_query_page_nodes",
  ]) {
    assert.ok(toolNames.has(name), `${name} should be advertised`);
  }
  assert.equal(toolJson(await rpc.request("tools/call", { name: "figma_bridge_status", arguments: {} })).connected, false);

  const commentStatus = toolJson(await rpc.request("tools/call", { name: "figma_comment_status", arguments: {} }));
  assert.equal(commentStatus.available, true);
  assert.equal(commentStatus.fileKeySource, "FIGMA_FILE_KEY");
  const urlCommentStatus = toolJson(await rpc.request("tools/call", {
    name: "figma_comment_status",
    arguments: { fileKey: "https://www.figma.com/design/url-key/Example" },
  }));
  assert.equal(urlCommentStatus.fileKey, "url-key");
  assert.equal(urlCommentStatus.fileKeySource, "tool input");
  const comments = toolJson(await rpc.request("tools/call", { name: "figma_list_comments", arguments: {} }));
  assert.equal(comments.count, 2);
  assert.equal(comments.comments[1].parentId, "comment-1");
  const postedComment = toolJson(await rpc.request("tools/call", {
    name: "figma_post_comment",
    arguments: { message: "Please check this frame", nodeId: "1:1", x: 20, y: 30 },
  }));
  assert.equal(postedComment.comment.id, "comment-new");
  assert.deepEqual(commentRequests.at(-1).body.client_meta, { node_id: "1:1", node_offset: { x: 20, y: 30 } });
  const reply = toolJson(await rpc.request("tools/call", {
    name: "figma_post_comment",
    arguments: { message: "Updated", replyToCommentId: "comment-1" },
  }));
  assert.equal(reply.comment.parentId, "comment-1");
  assert.equal(commentRequests.at(-1).body.comment_id, "comment-1");
  const deletedComment = toolJson(await rpc.request("tools/call", {
    name: "figma_delete_comment",
    arguments: { confirmed: true, commentId: "comment-new" },
  }));
  assert.equal(deletedComment.deletedCommentId, "comment-new");
  assert.ok(commentRequests.every((request) => request.token === "test-token"));

  const initialPreferences = toolJson(await rpc.request("tools/call", { name: "figma_get_user_preferences", arguments: {} }));
  assert.equal(initialPreferences.revision, 0);
  assert.equal(initialPreferences.count, 0);
  const savedPreference = toolJson(await rpc.request("tools/call", {
    name: "figma_set_user_preference",
    arguments: {
      confirmed: true, expectedRevision: 0, designSystem: "Demo A", category: "component",
      rule: "Use the compact card for sample summaries.", scope: { documentType: "sample" },
      asset: { role: "summary card", componentKey: "demo-a-compact-card", componentName: "Compact card" },
    },
  }));
  assert.equal(savedPreference.revision, 1);
  const stalePreferenceWrite = await rpc.request("tools/call", {
    name: "figma_set_user_preference",
    arguments: { confirmed: true, expectedRevision: 0, designSystem: "Demo B", category: "general", rule: "This stale write must not land." },
  });
  assert.equal(stalePreferenceWrite.isError, true);
  assert.match(stalePreferenceWrite.content[0].text, /revision changed/i);
  const resolvedChoice = toolJson(await rpc.request("tools/call", {
    name: "figma_resolve_design_choice",
    arguments: {
      intent: "summary card", documentType: "sample",
      candidates: [
        { candidateId: "demo-a", designSystem: "Demo A", assetType: "component", name: "Compact card", role: "summary card", key: "demo-a-compact-card" },
        { candidateId: "demo-b", designSystem: "Demo B", assetType: "component", name: "Summary card", role: "summary card", key: "demo-b-summary-card" },
      ],
    },
  }));
  assert.equal(resolvedChoice.resolved, true);
  assert.equal(resolvedChoice.selected.candidateId, "demo-a");
  const tiedChoice = toolJson(await rpc.request("tools/call", {
    name: "figma_resolve_design_choice",
    arguments: {
      intent: "primary action",
      candidates: [
        { candidateId: "a", designSystem: "Alpha", assetType: "component", name: "Button" },
        { candidateId: "b", designSystem: "Beta", assetType: "component", name: "Button" },
      ],
    },
  }));
  assert.equal(tiedChoice.needsClarification, true);
  assert.equal(tiedChoice.resolved, false);

  const denied = await fetch(`${baseUrl}/v1/connect`, {
    method: "OPTIONS",
    headers: { origin: "https://untrusted.example" },
  });
  assert.equal(denied.status, 403);

  const sessionId = "test-session";
  const connected = await postJson(`${baseUrl}/v1/connect`, {
    sessionId,
    clientId: "test-client",
    info: { pluginVersion: "test", capabilities: ["composition-image-audit-v2", "design-system-v1", "ordered-batch-v1"], editorType: "figma", pageId: "0:1", pageName: "Campaign", selectionCount: 0 },
  });
  assert.equal(connected.status, 200);
  const status = toolJson(await rpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(status.connected, true);
  assert.equal(status.plugin.pageName, "Campaign");
  assert.equal(status.mcpProcess.role, "owner");
  assert.equal(status.mcpProcess.version, packageVersion);
  assert.equal(status.bridge.parentProcessId, process.pid);
  assert.match(status.warnings.join(" "), /Plugin lacks design-system-v2.*Reopen Local MCP Bridge/);

  const proxyChild = spawn(process.execPath, [new URL(process.env.FIGMA_TEST_BUNDLED === "1" ? "../dist/server.mjs" : "../server.mjs", import.meta.url).pathname], {
    cwd: new URL("../..", import.meta.url).pathname,
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(port), FIGMA_EXPORT_DIR: exportDirectory, FIGMA_PREFERENCES_DIR: preferencesDirectory },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let proxyStderr = "";
  proxyChild.stderr.setEncoding("utf8");
  proxyChild.stderr.on("data", (chunk) => { proxyStderr += chunk; });
  context.after(async () => {
    if (proxyChild.exitCode === null) {
      proxyChild.stdin.end();
      await Promise.race([
        new Promise((resolve) => proxyChild.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (proxyChild.exitCode === null) proxyChild.kill("SIGTERM");
    }
  });
  const proxyRpc = rpcClient(proxyChild);
  const proxyInitialized = await proxyRpc.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "figma-bridge-proxy-test", version: "1.0.0" },
  });
  assert.equal(proxyInitialized.serverInfo.version, packageVersion);
  proxyRpc.notify("notifications/initialized");
  const proxyStatus = toolJson(await proxyRpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(proxyStatus.connected, true);
  assert.equal(proxyStatus.mcpProcess.role, "proxy");
  assert.equal(proxyStatus.mcpProcess.ownerProcessId, child.pid);
  assert.equal(proxyStatus.mcpProcess.version, packageVersion);
  assert.equal(proxyStatus.mcpProcess.parentProcessId, process.pid);
  assert.equal(proxyStatus.bridge.port, port);

  async function serveOne(expectedName, createResult) {
    while (true) {
      const response = await fetch(`${baseUrl}/v1/poll?sessionId=${sessionId}&pageId=0%3A1&pageName=Campaign&selectionCount=0`);
      if (response.status === 204) continue;
      assert.equal(response.status, 200);
      const { command } = await response.json();
      assert.equal(command.name, expectedName);
      const result = await createResult(command);
      const posted = await postJson(`${baseUrl}/v1/result`, { sessionId, id: command.id, ok: true, result });
      assert.equal(posted.status, 204);
      return command;
    }
  }

  const batch = {
    contextId: proxyStatus.plugin.batchContextId,
    pageId: "0:1",
    steps: [
      { id: "frame", action: "createFrame", input: { name: "Button" } },
      { id: "convert", action: "createComponents", input: { nodeIds: [{ from: "frame" }] } },
      { id: "place", action: "createComponentInstance", input: { componentId: { from: "convert", index: 0 }, y: 144 } },
    ],
  };
  assert.match(batch.contextId, /^[\da-f-]{36}$/);
  assert.notEqual(batch.contextId, sessionId);
  assert.ok((await rpc.request("tools/list", {})).tools.some(tool => tool.name === "figma_run_batch"));
  const orderedWorker = serveOne("runBatch", (command) => {
    assert.equal(command.input.contextId, undefined);
    assert.equal(command.input.pageId, "0:1");
    assert.equal(command.input.steps[0].input.width, 320);
    assert.deepEqual(command.input.steps[1].input.nodeIds, [{ from: "frame", index: 0 }]);
    return { ok: true, pageId: "0:1", completed: batch.steps.map((step, index) => ({
      id: step.id, action: step.action, createdNodeIds: [`1:${index + 1}`], mutatedNodeIds: [],
    })), unattempted: [] };
  });
  const grouped = toolJson(await proxyRpc.request("tools/call", { name: "figma_run_batch", arguments: batch }));
  await orderedWorker;
  assert.deepEqual(grouped.completed.map(step => step.id), ["frame", "convert", "place"]);
  const partial = {
    ok: false, pageId: batch.pageId, completed: grouped.completed.slice(0, 1),
    failed: { id: "convert", action: "createComponents", mayHaveChangedCanvas: true, error: "Conversion interrupted", uncertainNodeIds: ["1:1"] },
    unattempted: [{ id: "place", action: "createComponentInstance" }],
  };
  const partialWorker = serveOne("runBatch", () => partial);
  const interrupted = await proxyRpc.request("tools/call", { name: "figma_run_batch", arguments: batch });
  await partialWorker;
  assert.equal(interrupted.isError, true);
  assert.deepEqual(JSON.parse(interrupted.content[0].text), partial);
  for (const inconsistent of [
    { ...grouped, pageId: "anotherPage" },
    { ...grouped, completed: grouped.completed.slice(0, 1) },
    { ...grouped, completed: [...grouped.completed].reverse() },
    { ...grouped, completed: grouped.completed.map((step) => ({ ...step, createdNodeIds: [] })) },
    { ...partial, unattempted: [] },
    { ...partial, failed: { ...partial.failed, id: "place" } },
  ]) {
    const worker = serveOne("runBatch", () => inconsistent);
    const reply = await proxyRpc.request("tools/call", { name: "figma_run_batch", arguments: batch });
    await worker;
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /outcome is unknown.*0:1/i);
  }
  const layout = { id: "layout", action: "setLayout", input: { nodeId: "1:1", direction: "horizontal" } };
  for (const invalid of [
    { ...batch, contextId: randomUUID() },
    { ...batch, pageId: "anotherPage" },
    { ...batch, steps: [batch.steps[1], batch.steps[0]] },
    { ...batch, steps: [batch.steps[0], batch.steps[0]] },
    { ...batch, steps: [batch.steps[0], { ...batch.steps[1], input: { nodeIds: [{ from: "frame", index: 1 }] } }] },
    { ...batch, steps: [...batch.steps, { id: "bad", action: "deleteNode", input: {} }] },
    { ...batch, steps: [{ ...batch.steps[0], input: { name: "A", width: -5 } }] },
    { ...batch, steps: [{ ...batch.steps[0], input: { name: "A", sourceCode: "not an accepted field" } }] },
    { ...batch, steps: [{ ...batch.steps[1], input: { nodeIds: ["1:1"], names: ["A", "B"] } }] },
    { ...batch, steps: [batch.steps[0], { ...batch.steps[1], input: { nodeIds: [{ from: "frame" }, { from: "frame", index: 0 }] } }] },
    { ...batch, steps: [batch.steps[0], { ...batch.steps[2], input: { componentId: { from: "frame" } } }] },
    { ...batch, steps: [layout, { ...batch.steps[1], input: { nodeIds: [{ from: "layout" }] } }] },
    { ...batch, steps: [{ ...batch.steps[1], input: { nodeIds: ["1:1", "1:1"] } }] },
    { ...batch, steps: [{ ...batch.steps[0], input: { name: "A", noFill: true, fillColor: "#123456" } }] },
    { ...batch, steps: [{ ...batch.steps[0], input: { name: "A", layout: "vertical", counterAxisAlign: "BASELINE" } }] },
    { ...batch, steps: [{ ...layout, input: { nodeID: "1:1", itemSpacing: 8 } }] },
    { ...batch, steps: [{ ...layout, input: { nodeId: "1:1", padding: { top: 4, botom: 8 } } }] },
    { ...batch, steps: [{ ...layout, input: { nodeId: "1:1", wrap: false, counterAxisSpacing: 8 } }] },
    { ...batch, steps: [{ id: "rename", action: "renameNodes", input: { renames: [{ nodeId: "1:1", name: "Updated" }] } }] },
    { ...batch, steps: Array.from({ length: 13 }, (_, i) => ({ ...layout, id: `step${i}` })) },
    { ...batch, steps: Array.from({ length: 3 }, (_, i) => ({ ...batch.steps[1], id: `step${i}`,
      input: { nodeIds: Array.from({ length: 11 }, (_, j) => `${i + 1}:${j}`) } })) },
    { ...batch, steps: [{ ...batch.steps[1], input: { nodeIds: Array.from({ length: 7 }, (_, i) => `1:${i}`), descriptions: Array(7).fill("a".repeat(10_000)) } }] },
  ]) {
    const result = await proxyRpc.request("tools/call", { name: "figma_run_batch", arguments: invalid });
    assert.equal(result.isError, true);
  }

  const textCaseWorker = serveOne("setTextCase", (command) => {
    assert.deepEqual(command.input, { nodeId: "2:1", textCase: "upper", expectedText: "Quarterly outlook" });
    return { mutatedNodeIds: ["2:1"], before: { text: "Quarterly outlook", textCase: "ORIGINAL" }, after: { text: "Quarterly outlook", textCase: "UPPER" } };
  });
  const casedText = toolJson(await rpc.request("tools/call", {
    name: "figma_set_text_case",
    arguments: { nodeId: "2:1", textCase: "upper", expectedText: "Quarterly outlook" },
  }));
  await textCaseWorker;
  assert.equal(casedText.after.text, "Quarterly outlook");
  assert.equal(casedText.after.textCase, "UPPER");

  const attributedSvg = '<svg width="10" height="10"><rect width="10" height="10" /></svg>';
  const svgWorker = serveOne("importSvg", (command) => {
    assert.equal(command.input.svg, attributedSvg);
    return { createdNodeIds: ["9:1"], node: { id: "9:1", name: "Attributed SVG", type: "FRAME" } };
  });
  const importedSvg = toolJson(await rpc.request("tools/call", {
    name: "figma_import_svg",
    arguments: { name: "Attributed SVG", svg: attributedSvg, x: 0, y: 0 },
  }));
  await svgWorker;
  assert.equal(importedSvg.node.id, "9:1");

  const scriptedSvg = await rpc.request("tools/call", {
    name: "figma_import_svg",
    arguments: { name: "Unsafe script", svg: "<svg><script>alert(1)</script></svg>", x: 0, y: 0 },
  });
  assert.equal(scriptedSvg.isError, true);
  assert.match(scriptedSvg.content[0].text, /scripts, iframes, or foreignObject/);

  const eventHandlerSvg = await rpc.request("tools/call", {
    name: "figma_import_svg",
    arguments: { name: "Unsafe event", svg: '<svg><rect onclick="alert(1)" /></svg>', x: 0, y: 0 },
  });
  assert.equal(eventHandlerSvg.isError, true);
  assert.match(eventHandlerSvg.content[0].text, /event handlers/);

  const layoutWorker = serveOne("inspectCanvasLayout", (command) => {
    assert.deepEqual(command.input, {
      proposed: { x: 900, y: 0, width: 600, height: 500 },
      ignoreNodeIds: [],
      includeHidden: false,
      limit: 250,
    });
    return {
      page: { id: "0:1", name: "Campaign" },
      contentBounds: { x: 0, y: 0, width: 800, height: 600 },
      sections: [],
      topLevelNodes: [],
      collision: { clear: true, overlapCount: 0, overlaps: [] },
    };
  });
  const inspectedLayout = toolJson(await rpc.request("tools/call", {
    name: "figma_inspect_canvas_layout",
    arguments: { proposed: { x: 900, y: 0, width: 600, height: 500 } },
  }));
  await layoutWorker;
  assert.equal(inspectedLayout.collision.clear, true);

  const sectionWorker = serveOne("createSection", (command) => {
    assert.deepEqual(command.input, {
      name: "Reference board",
      width: 600,
      height: 500,
      x: 900,
      y: 0,
      collisionPolicy: "reject",
    });
    return {
      createdNodeIds: ["10:1"],
      section: { id: "10:1", name: "Reference board", type: "SECTION" },
      placement: { clear: true, overlapCount: 0, overlaps: [] },
    };
  });
  const createdSection = toolJson(await rpc.request("tools/call", {
    name: "figma_create_section",
    arguments: { name: "Reference board", width: 600, height: 500, x: 900, y: 0 },
  }));
  await sectionWorker;
  assert.equal(createdSection.section.type, "SECTION");

  // Design-system tools: advertised schemas, validation, and forwarding to the plugin.
  const composeSchema = JSON.stringify(listed.tools.find((tool) => tool.name === "figma_compose_frame").inputSchema);
  for (const field of ["paddingTop", "paddingLeft", "primaryAxisSizing", "counterAxisAlign", "fillTokenId"]) assert.match(composeSchema, new RegExp(field));
  const createFrameSchema = JSON.stringify(listed.tools.find((tool) => tool.name === "figma_create_frame").inputSchema);
  for (const field of ["paddingBottom", "primaryAxisAlign", "counterAxisSizing"]) assert.match(createFrameSchema, new RegExp(field));

  async function forwards(toolName, commandName, args, expectedInput, result) {
    const worker = serveOne(commandName, (command) => {
      assert.deepEqual(command.input, expectedInput);
      return result;
    });
    const response = toolJson(await rpc.request("tools/call", { name: toolName, arguments: args }));
    await worker;
    assert.deepEqual(response, result);
  }
  async function rejectsInput(toolName, args, pattern) {
    const response = await rpc.request("tools/call", { name: toolName, arguments: args });
    assert.equal(response.isError, true, `${toolName} should reject ${JSON.stringify(args)}`);
    if (pattern) assert.match(response.content[0].text, pattern);
  }

  const variableArgs = { collectionName: "Semantic", modes: ["Light", "Dark"], variables: [{ name: "color/action", type: "COLOR", values: { Light: "#336699", Dark: { alias: "color/base" } }, scopes: ["ALL_FILLS"] }] };
  await forwards("figma_create_variables", "createVariables", variableArgs, variableArgs, { collection: { id: "C:1", name: "Semantic" }, variables: [{ id: "VariableID:1:1", name: "color/action" }] });
  await rejectsInput("figma_create_variables", { ...variableArgs, variables: [{ name: "c", type: "COLOR", values: { Light: "blue" } }] }, /does not match type COLOR/);
  await rejectsInput("figma_create_variables", { ...variableArgs, variables: [{ name: "n", type: "FLOAT", values: { Light: "12" } }] }, /does not match type FLOAT/);
  await rejectsInput("figma_create_variables", { ...variableArgs, variables: [] });
  await rejectsInput("figma_create_variables", { ...variableArgs, modes: ["Light", "Light"] }, /unique/);
  await rejectsInput("figma_create_variables", { ...variableArgs, variables: [{ name: "n", type: "NUMBER", values: { Light: 1 } }] });
  await rejectsInput("figma_create_variables", { ...variableArgs, variables: Array.from({ length: 201 }, (_, index) => ({ name: `v${index}`, type: "FLOAT", values: { Light: index } })) });

  const bindArgs = { bindings: [{ nodeId: "1:1", field: "fills", variableId: "VariableID:1:1" }, { nodeId: "1:1", field: "cornerRadius", variableId: "VariableID:1:2", paintIndex: 0 }] };
  await forwards("figma_bind_variables", "bindVariables", bindArgs, bindArgs, { mutatedNodeIds: ["1:1"], boundCount: 2 });
  await rejectsInput("figma_bind_variables", { bindings: [{ nodeId: "1:1", field: "backgroundColor", variableId: "VariableID:1:1" }] });
  await rejectsInput("figma_bind_variables", { bindings: [] });

  const textStyleArgs = { styles: [{ name: "Heading/H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 32, lineHeight: { unit: "PERCENT", value: 120 }, letterSpacing: -0.5, textCase: "upper" }, { name: "Body", fontFamily: "Inter", fontStyle: "Regular", fontSize: 16, lineHeight: "auto" }] };
  await forwards("figma_create_text_styles", "createTextStyles", textStyleArgs, textStyleArgs, { styles: [{ id: "S:1", name: "Heading/H1", created: true }, { id: "S:2", name: "Body", created: true }] });
  await rejectsInput("figma_create_text_styles", { styles: [{ name: "No font", fontStyle: "Regular", fontSize: 12 }] });
  await rejectsInput("figma_create_text_styles", { styles: [{ name: "Bad", fontFamily: "Inter", fontStyle: "Regular", fontSize: 0 }] });

  const effectStyleArgs = { styles: [{ name: "Elevation/1", effects: [{ type: "DROP_SHADOW", color: "#00000040", offsetX: 0, offsetY: 2, radius: 4, spread: 1 }, { type: "LAYER_BLUR", radius: 8 }] }] };
  await forwards("figma_create_effect_styles", "createEffectStyles", effectStyleArgs, effectStyleArgs, { styles: [{ id: "S:3", name: "Elevation/1", created: true }] });
  await rejectsInput("figma_create_effect_styles", { styles: [{ name: "Bad", effects: [{ type: "DROP_SHADOW", radius: 4 }] }] }, /needs offsetX and offsetY/);
  await rejectsInput("figma_create_effect_styles", { styles: [{ name: "Empty", effects: [] }] });

  const paintStyleArgs = { styles: [{ name: "Brand/Primary", color: "#336699", colorVariableId: "VariableID:1:1", description: "Action colour" }] };
  await forwards("figma_create_paint_styles", "createPaintStyles", paintStyleArgs, paintStyleArgs, { styles: [{ id: "S:4", name: "Brand/Primary", created: true }] });
  await rejectsInput("figma_create_paint_styles", { styles: [{ name: "Bad", color: "blue" }] });
  await rejectsInput("figma_create_paint_styles", { styles: [{ name: "Bad", color: "#FFFFFF", opacity: 2 }] });

  const applyArgs = { nodeId: "1:1", textStyleId: "S:1", fillStyleId: "S:4" };
  await forwards("figma_apply_styles", "applyStyles", applyArgs, applyArgs, { mutatedNodeIds: ["1:1"] });
  await rejectsInput("figma_apply_styles", { nodeId: "1:1" }, /at least one style ID/);

  const componentArgs = { nodeIds: ["1:1", "1:2"], names: ["flags/NZ", "flags/AU"], descriptions: ["New Zealand flag. NZ, Aotearoa", "Australia flag. AU"], descriptionMarkdowns: ["**NZ**", "**AU**"] };
  await forwards("figma_create_components", "createComponents", componentArgs, componentArgs, {
    createdNodeIds: ["1:11", "1:12"],
    components: [{ sourceNodeId: "1:1", id: "1:11" }, { sourceNodeId: "1:2", id: "1:12" }],
  });
  await rejectsInput("figma_create_components", { nodeIds: ["1:1", "1:2"], names: ["flags/NZ"] }, /names must have one entry per node ID/);
  await rejectsInput("figma_create_components", { nodeIds: ["1:1"], descriptions: ["a", "b"] }, /descriptions must have one entry per node ID/);
  await rejectsInput("figma_create_components", { nodeIds: [] });

  const descriptionArgs = { items: [{ id: "1:1", description: "New Zealand flag" }, { id: "S:4", description: "Brand blue", descriptionMarkdown: "**Brand**" }, { id: "VariableID:1:1", description: "Action colour" }] };
  await forwards("figma_set_description", "setDescription", descriptionArgs, descriptionArgs, { updatedCount: 3 });
  await rejectsInput("figma_set_description", { items: [] });
  await rejectsInput("figma_set_description", { items: [{ id: "1:1" }] });
  await rejectsInput("figma_set_description", { items: Array.from({ length: 101 }, (_, index) => ({ id: `1:${index}`, description: "x" })) });

  const variantArgs = { componentIds: ["1:1", "1:2"], name: "Button", layout: { columns: 2 } };
  await forwards("figma_combine_as_variants", "combineAsVariants", variantArgs, { ...variantArgs, layout: { columns: 2, gapX: 16, gapY: 16, padding: 24 } }, { createdNodeIds: ["1:9"], propertyNames: ["Size"] });
  await rejectsInput("figma_combine_as_variants", { componentIds: ["1:1"], name: "Button", layout: { columns: 0 } });
  await rejectsInput("figma_combine_as_variants", { componentIds: [], name: "Button" });

  const propertyArgs = { nodeId: "1:1", add: [{ name: "Label", type: "TEXT", defaultValue: "Go" }, { name: "Show icon", type: "BOOLEAN", defaultValue: true }], references: [{ layerId: "1:2", property: "characters", propertyName: "Label" }] };
  await forwards("figma_component_properties", "componentProperties", propertyArgs, { ...propertyArgs, edit: [] }, { added: [{ name: "Label", key: "Label#1:0" }] });
  await rejectsInput("figma_component_properties", { nodeId: "1:1" }, /Provide add, edit or references/);
  await rejectsInput("figma_component_properties", { nodeId: "1:1", add: [{ name: "On", type: "BOOLEAN", defaultValue: "yes" }] }, /does not match type BOOLEAN/);
  await rejectsInput("figma_component_properties", { nodeId: "1:1", references: [{ layerId: "1:2", property: "fills", propertyName: "Label" }] });

  await forwards("figma_create_page", "createPage", { name: "Components" }, { name: "Components", switchTo: false }, { page: { id: "0:2", name: "Components" } });
  await forwards("figma_create_page", "createPage", { name: "Foundations", switchTo: true }, { name: "Foundations", switchTo: true }, { page: { id: "0:3", name: "Foundations" } });
  await rejectsInput("figma_create_page", { name: "   " });

  const layoutArgs = { nodeId: "1:1", direction: "horizontal", primaryAxisSizing: "HUG", counterAxisSizing: "FIXED", primaryAxisAlign: "SPACE_BETWEEN", counterAxisAlign: "BASELINE", itemSpacing: 8, wrap: true, counterAxisSpacing: 4, padding: { top: 4, left: 8 }, strokesIncludedInLayout: true, layoutGrow: 1 };
  await forwards("figma_set_layout", "setLayout", layoutArgs, layoutArgs, { mutatedNodeIds: ["1:1"] });
  await rejectsInput("figma_set_layout", { nodeId: "1:1" }, /at least one layout field/);
  await rejectsInput("figma_set_layout", { nodeId: "1:1", primaryAxisSizing: "STRETCH" });
  await rejectsInput("figma_set_layout", { nodeId: "1:1", layoutGrow: 2 });

  const frameWorker = serveOne("createFrame", (command) => {
    assert.equal(command.input.paddingTop, 4);
    assert.equal(command.input.padding, 8);
    assert.equal(command.input.primaryAxisSizing, "HUG");
    assert.equal(command.input.counterAxisAlign, "CENTER");
    return { createdNodeIds: ["20:1"] };
  });
  const extraFrame = toolJson(await rpc.request("tools/call", { name: "figma_create_frame", arguments: { name: "Card", layout: "horizontal", padding: 8, paddingTop: 4, primaryAxisSizing: "HUG", counterAxisAlign: "CENTER" } }));
  await frameWorker;
  assert.deepEqual(extraFrame.createdNodeIds, ["20:1"]);
  await rejectsInput("figma_create_frame", { name: "Bad", primaryAxisSizing: "STRETCH" });

  // File-based SVG import: the server reads, checks and forwards the exact bytes.
  const flagSvg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 60 30">\n  <defs><linearGradient id="g"><stop offset="0" stop-color="#012169"/><stop offset="1" stop-color="#C8102E"/></linearGradient><path id="star" d="M0 0h2v2z"/></defs>\n  <rect width="60" height="30" fill="url(#g)"/>\n  <use xlink:href="#star" href="#star"/>\n  <text x="1" y="9">Aotearoa ā é 🇦🇺</text>\n</svg>\n';
  const svgPath = (name) => join(exportDirectory, name);
  await writeFile(svgPath("nz.svg"), flagSvg);
  await writeFile(svgPath("au.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#00008B"/></svg>');
  await writeFile(svgPath("big.svg"), `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(2 * 1024 * 1024)}--></svg>`);
  await writeFile(svgPath("latin1.svg"), Buffer.concat([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>'), Buffer.from([0xff, 0xfe]), Buffer.from("</title></svg>")]));
  await writeFile(svgPath("empty.svg"), "");
  await writeFile(svgPath("not-svg.txt"), flagSvg);
  const unsafeSvgs = {
    "script.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', /script/],
    "event.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="x()" width="1" height="1"/></svg>', /event attribute/],
    "js-url.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>', /javascript:|href/],
    "foreign.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>', /foreignObject/],
    "image.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><image width="1" height="1"/></svg>', /<image>/],
    "http-href.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><use href="http://example.com/a.svg#x"/></svg>', /only internal #fragment/],
    "xlink-file.svg": ['<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="file:///etc/passwd"/></svg>', /only internal #fragment/],
    "data-href.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><use href="data:image/png;base64,AAAA"/></svg>', /only internal #fragment/],
    "url-http.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://example.com/p.svg#a)"/></svg>', /url\(\) pointing/],
    "url-data.svg": ['<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(\'data:image/svg+xml,x\')"/></svg>', /url\(\) pointing/],
    "entity.svg": ['<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>', /entity|svg/i],
  };
  for (const [file, [markup]] of Object.entries(unsafeSvgs)) await writeFile(svgPath(file), markup);

  const svgFilesArgs = { files: [{ path: svgPath("nz.svg"), name: "flags/NZ", x: 10, y: 20, width: 64 }, { path: svgPath("au.svg"), parentId: "1:1", height: 32 }] };
  const svgFilesWorker = serveOne("importSvgFiles", (command) => {
    assert.equal(command.input.files.length, 2);
    assert.equal(command.input.files[0].svg, flagSvg);
    assert.equal(Buffer.from(command.input.files[0].svg, "utf8").equals(Buffer.from(flagSvg, "utf8")), true);
    const { svg: _markup, ...placement } = command.input.files[0];
    assert.deepEqual(placement, { name: "flags/NZ", x: 10, y: 20, width: 64 });
    assert.equal(command.input.files[1].name, "au");
    assert.equal(command.input.files[1].parentId, "1:1");
    assert.equal(command.input.files[1].height, 32);
    assert.match(command.input.files[1].svg, /^<svg /);
    return { createdNodeIds: ["30:1", "30:2"], importedCount: 2, files: [{ name: "flags/NZ", createdNodeIds: ["30:1"] }, { name: "au", createdNodeIds: ["30:2"] }] };
  });
  const importedFiles = toolJson(await rpc.request("tools/call", { name: "figma_import_svg_files", arguments: svgFilesArgs }));
  await svgFilesWorker;
  assert.deepEqual(importedFiles.files.map((file) => file.createdNodeIds[0]), ["30:1", "30:2"]);

  const svgPathWorker = serveOne("importSvg", (command) => {
    assert.equal(command.input.svg, flagSvg);
    assert.equal(command.input.path, undefined);
    assert.equal(command.input.name, "NZ flag");
    return { createdNodeIds: ["31:1"] };
  });
  const importedPath = toolJson(await rpc.request("tools/call", { name: "figma_import_svg", arguments: { name: "NZ flag", path: svgPath("nz.svg") } }));
  await svgPathWorker;
  assert.deepEqual(importedPath.createdNodeIds, ["31:1"]);

  await rejectsInput("figma_import_svg", { name: "Both", path: svgPath("nz.svg"), svg: flagSvg }, /exactly one of svg or path/);
  await rejectsInput("figma_import_svg", { name: "Neither" }, /exactly one of svg or path/);
  const rejectedReads = [
    [{ path: "relative/nz.svg" }, /must be absolute/],
    [{ path: svgPath("not-svg.txt") }, /must end in \.svg/],
    [{ path: svgPath("missing.svg") }, /ENOENT|no such file/i],
    [{ path: exportDirectory + "/" }, /must end in \.svg/],
    [{ path: svgPath("big.svg") }, /at most 2 MB/],
    [{ path: svgPath("latin1.svg") }, /not valid UTF-8/],
    [{ path: svgPath("empty.svg") }, /is empty/],
    ...Object.entries(unsafeSvgs).map(([file, [, pattern]]) => [{ path: svgPath(file) }, pattern]),
  ];
  for (const [file, pattern] of rejectedReads) {
    await rejectsInput("figma_import_svg", { name: "Rejected", ...file }, pattern);
    // All-or-nothing: one bad file beside a good one rejects the whole batch before the plugin is contacted.
    await rejectsInput("figma_import_svg_files", { files: [{ path: svgPath("nz.svg") }, file] }, /No SVG files were imported/);
  }
  await rejectsInput("figma_import_svg_files", { files: [] });
  await rejectsInput("figma_import_svg_files", { files: Array.from({ length: 101 }, () => ({ path: svgPath("nz.svg") })) });
  await rejectsInput("figma_import_svg_files", { files: [{ path: svgPath("nz.svg"), width: 0 }] });

  // Follow-up tools: variant instances, instance properties, unbinding, keys, duplicate placement, no-fill shapes.
  const instanceArgs = { componentId: "20:0", variantProperties: { size: "md", state: "default" }, parentId: "1:1", name: "Primary button" };
  const instanceWorker = serveOne("createComponentInstance", (command) => {
    assert.deepEqual(command.input, { ...instanceArgs, x: 0, y: 0 });
    return { createdNodeIds: ["21:1"], instanceId: "21:1", componentProperties: { "Label#1:0": { type: "TEXT", value: "Go" } }, exposedPropertyKeys: ["Label#1:0"] };
  });
  const instanceResult = toolJson(await rpc.request("tools/call", { name: "figma_create_component_instance", arguments: instanceArgs }));
  await instanceWorker;
  assert.equal(instanceResult.instanceId, "21:1");
  await rejectsInput("figma_create_component_instance", { componentId: "20:0", componentKey: "k" }, /exactly one of componentId or componentKey/);
  await rejectsInput("figma_create_component_instance", { componentId: "20:0", variantProperties: { size: 3 } });

  const instancePropertyArgs = { items: [{ nodeId: "21:1", properties: { Label: "Continue", "Show icon": false, size: "sm", Icon: "20:50" } }] };
  await forwards("figma_set_instance_properties", "setInstanceProperties", instancePropertyArgs, instancePropertyArgs, { updatedCount: 1, mutatedNodeIds: ["21:1"] });
  await rejectsInput("figma_set_instance_properties", { items: [] });
  await rejectsInput("figma_set_instance_properties", { items: [{ nodeId: "21:1", properties: {} }] }, /at least one property/);
  await rejectsInput("figma_set_instance_properties", { items: [{ nodeId: "21:1", properties: { Label: 5 } }] });
  await rejectsInput("figma_set_instance_properties", { items: Array.from({ length: 101 }, (_, index) => ({ nodeId: `1:${index}`, properties: { Label: "x" } })) });

  const unbindArgs = { bindings: [{ nodeId: "1:1", field: "fills", paintIndex: 0 }, { nodeId: "1:1", field: "cornerRadius" }] };
  await forwards("figma_unbind_variables", "unbindVariables", unbindArgs, unbindArgs, { unboundCount: 2 });
  await rejectsInput("figma_unbind_variables", { bindings: [{ nodeId: "1:1", field: "backgroundColor" }] });
  await rejectsInput("figma_unbind_variables", { bindings: [] });

  await forwards("figma_get_component_keys", "getComponentKeys", { ids: ["20:0", "60:1"], namePrefix: "flags/" }, { ids: ["20:0", "60:1"], namePrefix: "flags/", limit: 100 }, { count: 2, components: [] });
  await forwards("figma_get_component_keys", "getComponentKeys", { namePrefix: "flags/", limit: 5 }, { namePrefix: "flags/", limit: 5 }, { count: 0, components: [] });
  await rejectsInput("figma_get_component_keys", {}, /Provide ids or namePrefix/);
  await rejectsInput("figma_get_component_keys", { ids: Array.from({ length: 101 }, (_, index) => `1:${index}`) });

  const duplicateArgs = { nodeId: "1:1", name: "Flag 2", parentId: "40:1", x: 4, y: 8 };
  await forwards("figma_duplicate_node", "duplicateNode", duplicateArgs, { ...duplicateArgs, offsetX: 16, offsetY: 16 }, { createdNodeIds: ["40:5"] });
  await forwards("figma_duplicate_node", "duplicateNode", { nodeId: "1:1" }, { nodeId: "1:1", offsetX: 16, offsetY: 16 }, { createdNodeIds: ["40:6"] });

  await forwards("figma_create_ellipse", "createEllipse", { name: "Ring", width: 10, height: 10, strokeColor: "#112233", noFill: true }, { name: "Ring", width: 10, height: 10, x: 0, y: 0, strokeColor: "#112233", noFill: true }, { createdNodeIds: ["30:1"] });
  await forwards("figma_create_rectangle", "createRectangle", { name: "Ghost", width: 10, height: 10, fillOpacity: 0 }, { name: "Ghost", width: 10, height: 10, x: 0, y: 0, fillOpacity: 0 }, { createdNodeIds: ["30:2"] });
  await forwards("figma_query_page_nodes", "queryPageNodes", { selector: "FRAME > TEXT[name*=Title]" }, { selector: "FRAME > TEXT[name*=Title]", limit: 250, includeHierarchy: false, maxDepth: 4 }, { count: 0, nodes: [] });

  const commandNames = [];
  const fakePlugin = (async () => {
    for (let handled = 0; handled < 3;) {
      const response = await fetch(`${baseUrl}/v1/poll?sessionId=${sessionId}&pageId=0%3A1&pageName=Campaign&selectionCount=0`);
      if (response.status === 204) continue;
      assert.equal(response.status, 200);
      const { command } = await response.json();
      commandNames.push(command.name);
      let result;
      if (command.name === "prepareReviewData") {
        assert.deepEqual(command.input, { nodeIds: ["1:1", "1:2"], detail: "summary", auditOverflow: true });
        result = {
          content: { page: { id: "0:1", name: "Campaign" }, frameCount: 2, frames: [], copy: "Left\n\nRight" },
          overflowAudits: ["1:1", "1:2"].map((id) => ({ frame: { id }, textCount: 0, warningCount: 0, text: [] })),
        };
      } else if (command.name === "exportFramePng") {
        result = { imageBase64: onePixelPng, mimeType: "image/png", nodeId: command.input.nodeId, nodeName: `Frame ${command.input.nodeId}`, width: 1, height: 1 };
      } else {
        throw new Error(`Unexpected command ${command.name}`);
      }
      const posted = await postJson(`${baseUrl}/v1/result`, { sessionId, id: command.id, ok: true, result });
      assert.equal(posted.status, 204);
      handled += 1;
    }
  })();

  const prepared = toolJson(await rpc.request("tools/call", {
    name: "figma_prepare_review",
    arguments: { nodeIds: ["1:1", "1:2"], auditOverflow: true, maxDimension: 1_024, scale: 1 },
  }));
  await fakePlugin;
  assert.deepEqual(commandNames, ["prepareReviewData", "exportFramePng", "exportFramePng"]);
  assert.equal(prepared.content.copy, "Left\n\nRight");
  assert.equal(prepared.exports.length, 2);
  assert.equal(prepared.overflowAudits.length, 2);
  for (const exported of prepared.exports) {
    const bytes = await readFile(exported.path);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }

  const summaryWorker = serveOne("readFrameContent", (command) => {
    assert.deepEqual(command.input, { nodeId: "1:1", detail: "summary", includeHidden: false });
    return { frame: { id: "1:1", name: "Left" }, textCount: 1, excludedHiddenTextCount: 0, text: [{ id: "2:1", copy: "Visible", bounds: { x: 1, y: 1, width: 50, height: 10 }, fontSizes: [16], effectiveVisible: true }], copy: "Visible" };
  });
  const summary = toolJson(await rpc.request("tools/call", {
    name: "figma_read_frame_content",
    arguments: { nodeId: "1:1" },
  }));
  await summaryWorker;
  assert.equal(summary.copy, "Visible");
  assert.equal(summary.text[0].hierarchy, undefined);

  const composeWorker = serveOne("composeFrame", (command) => {
    assert.equal(command.input.elements[1].spans[0].fontStyle, "Bold");
    assert.equal(command.input.elements[1].spans[0].textCase, "upper");
    assert.equal(command.input.audit, true);
    assert.equal(command.input.export, true);
    return {
      createdNodeIds: ["7:1", "7:2", "7:3"],
      frame: { id: "7:1", name: "Replacement" },
      imageAudit: { requiredCount: 0, filledCount: 0, warningCount: 0, warnings: [] },
      elements: [{ key: "panel", id: "7:2" }, { key: "copy", id: "7:3" }],
      audits: [{ frameId: "7:1", result: { frame: { id: "7:1" }, warningCount: 0, text: [] } }],
      exports: [{ frameId: "7:1", result: { imageBase64: onePixelPng, mimeType: "image/png", nodeId: "7:1", nodeName: "Replacement", width: 1, height: 1 } }],
      verificationComplete: true,
    };
  });
  const composed = toolJson(await rpc.request("tools/call", {
    name: "figma_compose_frame",
    arguments: {
      frame: { name: "Replacement", width: 300, height: 400, x: 0, y: 0, fillColor: "#FFFFFF" },
      elements: [
        { type: "frame", key: "panel", name: "Panel", width: 260, height: 100, x: 20, y: 20, fillColor: "#EEEEEE" },
        { type: "text", key: "copy", parentKey: "panel", text: "Heading\nBody", x: 12, y: 12, width: 236, spans: [{ start: 0, end: 7, fontStyle: "Bold", textCase: "upper" }] },
      ],
    },
  }));
  await composeWorker;
  assert.match(composed.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(composed.verificationComplete, true);
  assert.equal(composed.exports[0].result.imageBase64, undefined);
  const composePng = await readFile(composed.exports[0].result.path);
  assert.deepEqual([...composePng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const emptyComposeWorker = serveOne("composeFrame", () => ({}));
  const emptyCompose = await rpc.request("tools/call", {
    name: "figma_compose_frame",
    arguments: {
      frame: { name: "Empty response test", width: 300, height: 200, x: 800, y: 0 },
      elements: [{ type: "rectangle", key: "panel", name: "Panel", width: 280, height: 180, x: 10, y: 10 }],
      audit: false,
      export: false,
    },
  });
  await emptyComposeWorker;
  assert.equal(emptyCompose.isError, true);
  const emptyComposeError = JSON.parse(emptyCompose.content[0].text);
  assert.equal(emptyComposeError.ok, false);
  assert.equal(emptyComposeError.error.code, "COMPOSITION_EMPTY_OR_INCOMPLETE");

  const trackedArguments = {
    frame: { name: "Tracked board", width: 320, height: 220, x: 1_200, y: 0 },
    elements: [{ type: "rectangle", key: "photo", name: "Required photo", width: 280, height: 160, x: 20, y: 20, imageRequired: true }],
    audit: false,
    export: false,
  };
  const startedComposition = toolJson(await rpc.request("tools/call", { name: "figma_start_composition", arguments: trackedArguments }));
  assert.equal(startedComposition.state, "queued");
  assert.match(startedComposition.operationId, /^[0-9a-f-]{36}$/);
  const trackedPoll = await fetch(`${baseUrl}/v1/poll?sessionId=${sessionId}&pageId=0%3A1&pageName=Campaign&selectionCount=0`);
  assert.equal(trackedPoll.status, 200);
  const trackedCommand = (await trackedPoll.json()).command;
  assert.equal(trackedCommand.name, "composeFrame");
  assert.equal(trackedCommand.id, startedComposition.operationId);
  const progressResponse = await postJson(`${baseUrl}/v1/progress`, {
    sessionId,
    id: trackedCommand.id,
    progress: { phase: "elements", message: "Creating Required photo.", current: 55, total: 100, percent: 55 },
  });
  assert.equal(progressResponse.status, 204);
  const runningComposition = toolJson(await rpc.request("tools/call", {
    name: "figma_operation_status",
    arguments: { operationId: startedComposition.operationId },
  }));
  assert.equal(runningComposition.state, "running");
  assert.equal(runningComposition.progress.percent, 55);
  const trackedResult = {
    ok: true,
    createdNodeIds: ["11:1", "11:2"],
    frame: { id: "11:1", name: "Tracked board" },
    elements: [{ key: "photo", id: "11:2", name: "Required photo", type: "RECTANGLE" }],
    audits: [],
    imageAudit: { requiredCount: 1, filledCount: 0, warningCount: 1, warnings: [{ key: "photo", nodeId: "11:2", warning: "Required image area has no image fill." }] },
    exports: [],
    verificationComplete: false,
  };
  const trackedResultResponse = await postJson(`${baseUrl}/v1/result`, { sessionId, id: trackedCommand.id, ok: true, result: trackedResult });
  assert.equal(trackedResultResponse.status, 204);
  const completedComposition = toolJson(await rpc.request("tools/call", {
    name: "figma_operation_status",
    arguments: { operationId: startedComposition.operationId },
  }));
  assert.equal(completedComposition.state, "succeeded");
  assert.equal(completedComposition.result.verificationComplete, false);
  assert.equal(completedComposition.result.imageAudit.warningCount, 1);
  const resumedComposition = toolJson(await rpc.request("tools/call", {
    name: "figma_start_composition",
    arguments: { operationId: startedComposition.operationId, ...trackedArguments },
  }));
  assert.equal(resumedComposition.state, "succeeded");

  const approvedImagePath = join(exportDirectory, "approved.png");
  await writeFile(approvedImagePath, Buffer.from(onePixelPng, "base64"));
  const imageWorker = serveOne("placeLocalImage", (command) => {
    assert.equal(command.input.sourcePath, approvedImagePath);
    assert.equal(command.input.mimeType, "image/png");
    assert.equal(command.input.imageBase64, onePixelPng);
    return { createdNodeIds: ["8:1"], node: { id: "8:1", name: "Approved photo", type: "RECTANGLE" }, source: { path: approvedImagePath, mimeType: "image/png" }, image: { scaleMode: "FILL" } };
  });
  const placedImage = toolJson(await rpc.request("tools/call", {
    name: "figma_place_local_image",
    arguments: { path: approvedImagePath, name: "Approved photo", width: 300, height: 200, x: 0, y: 0 },
  }));
  await imageWorker;
  assert.equal(placedImage.node.id, "8:1");

  const compactWorker = serveOne("readCopy", (command) => {
    assert.deepEqual(command.input, { nodeIds: ["1:1"], includeHidden: false });
    return {
      page: { id: "0:1", name: "Campaign" },
      includeHidden: false,
      frameCount: 1,
      excludedHiddenTextCount: 1,
      frames: [{ frame: { id: "1:1", name: "Left", bounds: { x: 0, y: 0, width: 100, height: 100 } }, textCount: 1, excludedHiddenTextCount: 1, text: [{ id: "2:1", copy: "Visible", bounds: { x: 1, y: 1, width: 50, height: 10 }, visible: true, opacity: 1, effectiveOpacity: 1, effectiveVisible: true }], copy: "Visible" }],
      copy: "Visible",
    };
  });
  const compact = toolJson(await proxyRpc.request("tools/call", {
    name: "figma_read_copy",
    arguments: { nodeIds: ["1:1"] },
  }));
  await compactWorker;
  assert.equal(compact.copy, "Visible");
  assert.equal(compact.excludedHiddenTextCount, 1);

  const batchWorker = serveOne("applyCopyUpdates", (command) => {
    assert.equal(command.input.includeHidden, false);
    assert.equal(command.input.updates[0].expectedText, "Visible");
    return {
      mutatedNodeIds: ["2:1"],
      updates: [{ nodeId: "2:1", before: "Visible", after: "Updated", changed: true, styleStrategy: "minimal-range" }],
      audits: [{ frameId: "1:1", result: { frame: { id: "1:1" }, includeHidden: false, textCount: 1, skippedHiddenTextCount: 1, warningCount: 0, text: [] } }],
      exports: [{ frameId: "1:1", result: { imageBase64: onePixelPng, mimeType: "image/png", nodeId: "1:1", nodeName: "Left", width: 1, height: 1 } }],
      verificationComplete: true,
    };
  });
  const applied = toolJson(await rpc.request("tools/call", {
    name: "figma_apply_copy_updates",
    arguments: {
      updates: [{ nodeId: "2:1", text: "Updated", expectedText: "Visible" }],
      auditFrames: ["1:1"],
      exportFrames: ["1:1"],
    },
  }));
  await batchWorker;
  assert.equal(applied.verificationComplete, true);
  assert.equal(applied.audits[0].result.skippedHiddenTextCount, 1);
  assert.equal(applied.exports[0].result.imageBase64, undefined);
  const batchPng = await readFile(applied.exports[0].result.path);
  assert.deepEqual([...batchPng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const displacedPoll = fetch(`${baseUrl}/v1/poll?sessionId=${sessionId}&pageId=0%3A1&pageName=Campaign&selectionCount=0`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const takeover = await postJson(`${baseUrl}/v1/connect`, {
    sessionId: "replacement-session",
    clientId: "replacement-client",
    info: { pluginVersion: "test", editorType: "figma", pageId: "0:2", pageName: "Review", selectionCount: 1 },
  });
  assert.equal(takeover.status, 200);
  assert.equal((await displacedPoll).status, 409);
  const replacementStatus = toolJson(await rpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(replacementStatus.plugin.pageName, "Review");
  assert.equal(replacementStatus.plugin.selectionCount, 1);

  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  let failoverHttpStatus;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/v1/status`);
      if (response.ok) {
        const candidate = await response.json();
        if (candidate.bridge.processId === proxyChild.pid) {
          failoverHttpStatus = candidate;
          break;
        }
      }
    } catch {
      // The port is briefly unavailable while the proxy is taking ownership.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(failoverHttpStatus?.bridge.role, "owner");
  const failoverMcpStatus = toolJson(await proxyRpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(failoverMcpStatus.connected, false);
  assert.equal(failoverMcpStatus.mcpProcess.role, "owner");
  assert.equal(stderr, "");
  assert.equal(proxyStderr, "");
});

// Execute the actual transport handlers with controlled timers and no listening socket.
async function commandHarness({ vector = false } = {}) {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const session = { sessionId: "test", info: { capabilities: ["composition-image-audit-v2", "design-system-v1", "ordered-batch-v1"] }, queue: [], pending: new Map(), poll: null };
  const timers = new Map();
  let nextId = 0;
  let handler;
  const sandbox = {
    URL,
    http: { createServer(callback) { handler = callback; } },
    host: "127.0.0.1", port: 0,
    operations: new Map(),
    sessions: new Map([["test", session]]),
    replacedSessions: new Map(),
    compositionImageCapability: "composition-image-audit-v2",
    operationRetentionMs: 60 * 60_000,
    operationHardTimeoutMs: 30 * 60_000,
    activeSessions: () => [session],
    batchInputSchema: { parse: (input) => input }, // Full schema is exercised through the SDK above.
    getSession: () => session,
    updateSession() {},
    cleanString: (value, maxLength = 200) => typeof value === "string" ? value.trim().slice(0, maxLength) : undefined,
    requireCompositionResult: (data) => data,
    localizeBatchExports: async (data) => data,
    isAllowedBrowserOrigin: () => true,
    readJson: async (request) => request.body,
    randomUUID: () => `command-${++nextId}`,
    setTimeout(callback) { const token = ++nextId; timers.set(token, callback); return token; },
    clearTimeout: (token) => timers.delete(token),
    json(response, status, body) { response.status = status; response.body = body; },
  };
  vm.createContext(sandbox);
  if (vector) {
    Object.assign(sandbox, { z, Buffer, bridgeVersion: "current", nodeId: z.string().min(1) });
    vm.runInContext(source.slice(source.indexOf("const maxSvgFileBytes"), source.indexOf("async function readSvgFile(")) +
      source.slice(source.indexOf("const vectorOptions ="), source.indexOf('server.registerTool("figma_replace_vector_shapes"')), sandbox);
    session.batchContextId = randomUUID();
    session.initialFileKey = "test-file";
    Object.assign(session.info, { pageId: "0:1", pluginVersion: "current", editorType: "figma", fileKey: "test-file" });
    session.info.capabilities.push("vector-replacement-v1");
  }
  vm.runInContext(
    source.slice(source.indexOf("function rejectSession("), source.indexOf("function activeSessions(")) +
    source.slice(source.indexOf("function cleanOperations("), source.indexOf("function addSession(")) +
    source.slice(source.indexOf("const bridge = http.createServer("), source.indexOf("async function ownerRequest(")), sandbox,
  );
  return {
    session,
    readVectorResult: sandbox.requireVectorResult,
    send: (name = "mutate", input = {}) => sandbox.sendLocalCommand(name, input, 1_000),
    sendTracked: (options = {}) => sandbox.sendTrackedLocalCommand("composeFrame", { elements: [{}] }, { timeoutMs: 1_000, ...options }),
    operationStatus: (operationId) => sandbox.operationSnapshot(sandbox.getOperation(operationId), true),
    replaceSession: () => sandbox.rejectSession(session, "Session replaced.", 409, true),
    expire() {
      const [token, callback] = timers.entries().next().value;
      timers.delete(token);
      callback();
    },
    expireLatest() {
      const [token, callback] = [...timers.entries()].at(-1);
      timers.delete(token);
      callback();
    },
    completePoll: () => sandbox.completePoll(session),
    async request(method, url, body) {
      const response = { once() {} };
      await handler({ method, url, body, headers: {}, once() {} }, response);
      return response;
    },
  };
}

test("session replacement distinguishes queued and dispatched batch outcomes", async () => {
  for (const dispatched of [false, true]) {
    const harness = await commandHarness();
    harness.session.batchContextId = "context";
    harness.session.info.pageId = "0:1";
    const pending = harness.send("runBatch", { contextId: "context", pageId: "0:1", steps: [] });
    if (dispatched) await harness.request("GET", "/v1/poll?sessionId=test");
    const rejected = assert.rejects(pending, dispatched ? /outcome is unknown.*0:1/ : /batch was not dispatched/);
    harness.replaceSession();
    await rejected;
    assert.equal(harness.session.queue.length, 0);
  }
});

test("a dispatched batch timeout requires inspection before retry", async () => {
  const harness = await commandHarness();
  harness.session.batchContextId = "context";
  harness.session.info.pageId = "0:1";
  const pending = harness.send("runBatch", { contextId: "context", pageId: "0:1", steps: [] });
  await harness.request("GET", "/v1/poll?sessionId=test");
  harness.expire();
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /dispatched.*unknown.*inspect page 0:1.*what landed before retrying/i);
    assert.doesNotMatch(error.message, /nothing was written/i);
    return true;
  });
});

test("queued timeout removes the command before polling resumes", async () => {
  const harness = await commandHarness();
  const result = harness.send();
  const rejected = assert.rejects(result, /Figma did not respond/i);
  harness.expire();
  await rejected;
  assert.equal(harness.session.queue.length, 0);
  const poll = await harness.request("GET", "/v1/poll?sessionId=test");
  assert.equal(poll.body, undefined);
  assert.ok(harness.session.poll);
});

for (const delivery of ["immediate", "waiting"]) {
  test(`${delivery} poll skips stale entries and delivers live commands once in order`, async () => {
    const harness = await commandHarness();
    harness.session.queue.push({ id: "stale", name: "mutate", input: {} });
    const first = harness.send();
    const second = harness.send();
    let poll;
    if (delivery === "immediate") {
      poll = await harness.request("GET", "/v1/poll?sessionId=test");
    } else {
      poll = {};
      harness.session.poll = { response: poll, timeout: null };
      harness.completePoll();
    }
    assert.equal(poll.body.command.id, "command-1");
    const secondPoll = await harness.request("GET", "/v1/poll?sessionId=test");
    assert.equal(secondPoll.body.command.id, "command-3");
    for (const command of [poll.body.command, secondPoll.body.command]) {
      const response = await harness.request("POST", "/v1/result", { sessionId: "test", id: command.id, ok: true, result: command.id });
      assert.equal(response.status, 204);
    }
    assert.deepEqual(await Promise.all([first, second]), ["command-1", "command-3"]);
    const emptyPoll = await harness.request("GET", "/v1/poll?sessionId=test");
    assert.equal(emptyPoll.body, undefined);
  });
}

test("waiting poll preserves ordinary success and clears its command timeout", async () => {
  const harness = await commandHarness();
  const poll = await harness.request("GET", "/v1/poll?sessionId=test");
  const result = harness.send();
  assert.equal(poll.status, 200);
  const response = await harness.request("POST", "/v1/result", { id: poll.body.command.id, ok: true, result: { changed: true } });
  assert.equal(response.status, 204);
  assert.deepEqual(await result, { changed: true });
  assert.equal(harness.session.pending.size, 0);
  assert.equal(harness.session.queue.length, 0);
});

test("dispatched timeout reports an unknown outcome and ignores a late result", async () => {
  const harness = await commandHarness();
  const result = harness.send();
  const poll = await harness.request("GET", "/v1/poll?sessionId=test");
  const rejected = assert.rejects(result, /outcome is unknown.*re-read.*before retrying/i);
  harness.expire();
  await rejected;
  const late = await harness.request("POST", "/v1/result", { id: poll.body.command.id, ok: true, result: { changed: true } });
  assert.equal(late.status, 404);
  assert.equal(harness.session.pending.size, 0);
  assert.equal(harness.session.queue.length, 0);
});

test("tracked composition wait timeout preserves progress and accepts a late result", async () => {
  const harness = await commandHarness();
  const result = harness.sendTracked();
  const poll = await harness.request("GET", "/v1/poll?sessionId=test");
  const operationId = poll.body.command.id;
  const rejected = assert.rejects(result, new RegExp(`operation ${operationId} is still running.*figma_operation_status`, "i"));
  harness.expireLatest();
  await rejected;
  assert.equal(harness.operationStatus(operationId).state, "running");
  const progress = await harness.request("POST", "/v1/progress", { sessionId: "test", id: operationId, progress: { phase: "export", message: "Exporting preview.", percent: 88 } });
  assert.equal(progress.status, 204);
  assert.equal(harness.operationStatus(operationId).progress.percent, 88);
  const late = await harness.request("POST", "/v1/result", { sessionId: "test", id: operationId, ok: true, result: { frame: { id: "1:1" } } });
  assert.equal(late.status, 204);
  assert.equal(harness.operationStatus(operationId).state, "succeeded");
  assert.equal(harness.operationStatus(operationId).result.frame.id, "1:1");
  assert.equal(harness.session.pending.size, 0);
});

test("tracked compositions reject an old plugin before queueing any mutation", async () => {
  const harness = await commandHarness();
  harness.session.info = { pluginVersion: "0.13.4" };
  await assert.rejects(harness.sendTracked({ waitForCompletion: false }), /reload.*updated.*plugin/i);
  assert.equal(harness.session.pending.size, 0);
  assert.equal(harness.session.queue.length, 0);
});

for (const dispatched of [false, true]) {
  test(`session replacement marks ${dispatched ? "dispatched" : "queued"} tracked work ${dispatched ? "unknown" : "failed"}`, async () => {
    const harness = await commandHarness();
    const started = await harness.sendTracked({ waitForCompletion: false });
    if (dispatched) await harness.request("GET", "/v1/poll?sessionId=test");
    harness.replaceSession();
    const status = harness.operationStatus(started.operationId);
    assert.equal(status.state, dispatched ? "unknown" : "failed");
    assert.match(status.error, dispatched ? /inspect.*document before retrying/i : /not dispatched/i);
    assert.equal(harness.session.pending.size, 0);
    assert.equal(harness.session.queue.length, 0);
  });
}

const proxyProcess = {
  host: "127.0.0.1", port: 3846, process: { pid: 501 }, launchParentPid: 500,
  bridgeVersion: "current", initialBridgeRole: Promise.resolve(), bridgeRole: "proxy",
};

test("status distinguishes a stale listener from a stale plugin, even on matching versions", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const capabilities = ["design-system-v1", "design-system-v2", "ordered-batch-v1", "ordered-batch-v2", "ordered-batch-v3", "constraints-v1"];
  const bridge = { role: "owner", processId: 101, version: "current", capabilities };
  const plugin = { pluginVersion: "current", capabilities };
  const proxy = vm.createContext({
    ...proxyProcess, sharedCapabilities: capabilities,
    async ownerRequest(path) {
      assert.equal(path, "/v1/status");
      return { bridge, connected: true, plugin };
    },
  });
  vm.runInContext(source.slice(source.indexOf("async function bridgeStatusForMcp("), source.indexOf("function output(")), proxy);
  const healthy = await proxy.bridgeStatusForMcp();
  assert.equal(healthy.warnings, undefined);
  assert.deepEqual({ ...healthy.mcpProcess }, { role: "proxy", processId: 501, parentProcessId: 500, ownerProcessId: 101, version: "current" });
  bridge.capabilities = capabilities.filter((c) => c !== "design-system-v2");
  const stale = await proxy.bridgeStatusForMcp();
  assert.equal(stale.connected, true);
  assert.equal(stale.warnings.length, 1);
  assert.match(stale.warnings[0], /Owner lacks design-system-v2.*PID 101.*127\.0\.0\.1:3846.*proxy.*PID 501.*lsof.*Restart the owning client/);
  bridge.capabilities = capabilities;
  bridge.version = "old";
  assert.match((await proxy.bridgeStatusForMcp()).warnings[0], /versions differ.*version old.*version current/);
  bridge.version = "current";
  plugin.pluginVersion = "old";
  assert.match((await proxy.bridgeStatusForMcp()).warnings[0], /Plugin and MCP versions differ.*Reopen/);
  plugin.pluginVersion = "current";
  plugin.capabilities = [];
  assert.match((await proxy.bridgeStatusForMcp()).warnings[0], /Plugin lacks .*design-system-v2.*Reopen/);
  proxy.ownerRequest = async () => ({});
  await assert.rejects(proxy.bridgeStatusForMcp(), /127\.0\.0\.1:3846.*lsof/);
});

test("design edits reject an old owner before forwarding and identify the target when a proxy reply is lost", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const capabilities = ["design-system-v1", "ordered-batch-v2"];
  let commands = 0;
  const proxy = vm.createContext({
    ...proxyProcess,
    async ownerRequest(path) {
      if (path === "/v1/status") return { bridge: { capabilities, processId: 101, version: "old" } };
      commands++;
      throw new Error("Lost owner response");
    },
  });
  vm.runInContext(source.slice(source.indexOf("function needsDesignSystemTools("), source.indexOf("function sendLocalCommand(")) +
    source.slice(source.indexOf("async function sendCommand("), source.indexOf("function output(")), proxy);
  for (const name of ["setVariableMode", "setInstanceExposure", "addVariantInteractions", "queryPageNodes"]) {
    await assert.rejects(proxy.sendCommand(name, { nodeIds: ["1:2"] }), /design-system-v2.*PID 101.*:3846.*version old.*proxy.*lsof.*no command was sent/i);
  }
  for (const [name, input, flag] of [["queryPageNodes", { fields: ["id"] }, "compact-nodes-v1"],
    ["previewStructure", { nodeId: "1:2" }, "structure-warnings-v1"],
    ["readComponentProperties", { nodeId: "1:2" }, "read-properties-v1"], ["createComponents", { detail: "summary" }, "compact-writes-v1"]]) {
    await assert.rejects(proxy.sendCommand(name, input), new RegExp("Owner lacks " + flag));
  }
  await assert.rejects(proxy.sendCommand("createFrame", { index: 0 }), /Owner lacks layer-index-v1.*no command was sent/i);
  assert.equal(commands, 0);
  capabilities.push("design-system-v2", "ordered-batch-v1", "ordered-batch-v3");
  const input = { nodeId: "1:2", horizontal: "MIN", vertical: "SCALE" };
  const batch = { steps: [{ id: "pin", action: "setConstraints", input }] };
  for (const [name, args] of [["setConstraints", input], ["runBatch", batch]]) {
    await assert.rejects(proxy.sendCommand(name, args), /Owner lacks constraints-v1.*PID 101.*no command was sent/i);
  }
  assert.equal(commands, 0);
  await assert.rejects(proxy.sendCommand("runBatch", { steps: [{ action: "duplicateNode", input: {nodeId:"1:2"} }] }), /Owner lacks ordered-batch-edits-v1/);
  capabilities.push("constraints-v1");
  await assert.rejects(proxy.sendCommand("setConstraints", input), /unknown.*1:2/);
  await assert.rejects(proxy.sendCommand("setInstanceExposure", { instanceId: "1:2" }), /unknown.*1:2/);
  assert.equal(commands, 2);
});

test("a proxy refuses an old owner before sending a tracked command", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  for (const compatible of [false, true]) {
    const requests = [];
    const sandbox = {
      ...proxyProcess,
      trackedCompositionCapability: "tracked-composition-v1",
      async ownerRequest(path, options) {
        requests.push({ path, options });
        if (path === "/v1/status") return { bridge: { version: compatible ? "0.14.0" : "0.13.4", capabilities: compatible ? ["tracked-composition-v1"] : undefined } };
        return { result: { operationId: "same-id", state: "queued" }, operation: { state: "running" } };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(source.indexOf("function needsDesignSystemTools("), source.indexOf("function sendLocalCommand(")) + source.slice(source.indexOf("async function sendTrackedCommand("), source.indexOf("function output(")), sandbox);
    if (!compatible) {
      await assert.rejects(sandbox.sendTrackedCommand("composeFrame", {}, { operationId: "same-id", waitForCompletion: false }), /restart.*updated build.*no command was sent/i);
      await assert.rejects(sandbox.operationStatusForMcp("same-id", true), /restart/i);
      assert.ok(requests.every((request) => request.path === "/v1/status"));
    } else {
      for (let retry = 0; retry < 2; retry++) await sandbox.sendTrackedCommand("composeFrame", {}, { operationId: "same-id", waitForCompletion: false });
      const commands = requests.filter((request) => request.path === "/v1/mcp-command");
      assert.equal(commands.length, 2);
      assert.ok(commands.every((request) => JSON.parse(request.options.body).operationId === "same-id"));
      assert.equal((await sandbox.operationStatusForMcp("same-id", true)).state, "running");
    }
  }
});

test("a lost owner reply retains the recovery ID and retry does not enqueue a duplicate", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  for (const waitForCompletion of [false, true]) {
    const owner = await commandHarness();
    let loseReply = true;
    let generatedIds = 0;
    const sandbox = {
      initialBridgeRole: Promise.resolve(), bridgeRole: "proxy", trackedCompositionCapability: "tracked-composition-v1",
      randomUUID: () => `recovery-${++generatedIds}`,
      async ownerRequest(path, options) {
        if (path === "/v1/status") return { bridge: { capabilities: ["tracked-composition-v1"] } };
        const body = JSON.parse(options.body);
        if (path === "/v1/mcp-operation-status") return { operation: owner.operationStatus(body.operationId) };
        const result = await owner.sendTracked({ operationId: body.operationId, waitForCompletion: false });
        if (loseReply) { loseReply = false; throw new Error("Owner response lost"); }
        return { result };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(source.indexOf("function needsDesignSystemTools("), source.indexOf("function sendLocalCommand(")) + source.slice(source.indexOf("async function sendTrackedCommand("), source.indexOf("function output(")), sandbox);
    let recoveryId;
    await assert.rejects(sandbox.sendTrackedCommand("composeFrame", { elements: [{}] }, { waitForCompletion }), (error) => {
      assert.equal(error.message, "Owner response lost");
      recoveryId = error.operationId;
      assert.equal(recoveryId, "recovery-1");
      return true;
    });
    const retry = await sandbox.sendTrackedCommand("composeFrame", { elements: [{}] }, { waitForCompletion, operationId: recoveryId });
    assert.equal(retry.operationId, recoveryId);
    assert.equal(owner.session.queue.length, 1);
    assert.equal((await sandbox.operationStatusForMcp(recoveryId, true)).state, "queued");
    owner.replaceSession();
  }
});

test("both composition tools include recovery IDs in their error output", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const callbacks = new Map();
  const sandbox = {
    server: { registerTool(name, _schema, callback) { callbacks.set(name, callback); } },
    compositionInputSchema: {},
    requireCompositionResult: (value) => value,
    output: (value) => value,
    compositionCommandInput: (input) => ({ operationId: input.operationId, commandInput: input }),
    async sendTrackedCommand() { const error = new Error("Reply lost"); error.operationId = "known-operation"; throw error; },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("function structuredFailure("), source.indexOf("function requireCompositionResult("))
    + source.slice(source.indexOf('server.registerTool("figma_compose_frame"'), source.indexOf('server.registerTool("figma_copy_style_from_node"')), sandbox);
  for (const callback of callbacks.values()) {
    const result = await callback({ elements: [{}] });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.operationId, "known-operation");
  }
  assert.equal(callbacks.size, 2);
});

test("composition completion requires consistent image audit evidence", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("function requireCompositionResult("), source.indexOf("const nodeId =")), sandbox);
  const base = { frame: { id: "root" }, createdNodeIds: ["root", "photo"], elements: [{ key: "photo", id: "photo" }], verificationComplete: true };
  assert.throws(() => sandbox.requireCompositionResult(base, 1, 1), /image audit evidence/);
  assert.throws(() => sandbox.requireCompositionResult({ ...base, imageAudit: { requiredCount: 0, filledCount: 0, warningCount: 0, warnings: [] } }, 1, 1), /image audit evidence/);
  const imageAudit = { requiredCount: 1, filledCount: 0, warningCount: 1, warnings: [{}] };
  assert.throws(() => sandbox.requireCompositionResult({ ...base, imageAudit }, 1, 1), /image audit evidence/);
  assert.throws(() => sandbox.requireCompositionResult({ ...base, verificationComplete: false, imageAudit, archived: {} }, 1, 1), /image audit evidence/);
  assert.equal(sandbox.requireCompositionResult({ ...base, verificationComplete: false, imageAudit }, 1, 1).verificationComplete, false);
});

test("SVG file reader returns exact bytes and enforces path, size, encoding and safety rules", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "figma-local-bridge-svg-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const sandbox = { isAbsolute: (path) => path.startsWith("/"), stat: (await import("node:fs/promises")).stat, readFile, TextDecoder, Error };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("const maxSvgFileBytes"), source.indexOf("function failure(")), sandbox);

  // Byte-for-byte: CRLF, non-ASCII, internal references and trailing whitespace all survive.
  const exact = '<?xml version="1.0" encoding="UTF-8"?>\r\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 8 4">\r\n  <defs><clipPath id="c"><rect width="8" height="4"/></clipPath><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>\r\n  <g clip-path="url(#c)"><rect fill="url(\'#g\')" width="8" height="4"/><use xlink:href="#c"/></g>\r\n  <!-- Māori 🇳🇿 -->\r\n</svg>\r\n\r\n';
  const exactPath = join(directory, "nz.svg");
  await writeFile(exactPath, exact);
  const read = await sandbox.readSvgFile(exactPath);
  assert.equal(read.svg, exact);
  assert.equal(Buffer.from(read.svg, "utf8").equals(await readFile(exactPath)), true);
  assert.equal(read.bytes, Buffer.byteLength(exact));
  await writeFile(join(directory, "bom.svg"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(exact)]));
  assert.equal((await sandbox.readSvgFile(join(directory, "bom.svg"))).svg, exact, "a UTF-8 byte-order mark is dropped, nothing else changes");
  assert.equal(sandbox.svgFileStem("/a/b/flags.NZ.SVG"), "flags.NZ");

  const largeOk = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(2 * 1024 * 1024 - 80)}--></svg>`;
  await writeFile(join(directory, "limit.svg"), largeOk);
  assert.equal((await sandbox.readSvgFile(join(directory, "limit.svg"))).bytes, Buffer.byteLength(largeOk));
  await writeFile(join(directory, "big.svg"), `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(2 * 1024 * 1024)}--></svg>`);
  await writeFile(join(directory, "bad-utf8.svg"), Buffer.concat([Buffer.from("<svg><title>"), Buffer.from([0xff, 0xfe]), Buffer.from("</title></svg>")]));
  await writeFile(join(directory, "empty.svg"), "");
  await writeFile(join(directory, "notes.txt"), exact);
  await writeFile(join(directory, "not-svg.svg"), "<html><body>hi</body></html>");

  await assert.rejects(sandbox.readSvgFile("relative/nz.svg"), /must be absolute/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "notes.txt")), /must end in \.svg/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "missing.svg")), /ENOENT/);
  await assert.rejects(sandbox.readSvgFile(directory + "/sub.svg/"), /must end in \.svg/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "big.svg")), /at most 2 MB/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "bad-utf8.svg")), /not valid UTF-8/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "empty.svg")), /is empty/);
  await assert.rejects(sandbox.readSvgFile(join(directory, "not-svg.svg")), /must contain an <svg> document/);

  const wrap = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${inner}</svg>`;
  const unsafe = [
    ["<script>alert(1)</script>", /script/],
    ["<SCRIPT >x</SCRIPT>", /script/],
    ['<rect onclick="x()"/>', /event attribute/],
    ['<rect onload = "x()"/>', /event attribute/],
    ['<a href="javascript:alert(1)"/>', /javascript:/],
    ['<a xlink:href="JavaScript:alert(1)"/>', /javascript:/],
    ["<foreignObject><div/></foreignObject>", /foreignObject/],
    ['<image href="#x"/>', /<image>/],
    ["<iframe/>", /iframe/],
    ['<use href="http://example.com/a.svg#x"/>', /only internal #fragment/],
    ['<use href="https://example.com/a.svg#x"/>', /only internal #fragment/],
    ['<use xlink:href="file:///etc/passwd"/>', /only internal #fragment/],
    ['<use xlink:href="data:image/svg+xml;base64,AAAA"/>', /only internal #fragment/],
    ['<use href="a.svg#x"/>', /only internal #fragment/],
    ['<rect fill="url(http://example.com/p.svg#a)"/>', /url\(\) pointing/],
    ['<rect fill="url(\'https://example.com/p.svg#a\')"/>', /url\(\) pointing/],
    ['<rect style="fill:url(data:image/png;base64,AAAA)"/>', /url\(\) pointing/],
    ['<rect style="fill:url(file:///x.svg#a)"/>', /url\(\) pointing/],
    ["<style>@import url(#a);</style>", /@import/],
  ];
  for (const [inner, pattern] of unsafe) {
    const path = join(directory, "unsafe.svg");
    await writeFile(path, wrap(inner));
    await assert.rejects(sandbox.readSvgFile(path), pattern, inner);
  }
  await writeFile(join(directory, "entity.svg"), '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>');
  await assert.rejects(sandbox.readSvgFile(join(directory, "entity.svg")), /svg/i);
  const safe = [
    '<rect fill="url(#a)"/>', '<use href="#a"/>', '<use xlink:href=" #a "/>', '<rect style="fill:url( \'#a\' )"/>',
    '<text font-size="4" x="0">on a roll x=1 and a font</text>',
  ];
  for (const inner of safe) {
    const path = join(directory, "safe.svg");
    await writeFile(path, wrap(inner));
    assert.equal((await sandbox.readSvgFile(path)).svg, wrap(inner), inner);
  }
});

test("an older connected plugin cannot silently ignore new property or placement arguments", async () => {
  const h = await commandHarness();
  h.session.info = { capabilities: ["composition-image-audit-v2"] };
  for (const [name,input] of [["createComponentInstance",{variantProperties:{Size:"large"}}],["duplicateNode",{x:25}],["queryPageNodes",{selector:"TEXT"}],["createVariables",{}],["createFrame",{paddingBottom:8}]]) {
    assert.throws(() => h.send(name,input), /Reopen Local MCP Bridge.*no command was sent/);
  }
  assert.equal(h.session.queue.length, 0);
  assert.equal(h.session.pending.size, 0);
});

async function workflowFiles() {
  const root = new URL("../skills/figma-local-workflow/", import.meta.url);
  const refs = await readdir(new URL("references/", root));
  const files = ["SKILL.md", ...refs.filter((f) => f.endsWith(".md")).map((f) => "references/" + f)];
  return Promise.all(files.map(async (file) => {
    const url = new URL(file, root);
    return [url.href, await readFile(url, "utf8")];
  }));
}

test("workflow references ship together, resolve their headings and contain parseable JSON examples", async () => {
  const pages = new Map(await workflowFiles());
  const linked = new Set();
  for (const [file, body] of pages) {
    for (const [, text] of body.matchAll(/```json\n([\s\S]+?)\n```/g)) JSON.parse(text);
    for (const [, link] of body.matchAll(/\]\(([^)]+)\)/g)) {
      const url = new URL(link, file);
      if (url.protocol === "https:") continue;
      const hash = url.hash;
      url.hash = "";
      const target = pages.get(url.href);
      assert.ok(target, "Missing bundled reference " + link);
      linked.add(url.href);
      if (hash) {
        const headings = [...target.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
          "#" + title.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-"));
        assert.ok(headings.includes(hash), "Missing heading " + link);
      }
    }
  }
  for (const file of pages.keys()) if (!file.endsWith("/SKILL.md")) assert.ok(linked.has(file), file);
});

function vectorWire(session) {
  const items = ["8:1", "8:2"].map((nodeId) => ({ nodeId, svg: vectors.triangle, bounds: "match", outlineStroke: false }));
  return { contextId: session.batchContextId, pageId: session.info.pageId, items };
}

test("vector owner independently screens forwarded markup, capability, page, session and strict wire fields", async () => {
  const h = await commandHarness({ vector: true });
  const name = "replaceVectorShapes";
  const request = (input, tracked = false) => h.request("POST", "/v1/mcp-command", { name, input, tracked });
  const input = vectorWire(h.session);
  const items = input.items;
  for (const bad of [
    { path: "/absolute.svg" }, { bounds: "fit" }, { nodeId: items[0].nodeId }, { script: "never" },
    { svg: '<svg><image href="https://example.org/logo"/></svg>' }, { svg: "<svg><script/></svg>" },
    { svg: "<svg>" + "é".repeat(1024 * 1024) + "</svg>" },
  ]) assert.equal((await request({ ...input, items: [items[0], { ...items[1], ...bad }] })).status, 400);
  assert.equal((await request(input, true)).status, 400);
  assert.equal((await request({ ...input, contextId: randomUUID() })).status, 400);
  assert.equal((await request({ ...input, pageId: "0:2" })).status, 400);
  h.session.info.fileKey = "another-file";
  assert.match((await request(input)).body.error, /connection or page changed/);
  h.session.info.fileKey = h.session.initialFileKey;
  h.session.info.pluginVersion = "older";
  assert.match((await request(input)).body.error, /matching/);
  h.session.info.pluginVersion = "current";
  h.session.info.capabilities.pop();
  assert.match((await request(input)).body.error, /lacks vector-replacement-v1/);
  assert.equal(h.session.queue.length, 0);
});

test("vector proxy checks the owner and plugin before forwarding and identifies all uncertain IDs on lost replies", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const bridge = { version: "current", capabilities: [] };
  const plugin = { pluginVersion: "current", capabilities: [] };
  let forwarded = 0;
  const proxy = vm.createContext({
    ...proxyProcess, async ownerRequest(path) {
      if (path === "/v1/status") return { bridge, connected: true, plugin };
      forwarded++;
      throw new Error("Lost owner response");
    },
  });
  vm.runInContext(source.slice(source.indexOf("function needsDesignSystemTools("), source.indexOf("function sendLocalCommand(")) +
    source.slice(source.indexOf("async function sendCommand("), source.indexOf("function output(")), proxy);
  const send = () => proxy.sendCommand("replaceVectorShapes", vectorWire({ info: { pageId: "0:1" } }));
  await assert.rejects(send(), /Owner lacks vector-replacement-v1/);
  bridge.capabilities.push("vector-replacement-v1");
  await assert.rejects(send(), /plugin.*lacks vector-replacement-v1/);
  plugin.capabilities.push("vector-replacement-v1");
  bridge.version = "old";
  await assert.rejects(send(), /matching owner/);
  assert.equal(forwarded, 0);
  bridge.version = "current";
  await assert.rejects(send(), /unknown.*0:1.*8:1.*8:2/);
  assert.equal(forwarded, 1);
});

test("vector owner preserves uncertain IDs for dispatched timeouts, session loss and plugin errors", async () => {
  for (const loss of ["queued", "timeout", "disconnect", "error"]) {
    const h = await commandHarness({ vector: true });
    const input = vectorWire(h.session);
    const pending = h.send("replaceVectorShapes", input);
    const check = assert.rejects(pending, loss === "queued" ? /not dispatched/ : /unknown.*0:1.*8:1.*8:2/);
    if (loss === "queued") h.expire();
    else {
      const { body: { command } } = await h.request("GET", "/v1/poll?sessionId=test");
      assert.equal(command.input.fileKey, "test-file");
      assert.equal(command.input.contextId, undefined);
      const checkActive = () => h.request("POST", "/v1/heartbeat", { sessionId: "test", vectorCommandId: command.id });
      assert.equal((await checkActive()).status, 204);
      if (loss === "timeout") h.expire();
      if (loss === "disconnect") h.replaceSession();
      if (loss === "error") await h.request("POST", "/v1/result", { sessionId: "test", id: command.id, ok: false, error: "failed" });
      if (loss !== "disconnect") assert.equal((await checkActive()).status, 409);
    }
    await check;
  }
});

test("vector reply validation rejects false success, missing evidence and inconsistent recovery partitions", async () => {
  const h = await commandHarness({ vector: true });
  const input = vectorWire(h.session);
  const box = { x: 10, y: 10, width: 40, height: 40 };
  const completed = input.items.map(({ nodeId }) => ({ nodeId, name: "Mark", outlined: false, method: "vectorPaths", before: box, after: box }));
  const result = { pageId: "0:1", ok: true, completed, uncertainNodeIds: [], uncertainTemporaryNodeIds: [], unattemptedNodeIds: [] };
  const failure = { ...result, ok: false, completed: completed.slice(0, 1), failed: { nodeId: "8:2", phase: "write", error: "setter" },
    uncertainNodeIds: ["8:2"], undoWarning: "Check undo" };
  assert.equal(h.readVectorResult(input, result).ok, true);
  assert.equal(h.readVectorResult(input, failure).undoWarning, "Check undo");
  for (const bad of [
    { ...result, completed: completed.toReversed() }, { ...result, pageId: "0:2" }, { ...result, completed: [] },
    { ...result, uncertainTemporaryNodeIds: ["tmp"] }, { ...result, error: "conflict" },
    ...[{ x: 12 }, { width: 50 }, { width: 0 }].map((delta) => ({
      ...result, completed: [{ ...completed[0], after: { ...box, ...delta } }, completed[1]],
    })),
    { ...failure, uncertainNodeIds: ["8:1"] }, { ...failure, unattemptedNodeIds: ["8:2"] },
    { ...failure, failed: { ...failure.failed, phase: "import" } }, { ...failure, ok: true },
  ]) assert.throws(() => h.readVectorResult(input, bad), /unknown.*8:1.*8:2/);
});
