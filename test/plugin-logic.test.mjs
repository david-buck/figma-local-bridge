import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { vectorHost } from "./support/vector-host.mjs";
import { vectors } from "./support/vector-fixtures.mjs";

async function loadPluginHelpers({ fetchImpl = fetch } = {}) {
  const pluginPath = new URL("../plugin/code.js", import.meta.url);
  const source = await readFile(pluginPath, "utf8");
  const figma = {
    editorType: "figma",
    currentPage: { id: "0:1", name: "Test", selection: [] },
    mixed: Symbol("mixed"),
    showUI() {},
    ui: { postMessage() {}, onmessage: null },
    viewport: { scrollAndZoomIntoView() {} },
    async loadFontAsync() {},
  };
  const context = vm.createContext({
    __html__: "",
    btoa,
    clearInterval,
    fetch: fetchImpl,
    figma,
    setInterval,
    setTimeout,
  });
  vm.runInContext(`${source}\nglobalThis.__pluginTests = { pollQuery, activityForCommand, replaceTextPreservingStyles, visibilityInfo, auditTextOverflow, auditSummary, archiveNodes, createStyledText, composeFrame, canvasLayout, setTextFrame, setTextCase, splitTextBlock, createComponentInstance, applyDesignStyle, copyStyleFromNode, listDesignSystemAssets, executeWithHeartbeat, commitCommandUndo, execute, figma };`, context);
  return context.__pluginTests;
}

function cropResizeFixture(figma, { width = 200, height = 100, pattern = false, failResize = false, failRestore = false } = {}) {
  let fills = [{ type: "IMAGE", imageHash: "approved-image", scaleMode: "CROP", opacity: 0.8, imageTransform: [[1, 0, 0.2], [0, 1, 0.1]] }];
  if (pattern) fills.push({ type: "PATTERN", sourceNodeId: "source" });
  const originalFills = JSON.parse(JSON.stringify(fills));
  const writes = [];
  const node = {
    id: "photo", name: "Photo", type: "RECTANGLE", x: 0, y: 0, width, height, visible: true,
    get fills() { return fills; },
    set fills(_) { throw new Error("Use the async setter for this fill stack"); },
    async setFillsAsync(value) {
      await Promise.resolve();
      if (failRestore && writes.length > 0) throw new Error("Restore rejected");
      fills = JSON.parse(JSON.stringify(value));
      writes.push(fills);
    },
    resize(nextWidth, nextHeight) {
      if (failResize) throw new Error("Resize rejected");
      this.width = nextWidth; this.height = nextHeight;
    },
  };
  configurePage(figma, [node]);
  return { node, writes, originalFills };
}

for (const dimensions of [
  { name: "ordinary image", width: 200, height: 100, nextWidth: 100, nextHeight: 100 },
  { name: "very narrow image", width: 1, height: 100000, nextWidth: 1, nextHeight: 95000 },
  { name: "very tall-aspect change", width: 100000, height: 1, nextWidth: 95000, nextHeight: 1 },
]) {
  test(`aspect-changing resize corrects crop for ${dimensions.name} and preserves pattern fills`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const { node, writes, originalFills } = cropResizeFixture(figma, { ...dimensions, pattern: true });
    const result = await execute("moveResizeReparent", { nodeId: node.id, width: dimensions.nextWidth, height: dimensions.nextHeight });
    assert.equal(node.width, dimensions.nextWidth);
    assert.equal(node.height, dimensions.nextHeight);
    assert.equal(node.fills[0].scaleMode, "FILL");
    assert.equal(node.fills[0].imageTransform, undefined);
    assert.equal(node.fills[0].imageHash, "approved-image");
    assert.equal(node.fills[0].opacity, 0.8);
    assert.deepEqual(node.fills[1], originalFills[1]);
    assert.equal(writes.length, 1);
    assert.equal(result.imageResizeAdjustments[0].reason, "aspect-ratio-changed");
  });
}

for (const input of [{ width: 400, height: 200 }, { x: 50, y: 60 }]) {
  test(`proportional resize or movement keeps custom crop: ${JSON.stringify(input)}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const { node, writes, originalFills } = cropResizeFixture(figma);
    const result = await execute("moveResizeReparent", { nodeId: node.id, ...input });
    assert.deepEqual(node.fills, originalFills);
    assert.equal(writes.length, 0);
    assert.equal(result.imageResizeAdjustments.length, 0);
  });
}

test("resize failure restores custom crop and mixed pattern fills asynchronously", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { node, writes, originalFills } = cropResizeFixture(figma, { pattern: true, failResize: true });
  await assert.rejects(execute("moveResizeReparent", { nodeId: node.id, width: 100 }), /Resize rejected/);
  assert.deepEqual(node.fills, originalFills);
  assert.equal(writes.length, 2);
  assert.equal(node.width, 200);
});

function renameFixture(figma) {
  const frames = [
    { id: "1:1", name: "Old_A_300x250", type: "FRAME" },
    { id: "1:2", name: "Old_B_300x250", type: "FRAME" },
    { id: "1:3", name: "Keep", type: "FRAME" },
  ];
  configurePage(figma, frames);
  return frames;
}

test("renameNodes renames a guarded batch and reports previous names", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frames = renameFixture(figma);
  const result = await execute("renameNodes", { renames: [
    { nodeId: "1:1", name: "  New_A_1080x1080 ", expectedName: "Old_A_300x250" },
    { nodeId: "1:2", name: "New_B_1080x1080" },
    { nodeId: "1:3", name: "Keep", expectedName: "Keep" },
  ] });
  assert.equal(frames[0].name, "New_A_1080x1080");
  assert.equal(frames[1].name, "New_B_1080x1080");
  assert.equal(result.renamedCount, 2);
  assert.equal(result.unchangedCount, 1);
  assert.equal(result.renamed[0].previousName, "Old_A_300x250");
  assert.deepEqual([...result.mutatedNodeIds], ["1:1", "1:2"]);
});

for (const [label, renames, pattern] of [
  ["a stale expectedName", [{ nodeId: "1:1", name: "X", expectedName: "Old_A_300x250" }, { nodeId: "1:2", name: "Y", expectedName: "Someone else's edit" }], /no longer have the expected name/],
  ["a missing node", [{ nodeId: "1:1", name: "X" }, { nodeId: "9:9", name: "Y" }], /9:9 was not found/],
  ["a duplicate node", [{ nodeId: "1:1", name: "X" }, { nodeId: "1:1", name: "Y" }], /more than once/],
  ["a blank name", [{ nodeId: "1:1", name: "X" }, { nodeId: "1:2", name: "   " }], /blank/],
]) {
  test(`renameNodes applies nothing when the batch has ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const frames = renameFixture(figma);
    await assert.rejects(execute("renameNodes", { renames }), pattern);
    assert.deepEqual(frames.map((frame) => frame.name), ["Old_A_300x250", "Old_B_300x250", "Keep"]);
  });
}

test("renameNodes is reported as a mutating command", async () => {
  const { activityForCommand } = await loadPluginHelpers();
  assert.equal(activityForCommand("renameNodes").mutating, true);
});

test("failed crop restoration explicitly requires inspecting the node", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { node } = cropResizeFixture(figma, { failResize: true, failRestore: true });
  await assert.rejects(execute("moveResizeReparent", { nodeId: node.id, width: 100 }), /original crop fill.*could not be restored.*Inspect/);
});

test("poll query is encoded without browser-only URLSearchParams", async () => {
  const helpers = await loadPluginHelpers();
  helpers.figma.currentPage.name = "Brochure frames & copy / Māori";
  helpers.figma.currentPage.selection = [{ id: "1:2" }];
  assert.equal(
    helpers.pollQuery("figma session+1"),
    "?sessionId=figma%20session%2B1&pageId=0%3A1&pageName=Brochure%20frames%20%26%20copy%20%2F%20M%C4%81ori&selectionCount=1",
  );
});

test("plugin activity distinguishes document writes from reads", async () => {
  const { activityForCommand } = await loadPluginHelpers();
  const write = activityForCommand("applyCopyUpdates");
  assert.equal(write.mutating, true);
  assert.equal(write.label, "Apply copy updates");
  const read = activityForCommand("readFrameContent");
  assert.equal(read.mutating, false);
  assert.equal(read.label, "Read frame content");
  assert.equal(activityForCommand("prepareReviewData").mutating, false);
});

for (const replaced of [false, true]) {
  test(`initial heartbeat ${replaced ? "replacement prevents" : "success permits"} a document mutation`, async () => {
    let heartbeats = 0;
    const { executeWithHeartbeat, figma } = await loadPluginHelpers({ fetchImpl: async () => {
      heartbeats++;
      return { status: replaced ? 409 : 204, ok: !replaced, json: async () => ({ error: "This plugin session was replaced by a newer Figma connection." }) };
    } });
    const node = styledText("target", "Keep this copy");
    configurePage(figma, [node]);
    const result = executeWithHeartbeat("session", { name: "moveResizeReparent", input: { nodeId: node.id, x: 500 } });
    if (replaced) {
      await assert.rejects(result, /replaced/);
      assert.equal(node.x, 10);
    } else {
      await result;
      assert.equal(node.x, 500);
    }
    assert.equal(heartbeats, 1);
  });
}

test("packaged review read preserves frame order and audit shape", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frames = ["Left", "Right"].map((name, index) => ({
    id: `1:${index + 1}`,
    name,
    type: "FRAME",
    children: [],
    absoluteBoundingBox: { x: index * 200, y: 0, width: 180, height: 100 },
    findAllWithCriteria() { return []; },
  }));
  configurePage(figma, frames);
  const input = { nodeIds: frames.map((frame) => frame.id), detail: "summary", auditOverflow: true };
  const result = await execute("prepareReviewData", input);
  assert.deepEqual(Array.from(result.content.frames, (frame) => frame.frame.id), input.nodeIds);
  assert.deepEqual(Array.from(result.overflowAudits, (audit) => audit.frame.id), input.nodeIds);
  assert.equal(result.content.frameCount, 2);
  assert.equal(result.overflowAudits.every((audit) => audit.warningCount === 0), true);

  const single = await execute("prepareReviewData", { nodeIds: [frames[0].id], detail: "full", auditOverflow: false });
  assert.equal(single.content.frame.id, frames[0].id);
  assert.equal(single.content.frames, undefined);
  assert.equal(single.overflowAudits.length, 0);
});

function styledText(id, characters, parent) {
  const node = {
    id,
    name: "Combined copy",
    type: "TEXT",
    parent,
    characters,
    visible: true,
    opacity: 1,
    removed: false,
    x: 10,
    y: 20,
    width: 180,
    height: 60,
    textAutoResize: "NONE",
    textTruncation: "DISABLED",
    maxLines: null,
    textCase: "ORIGINAL",
    fontName: { family: "Inter", style: "Regular" },
    absoluteBoundingBox: { x: 10, y: 20, width: 180, height: 60 },
    getStyledTextSegments() {
      return this.characters ? [{ start: 0, end: this.characters.length, characters: this.characters, fontName: this.fontName, fontSize: 16, textCase: this.textCase, fills: [] }] : [];
    },
    insertCharacters(start, value) {
      this.characters = this.characters.slice(0, start) + value + this.characters.slice(start);
    },
    deleteCharacters(start, end) {
      this.characters = this.characters.slice(0, start) + this.characters.slice(end);
    },
    resize(width, height) {
      this.width = width;
      this.height = height;
    },
    clone() {
      const copy = styledText(`${this.id}-clone`, this.characters, this.parent);
      copy.name = this.name;
      copy.x = this.x;
      copy.y = this.y;
      copy.width = this.width;
      copy.height = this.height;
      return copy;
    },
    remove() {
      this.removed = true;
      const index = this.parent?.children?.indexOf(this) ?? -1;
      if (index >= 0) this.parent.children.splice(index, 1);
    },
  };
  return node;
}

function configurePage(figma, children) {
  const page = {
    id: "0:1",
    name: "Test",
    type: "PAGE",
    children,
    selection: [],
    appendChild(node) {
      const previousIndex = node.parent?.children?.indexOf(node) ?? -1;
      if (previousIndex >= 0) node.parent.children.splice(previousIndex, 1);
      node.parent = this;
      this.children.push(node);
    },
    findOne(predicate) {
      const visit = (nodes) => {
        for (const node of nodes) {
          if (predicate(node)) return node;
          const found = node.children ? visit(node.children) : null;
          if (found) return found;
        }
        return null;
      };
      return visit(this.children);
    },
    findAll(predicate) {
      const found = [];
      const visit = (nodes) => {
        for (const node of nodes) {
          if (predicate(node)) found.push(node);
          if (node.children) visit(node.children);
        }
      };
      visit(this.children);
      return found;
    },
  };
  for (const child of children) child.parent = page;
  figma.currentPage = page;
  return page;
}

function mockText(characters) {
  return {
    characters,
    calls: [],
    insertCharacters(start, value, style) {
      this.calls.push({ action: "insert", start, value, style });
      this.characters = this.characters.slice(0, start) + value + this.characters.slice(start);
    },
    deleteCharacters(start, end) {
      this.calls.push({ action: "delete", start, end });
      this.characters = this.characters.slice(0, start) + this.characters.slice(end);
    },
  };
}

test("minimal text replacement preserves unchanged styled ranges", async () => {
  const { replaceTextPreservingStyles } = await loadPluginHelpers();
  const node = mockText("Heading\nOld body copy");
  const result = replaceTextPreservingStyles(node, "Heading\nNew body copy");
  assert.equal(node.characters, "Heading\nNew body copy");
  assert.equal(result.styleStrategy, "minimal-range");
  assert.deepEqual(node.calls.map((call) => call.action), ["delete", "insert"]);
  assert.equal(node.calls[1].style, "BEFORE");
});

test("full replacement seeds new copy from the existing first-character style", async () => {
  const { replaceTextPreservingStyles } = await loadPluginHelpers();
  const node = mockText("Old");
  const result = replaceTextPreservingStyles(node, "Entirely new");
  assert.equal(node.characters, "Entirely new");
  assert.equal(result.styleStrategy, "first-existing-character");
  assert.deepEqual(node.calls.map((call) => call.action), ["insert", "delete"]);
  assert.equal(node.calls[0].style, "AFTER");
});

test("visibility and overflow audit exclude opacity-zero descendants by default", async () => {
  const { visibilityInfo, auditTextOverflow } = await loadPluginHelpers();
  const root = {
    id: "1:1",
    name: "Frame",
    type: "FRAME",
    children: [],
    findAllWithCriteria() {},
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
    parent: { id: "0:1", name: "Page", type: "PAGE" },
  };
  const hiddenParent = { id: "1:2", name: "Hidden", type: "FRAME", visible: true, opacity: 0, children: [], parent: root };
  const hiddenText = { id: "1:3", name: "Old copy", type: "TEXT", visible: true, opacity: 1, characters: "Superseded", parent: hiddenParent };
  root.children.push(hiddenParent);
  hiddenParent.children.push(hiddenText);

  const visibility = visibilityInfo(root, hiddenText);
  assert.equal(visibility.effectiveVisible, false);
  assert.equal(visibility.effectiveOpacity, 0);

  const audit = await auditTextOverflow(root, { includeHidden: false });
  assert.equal(audit.textCount, 0);
  assert.equal(audit.skippedHiddenTextCount, 1);
  assert.equal(audit.warningCount, 0);
});

test("summary audit keeps IDs, copy, bounds, font sizes, and warnings only", async () => {
  const { auditSummary } = await loadPluginHelpers();
  const summary = auditSummary({
    frame: { id: "1:1", name: "Frame", bounds: { x: 0, y: 0, width: 100, height: 100 }, style: { fills: [] } },
    includeHidden: false, textCount: 1, skippedHiddenTextCount: 0, warningCount: 1, visibleWarningCount: 1,
    text: [{ id: "2:1", name: "Body", characters: "Copy", bounds: { x: 10, y: 10, width: 80, height: 20 }, fontSizes: [14], effectiveVisible: true, hierarchy: [{ id: "1:1" }, { id: "2:1" }], requiredSize: { wrappedHeight: 40 }, warnings: [{ code: "VERTICAL_OVERFLOW", message: "Too tall" }] }],
  });
  assert.equal(summary.text[0].copy, "Copy");
  assert.equal(summary.text[0].hierarchy, undefined);
  assert.equal(summary.text[0].requiredSize, undefined);
  assert.equal(summary.text[0].warnings[0].code, "VERTICAL_OVERFLOW");
});

test("archive groups sibling nodes, hides them, and records their replacement", async () => {
  const { archiveNodes, figma } = await loadPluginHelpers();
  const first = { id: "1:1", name: "Old panel", type: "FRAME", visible: true };
  const second = { id: "1:2", name: "Old copy", type: "TEXT", visible: true };
  const replacement = { id: "1:3", name: "Replacement", type: "FRAME", visible: true };
  const page = configurePage(figma, [first, second, replacement]);
  figma.group = (nodes, parent) => {
    const data = new Map();
    const group = { id: "9:1", name: "Group", type: "GROUP", visible: true, parent, children: [...nodes], setPluginData(key, value) { data.set(key, value); }, getPluginData(key) { return data.get(key) ?? ""; } };
    parent.children = parent.children.filter((node) => !nodes.includes(node));
    parent.children.push(group);
    for (const node of nodes) node.parent = group;
    return group;
  };
  const result = archiveNodes({ nodeIds: [first.id, second.id], replacementNodeId: replacement.id, archiveName: "Previous layout — brochure", reason: "Relayout" });
  const group = page.children.find((node) => node.id === "9:1");
  assert.equal(group.visible, false);
  assert.equal(group.name, "Previous layout — brochure");
  assert.equal(group.getPluginData("figma_local_bridge.replacementNodeId"), replacement.id);
  assert.deepEqual(Array.from(result.mutatedNodeIds), [first.id, second.id]);
});

test("styled text loads span fonts and applies range typography in one layer", async () => {
  const { createStyledText, figma } = await loadPluginHelpers();
  const loadedFonts = [];
  figma.loadFontAsync = async (font) => { loadedFonts.push(`${font.family} ${font.style}`); };
  figma.createText = () => ({
    id: "4:1", type: "TEXT", name: "", removed: false, height: 20, calls: [],
    resize(width, height) { this.width = width; this.height = height; },
    setRangeFontName(start, end, value) { this.calls.push({ method: "font", start, end, value }); },
    setRangeFontSize(start, end, value) { this.calls.push({ method: "size", start, end, value }); },
    setRangeTextCase(start, end, value) { this.calls.push({ method: "case", start, end, value }); },
    setRangeLineHeight() {}, setRangeLetterSpacing() {}, setRangeFills() {},
    remove() { this.removed = true; },
  });
  const parent = { appendChild(node) { node.parent = this; } };
  const node = await createStyledText({
    text: "Heading\nBody", name: "Card copy", x: 10, y: 20, width: 180,
    fontFamily: "Inter", fontStyle: "Regular", fontSize: 14, textCase: "original",
    spans: [{ start: 0, end: 7, fontStyle: "Bold", fontSize: 20, textCase: "upper" }],
  }, parent);
  assert.deepEqual(loadedFonts, ["Inter Regular", "Inter Bold"]);
  assert.equal(node.characters, "Heading\nBody");
  assert.equal(node.textCase, "ORIGINAL");
  assert.equal(node.textAutoResize, "HEIGHT");
  assert.deepEqual(node.calls.map((call) => call.method), ["font", "size", "case"]);
  assert.equal(node.calls[2].value, "UPPER");
});

test("component instances are created from verified library keys with requested properties", async () => {
  const { createComponentInstance, figma } = await loadPluginHelpers();
  configurePage(figma, []);
  const component = {
    id: "4:1", key: "library-card", name: "Card", type: "COMPONENT", description: "", remote: true,
    parent: { type: "PAGE" }, componentPropertyDefinitions: { Density: { type: "VARIANT", defaultValue: "Comfortable" } },
    createInstance() {
      return {
        id: "4:2", name: "Card", type: "INSTANCE", x: 0, y: 0, width: 200, height: 100, visible: true, opacity: 1,
        componentProperties: {}, setProperties(values) { this.componentProperties = values; },
      };
    },
  };
  figma.importComponentByKeyAsync = async (key) => {
    assert.equal(key, "library-card");
    return component;
  };
  const result = await createComponentInstance({ componentKey: "library-card", componentProperties: { Density: "Compact" }, name: "Summary", x: 20, y: 30 });
  assert.equal(result.instance.id, "4:2");
  assert.equal(result.instance.name, "Summary");
  assert.equal(result.componentProperties.Density, "Compact");
});

test("named text styles load their font and apply by style ID", async () => {
  const { applyDesignStyle, figma } = await loadPluginHelpers();
  const text = {
    id: "5:1", name: "Heading", type: "TEXT", characters: "Natural case", width: 120, height: 24, visible: true, opacity: 1,
    fontName: { family: "Inter", style: "Regular" }, fontSize: 16, textAutoResize: "WIDTH_AND_HEIGHT",
    getStyledTextSegments() { return [{ fontName: this.fontName }]; },
    async setTextStyleIdAsync(id) { this.appliedStyleId = id; },
  };
  configurePage(figma, [text]);
  const style = { id: "S:1", key: "heading-style", name: "Heading/Large", type: "TEXT", description: "", remote: true, fontName: { family: "Sample Sans", style: "Bold" } };
  figma.getStyleByIdAsync = async () => style;
  let loadedFont;
  figma.loadFontAsync = async (font) => { loadedFont = font; };
  const result = await applyDesignStyle({ targetNodeIds: [text.id], styleId: style.id, aspect: "text" });
  assert.equal(text.appliedStyleId, style.id);
  assert.equal(loadedFont.family, "Sample Sans");
  assert.deepEqual(Array.from(result.mutatedNodeIds), [text.id]);
});

test("compose frame removes the entire new subtree when a later element fails", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const page = configurePage(figma, []);
  let nextId = 1;
  const makeFrame = () => {
    const node = {
      id: `8:${nextId++}`, name: "", type: "FRAME", removed: false, children: [], x: 0, y: 0, width: 100, height: 100, fills: [], strokes: [], opacity: 1, layoutMode: "NONE",
      resize(width, height) { this.width = width; this.height = height; },
      appendChild(child) {
        const prior = child.parent?.children?.indexOf(child) ?? -1;
        if (prior >= 0) child.parent.children.splice(prior, 1);
        child.parent = this;
        this.children.push(child);
      },
      remove() {
        this.removed = true;
        for (const child of [...this.children]) child.remove?.();
        const index = this.parent?.children?.indexOf(this) ?? -1;
        if (index >= 0) this.parent.children.splice(index, 1);
      },
    };
    page.appendChild(node);
    return node;
  };
  figma.createFrame = makeFrame;
  await assert.rejects(() => composeFrame({
    frame: { name: "Replacement", width: 300, height: 400, x: 0, y: 0 },
    elements: [
      { type: "frame", key: "panel", name: "Panel", width: 260, height: 100, x: 20, y: 20, layout: "none", itemSpacing: 0, padding: 0 },
      { type: "text", key: "copy", parentKey: "panel", text: "Short", x: 10, y: 10, fontFamily: "Inter", fontStyle: "Regular", fontSize: 14, spans: [{ start: 0, end: 99 }] },
    ],
    archiveNodeIds: [], audit: false, export: false,
  }), /exceeds text length/);
  assert.equal(page.children.length, 0);
});

test("compose frame builds native panels with direct image fills and audits required image areas", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const section = {
    id: "7:1", name: "Reference board", type: "SECTION", x: 100, y: 100, width: 800, height: 600, visible: true, opacity: 1, children: [],
    appendChild(child) {
      const previousIndex = child.parent?.children?.indexOf(child) ?? -1;
      if (previousIndex >= 0) child.parent.children.splice(previousIndex, 1);
      child.parent = this;
      this.children.push(child);
    },
  };
  const sourceImage = { id: "7:image", name: "Approved image", type: "RECTANGLE", x: 1_000, y: 0, width: 100, height: 100, visible: true, opacity: 1, fills: [{ type: "IMAGE", imageHash: "hash-1", scaleMode: "FILL" }], strokes: [], children: [] };
  const page = configurePage(figma, [section, sourceImage]);
  let nextId = 2;
  figma.createFrame = () => {
    const node = {
      id: `7:${nextId++}`, name: "", type: "FRAME", x: 0, y: 0, width: 100, height: 100, visible: true, opacity: 1, fills: [], strokes: [], children: [], removed: false, layoutMode: "NONE",
      resize(width, height) { this.width = width; this.height = height; },
      appendChild(child) {
        const previousIndex = child.parent?.children?.indexOf(child) ?? -1;
        if (previousIndex >= 0) child.parent.children.splice(previousIndex, 1);
        child.parent = this;
        this.children.push(child);
      },
      remove() { this.removed = true; const index = this.parent?.children?.indexOf(this) ?? -1; if (index >= 0) this.parent.children.splice(index, 1); },
    };
    page.appendChild(node);
    return node;
  };
  figma.createRectangle = () => {
    const node = {
      id: `7:${nextId++}`, name: "", type: "RECTANGLE", x: 0, y: 0, width: 100, height: 100, visible: true, opacity: 1, fills: [], strokes: [], children: [], removed: false,
      resize(width, height) { this.width = width; this.height = height; },
      remove() { this.removed = true; const index = this.parent?.children?.indexOf(this) ?? -1; if (index >= 0) this.parent.children.splice(index, 1); },
    };
    page.appendChild(node);
    return node;
  };
  const progress = [];
  const result = await composeFrame({
    frame: { name: "Native board", parentId: section.id, width: 500, height: 400, x: 20, y: 30, layout: "vertical", itemSpacing: 16, padding: 24 },
    elements: [
      { type: "frame", key: "panel", name: "Panel", width: 452, height: 100, x: 0, y: 0, layout: "none", itemSpacing: 0, padding: 0 },
      { type: "rectangle", key: "photo", parentKey: "panel", name: "Photo", width: 200, height: 80, x: 0, y: 0, imageSourceNodeId: sourceImage.id, imageScaleMode: "FIT", imageRequired: true },
      { type: "rectangle", key: "missing-photo", parentKey: "panel", name: "Missing photo", width: 200, height: 80, x: 220, y: 0, imageRequired: true },
    ],
    archiveNodeIds: [], collisionPolicy: "reject", audit: false, export: false,
  }, async (update) => { progress.push(update); });
  assert.equal(result.ok, true);
  assert.equal(result.frame.parent.id, section.id);
  assert.equal(section.children[0].layoutMode, "VERTICAL");
  assert.equal(section.children[0].itemSpacing, 16);
  assert.equal(section.children[0].paddingTop, 24);
  assert.equal(result.elements[0].type, "FRAME");
  assert.equal(result.placement.clear, true);
  const photo = section.children[0].children[0].children[0];
  assert.equal(photo.fills[0].imageHash, "hash-1");
  assert.equal(photo.fills[0].scaleMode, "FIT");
  assert.equal(result.imageAudit.requiredCount, 2);
  assert.equal(result.imageAudit.filledCount, 1);
  assert.equal(result.imageAudit.warningCount, 1);
  assert.equal(result.verificationComplete, false);
  assert.deepEqual(progress.map((update) => update.phase), ["preflight", "root", "elements", "elements", "elements", "image-audit", "complete"]);
});

test("canvas layout reports sections, occupied bounds, and proposed sibling collisions", async () => {
  const { canvasLayout, figma } = await loadPluginHelpers();
  const sectionChild = { id: "3:1", name: "Reference panel", type: "FRAME", x: 20, y: 30, width: 200, height: 120, visible: true, opacity: 1, children: [] };
  const section = { id: "2:1", name: "References", type: "SECTION", x: 0, y: 0, width: 400, height: 300, visible: true, opacity: 1, children: [sectionChild] };
  const frame = { id: "2:2", name: "Existing board", type: "FRAME", x: 500, y: 0, width: 100, height: 100, visible: true, opacity: 1, children: [] };
  const page = configurePage(figma, [section, frame]);
  sectionChild.parent = section;
  const result = canvasLayout({ proposed: { x: 350, y: 0, width: 200, height: 100 }, ignoreNodeIds: [], includeHidden: false, limit: 250 });
  assert.equal(result.contentBounds.x, 0);
  assert.equal(result.contentBounds.y, 0);
  assert.equal(result.contentBounds.width, 600);
  assert.equal(result.contentBounds.height, 300);
  assert.equal(result.sections[0].id, section.id);
  assert.equal(result.sections[0].artboards[0].id, sectionChild.id);
  assert.equal(result.parent.id, page.id);
  assert.equal(result.collision.clear, false);
  assert.equal(result.collision.overlapCount, 2);
});

test("native section creation rejects accidental overlap", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const occupied = { id: "2:1", name: "Occupied", type: "FRAME", x: 0, y: 0, width: 200, height: 200, visible: true, opacity: 1, children: [] };
  const page = configurePage(figma, [occupied]);
  let nextId = 2;
  figma.createSection = () => {
    const section = {
      id: `2:${nextId++}`, name: "", type: "SECTION", x: 0, y: 0, width: 100, height: 100, visible: true, opacity: 1, fills: [], children: [], removed: false,
      resize(width, height) { this.width = width; this.height = height; },
      remove() { this.removed = true; const index = page.children.indexOf(this); if (index >= 0) page.children.splice(index, 1); },
    };
    page.appendChild(section);
    return section;
  };
  const created = await execute("createSection", { name: "References", x: 300, y: 0, width: 400, height: 300, collisionPolicy: "reject" });
  assert.equal(created.section.type, "SECTION");
  await assert.rejects(() => execute("createSection", { name: "Overlapping", x: 100, y: 50, width: 300, height: 200, collisionPolicy: "reject" }), /would overlap/);
  assert.equal(page.children.filter((node) => node.type === "SECTION").length, 1);
});

test("text-frame utility changes sizing without replacing copy", async () => {
  const { setTextFrame, figma } = await loadPluginHelpers();
  const node = styledText("2:1", "Copy stays intact", null);
  configurePage(figma, [node]);
  const result = await setTextFrame({ nodeId: node.id, width: 240, autoResize: "height", truncate: false, maxLines: null });
  assert.equal(node.characters, "Copy stays intact");
  assert.equal(result.after.width, 240);
  assert.equal(result.after.textAutoResize, "HEIGHT");
  assert.equal(result.after.textTruncation, "DISABLED");
});

test("typographic case changes presentation without rewriting stored copy", async () => {
  const { setTextCase, figma } = await loadPluginHelpers();
  const node = styledText("2:2", "Quarterly outlook", null);
  configurePage(figma, [node]);
  const result = await setTextCase({ nodeId: node.id, textCase: "upper", expectedText: "Quarterly outlook" });
  assert.equal(node.characters, "Quarterly outlook");
  assert.equal(node.textCase, "UPPER");
  assert.equal(result.before.textCase, "ORIGINAL");
  assert.equal(result.after.textCase, "UPPER");
});

test("split utility preserves copy in separate heading and body layers", async () => {
  const { splitTextBlock, figma } = await loadPluginHelpers();
  const parent = {
    id: "1:1",
    name: "Container",
    type: "FRAME",
    layoutMode: "NONE",
    children: [],
    insertChild(index, child) {
      const previousIndex = child.parent?.children?.indexOf(child) ?? -1;
      if (previousIndex >= 0) child.parent.children.splice(previousIndex, 1);
      child.parent = this;
      this.children.splice(index, 0, child);
    },
  };
  const source = styledText("2:1", "Heading\nBody copy", parent);
  parent.children.push(source);
  configurePage(figma, [parent]);
  const result = await splitTextBlock({ nodeId: source.id, splitAt: 8, trimBoundary: true, gap: 12, autoResize: "height" });
  assert.equal(source.characters, "Heading");
  assert.equal(parent.children[1].characters, "Body copy");
  assert.deepEqual(Array.from(result.mutatedNodeIds), [source.id]);
  assert.deepEqual(Array.from(result.createdNodeIds), [`${source.id}-clone`]);
  assert.equal(parent.children[1].y, source.y + source.height + 12);
});


test("asset discovery loads document components using supported APIs and preserves page usage", async () => {
  const { listDesignSystemAssets, figma } = await loadPluginHelpers();
  const local = { id: "c", type: "COMPONENT", name: "Local", remote: false };
  const remote = { id: "r", type: "COMPONENT", name: "Remote", remote: true };
  const set = { id: "s", type: "COMPONENT_SET", name: "Set", remote: false };
  const style = { id: "style", type: "PAINT", name: "Paint" };
  configurePage(figma, [{ type: "INSTANCE", getMainComponentAsync: async () => remote, fillStyleId: style.id }, { type: "INSTANCE", getMainComponentAsync: async () => remote }]);
  const currentPage = figma.currentPage;
  const otherPage = configurePage(figma, [local, remote, set]);
  figma.currentPage = currentPage;
  let loaded = false;
  figma.loadAllPagesAsync = async () => { loaded = true; };
  figma.root = { findAllWithCriteria({ types }) { assert.equal(loaded, true); return [currentPage, otherPage].flatMap((page) => page.findAll((node) => types.includes(node.type))); } };
  for (const kind of ["Paint", "Text", "Effect", "Grid"]) figma[`getLocal${kind}StylesAsync`] = async () => kind === "Paint" ? [style] : [];
  figma.variables = { getLocalVariablesAsync: async () => [{ id: "v", name: "Token" }], getLocalVariableCollectionsAsync: async () => [{ id: "vc", variableIds: ["v"] }] };
  figma.getNodeByIdAsync = async () => remote;
  figma.getStyleByIdAsync = async () => style;
  figma.teamLibrary = { getAvailableLibraryVariableCollectionsAsync: async () => { throw new Error("unavailable"); } };
  const result = await listDesignSystemAssets({ scanLimit: 10, limit: 10, includeLinkedLibraries: true });
  assert.deepEqual(Array.from(result.components.local, (node) => node.id), ["c"]);
  assert.deepEqual(Array.from(result.components.localSets, (node) => node.id), ["s"]);
  assert.equal(result.components.used[0].usageCount, 2);
  assert.equal(result.styles.used[0].usageCount, 1);
  assert.equal(result.variables.local[0].id, "v");
  assert.match(result.warning, /unavailable/);
  const limited = await listDesignSystemAssets({ scanLimit: 1, limit: 1 });
  assert.equal(limited.components.used[0].usageCount, 1);
  assert.equal(limited.scan.truncated, true);
  configurePage(figma, []);
  figma.root.findAllWithCriteria = () => [];
  const empty = await listDesignSystemAssets({ scanLimit: 10, limit: 10 });
  assert.equal(empty.components.local.length, 0);
  assert.equal(empty.components.used.length, 0);
});

for (const failure of ["parent", "properties", "result"]) {
  test(`failed component instance ${failure} removes only the new instance`, async () => {
    const { createComponentInstance, figma } = await loadPluginHelpers();
    const source = { id: "source", name: "Source", type: "COMPONENT" };
    const unrelated = { id: "other", type: "FRAME" };
    const page = configurePage(figma, [source, unrelated]);
    let instance;
    source.createInstance = () => {
      instance = { id: "new", type: "INSTANCE", name: "New", remove() { this.removed = true; this.parent.children.splice(this.parent.children.indexOf(this), 1); }, setProperties() { if (failure === "properties") throw new Error("properties failed"); } };
      page.appendChild(instance);
      if (failure === "result") Object.defineProperty(instance, "componentProperties", { get() { throw new Error("result failed"); } });
      return instance;
    };
    figma.getNodeByIdAsync = async () => source;
    await assert.rejects(createComponentInstance({ componentId: source.id, parentId: failure === "parent" ? "missing" : undefined, x: 1, y: 2, componentProperties: { Variant: "invalid" } }));
    if (failure === "parent") assert.equal(instance, undefined);
    else assert.equal(instance.removed, true);
    assert.deepEqual(page.children, [source, unrelated]);
  });
}

function compositionFixture(figma, failure) {
  const page = configurePage(figma, []);
  page.insertChild = function(index, child) { this.appendChild(child); this.children.splice(this.children.indexOf(child), 1); this.children.splice(index, 0, child); };
  let next = 0;
  function make(type = "FRAME") {
    const node = { id: `compose:${next++}`, name: type, type, visible: true, removed: false, x: 12, y: 24, width: 100, height: 100, relativeTransform: [[0, -1, 12], [1, 0, 24]], children: [], fills: [], strokes: [], opacity: 1, layoutMode: "NONE",
      resize(width, height) { this.width = width; this.height = height; },
      appendChild: page.appendChild,
      remove() { this.removed = true; for (const child of [...this.children]) child.remove(); const at = this.parent.children.indexOf(this); if (at >= 0) this.parent.children.splice(at, 1); },
      setPluginData(key, value) { if (failure === "metadata") throw new Error("metadata failed"); (this.data ??= {})[key] = value; },
      async exportAsync() { if (failure === "export") throw new Error("export failed"); return new Uint8Array([1]); },
    };
    page.appendChild(node);
    return node;
  }
  const leading = make(), first = make(), sibling = make(), second = make(), trailing = make();
  const originalOrder = [leading, first, sibling, second, trailing];
  second.visible = false;
  figma.createFrame = () => { const root = make(); root.findAllWithCriteria = () => []; if (failure === "audit") { let reads = 0; Object.defineProperty(root, "absoluteBoundingBox", { get() { if (++reads > 1) throw new Error("audit failed"); return null; } }); } return root; };
  figma.group = (nodes, parent) => {
    const index = parent.children.indexOf(nodes[0]);
    const group = make("GROUP");
    parent.insertChild(index, group);
    for (const node of nodes) { group.appendChild(node); node.x = 0; node.y = 0; node.relativeTransform = [[1, 0, 0], [0, 1, 0]]; }
    if (failure === "group") throw new Error("group failed");
    return group;
  };
  return { page, first, second, sibling, originalOrder, input: { frame: { name: "Replacement", x: 300, y: 300, width: 100, height: 100 }, elements: [], archiveNodeIds: [first.id, second.id], archiveName: "Archive", archiveReason: "Test", audit: failure === "audit", export: failure === "export" } };
}

for (const failure of ["export", "audit", "metadata", "group"]) {
  test(`composition restores originals after ${failure} failure`, async () => {
    const { composeFrame, figma } = await loadPluginHelpers();
    const { page, first, second, originalOrder, input } = compositionFixture(figma, failure);
    await assert.rejects(composeFrame(input), new RegExp(`${failure} failed`));
    assert.deepEqual(page.children.map((node) => node.id), originalOrder.map((node) => node.id));
    for (const node of [first, second]) {
      assert.equal(node.parent, page);
      assert.equal(node.removed, false);

      assert.deepEqual(JSON.parse(JSON.stringify(node.relativeTransform)), [[0, -1, 12], [1, 0, 24]]);
    }
    assert.equal(first.visible, true);
    assert.equal(second.visible, false);
  });
}

test("composition checks final auto-layout bounds before archiving", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const { page, sibling, originalOrder, input } = compositionFixture(figma);
  Object.assign(sibling, { x: 450, y: 300 });
  const makeFrame = figma.createFrame;
  figma.createFrame = () => {
    const frame = makeFrame();
    Object.defineProperty(frame, "absoluteBoundingBox", { get() {
      return { x: this.x, y: this.y, width: this.children.length ? 250 : this.width, height: this.height };
    } });
    return frame;
  };
  Object.assign(input.frame, { layout: "horizontal", primaryAxisSizing: "HUG" });
  input.elements = [{ type: "frame", key: "child", name: "Child", width: 250, height: 50, x: 0, y: 0, layout: "none", itemSpacing: 0, padding: 0 }];
  await assert.rejects(composeFrame(input), /would overlap 1/);
  assert.deepEqual(page.children.map((node) => node.id), originalOrder.map((node) => node.id));
  const allowed = await composeFrame({ ...input, collisionPolicy: "report" });
  assert.equal(allowed.placement.overlapCount, 1);
});

test("composition archives originals only after verification and preserves replacement metadata", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const { page, first, second, input } = compositionFixture(figma);
  const result = await composeFrame(input);
  const archive = page.children.find((node) => node.type === "GROUP");
  assert.equal(archive.visible, false);
  assert.deepEqual(archive.children, [first, second]);
  assert.equal(result.archived.replacementNodeId, result.frame.id);
  assert.equal(archive.data["figma_local_bridge.replacementNodeId"], result.frame.id);
  assert.equal(page.children.find((node) => node.id === result.frame.id).removed, false);
});

test("composition preserves originals when a required image area is empty", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const { page, first, second, input } = compositionFixture(figma);
  input.elements = [{ type: "frame", key: "photo", name: "Required photo", width: 80, height: 80, x: 0, y: 0, layout: "none", itemSpacing: 0, padding: 0, imageRequired: true }];
  const result = await composeFrame(input);
  assert.equal(result.verificationComplete, false);
  assert.equal(result.imageAudit.warningCount, 1);
  assert.deepEqual(Array.from(result.archiveSkipped.nodeIds), [first.id, second.id]);
  assert.equal(page.children.some((node) => node.type === "GROUP"), false);
  assert.equal(first.parent, page);
  assert.equal(second.parent, page);
});

for (const hiddenBy of ["paint-visible", "paint-opacity", "node-opacity", "ancestor-opacity", "root-opacity", "page-visible", "none"]) {
  test(`required image audit handles ${hiddenBy} before archiving`, async () => {
    const { composeFrame, figma } = await loadPluginHelpers();
    const { page, first, second, input } = compositionFixture(figma);
    first.fills = [{ type: "IMAGE", imageHash: "approved", scaleMode: "FILL",
      ...(hiddenBy === "paint-visible" ? { visible: false } : {}),
      ...(hiddenBy === "paint-opacity" ? { opacity: 0 } : {}),
    }];
    if (hiddenBy === "root-opacity") input.frame.opacity = 0;
    if (hiddenBy === "page-visible") page.visible = false;
    input.elements = [
      { type: "frame", key: "panel", name: "Panel", width: 90, height: 90, x: 0, y: 0, layout: "none", opacity: hiddenBy === "ancestor-opacity" ? 0 : 1 },
      { type: "frame", key: "photo", parentKey: "panel", name: "Photo", width: 80, height: 80, x: 0, y: 0, layout: "none", imageSourceNodeId: first.id, imageRequired: true, opacity: hiddenBy === "node-opacity" ? 0 : 1 },
    ];
    const result = await composeFrame(input);
    const visible = hiddenBy === "none";
    assert.equal(result.verificationComplete, visible);
    assert.equal(result.imageAudit.warningCount, visible ? 0 : 1);
    assert.equal(Boolean(result.archived), visible);
    if (!visible) {
      assert.equal(first.parent, page);
      assert.equal(second.parent, page);
      assert.equal(first.visible, true);
      assert.deepEqual(Array.from(result.archiveSkipped.nodeIds), [first.id, second.id]);
    }
  });
}

for (const mode of ["inherited-changed", "inherited-proportional", "explicit-crop", "explicit-transform"]) {
  test(`composition and direct image copy handle ${mode} crop`, async () => {
    const { composeFrame, execute, figma } = await loadPluginHelpers();
    const { first, sibling, input, page } = compositionFixture(figma);
    const crop = [[1, 0, 0.2], [0, 1, 0.1]];
    first.width = 200; first.height = 100;
    first.fills = [{ type: "IMAGE", imageHash: "approved", scaleMode: "CROP", imageTransform: crop }];
    const width = mode === "inherited-proportional" ? 100 : 80;
    const height = mode === "inherited-proportional" ? 50 : 80;
    sibling.width = width; sibling.height = height;
    const scaleMode = mode === "explicit-crop" ? "CROP" : undefined;
    const imageTransform = mode === "explicit-transform" ? [[0.8, 0, 0], [0, 0.8, 0]] : undefined;
    const copied = await execute("copyImageFill", { sourceNodeId: first.id, targetNodeId: sibling.id, scaleMode, imageTransform });
    const adjusted = mode === "inherited-changed";
    assert.equal(copied.image.scaleMode, adjusted ? "FILL" : "CROP");
    assert.equal(Boolean(copied.image.adjustment), adjusted);
    assert.equal(JSON.stringify(sibling.fills[0].imageTransform), JSON.stringify(adjusted ? undefined : imageTransform ?? crop));
    input.elements = [{ type: "frame", key: "photo", name: "Photo", width, height, x: 0, y: 0, layout: "none", imageSourceNodeId: first.id, imageScaleMode: scaleMode, imageTransform }];
    const result = await composeFrame(input);
    const root = page.children.find((node) => node.id === result.frame.id);
    assert.equal(root.children[0].fills[0].scaleMode, adjusted ? "FILL" : "CROP");
    assert.equal(JSON.stringify(root.children[0].fills[0].imageTransform), JSON.stringify(adjusted ? undefined : imageTransform ?? crop));
    assert.equal(result.imageFillAdjustments.length, adjusted ? 1 : 0);
    assert.equal(result.verificationComplete, true);
  });
}

test("a final progress connection failure preserves the committed layout and archive", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const { page, first, second, input } = compositionFixture(figma);
  const result = await composeFrame(input, async ({ phase }) => {
    if (phase === "complete") { const error = new Error("Session replaced"); error.status = 409; throw error; }
  });
  const replacement = page.children.find((node) => node.id === result.frame.id);
  const archive = page.children.find((node) => node.type === "GROUP");
  assert.equal(replacement.removed, false);
  assert.equal(archive.visible, false);
  assert.deepEqual(archive.children, [first, second]);
  assert.equal(archive.data["figma_local_bridge.replacementNodeId"], replacement.id);
});


for (const failure of ["target", "style", "font"]) {
  test(`named style preflights ${failure} failures before any mutation`, async () => {
    const { applyDesignStyle, figma } = await loadPluginHelpers();
    let writes = 0;
    const first = styledText("first", "Text");
    const second = failure === "target" ? { id: "second", type: "FRAME" } : styledText("second", "Text");
    first.setTextStyleIdAsync = second.setTextStyleIdAsync = async () => { writes++; };
    configurePage(figma, [first, second]);
    figma.getStyleByIdAsync = async () => ({ id: "style", type: failure === "style" ? "PAINT" : "TEXT", fontName: { family: "Source", style: "Regular" } });
    let loads = 0;
    figma.loadFontAsync = async () => { if (failure === "font" && ++loads > 1) throw new Error("font failed"); };
    await assert.rejects(applyDesignStyle({ targetNodeIds: [first.id, second.id], styleId: "style", aspect: "text" }));
    assert.equal(writes, 0);
  });
}

test("named paint style rejects incompatible style type without writes", async () => {
  const { applyDesignStyle, figma } = await loadPluginHelpers();
  let writes = 0;
  configurePage(figma, [{ id: "target", type: "RECTANGLE", setFillStyleIdAsync: async () => { writes++; } }]);
  figma.getStyleByIdAsync = async () => ({ id: "style", type: "EFFECT" });
  await assert.rejects(applyDesignStyle({ targetNodeIds: ["target"], styleId: "style", aspect: "fill" }));
  assert.equal(writes, 0);
});

for (const operation of ["named", "copy"]) {
  test(`${operation} style setter failure reports exact partial target status`, async () => {
    const { applyDesignStyle, copyStyleFromNode, figma } = await loadPluginHelpers();
    const writes = [];
    const source = { id: "source", type: "RECTANGLE", fills: [] };
    const targets = ["a", "b", "c"].map((id) => {
      const node = { id, type: "RECTANGLE" };
      const set = () => { writes.push(id); if (id === "b") throw new Error("raw private failure details"); };
      node.setFillStyleIdAsync = async () => set();
      Object.defineProperty(node, "fills", { get: () => [], set });
      return node;
    });
    configurePage(figma, [source, ...targets]);
    figma.getStyleByIdAsync = async () => ({ id: "style", type: "PAINT" });
    const result = operation === "named"
      ? await applyDesignStyle({ targetNodeIds: targets.map((n) => n.id), styleId: "style", aspect: "fill" })
      : await copyStyleFromNode({ sourceNodeId: source.id, targetNodeIds: targets.map((n) => n.id), aspects: ["fills"] });
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.deepEqual(Array.from(result.completedNodeIds), ["a"]);
    assert.deepEqual(Array.from(result.potentiallyMutatedNodeIds), ["b"]);
    assert.deepEqual(Array.from(result.unattemptedNodeIds), ["c"]);
    assert.deepEqual(writes, ["a", "b"]);
    assert.doesNotMatch(result.error, /private/);
  });
}

for (const failure of ["target", "font"]) {
  test(`copy style preflights all visual and typography ${failure} requirements`, async () => {
    const { copyStyleFromNode, figma } = await loadPluginHelpers();
    const source = styledText("source", "Source"), first = styledText("first", "Text");
    const second = failure === "target" ? { id: "second", type: "FRAME" } : styledText("second", "Text");
    source.fills = [{ type: "SOLID" }];
    let writes = 0;
    for (const target of [first, second]) Object.defineProperty(target, "fills", { get: () => [], set() { writes++; } });
    second.fontName = { family: "Unavailable", style: "Regular" };
    configurePage(figma, [source, first, second]);
    figma.loadFontAsync = async (font) => { if (failure === "font" && font.family === "Unavailable") throw new Error("font failed"); };
    await assert.rejects(copyStyleFromNode({ sourceNodeId: source.id, targetNodeIds: [first.id, second.id], aspects: ["fills", "typography"], textSource: "first-span" }));
    assert.equal(writes, 0);
  });
}


test("copy style supports first-span mixed typography and visual aspects", async () => {
  const { copyStyleFromNode, figma } = await loadPluginHelpers();
  const source = styledText("source", "Mixed"), target = styledText("target", "Unchanged copy");
  source.fontName = figma.mixed;
  source.fills = figma.mixed;
  source.effects = [{ type: "LAYER_BLUR", radius: 4, visible: true }];
  target.effects = [];
  target.fills = [];
  source.getStyledTextSegments = () => [{ fontName: { family: "Source", style: "Bold" }, fontSize: 20, textCase: "UPPER", lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PIXELS", value: 0 }, fills: [] }];
  const loaded = [];
  figma.loadFontAsync = async (font) => { loaded.push(font.family); };
  configurePage(figma, [source, target]);
  const result = await copyStyleFromNode({ sourceNodeId: source.id, targetNodeIds: [target.id], aspects: ["fills", "effects", "typography", "corners"], textSource: "first-span" });
  assert.deepEqual(Array.from(result.mutatedNodeIds), [target.id]);
  assert.equal(result.partial, undefined);
  assert.equal(target.characters, "Unchanged copy");
  assert.equal(target.fontName.family, "Source");
  assert.equal(target.effects[0].radius, 4);
  assert.deepEqual(loaded, ["Source", "Inter"]);
});

for (const operation of ["named", "copy"]) {
  test(`${operation} style reports completed writes when viewport preparation fails`, async () => {
    const { applyDesignStyle, copyStyleFromNode, figma } = await loadPluginHelpers();
    const source = { id: "source", type: "RECTANGLE", fills: [] };
    const target = { id: "target", type: "RECTANGLE", fills: [], setFillStyleIdAsync: async () => {} };
    configurePage(figma, [source, target]);
    figma.getStyleByIdAsync = async () => ({ id: "style", type: "PAINT" });
    figma.viewport.scrollAndZoomIntoView = () => { throw new Error("viewport failed"); };
    const result = operation === "named"
      ? await applyDesignStyle({ targetNodeIds: [target.id], styleId: "style", aspect: "fill" })
      : await copyStyleFromNode({ sourceNodeId: source.id, targetNodeIds: [target.id], aspects: ["fills"] });
    assert.equal(result.partial, true);
    assert.deepEqual(Array.from(result.completedNodeIds), [target.id]);
    assert.equal(result.potentiallyMutatedNodeIds.length, 0);
    assert.equal(result.unattemptedNodeIds.length, 0);
  });
}

// ---------------------------------------------------------------------------
// Design-system tools: variables, bindings, styles, components, pages, layout
// ---------------------------------------------------------------------------

const plain = (value) => JSON.parse(JSON.stringify(value));

function variablesFixture(figma, { failSetValueAt } = {}) {
  const state = { collections: [], variables: [], nextId: 1, setValueCalls: 0 };
  const makeVariable = (name, collection, type) => {
    const variable = {
      id: `VariableID:1:${state.nextId++}`, name, resolvedType: type, variableCollectionId: collection.id,
      valuesByMode: {}, scopes: ["ALL_SCOPES"], description: "", removed: false,
      setValueForMode(modeId, value) {
        state.setValueCalls += 1;
        if (failSetValueAt && state.setValueCalls === failSetValueAt) throw new Error("setValueForMode rejected");
        this.valuesByMode[modeId] = value;
      },
      remove() { this.removed = true; state.variables.splice(state.variables.indexOf(this), 1); },
    };
    collection.variableIds.push(variable.id);
    state.variables.push(variable);
    return variable;
  };
  const makeCollection = (name) => {
    const collection = {
      id: `VariableCollectionId:1:${state.nextId++}`, name, modes: [{ modeId: "mode-default", name: "Mode 1" }], defaultModeId: "mode-default", variableIds: [], removed: false,
      renameMode(modeId, modeName) { this.modes.find((mode) => mode.modeId === modeId).name = modeName; },
      addMode(modeName) { const modeId = `mode-${state.nextId++}`; this.modes.push({ modeId, name: modeName }); return modeId; },
      removeMode(modeId) { this.modes = this.modes.filter((mode) => mode.modeId !== modeId); },
      remove() { this.removed = true; state.collections.splice(state.collections.indexOf(this), 1); for (const variable of [...state.variables]) if (variable.variableCollectionId === this.id) variable.remove(); },
    };
    state.collections.push(collection);
    return collection;
  };
  state.makeCollection = makeCollection;
  state.makeVariable = makeVariable;
  figma.variables = {
    async getLocalVariableCollectionsAsync() { return state.collections; },
    async getLocalVariablesAsync() { return state.variables; },
    async getVariableByIdAsync(id) { return state.variables.find((variable) => variable.id === id) ?? null; },
    createVariableCollection: makeCollection,
    createVariable: makeVariable,
    createVariableAlias(variable) { return { type: "VARIABLE_ALIAS", id: variable.id }; },
    setBoundVariableForPaint(paint, field, variable) { return { ...paint, boundVariables: { [field]: { type: "VARIABLE_ALIAS", id: variable.id } } }; },
  };
  return state;
}

test("design-system commands are reported as mutating", async () => {
  const { activityForCommand } = await loadPluginHelpers();
  for (const name of ["createVariables", "bindVariables", "createTextStyles", "createEffectStyles", "createPaintStyles", "applyStyles", "createComponents", "combineAsVariants", "componentProperties", "createPage", "setLayout", "setDescription"]) {
    assert.equal(activityForCommand(name).mutating, true, name);
  }
});

test("createVariables builds modes, every type, forward aliases and cross-collection aliases", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const primitives = state.makeCollection("Primitives");
  const blue = state.makeVariable("blue/600", primitives, "COLOR");
  blue.setValueForMode("mode-default", { r: 0, g: 0, b: 1, a: 1 });
  state.setValueCalls = 0;
  const result = plain(await execute("createVariables", {
    collectionName: "Semantic",
    modes: ["Light", "Dark"],
    variables: [
      { name: "color/action", type: "COLOR", values: { Light: { alias: "blue/600" }, Dark: "#FFFFFF80" }, scopes: ["ALL_FILLS"], description: "Primary action" },
      { name: "color/action-hover", type: "COLOR", values: { Light: { alias: "color/action" }, Dark: { alias: "color/action" } } },
      { name: "space/md", type: "FLOAT", values: { Light: 16, Dark: 12 } },
      { name: "label/cta", type: "STRING", values: { Light: "Continue", Dark: "Continue" } },
      { name: "feature/new-ui", type: "BOOLEAN", values: { Light: true, Dark: false } },
      { name: "color/forward", type: "COLOR", values: { Light: { alias: "color/later" }, Dark: { alias: "color/later" } } },
      { name: "color/later", type: "COLOR", values: { Light: "#010203", Dark: "#040506" } },
    ],
  }));
  assert.equal(result.createdCollection, true);
  assert.deepEqual(result.collection.modes.map((mode) => mode.name), ["Light", "Dark"]);
  assert.deepEqual(result.addedModes, ["Dark"]);
  assert.equal(result.variables.length, 7);
  const byName = new Map(state.variables.map((variable) => [variable.name, variable]));
  const [lightId, darkId] = result.collection.modes.map((mode) => mode.modeId);
  assert.deepEqual(plain(byName.get("color/action").valuesByMode[lightId]), { type: "VARIABLE_ALIAS", id: blue.id });
  assert.ok(Math.abs(byName.get("color/action").valuesByMode[darkId].a - 128 / 255) < 1e-9);
  assert.equal(byName.get("color/action").valuesByMode[darkId].r, 1);
  assert.deepEqual(plain(byName.get("color/action").scopes), ["ALL_FILLS"]);
  assert.equal(byName.get("color/action").description, "Primary action");
  assert.equal(byName.get("color/action-hover").valuesByMode[lightId].id, byName.get("color/action").id);
  assert.equal(byName.get("color/forward").valuesByMode[darkId].id, byName.get("color/later").id);
  assert.equal(byName.get("space/md").valuesByMode[darkId], 12);
  assert.equal(byName.get("label/cta").valuesByMode[lightId], "Continue");
  assert.equal(byName.get("feature/new-ui").valuesByMode[darkId], false);
  assert.deepEqual(plain(result.variables[0].values.Light), { alias: "blue/600" });
});

test("createVariables updates same-name variables in an existing collection and adds missing modes", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Spacing");
  collection.modes[0].name = "Default";
  const existing = state.makeVariable("space/sm", collection, "FLOAT");
  existing.setValueForMode("mode-default", 4);
  const result = plain(await execute("createVariables", {
    collectionName: "Spacing", modes: ["Default", "Compact"],
    variables: [{ name: "space/sm", type: "FLOAT", values: { Default: 8 } }, { name: "space/lg", type: "FLOAT", values: { Default: 24, Compact: 16 } }],
  }));
  assert.equal(result.createdCollection, false);
  assert.deepEqual(result.addedModes, ["Compact"]);
  assert.equal(collection.modes[0].name, "Default");
  assert.equal(existing.valuesByMode["mode-default"], 8);
  assert.equal(result.variables.find((variable) => variable.name === "space/sm").created, false);
  assert.equal(result.variables.find((variable) => variable.name === "space/lg").created, true);

  const large = state.variables.find((variable) => variable.name === "space/lg");
  const compact = collection.modes.find((mode) => mode.name === "Compact").modeId;
  const updated = plain(await execute("createVariables", {
    collectionName: "Spacing", modes: ["Default"],
    variables: [{ name: "space/lg", type: "FLOAT", values: { Default: { alias: existing.id } } }],
  }));
  assert.equal(updated.variables[0].id, large.id);
  assert.equal(updated.variables[0].created, false);
  assert.deepEqual(plain(large.valuesByMode["mode-default"]), { type: "VARIABLE_ALIAS", id: existing.id });
  assert.equal(large.valuesByMode[compact], 16);
  assert.equal(state.variables.length, 2);
});

for (const [label, variables, modes, pattern] of [
  ["an alias that cannot be resolved", [{ name: "a", type: "COLOR", values: { Light: { alias: "missing" } } }], ["Light"], /does not exist/],
  ["an alias to a different type", [{ name: "n", type: "FLOAT", values: { Light: 1 } }, { name: "c", type: "COLOR", values: { Light: { alias: "n" } } }], ["Light"], /is COLOR but aliases "n", which is FLOAT/],
  ["a literal of the wrong type", [{ name: "n", type: "FLOAT", values: { Light: "12" } }], ["Light"], /FLOAT values must be finite numbers/],
  ["a malformed colour", [{ name: "c", type: "COLOR", values: { Light: "blue" } }], ["Light"], /COLOR values must be/],
  ["a value for an undeclared mode", [{ name: "n", type: "FLOAT", values: { Light: 1, Dark: 2 } }], ["Light"], /unknown mode "Dark"/],
  ["a new variable missing a mode value", [{ name: "n", type: "FLOAT", values: { Light: 1 } }], ["Light", "Dark"], /needs a value for mode "Dark"/],
  ["a self alias", [{ name: "n", type: "FLOAT", values: { Light: { alias: "n" } } }], ["Light"], /aliases itself/],
  ["an alias cycle", [{ name: "a", type: "FLOAT", values: { Light: { alias: "b" } } }, { name: "b", type: "FLOAT", values: { Light: { alias: "a" } } }], ["Light"], /cycle/],
  ["a duplicate variable name", [{ name: "n", type: "FLOAT", values: { Light: 1 } }, { name: "n", type: "FLOAT", values: { Light: 2 } }], ["Light"], /more than once/],
  ["an unknown scope", [{ name: "n", type: "FLOAT", values: { Light: 1 }, scopes: ["NOPE"] }], ["Light"], /unknown scope/],
  ["duplicate modes", [{ name: "n", type: "FLOAT", values: { Light: 1 } }], ["Light", "Light"], /mode names must be unique/],
]) {
  test(`createVariables changes nothing when the call has ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const state = variablesFixture(figma);
    await assert.rejects(execute("createVariables", { collectionName: "New", modes, variables }), pattern);
    assert.equal(state.collections.length, 0);
    assert.equal(state.variables.length, 0);
  });
}

test("createVariables rejects a type clash with an existing variable and an ambiguous cross-collection alias", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Tokens");
  state.makeVariable("size", collection, "FLOAT");
  await assert.rejects(execute("createVariables", { collectionName: "Tokens", modes: ["Mode 1"], variables: [{ name: "size", type: "STRING", values: { "Mode 1": "x" } }] }), /already exists .* as FLOAT/);
  const first = state.makeCollection("One");
  const second = state.makeCollection("Two");
  state.makeVariable("brand", first, "COLOR");
  state.makeVariable("brand", second, "COLOR");
  await assert.rejects(execute("createVariables", { collectionName: "Three", modes: ["Mode 1"], variables: [{ name: "x", type: "COLOR", values: { "Mode 1": { alias: "brand" } } }] }), /2 other collections/);
  assert.equal(state.collections.length, 3);
});

test("createVariables removes what it created when a later write fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma, { failSetValueAt: 3 });
  await assert.rejects(execute("createVariables", {
    collectionName: "Doomed", modes: ["Light", "Dark"],
    variables: [{ name: "a", type: "FLOAT", values: { Light: 1, Dark: 2 } }, { name: "b", type: "FLOAT", values: { Light: 3, Dark: 4 } }],
  }), /setValueForMode rejected/);
  assert.equal(state.collections.length, 0);
  assert.equal(state.variables.length, 0);
});

test("createVariables reports an originally unset mode and unavailable cleanup by ID", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma, { failSetValueAt: 2 });
  const collection = state.makeCollection("Spacing");
  const existing = state.makeVariable("a", collection, "FLOAT");
  const create = figma.variables.createVariable;
  figma.variables.createVariable = (...args) => {
    const variable = create(...args);
    variable.remove = () => { throw new Error("Removal refused"); };
    return variable;
  };
  await assert.rejects(execute("createVariables", {
    collectionName: collection.name, modes: ["Mode 1"],
    variables: [{ name: "a", type: "FLOAT", values: { "Mode 1": 1 } }, { name: "b", type: "FLOAT", values: { "Mode 1": 3 } }],
  }), (error) => {
    assert.match(error.message, /setValueForMode rejected.*Variable recovery incomplete/);
    assert.ok(error.message.includes(existing.id));
    assert.ok(error.message.includes(collection.defaultModeId));
    assert.ok(error.message.includes(state.variables[1].id));
    return true;
  });
  assert.equal(existing.valuesByMode[collection.defaultModeId], 1);
});

function bindableNode(id, extra = {}) {
  return {
    id, name: id, type: "FRAME", layoutMode: "VERTICAL", width: 100, height: 50, opacity: 1, visible: true, cornerRadius: 4, strokeWeight: 1, itemSpacing: 8,
    paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
    fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, opacity: 1 }], strokes: [], boundVariables: {}, failOn: undefined,
    setBoundVariable(field, variable) {
      if (this.failOn === field) throw new Error(`Binding ${field} rejected`);
      if (variable === null) delete this.boundVariables[field];
      else this.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
    },
    resize(width, height) { this.width = width; this.height = height; },
    ...extra,
  };
}

test("bindVariables binds scalar, corner and paint fields and reports them", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Tokens");
  const radius = state.makeVariable("radius/md", collection, "FLOAT");
  const colour = state.makeVariable("color/action", collection, "COLOR");
  const size = state.makeVariable("font/body", collection, "FLOAT");
  const frame = bindableNode("5:1");
  const text = bindableNode("5:2", { type: "TEXT", characters: "Hi", fontSize: 14, fontName: { family: "Inter", style: "Regular" }, getStyledTextSegments: () => [{ fontName: { family: "Inter", style: "Regular" } }] });
  configurePage(figma, [frame, text]);
  const result = plain(await execute("bindVariables", { bindings: [
    { nodeId: "5:1", field: "cornerRadius", variableId: radius.id },
    { nodeId: "5:1", field: "itemSpacing", variableId: radius.id },
    { nodeId: "5:1", field: "fills", variableId: colour.id },
    { nodeId: "5:2", field: "fontSize", variableId: size.id },
  ] }));
  assert.equal(result.boundCount, 4);
  assert.deepEqual(result.mutatedNodeIds, ["5:1", "5:2"]);
  assert.deepEqual(["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"].map((field) => frame.boundVariables[field].id), Array(4).fill(radius.id));
  assert.equal(frame.boundVariables.itemSpacing.id, radius.id);
  assert.equal(frame.fills[0].boundVariables.color.id, colour.id);
  assert.equal(text.boundVariables.fontSize.id, size.id);
});

test("a bound fill can inherit, override and resume its parent's mode in a two-mode fixture", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const { collection, variables } = await execute("createVariables", {
    collectionName: "Scratch", modes: ["Light", "Dark"],
    variables: [{ name: "Swatch", type: "COLOR", values: { Light: "#FFFFFF", Dark: "#111111" } }],
  });
  const collectionId = collection.id;
  const [light, dark] = collection.modes.map((mode) => mode.modeId);
  figma.variables.getVariableCollectionByIdAsync = async (id) => state.collections.find((c) => c.id === id);
  const child = bindableNode("5:2");
  const parent = bindableNode("5:1", { children: [child] });
  child.parent = parent;
  const page = configurePage(figma, [parent]);
  figma.getNodeByIdAsync = async (id) => page.findOne((node) => node.id === id);
  for (const node of [parent, child]) {
    node.explicitVariableModes = {};
    node.setExplicitVariableModeForCollection = (c, id) => { node.explicitVariableModes[c.id] = id; };
    node.clearExplicitVariableModeForCollection = (c) => { delete node.explicitVariableModes[c.id]; };
    Object.defineProperty(node, "resolvedVariableModes", { get: () => ({
      [collectionId]: light, ...node.parent.resolvedVariableModes, ...node.explicitVariableModes,
    }) });
  }
  await execute("bindVariables", { bindings: [{ nodeId: child.id, field: "fills", variableId: variables[0].id }] });
  const set = (node, modeId) => execute("setVariableMode", { nodeId: node.id, collectionId, modeId });
  const read = async () => plain((await execute("queryPageNodes", { nodeIds: [parent.id, child.id], collectionId }))
    .nodes.map(({ explicitModeId, resolvedModeId }) => [explicitModeId, resolvedModeId]));
  assert.equal((await set(parent, dark)).collectionModeCount, 2);
  assert.deepEqual(await read(), [[dark, dark], [null, dark]]);
  await set(child, light);
  assert.deepEqual(await read(), [[dark, dark], [light, light]]);
  await set(child, null);
  assert.deepEqual(await read(), [[dark, dark], [null, dark]]);
  assert.equal(child.fills[0].boundVariables.color.id, variables[0].id);
});

for (const [label, bindings, pattern] of [
  ["a variable of the wrong type", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:1", field: "fills", variableId: ids.radius }], /needs a COLOR variable/],
  ["a text-only field on a frame", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:1", field: "fontSize", variableId: ids.radius }], /text nodes only/],
  ["a missing node", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "9:9", field: "itemSpacing", variableId: ids.radius }], /9:9 was not found/],
  ["a missing variable", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:1", field: "opacity", variableId: "VariableID:0:0" }], /was not found/],
  ["a duplicate binding", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }], /more than once/],
  ["a gradient paint", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:3", field: "fills", variableId: ids.colour }], /only solid paints/],
  ["spacing on a frame without auto-layout", (ids) => [{ nodeId: "5:1", field: "itemSpacing", variableId: ids.radius }, { nodeId: "5:4", field: "itemSpacing", variableId: ids.radius }], /needs an auto-layout/],
]) {
  test(`bindVariables binds nothing when the batch has ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const state = variablesFixture(figma);
    const collection = state.makeCollection("Tokens");
    const radius = state.makeVariable("radius/md", collection, "FLOAT");
    const colour = state.makeVariable("color/action", collection, "COLOR");
    const frame = bindableNode("5:1");
    configurePage(figma, [frame, bindableNode("5:3", { fills: [{ type: "GRADIENT_LINEAR" }] }), bindableNode("5:4", { layoutMode: "NONE" })]);
    await assert.rejects(execute("bindVariables", { bindings: bindings({ radius: radius.id, colour: colour.id }) }), pattern);
    assert.deepEqual(frame.boundVariables, {});
    assert.equal(frame.fills[0].boundVariables, undefined);
  });
}

test("bindVariables undoes earlier bindings when a later write fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Tokens");
  const number = state.makeVariable("n", collection, "FLOAT");
  const colour = state.makeVariable("c", collection, "COLOR");
  const original = plain(bindableNode("5:1").fills);
  const frame = bindableNode("5:1", { failOn: "opacity" });
  configurePage(figma, [frame]);
  await assert.rejects(execute("bindVariables", { bindings: [
    { nodeId: "5:1", field: "fills", variableId: colour.id },
    { nodeId: "5:1", field: "itemSpacing", variableId: number.id },
    { nodeId: "5:1", field: "opacity", variableId: number.id },
  ] }), /Binding opacity rejected/);
  assert.deepEqual(frame.boundVariables, {});
  assert.deepEqual(plain(frame.fills), original);
  assert.equal(frame.itemSpacing, 8);
});

function stylesFixture(figma, { failFonts = [], failStyleSet } = {}) {
  const state = { text: [], effect: [], paint: [], nextId: 1, fonts: [] };
  const make = (kind, type) => () => {
    const style = {
      id: `S:${state.nextId++}`, type, name: "", description: "", removed: false,
      remove() { this.removed = true; state[kind].splice(state[kind].indexOf(this), 1); },
    };
    if (failStyleSet) {
      let fontSize = 0;
      Object.defineProperty(style, "fontSize", { get: () => fontSize, set(value) { if (failStyleSet === value) throw new Error("fontSize rejected"); fontSize = value; }, enumerable: true });
    }
    state[kind].push(style);
    return style;
  };
  figma.createTextStyle = make("text", "TEXT");
  figma.createEffectStyle = make("effect", "EFFECT");
  figma.createPaintStyle = make("paint", "PAINT");
  figma.getLocalTextStylesAsync = async () => state.text;
  figma.getLocalEffectStylesAsync = async () => state.effect;
  figma.getLocalPaintStylesAsync = async () => state.paint;
  figma.getStyleByIdAsync = async (id) => [...state.text, ...state.effect, ...state.paint].find((style) => style.id === id) ?? null;
  figma.loadFontAsync = async (font) => {
    if (failFonts.includes(`${font.family} ${font.style}`)) throw new Error(`Font ${font.family} not installed`);
    state.fonts.push(`${font.family} ${font.style}`);
  };
  return state;
}

test("createTextStyles creates then updates by name, with pixel and percent measures", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  const first = plain(await execute("createTextStyles", { styles: [
    { name: "Heading/H1", fontFamily: "Inter", fontStyle: "Bold", fontSize: 32, lineHeight: { unit: "PERCENT", value: 120 }, letterSpacing: -0.5, textCase: "upper", textDecoration: "underline", description: "Page title" },
    { name: "Body/M", fontFamily: "Inter", fontStyle: "Regular", fontSize: 16, lineHeight: 24 },
    { name: "Body/Auto", fontFamily: "Inter", fontStyle: "Regular", fontSize: 14, lineHeight: "auto" },
  ] }));
  assert.equal(first.styles.length, 3);
  assert.ok(first.styles.every((style) => style.created));
  const [h1, body, auto] = state.text;
  assert.deepEqual(plain(h1.fontName), { family: "Inter", style: "Bold" });
  assert.deepEqual(plain(h1.lineHeight), { unit: "PERCENT", value: 120 });
  assert.deepEqual(plain(h1.letterSpacing), { unit: "PIXELS", value: -0.5 });
  assert.equal(h1.textCase, "UPPER");
  assert.equal(h1.textDecoration, "UNDERLINE");
  assert.equal(h1.description, "Page title");
  assert.deepEqual(plain(body.lineHeight), { unit: "PIXELS", value: 24 });
  assert.deepEqual(plain(auto.lineHeight), { unit: "AUTO" });
  const second = plain(await execute("createTextStyles", { styles: [{ name: "Body/M", fontFamily: "Inter", fontStyle: "Medium", fontSize: 18 }] }));
  assert.equal(second.styles[0].created, false);
  assert.equal(second.styles[0].id, first.styles[1].id);
  assert.equal(state.text.length, 3);
  assert.equal(body.fontSize, 18);
  assert.equal(body.fontName.style, "Medium");
});

test("createTextStyles fails before any change when a font is missing, and restores on a later failure", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma, { failFonts: ["Brand Sans Black"] });
  await assert.rejects(execute("createTextStyles", { styles: [
    { name: "A", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 },
    { name: "B", fontFamily: "Brand Sans", fontStyle: "Black", fontSize: 12 },
  ] }), /Brand Sans Black.*could not be loaded/);
  assert.equal(state.text.length, 0);
  await assert.rejects(execute("createTextStyles", { styles: [{ name: "A", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 }, { name: "A", fontFamily: "Inter", fontStyle: "Regular", fontSize: 13 }] }), /more than once/);
  await assert.rejects(execute("createTextStyles", { styles: [{ name: "A", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12, lineHeight: { unit: "EM", value: 1 } }] }), /lineHeight must be/);
  assert.equal(state.text.length, 0);

  const failing = stylesFixture(figma, { failStyleSet: 99 });
  await execute("createTextStyles", { styles: [{ name: "Keep", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 }] });
  await assert.rejects(execute("createTextStyles", { styles: [
    { name: "Keep", fontFamily: "Inter", fontStyle: "Bold", fontSize: 20 },
    { name: "New", fontFamily: "Inter", fontStyle: "Regular", fontSize: 99 },
  ] }), /fontSize rejected/);
  assert.equal(failing.text.length, 1);
  assert.equal(failing.text[0].name, "Keep");
  assert.equal(failing.text[0].fontSize, 12);
  assert.equal(failing.text[0].fontName.style, "Regular");
});

test("createEffectStyles builds shadows and blurs and validates before changing", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  const result = plain(await execute("createEffectStyles", { styles: [
    { name: "Elevation/1", effects: [{ type: "DROP_SHADOW", color: "#00000040", offsetX: 0, offsetY: 2, radius: 4, spread: 1 }, { type: "INNER_SHADOW", color: "#FF0000", opacity: 0.5, offsetX: 1, offsetY: 1, radius: 2 }], description: "Card" },
    { name: "Blur/Glass", effects: [{ type: "BACKGROUND_BLUR", radius: 20 }] },
  ] }));
  assert.equal(result.styles.length, 2);
  const [elevation, blur] = state.effect;
  assert.equal(elevation.effects[0].type, "DROP_SHADOW");
  assert.ok(Math.abs(elevation.effects[0].color.a - 64 / 255) < 1e-9);
  assert.deepEqual(plain(elevation.effects[0].offset), { x: 0, y: 2 });
  assert.equal(elevation.effects[0].spread, 1);
  assert.equal(elevation.effects[1].color.a, 0.5);
  assert.equal(elevation.effects[1].spread, 0);
  assert.deepEqual(plain(blur.effects), [{ type: "BACKGROUND_BLUR", radius: 20, visible: true }]);
  assert.equal(elevation.description, "Card");
  await assert.rejects(execute("createEffectStyles", { styles: [{ name: "Fine", effects: [{ type: "LAYER_BLUR", radius: 4 }] }, { name: "Bad", effects: [{ type: "DROP_SHADOW", radius: 4 }] }] }), /need offsetX/);
  await assert.rejects(execute("createEffectStyles", { styles: [{ name: "Empty", effects: [] }] }), /at least one effect/);
  assert.equal(state.effect.length, 2);
});

test("createPaintStyles creates solid styles, optionally bound to a colour variable", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  const variables = variablesFixture(figma);
  const collection = variables.makeCollection("Colour");
  const colour = variables.makeVariable("brand", collection, "COLOR");
  const number = variables.makeVariable("size", collection, "FLOAT");
  const result = plain(await execute("createPaintStyles", { styles: [
    { name: "Brand/Primary", color: "#336699", colorVariableId: colour.id, description: "Action" },
    { name: "Overlay", color: "#00000080" },
    { name: "Scrim", color: "#000000", opacity: 0.25 },
  ] }));
  assert.equal(result.styles.length, 3);
  const [brand, overlay, scrim] = state.paint;
  assert.equal(brand.paints[0].boundVariables.color.id, colour.id);
  assert.ok(Math.abs(brand.paints[0].color.b - 0x99 / 255) < 1e-9);
  assert.ok(Math.abs(overlay.paints[0].opacity - 128 / 255) < 1e-9);
  assert.equal(scrim.paints[0].opacity, 0.25);
  await assert.rejects(execute("createPaintStyles", { styles: [{ name: "Fine", color: "#FFFFFF" }, { name: "Bad", color: "#FFFFFF", colorVariableId: number.id }] }), /not found or is not COLOR/);
  await assert.rejects(execute("createPaintStyles", { styles: [{ name: "Bad", color: "white" }] }), /needs a #RRGGBB/);
  assert.equal(state.paint.length, 3);
});

function styledNode(id, type = "RECTANGLE", { failOn } = {}) {
  const node = { id, name: id, type, fills: [], strokes: [], effects: [], textStyleId: "", effectStyleId: "", fillStyleId: "", strokeStyleId: "", calls: [] };
  if (type === "TEXT") {
    node.characters = "Sample";
    node.fontName = { family: "Sample", style: "Regular" };
    node.getStyledTextSegments = () => [{ fontName: node.fontName }];
  }
  for (const [setter, property] of [["setTextStyleIdAsync", "textStyleId"], ["setEffectStyleIdAsync", "effectStyleId"], ["setFillStyleIdAsync", "fillStyleId"], ["setStrokeStyleIdAsync", "strokeStyleId"]]) {
    node[setter] = async (value) => {
      if (failOn === setter) throw new Error(`${setter} rejected`);
      node.calls.push([property, value]);
      node[property] = value;
    };
  }
  return node;
}

test("applyStyles applies each requested style and validates types first", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  await execute("createTextStyles", { styles: [{ name: "T", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 }] });
  await execute("createEffectStyles", { styles: [{ name: "E", effects: [{ type: "LAYER_BLUR", radius: 2 }] }] });
  await execute("createPaintStyles", { styles: [{ name: "P", color: "#123456" }] });
  const [textStyle] = state.text; const [effectStyle] = state.effect; const [paintStyle] = state.paint;
  const text = styledNode("6:1", "TEXT");
  const rect = styledNode("6:2");
  configurePage(figma, [text, rect]);
  const result = plain(await execute("applyStyles", { nodeId: "6:1", textStyleId: textStyle.id, effectStyleId: effectStyle.id, fillStyleId: paintStyle.id }));
  assert.deepEqual(result.mutatedNodeIds, ["6:1"]);
  assert.equal(text.textStyleId, textStyle.id);
  assert.equal(text.fillStyleId, paintStyle.id);
  await assert.rejects(execute("applyStyles", { nodeId: "6:2", textStyleId: textStyle.id }), /only applies to text nodes/);
  await assert.rejects(execute("applyStyles", { nodeId: "6:2", fillStyleId: effectStyle.id }), /EFFECT style, not PAINT/);
  await assert.rejects(execute("applyStyles", { nodeId: "6:2", fillStyleId: "S:404" }), /was not found/);
  await assert.rejects(execute("applyStyles", { nodeId: "6:2" }), /at least one/);
  assert.deepEqual(rect.calls, []);
});

test("applyStyles loads current and target fonts before writing and refuses mixed style IDs", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  await execute("createTextStyles", { styles: [{ name: "Body", fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 }] });
  const node = styledNode("6:4", "TEXT");
  configurePage(figma, [node]);
  const fonts = [];
  figma.loadFontAsync = async ({ family }) => {
    fonts.push(family);
    if (family === "Inter") throw new Error("Missing target font");
  };
  const apply = () => execute("applyStyles", { nodeId: node.id, textStyleId: state.text[0].id });
  await assert.rejects(apply(), /Missing target font/);
  assert.deepEqual(fonts, ["Sample", "Inter"]);
  node.textStyleId = figma.mixed;
  await assert.rejects(apply(), /textStyleId is mixed/);
  assert.deepEqual(node.calls, []);
});

test("applyStyles restores earlier style IDs when a later setter fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  await execute("createPaintStyles", { styles: [{ name: "Fill", color: "#111111" }, { name: "Stroke", color: "#222222" }] });
  await execute("createEffectStyles", { styles: [{ name: "E", effects: [{ type: "LAYER_BLUR", radius: 2 }] }] });
  const rect = styledNode("6:3", "RECTANGLE", { failOn: "setStrokeStyleIdAsync" });
  rect.fillStyleId = "S:previous";
  configurePage(figma, [rect]);
  await assert.rejects(execute("applyStyles", { nodeId: "6:3", effectStyleId: state.effect[0].id, fillStyleId: state.paint[0].id, strokeStyleId: state.paint[1].id }), /setStrokeStyleIdAsync rejected.*6:3.*effectStyleId/);
  assert.equal(rect.fillStyleId, "S:previous");
  assert.equal(rect.effectStyleId, "");
});

function componentFixture(figma) {
  const page = configurePage(figma, []);
  const nodes = { add(node) { node.parent = page; page.children.push(node); return node; } };
  figma.createComponentFromNode = (node) => {
    const component = { ...node, type: "COMPONENT", getInstancesAsync: async () => [], id: `${node.id}-c`, name: node.name, description: "", descriptionMarkdown: "" };
    const index = page.children.indexOf(node);
    page.children.splice(index, 1, component);
    component.parent = page;
    return component;
  };
  return { page, nodes };
}

test("createComponents converts frames in place, applies names, and validates the whole batch first", async () => {
  const { execute, figma, commitCommandUndo } = await loadPluginHelpers();
  const { page, nodes } = componentFixture(figma);
  nodes.add({ id: "7:1", name: "Button/primary", type: "FRAME", x: 10, y: 20, children: [] });
  nodes.add({ id: "7:2", name: "Button/secondary", type: "FRAME", x: 200, y: 20, children: [] });
  nodes.add({ id: "7:3", name: "Label", type: "TEXT" });
  const inner = { id: "7:5", name: "Inner", type: "FRAME", children: [] };
  const outer = nodes.add({ id: "7:4", name: "Outer", type: "FRAME", children: [inner] });
  inner.parent = outer;
  const converted = plain(await execute("createComponents", { nodeIds: ["7:1", "7:2"], names: ["Type=Primary", " Type=Secondary "] }));
  figma.commitUndo = () => { throw Error("Undo refused"); };
  commitCommandUndo("createComponents", converted);
  assert.match(converted.undoWarning, /Undo refused.*0:1/);
  assert.deepEqual(converted.createdNodeIds, ["7:1-c", "7:2-c"]);
  assert.deepEqual(converted.components.map((node) => node.sourceNodeId), ["7:1", "7:2"]);
  assert.deepEqual(converted.components.map((node) => node.id), converted.createdNodeIds);
  figma.getNodeByIdAsync = async (id) => page.findOne((node) => node.id === id);
  const stale = /7:1 .*createdNodeIds.*createComponents.*"from"/;
  await assert.rejects(execute("createComponentInstance", { componentId: "7:1" }), stale);
  await assert.rejects(execute("queryPageNodes", { nodeIds: ["7:1"] }), stale);
  await assert.rejects(execute("componentProperties", { nodeId: "7:1" }), stale);
  assert.deepEqual(plain((await execute("queryPageNodes", { nodeIds: converted.createdNodeIds })).nodes.map((n) => n.id)), converted.createdNodeIds);
  assert.deepEqual(page.children.slice(0, 2).map((node) => [node.type, node.name, node.x]), [["COMPONENT", "Type=Primary", 10], ["COMPONENT", "Type=Secondary", 200]]);
  const failures = [
    [["7:4", "7:3"], undefined, /only frames and groups/],
    [["7:4", "7:9"], undefined, /7:9 was not found/],
    [["7:4", "7:5"], undefined, /nested inside Outer/],
    [["7:4", "7:4"], undefined, /more than once/],
    [["7:4"], ["a", "b"], /one entry per node ID/],
    [["7:4"], ["  "], /blank/],
  ];
  for (const [nodeIds, names, pattern] of failures) {
    await assert.rejects(execute("createComponents", { nodeIds, names }), pattern);
    assert.equal(page.children.find((node) => node.id === "7:4").type, "FRAME");
  }
});

test("createComponents preflights every ancestor before converting an earlier valid node", async () => {
  for (const type of ["COMPONENT", "COMPONENT_SET", "INSTANCE"]) {
    const { execute, figma } = await loadPluginHelpers();
    const { nodes } = componentFixture(figma);
    const first = nodes.add({ id: "7:1", name: "First", type: "FRAME", children: [] });
    const ancestor = nodes.add({ id: "7:2", name: "Ancestor", type, children: [] });
    const middle = { id: "7:3", name: "Middle", type: "FRAME", parent: ancestor, children: [] };
    const nested = { id: "7:4", name: "Nested", type: "GROUP", parent: middle, children: [] };
    ancestor.children.push(middle);
    middle.children.push(nested);
    let conversions = 0;
    figma.createComponentFromNode = () => { conversions++; };
    await assert.rejects(execute("createComponents", { nodeIds: [first.id, nested.id] }), new RegExp(`inside ${type} 7:2`));
    assert.equal(conversions, 0);
  }
});

test("createComponents keeps slash names, sets descriptions, and wraps imported SVG frames and groups", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, nodes } = componentFixture(figma);
  const flag = nodes.add({ id: "7:1", name: "nz.svg", type: "FRAME", x: 0, y: 0, width: 32, height: 24, layoutMode: "NONE", children: [{ id: "7:1a", name: "Vector", type: "VECTOR" }] });
  nodes.add({ id: "7:2", name: "au.svg", type: "GROUP", x: 50, y: 0, children: [{ id: "7:2a", name: "Vector", type: "VECTOR" }] });
  const result = plain(await execute("createComponents", {
    nodeIds: ["7:1", "7:2"],
    names: ["flags/NZ", "flags/AU"],
    descriptions: ["New Zealand flag. NZ, Aotearoa, Kiwi", "Australia flag. AU, Aussie"],
    descriptionMarkdowns: ["**New Zealand** flag", "**Australia** flag"],
  }));
  assert.deepEqual(result.createdNodeIds, ["7:1-c", "7:2-c"]);
  assert.deepEqual(page.children.map((node) => [node.type, node.name, node.description, node.descriptionMarkdown]), [
    ["COMPONENT", "flags/NZ", "New Zealand flag. NZ, Aotearoa, Kiwi", "**New Zealand** flag"],
    ["COMPONENT", "flags/AU", "Australia flag. AU, Aussie", "**Australia** flag"],
  ]);
  assert.equal(page.children[0].children[0].type, "VECTOR");
  assert.notEqual(flag, page.children[0]);
  await assert.rejects(execute("createComponents", { nodeIds: ["7:1-c"], descriptions: [] }), /descriptions must have one entry/);
});

test("createComponents reports which components exist if a conversion fails part-way", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, nodes } = componentFixture(figma);
  nodes.add({ id: "7:1", name: "A", type: "FRAME", children: [] });
  nodes.add({ id: "7:2", name: "B", type: "FRAME", children: [] });
  const convert = figma.createComponentFromNode;
  figma.createComponentFromNode = (node) => { if (node.id === "7:2") throw new Error("Figma refused"); return convert(node); };
  await assert.rejects(execute("createComponents", { nodeIds: ["7:1", "7:2"] }), /Figma refused.*Converted 1 of 2.*7:1-c.*Inspect source 7:2/);
  assert.equal(page.children[0].type, "COMPONENT");
});

test("setDescription updates components, component sets, styles and variables, and restores on failure", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = stylesFixture(figma);
  const variables = variablesFixture(figma);
  const collection = variables.makeCollection("C");
  const variable = variables.makeVariable("v", collection, "FLOAT");
  await execute("createPaintStyles", { styles: [{ name: "P", color: "#123456" }] });
  const style = state.paint[0];
  const component = { id: "3:1", name: "flags/NZ", type: "COMPONENT", description: "old", descriptionMarkdown: "old md" };
  const set = { id: "3:2", name: "Button", type: "COMPONENT_SET", description: "" };
  const frame = { id: "3:3", name: "Frame", type: "FRAME" };
  figma.getNodeByIdAsync = async (id) => [component, set, frame].find((node) => node.id === id) ?? null;
  const result = plain(await execute("setDescription", { items: [
    { id: "3:1", description: "New Zealand flag", descriptionMarkdown: "**NZ**" },
    { id: "3:2", description: "Button set" },
    { id: style.id, description: "Brand blue" },
    { id: variable.id, description: "Spacing token" },
  ] }));
  assert.equal(result.updatedCount, 4);
  assert.deepEqual(result.mutatedNodeIds, ["3:1", "3:2"]);
  assert.deepEqual(result.updated.map((entry) => entry.kind), ["node", "node", "style", "variable"]);
  assert.equal(component.description, "New Zealand flag");
  assert.equal(component.descriptionMarkdown, "**NZ**");
  assert.equal(set.description, "Button set");
  assert.equal(style.description, "Brand blue");
  assert.equal(variable.description, "Spacing token");
  for (const [items, pattern] of [
    [[{ id: "3:1", description: "x" }, { id: "3:3", description: "y" }], /only components and component sets/],
    [[{ id: "3:1", description: "x" }, { id: "9:9", description: "y" }], /9:9 was not found/],
    [[{ id: "3:1", description: "x" }, { id: "3:1", description: "y" }], /more than once/],
    [[{ id: "3:1", description: "x" }, { id: "VariableID:0:0", description: "y" }], /was not found/],
    [[], /at least one item/],
  ]) {
    await assert.rejects(execute("setDescription", { items }), pattern);
    assert.equal(component.description, "New Zealand flag");
  }
  let stored = "Spacing token";
  Object.defineProperty(variable, "description", { get: () => stored, set(value) { if (value === "boom") throw new Error("description rejected"); stored = value; } });
  await assert.rejects(execute("setDescription", { items: [{ id: "3:1", description: "changed" }, { id: style.id, description: "changed" }, { id: variable.id, description: "boom" }] }), /description rejected/);
  assert.equal(component.description, "New Zealand flag");
  assert.equal(style.description, "Brand blue");
  assert.equal(variable.description, "Spacing token");
});

function variantComponent(id, name, width = 40, height = 20) {
  return { id, name, type: "COMPONENT", getInstancesAsync: async () => [], width, height, x: 0, y: 0, children: [] };
}

function variantFixture(figma, components) {
  const page = configurePage(figma, []);
  for (const component of components) { component.parent = page; page.children.push(component); }
  figma.combineAsVariants = (nodes, target) => {
    const set = {
      id: "8:set", name: "Component 1", type: "COMPONENT_SET", children: nodes, parent: target, width: 0, height: 0, fills: [],
      resize(width, height) { this.width = width; this.height = height; },
    };
    for (const node of nodes) { page.children.splice(page.children.indexOf(node), 1); node.parent = set; }
    page.children.push(set);
    return set;
  };
  return { page };
}

test("combineAsVariants parses names, creates the set, and lays variants out in a padded white grid", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const components = [
    variantComponent("8:1", "Size=Small, State=Default", 40, 20), variantComponent("8:2", "Size=Small, State=Hover", 40, 20),
    variantComponent("8:3", "Size=Large, State=Default", 80, 40), variantComponent("8:4", "State=Hover, Size=Large", 80, 40),
  ];
  variantFixture(figma, components);
  const result = plain(await execute("combineAsVariants", { componentIds: ["8:1", "8:2", "8:3", "8:4"], name: "Button", layout: { columns: 2, gapX: 10, gapY: 6, padding: 20 } }));
  assert.deepEqual(result.createdNodeIds, ["8:set"]);
  assert.deepEqual(result.propertyNames, ["Size", "State"]);
  assert.deepEqual(result.properties, { Size: ["Small", "Large"], State: ["Default", "Hover"] });
  assert.equal(result.variants[3].properties.Size, "Large");
  assert.equal(result.componentSet.name, "Button");
  assert.deepEqual(components.map((component) => [component.x, component.y]), [[20, 20], [110, 20], [20, 46], [110, 46]]);
  const set = components[0].parent;
  assert.deepEqual([set.width, set.height], [210, 106]);
  assert.equal(set.fills[0].type, "SOLID");
  assert.deepEqual(plain(set.fills[0].color), { r: 1, g: 1, b: 1 });
});

test("combineAsVariants without layout leaves positions and fill alone", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const components = [variantComponent("8:1", "Kind=A"), variantComponent("8:2", "Kind=B")];
  components[1].x = 55;
  variantFixture(figma, components);
  await execute("combineAsVariants", { componentIds: ["8:1", "8:2"], name: "Kinds" });
  assert.equal(components[1].x, 55);
  assert.deepEqual(components[0].parent.fills, []);
});

for (const [label, names, pattern] of [
  ["a name that is not Property=Value", ["Size=Small", "Primary button"], /not in "Property=Value/],
  ["different property sets", ["Size=Small", "Kind=Large"], /Every variant needs the same property names/],
  ["a duplicated combination", ["Size=Small, State=A", "State=A, Size=Small"], /duplicates another variant/],
  ["a repeated property in one name", ["Size=Small, Size=Large", "Size=Small, Size=Large"], /not in "Property=Value/],
  ["an empty value", ["Size=", "Size=Large"], /not in "Property=Value/],
]) {
  test(`combineAsVariants creates no set when there is ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const components = names.map((name, index) => variantComponent(`8:${index + 1}`, name));
    const { page } = variantFixture(figma, components);
    let combined = false;
    const original = figma.combineAsVariants;
    figma.combineAsVariants = (...args) => { combined = true; return original(...args); };
    await assert.rejects(execute("combineAsVariants", { componentIds: components.map((component) => component.id), name: "Set" }), pattern);
    assert.equal(combined, false);
    assert.equal(page.children.length, components.length);
  });
}

test("combineAsVariants refuses non-components, existing variants and duplicate IDs", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frame = { id: "8:9", name: "A=1", type: "FRAME", children: [] };
  const variant = variantComponent("8:8", "A=2");
  const { page } = variantFixture(figma, [variantComponent("8:1", "A=1"), frame, variant]);
  variant.parent = { type: "COMPONENT_SET", id: "8:set0", children: [variant] };
  await assert.rejects(execute("combineAsVariants", { componentIds: ["8:1", "8:9"], name: "S" }), /is FRAME, not a standalone COMPONENT/);
  await assert.rejects(execute("combineAsVariants", { componentIds: ["8:1", "8:8"], name: "S" }), /already a variant|was not found/);
  await assert.rejects(execute("combineAsVariants", { componentIds: ["8:1", "8:1"], name: "S" }), /more than once/);
  assert.equal(page.children.some((node) => node.type === "COMPONENT_SET"), false);
});

function propertyComponent(figma, { failReference } = {}) {
  let counter = 0;
  const label = { id: "9:2", name: "Label", type: "TEXT", characters: "Go", componentPropertyReferences: {} };
  const icon = { id: "9:3", name: "Icon", type: "INSTANCE", componentPropertyReferences: {}, visible: true };
  const frame = { id: "9:4", name: "Frame", type: "FRAME", children: [] };
  const component = {
    id: "9:1", name: "Button", type: "COMPONENT", children: [label, icon, frame], componentPropertyDefinitions: {},
    addComponentProperty(name, type, defaultValue, options) {
      counter += 1;
      const key = type === "VARIANT" ? name : `${name}#${counter}:0`;
      this.componentPropertyDefinitions[key] = { type, defaultValue, ...(options ? { preferredValues: options.preferredValues } : {}) };
      return key;
    },
    editComponentProperty(key, values) {
      const definition = this.componentPropertyDefinitions[key];
      if (values.defaultValue !== undefined) definition.defaultValue = values.defaultValue;
      return key;
    },
    deleteComponentProperty(key) { delete this.componentPropertyDefinitions[key]; },
  };
  if (failReference) {
    let references = {};
    Object.defineProperty(icon, "componentPropertyReferences", { get: () => references, set(value) { if (value.visible) throw new Error("reference rejected"); references = value; } });
  }
  label.parent = component; icon.parent = component; frame.parent = component;
  const swap = { id: "9:9", name: "Default icon", type: "COMPONENT", children: [] };
  configurePage(figma, [component, swap]);
  figma.getNodeByIdAsync = async (id) => (id === swap.id ? swap : null);
  return { component, label, icon, swap };
}

test("componentProperties adds properties and links them using the real suffixed keys", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { component, label, icon, swap } = propertyComponent(figma);
  const result = plain(await execute("componentProperties", {
    nodeId: "9:1",
    add: [
      { name: "Label", type: "TEXT", defaultValue: "Go" },
      { name: "Show icon", type: "BOOLEAN", defaultValue: true },
      { name: "Icon", type: "INSTANCE_SWAP", defaultValue: swap.id, preferredValues: [{ type: "COMPONENT", key: "abc" }] },
    ],
    references: [
      { layerId: "9:2", property: "characters", propertyName: "Label" },
      { layerId: "9:3", property: "visible", propertyName: "Show icon" },
      { layerId: "9:3", property: "mainComponent", propertyName: "Icon" },
    ],
  }));
  assert.deepEqual(result.added.map((added) => added.key), ["Label#1:0", "Show icon#2:0", "Icon#3:0"]);
  assert.equal(label.componentPropertyReferences.characters, "Label#1:0");
  assert.deepEqual(plain(icon.componentPropertyReferences), { visible: "Show icon#2:0", mainComponent: "Icon#3:0" });
  assert.deepEqual(Object.keys(component.componentPropertyDefinitions), ["Label#1:0", "Show icon#2:0", "Icon#3:0"]);
  assert.deepEqual(result.mutatedNodeIds, ["9:1", "9:2", "9:3"]);
  const second = plain(await execute("componentProperties", { nodeId: "9:1", references: [{ layerId: "9:3", property: "visible", propertyName: "Show icon" }], edit: [{ propertyName: "Label", defaultValue: "Send" }] }));
  assert.equal(second.references[0].propertyKey, "Show icon#2:0");
  assert.equal(component.componentPropertyDefinitions["Label#1:0"].defaultValue, "Send");
});

for (const [label, input, pattern] of [
  ["a duplicated property name", { add: [{ name: "Label", type: "TEXT", defaultValue: "x" }, { name: "Label", type: "TEXT", defaultValue: "y" }] }, /more than once/],
  ["a boolean with a string default", { add: [{ name: "On", type: "BOOLEAN", defaultValue: "yes" }] }, /true\/false/],
  ["an instance swap pointing at a non-component", { add: [{ name: "Icon", type: "INSTANCE_SWAP", defaultValue: "9:4" }] }, /not a component/],
  ["a reference to a missing property", { references: [{ layerId: "9:2", property: "characters", propertyName: "Nope" }] }, /neither being added nor already defined/],
  ["a reference to the wrong layer type", { add: [{ name: "Label", type: "TEXT", defaultValue: "x" }], references: [{ layerId: "9:3", property: "characters", propertyName: "Label" }] }, /needs a TEXT layer/],
  ["a reference to the wrong property type", { add: [{ name: "On", type: "BOOLEAN", defaultValue: true }], references: [{ layerId: "9:2", property: "characters", propertyName: "On" }] }, /links to a TEXT property/],
  ["a layer outside the component", { add: [{ name: "Label", type: "TEXT", defaultValue: "x" }], references: [{ layerId: "9:9", property: "characters", propertyName: "Label" }] }, /not inside Button/],
  ["nothing to do", {}, /supply add, edit or references/],
]) {
  test(`componentProperties changes nothing when the call has ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const { component, label: labelNode } = propertyComponent(figma);
    await assert.rejects(execute("componentProperties", { nodeId: "9:1", ...input }), pattern);
    assert.deepEqual(component.componentPropertyDefinitions, {});
    assert.deepEqual(plain(labelNode.componentPropertyReferences), {});
  });
}

test("componentProperties removes added properties and restores references when linking fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { component, label } = propertyComponent(figma, { failReference: true });
  await assert.rejects(execute("componentProperties", {
    nodeId: "9:1",
    add: [{ name: "Label", type: "TEXT", defaultValue: "Go" }, { name: "Show icon", type: "BOOLEAN", defaultValue: true }],
    references: [{ layerId: "9:2", property: "characters", propertyName: "Label" }, { layerId: "9:3", property: "visible", propertyName: "Show icon" }],
  }), /reference rejected/);
  assert.deepEqual(component.componentPropertyDefinitions, {});
  assert.deepEqual(plain(label.componentPropertyReferences), {});
});

test("componentProperties preflights edits and restores a bound default by alias after a linking error", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { component, icon } = propertyComponent(figma, { failReference: true });
  const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:0" };
  const definitions = component.componentPropertyDefinitions;
  definitions["Label#1:0"] = { type: "TEXT", defaultValue: "Resolved", boundVariables: { defaultValue: alias } };
  definitions["Show#2:0"] = { type: "BOOLEAN", defaultValue: false };
  definitions["Icon#3:0"] = { type: "INSTANCE_SWAP", defaultValue: "9:9" };
  const calls = [];
  component.editComponentProperty = (key, values) => { calls.push([key, plain(values)]); return key; };
  const update = (edit, references = []) => execute("componentProperties", { nodeId: component.id, edit, references });
  const valid = { propertyName: "Label", defaultValue: "Updated" };
  for (const invalid of [
    { propertyName: "Show", defaultValue: "true" },
    { propertyName: "Icon", defaultValue: "missing" },
    { propertyName: "Label#1:0", newName: "Again" },
    { propertyName: "Show", preferredValues: [] },
  ]) await assert.rejects(update([valid, invalid]), /No component properties were changed/);
  const link = { layerId: icon.id, property: "visible", propertyName: "Show" };
  await assert.rejects(update([valid], [link, link]), /appears more than once/);
  assert.equal(calls.length, 0);
  await assert.rejects(update([valid], [link]), /reference rejected/);
  assert.deepEqual(calls, [["Label#1:0", { defaultValue: "Updated" }], ["Label#1:0", { defaultValue: alias }]]);
});

test("VARIANT properties allow only renames and recover with a name-only edit", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { component, icon } = propertyComponent(figma, { failReference: true });
  component.type = "COMPONENT_SET";
  const definitions = component.componentPropertyDefinitions;
  definitions.Size = { type: "VARIANT", defaultValue: "Small" };
  definitions["Show#1:0"] = { type: "BOOLEAN", defaultValue: true };
  const calls = [];
  component.editComponentProperty = (key, values) => { calls.push([key, plain(values)]); return values.name; };
  const update = (input) => execute("componentProperties", { nodeId: component.id, ...input });
  await assert.rejects(update({ add: [{ name: "State", type: "VARIANT", defaultValue: "Default" }] }), /unsupported type/);
  await assert.rejects(update({ edit: [{ propertyName: "Size", defaultValue: "Large" }] }), /renaming only/);
  await assert.rejects(update({
    edit: [{ propertyName: "Size", newName: "Scale" }],
    references: [{ layerId: icon.id, property: "visible", propertyName: "Show" }],
  }), /reference rejected/);
  assert.deepEqual(calls, [["Size", { name: "Scale" }], ["Scale", { name: "Size" }]]);
});

test("componentProperties refuses variants and non-components", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { component } = propertyComponent(figma);
  component.parent = { type: "COMPONENT_SET", id: "9:set", children: [component] };
  await assert.rejects(execute("componentProperties", { nodeId: "9:1", add: [{ name: "x", type: "TEXT", defaultValue: "y" }] }), /is a variant/);
  await assert.rejects(execute("componentProperties", { nodeId: "9:4", add: [{ name: "x", type: "TEXT", defaultValue: "y" }] }), /is FRAME/);
});

function pagesFixture(figma, { failSwitch = false } = {}) {
  const existing = { id: "0:1", name: "Cover", type: "PAGE", selection: [], children: [] };
  figma.root = { children: [existing] };
  figma.currentPage = existing;
  let count = 1;
  figma.createPage = () => {
    count += 1;
    const page = { id: `0:${count}`, name: "Page", type: "PAGE", selection: [], children: [], removed: false, remove() { this.removed = true; figma.root.children.splice(figma.root.children.indexOf(this), 1); } };
    figma.root.children.push(page);
    return page;
  };
  figma.setCurrentPageAsync = async (page) => { if (failSwitch) throw new Error("switch refused"); figma.currentPage = page; };
}

test("createPage creates a page, rejects duplicates, and optionally switches to it", async () => {
  const { execute, figma } = await loadPluginHelpers();
  pagesFixture(figma);
  const quiet = plain(await execute("createPage", { name: "  Components " }));
  assert.equal(quiet.page.name, "Components");
  assert.equal(quiet.page.isCurrent, false);
  assert.equal(quiet.switched, false);
  assert.equal(figma.currentPage.id, "0:1");
  const switched = plain(await execute("createPage", { name: "Foundations", switchTo: true }));
  assert.equal(switched.page.isCurrent, true);
  assert.equal(figma.currentPage.name, "Foundations");
  await assert.rejects(execute("createPage", { name: "Cover" }), /already exists/);
  await assert.rejects(execute("createPage", { name: "   " }), /blank/);
  assert.deepEqual(figma.root.children.map((page) => page.name), ["Cover", "Components", "Foundations"]);
  const listed = plain(await execute("listPages", {}));
  assert.deepEqual(listed.map((page) => page.name), ["Cover", "Components", "Foundations"]);
});

test("createPage removes the page again if switching fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  pagesFixture(figma, { failSwitch: true });
  await assert.rejects(execute("createPage", { name: "New", switchTo: true }), /switch refused/);
  assert.deepEqual(figma.root.children.map((page) => page.name), ["Cover"]);
});

function layoutFrame(id, extra = {}) {
  return {
    id, name: id, type: "FRAME", layoutMode: "NONE", itemSpacing: 0, counterAxisSpacing: 0, layoutWrap: "NO_WRAP",
    paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0, primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "FIXED",
    primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", strokesIncludedInLayout: false, children: [], ...extra,
  };
}

test("setLayout changes only the supplied container fields", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frame = layoutFrame("4:1", { itemSpacing: 5, paddingLeft: 9 });
  configurePage(figma, [frame]);
  const result = plain(await execute("setLayout", {
    nodeId: "4:1", direction: "horizontal", primaryAxisSizing: "HUG", counterAxisSizing: "FIXED", primaryAxisAlign: "SPACE_BETWEEN", counterAxisAlign: "BASELINE",
    wrap: true, counterAxisSpacing: 12, padding: { top: 4, bottom: 6 }, strokesIncludedInLayout: true,
  }));
  assert.equal(frame.layoutMode, "HORIZONTAL");
  assert.equal(frame.primaryAxisSizingMode, "AUTO");
  assert.equal(frame.counterAxisSizingMode, "FIXED");
  assert.equal(frame.primaryAxisAlignItems, "SPACE_BETWEEN");
  assert.equal(frame.counterAxisAlignItems, "BASELINE");
  assert.equal(frame.layoutWrap, "WRAP");
  assert.equal(frame.counterAxisSpacing, 12);
  assert.deepEqual([frame.paddingTop, frame.paddingBottom, frame.paddingLeft, frame.paddingRight], [4, 6, 9, 0]);
  assert.equal(frame.itemSpacing, 5);
  assert.equal(frame.strokesIncludedInLayout, true);
  assert.equal(result.layout.layoutMode, "HORIZONTAL");
  assert.equal(result.changed.layoutWrap, "WRAP");
  await execute("setLayout", { nodeId: "4:1", padding: 20, direction: "vertical" });
  assert.deepEqual([frame.paddingTop, frame.paddingBottom, frame.paddingLeft, frame.paddingRight], [20, 20, 20, 20]);
  assert.equal(frame.layoutMode, "VERTICAL");
});

test("setLayout maps primary and counter sizing to the right axis for children of auto-layout frames", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const parent = layoutFrame("4:1", { layoutMode: "VERTICAL" });
  const child = layoutFrame("4:2", { layoutMode: "HORIZONTAL", layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED", layoutPositioning: "AUTO", layoutGrow: 0, layoutAlign: "INHERIT" });
  parent.children.push(child);
  configurePage(figma, [parent]);
  child.parent = parent;
  await execute("setLayout", { nodeId: "4:2", primaryAxisSizing: "FILL", counterAxisSizing: "HUG" });
  assert.equal(child.layoutSizingHorizontal, "FILL");
  assert.equal(child.layoutSizingVertical, "HUG");
  await execute("setLayout", { nodeId: "4:2", layoutGrow: 1, layoutAlign: "STRETCH", layoutPositioning: "ABSOLUTE", layoutSizingVertical: "FIXED" });
  assert.deepEqual([child.layoutGrow, child.layoutAlign, child.layoutPositioning, child.layoutSizingVertical], [1, "STRETCH", "ABSOLUTE", "FIXED"]);
});

test("setLayout works on a text child and rejects invalid combinations without writing", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const parent = layoutFrame("4:1", { layoutMode: "VERTICAL" });
  const text = { id: "4:3", name: "Text", type: "TEXT", layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED", layoutGrow: 0 };
  const loose = layoutFrame("4:4", { layoutMode: "VERTICAL" });
  const flat = layoutFrame("4:5");
  const rect = { id: "4:6", name: "Rect", type: "RECTANGLE" };
  const kid = layoutFrame("4:7", { layoutMode: "VERTICAL", layoutSizingVertical: "FIXED" });
  parent.children.push(text, kid);
  configurePage(figma, [parent, loose, flat, rect]);
  text.parent = parent;
  kid.parent = parent;
  await execute("setLayout", { nodeId: "4:3", layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" });
  assert.deepEqual([text.layoutSizingHorizontal, text.layoutSizingVertical], ["FILL", "HUG"]);
  const failures = [
    ["4:4", { primaryAxisSizing: "FILL" }, /FILL sizing needs a parent/],
    ["4:5", { itemSpacing: 4 }, /need auto-layout|needs auto-layout/],
    ["4:5", { direction: "none", padding: 4 }, /need auto-layout|needs auto-layout/],
    ["4:4", { wrap: true }, /horizontal/],
    ["4:4", { counterAxisSpacing: 3 }, /needs wrap/],
    ["4:4", { counterAxisAlign: "BASELINE" }, /horizontal/],
    ["4:6", { direction: "horizontal" }, /needs a frame/],
    ["4:6", { layoutGrow: 1 }, /inside an auto-layout frame/],
    ["4:3", { layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG", layoutGrow: 1, primaryAxisSizing: "FIXED" }, /need a frame/],
    ["4:7", { layoutSizingVertical: "HUG", primaryAxisSizing: "HUG" }, /conflicts/],
  ];
  for (const [nodeId, input, pattern] of failures) {
    await assert.rejects(execute("setLayout", { nodeId, ...input }), pattern, JSON.stringify(input));
    assert.equal(loose.layoutMode, "VERTICAL");
    assert.equal(loose.itemSpacing, 0);
    assert.equal(flat.layoutMode, "NONE");
    assert.equal(flat.itemSpacing, 0);
  }
  assert.equal(text.layoutGrow, 0);
});

test("setLayout restores earlier values if a later write throws", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frame = layoutFrame("4:1", { layoutMode: "HORIZONTAL", itemSpacing: 7, paddingLeft: 3 });
  let alignment = "MIN";
  Object.defineProperty(frame, "primaryAxisAlignItems", { get: () => alignment, set(value) { if (value === "MAX") throw new Error("alignment rejected"); alignment = value; } });
  configurePage(figma, [frame]);
  await assert.rejects(execute("setLayout", { nodeId: "4:1", itemSpacing: 20, padding: 11, primaryAxisAlign: "MAX" }), /alignment rejected/);
  assert.equal(frame.itemSpacing, 7);
  assert.equal(frame.paddingLeft, 3);
  assert.equal(frame.paddingTop, 0);
});

test("setLayout falls back to the single selected node and keeps setAutoLayout working", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frame = layoutFrame("4:1");
  const page = configurePage(figma, [frame]);
  page.selection = [frame];
  await execute("setLayout", { direction: "vertical", itemSpacing: 3 });
  assert.equal(frame.layoutMode, "VERTICAL");
  assert.equal(frame.itemSpacing, 3);
  const legacy = plain(await execute("setAutoLayout", { nodeId: "4:1", direction: "horizontal", itemSpacing: 6, padding: 2 }));
  assert.equal(legacy.layoutMode, "HORIZONTAL");
  assert.deepEqual([frame.itemSpacing, frame.paddingTop, frame.paddingLeft], [6, 2, 2]);
  page.selection = [];
  await assert.rejects(execute("setLayout", { itemSpacing: 1 }), /Select exactly one/);
});

function frameFactory(figma, page) {
  let nextId = 1;
  figma.createFrame = () => {
    const node = {
      id: `12:${nextId++}`, name: "", type: "FRAME", x: 0, y: 0, width: 100, height: 100, visible: true, opacity: 1, fills: [], strokes: [], children: [], removed: false, layoutMode: "NONE",
      paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0, itemSpacing: 0,
      resize(width, height) { this.width = width; this.height = height; },
      appendChild(child) {
        const previousIndex = child.parent?.children?.indexOf(child) ?? -1;
        if (previousIndex >= 0) child.parent.children.splice(previousIndex, 1);
        child.parent = this;
        this.children.push(child);
      },
      remove() { this.removed = true; const index = this.parent?.children?.indexOf(this) ?? -1; if (index >= 0) this.parent.children.splice(index, 1); },
    };
    page.appendChild(node);
    return node;
  };
}

test("createFrame accepts per-side padding, sizing and alignment while old inputs behave as before", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = configurePage(figma, []);
  frameFactory(figma, page);
  const legacy = plain(await execute("createFrame", { name: "Legacy", width: 100, height: 80, x: 0, y: 0, layout: "vertical", itemSpacing: 6, padding: 10 }));
  const legacyNode = page.children.find((node) => node.id === legacy.createdNodeIds[0]);
  assert.deepEqual([legacyNode.layoutMode, legacyNode.itemSpacing, legacyNode.paddingTop, legacyNode.paddingLeft], ["VERTICAL", 6, 10, 10]);
  assert.equal(legacyNode.primaryAxisSizingMode, undefined);
  const modern = plain(await execute("createFrame", {
    name: "Modern", width: 100, height: 80, x: 0, y: 200, layout: "horizontal", itemSpacing: 4, padding: 8, paddingTop: 2, paddingLeft: 16,
    primaryAxisSizing: "HUG", counterAxisSizing: "FIXED", primaryAxisAlign: "CENTER", counterAxisAlign: "MAX",
  }));
  const modernNode = page.children.find((node) => node.id === modern.createdNodeIds[0]);
  assert.deepEqual([modernNode.paddingTop, modernNode.paddingRight, modernNode.paddingBottom, modernNode.paddingLeft], [2, 8, 8, 16]);
  assert.deepEqual([modernNode.primaryAxisSizingMode, modernNode.counterAxisSizingMode, modernNode.primaryAxisAlignItems, modernNode.counterAxisAlignItems], ["AUTO", "FIXED", "CENTER", "MAX"]);
  const before = page.children.length;
  await assert.rejects(execute("createFrame", { name: "Bad", width: 10, height: 10, x: 0, y: 400, layout: "none", itemSpacing: 0, padding: 0, paddingTop: 4 }), /need auto-layout|needs auto-layout/);
  assert.equal(page.children.length, before);
});

test("composeFrame accepts the extra layout fields and text fillTokenId; old element inputs are unchanged", async () => {
  const { composeFrame, figma } = await loadPluginHelpers();
  const page = configurePage(figma, []);
  frameFactory(figma, page);
  const bound = [];
  figma.variables = {
    async getVariableByIdAsync(id) { return id === "VariableID:1:1" ? { id, resolvedType: "COLOR" } : null; },
    setBoundVariableForPaint(paint, field, variable) { bound.push(variable.id); return { ...paint, boundVariables: { [field]: { id: variable.id } } }; },
  };
  figma.createText = () => ({
    id: "12:text", name: "", type: "TEXT", fills: [], x: 0, y: 0, width: 50, height: 20, characters: "", removed: false, textCase: "ORIGINAL",
    resize(w, h) { this.width = w; this.height = h; }, remove() { this.removed = true; },
  });
  const result = await composeFrame({
    frame: { name: "Card", width: 300, height: 200, x: 0, y: 0, layout: "vertical", itemSpacing: 8, padding: 12, paddingBottom: 24, primaryAxisSizing: "HUG", counterAxisAlign: "CENTER" },
    elements: [
      { type: "frame", key: "row", name: "Row", width: 200, height: 40, x: 0, y: 0, layout: "horizontal", itemSpacing: 4, padding: 0, paddingLeft: 6, counterAxisSizing: "FIXED", primaryAxisAlign: "SPACE_BETWEEN" },
      { type: "frame", key: "plain", name: "Plain", width: 50, height: 40, x: 0, y: 0, layout: "none", itemSpacing: 0, padding: 0 },
      { type: "text", key: "title", parentKey: "row", text: "Hello", x: 0, y: 0, fontFamily: "Inter", fontStyle: "Regular", fontSize: 14, fillTokenId: "VariableID:1:1", spans: [] },
    ],
    archiveNodeIds: [], collisionPolicy: "report", audit: false, export: false,
  });
  assert.equal(result.ok, true);
  const root = page.children[0];
  assert.deepEqual([root.paddingTop, root.paddingBottom, root.primaryAxisSizingMode, root.counterAxisAlignItems], [12, 24, "AUTO", "CENTER"]);
  const row = root.children[0];
  assert.deepEqual([row.paddingLeft, row.paddingRight, row.layoutSizingVertical, row.primaryAxisAlignItems], [6, 0, "FIXED", "SPACE_BETWEEN"]);
  assert.equal(root.children[1].primaryAxisSizingMode, undefined);
  assert.deepEqual(bound, ["VariableID:1:1"]);
});

function svgImportFixture(figma, { failOn } = {}) {
  const frame = { id: "13:0", name: "Board", type: "FRAME", children: [], appendChild(child) { child.parent = this; this.children.push(child); }, removed: false };
  const page = configurePage(figma, [frame]);
  frame.parent = page;
  let next = 1;
  const imported = [];
  figma.createNodeFromSvg = (svg) => {
    if (failOn && imported.length + 1 === failOn) throw new Error("Figma could not parse the SVG");
    const wide = svg.includes('viewBox="0 0 60 30"');
    const node = {
      id: `13:${next++}`, name: "", type: "FRAME", x: 0, y: 0, width: wide ? 60 : 10, height: wide ? 30 : 10, svg, removed: false, children: [],
      resize(width, height) { this.width = width; this.height = height; },
      remove() { this.removed = true; const index = this.parent?.children?.indexOf(this) ?? -1; if (index >= 0) this.parent.children.splice(index, 1); },
    };
    page.appendChild(node);
    imported.push(node);
    return node;
  };
  figma.viewport.scrollAndZoomIntoView = () => {};
  return { page, frame, imported };
}

const wideSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 30"><rect width="60" height="30"/></svg>';
const squareSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

test("single SVG imports preserve one-axis proportions and permit explicit dimensions", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { imported } = svgImportFixture(figma);
  for (const dimensions of [{ width: 100 }, { height: 25 }, { width: 12, height: 18 }]) {
    await execute("importSvg", { name: "Sample", svg: wideSvg, x: 0, y: 0, ...dimensions });
  }
  assert.deepEqual(imported.map(({ width, height }) => [width, height]), [[100, 50], [50, 25], [12, 18]]);
});

test("SVG cleanup identifies a surviving import if removal is refused", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { imported } = svgImportFixture(figma, { failOn: 2 });
  const create = figma.createNodeFromSvg;
  figma.createNodeFromSvg = (svg) => {
    const node = create(svg);
    node.remove = () => { throw new Error("Removal refused"); };
    return node;
  };
  await assert.rejects(execute("importSvgFiles", { files: [{ name: "A", svg: wideSvg }, { name: "B", svg: wideSvg }] }), /cleanup incomplete.*13:1/);
  assert.equal(imported[0].removed, false);
});

test("importSvgFiles imports each file untouched, keeps proportions, parents and names them", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { frame, imported } = svgImportFixture(figma);
  const result = plain(await execute("importSvgFiles", { files: [
    { name: "flags/NZ", svg: wideSvg, sourcePath: "/flags/nz.svg", x: 5, y: 6, width: 120 },
    { name: "flags/AU", svg: wideSvg, height: 15, parentId: "13:0" },
    { name: "flags/XX", svg: squareSvg, width: 40, height: 20 },
    { name: "plain", svg: squareSvg },
  ] }));
  assert.equal(result.importedCount, 4);
  assert.deepEqual(result.createdNodeIds, imported.map((node) => node.id));
  assert.deepEqual(imported.map((node) => node.svg), [wideSvg, wideSvg, squareSvg, squareSvg]);
  assert.deepEqual(imported.map((node) => node.name), ["flags/NZ", "flags/AU", "flags/XX", "plain"]);
  assert.deepEqual([imported[0].width, imported[0].height, imported[0].x, imported[0].y], [120, 60, 5, 6]);
  assert.deepEqual([imported[1].width, imported[1].height], [30, 15]);
  assert.equal(imported[1].parent, frame);
  assert.deepEqual([imported[2].width, imported[2].height], [40, 20]);
  assert.deepEqual([imported[3].width, imported[3].height], [10, 10]);
  assert.equal(result.files[0].sourcePath, "/flags/nz.svg");
});

test("importSvgFiles imports nothing when any file fails validation, and cleans up when an import fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, imported } = svgImportFixture(figma);
  for (const [files, pattern] of [
    [[{ name: "a", svg: wideSvg }, { name: "b", svg: "not svg" }], /b has no <svg> markup/],
    [[{ name: "a", svg: wideSvg }, { name: "  ", svg: wideSvg }], /has no name/],
    [[{ name: "a", svg: wideSvg }, { name: "b", svg: wideSvg, parentId: "9:9" }], /b: .*not found/],
    [[{ name: "a", svg: wideSvg }, { name: "b", svg: wideSvg, width: -5 }], /width must be positive/],
    [[], /at least one file/],
  ]) {
    await assert.rejects(execute("importSvgFiles", { files }), pattern);
    assert.equal(imported.length, 0);
  }
  const failing = svgImportFixture(figma, { failOn: 3 });
  const before = failing.page.children.length;
  await assert.rejects(execute("importSvgFiles", { files: [{ name: "a", svg: wideSvg }, { name: "b", svg: wideSvg }, { name: "c", svg: wideSvg }] }), /could not parse.*Removed the 2 SVG imports/);
  assert.equal(failing.page.children.length, before);
  assert.ok(failing.imported.every((node) => node.removed));
  assert.equal(page.children.length, 1);
});

// ---------------------------------------------------------------------------
// Follow-up round: variants as instances, instance properties, unbinding, keys
// ---------------------------------------------------------------------------

function variantSetFixture(figma) {
  const page = configurePage(figma, []);
  const definitions = { "size": { type: "VARIANT", defaultValue: "md", variantOptions: ["sm", "md"] }, "state": { type: "VARIANT", defaultValue: "default", variantOptions: ["default", "hover"] }, "Label#1:0": { type: "TEXT", defaultValue: "Go" } };
  const set = { id: "20:0", key: "set-key", name: "Button", type: "COMPONENT_SET", remote: false, children: [], parent: page };
  Object.defineProperty(set, "componentPropertyDefinitions", { get: () => definitions });
  const instances = [];
  const makeVariant = (id, size, state) => {
    const variant = { id, key: `key-${id}`, name: `size=${size}, state=${state}`, type: "COMPONENT", remote: false, parent: set, variantProperties: { size, state }, description: "" };
    // Figma throws if a variant is asked for its own property definitions.
    Object.defineProperty(variant, "componentPropertyDefinitions", { get() { throw new Error("Can only get component property definitions of a component set or non-variant component"); } });
    variant.createInstance = () => {
      const instance = {
        id: `21:${instances.length + 1}`, name: variant.name, type: "INSTANCE", x: 0, y: 0, width: 10, height: 10, visible: true, opacity: 1,
        componentProperties: { size: { type: "VARIANT", value: size }, state: { type: "VARIANT", value: state }, "Label#1:0": { type: "TEXT", value: "Go" } },
        setProperties(values) { for (const [key, value] of Object.entries(values)) this.componentProperties[key] = { ...this.componentProperties[key], value }; },
        getMainComponentAsync: async () => variant,
      };
      page.appendChild(instance);
      instances.push(instance);
      return instance;
    };
    set.children.push(variant);
    return variant;
  };
  const variants = [makeVariant("20:1", "sm", "default"), makeVariant("20:2", "md", "default"), makeVariant("20:3", "md", "hover"), makeVariant("20:4", "sm", "hover")];
  set.defaultVariant = variants[1];
  page.children.push(set);
  figma.getNodeByIdAsync = async (id) => [set, ...variants].find((node) => node.id === id) ?? null;
  return { page, set, variants, instances };
}

test("exact instance reads separate a definition flag from the placed consumer's native exposure list", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const labelMain = variantComponent("9:1", "Label");
  const rowMain = variantComponent("9:2", "Row");
  const page = configurePage(figma, [labelMain, rowMain]);
  figma.getNodeByIdAsync = async (id) => page.findOne((node) => node.id === id);
  const definition = {
    type: "INSTANCE", id: "9:3", name: "Label", parent: rowMain, isExposedInstance: false,
    exposedInstances: [], getMainComponentAsync: async () => labelMain,
  };
  rowMain.children.push(definition);
  const write = await execute("setInstanceExposure", { componentId: rowMain.id, instanceId: definition.id, exposed: true });
  assert.equal(write.isExposedInstance, true);
  assert.equal(write.exposedInstancesOf, definition.id);
  assert.deepEqual(plain(write.exposedInstances), []);

  // Supply an independent consumer snapshot. No propagation is inferred.
  const row = { type: "INSTANCE", id: "9:4", name: "Row", isExposedInstance: false, getMainComponentAsync: async () => rowMain };
  page.appendChild(row);
  const child = { ...definition, id: "I9:4;9:3", parent: row, componentProperties: { "Title#9:1": { value: "private" } } };
  row.children = [child];
  row.exposedInstances = [child];
  const read = () => execute("queryPageNodes", { nodeIds: [rowMain.id, definition.id, row.id, child.id] });
  const { nodes } = plain(await read());
  assert.equal(nodes[0].exposedInstances, undefined);
  assert.deepEqual(nodes[1].exposureOwner, { type: "COMPONENT", id: rowMain.id });
  assert.equal(nodes[2].mainComponentId, rowMain.id);
  assert.equal(nodes[2].exposureOwner, null);
  assert.deepEqual(nodes[2].exposedInstances, [{ id: child.id, name: "Label" }]);
  assert.deepEqual(nodes[2].propertyKeys, []);
  assert.deepEqual(nodes[3].exposureOwner, { type: "INSTANCE", id: row.id });
  assert.deepEqual(nodes[3].propertyKeys, ["Title#9:1"]);
  assert.doesNotMatch(JSON.stringify(nodes), /private/);
  row.getMainComponentAsync = async () => {
    figma.currentPage = { id: "other" };
    return rowMain;
  };
  await assert.rejects(read(), /original page/);
});

const offFlags = { preserveScrollPosition: false, resetVideoPosition: false, resetScrollPosition: false, resetInteractiveComponents: false };

function interactionFixture(figma) {
  const { set, variants } = variantSetFixture(figma);
  const [source, over, down] = variants;
  const foreign = { trigger: { type: "ON_CLICK" }, actions: [
    { type: "URL", url: "https://example.org/private" }, { type: "BACK" },
  ] };
  source.reactions = [foreign];
  const writes = [];
  source.setReactionsAsync = async (value) => {
    writes.push(plain(value));
    source.reactions = plain(value).map((record) => {
      if (record.trigger.type === "ON_CLICK") return record;
      const action = { ...record.actions[0], ...offFlags };
      return record.trigger.type === "ON_HOVER" ? { ...record, action: record.actions[0], actions: [action] }
        : { trigger: record.trigger, action };
    });
  };
  const args = { sourceId: source.id, connections: [
    { trigger: "ON_HOVER", destinationId: over.id }, { trigger: "ON_PRESS", destinationId: down.id },
  ] };
  return { set, source, foreign, args, writes };
}

test("variant readback, retry and appending a missing edge agree on serialized defaults and legacy actions", async () => {
  const { execute, figma, activityForCommand } = await loadPluginHelpers();
  const { set, source, foreign, args, writes } = interactionFixture(figma);
  const add = (input = args) => execute("addVariantInteractions", input);
  const first = await add();
  assert.deepEqual(plain(first.mutatedNodeIds), [source.id]);
  assert.deepEqual(plain(first.connections.map((item) => item.added)), [true, true]);
  assert.deepEqual(writes[0][0], foreign);
  const retry = await add();
  assert.deepEqual(plain(retry.mutatedNodeIds), []);
  assert.deepEqual(plain(retry.connections.map((item) => item.added)), [false, false]);
  assert.equal(activityForCommand("queryPageNodes").mutating, false);
  const read = plain(await execute("queryPageNodes", { nodeIds: [set.id, source.id] }));
  assert.deepEqual(read.nodes[0].variants.map((n) => n.id), set.children.map((n) => n.id));
  assert.equal(read.nodes[0].variantCount, 4);
  assert.deepEqual(read.nodes[1].interactions, args.connections.map((item, i) => ({
    ...item, actionCount: 1, actionForm: i ? "action" : "both", flags: offFlags,
  })));
  assert.doesNotMatch(JSON.stringify(read), /private|URL|ON_CLICK/);
  assert.equal(writes.length, 1);
  const press = source.reactions.pop();
  source.reactions = [foreign, press];
  assert.deepEqual(plain((await add()).connections.map((item) => item.added)), [true, false]);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].slice(0, 2), [foreign, { trigger: press.trigger, actions: [press.action] }]);
});

test("variant diagnostics refuse non-default flags, inconsistent mirrors and foreign actions without disclosing payloads", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { source, foreign, args, writes } = interactionFixture(figma);
  const trigger = { type: "ON_PRESS" };
  const action = { type: "NODE", navigation: "CHANGE_TO", destinationId: args.connections[1].destinationId, transition: null };
  for (const [record, issue] of [
    ...Object.keys(offFlags).map((key) => [{ trigger, action: { ...action, [key]: true } }, "non-default-fields"]),
    [{ trigger, action: { ...action, futureFlag: false } }, "non-default-fields"],
    [{ trigger, action: { ...action, resetVideoPosition: 0 } }, "non-default-fields"],
    [{ trigger, action: { ...action, overlayRelativePosition: { x: 0, y: 0 } } }, "non-default-fields"],
    [{ trigger, actions: [action], action: { ...action, resetInteractiveComponents: true } }, "invalid-reaction"],
    [{ trigger, action, actions: [] }, "invalid-reaction"],
    [{ trigger, actions: [action, ...foreign.actions] }, "multiple-actions"],
    [{ trigger, action: foreign.actions[0] }, "not-change-to"],
    [{ trigger, action: { ...action, transition: { type: "DISSOLVE" } } }, "non-instant"],
  ]) {
    source.reactions = [foreign, record];
    await assert.rejects(execute("addVariantInteractions", args), /Conflicting|inconsistent|incomplete/);
    const read = await execute("queryPageNodes", { nodeIds: [source.id] });
    assert.equal(read.nodes[0].interactions[0].issue, issue);
    assert.equal(read.nodes[0].interactions[0].destinationId, null);
    assert.doesNotMatch(JSON.stringify(read), /private|URL|ON_CLICK/);
  }
  assert.equal(writes.length, 0);
});

test("normalized write recovery checks the entire ordered list before restoring", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { source, foreign, args, writes } = interactionFixture(figma);
  const save = source.setReactionsAsync;
  source.setReactionsAsync = async (records) => {
    await save(records);
    if (writes.length === 1) throw Error("Rejected after write");
  };
  await assert.rejects(execute("addVariantInteractions", args), /Rejected after write.*Previous value verified/);
  assert.equal(writes.length, 2);
  assert.deepEqual(source.reactions, [foreign]);
  source.setReactionsAsync = async (records) => {
    await save(records);
    source.reactions[0].actions.reverse();
  };
  await assert.rejects(execute("addVariantInteractions", args), /Outcome is unknown/);
  assert.equal(writes.length, 3);
  assert.deepEqual(source.reactions[0].actions, [...foreign.actions].reverse());
});

test("unknown partial write leaves a readable hover and a retry adds only the missing press", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { source, foreign, args, writes } = interactionFixture(figma);
  const save = source.setReactionsAsync;
  source.setReactionsAsync = (records) => save(records.slice(0, 2));
  await assert.rejects(execute("addVariantInteractions", args), /Outcome is unknown/);
  const [node] = (await execute("queryPageNodes", { nodeIds: [source.id] })).nodes;
  assert.equal(node.interactionCount, 1);
  assert.equal(node.interactions[0].destinationId, args.connections[0].destinationId);
  assert.equal(writes.length, 1);
  source.setReactionsAsync = save;
  const retry = await execute("addVariantInteractions", args);
  assert.deepEqual(plain(retry.connections.map((item) => item.added)), [false, true]);
  assert.equal(writes[1].length, 3);
  assert.deepEqual(writes[1][0], foreign);
});

test("component instances can be created from a variant ID, or a set ID with variantProperties", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { variants, set } = variantSetFixture(figma);
  const fromVariant = plain(await execute("createComponentInstance", { componentId: "20:3", x: 1, y: 2 }));
  assert.equal(fromVariant.instanceId, fromVariant.createdNodeIds[0]);
  assert.deepEqual(fromVariant.variantProperties, { size: "md", state: "hover" });
  assert.deepEqual(Object.keys(fromVariant.componentProperties), ["size", "state", "Label#1:0"]);
  assert.deepEqual(fromVariant.exposedPropertyKeys, ["size", "state", "Label#1:0"]);
  assert.equal(fromVariant.component.componentSet.id, "20:0");
  assert.ok("Label#1:0" in fromVariant.component.componentProperties);
  assert.equal(fromVariant.instance.name, "Button");

  const byProperties = plain(await execute("createComponentInstance", { componentId: set.id, variantProperties: { size: "sm", state: "hover" } }));
  assert.deepEqual(byProperties.variantProperties, { size: "sm", state: "hover" });
  const partial = plain(await execute("createComponentInstance", { componentId: set.id, variantProperties: { state: "hover" } }));
  assert.deepEqual(partial.variantProperties, { size: "md", state: "hover" });
  const defaulted = plain(await execute("createComponentInstance", { componentId: set.id }));
  assert.deepEqual(defaulted.variantProperties, { size: "md", state: "default" });
  const caseInsensitive = plain(await execute("createComponentInstance", { componentId: set.id, variantProperties: { Size: "sm" } }));
  assert.deepEqual(caseInsensitive.variantProperties, { size: "sm", state: "default" });
  const relative = plain(await execute("createComponentInstance", { componentId: "20:4", variantProperties: { state: "default" } }));
  assert.deepEqual(relative.variantProperties, { size: "sm", state: "default" });
  assert.equal(variants.length, 4);
});

test("variant instance requests that cannot be resolved create nothing", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, set } = variantSetFixture(figma);
  const before = page.children.length;
  await assert.rejects(execute("createComponentInstance", { componentId: set.id, variantProperties: { size: "xl" } }), /no variant matching/);
  await assert.rejects(execute("createComponentInstance", { componentId: set.id, variantProperties: { colour: "red" } }), /no variant property "colour"/);
  const standalone = { id: "20:9", name: "Solo", type: "COMPONENT", parent: page };
  const original = figma.getNodeByIdAsync;
  figma.getNodeByIdAsync = async (id) => (id === standalone.id ? standalone : original(id));
  await assert.rejects(execute("createComponentInstance", { componentId: standalone.id, variantProperties: { size: "sm" } }), /standalone component/);
  assert.equal(page.children.length, before);
});

test("asset discovery summarises variants using their component set's property definitions", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, set, variants, instances } = variantSetFixture(figma);
  const instance = variants[1].createInstance();
  figma.loadAllPagesAsync = async () => {};
  figma.root = { findAllWithCriteria: ({ types }) => [set, ...variants].filter((node) => types.includes(node.type)) };
  for (const kind of ["Paint", "Text", "Effect", "Grid"]) figma[`getLocal${kind}StylesAsync`] = async () => [];
  figma.variables = { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] };
  figma.getStyleByIdAsync = async () => null;
  const result = plain(await execute("listDesignSystemAssets", { scanLimit: 100, limit: 50 }));
  assert.equal(result.components.local.length, 4);
  assert.ok(result.components.local.every((component) => "Label#1:0" in component.componentProperties));
  assert.deepEqual(result.components.local[0].variantProperties, { size: "sm", state: "default" });
  assert.equal(result.components.used[0].usageCount, 1);
  assert.equal(page.children.includes(instance), true);
  assert.equal(instances.length, 1);
});

function instancePair(figma, { failOn } = {}) {
  const { page, variants } = variantSetFixture(figma);
  const swapTarget = { id: "20:50", name: "Icon", type: "COMPONENT" };
  const original = figma.getNodeByIdAsync;
  figma.getNodeByIdAsync = async (id) => (id === swapTarget.id ? swapTarget : original(id));
  const make = (fail) => {
    const instance = variants[1].createInstance();
    instance.componentProperties["Show#2:0"] = { type: "BOOLEAN", value: true };
    instance.componentProperties["Icon#3:0"] = { type: "INSTANCE_SWAP", value: "20:49" };
    const set = instance.setProperties;
    instance.setProperties = function (values) { if (fail && "Label#1:0" in values && values["Label#1:0"] === "boom") throw new Error("setProperties rejected"); return set.call(this, values); };
    return instance;
  };
  return { page, first: make(false), second: make(failOn), swapTarget, frame: { id: "20:60", name: "Frame", type: "FRAME" } };
}

test("setInstanceProperties sets variant, text, boolean and swap properties across a batch", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { first, second, swapTarget } = instancePair(figma);
  const result = plain(await execute("setInstanceProperties", { items: [
    { nodeId: first.id, properties: { Label: "Continue", Show: false, Icon: swapTarget.id, size: "sm" } },
    { nodeId: second.id, properties: { "Label#1:0": "Cancel", State: "hover" } },
  ] }));
  assert.equal(result.updatedCount, 2);
  assert.deepEqual(result.mutatedNodeIds, [first.id, second.id]);
  assert.equal(first.componentProperties["Label#1:0"].value, "Continue");
  assert.equal(first.componentProperties["Show#2:0"].value, false);
  assert.equal(first.componentProperties["Icon#3:0"].value, swapTarget.id);
  assert.equal(first.componentProperties.size.value, "sm");
  assert.equal(second.componentProperties.state.value, "hover");
  assert.equal(result.items[0].previous["Label#1:0"], "Go");
});

for (const [label, build, pattern] of [
  ["an unknown property", (a) => [{ nodeId: a.second.id, properties: { Nope: "x" } }], /not exposed on this instance/],
  ["a text value of the wrong type", (a) => [{ nodeId: a.second.id, properties: { Label: true } }], /needs a string/],
  ["a boolean given a string", (a) => [{ nodeId: a.second.id, properties: { Show: "yes" } }], /needs true or false/],
  ["a variant option that does not exist", (a) => [{ nodeId: a.second.id, properties: { size: "xl" } }], /no option "xl"/],
  ["a swap target that is not a component", (a) => [{ nodeId: a.second.id, properties: { Icon: "20:60" } }], /not a component ID/],
  ["a non-instance node", (a) => [{ nodeId: "20:0", properties: { Label: "x" } }], /not an INSTANCE/],
  ["a duplicate instance", (a) => [{ nodeId: a.second.id, properties: { Label: "x" } }, { nodeId: a.second.id, properties: { Label: "y" } }], /more than once/],
  ["an empty property set", (a) => [{ nodeId: a.second.id, properties: {} }], /no properties to set/],
]) {
  test(`setInstanceProperties changes nothing when the batch has ${label}`, async () => {
    const { execute, figma } = await loadPluginHelpers();
    const pair = instancePair(figma);
    const original = figma.getNodeByIdAsync;
    figma.getNodeByIdAsync = async (id) => (id === pair.frame.id ? pair.frame : original(id));
    const items = [{ nodeId: pair.first.id, properties: { Label: "Changed" } }, ...build(pair)];
    await assert.rejects(execute("setInstanceProperties", { items }), pattern);
    assert.equal(pair.first.componentProperties["Label#1:0"].value, "Go");
    assert.equal(pair.second.componentProperties["Label#1:0"].value, "Go");
  });
}

test("setInstanceProperties restores earlier instances if a later one fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { first, second } = instancePair(figma, { failOn: true });
  await assert.rejects(execute("setInstanceProperties", { items: [
    { nodeId: first.id, properties: { Label: "Changed", Show: false } },
    { nodeId: second.id, properties: { Label: "boom" } },
  ] }), /setProperties rejected/);
  assert.equal(first.componentProperties["Label#1:0"].value, "Go");
  assert.equal(first.componentProperties["Show#2:0"].value, true);
  assert.equal(second.componentProperties["Label#1:0"].value, "Go");
});

test("a later instance failure restores an earlier variable alias instead of its resolved text", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { first, second } = instancePair(figma, { failOn: true });
  const key = "Label#1:0";
  const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:0" };
  first.componentProperties[key].boundVariables = { value: alias };
  first.setProperties = (values) => {
    const value = values[key];
    first.componentProperties[key] = typeof value === "string"
      ? { type: "TEXT", value }
      : { type: "TEXT", value: "Go", boundVariables: { value } };
  };
  const update = () => execute("setInstanceProperties", { items: [
    { nodeId: first.id, properties: { Label: "Updated" } },
    { nodeId: second.id, properties: { Label: "boom" } },
  ] });
  await assert.rejects(update(), /setProperties rejected/);
  assert.deepEqual(first.componentProperties[key].boundVariables.value, alias);
  const write = first.setProperties;
  first.setProperties = (values) => { if (typeof values[key] === "string") write(values); };
  await assert.rejects(update(), /Inspect these instance properties.*21:1.Label#1:0/);
});

test("styleNode checks the stroke token before either form of fill removal", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
  const node = { id: "30:1", name: "Sample", type: "RECTANGLE", fills, strokes: [] };
  configurePage(figma, [node]);
  figma.variables = { getVariableByIdAsync: async () => null };
  for (const clear of [{ noFill: true }, { fillOpacity: 0 }]) {
    await assert.rejects(execute("styleNode", { nodeId: node.id, ...clear, strokeTokenId: "VariableID:1:0" }), /colour token/);
    assert.equal(node.fills, fills);
  }
  await execute("styleNode", { nodeId: node.id, noFill: true, strokeColor: "#336699" });
  assert.equal(node.fills.length, 0);
  assert.equal(node.strokes.length, 1);
});

test("rectangles and ellipses can be created with no fill; colours and tokens still apply opacity", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = configurePage(figma, []);
  const shape = () => { const node = { id: `30:${page.children.length + 1}`, name: "", type: "ELLIPSE", x: 0, y: 0, width: 10, height: 10, fills: [{ type: "SOLID", color: { r: 0.8, g: 0.8, b: 0.8 }, opacity: 1 }], strokes: [], resize(w, h) { this.width = w; this.height = h; }, remove() { this.removed = true; page.children.splice(page.children.indexOf(this), 1); } }; page.appendChild(node); return node; };
  figma.createEllipse = shape;
  figma.createRectangle = shape;
  figma.variables = {
    async getVariableByIdAsync(id) { return id === "VariableID:1:1" ? { id, resolvedType: "COLOR" } : null; },
    // Real Figma may reset the paint opacity when binding; mimic that.
    setBoundVariableForPaint(paint, field, variable) { return { ...paint, opacity: 1, boundVariables: { [field]: { id: variable.id } } }; },
  };
  const base = { name: "Shape", width: 10, height: 10, x: 0, y: 0 };
  const hidden = plain(await execute("createEllipse", { ...base, fillOpacity: 0, strokeColor: "#112233", strokeWeight: 2 }));
  assert.deepEqual(plain(page.children.find((node) => node.id === hidden.createdNodeIds[0]).fills), []);
  const noFill = plain(await execute("createRectangle", { ...base, noFill: true }));
  assert.deepEqual(plain(page.children.find((node) => node.id === noFill.createdNodeIds[0]).fills), []);
  const plainShape = plain(await execute("createRectangle", base));
  assert.equal(page.children.find((node) => node.id === plainShape.createdNodeIds[0]).fills.length, 1);
  const coloured = plain(await execute("createRectangle", { ...base, fillColor: "#FF0000", fillOpacity: 0.4 }));
  assert.equal(page.children.find((node) => node.id === coloured.createdNodeIds[0]).fills[0].opacity, 0.4);
  const tokenised = plain(await execute("createRectangle", { ...base, fillTokenId: "VariableID:1:1", fillOpacity: 0.25, strokeTokenId: "VariableID:1:1", strokeOpacity: 0.5 }));
  const tokenNode = page.children.find((node) => node.id === tokenised.createdNodeIds[0]);
  assert.equal(tokenNode.fills[0].opacity, 0.25);
  assert.equal(tokenNode.fills[0].boundVariables.color.id, "VariableID:1:1");
  assert.equal(tokenNode.strokes[0].opacity, 0.5);
  const fullToken = plain(await execute("createRectangle", { ...base, fillTokenId: "VariableID:1:1" }));
  assert.equal(page.children.find((node) => node.id === fullToken.createdNodeIds[0]).fills[0].opacity, 1);
  const before = page.children.length;
  await assert.rejects(execute("createRectangle", { ...base, noFill: true, fillColor: "#FFFFFF" }), /noFill cannot be combined/);
  assert.equal(page.children.length, before);
});

test("text unbinding preloads fonts and preserves styled ranges without rewriting characters", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const text = styledNode("5:3", "TEXT");
  const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:0" };
  text.boundVariables = { characters: alias };
  const writes = [];
  Object.defineProperty(text, "characters", { get: () => "Styled", set() { writes.push("characters"); } });
  text.setBoundVariable = (field, value) => { writes.push([field, value]); delete text.boundVariables[field]; };
  configurePage(figma, [text]);
  const unbind = () => execute("unbindVariables", { bindings: [{ nodeId: text.id, field: "characters" }] });
  figma.loadFontAsync = async () => { throw new Error("Unavailable font"); };
  await assert.rejects(unbind(), /Unavailable font/);
  assert.deepEqual(writes, []);
  figma.loadFontAsync = async () => { writes.push("font"); };
  text.boundVariables.characters = [alias, { ...alias, id: "VariableID:1:1" }];
  await assert.rejects(unbind(), /mixed text bindings/);
  text.boundVariables.characters = alias;
  await unbind();
  assert.deepEqual(writes, ["font", ["characters", null]]);
});

test("unbindVariables removes bindings, keeps resolved values, and preflights all targets", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Tokens");
  const radius = state.makeVariable("radius", collection, "FLOAT");
  const colour = state.makeVariable("colour", collection, "COLOR");
  const frame = bindableNode("5:1", { cornerRadius: 12, itemSpacing: 16 });
  frame.fills = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1, boundVariables: { color: { type: "VARIABLE_ALIAS", id: colour.id } } }];
  for (const field of ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "itemSpacing"]) frame.boundVariables[field] = { type: "VARIABLE_ALIAS", id: radius.id };
  configurePage(figma, [frame]);
  const result = plain(await execute("unbindVariables", { bindings: [
    { nodeId: "5:1", field: "cornerRadius" }, { nodeId: "5:1", field: "itemSpacing" }, { nodeId: "5:1", field: "fills" },
  ] }));
  assert.equal(result.unboundCount, 3);
  assert.deepEqual(frame.boundVariables, {});
  assert.equal(frame.itemSpacing, 16);
  assert.equal(frame.cornerRadius, 12);
  assert.equal(frame.fills[0].boundVariables, undefined);
  assert.deepEqual(plain(frame.fills[0].color), { r: 1, g: 0, b: 0 });

  const other = bindableNode("5:2");
  other.boundVariables.itemSpacing = { type: "VARIABLE_ALIAS", id: radius.id };
  configurePage(figma, [other]);
  for (const [bindings, pattern] of [
    [[{ nodeId: "5:2", field: "itemSpacing" }, { nodeId: "5:2", field: "opacity" }], /no variable bound to opacity/],
    [[{ nodeId: "5:2", field: "itemSpacing" }, { nodeId: "5:2", field: "fills" }], /has no variable bound/],
    [[{ nodeId: "5:2", field: "itemSpacing" }, { nodeId: "9:9", field: "itemSpacing" }], /9:9 was not found/],
    [[{ nodeId: "5:2", field: "itemSpacing" }, { nodeId: "5:2", field: "itemSpacing" }], /more than once/],
  ]) {
    await assert.rejects(execute("unbindVariables", { bindings }), pattern);
    assert.equal(other.boundVariables.itemSpacing.id, radius.id);
  }
});

test("unbindVariables re-binds earlier fields if a later one fails", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const state = variablesFixture(figma);
  const collection = state.makeCollection("Tokens");
  const spacing = state.makeVariable("space", collection, "FLOAT");
  const frame = bindableNode("5:1");
  frame.boundVariables.itemSpacing = { type: "VARIABLE_ALIAS", id: spacing.id };
  frame.boundVariables.opacity = { type: "VARIABLE_ALIAS", id: spacing.id };
  const setBound = frame.setBoundVariable;
  frame.setBoundVariable = function (field, variable) { if (field === "opacity" && variable === null) throw new Error("unbind rejected"); return setBound.call(this, field, variable); };
  configurePage(figma, [frame]);
  await assert.rejects(execute("unbindVariables", { bindings: [{ nodeId: "5:1", field: "itemSpacing" }, { nodeId: "5:1", field: "opacity" }] }), /unbind rejected/);
  assert.equal(frame.boundVariables.itemSpacing.id, spacing.id);
  assert.equal(frame.boundVariables.opacity.id, spacing.id);
});

test("duplicateNode can place the copy in a chosen parent at chosen coordinates", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const parent = { id: "40:1", name: "Row", type: "FRAME", children: [], appendChild(child) { const old = child.parent?.children?.indexOf(child) ?? -1; if (old >= 0) child.parent.children.splice(old, 1); child.parent = this; this.children.push(child); } };
  const source = { id: "40:2", name: "Flag", type: "FRAME", x: 100, y: 200, width: 10, height: 10, children: [], removed: false, remove() { this.removed = true; } };
  const page = configurePage(figma, [parent, source]);
  let next = 3;
  source.clone = function () { const copy = { ...this, id: `40:${next++}`, removed: false, remove() { this.removed = true; } }; page.appendChild(copy); return copy; };
  const offset = plain(await execute("duplicateNode", { nodeId: "40:2", offsetX: 16, offsetY: 16 }));
  const copy = page.findOne((node) => node.id === offset.createdNodeIds[0]);
  assert.deepEqual([copy.x, copy.y, copy.parent.id], [116, 216, "0:1"]);
  const inParent = plain(await execute("duplicateNode", { nodeId: "40:2", offsetX: 16, offsetY: 16, parentId: "40:1" }));
  const moved = parent.children.find((node) => node.id === inParent.createdNodeIds[0]);
  assert.deepEqual([moved.x, moved.y], [100, 200]);
  const placed = plain(await execute("duplicateNode", { nodeId: "40:2", offsetX: 16, offsetY: 16, parentId: "40:1", x: 4, y: 8, name: "Flag 2" }));
  const placedNode = parent.children.find((node) => node.id === placed.createdNodeIds[0]);
  assert.deepEqual([placedNode.x, placedNode.y, placedNode.name], [4, 8, "Flag 2"]);
  const before = page.children.length;
  await assert.rejects(execute("duplicateNode", { nodeId: "40:2", offsetX: 0, offsetY: 0, parentId: "9:9" }), /not found/);
  assert.equal(page.children.length, before);
});

function selectorFixture(figma) {
  const title = { id: "50:3", name: "Title", type: "TEXT", visible: true };
  const body = { id: "50:4", name: "Body copy", type: "TEXT", visible: true };
  const hidden = { id: "50:6", name: "Title hidden", type: "TEXT", visible: false };
  const nested = { id: "50:5", name: "Title nested", type: "TEXT", visible: true };
  const inner = { id: "50:7", name: "Inner", type: "GROUP", visible: true, children: [nested] };
  const card = { id: "50:1", name: "Card", type: "FRAME", visible: true, children: [title, body, hidden, inner] };
  const other = { id: "50:2", name: "Other", type: "FRAME", visible: true, children: [] };
  const section = { id: "50:8", name: "Title section", type: "SECTION", visible: true, children: [] };
  const page = configurePage(figma, [card, other, section]);
  for (const node of [title, body, hidden, inner]) node.parent = card;
  nested.parent = inner;
  return { page, ids: (result) => result.nodes.map((node) => node.id) };
}

test("queryPageNodes applies its selector instead of ignoring it, and keeps the old filters", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { ids } = selectorFixture(figma);
  const run = async (input) => ids(plain(await execute("queryPageNodes", { limit: 100, maxDepth: 4, includeHierarchy: false, ...input })));
  assert.deepEqual(await run({ selector: "TEXT" }), ["50:3", "50:4", "50:6", "50:5"]);
  assert.deepEqual(await run({ selector: "FRAME > TEXT[name*=Title]" }), ["50:3", "50:6"]);
  assert.deepEqual(await run({ selector: "FRAME TEXT[name*=Title]" }), ["50:3", "50:6", "50:5"]);
  assert.deepEqual(await run({ selector: "TEXT[name=Body copy]" }), ["50:4"]);
  assert.deepEqual(await run({ selector: 'TEXT[name^="Body"]' }), ["50:4"]);
  assert.deepEqual(await run({ selector: "TEXT[name$=hidden]" }), ["50:6"]);
  assert.deepEqual(await run({ selector: "TEXT[visible=false]" }), ["50:6"]);
  assert.deepEqual(await run({ selector: "[type=GROUP]" }), ["50:7"]);
  assert.deepEqual(await run({ selector: "FRAME > GROUP > TEXT" }), ["50:5"]);
  assert.deepEqual(await run({ selector: "TEXT", query: "title" }), ["50:3", "50:6", "50:5"]);
  assert.deepEqual(await run({ selector: "*", nodeTypes: ["SECTION"] }), ["50:8"]);
  assert.deepEqual(await run({ query: "title", nodeTypes: ["TEXT"] }), ["50:3", "50:6", "50:5"]);
  await assert.rejects(run({ selector: "TEXT:first-child" }), /Unsupported selector/);
  await assert.rejects(run({ selector: "TEXT[font=Inter]" }), /Unsupported selector attribute/);
  for (const selector of ["> TEXT", "FRAME > > TEXT", "TEXT[name]", "TEXT[name!=Body]", "TEXT[name='Body]", "TEXT[name=Body", "TEXT[visible=maybe]", "TEXT[type*=TEXT]"]) {
    await assert.rejects(run({ selector }), /Unsupported selector/);
  }
  figma.currentPage.children[0].children[1].name = "A > B";
  assert.deepEqual(await run({ selector: 'FRAME > TEXT[name="A > B"]' }), ["50:4"]);
});

test("getComponentKeys returns keys for ids and name prefixes, folding variants into their set", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { set, variants } = variantSetFixture(figma);
  const flagNz = { id: "60:1", key: "key-nz", name: "flags/NZ", type: "COMPONENT", description: "NZ flag", remote: false, parent: { type: "PAGE" } };
  const flagAu = { id: "60:2", key: "key-au", name: "Flags/AU", type: "COMPONENT", description: "", remote: false, parent: { type: "PAGE" } };
  const remote = { id: "60:3", key: "key-remote", name: "flags/XX", type: "COMPONENT", remote: true, parent: { type: "PAGE" } };
  const nodes = [set, ...variants, flagNz, flagAu, remote];
  figma.loadAllPagesAsync = async () => {};
  figma.root = { findAllWithCriteria: ({ types }) => nodes.filter((node) => types.includes(node.type)) };
  const original = figma.getNodeByIdAsync;
  figma.getNodeByIdAsync = async (id) => nodes.find((node) => node.id === id) ?? original(id);
  const byId = plain(await execute("getComponentKeys", { ids: ["20:0", "20:3", "60:1"] }));
  assert.equal(byId.count, 3);
  assert.equal(byId.components[0].key, "set-key");
  assert.deepEqual(byId.components[0].variants.map((variant) => variant.id), ["20:1", "20:2", "20:3", "20:4"]);
  assert.deepEqual(byId.components[0].preferredValue, { type: "COMPONENT_SET", key: "set-key" });
  assert.deepEqual(byId.components[1].variantProperties, { size: "md", state: "hover" });
  assert.equal(byId.components[1].componentSet.id, "20:0");
  assert.deepEqual(byId.components[2].preferredValue, { type: "COMPONENT", key: "key-nz" });
  const byPrefix = plain(await execute("getComponentKeys", { namePrefix: "flags/", limit: 10 }));
  assert.deepEqual(byPrefix.components.map((component) => component.name), ["flags/NZ", "Flags/AU"]);
  const combined = plain(await execute("getComponentKeys", { ids: ["60:1"], namePrefix: "flags/" }));
  assert.deepEqual(combined.components.map((component) => component.id), ["60:1", "60:2"]);
  const limited = plain(await execute("getComponentKeys", { namePrefix: "flags/", limit: 1 }));
  assert.equal(limited.truncated, true);
  assert.equal(limited.components.length, 1);
  await assert.rejects(execute("getComponentKeys", { ids: ["60:9"] }), /was not found/);
  await assert.rejects(execute("getComponentKeys", {}), /supply ids or namePrefix/);
  await assert.rejects(execute("getComponentKeys", { ids: Array.from({ length: 101 }, (_, index) => `1:${index}`) }), /at most 100/);
});

test("the follow-up commands are reported as mutating only when they write", async () => {
  const { activityForCommand } = await loadPluginHelpers();
  assert.equal(activityForCommand("setInstanceProperties").mutating, true);
  assert.equal(activityForCommand("unbindVariables").mutating, true);
  assert.equal(activityForCommand("getComponentKeys").mutating, false);
});

test("the plugin dispatcher validates design edits even without the MCP schemas", async () => {
  const { execute, activityForCommand, figma } = await loadPluginHelpers();
  let lookups = 0;
  figma.getNodeByIdAsync = async () => { lookups++; };
  for (const [name, input] of [
    ["setConstraints", { horizontal: "MIN", vertical: "MAX" }],
    ["setConstraints", { nodeId: "1:1", horizontal: "LEFT", vertical: "MAX" }],
    ["setConstraints", { nodeId: "1:1", horizontal: "MIN", vertical: "MAX", x: 0 }],
    ["setConstraints", { nodeId: { from: "a" }, horizontal: "MIN", vertical: "MAX" }],
    ["setVariableMode", { nodeId: "1:1", collectionId: "c" }],
    ["setVariableMode", { nodeId: "1:1", collectionId: "c", modeId: false }],
    ["setInstanceExposure", { componentId: "1:1", instanceId: "1:2", exposed: 1 }],
    ["addVariantInteractions", { sourceId: "1:1", connections: [{ trigger: "MOUSE_ENTER", destinationId: "1:2" }] }],
    ["addVariantInteractions", { sourceId: "1:1", connections: [{ trigger: "ON_PRESS", destinationId: "1:1" }] }],
    ["addVariantInteractions", { sourceId: "1:1", connections: [{ trigger: "ON_PRESS", destinationId: "1:2", actions: [] }] }],
  ]) {
    assert.equal(activityForCommand(name).mutating, true);
    await assert.rejects(execute(name, input), /fields|modeId|boolean|ON_PRESS|constraints/);
  }
  assert.equal(lookups, 0);
});

test("rename restores and verifies earlier names when a Figma setter rejects", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const [a, b] = renameFixture(figma);
  let title = b.name;
  Object.defineProperty(b, "name", { get: () => title, set(value) { title = value; if (value === "B") throw Error("rename rejected"); } });
  await assert.rejects(execute("renameNodes", { renames: [{nodeId:a.id, name:"A"}, {nodeId:b.id, name:"B"}] }), /Previous names verified/);
  assert.equal(a.name, "Old_A_300x250");
  assert.equal(b.name, "Old_B_300x250");
});

test("a variant set cannot silently move existing components out of another parent", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const components = [variantComponent("8:1", "Kind=A"), variantComponent("8:2", "Kind=B")];
  variantFixture(figma, components);
  components[1].parent = { id: "8:other", type: "FRAME" };
  await assert.rejects(execute("combineAsVariants", { componentIds: components.map(c => c.id), name: "Set" }), /share one parent/);
});

test("component property rename uses the new Figma key for refs, reporting and recovery", async () => {
  for (const shouldFail of [false, true]) {
    const { execute, figma } = await loadPluginHelpers();
    const { component, label } = propertyComponent(figma, { failReference: shouldFail });
    const original = "Label#1:0";
    component.componentPropertyDefinitions[original] = { type: "TEXT", defaultValue: "Old" };
    component.editComponentProperty = function(key, values) {
      const def = this.componentPropertyDefinitions[key];
      assert.ok(def, "must edit the current key");
      const newKey = values.name ? values.name + key.slice(key.lastIndexOf("#")) : key;
      delete this.componentPropertyDefinitions[key];
      this.componentPropertyDefinitions[newKey] = { ...def, defaultValue: values.defaultValue ?? def.defaultValue };
      return newKey;
    };
    const input = { nodeId: component.id, edit: [{propertyName:"Label", newName:"Title", defaultValue:"New"}], references:[{layerId:label.id, property:"characters", propertyName:"Label"}] };
    if (shouldFail) {
      input.add = [{ name:"Visible", type:"BOOLEAN", defaultValue:true }];
      input.references.push({layerId:"9:3", property:"visible", propertyName:"Visible"});
      await assert.rejects(execute("componentProperties", input), /reference rejected/);
      assert.deepEqual(Object.keys(component.componentPropertyDefinitions), [original]);
      assert.equal(component.componentPropertyDefinitions[original].defaultValue, "Old");
      assert.deepEqual(plain(label.componentPropertyReferences), {});
    } else {
      const result = await execute("componentProperties", input);
      assert.equal(result.edited[0].key, "Title#1:0");
      assert.equal(label.componentPropertyReferences.characters, "Title#1:0");
      assert.equal(result.references[0].propertyKey, "Title#1:0");
    }
  }
});

test("unbinding two paints on one node leaves both detached, not just the last", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const frame = bindableNode("5:1");
  frame.fills = [0.5,1].map(r => ({type:"SOLID",color:{r,g:0,b:0},opacity:r,boundVariables:{color:{type:"VARIABLE_ALIAS",id:"VariableID:2:1"}}}));
  configurePage(figma, [frame]);
  await execute("unbindVariables",{bindings:[0,1].map(paintIndex=>({nodeId:frame.id, field:"fills",paintIndex}))});
  assert.deepEqual(plain(frame.fills).map(p=>[p.color.r,p.opacity,p.boundVariables]),[[0.5,0.5,undefined],[1,1,undefined]]);
});

const frameStep = (id, name = id) => ({ id, action: "createFrame", input: { name, width: 100, height: 60, x: 0, y: 0, layout: "none", itemSpacing: 0, padding: 0 } });
const createdBy = (from, index = 0) => ({ from, index });
const convertStep = (nodeIds) => ({ id: "convert", action: "createComponents", input: { nodeIds } });
const placeStep = (from, index = 0) => ({ id: "place", action: "createComponentInstance", input: { componentId: createdBy(from, index), x: 0, y: 200 } });

function batchFixture(figma) {
  const { page } = componentFixture(figma);
  frameFactory(figma, page);
  const convert = figma.createComponentFromNode;
  figma.createComponentFromNode = (node) => {
    const component = convert(node);
    Object.defineProperty(component, "variantProperties", { get: () => Object.fromEntries(component.name.split(",").map(term => term.split("=").map(p => p.trim())).filter(term => term.length === 2)) });
    component.createInstance = () => {
      const instance = { id: "instance:" + component.id, parent: page, name: component.name, type: "INSTANCE", x: 0, y: 0, componentProperties: {} };
      page.appendChild(instance);
      return instance;
    };
    return component;
  };
  figma.getNodeByIdAsync = async (id) => page.findOne((node) => node.id === id);
  figma.combineAsVariants = (components, parent) => {
    const set = { id: "8:set", type: "COMPONENT_SET", name: "Set", children: [], parent, defaultVariant: components[0] };
    for (const component of components) {
      page.children.splice(page.children.indexOf(component), 1);
      component.parent = set;
      set.children.push(component);
    }
    page.appendChild(set);
    return set;
  };
  return page;
}

test("an ordered batch reuses the frame, component and instance handlers", async () => {
  const { execute, figma, activityForCommand } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const result = plain(await execute("runBatch", { pageId: page.id, steps: [frameStep("source"), convertStep([createdBy("source")]), placeStep("convert")] }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.completed.map(step => step.createdNodeIds), [["12:1"], ["12:1-c"], ["instance:12:1-c"]]);
  assert.deepEqual(page.children.map(node => node.type), ["COMPONENT", "INSTANCE"]);
  assert.equal(activityForCommand("runBatch").mutating, true);
});

test("stale frame references after conversion retain the new IDs and explain how to chain", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const result = plain(await execute("runBatch", { pageId: page.id, steps: [
    frameStep("draft"), convertStep([createdBy("draft")]),
    { id: "layout", action: "setLayout", input: { nodeId: createdBy("draft"), direction: "vertical" } },
    placeStep("convert"),
  ] }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.completed[1].createdNodeIds, ["12:1-c"]);
  assert.match(result.failed.error, /12:1 was not found.*createdNodeIds.*"from":"convert"/);
  assert.equal(result.failed.mayHaveChangedCanvas, false);
  assert.equal(result.unattempted[0].id, "place");
});

test("a different caller-specified order can lay out a frame, rename a sibling and place a chosen variant", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const steps = [
    frameStep("first", "State=Default"),
    { id: "layout", action: "setLayout", input: { nodeId: createdBy("first"), direction: "vertical", itemSpacing: 8 } },
    frameStep("second", "Unlabelled"),
    { id: "rename", action: "renameNodes", input: { renames: [{ nodeId: createdBy("second"), expectedName: "Unlabelled", name: "State=Error" }] } },
    convertStep([createdBy("first"), createdBy("second")]),
    { id: "variants", action: "combineAsVariants", input: { componentIds: [createdBy("convert"), createdBy("convert",1)], name: "Input" } },
    { ...placeStep("variants"), input: { ...placeStep("variants").input, variantProperties: { State: "Error" } } },
  ];
  const result = plain(await execute("runBatch", { pageId: page.id, steps }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.completed.map(step => step.id), steps.map(step => step.id));
  assert.equal(page.children[0].children[0].layoutMode, "VERTICAL");
  assert.equal(page.children[0].children[1].name, "State=Error");
  assert.deepEqual(result.completed.at(-1).createdNodeIds, ["instance:12:2-c"]);
});

test("ordered batch stops after a canvas rejection and never calls later steps", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const result = plain(await execute("runBatch", { pageId: page.id, steps: [
    frameStep("first"),
    { id: "stale", action: "renameNodes", input: { renames: [{ nodeId: createdBy("first"), expectedName: "Wrong", name: "New" }] } },
    frameStep("not_run"),
  ] }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.completed.map(step => step.id), ["first"]);
  assert.equal(result.failed.id,"stale");
  assert.match(result.failed.error,/expected name/);
  assert.deepEqual(result.unattempted.map(step => step.id),["not_run"]);
  assert.deepEqual(page.children.map(node => node.name),["first"]);
});

test("ordered batch rejects invalid references and wrong pages before any write", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  await assert.rejects(execute("runBatch", { pageId: "other", steps:[frameStep("first")] }), /page or connection changed/);
  await assert.rejects(execute("runBatch", { pageId: page.id, steps:[frameStep("first"), placeStep("later"),frameStep("later")] }), /Invalid reference/);
  await assert.rejects(execute("runBatch", { pageId: page.id, steps:[frameStep("first"), placeStep("first",1)] }), /Invalid reference/);
  await assert.rejects(execute("runBatch", { pageId: page.id, steps:[frameStep("first"), {id:"bad",action:"deleteNode",input:{}}] }), /Invalid batch action/);
  const rename = { id: "rename", action: "renameNodes", input: { renames: [{ nodeId: createdBy("first"), name: "Renamed", expectedName: "first" }] } };
  for (const more of [
    [frameStep("first")], [placeStep("first")],
    [convertStep([createdBy("first"), { from: "first" }])],
    [convertStep([{ from: "first", index: -1 }])],
    [convertStep([{ from: "first", field: "selection" }])],
    [rename, convertStep([createdBy("rename")])],
    [{ ...rename, input: { renames: [{ nodeId: createdBy("first"), name: "Renamed" }] } }],
    [{ id: "layout", action: "setLayout", input: { nodeId: "", direction: "horizontal" } }],
  ]) await assert.rejects(execute("runBatch", { pageId: page.id, steps: [frameStep("first"), ...more] }), /Invalid|cannot repeat|expectedName/);
  assert.equal(page.children.length,0);
});

test("plugin batch preflight checks constraint fields and references before creating any layer", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const pin = { nodeId: createdBy("ring"), horizontal: "STRETCH", vertical: "STRETCH" };
  const ring = frameStep("ring");
  ring.input.parentId = createdBy("card");
  for (const input of [
    { horizontal: "MIN", vertical: "MAX" }, { ...pin, layoutPositioning: "ABSOLUTE" },
    { ...pin, vertical: "BOTTOM" }, { ...pin, nodeId: " " }, { ...pin, nodeId: createdBy("missing") },
    { ...pin, nodeId: createdBy("ring", 1) }, { ...pin, nodeId: createdBy("card") },
  ]) {
    const steps = [frameStep("card"), ring, { id: "pin", action: "setConstraints", input }];
    await assert.rejects(execute("runBatch", { pageId: page.id, steps }), /fields|constraints|Invalid reference/);
    assert.equal(page.children.length, 0);
  }
});

test("batch constraints recheck ownership after resolving the exact target", async () => {
  let replaced = false;
  const { executeWithHeartbeat, figma } = await loadPluginHelpers({ fetchImpl: async () => ({
    status: replaced ? 409 : 204, ok: !replaced, json: async () => ({ error: "This plugin session was replaced by a newer Figma connection." }),
  }) });
  const page = batchFixture(figma);
  const node = { id: "9:1", type: "RECTANGLE", parent: { type: "FRAME", parent: page }, constraints: { horizontal: "MIN", vertical: "MIN" } };
  figma.getNodeByIdAsync = async () => { replaced = true; return node; };
  const input = { pageId: page.id, steps: [
    { id: "pin", action: "setConstraints", input: { nodeId: node.id, horizontal: "SCALE", vertical: "MAX" } },
  ] };
  const result = await executeWithHeartbeat("session", { name: "runBatch", input });
  assert.match(result.failed.error, /replaced/);
  assert.equal(result.failed.mayHaveChangedCanvas, false);
  assert.deepEqual(node.constraints, { horizontal: "MIN", vertical: "MIN" });
});

test("batch instance swaps use exact keys and local component IDs while standalone keys can import", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const { page, set, variants, instances } = variantSetFixture(figma);
  const key = "Icon#2:0";
  set.componentPropertyDefinitions[key] = { type: "INSTANCE_SWAP", defaultValue: variants[1].id };
  const local = variants[2];
  const remote = { id: "20:9", type: "COMPONENT", remote: true, name: "Remote" };
  page.appendChild(remote);
  const resolve = figma.getNodeByIdAsync;
  figma.getNodeByIdAsync = async (id) => id === "90:1" ? { id, type: "COMPONENT" } : resolve(id);
  const place = (componentProperties) => execute("runBatch", { pageId: page.id, steps: [{
    id: "place", action: "createComponentInstance", input: { componentId: variants[0].id, componentProperties, x: 0, y: 0 },
  }] });
  for (const properties of [{ [key]: "90:1" }, { [key]: remote.id }, { [key]: set.id }, { Icon: local.id }, { "Label#1:0": true }, { size: "sm" }]) {
    assert.equal((await place(properties)).ok, false);
    assert.equal(instances.length, 0);
  }
  assert.equal((await place({ [key]: local.id, "Label#1:0": "Continue" })).ok, true);
  assert.equal(instances[0].componentProperties[key].value, local.id);
  figma.importComponentByKeyAsync = async () => ({ ...remote, createInstance: variants[0].createInstance });
  const standalone = await execute("createComponentInstance", { componentKey: "library", x: 0, y: 0 });
  assert.equal(standalone.instanceId, instances[1].id);
});

test("batch ownership is rechecked after async instance lookup before a write", async () => {
  let replaced = false;
  const { executeWithHeartbeat, figma } = await loadPluginHelpers({ fetchImpl: async () => ({
    status: replaced ? 409 : 204, ok: !replaced, json: async () => ({ error: "This plugin session was replaced by a newer Figma connection." }),
  }) });
  const { page, variants, instances } = variantSetFixture(figma);
  figma.getNodeByIdAsync = async () => { replaced = true; return variants[0]; };
  const input = { pageId: page.id, steps: [
    { id: "place", action: "createComponentInstance", input: { componentId: variants[0].id, x: 0, y: 0 } },
    frameStep("never"),
  ] };
  const result = await executeWithHeartbeat("session", { name: "runBatch", input });
  assert.match(result.failed.error, /replaced/);
  assert.equal(result.unattempted[0].id, "never");
  assert.equal(instances.length, 0);
});

test("a partial conversion retains confirmed and uncertain IDs even if the undo boundary fails", async () => {
  const { execute, figma, commitCommandUndo } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const convert = figma.createComponentFromNode;
  figma.createComponentFromNode = (node) => {
    if (node.name === "second") throw new Error("Conversion refused");
    return convert(node);
  };
  const result = plain(await execute("runBatch", { pageId: page.id, steps: [
    frameStep("first"), frameStep("second"), convertStep([createdBy("first"), createdBy("second")]), placeStep("convert"),
  ] }));
  figma.commitUndo = () => { throw new Error("Undo refused"); };
  commitCommandUndo("runBatch", result);
  assert.match(result.undoWarning, /Undo refused.*0:1/);
  assert.equal(result.ok, false);
  assert.deepEqual(result.completed.map(({ id }) => id), ["first", "second"]);
  assert.deepEqual(result.failed.createdNodeIds, ["12:1-c"]);
  assert.deepEqual(result.failed.uncertainNodeIds, ["12:2"]);
  assert.deepEqual(result.unattempted.map(({ id }) => id), ["place"]);
  const successful = plain(await execute("runBatch", { pageId: page.id, steps: [frameStep("last")] }));
  commitCommandUndo("runBatch", successful);
  assert.equal(successful.ok, true);
  assert.equal(successful.completed[0].id, "last");
  assert.match(successful.undoWarning, /Undo refused/);
});

test("combine reports uncertain inputs or a created set according to where Figma failed", async () => {
  for (const afterCombine of [false, true]) {
    const { execute, figma } = await loadPluginHelpers();
    const components = [variantComponent("8:1", "State=A"), variantComponent("8:2", "State=B")];
    const { page } = variantFixture(figma, components);
    const refuse = () => { throw new Error("Native rejection"); };
    if (afterCombine) figma.viewport.scrollAndZoomIntoView = refuse;
    else figma.combineAsVariants = refuse;
    const componentIds = components.map((node) => node.id);
    const result = plain(await execute("runBatch", { pageId: page.id, steps: [
      { id: "set", action: "combineAsVariants", input: { name: "State", componentIds } }, placeStep("set"),
    ] }));
    assert.equal(result.ok, false);
    assert.deepEqual(result.failed.createdNodeIds, afterCombine ? ["8:set"] : []);
    assert.deepEqual(result.failed.mutatedNodeIds, afterCombine ? ["8:set", ...componentIds] : []);
    assert.deepEqual(result.failed.uncertainNodeIds, afterCombine ? [] : componentIds);
    assert.equal(result.unattempted[0].id, "place");
  }
});

test("an async page switch cannot place an instance on the next page", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const resolve = figma.getNodeByIdAsync;
  const nextPage = { ...page, id: "other", children: [] };
  figma.getNodeByIdAsync = async (id) => {
    const node = await resolve(id);
    figma.currentPage = nextPage;
    return node;
  };
  const result = plain(await execute("runBatch", {pageId:page.id,steps:[frameStep("first"),convertStep([createdBy("first")]),placeStep("convert"),frameStep("never")]}));
  assert.deepEqual(result.completed.map(step=>step.id),["first","convert"]);
  assert.equal(result.failed.id,"place");
  assert.deepEqual(result.unattempted.map(step=>step.id),["never"]);
  assert.equal(nextPage.children.length,0);
  assert.deepEqual(page.children.map(node=>node.type),["COMPONENT"]);
});

test("four already-imported logo frames can become one native theme-and-mark variant set", async () => {
  const { execute, figma } = await loadPluginHelpers();
  const page = batchFixture(figma);
  const assets = ["light-wordmark", "light-icon", "dark-wordmark", "dark-icon"];
  for (const file of assets) {
    const frame = figma.createFrame();
    frame.name = file;
    frame.children.push({ type: "VECTOR", id: "logo:" + file, parent: frame });
  }
  const nodeIds = page.children.map(node => node.id);
  const names = ["Theme=Light, Mark=Wordmark", "Theme=Light, Mark=Icon", "Theme=Dark, Mark=Wordmark", "Theme=Dark, Mark=Icon"];
  const result = plain(await execute("runBatch", { pageId: page.id, steps: [
    { id: "convert", action: "createComponents", input: { nodeIds, names } },
    { id: "logos", action: "combineAsVariants", input: { componentIds: nodeIds.map((_, index) => createdBy("convert",index)), name: "Brand/Logo" } },
    { ...placeStep("logos"), input: { ...placeStep("logos").input, variantProperties: { Theme: "Dark", Mark: "Icon" } } },
  ] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(page.children[0].name, "Brand/Logo");
  assert.deepEqual(page.children[0].children.map(node => node.name), names);
  assert.equal(page.children[0].children[3].children[0].id, "logo:dark-icon");
  assert.deepEqual(result.completed.at(-1).createdNodeIds, ["instance:12:4-c"]);
});

test("a failed initial session check cannot run a write, including generic transport failures", async () => {
  const {executeWithHeartbeat,figma} = await loadPluginHelpers({fetchImpl:async()=>{throw Error("Heartbeat offline");}});
  const node={id:"1:1",type:"FRAME",x:4};
  configurePage(figma,[node]);
  await assert.rejects(executeWithHeartbeat("session",{name:"moveResizeReparent",input:{nodeId:node.id,x:80}}),/Heartbeat offline/);
  assert.equal(node.x,4);
});

async function vectorFixture() {
  const { execute, figma, commitCommandUndo, activityForCommand } = await loadPluginHelpers();
  const state = vectorHost(figma);
  const name = "replaceVectorShapes";
  assert.equal(activityForCommand(name).mutating, true);
  state.figma = figma;
  state.run = async (verify = async () => {}) => {
    const result = await execute(name, state.input, undefined, verify);
    commitCommandUndo(name, result);
    assert.equal(state.listeners.size, 0);
    return plain(result);
  };
  return state;
}

test("vector replacement verifies all three native write paths on disposable geometry first", async () => {
  for (const nested of [true, false]) {
    const h = await vectorFixture();
    h.nestedOutline = nested;
    const capture = () => h.targets.map(({ id, name, constraints, x, y, fills, boundVariables, parent }) =>
      structuredClone({ id, name, constraints, x, y, fills, boundVariables, parent: parent.id }));
    const original = capture();
    const result = await h.run();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.completed.map((e) => [e.nodeId, e.method, e.outlined, e.after.width, e.after.height]), [
      [h.ids[0], "vectorPaths", false, 40, 40],
      [h.ids[1], "setVectorNetworkAsync", false, 55, 30],
      [h.ids[2], "vectorPaths", true, 34, 32],
    ]);
    assert.deepEqual(capture(), original);
    assert.equal(h.outlines, 1);
    assert.equal(h.undo, 1);
    assert.equal(h.page.children.length, 3);
    assert.deepEqual(h.writes, [[h.ids[0], "paths", 3], [h.ids[1], "network", 3], [h.ids[2], "paths", 3]]);
    const unchanged = await h.run();
    assert.deepEqual(unchanged.completed.map((entry) => entry.method), ["unchanged", "unchanged", "unchanged"]);
    assert.equal(h.writes.length, 3);
    assert.equal(h.undo, 1);
  }
});

test("native SVG import permits only invisible wrapper fills", async () => {
  const wrapperPaint = { type: "SOLID", visible: false, opacity: 1, color: { r: 1, g: 1, b: 1 } };
  const h = await vectorFixture();
  h.onImport = (_n, frame) => { frame.fills = [wrapperPaint]; };
  const accepted = await h.run();
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.completed.length, 3);
  assert.deepEqual(accepted.uncertainTemporaryNodeIds, []);
  for (const fills of [[{ ...wrapperPaint, visible: true }], [{ ...wrapperPaint, visible: undefined }], Symbol("mixed")]) {
    const bad = await vectorFixture();
    bad.onImport = (_n, frame, i) => { if (i === 2) frame.fills = fills; };
    const rejected = await bad.run();
    assert.equal(rejected.failed?.phase, "import");
    assert.deepEqual(rejected.unattemptedNodeIds, bad.ids);
    assert.deepEqual(bad.writes, []);
    assert.deepEqual(rejected.uncertainTemporaryNodeIds, []);
  }
});

test("vector replacement rejects duplicate, oversized and unsafe wire inputs before creating nodes", async () => {
  const h = await vectorFixture();
  const original = h.items[1];
  h.items[1] = h.items[0];
  await assert.rejects(h.run(), /unique/);
  for (const bad of [
    { path: "/local.svg" }, { script: "forbidden" }, { bounds: "stretch" }, { outlineStroke: "false" },
    { svg: "é".repeat(1024 * 1024 + 1) }, { svg: vectors.multiple }, { svg: vectors.stroke },
    { svg: vectors.square, outlineStroke: true },
    ...['transform="scale(2)"', 'fill="url(#gradient)"', 'style="background:red"', 'onload="x"', 'stroke="#000"']
      .map((attr) => ({ svg: vectors.triangle.replace("<path ", "<path " + attr + " ") })),
    ...["M0 0L1 1ZM2 2L3 3Z", "M0 0L100001 1Z", "M0 0L1e900 10Z", "M0 0L1 1", "M NaN 0L1 2Z", " "]
      .map((d) => ({ svg: vectors.square.replace(/ d="[^"]+"/, ' d="' + d + '"') })),
    { svg: vectors.wide.replace('width="55"', 'width="44"') },
  ]) {
    h.items[1] = { ...original, ...bad };
    const result = await h.run();
    assert.equal(result.failed?.nodeId, original.nodeId, JSON.stringify(result));
    assert.equal(result.failed.phase, "preflight");
    assert.deepEqual(result.unattemptedNodeIds, h.ids);
  }
  assert.equal(h.imports, 0);
  assert.equal(h.undo, 0);
});

test("vector replacement preflights every target and rejects protected, ambiguous or off-page artwork", async () => {
  for (const change of [
    (n) => { n.type = "RECTANGLE"; }, (n) => { n.name = "Stale"; }, (n) => { n.removed = true; },
    (n) => { n.parent.remote = true; }, (n) => { n.parent.locked = true; }, (n) => { n.locked = true; },
    (n) => { n.parent.parent = { type: "PAGE", id: "5:2" }; },
    ...["SLOT", "INSTANCE", "BOOLEAN_OPERATION", "GROUP"].map((type) => (n) => { n.parent.type = type; }),
    (n) => { n.parent.layoutMode = "HORIZONTAL"; }, (n) => { n.matrix = [[-1, 0, 10], [0, 1, 10]]; },
    (n) => { n.strokes = n.fills; }, (n) => { n.fills.push(n.fills[0]); }, (n) => { n.fills = Symbol("mixed"); },
    (n) => { n.paths.push(n.paths[0]); }, (n) => { n.paths = []; }, (n) => { n.width = 0; },
    (n) => { n.vectorNetwork.regions[0].fillStyleId = "independent"; },
    (n) => { n.constraints = {}; }, (n) => { n.boundVariables.width = { id: "width" }; },
  ]) {
    const h = await vectorFixture();
    change(h.targets[2]);
    const r = await h.run();
    assert.equal(r.failed?.nodeId, h.ids[2], change.toString());
    assert.deepEqual(r.unattemptedNodeIds, h.ids);
    assert.equal(h.imports, 0);
    assert.equal(h.undo, 0);
  }
});

test("a bad later reduction, drift or unavailable network API leaves every vector untouched", async () => {
  for (const change of [
    (h) => { h.items[1].bounds = "match"; }, (h) => { h.targets[1].setVectorNetworkAsync = null; },
    (h) => { h.noOutline = true; }, (h) => { h.onOutline = (node) => { node.type = "GROUP"; }; },
    (h) => { h.onOutline = (node) => { node.paths.push(node.paths[0]); }; },
    (h) => { h.afterWrite = (n, tmp) => { if (tmp && n.width === 55) n.x++; }; },
    ...[
      (n, frame) => { frame.children.push({ id: "extra", remove() { this.removed = true; } }); },
      (n) => { n.matrix = [[0, 1, 0], [-1, 0, 0]]; }, (n) => { n.fills[0].type = "IMAGE"; },
      (n) => { n.paths[0].data = "M0 NaNL10 10Z"; }, (n) => { n.height = Infinity; },
      (n) => { n.fillGeometry = []; }, (n) => { n.vectorNetwork.segments[0].end = 2; },
      (n) => { for (const vertex of n.vectorNetwork.vertices) vertex.y = vertex.x; },
      (n) => { n.vectorNetwork.segments[0].end = 10; }, (n) => { n.vectorNetwork.vertices[0].y = NaN; },
      (n) => { n.vectorNetwork.regions[0].fills = [{ type: "GRADIENT_LINEAR" }]; },
    ].map((bad) => (h) => { h.onImport = (n, frame, i) => { if (i === 2) bad(n, frame); }; }),
  ]) {
    const h = await vectorFixture();
    change(h);
    const result = await h.run();
    assert.equal(result.failed?.phase, "import", change.toString());
    assert.deepEqual(result.unattemptedNodeIds, h.ids);
    assert.deepEqual(result.uncertainTemporaryNodeIds, []);
    assert.ok(h.temporary.every((node) => node.removed));
    assert.deepEqual(h.writes, []);
    assert.equal(h.undo, 0);
  }
});

test("vector replacement reports exact surviving synthetic IDs and never writes through an unverified cleanup", async () => {
  for (const kind of ["child", "outline", "probe", "frame"]) {
    const h = await vectorFixture();
    h.onImport = (child, frame) => {
      child.keep = kind === "child";
      frame.keep = kind === "frame";
    };
    h.onOutline = (node) => { node.keep = kind === "outline"; };
    h.afterWrite = (n, tmp) => { if (tmp && kind === "probe") n.keep = true; };
    const result = await h.run();
    assert.match(result.failed.error, /cleanup/);
    const remaining = h.temporary.filter((n) => !n.removed).map((n) => n.id);
    assert.ok(remaining.length);
    assert.deepEqual(result.uncertainTemporaryNodeIds, remaining);
    assert.deepEqual(result.uncertainNodeIds, []);
    assert.deepEqual(result.unattemptedNodeIds, h.ids);
    assert.deepEqual(h.writes, []);
  }
});

test("vector replacement rechecks page, file, session and the whole snapshot after staging", async () => {
  for (const drift of [
    (h) => { h.figma.fileKey = "different"; }, (h) => { h.pageChanged(); },
    (h) => { h.figma.currentPage = { id: "7:1" }; }, (h) => { h.targets[2].parent.remote = true; },
    (h) => { h.targets[2].x++; }, (h) => { h.targets[2].fills[0].boundVariables.color.id = "new"; },
    (h) => { h.targets[2].paths[0].data = "M0 0L40 0L0 40Z"; }, () => { throw Error("Lost session"); },
  ]) {
    const h = await vectorFixture();
    const result = await h.run(async () => { if (h.imports === 3) drift(h); });
    assert.equal(result.ok, false);
    assert.equal(result.failed.phase, "preflight");
    assert.ok(h.temporary.every((node) => node.removed));
    assert.deepEqual(result.unattemptedNodeIds, h.ids);
    assert.deepEqual(h.writes, []);
  }
});

test("vector replacement stops on a stale next target after a verified write", async () => {
  const h = await vectorFixture();
  const r = await h.run(async () => { if (h.writes.length) h.targets[1].locked = true; });
  assert.deepEqual(r.completed.map((entry) => entry.nodeId), [h.ids[0]]);
  assert.equal(r.failed.nodeId, h.ids[1]);
  assert.deepEqual(r.uncertainNodeIds, []);
  assert.deepEqual(r.unattemptedNodeIds, h.ids.slice(1));
  assert.equal(h.undo, 1);
});

test("vector replacement keeps verified IDs, marks the attempted setter uncertain and stops without replay", async () => {
  for (const damage of [
    () => { throw Error("Rejected after mutation"); }, (n) => { n.name = "unexpected"; },
    (n) => { n.x++; }, (n) => { n.width++; }, (n) => { n.paths[0].windingRule = "EVENODD"; },
    (n) => { n.constraints.vertical = "MIN"; }, (n) => { n.fills[0].color.r = 1; },
    (n) => { n.fills[0].boundVariables.color.id = "wrong"; }, (n) => { n.boundVariables = {}; },
    (n) => { n.removed = true; }, (n, h) => h.pageChanged(),
  ]) {
    const h = await vectorFixture();
    h.afterWrite = (n) => { if (n === h.targets[1]) damage(n, h); };
    h.figma.commitUndo = () => { throw Error("undo unavailable"); };
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.equal(r.failed.phase, "write");
    assert.deepEqual(r.completed.map((entry) => entry.nodeId), [h.ids[0]]);
    assert.deepEqual(r.uncertainNodeIds, [h.ids[1]]);
    assert.deepEqual(r.unattemptedNodeIds, [h.ids[2]]);
    assert.match(r.undoWarning, /undo unavailable/);
    assert.deepEqual(h.writes.map(([id]) => id), h.ids.slice(0, 2));
  }
  const h = await vectorFixture();
  h.targets[0].ignoreWrite = true;
  const unchanged = await h.run();
  assert.deepEqual(unchanged.uncertainNodeIds, [h.ids[0]]);
  assert.equal(h.writes.length, 1);
});

test("vector imports report unreturned native creations without assuming ownership of unrelated nodes", async () => {
  const h = await vectorFixture();
  h.onImport = (_n, _frame, i) => { if (i === 2) throw Error("Native failure before return"); };
  const result = await h.run();
  assert.match(result.failed.error, /cleanup.*Native failure/);
  assert.deepEqual(result.uncertainTemporaryNodeIds, h.temporary.slice(-2).map((n) => n.id));
  assert.ok(h.temporary.slice(-2).every((n) => !n.removed));
  assert.deepEqual(result.unattemptedNodeIds, h.ids);
  assert.deepEqual(h.writes, []);
});
