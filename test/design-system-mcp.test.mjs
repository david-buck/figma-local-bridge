// Exercise the bundled MCP tools, command transport and plugin dispatcher.
// Document state below is synthetic. No Figma file or existing bridge is used.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openHost } from "./support/batch-host.mjs";
import { scratchVectors } from "./support/vector-fixtures.mjs";
import { vectorHost } from "./support/vector-host.mjs";

const mode = "figma_set_variable_mode";
const expose = "figma_set_instance_exposure";
const interact = "figma_add_variant_interactions";
const query = "figma_query_page_nodes";
const constrain = "figma_set_constraints";
const batch = "figma_run_batch";
const replaceVectors = "figma_replace_vector_shapes";
const stretch = { horizontal: "STRETCH", vertical: "STRETCH" };
const minimum = { horizontal: "MIN", vertical: "MIN" };
const pin = (nodeId, axes = stretch) => ({ id: "pin", action: "setConstraints", input: { nodeId, ...axes } });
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
  page.findOne = (test) => { h.scans++; return [...nodes.values()].find(test) ?? null; };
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
    for (const cap of ["design-system-v1", "design-system-v2", "ordered-batch-v1", "ordered-batch-v2", "ordered-batch-v3", "constraints-v1"]) {
      assert.ok(side.capabilities.includes(cap));
    }
  }
  const { tools } = await h.list();
  for (const name of [mode, expose, interact]) assert.ok(tools.some((tool) => tool.name === name));
  const schema = tools.find((tool) => tool.name === constrain).inputSchema;
  assert.deepEqual(schema.required.sort(), ["horizontal", "nodeId", "vertical"]);
  assert.deepEqual(Object.keys(schema.properties).sort(), schema.required);
  assert.equal(schema.additionalProperties, false);
  for (const axis of ["horizontal", "vertical"]) {
    assert.deepEqual(schema.properties[axis].enum, ["MIN", "CENTER", "MAX", "STRETCH", "SCALE"]);
  }
  const inspector = tools.find((tool) => tool.name === query);
  assert.equal(inspector.annotations.readOnlyHint, true);
  assert.match(inspector.description, /nodeIds.*variants.*reactions.*exposedInstances/);
  assert.match(inspector.description, /constraints.*layoutPositioning/);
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

test("invalid constraints and batch references fail preflight before dispatch", async (t) => {
  const h = await fixture(t, { proxy: true });
  const create = { id: "ring", action: "createFrame", input: { name: "Ring", parentId: h.main.id } };
  const ref = { from: "ring" };
  const steps = (...steps) => ({ ...h.identity, steps });
  const nodeId = h.main.id;
  for (const input of [
    stretch, { nodeId, horizontal: "MIN" }, { nodeId, vertical: "MAX" }, { nodeId: " ", ...stretch },
    { nodeId, ...stretch, horizontal: "LEFT_RIGHT" }, { nodeId, ...stretch, vertical: "stretch" },
    { nodeId, ...stretch, x: 0 }, { nodeId, ...stretch, layoutPositioning: "ABSOLUTE" },
  ]) {
    await fails(h, constrain, input);
    await fails(h, batch, steps(create, { ...pin(ref), input }));
  }
  await fails(h, constrain, pin(ref).input);
  for (const args of [
    steps(pin(ref), create), steps(create, pin({ ...ref, index: 1 })), steps(create, pin({ ...ref, path: "x" })),
    steps(create, pin(ref), { ...pin({ from: "pin" }), id: "again" }),
    steps({ ...create, input: { name: "Top-level" } }, pin(ref)),
  ]) await fails(h, batch, args);
  for (const tracked of [true, false]) {
    const reply = await fetch(h.base + "/v1/mcp-command", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "setConstraints", input: { nodeId, ...stretch, ...(!tracked && { x: 0 }) }, tracked }) });
    assert.equal(reply.status, 400);
    await reply.text();
  }
  assert.deepEqual(h.events, []);
  assert.equal(h.undo, 0);
});

test("an older plugin blocks standalone and ordered constraints before dispatch and still accepts ordinary batches", async (t) => {
  for (const proxy of [false, true]) {
    const h = await fixture(t, { proxy, withoutConstraints: true });
    const rename = { id: "rename", action: "renameNodes", input: { renames: [{ nodeId: h.main.id, expectedName: "Row", name: "Card" }] } };
    const target = pin(h.main.id);
    const missing = /plugin.*lacks constraints-v1.*no command was sent/i;
    await fails(h, constrain, target.input, missing);
    await fails(h, batch, { ...h.identity, steps: [rename, target] }, missing);
    assert.deepEqual(h.events, []);
    assert.equal(h.undo, 0);
    assert.equal(h.main.name, "Row");
    await ok(h, batch, { ...h.identity, steps: [rename] });
    assert.equal((await h.read([h.main.id]))[0].name, "Card");
  }
});

function overlay(h) {
  const parent = h.add("FRAME", undefined, { layoutMode: "HORIZONTAL" });
  const node = h.add("RECTANGLE", parent, { layoutPositioning: "ABSOLUTE", layoutSizingHorizontal: "FIXED",
    layoutSizingVertical: "FIXED", x: -3, y: -3, width: 126, height: 50 });
  let state = Object.freeze({ ...minimum });
  const writes = [];
  Object.defineProperty(node, "constraints", {
    configurable: true, get: () => state,
    set(value) {
      state = Object.freeze({ ...value });
      writes.push(state);
    },
  });
  return { node, parent, writes, input: pin(node.id).input };
}

test("a focus ring stretches on both axes with exact readback, unchanged geometry and no undo on retry", async (t) => {
  const h = await fixture(t, { proxy: true });
  const { node, parent, input, writes } = overlay(h);
  const bounds = () => [node.x, node.y, node.width, node.height, node.layoutSizingHorizontal, node.layoutSizingVertical];
  const before = bounds();
  const result = await ok(h, constrain, input);
  assert.deepEqual(result, { pageId: h.identity.pageId, nodeId: node.id, previous: minimum, value: stretch, mutatedNodeIds: [node.id] });
  const [read] = await h.read([node.id]);
  assert.deepEqual(read.constraints, stretch);
  assert.equal(read.layoutPositioning, "ABSOLUTE");
  assert.deepEqual(bounds(), before);
  assert.equal(parent.layoutMode, "HORIZONTAL");
  assert.deepEqual(h.figma.currentPage.selection, []);
  assert.deepEqual((await ok(h, constrain, input)).mutatedNodeIds, []);
  assert.deepEqual(writes, [stretch]);
  assert.equal(h.undo, 1);
  assert.equal(h.scans, 0);
  parent.layoutMode = "NONE";
  node.layoutPositioning = "AUTO";
  const badge = { horizontal: "MAX", vertical: "CENTER" };
  assert.deepEqual((await ok(h, constrain, { nodeId: node.id, ...badge })).value, badge);
  assert.deepEqual((await h.read([node.id]))[0].constraints, badge);
  assert.equal(node.layoutPositioning, "AUTO");
});

test("constraints add one direct write without raising the original batch limits", async (t) => {
  const h = await fixture(t, { proxy: true, withoutLargeBatch: true });
  const { node, writes } = overlay(h);
  const pins = Array.from({ length: 13 }, (_, i) => ({ ...pin(node.id), id: "pin" + i }));
  const rename = (id, count) => ({ id, action: "renameNodes", input: {
    renames: Array.from({ length: count }, (_, i) => ({ nodeId: "5:" + i, name: "New", expectedName: "Old" })),
  } });
  for (const steps of [pins, [rename("a", 12), rename("b", 12), rename("c", 8), pin(node.id)]]) {
    await fails(h, batch, { ...h.identity, steps }, /ordered-batch-v3.*No command was sent/);
  }
  assert.deepEqual(h.events, []);
  const reply = await ok(h, batch, { ...h.identity, steps: pins.slice(0, 12) });
  assert.equal(reply.completed.length, 12);
  assert.deepEqual(writes, [stretch]);
  assert.equal(h.scans, 0);
  assert.equal(h.undo, 1);
});

test("constraints reject in-flow, unsupported, top-level, invalid and stale targets without writes or undo", async (t) => {
  const h = await fixture(t);
  const { node, parent, writes, input } = overlay(h);
  node.layoutPositioning = "AUTO";
  for (const layout of ["HORIZONTAL", "VERTICAL", "GRID"]) {
    parent.layoutMode = layout;
    await fails(h, constrain, input, /figma_set_layout.*ABSOLUTE/);
    assert.equal(node.layoutPositioning, "AUTO");
  }
  const stopped = await h.call(batch, { ...h.identity, steps: [pin(node.id), { ...pin(parent.id), id: "never" }] });
  assert.equal(stopped.isError, true);
  const failure = JSON.parse(stopped.content[0].text);
  assert.equal(failure.failed.mayHaveChangedCanvas, false);
  assert.deepEqual(failure.unattempted.map((s) => s.id), ["never"]);
  assert.match(failure.failed.error, /ABSOLUTE/);
  parent.layoutMode = "NONE";
  parent.constraints = minimum;
  await fails(h, constrain, pin(parent.id).input, /top-level/i);
  assert.deepEqual(parent.constraints, minimum);
  const group = h.add("GROUP", parent, { layoutPositioning: "AUTO" });
  const [summary] = await h.read([group.id]);
  assert.equal(summary.constraints, undefined);
  assert.equal(summary.layoutPositioning, "AUTO");
  for (const target of [group, h.add("BOOLEAN_OPERATION", parent), h.add("RECTANGLE", parent)]) {
    await fails(h, constrain, pin(target.id).input, /support/);
    assert.equal("constraints" in target, false);
  }
  const bad = h.add("FRAME", parent, { constraints: { horizontal: "LEFT", vertical: "MIN" } });
  await fails(h, constrain, pin(bad.id).input, /support/);
  assert.equal(bad.constraints.horizontal, "LEFT");
  node.parent = h.add("SECTION");
  await fails(h, constrain, input, /containing frame/);
  node.parent = { type: "PAGE", id: "0:2" };
  await fails(h, constrain, input, /original page/);
  node.parent = parent;
  await fails(h, constrain, pin("missing").input, /unavailable/);
  h.figma.getNodeByIdAsync = async () => node;
  await fails(h, constrain, pin("wrong").input, /unavailable/);
  h.figma.getNodeByIdAsync = async () => { h.figma.currentPage = { ...h.figma.currentPage, id: "0:2" }; return node; };
  await fails(h, constrain, input, /original page/);
  assert.deepEqual(writes, []);
  assert.equal(h.undo, 0);
});

test("constraint recovery verifies a rejected write and never overwrites an unrelated native value", async (t) => {
  const h = await fixture(t);
  const { node, input, writes } = overlay(h);
  const { set } = Object.getOwnPropertyDescriptor(node, "constraints");
  Object.defineProperty(node, "constraints", { set(value) { set(value); throw Error("Setter failed"); } });
  await fails(h, constrain, input, /Setter failed.*Previous value verified/);
  assert.deepEqual(writes, [stretch, minimum]);
  Object.defineProperty(node, "constraints", { set() {} });
  await fails(h, constrain, input, /readback.*Previous value verified/);
  const other = { horizontal: "CENTER", vertical: "SCALE" };
  Object.defineProperty(node, "constraints", { set() { set(other); } });
  const reply = await h.call(batch, { ...h.identity, steps: [pin(node.id)], detail: "summary" });
  assert.equal(reply.isError, true);
  const { failed } = JSON.parse(reply.content[0].text);
  assert.match(failed.error, /readback.*unknown.*Inspect node/);
  assert.deepEqual(failed.uncertainNodeIds, [node.id]);
  assert.equal(failed.mayHaveChangedCanvas, true);
  assert.deepEqual(writes, [stretch, minimum, other]);
});

test("ordered createFrame, explicit ABSOLUTE and setConstraints resolve from and verify before compacting", async (t) => {
  const h = await fixture(t, { proxy: true });
  const parent = h.add("FRAME", undefined, { layoutMode: "VERTICAL", appendChild(node) {
    node.parent.children.splice(node.parent.children.indexOf(node), 1);
    this.children.push(node);
    node.parent = this;
  } });
  h.figma.createFrame = () => h.add("FRAME", undefined, {
    layoutPositioning: "AUTO", constraints: minimum, resize(w, h) { this.width = w; this.height = h; },
  });
  const ref = { from: "ring" };
  const steps = [
    { id: "ring", action: "createFrame", input: { name: "Ring", parentId: parent.id, x: -2, y: -2 } },
    { id: "absolute", action: "setLayout", input: { nodeId: ref, layoutPositioning: "ABSOLUTE" } },
    pin(ref),
  ];
  const result = await ok(h, batch, { ...h.identity, steps });
  const [id] = result.completed[0].createdNodeIds;
  assert.deepEqual(result.completed[2], { id: "pin", action: "setConstraints", nodeId: id, previous: minimum, value: stretch,
    createdNodeIds: [], mutatedNodeIds: [id] });
  assert.equal(h.events.length, 1);
  assert.equal(h.undo, 1);
  const [read] = await h.read([id]);
  assert.deepEqual(read.constraints, stretch);
  assert.equal(read.layoutPositioning, "ABSOLUTE");
  const retry = { ...h.identity, steps: [pin(id)], detail: "summary", includeIds: ["pin"] };
  const repeated = await ok(h, batch, retry);
  assert.deepEqual(repeated.completed[0].mutatedNodeIds, []);
  assert.equal(repeated.completed[0].mutated, 0);
  assert.equal(h.undo, 1);
  for (const alter of [
    (entry) => { entry.value.vertical = "MIN"; }, (entry) => { delete entry.previous; },
    (entry) => { entry.nodeId = h.other.id; }, (entry) => { entry.mutatedNodeIds = [id]; },
  ]) {
    h.alterReply = (r) => alter(r.completed[0]);
    await fails(h, batch, retry, /inconsistent batch reply.*unknown/i);
  }
  assert.equal(h.undo, 1);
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
  const ring = overlay(h);
  const edit = modes(h);
  const nestedEdit = nested(h);
  const connections = variants(h);
  for (const [name, args, alter] of [
    [constrain, ring.input, (r) => { r.value.horizontal = "MIN"; }],
    [constrain, ring.input, (r) => { r.previous.vertical = "BOTTOM"; }],
    [constrain, ring.input, (r) => { r.mutatedNodeIds = [ring.node.id]; }],
    [constrain, ring.input, (r) => { r.nodeId = h.main.id; }],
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
  const reset = await ok(h, constrain, { nodeId: ring.node.id, ...minimum });
  assert.deepEqual(reset.mutatedNodeIds, [ring.node.id]);
  assert.deepEqual(reset.value, minimum);
  assert.match(reset.undoWarning, /Undo unavailable/);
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
    (r) => { r.nodes[0].constraints = { horizontal: "MIN" }; },
    (r) => { r.nodes[0].constraints = { ...stretch, x: 2 }; },
    (r) => { r.nodes[0].layoutPositioning = "FIXED"; },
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

const move = "figma_move_resize_reparent";
const duplicate = "figma_duplicate_node";
const place = "figma_create_component_instance";
test("indexed standalone writes use final back-to-front positions and handle implicit insertion", async (t) => {
  const h = await fixture(t, { proxy: true });
  const page = h.figma.currentPage;
  const nodeId = h.instance.id;
  for (const removeFirst of [false, true]) {
    h.removeFirst = removeFirst;
    for (const index of [0, 2, 3, 1, 1]) {
      await ok(h, move, { nodeId, index });
      assert.equal(page.children[index].id, nodeId);
    }
  }
  const parent = h.add("FRAME", page, { appendChild: page.appendChild, insertChild: page.insertChild });
  const parentId = parent.id;
  const rect = await ok(h, "figma_create_rectangle", { parentId, index: 0, name: "Rect", width: 10, height: 10 });
  await ok(h, move, { parentId, nodeId, index: 1 });
  const copy = await ok(h, duplicate, { nodeId, index: 0 });
  assert.equal(copy.node.x, 16);
  const added = await ok(h, place, { componentId: h.icon.id, parentId, index: 1 });
  assert.deepEqual(parent.children.map(n => n.id), [copy.node.id, added.instanceId, rect.node.id, nodeId]);
  await ok(h, move, { nodeId, parentId: page.id, index: 0 });
  assert.equal(page.children[0].id, nodeId);
  const frame = await ok(h, "figma_create_frame", { name: "Top" });
  assert.equal(page.children.at(-1).id, frame.node.id);
  const atBack = await ok(h, duplicate, { nodeId: h.icon.id, index: 0, parentId, x: 10 });
  assert.equal(parent.children[0].id, atBack.node.id);
  assert.equal(atBack.node.x, 10);
});

test("text, shapes, SVG and image placement share the original parent budget and native image decoder", async (t) => {
  const h = await fixture(t, { proxy: true });
  const page = h.figma.currentPage;
  const dir = await mkdtemp(join(tmpdir(), "bridge-placement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "sample.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await writeFile(path, png);
  const shape = { name: "Test", width: 10, height: 10 };
  for (const [tool, args] of [
    ["figma_create_text", { text: "Title", parentId: page.id }],
    ["figma_create_ellipse", shape],
    ["figma_import_svg", { ...shape, svg: '<svg width="10" height="10"><circle cx="4" cy="4" r="3"/></svg>' }],
    ["figma_place_local_image", { ...shape, path }],
  ]) {
    const count = page.children.length;
    await fails(h, tool, { ...args, index: count + 1 }, /invalid final index/i);
    assert.equal(page.children.length, count);
    const result = await ok(h, tool, { ...args, index: 1 });
    assert.equal(page.children[1].id, result.createdNodeIds[0]);
  }
  assert.equal(h.imports, 1);
  assert.deepEqual(Buffer.from(h.imageBytes), png);
  const count = page.children.length;
  h.figma.loadFontAsync = async () => { h.figma.currentPage = { ...page, id: "9:1" }; };
  await fails(h, "figma_create_text", { text: "Test", index: 0 }, /page changed/i);
  assert.equal(page.children.length, count);
});

test("invalid and protected placements fail before clone, creation, reparent, move or resize", async (t) => {
  const h = await fixture(t);
  const page = h.figma.currentPage;
  const child = h.add("FRAME", h.instance, { insertChild: page.insertChild, appendChild: page.appendChild });
  const nodeId = h.icon.id;
  const before = page.children.slice();
  let creations = 0;
  h.icon.createInstance = h.icon.clone = h.figma.createFrame = () => { creations++; throw Error("unexpected"); };
  for (const index of [-1, 1.5, "0", null]) await fails(h, move, { nodeId, index });
  assert.equal(h.events.length, 0);
  await fails(h, move, { nodeId, x: 9, width: 3, index: before.length }, /index/);
  await fails(h, move, { nodeId: child.id, index: 0 }, /protected/);
  await fails(h, move, { nodeId: h.instance.id, parentId: child.id, index: 0 }, /cycle|protected/);
  await fails(h, duplicate, { nodeId, index: 9 }, /index/);
  await fails(h, place, { componentId: nodeId, index: 9 }, /index/);
  await fails(h, "figma_create_frame", { name: "No", parentId: child.id, index: 0 }, /protected/);
  assert.equal(creations, 0);
  assert.equal(h.icon.x, 0);
  assert.equal(h.icon.width, 24);
  assert.deepEqual(page.children, before);
});

test("older plugin refuses indexed tools before dispatch while unindexed calls still work", async (t) => {
  const h = await fixture(t, { proxy: true, omit: ["layer-index-v1"] });
  for (const [name, args] of [[move, {nodeId:h.main.id}], [duplicate, {nodeId:h.main.id}],
    [place, {componentId:h.main.id}], ["figma_create_frame", {name:"Card"}]]) {
    await fails(h, name, { ...args, index: 0 }, /layer-index-v1.*no command was sent/i);
  }
  assert.equal(h.events.length, 0);
  await ok(h, move, { nodeId: h.main.id, x: 8 });
  assert.equal(h.main.x, 8);
});

const definitions = "figma_component_properties";
const convert = "figma_create_components";
const editInstance = "figma_set_instance_properties";
test("field reads expose every paint alias and exact ID evidence without a page scan", async (t) => {
  const h = await fixture(t, { proxy: true });
  const alias = (id) => ({ type: "VARIABLE_ALIAS", id });
  const paint = (id) => ({ type: "SOLID", color: { r: 1, g: 0, b: 0 }, boundVariables: { color: alias(id) } });
  const n = h.add("TEXT", undefined, { characters: "Title", fills: Array.from({length:6}, (_,i) => paint("a"+i)), strokes: [paint("b")],
    boundVariables: { characters: alias("copy") }, explicitVariableModes: {}, resolvedVariableModes: { [collectionId]: dark } });
  h.figma.variables = { getVariableCollectionByIdAsync: async (id) => ({ id, modes: [] }) };
  const [r] = await h.read([n.id], { collectionId, fields: ["text","fills","strokes","boundVariableIds"] });
  assert.equal(r.text, "Title");
  assert.equal(r.fills[5].boundVariables.color.id, "a5");
  assert.equal(r.strokes[0].boundVariables.color.id, "b");
  assert.deepEqual(r.boundVariableIds, ["copy","a0","a1","a2","a3","a4","a5","b"]);
  assert.equal(r.resolvedModeId, dark);
  assert.equal(r.explicitModeId, null);
  assert.equal(r.id, n.id);
  assert.equal(r.type, "TEXT");
  const [row] = await h.read([h.instance.id], {fields:["mainComponentId"]});
  assert.equal(row.mainComponentId, h.main.id);
  assert.equal(h.scans, 0);
  Object.assign(h.instance, { exposedInstances: [], isExposedInstance: false });
  assert.ok((await h.read([h.instance.id]))[0].propertyKeys.length);
  for (const alter of [r => r.nodes.reverse(), r => delete r.nodes[0].type, r => delete r.nodes[0].bounds]) {
    h.alterReply = alter;
    await fails(h, query, {nodeIds:[n.id,h.main.id],detail:"summary"}, /inconsistent/);
  }
});

test("bounded projection, count and hierarchy avoid unnecessary work on a large page", async (t) => {
  const h = await fixture(t);
  const frame = h.add("FRAME");
  for (let i = 0; i < 2500; i++) h.add("RECTANGLE", frame);
  const base = {selector:"FRAME > RECTANGLE",limit:500};
  const full = await ok(h, query, base);
  const slim = await ok(h, query, {...base, fields:["id"]});
  assert.equal(slim.count, 500);
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length / 5);
  assert.ok(full.nodes[0].style && full.nodes[0].path);
  Object.defineProperty(frame.children[0], "fills", { get(){ throw Error("unrequested fills"); } });
  assert.equal((await ok(h, query, {...base,detail:"summary"})).nodes[0].parentId, frame.id);
  assert.deepEqual(await ok(h, query, {...base, countOnly:true}), {page:full.page,count:2500});
  await fails(h, query, {includeHierarchy:true, fields:["id"]}, /traversal limit/);
  const tree = await ok(h, query, {includeHierarchy:true, maxDepth:0, fields:["id"]});
  assert.deepEqual(tree.nodes.at(-1), {id:frame.id});
  const huge = h.add("TEXT", undefined, { characters:"界".repeat(350000) });
  await fails(h, query, {fields:["text"],nodeIds:[huge.id]}, /1 MiB/);
  frame.children = Array(20001).fill(frame.children[0]);
  await fails(h, query, {countOnly:true}, /traversal limit/);
  for (const invalid of [{fields:[]},{fields:["id","id"]},{fields:["__proto__"]},{countOnly:true,nodeIds:[huge.id]},{countOnly:true,fields:["id"]}]) {
    await fails(h, query, invalid);
  }
});

test("definition lookup is read-only and never creates an undo step or changes selection", async (t) => {
  const h = await fixture(t);
  const args = { nodeId:h.main.id, readOnly:true };
  await fails(h, definitions, {...args, edit:[{propertyName:"Label",newName:"X"}]});
  assert.equal(h.events.length, 0);
  const r = await ok(h, definitions, args);
  assert.deepEqual(r.componentPropertyDefinitions, h.main.componentPropertyDefinitions);
  assert.equal(h.undo, 0);
  assert.deepEqual(h.figma.currentPage.selection, []);
  assert.equal(h.events[0].name, "readComponentProperties");
});

test("standalone summaries keep output IDs, undo warnings and partial conversion recovery", async (t) => {
  const h = await fixture(t);
  const items = [h.instance,h.other].map(n => ({nodeId:n.id,properties:{Label:"New"}}));
  const full = await ok(h, editInstance, {items});
  const short = await ok(h, editInstance, {items,detail:"summary"});
  assert.deepEqual(short.mutatedNodeIds, full.mutatedNodeIds);
  assert.equal(short.items, undefined);
  assert.ok(full.items.length);
  const frames = Array.from({length:3}, () => h.add("FRAME", undefined, {
    remove() { this.removed = true; this.parent.children.splice(this.parent.children.indexOf(this), 1); },
  }));
  h.figma.commitUndo = () => { throw Error("Unavailable"); };
  const out = await ok(h, convert, {nodeIds:[frames[0].id],detail:"summary"});
  assert.equal(out.createdNodeIds.length, 1);
  assert.ok(out.undoWarning);
  assert.equal(out.components, undefined);
  h.failConversion = 3;
  const reply = await h.call(convert, {nodeIds:frames.slice(1).map(n=>n.id),detail:"summary"});
  assert.ok(reply.isError);
  for (const n of [frames[1],frames[2],h.figma.currentPage.children.at(-1)]) assert.ok(reply.content[0].text.includes(n.id));
});

test("new read and summary modes cannot be silently ignored by an old plugin", async (t) => {
  const h = await fixture(t,{proxy:true,omit:["compact-nodes-v1","compact-writes-v1","read-properties-v1"]});
  for (const [tool,args] of [[query,{countOnly:true}],[query,{nodeIds:[h.main.id],fields:["name"]}],
    [definitions,{nodeId:h.main.id,readOnly:true}],[convert,{nodeIds:[h.icon.id],detail:"summary"}],
    [editInstance,{items:[{nodeId:h.instance.id,properties:{Label:"X"}}],detail:"summary"}]]) {
    await fails(h,tool,args,/lacks .*no command was sent/i);
  }
  assert.equal(h.events.length,0);
  assert.equal((await h.read([h.main.id]))[0].name,"Row");
});

const preview = "figma_preview_structure";
test("component exit samples placements before writing and keeps warning IDs in a compact batch", async (t) => {
  const h = await fixture(t, {proxy:true});
  const page = h.figma.currentPage;
  const layer = h.add("TEXT", h.main);
  h.main.getInstancesAsync = async () => Array.from({length:50}, (_,i) => ({id:"4:"+i}));
  const args = {nodeId:layer.id,parentId:page.id};
  const action = "moveResizeReparent";
  const check = await ok(h,preview,{...args,action});
  assert.equal(check.warning.samplePartial,true);
  assert.equal(check.warning.incomplete,false);
  assert.equal(check.warning.observedInstanceCount,50);
  assert.equal(check.warning.sample.length,12);
  assert.equal(check.warning.sample[0].componentId,h.main.id);
  await fails(h,move,args,/Stopped before.*overrides/);
  assert.equal(layer.parent,h.main);
  assert.equal(h.undo,0);
  const steps = [{id:"move",action,input:args}];
  const blocked = await h.call(batch,{...h.identity,steps});
  assert.ok(blocked.isError);
  const {failed} = JSON.parse(blocked.content[0].text);
  assert.equal(failed.mayHaveChangedCanvas,false);
  assert.deepEqual(failed.warning,check.warning);
  assert.equal(h.undo,0);
  steps[0].input = {...args,acceptLossRisk:true};
  const result = await ok(h,batch,{...h.identity,steps,detail:"summary"});
  assert.equal(layer.parent,page);
  assert.deepEqual(result.completed[0].warning,check.warning);
  assert.deepEqual(result.completed[0].mutatedNodeIds,[layer.id]);
});

test("combine stops before risking text, reports incomplete lookup and rechecks parents", async (t) => {
  const h = await fixture(t);
  h.main.name = "Kind=A";
  h.icon.name = "Kind=B";
  h.main.getInstancesAsync = async () => [h.instance,h.other];
  h.icon.getInstancesAsync = async () => { throw Error("unavailable"); };
  const args = {componentIds:[h.main.id,h.icon.id]};
  const {warning} = await ok(h,preview,{action:"combineAsVariants",...args});
  assert.match(warning.risk,/non-overridden text/);
  assert.equal(warning.incomplete,true);
  assert.deepEqual(warning.sample.map(s=>s.instanceId),[h.instance.id,h.other.id]);
  let combined=0;
  h.figma.combineAsVariants = () => {combined++;};
  await fails(h,"figma_combine_as_variants",{...args,name:"Pair"},/incomplete/);
  h.icon.getInstancesAsync = async () => { h.icon.name = "Kind=C"; return []; };
  await fails(h,"figma_combine_as_variants",{...args,name:"Pair",acceptLossRisk:true},/changed during/);
  assert.equal(combined,0);
  assert.equal(h.undo,0);
  assert.equal(h.scans,4); // Only the two writes resolve their pre-existing target lists by sceneNode.
});

test("variant duplication restores exact keys on corresponding layers and aborts on lost keys", async (t) => {
  const h = await fixture(t);
  const page = h.figma.currentPage;
  const set = h.add("COMPONENT_SET",page,{appendChild:page.appendChild,insertChild:page.insertChild});
  const source = h.add("COMPONENT",set);
  const keys = {characters:"Label#1:2",visible:"Show#2:3"};
  h.add("TEXT",source,{componentPropertyReferences:keys});
  let refuse = false;
  source.clone = () => {
    const node = h.add("COMPONENT",set,{x:0,y:0,remove(){this.removed=true;set.children.splice(set.children.indexOf(this),1);}});
    const copy=h.add("TEXT",node,{componentPropertyReferences:{}});
    if (refuse) Object.defineProperty(copy,"componentPropertyReferences",{get(){return {visible:keys.visible};},set(){}});
    return node;
  };
  const args={nodeId:source.id};
  const pre=await ok(h,preview,{action:"duplicateNode",...args});
  assert.deepEqual(pre.propertyKeys,Object.values(keys));
  assert.equal(set.children.length,1);
  await ok(h,duplicate,args);
  assert.deepEqual({...set.children[1].children[0].componentPropertyReferences},keys);
  refuse=true;
  await fails(h,duplicate,args,/links: Label#1:2\.$/);
  assert.equal(set.children.length,2);
  assert.deepEqual(source.children[0].componentPropertyReferences,keys);
});

test("older plugin cannot ignore risk options or turn a preview into a write", async t=>{
  const h=await fixture(t,{proxy:true,omit:["structure-warnings-v1"]});
  const args={nodeId:h.instance.id,parentId:h.main.id};
  await fails(h,preview,{action:"moveResizeReparent",...args},/structure-warnings-v1/);
  await fails(h,move,{...args,acceptLossRisk:true},/structure-warnings-v1/);
  await fails(h,batch,{...h.identity,steps:[{id:"move",action:"moveResizeReparent",input:{...args,acceptLossRisk:true}}]},/structure-warnings-v1/);
  assert.equal(h.events.length,0);
});

test("startBridge preserves the original plugin error across same-client result delivery failure", async t => {
  const h = await fixture(t, {proxy:true});
  const before = h.identity.contextId;
  h.instance.resize = () => { throw Error("Original resize failure"); };
  h.failDelivery = async body => {
    assert.match(body.error,/Original resize failure/);
    throw Error("Result transport failed");
  };
  const reply = await h.call(move,{nodeId:h.instance.id,width:44});
  assert.equal(reply.isError,true);
  const message = reply.content[0].text;
  assert.match(message,/Original resize failure/);
  assert.match(message,/Result transport failed/);
  assert.doesNotMatch(message,/newer Figma|landed successfully/i);
  assert.match(message,/unknown/i);
  const status = await ok(h,"figma_bridge_status",{});
  assert.notEqual(status.plugin.batchContextId,before);
  assert.equal(status.bridge.recentReconnects.length,1);
  assert.doesNotMatch(JSON.stringify(status),/Original resize failure|Result transport failed/);
  assert.equal(h.events.length,1);
});

test("dropped success without owner acknowledgement stays unknown, clears queued writes and never replays", async t => {
  const h = await fixture(t);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  h.failDelivery = async () => {
    entered();
    await new Promise(resolve => { release = resolve; });
    throw Error("Result delivery interrupted");
  };
  const first = h.call(move,{nodeId:h.instance.id,x:8});
  await started;
  const queued = h.call(move,{nodeId:h.other.id,x:9});
  for (let i=0;i<50;i++) {
    const status = await ok(h,"figma_bridge_status",{});
    if (status.plugin.pendingCommandCount===2) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  release();
  const [one,two] = await Promise.all([first,queued]);
  assert.ok(one.isError && two.isError);
  assert.match(one.content[0].text,/delivery interrupted.*unknown/i);
  assert.doesNotMatch(one.content[0].text,/landed successfully|was not dispatched/i);
  assert.match(two.content[0].text,/not dispatched/i);
  assert.doesNotMatch(two.content[0].text,/delivery interrupted/i);
  assert.equal(h.instance.x,8);
  assert.equal(h.other.x,0);
  assert.equal(h.events.length,1);
});

test("when the owner received success a lost HTTP acknowledgement does not repeat or reverse the result", async t=>{
  const h = await fixture(t);
  h.loseAcknowledgement=true;
  const result=await ok(h,move,{nodeId:h.instance.id,x:11});
  assert.equal(result.node.x,11);
  for (let i=0;i<80 && !h.lastConnect.reconnect;i++) await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(h.lastConnect.reconnect.phase,"result");
  assert.equal(h.events.length,1);
  assert.equal(h.undo,1);
});

test("older reconnects rotate contexts, bound status history and reject a displaced client's late retry", async t=>{
  const h=await fixture(t,{omit:["reconnect-diagnostics-v1"]});
  const connect = body => fetch(h.base+"/v1/connect",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const {clientId,info} = h.lastConnect;
  for (let i=0;i<11;i++) {
    const response=await connect({clientId,sessionId:"retry-"+i,info});
    assert.ok(response.ok);
    await response.text();
  }
  const status = await ok(h,"figma_bridge_status",{});
  assert.equal(status.bridge.recentReconnects.length,8);
  assert.ok(status.bridge.recentReconnects.every(s=>s.phase==="unknown"));
  assert.match(status.warnings.join(" "),/unstable/i);
  assert.ok(!JSON.stringify(status).includes(clientId));
  assert.notEqual(status.plugin.batchContextId,h.identity.contextId);
  await fails(h,batch,{...h.identity,steps:[{id:"a",action:"createFrame",input:{name:"No"}}]},/connection or page changed/);
  const takeover=await connect({clientId:"other",sessionId:"other-session",info:{...info,pageName:"Other"}});
  assert.ok(takeover.ok);
  await takeover.text();
  const late=await connect({clientId,sessionId:"late",info,reconnect:{previousSessionId:"retry-10"}});
  assert.equal(late.status,409);
  assert.match(await late.text(),/newer Figma/);
  assert.equal((await ok(h,"figma_bridge_status",{})).plugin.pageName,"Other");
});

test("bundled vector replacement checks both peers and context, passes only local artwork and validates recovery", async (t) => {
  const { dir, paths } = await scratchVectors();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cap = "vector-replacement-v1";
  for (const proxy of [false, true]) {
    const legacy = await fixture(t, { proxy, omit: [cap] });
    await fails(legacy, replaceVectors, { ...legacy.identity, items: [{ nodeId: "1:1", path: paths.triangle }] },
      /lacks vector-replacement-v1.*No command was sent/);
    assert.deepEqual(legacy.events, []);
  }
  const h = await fixture(t, { proxy: true });
  const state = vectorHost(h.figma);
  const status = await ok(h, "figma_bridge_status", {});
  for (const side of [status.bridge, status.plugin]) assert.ok(side.capabilities.includes(cap));
  const tool = (await h.list()).tools.find((tool) => tool.name === replaceVectors);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.properties.items.items.required.sort(), ["nodeId", "path"]);
  const items = state.items.map(({ svg, ...item }, i) => ({ ...item, path: [paths.triangle, paths.wide, paths.stroke][i] }));
  delete items[0].bounds;
  delete items[0].outlineStroke;
  const args = { ...h.identity, items };
  const unsafe = join(dir, "unsafe.svg");
  await writeFile(unsafe, '<svg><script>invalid</script></svg>');
  for (const entry of [
    { path: unsafe }, { path: "https://example.org/a.svg" }, { path: "relative.svg" },
    { path: join(dir, "arbitrary.txt") }, { svg: "<svg/>" }, { script: "invalid" }, { nodeId: items[0].nodeId },
  ]) await fails(h, replaceVectors, { ...args, items: [items[0], { ...items[1], ...entry }] });
  await fails(h, replaceVectors, { ...args, pageId: "0:99" }, /changed/);
  await fails(h, replaceVectors, { ...args, contextId: "00000000-0000-4000-8000-000000000000" }, /changed/);
  assert.deepEqual(h.events, []);

  const reject = await h.call(replaceVectors, { ...args, items: [items[0], { ...items[1], path: paths.multiple }] });
  assert.equal(reject.isError, true);
  assert.deepEqual(JSON.parse(reject.content[0].text).unattemptedNodeIds, state.ids.slice(0, 2));
  assert.equal(state.imports, 0);
  const result = await ok(h, replaceVectors, args);
  assert.deepEqual(result.completed.map((entry) => entry.nodeId), state.ids);
  assert.deepEqual(h.events.at(-1).input, state.input);
  assert.equal(state.undo, 1);
  assert.equal(state.writes.length, 3);
  h.alterReply = (r) => { r.completed.reverse(); };
  await fails(h, replaceVectors, args, new RegExp("unknown.*" + state.ids.join(".*")));
  assert.equal(state.writes.length, 3);
});
