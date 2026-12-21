// Exercise the bundled MCP tools, command transport and plugin dispatcher.
// Document state below is synthetic. No Figma file or existing bridge is used.
import assert from "node:assert/strict";
import test from "node:test";
import { openHost } from "./support/batch-host.mjs";

const mode = "figma_set_variable_mode";
const expose = "figma_set_instance_exposure";
const interact = "figma_add_variant_interactions";
const query = "figma_query_page_nodes";
const collectionId = "VariableCollectionId:2:1";
const light = "2:2", dark = "2:3";

async function fixture(t, options) {
  const h = await openHost(options);
  t.after(() => h.close());
  const page = h.figma.currentPage;
  const nodes = new Map(page.children.map((node) => [node.id, node]));
  h.add = (type, parent = page, fields = {}) => {
    const id = "3:" + nodes.size;
    const node = { type, id, parent, name: type, children: [], ...fields };
    parent.children.push(node);
    nodes.set(id, node);
    return node;
  };
  h.figma.getNodeByIdAsync = async (id) => nodes.get(id) ?? null;
  h.read = async (nodeIds, extra) => (await ok(h, query, { nodeIds, ...extra })).nodes;
  return h;
}

async function ok(h, name, args) {
  const reply = await h.call(name, args);
  const text = reply.content[0].text;
  assert.ok(!reply.isError, text.slice(0, 500));
  return JSON.parse(text);
}

async function fails(h, name, args, pattern = /./) {
  const reply = await h.call(name, args);
  assert.equal(reply.isError, true, reply.content[0].text.slice(0, 500));
  assert.match(reply.content[0].text, pattern);
}

const setMode = { nodeId: "1:1", collectionId, modeId: dark };
const exposure = { instanceId: "1:2", componentId: "1:1", exposed: true };
const hover = { trigger: "ON_HOVER", destinationId: "1:2" };
const change = { sourceId: "1:1", connections: [hover] };

test("new MCP schemas reject ambiguous, over-limit and arbitrary inputs before dispatch", async (t) => {
  const h = await fixture(t, { proxy: true });
  const status = await ok(h, "figma_bridge_status", {});
  for (const side of [status.bridge, status.plugin]) {
    for (const cap of ["design-system-v1", "design-system-v2", "ordered-batch-v1", "ordered-batch-v2"]) {
      assert.ok(side.capabilities.includes(cap));
    }
  }
  const { tools } = await h.list();
  for (const name of [mode, expose, interact]) assert.ok(tools.some((tool) => tool.name === name));
  const inspector = tools.find((tool) => tool.name === query);
  assert.equal(inspector.annotations.readOnlyHint, true);
  assert.match(inspector.description, /nodeIds.*variants.*reactions.*exposedInstances/);
  for (const [name, input] of [
    [mode, { nodeId: "1:1", collectionId }], [mode, { ...setMode, collectionId: " " }],
    [mode, { ...setMode, modeId: "" }], [mode, { ...setMode, clear: true }],
    [expose, { ...exposure, exposed: "false" }], [expose, { ...exposure, componentId: exposure.instanceId }],
    [expose, { ...exposure, script: "unavailable" }],
    [interact, { ...change, connections: [] }], [interact, { ...change, connections: [hover, hover] }],
    [interact, { ...change, connections: [{ ...hover, trigger: "MOUSE_DOWN" }] }],
    [interact, { ...change, connections: [{ ...hover, trigger: "ON_CLICK" }] }],
    [interact, { ...change, connections: [{ ...hover, actions: [{ type: "BACK" }] }] }],
    [interact, { ...change, sourceId: hover.destinationId }], [interact, { ...change, replace: true }],
    [query, { nodeIds: ["1:1"], includeHierarchy: true }], [query, { collectionId }],
    [query, { nodeIds: Array.from({ length: 11 }, (_, i) => String(i)) }],
  ]) await fails(h, name, input);
  for (const tracked of [false, true]) {
    const r = await fetch(h.base + "/v1/mcp-command", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "addVariantInteractions", input: { ...change, actions: [] }, tracked }) });
    assert.equal(r.status, 400);
    await r.text();
  }
  assert.deepEqual(h.events, []);
});

test("a design-system-v1 plugin receives no new commands from a proxy", async (t) => {
  const h = await fixture(t, { legacy: true, proxy: true });
  for (const [name, input] of [[mode, setMode], [expose, exposure], [interact, change], [query, { nodeIds: ["1:1"] }]]) {
    await fails(h, name, input, /design-system-v2.*no command was sent/i);
  }
  assert.deepEqual(h.events, []);
});

function modes(h) {
  const collection = { id: collectionId, modes: [{ modeId: light }, { modeId: dark }] };
  h.figma.variables = { async getVariableCollectionByIdAsync(id) { return id === collectionId ? collection : null; } };
  const parent = h.add("FRAME", undefined, { explicitVariableModes: { [collectionId]: dark }, resolvedVariableModes: { [collectionId]: dark } });
  const writes = [];
  const node = h.add("FRAME", parent, {
    explicitVariableModes: { other: "keep" },
    setExplicitVariableModeForCollection(c, id) {
      assert.equal(c, collection);
      writes.push(id);
      this.explicitVariableModes[c.id] = id;
    },
    clearExplicitVariableModeForCollection(c) {
      assert.equal(c, collection);
      writes.push(null);
      delete this.explicitVariableModes[c.id];
    },
  });
  Object.defineProperty(node, "resolvedVariableModes", { get() { return { ...parent.resolvedVariableModes, ...this.explicitVariableModes }; } });
  return { parent, node, writes, collection, args: { nodeId: node.id, collectionId, modeId: light } };
}

test("setting the sole available mode reports the limitation separately from a bad mode ID", async (t) => {
  const h = await fixture(t);
  const { collection, parent, args, writes } = modes(h);
  collection.modes = [{ modeId: light }];
  parent.explicitVariableModes = {};
  parent.resolvedVariableModes = { [collectionId]: light };
  const result = await ok(h, mode, args);
  assert.equal(result.collectionModeCount, 1);
  assert.match(result.modeNote, /one mode.*visible fill.*two modes/);
  assert.equal(result.previous.resolvedModeId, result.resolvedModeId);
  await fails(h, mode, { ...args, modeId: dark }, /does not belong/);
  assert.deepEqual(writes, [light]);
});

test("mode reads distinguish explicit values from inheritance and clear with the collection object", async (t) => {
  const h = await fixture(t, { proxy: true });
  const { node, parent, args, writes } = modes(h);
  const result = await ok(h, mode, args);
  assert.equal(result.collectionModeCount, 2);
  assert.equal(result.modeNote, undefined);
  assert.deepEqual(result.previous, { explicitModeId: null, resolvedModeId: dark });
  assert.deepEqual([result.explicitModeId, result.resolvedModeId], [light, light]);
  assert.deepEqual(result.mutatedNodeIds, [node.id]);
  assert.deepEqual((await ok(h, mode, args)).mutatedNodeIds, []);
  const cleared = await ok(h, mode, { ...args, modeId: null });
  assert.deepEqual(cleared.previous, { explicitModeId: light, resolvedModeId: light });
  assert.deepEqual([cleared.explicitModeId, cleared.resolvedModeId], [null, dark]);
  const read = await h.read([parent.id, node.id], { collectionId });
  assert.deepEqual(read.map((n) => [n.id, n.explicitModeId, n.resolvedModeId]), [[parent.id, dark, dark], [node.id, null, dark]]);
  assert.deepEqual(writes, [light, null]);
  assert.deepEqual(node.explicitVariableModes, { other: "keep" });
  assert.equal(h.undo, 2);
  parent.resolvedVariableModes = {};
  assert.equal((await h.read([node.id], { collectionId }))[0].resolvedModeId, null);
});

test("mode preflight rejects unknown collections, wrong modes, unsupported nodes and page changes", async (t) => {
  const h = await fixture(t);
  const { node, args, writes } = modes(h);
  await fails(h, mode, { ...args, collectionId: "unknown", modeId: null }, /collection/i);
  await fails(h, mode, { ...args, modeId: "wrong" }, /does not belong/);
  await fails(h, mode, { ...args, nodeId: h.main.id }, /support/);
  await fails(h, mode, { ...args, nodeId: "missing" }, /unavailable/);
  h.figma.getNodeByIdAsync = async () => {
    h.figma.currentPage = { ...h.figma.currentPage, id: "0:2" };
    return node;
  };
  await fails(h, mode, args, /original page/);
  assert.deepEqual(writes, []);
  assert.equal(h.undo, 0);
});

test("mode recovery restores inherited or explicit state even after a native write threw", async (t) => {
  const h = await fixture(t);
  const { node, args, writes } = modes(h);
  const set = node.setExplicitVariableModeForCollection;
  node.setExplicitVariableModeForCollection = function (...args) { set.apply(this, args); throw Error("After set"); };
  await fails(h, mode, args, /After set.*Previous value verified/);
  assert.deepEqual(writes, [light, null]);
  node.explicitVariableModes[collectionId] = dark;
  await fails(h, mode, { ...args, modeId: light }, /Previous value verified/);
  assert.equal(node.explicitVariableModes[collectionId], dark);
  node.clearExplicitVariableModeForCollection = () => {};
  await fails(h, mode, { ...args, modeId: null }, /readback.*verified/);
});

function nested(h, owner = h.main) {
  const wrapper = h.add("FRAME", owner);
  const layer = h.add("INSTANCE", wrapper, { isExposedInstance: false, exposedInstances: [], componentProperties: {} });
  return { wrapper, layer, args: { componentId: owner.id, instanceId: layer.id, exposed: true } };
}

test("exposure edits the primary instance inside each definition and reads real instance IDs separately", async (t) => {
  const h = await fixture(t, { proxy: true });
  const inner = nested(h);
  const set = h.add("COMPONENT_SET");
  const variant = h.add("COMPONENT", set);
  const outer = nested(h, variant);
  // These are independent native API snapshots, not simulated propagation.
  // The real UI and override behavior across both levels need Desktop testing.
  const nestedInDefinition = h.add("INSTANCE", outer.layer, { isExposedInstance: true });
  outer.layer.exposedInstances = [nestedInDefinition];
  const result = await ok(h, expose, inner.args);
  assert.equal(inner.layer.isExposedInstance, true);
  assert.deepEqual(result.mutatedNodeIds, [inner.layer.id]);
  assert.deepEqual(result.exposedInstances, []);
  assert.equal(result.exposedInstancesOf, inner.layer.id);
  const [owner, definition] = await h.read([h.main.id, inner.layer.id]);
  assert.equal(owner.exposedInstances, undefined);
  assert.deepEqual(definition.exposureOwner, { id: h.main.id, type: "COMPONENT" });
  const second = await ok(h, expose, outer.args);
  assert.deepEqual(second.exposedInstances.map((n) => n.id), [nestedInDefinition.id]);
  assert.deepEqual((await ok(h, expose, outer.args)).mutatedNodeIds, []);

  const consumer = h.add("INSTANCE", undefined, { isExposedInstance: false, componentProperties: {}, getMainComponentAsync: async () => variant });
  const row = h.add("INSTANCE", consumer, { isExposedInstance: true, componentProperties: {}, getMainComponentAsync: async () => h.main });
  const label = h.add("INSTANCE", row, { isExposedInstance: true, exposedInstances: [],
    componentProperties: { "Label#1:1": { type: "TEXT", value: "private text" } } });
  consumer.exposedInstances = [row];
  row.exposedInstances = [label];
  const read = await h.read([consumer.id, row.id, label.id]);
  assert.deepEqual(read.map((n) => n.mainComponentId), [variant.id, h.main.id, null]);
  assert.deepEqual(read.map((n) => n.exposureOwner), [null, { id: consumer.id, type: "INSTANCE" }, { id: row.id, type: "INSTANCE" }]);
  assert.deepEqual(read.map((n) => n.exposedInstances.map((item) => item.id)), [[row.id], [label.id], []]);
  assert.deepEqual(read.map((n) => n.propertyKeys), [[], [], ["Label#1:1"]]);
  assert.doesNotMatch(JSON.stringify(read), /private text/);
  const hidden = await ok(h, expose, { ...outer.args, exposed: false });
  assert.equal(hidden.isExposedInstance, false);
  assert.equal(outer.layer.isExposedInstance, false);
  assert.equal(inner.layer.isExposedInstance, true);
  assert.equal(h.undo, 3);
});

test("exposure requires the nearest editable component without crossing any instance boundary", async (t) => {
  const h = await fixture(t);
  const { wrapper, layer, args } = nested(h);
  const reject = (input = args) => fails(h, expose, input, /component|instance|unavailable/i);
  await reject({ ...args, instanceId: wrapper.id });
  await reject({ ...args, instanceId: h.instance.id });
  await reject({ ...args, componentId: h.icon.id });
  const set = h.add("COMPONENT_SET");
  const variant = h.add("COMPONENT", set);
  const inside = nested(h, variant);
  await reject({ ...inside.args, componentId: set.id });
  set.remote = true;
  await reject(inside.args);
  h.main.remote = true;
  await reject();
  h.main.remote = false;
  // Even a caller naming a higher component in the same ancestry cannot
  // reach through the nearer component or an inherited instance.
  wrapper.parent = h.add("COMPONENT", h.main);
  await reject();
  wrapper.parent = h.add("INSTANCE", h.main);
  await reject();
  wrapper.parent = h.add("COMPONENT", h.instance);
  await reject({ ...args, componentId: wrapper.parent.id });
  wrapper.parent = { id: "0:2", type: "PAGE" };
  await reject();
  assert.equal(layer.isExposedInstance, false);
  assert.equal(inside.layer.isExposedInstance, false);
  assert.equal(h.undo, 0);
});

test("exposure limits instance summaries, verifies writes, restores failures and identifies uncertain edits", async (t) => {
  const h = await fixture(t);
  const { layer, args } = nested(h);
  let state = false, refuseRestore = false;
  Object.defineProperty(layer, "isExposedInstance", {
    get: () => state, set(value) {
      if (!value && refuseRestore) throw Error("Cannot undo");
      state = value;
      if (value) throw Error("Failed after flag change");
    },
  });
  await fails(h, expose, args, /Previous value verified/);
  assert.equal(state, false);
  refuseRestore = true;
  await fails(h, expose, args, new RegExp("unknown.*" + layer.id));
  assert.equal(state, true);
  layer.exposedInstances = Array.from({ length: 50 }, (_, i) => ({ id: "9:" + i, name: "x".repeat(1000) }));
  const snapshot = await ok(h, expose, args);
  assert.equal(snapshot.exposedInstanceCount, 50);
  assert.equal(snapshot.exposedInstances.length, 10);
  assert.equal(snapshot.exposedInstances[0].name.length, 120);
  assert.equal(h.undo, 0);
});

function variants(h) {
  const set = h.add("COMPONENT_SET");
  const writes = [];
  const source = h.add("COMPONENT", set, {
    reactions: [],
    async setReactionsAsync(records) {
      assert.ok(records.every((r) => !("action" in r) && r.actions.length > 0));
      await Promise.resolve();
      this.reactions = structuredClone(records);
      writes.push(this.reactions);
    },
  });
  const over = h.add("COMPONENT", set);
  const down = h.add("COMPONENT", set);
  const args = { sourceId: source.id, connections: [
    { trigger: "ON_HOVER", destinationId: over.id }, { trigger: "ON_PRESS", destinationId: down.id },
  ] };
  return { source, set, over, down, args, writes };
}

const reaction = (type, destinationId) => ({
  trigger: { type }, actions: [{ type: "NODE", navigation: "CHANGE_TO", destinationId, transition: null }],
});
const other = { trigger: { type: "ON_CLICK" }, actions: [{ type: "URL", url: "https://example.com/private" }, { type: "BACK" }] };

test("a single async write appends both temporary CHANGE_TO actions, preserves other reactions and skips exact retries", async (t) => {
  const h = await fixture(t, { proxy: true });
  const { source, set, over, down, args, writes } = variants(h);
  const drag = { trigger: { type: "ON_DRAG" }, action: { type: "CLOSE" } };
  source.reactions = Object.freeze([other, drag]);
  const result = await ok(h, interact, args);
  assert.deepEqual(result.mutatedNodeIds, [source.id]);
  assert.equal(result.componentSetId, set.id);
  assert.equal(result.reactionCount, 4);
  assert.deepEqual(result.connections, args.connections.map((c) => ({ ...c, added: true })));
  assert.deepEqual(writes, [[other, { trigger: drag.trigger, actions: [drag.action] },
    reaction("ON_HOVER", over.id), reaction("ON_PRESS", down.id)]]);
  // The API may mirror the first action and reorder object fields on read.
  const exact = source.reactions[2];
  exact.actions[0].resetVideoPosition = false;
  exact.action = { transition: null, destinationId: over.id, navigation: "CHANGE_TO", type: "NODE" };
  const press = source.reactions[3];
  source.reactions[3] = { trigger: press.trigger, action: press.actions[0] };
  const retry = await ok(h, interact, args);
  assert.deepEqual(retry.mutatedNodeIds, []);
  assert.deepEqual(retry.connections.map((c) => c.added), [false, false]);
  assert.equal(writes.length, 1);
  assert.equal(h.undo, 1);
  const [read, siblings] = await h.read([source.id, set.id]);
  assert.deepEqual(siblings.variants.map((n) => n.id), [source.id, over.id, down.id]);
  assert.deepEqual(read.interactions, [
    { ...args.connections[0], actionForm: "both", actionCount: 1, flags: { resetVideoPosition: false } },
    { ...args.connections[1], actionForm: "action", actionCount: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify([result, read]), /private|ON_CLICK|ON_DRAG/);
  source.reactions = [exact];
  const partial = await ok(h, interact, args);
  assert.deepEqual(partial.connections.map((c) => c.added), [false, true]);
  assert.equal(source.reactions.length, 2);
});

test("variant validation rejects self, non-variant, remote, cross-set and off-page targets before any write", async (t) => {
  const h = await fixture(t);
  const { args, source, over, down, set, writes } = variants(h);
  for (const destination of [source, h.main, h.instance, set, h.add("COMPONENT", h.add("COMPONENT_SET"))]) {
    await fails(h, interact, { ...args, connections: [args.connections[0], { trigger: "ON_PRESS", destinationId: destination.id }] });
  }
  await fails(h, interact, { ...args, sourceId: h.main.id });
  for (const target of [set, source, over]) {
    target.remote = true;
    await fails(h, interact, args, /local main/);
    target.remote = false;
  }
  down.parent = { id: "0:2", type: "PAGE" };
  await fails(h, interact, args, /original page/);
  assert.deepEqual(writes, []);
  assert.equal(h.undo, 0);
});

test("a conflicting second trigger rejects the entire request, including close but non-identical matches", async (t) => {
  const h = await fixture(t);
  const { args, source, over, down, writes } = variants(h);
  const press = reaction("ON_PRESS", down.id);
  const action = press.actions[0];
  for (const conflicts of [
    [reaction("ON_PRESS", over.id)], [press, press], [{ ...press, action: { type: "CLOSE" } }],
    [{ trigger: press.trigger, action: { ...action, resetScrollPosition: true } }],
    [{ trigger: press.trigger, action, actions: [] }],
    [{ ...press, actions: [action, { type: "BACK" }] }], [{ ...press, actions: [{ ...action, navigation: "NAVIGATE" }] }],
    [{ ...press, actions: [{ ...action, resetInteractiveComponents: true }] }],
    [{ ...press, actions: [{ ...action, transition: { type: "DISSOLVE", duration: 0.2, easing: { type: "LINEAR" } } }] }],
    [{ ...press, trigger: { type: "ON_PRESS", delay: 100 } }], [{ trigger: null, actions: [{ type: "BACK" }] }],
  ]) {
    source.reactions = [other, ...conflicts];
    await fails(h, interact, args, /conflict|incomplete|inconsistent/i);
    assert.deepEqual(source.reactions, [other, ...conflicts]);
  }
  assert.equal(writes.length, 0);
  assert.equal(h.undo, 0);
});

test("rejected reaction writes restore only the exact attempted value and never erase a concurrent change", async (t) => {
  const h = await fixture(t);
  const { args, source, writes } = variants(h);
  const save = source.setReactionsAsync;
  source.reactions = [other];
  source.setReactionsAsync = async function (value) {
    await save.call(this, value);
    if (writes.length === 1) throw Error("After async update");
  };
  await fails(h, interact, args, /After async update.*Previous value verified/);
  assert.deepEqual(source.reactions, [other]);
  assert.equal(writes.length, 2);
  source.setReactionsAsync = async () => {};
  await fails(h, interact, args, /readback.*verified/);
  const concurrent = { trigger: { type: "ON_DRAG" }, actions: [{ type: "BACK" }] };
  source.setReactionsAsync = async function (value) {
    await save.call(this, [...value, concurrent]);
  };
  await fails(h, interact, args, new RegExp("readback.*unknown.*" + source.id));
  assert.deepEqual(source.reactions.at(-1), concurrent);
  assert.equal(writes.length, 3);
  assert.equal(h.undo, 0);
});

test("the MCP rejects inconsistent success replies and preserves IDs on an undo warning", async (t) => {
  const h = await fixture(t);
  const edit = modes(h);
  const nestedEdit = nested(h);
  const connections = variants(h);
  for (const [name, args, alter] of [
    [mode, edit.args, (r) => { r.explicitModeId = null; }],
    [expose, nestedEdit.args, (r) => { r.componentId = h.icon.id; }],
    [expose, nestedEdit.args, (r) => { r.exposedInstancesOf = h.main.id; }],
    [interact, connections.args, (r) => { r.connections[0].added = r.connections[1].added = false; }],
  ]) {
    h.alterReply = alter;
    await fails(h, name, args, /unknown.*Inspect node/);
  }
  delete h.alterReply;
  h.figma.commitUndo = () => { throw Error("Undo unavailable"); };
  const result = await ok(h, mode, { ...edit.args, modeId: null });
  assert.deepEqual(result.mutatedNodeIds, [edit.node.id]);
  assert.match(result.undoWarning, /Undo unavailable/);
});

test("targeted inspection bounds the summaries and rejects unrelated, oversized or incomplete readback", async (t) => {
  const h = await fixture(t);
  const { layer } = nested(h);
  const { source, set, over } = variants(h);
  layer.componentProperties = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["Key#" + i, { value: "private value" }]));
  for (let i = 0; i < 12; i++) h.add("COMPONENT", set);
  source.reactions = [other, ...Array.from({ length: 25 }, () => reaction("ON_HOVER", over.id))];
  const nodeIds = [layer.id, source.id, set.id];
  const nodes = await h.read(nodeIds);
  assert.deepEqual([nodes[0].propertyCount, nodes[0].propertyKeys.length], [40, 20]);
  assert.deepEqual([nodes[1].reactionCount, nodes[1].interactionCount, nodes[1].interactions.length], [26, 25, 10]);
  assert.ok(nodes[1].interactions.every((item) => item.duplicate));
  assert.deepEqual([nodes[2].variantCount, nodes[2].variants.length], [15, 10]);
  assert.doesNotMatch(JSON.stringify(nodes), /private/);
  for (const alter of [
    (r) => r.nodes.reverse(),
    (r) => { r.nodes[0].exposedInstanceCount = 1; },
    (r) => { r.nodes[1].reactions = [other]; },
    (r) => { r.nodes[0].propertyKeys.push("extra"); },
    (r) => { r.nodes[1].interactions.pop(); },
    (r) => { r.nodes[1].interactions[0].flags = { resetInteractiveComponents: true }; },
    (r) => { r.nodes[1].interactions[0].action = other.actions[0]; },
    (r) => { r.nodes[2].variants.pop(); },
  ]) {
    h.alterReply = alter;
    await fails(h, query, { nodeIds }, /inconsistent design-system inspection/i);
  }
  assert.equal(h.undo, 0);
});
