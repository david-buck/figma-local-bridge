import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openHost, resetDocument } from "./support/batch-host.mjs";

async function fixture(t, options) {
  const h = await openHost(options);
  t.after(() => h.close());
  const dir = await mkdtemp(join(tmpdir(), "batch-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  h.path = join(dir, "circle.svg");
  await writeFile(h.path, '<svg width="24" height="24"><circle cx="12" cy="12" r="12"/></svg>');
  h.batch = (steps, extra) => h.call("figma_run_batch", { ...h.identity, steps, ...extra });
  return h;
}

const content = (reply) => reply.content[0].text;
function parse(reply, error = false) {
  assert.equal(Boolean(reply.isError), error, content(reply).slice(0, 500));
  return JSON.parse(content(reply));
}

function assets(h, length) {
  const files = Array.from({ length }, (_, i) => ({ path: h.path, width: 24, height: 24, x: i * 32, y: 10 }));
  return [
    { id: "art", action: "importSvgFiles", input: { files } },
    { id: "masters", action: "createComponents", input: { nodeIds: { allFrom: "art" },
      names: files.map((_, i) => "Symbol/" + i), descriptions: files.map((_, i) => "Circle " + i) } },
  ];
}

function rename(h, expectedName = "Row") {
  return { id: "rename", action: "renameNodes", input: { renames: [{ nodeId: h.main.id, name: "Settings", expectedName }] } };
}

function overrides(h, item = {}) {
  return { id: "edit", action: "setInstanceProperties", input: { items: [{ nodeId: h.instance.id, expectedComponentId: h.main.id,
    properties: { "Label#1:1": "Transfer", "Show#1:2": false }, ...item }] } };
}

const summary = { detail: "summary" };
test("batch guidance packs 20 instance edits into two steps without changing successful replies", async (t) => {
  const h = await fixture(t, { proxy: true });
  const tool = (await h.list()).tools.find((tool) => tool.name === "figma_run_batch");
  assert.match(tool.description, /group repeated edits in one step when the action supports a list/i);
  const action = "setInstanceProperties";
  const items = Array.from({ length: 20 }, () => overrides(h, { nodeId: h.main.createInstance().id }).input.items[0]);
  const edit = (id, items) => ({ id, action, input: { items } });
  const rejected = await h.batch([edit("edit", items)], summary);
  assert.equal(rejected.isError, true);
  assert.match(content(rejected), /setInstanceProperties.*20 targets.*12 per step/i);
  assert.match(content(rejected), /use 2 steps in the same call/i);
  assert.match(content(rejected), /nothing was written/i);
  assert.equal(h.events.length, 0);
  assert.equal(h.undo, 0);

  const split = [edit("a", items.slice(0, 12)), edit("b", items.slice(12))];
  const reply = await h.batch(split, summary);
  assert.equal(h.events.length, 1);
  assert.equal(h.undo, 1);
  assert.deepEqual(reply.content, [{ type: "text", text: JSON.stringify({
    ok: true, pageId: h.identity.pageId, completed: [
      { id: "a", action, created: 0, mutated: 12, verifiedCount: 12 },
      { id: "b", action, created: 0, mutated: 8, verifiedCount: 8 },
    ], unattempted: [],
  }) }]);
});

test("split advice counts the whole batch, including the new variant set and all extra steps", async (t) => {
  for (const withoutLargeBatch of [false, true]) {
    const h = await fixture(t, { proxy: true, withoutLargeBatch });
    const edit = overrides(h);
    edit.input.items = Array.from({ length: 20 }, (_, i) => ({ ...edit.input.items[0], nodeId: "2:" + i }));
    const variants = { id: "set", action: "combineAsVariants", input: {
      name: "Row", componentIds: Array.from({ length: 12 }, (_, i) => "3:" + i),
    } };
    const reply = await h.batch([edit, variants]);
    assert.equal(reply.isError, true);
    assert.match(content(reply), /3 steps and 33 direct writes/);
    assert.equal(content(reply).includes("same call"), !withoutLargeBatch);
    const others = Array.from({ length: withoutLargeBatch ? 11 : 23 }, (_, i) => ({ ...rename(h), id: "r" + i }));
    const full = await h.batch([...others, edit]);
    assert.match(content(full), /separate calls/i);
    assert.doesNotMatch(content(full), /same call/i);
    assert.equal(h.events.length, 0);
  }
});

test("oversized component creation does not advise a split that changes output references", async (t) => {
  const h = await fixture(t, { proxy: true });
  const result = await h.batch([{ id: "components", action: "createComponents", input: {
    nodeIds: Array.from({ length: 20 }, (_, i) => "2:" + i),
  } }]);
  assert.equal(result.isError, true);
  assert.doesNotMatch(content(result), /same call/i);
  assert.equal(h.events.length, 0);
});

test("bundled proxy converts 60 local assets in order, verifies metadata and retains selected IDs", async (t) => {
  const h = await fixture(t, { proxy: true });
  const tools = (await h.list()).tools;
  const schema = tools.find((tool) => tool.name === "figma_run_batch").inputSchema;
  assert.match(JSON.stringify(schema), /allFrom/);
  const steps = assets(h, 60);
  const r = parse(await h.batch(steps, { ...summary, includeIds: ["masters"] }));
  assert.equal(h.events.length, 1);
  assert.equal(h.undo, 1);
  assert.equal(h.scans, 0);
  assert.equal(h.events[0].input.contextId, undefined);
  const sent = h.events[0].input.steps[0].input.files;
  assert.ok(sent.every((file) => file.svg.startsWith("<svg") && !("path" in file)));
  assert.deepEqual(r.completed.map((step) => step.verifiedCount), [60, 60]);
  assert.equal(r.completed[0].createdNodeIds, undefined);
  const ids = r.completed[1].createdNodeIds;
  assert.equal(new Set(ids).size, 60);
  assert.equal(h.figma.currentPage.children.length, 64);
  assert.ok(JSON.stringify(r).length < 1200);
  const read = parse(await h.call("figma_get_component_keys", { ids }));
  assert.equal(read.count, 60);
  for (const [i, component] of read.components.entries()) {
    assert.equal(component.type, "COMPONENT");
    assert.equal(component.id, ids[i]);
    assert.equal(component.name, "Symbol/" + i);
    assert.equal(component.description, "Circle " + i);
    const n = await h.figma.getNodeByIdAsync(component.id);
    assert.deepEqual([n.x, n.y, n.width, n.height], [i * 32, 10, 24, 24]);
  }
});

test("bulk conversion reaches index 99 and references a linked instance without exposing intermediate IDs", async (t) => {
  const h = await fixture(t);
  const result = parse(await h.batch([...assets(h, 100), {
    id: "place", action: "createComponentInstance", input: { componentId: { from: "masters", index: 99 } },
  }], { ...summary, includeIds: ["place"] }));
  const instance = await h.figma.getNodeByIdAsync(result.completed[2].createdNodeIds[0]);
  assert.equal((await instance.getMainComponentAsync()).name, "Symbol/99");
  assert.equal(result.completed[1].createdNodeIds, undefined);
});

test("batch preflight rejects unsupported groups, stale identity, unsafe files and limits without dispatch", async (t) => {
  const h = await fixture(t, { proxy: true });
  const [art, convert] = assets(h, 2);
  const bad = h.path.replace("circle.svg", "external.svg");
  await writeFile(bad, '<svg><image href="https://example.com/asset" /></svg>');
  const wrong = (input) => ({ ...convert, input: { ...convert.input, ...input } });
  const action = (files) => ({ ...art, input: { files } });
  for (const steps of [
    [{ id: "bad", action: "renameNodes", ...rename(h).input }],
    [convert, art], [art, { ...art, id: "again" }], [art, convert, { ...convert, id: "again" }],
    [art, wrong({ names: ["only one"] })], [art, wrong({ descriptions: ["one"] })],
    [art, wrong({ nodeIds: { allFrom: "art", index: 0 } })],
    [art, convert, { id: "place", action: "createComponentInstance", input: { componentId: { from: "masters", index: 2 } } }],
    [art, convert, overrides(h, { nodeId: { from: "masters" } })],
    [art, { id: "layout", action: "setLayout", input: { nodeId: { from: "art" }, padding: 2 } }, convert],
    [art, convert, { id: "late", action: "setLayout", input: { nodeId: { from: "art" }, padding: 2 } }],
    [art, overrides(h, { properties: {} })], [art, overrides(h, { properties: { key: 1 } })],
    [rename(h), action([{ path: h.path }, { path: bad }])],
    [rename(h), action([{ path: "relative.svg" }])],
    [action([{ path: h.path, svg: "<svg/>" }])], [action([{ path: h.path, parentId: "1:2" }])],
    [action(Array(101).fill({ path: h.path }))],
    [art, wrong({ nodeIds: Array.from({ length: 13 }, (_, i) => "1:" + i), names: undefined, descriptions: undefined })],
    [overrides(h, { properties: Object.fromEntries(Array.from({ length: 7 }, (_, i) => ["field" + i, "x".repeat(10000)])) })],
  ]) {
    const reply = await h.batch(steps, summary);
    assert.equal(reply.isError, true, content(reply).slice(0, 200));
  }
  for (const extra of [{ pageId: "0:2" }, { contextId: randomUUID() }, { includeIds: ["art"] },
    { ...summary, includeIds: ["missing"] }, { ...summary, includeIds: ["art", "art"] }, { detail: "silent" }]) {
    assert.equal((await h.batch([art, convert], extra)).isError, true);
  }
  // Owner accepts screened markup only. This route must never read a supplied path.
  for (const files of [[{ path: h.path, name: "Asset" }], [{ name: "Asset", svg: '<svg><image href="https://example.com/" /></svg>' }]]) {
    const response = await fetch(h.base + "/v1/mcp-command", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "runBatch", input: { ...h.identity, steps: [action(files)] } }) });
    assert.equal(response.status, 400);
    await response.text();
  }
  assert.equal(h.main.name, "Row");
  assert.equal(h.events.length, 0);
});

test("size checks apply to original files as well as metadata and reject before the first edit", async (t) => {
  const h = await fixture(t);
  const payload = "<svg>" + " ".repeat(2 * 1024 * 1024 - 11) + "</svg>";
  await writeFile(h.path, payload);
  const rejected = await h.batch([rename(h), assets(h, 13)[0]], summary);
  assert.equal(rejected.isError, true);
  assert.match(content(rejected), /24 MB/);
  await writeFile(h.path, payload + " ");
  const oversized = await h.batch([rename(h), assets(h, 1)[0]], summary);
  assert.equal(oversized.isError, true);
  assert.match(content(oversized), /at most 2 MB/);
  assert.equal(h.events.length, 0);
  assert.equal(h.main.name, "Row");
});

test("partial conversion and failed SVG cleanup retain exact IDs, stop subsequent writes and avoid compact success", async (t) => {
  const h = await fixture(t);
  h.failConversion = 3;
  const r = parse(await h.batch([...assets(h, 4), rename(h)], summary), true);
  assert.equal(r.completed.length, 1);
  assert.equal(r.completed[0].createdNodeIds.length, 4);
  assert.equal(r.failed.id, "masters");
  assert.equal(r.failed.createdNodeIds.length, 2);
  assert.deepEqual(r.failed.uncertainNodeIds, [r.completed[0].createdNodeIds[2]]);
  assert.deepEqual(r.unattempted, [{ id: "rename", action: "renameNodes" }]);
  assert.equal(h.main.name, "Row");
  resetDocument(h);
  h.keepRemoved = true;
  h.failImport = 2;
  const failed = parse(await h.batch(assets(h, 2), summary), true);
  assert.deepEqual(failed.failed.uncertainNodeIds, [h.figma.currentPage.children.at(-1).id]);
  assert.equal(h.conversions, 0);
  resetDocument(h);
  h.changeDescription = true;
  const mismatch = parse(await h.batch(assets(h, 2), summary), true);
  assert.match(mismatch.failed.error, /readback/);
  assert.equal(mismatch.failed.createdNodeIds.length, 2);
  assert.equal(mismatch.failed.uncertainNodeIds.length, 1);
});

test("existing and newly placed instances keep their exact main, overrides and unrelated sibling", async (t) => {
  const h = await fixture(t);
  const result = parse(await h.batch([rename(h), overrides(h)], summary));
  assert.equal(result.completed[1].verifiedCount, 1);
  assert.equal(h.main.name, "Settings");
  assert.equal(await h.instance.getMainComponentAsync(), h.main);
  assert.equal(h.instance.componentProperties["Label#1:1"].value, "Transfer");
  assert.equal(h.instance.componentProperties["Show#1:2"].value, false);
  assert.equal(h.other.componentProperties["Label#1:1"].value, "Label");
  assert.equal(h.other.componentProperties["Show#1:2"].value, true);
  const placed = parse(await h.batch([{ id: "place", action: "createComponentInstance", input: { componentId: h.main.id } },
    overrides(h, { nodeId: { from: "place" } })]));
  const newId = placed.completed[0].createdNodeIds[0];
  assert.deepEqual(placed.completed[1].mutatedNodeIds, [newId]);
  assert.equal((await h.figma.getNodeByIdAsync(newId)).componentProperties["Label#1:1"].value, "Transfer");
});

test("stale or nonlocal instance targets and mismatched overrides never report success", async (t) => {
  const h = await fixture(t);
  for (const item of [{ expectedComponentId: h.icon.id }, { nodeId: h.icon.id }, { properties: { Label: "Transfer" } },
    { properties: { "Show#1:2": "true" } }, { properties: { "Icon#1:3": "3:1" } }]) {
    const r = parse(await h.batch([overrides(h, item), rename(h)], summary), true);
    assert.equal(r.unattempted[0].id, "rename");
    assert.equal(h.instance.componentProperties["Label#1:1"].value, "Label");
  }
  h.main.remote = true;
  assert.equal((await h.batch([{ id: "new", action: "createComponentInstance", input: {componentId:h.main.id} }])).isError, true);
  h.main.remote = false;
  h.instance.parent = { type: "PAGE", id: "3:1" };
  assert.equal((await h.batch([overrides(h)])).isError, true);
  h.instance.parent = h.figma.currentPage;
  h.instance.setProperties = () => {};
  const lost = parse(await h.batch([overrides(h)], summary), true);
  assert.deepEqual(lost.failed.uncertainNodeIds, [h.instance.id]);
  assert.match(lost.failed.error, /readback/);
  h.instance.setProperties = () => { throw Error("Native failure"); };
  const failed = parse(await h.batch([overrides(h)], summary), true);
  assert.deepEqual(failed.failed.uncertainNodeIds, [h.instance.id]);
});

test("a swap uses a page-local component and a changed main aborts before the next write", async (t) => {
  const h = await fixture(t);
  const alt = h.icon.createInstance();
  const swap = { properties: { "Icon#1:3": h.icon.id } };
  h.instance.componentProperties["Icon#1:3"].value = h.main.id;
  parse(await h.batch([overrides(h, swap)], summary));
  assert.equal(h.instance.componentProperties["Icon#1:3"].value, h.icon.id);
  assert.equal((await h.batch([overrides(h, { properties: { "Icon#1:3": alt.id } })])).isError, true);
  let reads = 0;
  h.instance.getMainComponentAsync = async () => ++reads === 1 ? h.main : h.icon;
  const result = parse(await h.batch([overrides(h), rename(h)], summary), true);
  assert.match(result.failed.error, /changed during preflight/);
  assert.equal(h.instance.componentProperties["Label#1:1"].value, "Label");
  assert.equal(h.main.name, "Row");
});

test("bad plugin results cannot be compacted and undo warnings retain full IDs", async (t) => {
  const h = await fixture(t);
  for (const alter of [
    (r) => { r.completed[1].verifiedCount = 0; },
    (r) => { r.completed[1].mutatedNodeIds = [h.other.id]; },
    (r) => { r.completed.reverse(); },
    (r) => { r.pageId = "0:2"; },
    (r) => { r.completed[1].uncertainNodeIds = [h.instance.id]; },
  ]) {
    resetDocument(h);
    h.alterReply = alter;
    const reply = await h.batch([rename(h), overrides(h)], summary);
    assert.equal(reply.isError, true);
    assert.match(content(reply), /unknown.*inspect page 0:1.*what landed before retrying/i);
    assert.doesNotMatch(content(reply), /nothing was written/i);
  }
  resetDocument(h);
  delete h.alterReply;
  h.figma.commitUndo = () => { throw Error("Undo unavailable"); };
  const result = parse(await h.batch(assets(h, 1), summary));
  assert.match(result.undoWarning, /undo/i);
  assert.equal(result.completed[1].createdNodeIds.length, 1);
});

test("legacy plugins keep v1 batch success and reject v2 before dispatch", async (t) => {
  const h = await fixture(t, { legacy: true, proxy: true });
  for (const [steps, settings] of [[[rename(h)], summary], [assets(h, 1)], [[overrides(h)]]]) {
    const r = await h.batch(steps, settings);
    assert.equal(r.isError, true);
    assert.match(content(r), /ordered-batch-v2/);
  }
  assert.equal(h.events.length, 0);
  const result = parse(await h.batch([rename(h)]));
  assert.deepEqual(result.completed[0], { id: "rename", action: "renameNodes", mutatedNodeIds: [h.main.id], createdNodeIds: [] });
  assert.equal(h.events.length, 1);
});

function renamePair(h, length) {
  return Array.from({ length }, (_, index) => ({
    id: "rename" + index, action: "renameNodes",
    input: { renames: [h.main, h.other].map((node) => ({ nodeId: node.id,
      expectedName: index === 0 ? "Row" : "Row " + index, name: "Row " + (index + 1) })) },
  }));
}

test("24 steps and 48 direct writes complete in one verified proxy dispatch", async (t) => {
  const h = await fixture(t, { proxy: true });
  const steps = renamePair(h, 24);
  const tooManyWrites = structuredClone(steps);
  tooManyWrites.at(-1).input.renames.push({ nodeId: h.icon.id, expectedName: "Icon", name: "New Icon" });
  const overWrites = await h.batch(tooManyWrites);
  assert.equal(overWrites.isError, true);
  assert.match(content(overWrites), /49 direct writes.*48 direct writes.*nothing was written/i);
  const overSteps = await h.batch(renamePair(h, 25));
  assert.equal(overSteps.isError, true);
  assert.match(content(overSteps), /25 steps.*24 steps.*nothing was written/i);
  assert.equal(h.events.length, 0);
  assert.equal(h.undo, 0);
  assert.equal(h.main.name, "Row");
  const r = parse(await h.batch(steps, { ...summary, includeIds: steps.map(({id}) => id) }));
  assert.equal(r.completed.length, 24);
  assert.equal(h.events.length, 1);
  assert.equal(h.undo, 1);
  assert.equal(h.main.name, "Row 24");
  assert.equal(h.other.name, "Row 24");
});

test("larger batches stop before dispatch with an older plugin; original batches still work", async (t) => {
  const h = await fixture(t, { proxy: true, withoutLargeBatch: true });
  for (const steps of [renamePair(h, 13), Array.from({length: 3}, (_, i) => ({
    id: "bulk" + i, action: "renameNodes", input: {renames: Array.from({length: 11}, (_, j) =>
      ({nodeId: `${i + 2}:${j + 1}`, expectedName: "Old", name: "New"}))},
  }))]) {
    const blocked = await h.batch(steps);
    assert.equal(blocked.isError, true);
    assert.match(content(blocked), /ordered-batch-v3.*No command was sent/);
  }
  assert.equal(h.events.length, 0);
  const r = parse(await h.batch(renamePair(h, 12)));
  assert.equal(r.completed.length, 12);
});

test("a linked library instance accepts the same text edit standalone and in a batch without importing", async (t) => {
  const h = await fixture(t, {proxy:true});
  h.main.remote = true;
  h.main.parent = null;
  const standalone = { items: [{ nodeId: h.instance.id, properties: {"Label#1:1":"Before"} }] };
  parse(await h.call("figma_set_instance_properties", standalone));
  assert.equal(h.instance.componentProperties["Label#1:1"].value,"Before");
  const result = parse(await h.batch([overrides(h)],summary));
  assert.equal(result.completed[0].verifiedCount,1);
  assert.equal(h.instance.componentProperties["Label#1:1"].value,"Transfer");
  assert.equal(h.other.componentProperties["Label#1:1"].value,"Label");
  assert.equal(h.instance.main,h.main);
});

const step = (id, action, input) => ({ id, action, input });
const copyStep = nodeId => step("copy","duplicateNode",{nodeId,index:0});
const bindStep = (...bindings) => step("bind","bindVariables",{bindings});
const binding = (nodeId,field="visible") => ({nodeId,field,variableId:"VariableID:1:1"});
test("batch duplicate, move, bind and indexed instance placement resolve references in order", async t => {
  const h = await fixture(t,{proxy:true});
  h.figma.variables = {getVariableByIdAsync:async id => ({id, resolvedType:"BOOLEAN"})};
  const box = {from:"box"}, copy = {from:"copy"};
  const steps = [
    step("box","createFrame",{name:"Box",index:0,parentId:h.figma.currentPage.id}),
    copyStep(h.icon.id),
    step("move","moveResizeReparent",{nodeId:copy,parentId:box,index:0,x:9,width:88}),
    bindStep(binding(copy)),
    step("place","createComponentInstance",{componentId:h.main.id,parentId:box,index:0}),
  ];
  const r = parse(await h.batch(steps));
  const copyId = r.completed[1].createdNodeIds[0];
  const n = await h.figma.getNodeByIdAsync(copyId);
  assert.deepEqual(r.completed[2].mutatedNodeIds,[copyId]);
  assert.deepEqual(r.completed[3].mutatedNodeIds,[copyId]);
  assert.equal(r.completed[3].verifiedCount,1);
  assert.equal(n.boundVariables.visible.id,"VariableID:1:1");
  assert.equal(n.width,88);
  assert.equal(n.x,9);
  assert.equal(n.parent,h.figma.currentPage.children[0]);
  assert.deepEqual(n.parent.children.map(child=>child.id),[r.completed[4].createdNodeIds[0],copyId]);
  assert.equal(h.undo,1);
});

test("batch can source a local main on another page of the same document only", async t => {
  const h = await fixture(t);
  const page = h.figma.currentPage;
  const doc = h.figma.root = {type:"DOCUMENT",id:"0:0"};
  const other = {type:"PAGE",id:"5:1",parent:doc};
  page.parent = doc;
  page.children.splice(page.children.indexOf(h.main),1);
  h.main.parent = other;
  const lookup = h.figma.getNodeByIdAsync;
  h.figma.getNodeByIdAsync = async id => id === h.main.id ? h.main : lookup(id);
  const create = step("place","createComponentInstance",{componentId:h.main.id,parentId:page.id,index:0});
  const opts = {requireExtendedActions:true};
  const out = parse(await h.batch([create,overrides(h,{nodeId:{from:"place"}})],opts));
  const created = await lookup(out.completed[0].createdNodeIds[0]);
  assert.equal(created.main,h.main);
  assert.equal(created.parent,page);
  assert.equal(page.children[0],created);
  assert.equal(created.componentProperties["Label#1:1"].value,"Transfer");
  for (const bad of [copyStep(h.main.id),step("move","moveResizeReparent",{nodeId:h.main.id,x:4}),
    step("into","createFrame",{name:"No",parentId:h.main.id}),
    step("foreign","createFrame",{name:"No",parentId:other.id,index:0}),bindStep(binding(h.main.id))]) {
    assert.equal((await h.batch([bad],opts)).isError,true);
  }
  for (const parent of [null,{type:"DOCUMENT",id:"foreign"}]) {
    other.parent=parent;
    assert.equal((await h.batch([create],opts)).isError,true);
  }
  other.parent=doc;
  h.main.remote=true;
  assert.equal((await h.batch([create],opts)).isError,true);
  assert.equal(h.figma.currentPage,page);
  assert.equal(page.children.length,4);
});

test("binding verification and move failures stop the batch with recovery IDs", async t => {
  const h = await fixture(t);
  const n = h.instance;
  n.setBoundVariable = () => {};
  h.figma.variables = {getVariableByIdAsync:async id => ({id,resolvedType:"BOOLEAN"})};
  const failed = parse(await h.batch([copyStep(h.icon.id),bindStep(binding(n.id)),rename(h)],summary),true);
  assert.equal(failed.completed[0].createdNodeIds.length,1);
  assert.deepEqual(failed.failed.uncertainNodeIds,[n.id]);
  assert.equal(failed.unattempted[0].id,"rename");
  const move = step("move","moveResizeReparent",{nodeId:n.id,index:80,x:1});
  const second = parse(await h.batch([move,rename(h)],summary),true);
  assert.match(second.failed.error,/index/);
  assert.equal(n.x,0);
  assert.equal(h.main.name,"Row");
  h.figma.variables.getVariableByIdAsync = async id => {
    h.figma.currentPage={...h.figma.currentPage,id:"9:1"};
    return {id,resolvedType:"BOOLEAN"};
  };
  const page = parse(await h.batch([bindStep(binding(n.id))]),true);
  assert.match(page.failed.error,/page/);
});

test("new actions enforce old limits, valid references, independent flags and fallback before dispatch", async t => {
  const h = await fixture(t,{proxy:true,omit:["ordered-batch-edits-v1"]});
  const id = h.instance.id;
  for (const [steps,extra] of [[[copyStep(id)]], [[bindStep(binding(id))]], [[step("a","moveResizeReparent",{nodeId:id,x:1})]],
    [[overrides(h)],{requireExtendedActions:true}], [[step("b","createFrame",{name:"Frame",index:0})]]]) {
    assert.match(content(await h.batch(steps,extra)),/ordered-batch-edits-v1.*no command was sent/i);
  }
  assert.equal(h.events.length,0);
  parse(await h.batch([overrides(h)]));
  const newer=await fixture(t,{omit:["layer-index-v1"]});
  assert.match(content(await newer.batch([copyStep(id)])),/layer-index-v1.*no command was sent/i);
  const twelve=Array.from({length:12},(_,i)=>binding("10:"+i));
  for (const steps of [[bindStep(binding(id),binding(id))],[bindStep(binding({from:"future"}))],
    [bindStep(...twelve,binding(id))],[step("a","moveResizeReparent",{nodeId:id})],
    [...Array.from({length:4},(_,i)=>({...bindStep(...twelve),id:"list"+i})),rename(newer)],
    [step("bad","duplicateNode",{nodeId:id,script:"no"})]]) {
    assert.equal((await newer.batch(steps)).isError,true);
  }
  assert.equal(newer.events.length,0);
});
