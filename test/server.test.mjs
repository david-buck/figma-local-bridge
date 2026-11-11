import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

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
  const child = spawn(process.execPath, [new URL("../server.mjs", import.meta.url).pathname], {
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
  assert.equal(initialized.serverInfo.version, "0.14.3");
  assert.match(initialized.instructions, /figma_prepare_review/);
  assert.match(initialized.instructions, /figma_apply_copy_updates/);
  rpc.notify("notifications/initialized");

  const listed = await rpc.request("tools/list");
  const toolNames = new Set(listed.tools.map((tool) => tool.name));
  for (const name of [
    "figma_prepare_review", "figma_read_copy", "figma_apply_copy_updates", "figma_set_text_frame", "figma_split_text_block",
    "figma_archive_nodes", "figma_supersede_layout", "figma_compose_frame", "figma_start_composition", "figma_operation_status", "figma_copy_style_from_node", "figma_list_page_tokens", "figma_copy_image_fill", "figma_place_local_image",
    "figma_get_user_preferences", "figma_set_user_preference", "figma_delete_user_preference", "figma_revert_user_preferences", "figma_resolve_design_choice",
    "figma_list_design_system_assets", "figma_create_component_instance", "figma_apply_design_style",
    "figma_comment_status", "figma_list_comments", "figma_post_comment", "figma_delete_comment",
    "figma_set_text_case", "figma_inspect_canvas_layout", "figma_create_section",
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
      confirmed: true, expectedRevision: 0, designSystem: "Example A", category: "component",
      rule: "Prefer the compact summary card in reports.", scope: { documentType: "brochure" },
      asset: { role: "summary card", componentKey: "example-a-compact-card", componentName: "Compact card" },
    },
  }));
  assert.equal(savedPreference.revision, 1);
  const stalePreferenceWrite = await rpc.request("tools/call", {
    name: "figma_set_user_preference",
    arguments: { confirmed: true, expectedRevision: 0, designSystem: "Example B", category: "general", rule: "This stale write must not land." },
  });
  assert.equal(stalePreferenceWrite.isError, true);
  assert.match(stalePreferenceWrite.content[0].text, /revision changed/i);
  const resolvedChoice = toolJson(await rpc.request("tools/call", {
    name: "figma_resolve_design_choice",
    arguments: {
      intent: "summary card", documentType: "brochure",
      candidates: [
        { candidateId: "example-a", designSystem: "Example A", assetType: "component", name: "Compact card", role: "summary card", key: "example-a-compact-card" },
        { candidateId: "example-b", designSystem: "Example B", assetType: "component", name: "Summary card", role: "summary card", key: "example-b-summary-card" },
      ],
    },
  }));
  assert.equal(resolvedChoice.resolved, true);
  assert.equal(resolvedChoice.selected.candidateId, "example-a");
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
    info: { pluginVersion: "test", capabilities: ["composition-image-audit-v2"], editorType: "figma", pageId: "0:1", pageName: "Campaign", selectionCount: 0 },
  });
  assert.equal(connected.status, 200);
  const status = toolJson(await rpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(status.connected, true);
  assert.equal(status.plugin.pageName, "Campaign");
  assert.equal(status.mcpProcess.role, "owner");

  const proxyChild = spawn(process.execPath, [new URL("../server.mjs", import.meta.url).pathname], {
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
  assert.equal(proxyInitialized.serverInfo.version, "0.14.3");
  proxyRpc.notify("notifications/initialized");
  const proxyStatus = toolJson(await proxyRpc.request("tools/call", { name: "figma_bridge_status", arguments: {} }));
  assert.equal(proxyStatus.connected, true);
  assert.equal(proxyStatus.mcpProcess.role, "proxy");
  assert.equal(proxyStatus.mcpProcess.ownerProcessId, child.pid);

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
async function commandHarness() {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const session = { sessionId: "test", info: { capabilities: ["composition-image-audit-v2"] }, queue: [], pending: new Map(), poll: null };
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
  vm.runInContext(
    source.slice(source.indexOf("function rejectSession("), source.indexOf("function activeSessions(")) +
    source.slice(source.indexOf("function cleanOperations("), source.indexOf("function addSession(")) +
    source.slice(source.indexOf("const bridge = http.createServer("), source.indexOf("async function ownerRequest(")), sandbox,
  );
  return {
    session,
    send: () => sandbox.sendLocalCommand("mutate", {}, 1_000),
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

test("a proxy refuses an old owner before sending a tracked command", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  for (const compatible of [false, true]) {
    const requests = [];
    const sandbox = {
      initialBridgeRole: Promise.resolve(), bridgeRole: "proxy",
      trackedCompositionCapability: "tracked-composition-v1",
      async ownerRequest(path, options) {
        requests.push({ path, options });
        if (path === "/v1/status") return { bridge: { version: compatible ? "0.14.0" : "0.13.4", capabilities: compatible ? ["tracked-composition-v1"] : undefined } };
        return { result: { operationId: "same-id", state: "queued" }, operation: { state: "running" } };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(source.indexOf("async function sendTrackedCommand("), source.indexOf("function output(")), sandbox);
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
    vm.runInContext(source.slice(source.indexOf("async function sendTrackedCommand("), source.indexOf("function output(")), sandbox);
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
