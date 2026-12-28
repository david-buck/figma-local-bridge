// Real MCP SDK client, bundled owner/proxy and real plugin code. Only the
// in-memory Figma document API is simulated. Never connect to a user bridge.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverPath = fileURLToPath(new URL("../../dist/server.mjs", import.meta.url));
const pluginPath = new URL("../../plugin/code.js", import.meta.url);

export function resetDocument(host) {
  const page = { id: "0:1", type: "PAGE", name: "Synthetic", selection: [], children: [],
    appendChild(node) { this.insertChild(this.children.length, node); },
    insertChild(index, node) {
      const old = node.parent?.children.indexOf(node) ?? -1;
      if (old >= 0) node.parent.children.splice(old, 1);
      if (node.parent === this && old >= 0 && old < index && !host.removeFirst) index--;
      this.children.splice(index, 0, node);
      node.parent = this;
    },
    findOne(test) { host.scans++; return find(this.children, test); } };
  function find(children, test) {
    for (const node of children) {
      if (test(node)) return node;
      const nested = find(node.children ?? [], test);
      if (nested) return nested;
    }
    return null;
  }
  let next = 0;
  function add(type, name, fields) {
    const id = "1:" + ++next;
    const node = { type, id, name, x: 0, y: 0, width: 24, height: 24, children: [], visible: true,
      get absoluteBoundingBox() { return { x: this.x, y: this.y, width: this.width, height: this.height }; },
      remove() { if (host.keepRemoved) throw Error("Removal failed"); this.removed = true; this.parent.children.splice(this.parent.children.indexOf(this), 1); },
      boundVariables: {},
      setBoundVariable(field, variable) {
        if (variable) this.boundVariables[field] = { type:"VARIABLE_ALIAS", id: variable.id };
        else delete this.boundVariables[field];
      },
      clone() { return add(this.type, this.name, { x: this.x, y: this.y }); },
      resize(w, h) { this.width = w; this.height = h; }, ...fields };
    page.appendChild(node);
    return node;
  }
  function component(name, fields = {}) {
    return add("COMPONENT", name, { key: "local-" + (next + 1), description: "", remote: false,
      componentPropertyDefinitions: {},
      createInstance() {
        const main = this;
        const componentProperties = Object.fromEntries(Object.entries(main.componentPropertyDefinitions)
          .map(([key, { type, defaultValue }]) => [key, { type, value: defaultValue }]));
        return add("INSTANCE", main.name, { main, componentProperties,
          async getMainComponentAsync() { return this.main; },
          setProperties(values) {
            for (const [key, value] of Object.entries(values)) {
              assert.ok(this.componentProperties[key]);
              this.componentProperties[key].value = value;
            }
          } });
      }, ...fields });
  }
  const main = component("Row", { componentPropertyDefinitions: {
    "Label#1:1": { type: "TEXT", defaultValue: "Label" }, "Show#1:2": { type: "BOOLEAN", defaultValue: true },
    "Icon#1:3": { type: "INSTANCE_SWAP", defaultValue: "1:4" } } });
  const instance = main.createInstance();
  const other = main.createInstance();
  const icon = component("Icon");
  Object.assign(host, { main, instance, other, icon, scans: 0, conversions: 0, imports: 0, undo: 0,
    keepRemoved: false, failConversion: 0, failImport: 0, changeDescription: false, events: [] });
  Object.assign(host.figma, {
    createFrame: () => add("FRAME", "Frame", { appendChild: page.appendChild, insertChild: page.insertChild }),
    createRectangle: () => add("RECTANGLE", "Rectangle"),
    createEllipse: () => add("ELLIPSE", "Ellipse"),
    createText: () => add("TEXT", "Text"),
    loadFontAsync: async () => {},
    base64Decode: (value) => Uint8Array.from(Buffer.from(value, "base64")),
    createImage(bytes) {
      host.imageBytes = bytes;
      return { hash: "test-image" };
    },
    currentPage: page, commitUndo() { host.undo++; },
    getNodeByIdAsync: async (id) => find(page.children, (node) => node.id === id),
    createNodeFromSvg(svg) {
      if (++host.imports === host.failImport) throw Error("Native import failed");
      return add("FRAME", "SVG", { svg });
    },
    createComponentFromNode(node) {
      if (++host.conversions === host.failConversion) throw Error("Native conversion failed");
      const { name, x, y, width, height, svg } = node;
      node.remove();
      const target = component(name, { x, y, width, height, svg });
      if (host.changeDescription) Object.defineProperty(target, "description", { get: () => "Unchanged", set() {} });
      return target;
    },
  });
  return host;
}

export async function openHost({ bundle = serverPath, owner = bundle, plugin = pluginPath, proxy = false, legacy = false,
  omit = [], withoutLargeBatch = false, withoutConstraints = false } = {}) {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  assert(port > 1024 && port !== 3846);
  const abort = new AbortController();
  const clients = [];
  const host = resetDocument({ figma: { editorType: "figma", mixed: Symbol("mixed"), showUI() {},
    ui: { postMessage() {} }, viewport: { scrollAndZoomIntoView() {} } } });
  async function connect(file) {
    const transport = new StdioClientTransport({ command: process.execPath, args: [file],
      env: { FIGMA_BRIDGE_HOST: "127.0.0.1", FIGMA_BRIDGE_PORT: String(port) } });
    const client = new Client({ name: "batch-test", version: "1" });
    clients.push(client);
    await client.connect(transport);
    return { client, pid: transport.pid };
  }
  let context;
  host.close = async () => {
    if (context) vm.runInContext("++bridgeGeneration", context);
    abort.abort();
    for (const client of clients.reverse()) await client.close();
  };
  host.base = "http://127.0.0.1:" + port;
  try {
    const primary = await connect(owner);
    const status = async (client) => JSON.parse((await client.callTool({ name: "figma_bridge_status", arguments: {} })).content[0].text);
    const initial = await status(primary.client);
    assert.equal(initial.bridge.port, port);
    assert.equal(initial.bridge.processId, primary.pid);
    assert.equal(initial.mcpProcess.role, "owner");
    assert.equal(initial.connected, false);
    let ready;
    const connected = new Promise((resolve) => { ready = resolve; });
    const omitted = new Set(legacy ? ["ordered-batch-v2", "design-system-v2", "ordered-batch-v3", "constraints-v1"] : []);
    for (const cap of omit) omitted.add(cap);
    if (withoutLargeBatch) omitted.add("ordered-batch-v3");
    if (withoutConstraints) omitted.add("constraints-v1");
    const localFetch = async (url, options = {}) => {
      const { origin, pathname, search } = new URL(url);
      assert.equal(origin, "http://localhost:3846");
      if (omitted.size && options.body) {
        const body = JSON.parse(options.body);
        if (body.info) body.info.capabilities = body.info.capabilities.filter((cap) => !omitted.has(cap));
        options.body = JSON.stringify(body);
      }
      if (pathname === "/v1/result" && host.failDelivery) {
        const fail = host.failDelivery;
        delete host.failDelivery;
        await fail(JSON.parse(options.body));
      }
      if (pathname === "/v1/result" && host.alterReply) {
        const body = JSON.parse(options.body);
        host.alterReply(body.result);
        options.body = JSON.stringify(body);
      }
      const response = await fetch(host.base + pathname + search, { ...options, signal: abort.signal });
      if (pathname === "/v1/result" && host.loseAcknowledgement && response.ok) {
        delete host.loseAcknowledgement;
        throw Error("Lost result acknowledgement");
      }
      if (pathname === "/v1/connect" && response.ok) {
        host.lastConnect = JSON.parse(options.body);
        ready(true);
      }
      if (pathname === "/v1/poll" && response.status === 200) {
        const { command } = await response.clone().json();
        host.events.push(command);
      }
      return response;
    };
    context = vm.createContext({ figma: host.figma, __html__: "", fetch: localFetch, setInterval, clearInterval, setTimeout });
    vm.runInContext(await readFile(plugin, "utf8"), context);
    await host.figma.ui.onmessage({ type: "start", panelChannel: "0".repeat(32) });
    assert.ok(await connected);
    const { client } = proxy ? await connect(bundle) : primary;
    const current = await status(client);
    assert.equal(current.bridge.processId, primary.pid);
    assert.equal(current.mcpProcess.role, proxy ? "proxy" : "owner");
    assert.equal(current.plugin.pageName, "Synthetic");
    host.identity = { contextId: current.plugin.batchContextId, pageId: current.plugin.pageId };
    host.call = async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 6000 });
    host.list = () => client.listTools();
    return host;
  } catch (error) {
    await host.close();
    throw error;
  }
}
