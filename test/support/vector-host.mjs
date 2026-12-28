// Exercise the actual dispatcher against a small simulated document. The API
// supplies normalised geometry for our fixtures, not a substitute SVG renderer.
import assert from "node:assert/strict";
import { vectors } from "./vector-fixtures.mjs";

const square = "M0 0L40 0L40 40L0 40Z";
const triangle = "M0 40L20 0L40 40Z";
const wide = "M0 30L28 0L55 30Z";
const outline = "M0 32L17 0L34 32L30 32L17 8L4 32Z";
const path = (data, windingRule = "NONZERO") => [{ data, windingRule }];
const alias = { type: "VARIABLE_ALIAS", id: "VariableID:2:9" };
const paint = () => ({ type: "SOLID", color: { r: 0, g: 0, b: 0 } });

export function vectorHost(figma) {
  const page = figma.currentPage;
  page.type = "PAGE";
  page.children ??= [];
  const nodes = new Map();
  const state = { writes: [], temporary: [], imports: 0, outlines: 0, undo: 0 };
  const listeners = new Set();
  let serial = 0;
  Object.assign(figma, {
    on(event, fn) { assert.equal(event, "currentpagechange"); listeners.add(fn); },
    off(event, fn) { assert.equal(event, "currentpagechange"); assert.ok(listeners.delete(fn)); },
    getNodeByIdAsync: async (id) => nodes.get(id) ?? null,
    commitUndo() { state.undo++; },
  });
  state.pageChanged = () => listeners.forEach((fn) => fn());
  function add(type, parent, transient) {
    const node = { type, parent, id: "77:" + ++serial, name: "Mark", remote: false, removed: false,
      x: 10, y: 10, fills: [], strokes: [], children: [],
      get relativeTransform() { return this.matrix ?? [[1, 0, this.x], [0, 1, this.y]]; },
      remove() {
        assert.ok(transient, "original removed");
        if (this.keep) return;
        for (const child of [...this.children]) child.remove();
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
        nodes.delete(this.id);
        this.removed = true;
      },
    };
    parent.children.push(node);
    nodes.set(node.id, node);
    if (transient) state.temporary.push(node);
    return node;
  }
  function vector(parent, data, transient = true) {
    const node = add("VECTOR", parent, transient);
    function geometry(paths) {
      node.paths = structuredClone(paths);
      const vertices = [...paths[0].data.matchAll(/[ML](\d+) (\d+)/g)].map(([, x, y]) => ({ x: +x, y: +y }));
      const segments = vertices.map((_, i) => ({ start: i, end: (i + 1) % vertices.length }));
      node.vectorNetwork = { vertices, segments, regions: [{ windingRule: "NONZERO", loops: [segments.map((_, i) => i)] }] };
      node.width = Math.max(...vertices.map((v) => v.x));
      node.height = Math.max(...vertices.map((v) => v.y));
    }
    function write(paths, method) {
      if (!transient) {
        assert.ok(state.temporary.every((n) => n.removed), "temporary node still present at first write");
        state.writes.push([node.id, method, state.imports]);
      }
      if (!node.ignoreWrite) geometry(paths);
      state.afterWrite?.(node, transient);
    }
    Object.defineProperty(node, "vectorPaths", {
      get: () => node.paths, set: (value) => write(value, "paths"),
    });
    node.setVectorNetworkAsync = async (network) => {
      assert.equal(network.regions[0].fills, undefined);
      assert.equal(network.regions[0].fillStyleId, undefined);
      assert.equal(network.vertices[2].x, 55);
      write(path(wide), "network");
    };
    node.fills = [paint()];
    node.constraints = { horizontal: "MIN", vertical: "CENTER" };
    geometry(path(data));
    return node;
  }
  const targets = Array.from({ length: 3 }, () => {
    const n = vector(add("COMPONENT", page, false), square, false);
    n.fills[0].boundVariables = { color: { ...alias } };
    n.boundVariables = { fills: [{ ...alias }] };
    return n;
  });
  figma.createNodeFromSvg = (svg) => {
    state.imports++;
    const frame = add("FRAME", page, true);
    const source = vector(frame, svg === vectors.wide ? wide : svg === vectors.square ? square : triangle);
    if (svg === vectors.wide) source.vectorNetwork.regions[0].fills = source.fills;
    if (svg === vectors.stroke) {
      Object.assign(source, { paths: path("M0 28L15 0L30 28", "NONE"), fills: [], strokes: [paint()], strokeWeight: 4,
        outlineStroke() {
          state.outlines++;
          if (state.noOutline) return null;
          const result = vector(state.nestedOutline ? frame : page, outline);
          state.onOutline?.(result);
          return result;
        },
      });
    }
    state.onImport?.(source, frame, state.imports);
    return frame;
  };
  figma.createVector = () => vector(page, square);
  const items = ["triangle", "wide", "stroke"].map((key, i) => ({
    nodeId: targets[i].id, expectedName: "Mark", svg: vectors[key], bounds: i ? "intrinsic" : "match", outlineStroke: i === 2,
  }));
  return Object.assign(state, { targets, items, ids: targets.map((n) => n.id),
    input: { pageId: page.id, fileKey: null, items }, listeners, page });
}
