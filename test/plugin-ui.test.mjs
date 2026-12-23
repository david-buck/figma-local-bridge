import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { pluginHost, ui } from "./support/plugin-ui.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, ok = true) => ({ ok, json: async () => data });
const session = { type: "bridge-session", bridgeUrl: "http://localhost:3846", sessionId: "test/session", clientId: "test client" };

function panel(fetch = async () => response({})) {
  const elements = Object.fromEntries([...ui.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, { value: "", textContent: "" }]));
  const requests = [], messages = [];
  const parent = { postMessage({ pluginMessage }) { requests.push(pluginMessage); } };
  const window = {};
  const document = { getElementById: (id) => elements[id] };
  vm.runInNewContext(ui.match(/<script>([\s\S]+?)<\/script>/)[1], { window, document, parent, fetch, crypto: webcrypto });
  const channel = requests[0].panelChannel;
  const send = (pluginMessage, source = parent) => window.onmessage({ source,
    data: { pluginMessage: { panelChannel: source === parent ? channel : "unpaired", ...pluginMessage } } });
  const plugin = pluginHost((message) => { messages.push(message); send(message, null); });
  plugin.startBridge = () => {};
  plugin.figma.ui.onmessage(requests[0]);
  const connect = () => { send(session); plugin.bridgeStatus("connected"); };
  const finish = (name, result, elapsedMs = 37) => plugin.bridgeActivity({ name }, "finish",
    { startedAt: 10_000 - elapsedMs, ok: result?.ok !== false, result });
  return { elements, requests, messages, send, plugin, connect, finish, channel };
}

test("Figma status panel embeds the exact plugin icon", async () => {
  const icon = await readFile(new URL("../assets/icon.png", import.meta.url));
  const dataUri = ui.match(/<img src="data:image\/png;base64,([A-Za-z0-9+/=]+)" alt="">/);
  assert.ok(dataUri, "status panel should embed a PNG icon");
  assert.deepEqual(Buffer.from(dataUri[1], "base64"), icon);
});

test("plugin API setup uses a transient password field and all credential routes", () => {
  assert.match(ui, /type="password"/);
  assert.match(ui, /api-credentials\/status/);
  assert.match(ui, /api-credentials\/\$\{action\}/);
  assert.match(ui, /perform\("save"\)/);
  assert.match(ui, /perform\("test"\)/);
  assert.match(ui, /perform\("clear"\)/);
  assert.match(ui, /tokenInput\.value = ""/);
});

test("plugin UI never stores the token in browser or Figma client storage", () => {
  assert.doesNotMatch(ui, /localStorage|sessionStorage|clientStorage/);
  assert.match(ui, /file_comments:read/);
  assert.match(ui, /file_comments:write/);
});

test("paired Desktop host messages work without a parent source; unpaired and nonlocal payloads cannot connect", async () => {
  const calls = [];
  const { channel, send, elements, plugin } = panel(async (url) => {
    calls.push(url);
    return response({ bridge: { version: "1.1.3" } });
  });
  assert.match(channel, /^[a-f0-9]{32}$/);
  send(session, null);
  send({ ...session, panelChannel: "stale" });
  send({ ...session, panelChannel: channel, bridgeUrl: "https://not-the-local-bridge.invalid" }, null);
  assert.equal(calls.length, 0);
  send({ ...session, panelChannel: channel }, null);
  plugin.bridgeStatus("connected");
  plugin.updatePanelContext();
  await flush();
  assert.equal(elements.status.textContent, "Connected");
  assert.equal(elements["document-name"].textContent, "Field notes");
  assert.equal(elements["plugin-version"].textContent, plugin.bridgeContext().pluginVersion);
  assert.equal(elements["bridge-version"].textContent, "1.1.3");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(url => url.startsWith("http://localhost:3846/")));
});

test("panel uses native document context even offline, with a current page fallback", () => {
  const { elements, plugin, requests } = panel();
  assert.equal(requests[0].type, "start");
  plugin.bridgeStatus("connecting");
  plugin.figma.root.name = "A <b>literal</b> file";
  plugin.updatePanelContext();
  assert.equal(elements["document-label"].textContent, "Current file");
  assert.equal(elements["document-name"].textContent, "A <b>literal</b> file");
  assert.equal(elements["plugin-version"].textContent, plugin.bridgeContext().pluginVersion);
  assert.equal(elements["bridge-version"].textContent, "Disconnected");
  assert.equal(plugin.bridgeContext().fileName, undefined);
  assert.doesNotMatch(plugin.pollQuery("session"), /literal/);
  Object.defineProperty(plugin.figma.root, "name", { get() { throw Error("Unavailable"); } });
  plugin.figma.currentpagechange();
  assert.equal(elements["document-label"].textContent, "Current page");
  assert.equal(elements["document-name"].textContent, "Components");
  plugin.figma.currentPage.name = "Overview";
  plugin.figma.currentpagechange();
  assert.equal(elements["document-name"].textContent, "Overview");
});

test("version discovery is independent, cannot revive an old session, and ignores invalid responses", async () => {
  const pending = [];
  const { elements, connect, plugin, send } = panel((url, options) => {
    if (url === session.bridgeUrl + "/v1/status" && options.cache === "no-store") {
      return new Promise((resolve) => pending.push(resolve));
    }
    return response({ configured: false });
  });
  const ownVersion = plugin.bridgeContext().pluginVersion;
  send(session, {});
  assert.equal(pending.length, 0);
  connect();
  assert.equal(elements["bridge-version"].textContent, "Unknown");
  plugin.bridgeStatus("waiting");
  assert.equal(elements.save.disabled, true);
  connect();
  pending[1](response({ bridge: { version: "0.1.0" }, plugin: { pluginVersion: "0.1.0" } }));
  pending[0](response({ bridge: { version: ownVersion } }));
  await flush();
  assert.equal(elements["plugin-version"].textContent, ownVersion);
  assert.equal(elements["bridge-version"].textContent, "0.1.0");
  assert.equal(elements.mismatch.hidden, false);
  plugin.bridgeStatus("replaced");
  assert.equal(elements.status.textContent, "Disconnected");
  assert.equal(elements["bridge-version"].textContent, "Disconnected");
  assert.equal(elements.mismatch.hidden, true);
  for (const [index, reply] of [response({}, false), response({ bridge: { version: "not a version" } }), response({ bridge: { version: ownVersion } })].entries()) {
    connect();
    pending[index + 2](reply);
    await flush();
    assert.equal(elements.status.textContent, "Connected");
    assert.equal(elements.mismatch.hidden, true);
    assert.equal(elements["bridge-version"].textContent, index === 2 ? ownVersion : "Unknown");
  }
});

test("only real activity changes the signal and last action, without forwarding private content", () => {
  const { elements, connect, plugin, messages, finish } = panel();
  connect();
  const command = { name: "readFrameContent", input: { nodeId: "private" } };
  plugin.bridgeActivity(command, "start");
  assert.equal(elements.state.className, "reading");
  assert.equal(elements.status.textContent, "Reading");
  finish(command.name, { copy: "private", textCount: 1 }, 0);
  assert.equal(elements.state.className, "connected");
  assert.equal(elements["last-action"].textContent, "Read 1 text layer");
  assert.equal(elements.elapsed.textContent, "<1 ms");
  const composition = { name: "composeFrame" };
  plugin.bridgeActivity(composition, "start");
  plugin.bridgeProgress(composition, { percent: 74, message: "private" });
  assert.equal(elements.state.className, "editing");
  assert.equal(elements.detail.textContent, "Compose frame · 74%");
  assert.equal(elements["last-action"].textContent, "Read 1 text layer");
  finish(composition.name, { verificationComplete: false, elements: [{ name: "private" }] }, 1260);
  assert.equal(elements["last-action"].className, "warning");
  assert.match(elements["last-action"].textContent, /Checks incomplete/);
  assert.equal(elements.elapsed.textContent, "1.26 s");
  finish("runBatch", { ok: false, completed: [{ id: "private" }], failed: { error: "private" } });
  assert.equal(elements["last-action"].textContent, "Batch failed after 1 step");
  assert.equal(elements["last-action"].className, "error");
  assert.equal(elements.elapsed.textContent, "37 ms");
  finish("private", { ok: false, error: "private" });
  assert.equal(elements["last-action"].textContent, "Failed · Bridge command");
  assert.doesNotMatch(JSON.stringify(messages), /private/);
  plugin.bridgeActivity({ name: "createPage" }, "start");
  plugin.bridgeStatus("waiting");
  assert.equal(elements.state.className, "waiting");
  assert.equal(elements["last-action"].textContent, "Unconfirmed · Create page");
  assert.equal(elements.elapsed.textContent, "");
});

test("last action uses returned counts and verified changes, including zero and no-op results", () => {
  const { elements, connect, finish } = panel();
  connect();
  for (const [name, result, summary] of [
    ["queryPageNodes", { count: 3 }, "Read 3 layers"],
    ["renameNodes", { renamedCount: 0, unchangedCount: 10 }, "Renamed 0 layers"],
    ["applyCopyUpdates", { updates: [{}, {}], mutatedNodeIds: ["1:2"] }, "Updated 1 text layer"],
    ["setInstanceProperties", { updatedCount: 2 }, "Updated 2 instances"],
    ["setVariableMode", { mutatedNodeIds: [], explicitModeId: null }, "Variable mode unchanged"],
    ["setVariableMode", { mutatedNodeIds: ["1:2"], explicitModeId: null }, "Cleared variable mode"],
    ["setConstraints", { mutatedNodeIds: [] }, "Constraints unchanged"],
    ["setConstraints", { mutatedNodeIds: ["1:2"] }, "Set constraints"],
    ["setInstanceExposure", { mutatedNodeIds: ["1:2"], isExposedInstance: false }, "Removed instance exposure"],
    ["addVariantInteractions", { reactionCount: 4, connections: [{ added: false }, { added: true }] }, "Added 1 variant interaction"],
    ["runBatch", { completed: [{}, {}] }, "Completed 2 batch steps"],
    ["listArtboards", { count: -1 }, "Done · List artboards"],
    ["importSvg", { node: { name: "private" } }, "Done · Import SVG"],
  ]) {
    finish(name, result);
    assert.equal(elements["last-action"].textContent, summary);
  }
});

test("native disclosure resizes both ways and keyboard and reduced motion styles are present", async () => {
  const { elements, requests, plugin } = panel();
  assert.match(ui, /<details id="api-details">\s*<summary>/);
  assert.match(ui, /:focus-visible/);
  assert.match(ui, /overflow-y: auto/);
  assert.match(ui, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.reading \.signal::before, \.editing \.signal::before \{ animation:/);
  assert.equal(ui.match(/animation:/g).length, 1);
  assert.doesNotMatch(ui, /innerHTML|outerHTML|insertAdjacentHTML|setTimeout|setInterval/);
  const initial = plugin.figma.size.height;
  for (const open of [true, false]) {
    elements["api-details"].open = open;
    elements["api-details"].ontoggle();
    await plugin.figma.ui.onmessage(requests.at(-1));
    assert.equal(plugin.figma.size.width, 380);
    assert.equal(plugin.figma.size.height, open ? 600 : initial);
  }
});

test("credentials stay on the local settings route and private errors never become panel text", async () => {
  const token = "figd_private_example";
  const calls = [];
  const { connect, elements, requests, messages } = panel((url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    if (url.endsWith("/v1/status")) return response({ bridge: {} });
    if (url.includes("status?")) return response({ configured: false, defaultFileKey: "file123" });
    if (url.endsWith("/clear")) return response({ error: token }, false);
    return response({ configured: true, storage: { backend: "session", warning: token, label: token },
      capabilities: { commentsRead: "verified", message: token } });
  });
  connect();
  await flush();
  assert.equal(elements["file-key"].value, "file123");
  assert.equal(elements.save.disabled, false);
  elements["access-token"].value = token;
  const save = elements.save.onclick();
  assert.equal(elements["access-token"].value, "");
  assert.equal(elements.test.disabled, true);
  await save;
  assert.match(elements["api-label"].textContent, /session only/);
  assert.match(elements["api-detail"].textContent, /Comment reading verified/);
  await elements.test.onclick();
  await elements.remove.onclick();
  assert.match(elements["api-message"].textContent, /Could not confirm token removal/);
  assert.equal(elements.remove.disabled, false);
  assert.deepEqual(calls.map(({ url }) => url), [
    "/v1/status", "/v1/api-credentials/status?sessionId=test%2Fsession&clientId=test%20client",
    "/v1/api-credentials/save", "/v1/api-credentials/test", "/v1/api-credentials/clear",
  ].map((path) => session.bridgeUrl + path));
  assert.deepEqual(calls.filter((call) => call.body?.accessToken).map(({ body }) => body.accessToken), [token]);
  assert.ok(!JSON.stringify({ requests, messages, elements }).includes(token));
});

test("externally managed tokens allow testing but no plugin changes", async () => {
  const { connect, elements } = panel(() => response({
    configured: true, storage: { backend: "environment", managedExternally: true },
  }));
  connect();
  await flush();
  assert.equal(elements["access-token"].disabled, true);
  assert.equal(elements.save.disabled, true);
  assert.equal(elements.remove.disabled, true);
  assert.equal(elements.test.disabled, false);
  assert.match(elements["api-label"].textContent, /FIGMA_ACCESS_TOKEN/);
});
