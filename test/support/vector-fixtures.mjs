// node test/support/vector-fixtures.mjs --scratch only writes disposable local
// SVG files and prints a template. It never starts a bridge or opens a document.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function artwork(path, width = 40, height = 40) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${path}</svg>`;
}

export const vectors = {
  square: artwork('<path d="M0 0L40 0L40 40L0 40Z" fill="#000"/>'),
  triangle: artwork('<path d="M0 40L20 0L40 40Z" fill="#000"/>'),
  wide: artwork('<path d="M0 30L28 0L55 30Z" fill="#000"/>', 55, 30),
  stroke: artwork('<path d="M5 34L20 6L35 34" fill="none" stroke="#000" stroke-width="4"/>'),
  multiple: artwork('<path d="M0 0L10 0L0 10Z"/><path d="M20 20L30 20L30 30Z"/>'),
};

export async function scratchVectors() {
  const dir = await mkdtemp(join(tmpdir(), "vector-scratch-"));
  const paths = {};
  for (const [name, content] of Object.entries(vectors)) {
    paths[name] = join(dir, name + ".svg");
    await writeFile(paths[name], content);
  }
  return { dir, paths };
}

if (process.argv.includes("--scratch")) {
  const { paths } = await scratchVectors();
  console.log("Start with a fresh private draft and three mains using", paths.square);
  console.log("Use this as the last item for the rejection check", paths.multiple);
  console.log("Substitute verified IDs in figma_replace_vector_shapes");
  console.log(JSON.stringify({
    contextId: "<plugin.batchContextId>", pageId: "<plugin.pageId>",
    items: [
      { nodeId: "<first Mark>", expectedName: "Mark", path: paths.triangle },
      { nodeId: "<second Mark>", expectedName: "Mark", path: paths.wide, bounds: "intrinsic" },
      { nodeId: "<third Mark>", expectedName: "Mark", path: paths.stroke, outlineStroke: true, bounds: "intrinsic" },
    ],
  }, null, 2));
}
