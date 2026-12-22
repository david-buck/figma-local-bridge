import { readFile } from "node:fs/promises";
import vm from "node:vm";

export const ui = await readFile(new URL("../../plugin/ui.html", import.meta.url), "utf8");
const source = await readFile(new URL("../../plugin/code.js", import.meta.url), "utf8");

// Use the real plugin's message producers with a synthetic document and clock.
// No Figma or network access is available in this context.
export function pluginHost(postMessage) {
  const figma = {
    root: { name: "Field notes" },
    currentPage: { id: "1:2", name: "Components", selection: [] },
    on(event, listener) { this[event] = listener; },
    showUI(_, options) { this.size = options; },
    ui: { postMessage, resize(width, height) { figma.size = { width, height }; } },
  };
  const context = vm.createContext({ __html__: ui, figma, Date: { now: () => 10_000 } });
  vm.runInContext(source, context);
  return context;
}

// node test/support/plugin-ui.mjs --preview > /tmp/bridge-panel.html
// The preview runs the actual UI in sandboxed frames. A CSP blocks connections
// even if the mock fetch is removed. All inputs and durations are fixtures.
if (process.argv[2] === "--preview") {
  const messages = [];
  const plugin = pluginHost((message) => messages.push(message));
  const { width, height } = plugin.figma.size;
  const { pluginVersion } = plugin.bridgeContext();
  const states = [];
  function capture(title, version = pluginVersion) {
    states.push({ title, version, messages: messages.slice() });
  }
  plugin.startBridge = () => {};
  await plugin.figma.ui.onmessage({ type: "start", panelChannel: "0".repeat(32) });
  plugin.bridgeStatus("connecting");
  plugin.updatePanelContext();
  messages.push({ type: "bridge-session", sessionId: "fixture", clientId: "fixture", bridgeUrl: "http://localhost:3846" });
  plugin.bridgeStatus("connected");
  capture("Ready");
  plugin.bridgeActivity({ name: "createComponents" }, "finish", { ok: true, result: { createdNodeIds: ["1", "2", "3"] }, startedAt: 9780 });
  plugin.bridgeActivity({ name: "queryPageNodes" }, "start");
  capture("Read");
  plugin.bridgeActivity({ name: "queryPageNodes" }, "finish", { ok: true, result: { count: 8 }, startedAt: 9956 });
  plugin.bridgeActivity({ name: "composeFrame" }, "start");
  plugin.bridgeProgress({ name: "composeFrame" }, { percent: 74 });
  capture("Edit in progress");
  plugin.bridgeActivity({ name: "composeFrame" }, "finish", { ok: true, result: { elements: [{}, {}] }, startedAt: 8750 });
  capture("Completed edit", "0.14.3");
  plugin.figma.root = {};
  plugin.figma.currentpagechange();
  plugin.bridgeActivity({ name: "runBatch" }, "finish", { ok: false, result: { completed: [{}, {}] }, startedAt: 9490 });
  capture("Failed batch and page fallback", null);
  plugin.bridgeStatus("waiting");
  capture("Offline");

  const panel = ui.replace("<script>", `<script>
    window.fetch = async (url, options) => ({
      ok: !options.method,
      json: async () => url.endsWith("/v1/status") ? { bridge: { version: MOCK_VERSION } } : { configured: false },
    });`);
  const scriptValue = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
  process.stdout.write(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="connect-src 'none'">
<title>Local MCP Bridge · Offline preview</title>
<style>
  body { margin: 32px auto; max-width: 1190px; padding: 0 16px; color: #edf0f6; background: #101115; font: 14px system-ui; }
  main { display: grid; grid-template-columns: repeat(auto-fit, ${width}px); gap: 24px; }
  p { color: #bac1cd; margin-bottom: 28px; }
  h1 { margin: 0; font-size: 22px; }
  h2 { font-size: 13px; font-weight: 500; color: #bac1cd; }
  iframe { display: block; border: 0; border-radius: 10px; box-shadow: 0 0 0 1px #3a3d44; }
</style>
<h1>Local MCP Bridge</h1>
<p>Offline preview with sample results and timings. Expand Figma API access to check layout and keyboard focus. Leave credentials blank.</p>
<main></main>
<script>
  const frames = new Map();
  window.onmessage = (event) => {
    const entry = frames.get(event.source);
    const request = event.data?.pluginMessage;
    if (!entry || !request) return;
    if (request.type === "resize") entry.frame.height = request.height;
    if (request.type === "start") {
      for (const pluginMessage of entry.state.messages) event.source.postMessage({ pluginMessage: { ...pluginMessage, panelChannel: request.panelChannel } }, "*");
    }
  };
  const panel = ${scriptValue(panel)};
  for (const state of ${scriptValue(states)}) {
    const section = document.createElement("section");
    const title = document.createElement("h2");
    title.textContent = state.title;
    const frame = document.createElement("iframe");
    frame.title = state.title;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.width = ${width};
    frame.height = ${height};
    frame.srcdoc = panel.replace("MOCK_VERSION", JSON.stringify(state.version));
    section.append(title, frame);
    document.querySelector("main").append(section);
    frames.set(frame.contentWindow, { frame, state });
  }
</script>
</html>\n`);
}
