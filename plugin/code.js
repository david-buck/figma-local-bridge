let bridgeGeneration = 0;
let panelChannel;
const bridgeUrl = "http://localhost:3846";
const pluginVersion = "1.3.0";
const bridgeClientId = `figma-client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const designEdits = new Set(["setVariableMode", "setInstanceExposure", "addVariantInteractions", "setConstraints"]);
const mutatingCommands = new Set([
  "moveResizeReparent", "renameNodes", "updateText", "setTextCase", "deleteNode", "duplicateNode",
  "createSection", "createFrame", "createText", "createRectangle", "createEllipse",
  "importSvg", "styleNode", "createColorTokens", "setAutoLayout",
  "applyCopyUpdates", "setTextFrame", "splitTextBlock",
  "archiveNodes", "composeFrame", "copyStyleFromNode", "copyImageFill", "placeLocalImage",
  "createComponentInstance", "applyDesignStyle",
  "createVariables", "bindVariables", "createTextStyles", "createEffectStyles", "createPaintStyles", "applyStyles",
  "createComponents", "combineAsVariants", "componentProperties", "createPage", "setLayout", "setDescription", "importSvgFiles",
  "setInstanceProperties", "unbindVariables", "runBatch", "replaceVectorShapes", ...designEdits,
]);

function postPanelMessage(message) {
  if (panelChannel) figma.ui.postMessage({ ...message, panelChannel });
}

function bridgeStatus(kind) {
  postPanelMessage({ type: "bridge-status", kind, pluginVersion });
}

// The file name is only for this panel. Some plugin contexts deny access
// to the document name, even though the current page is readable.
let lastFileName, lastPageName;
function updatePanelContext() {
  let fileName;
  try { fileName = figma.root?.name?.trim(); } catch (_) {}
  const pageName = figma.currentPage.name;
  if (fileName === lastFileName && pageName === lastPageName) return;
  lastFileName = fileName;
  lastPageName = pageName;
  postPanelMessage({ type: "bridge-context", fileName, pageName });
}

function commandLabel(name) {
  if (name === "moveResizeReparent") return "Adjust layer";
  if (name === "prepareReviewData") return "Prepare review";
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/\bpng\b/g, "PNG")
    .replace(/\bsvg\b/g, "SVG");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const readCommands = new Set([
  "getSelection", "listPages", "navigateToPage", "queryPageNodes", "inspectCanvasLayout", "listArtboards",
  "readFrameContent", "readCopy", "readSpreadContent", "prepareReviewData", "auditTextOverflow",
  "exportFramePng", "screenshot", "setSelection", "readText", "listPageTokens", "listDesignSystemAssets",
  "listFonts", "getComponentKeys", "readComponentProperties", "previewStructure",
]);

function activityForCommand(name) {
  const mutating = mutatingCommands.has(name);
  if (!mutating && !readCommands.has(name)) return { label: "Bridge command", mutating };
  return { name, label: commandLabel(name), mutating };
}

// Summarise the returned result, never the requested inputs. Keep node names,
// copy, paths, error details and image data out of the activity channel.
function actionSummary({ name, label }, ok, result) {
  const fallback = `${ok ? "Done" : "Failed"} · ${label}`;
  const count = (verb, value, noun, plural = noun + "s") => {
    const n = Array.isArray(value) ? value.length : value;
    return Number.isSafeInteger(n) && n >= 0 ? `${verb} ${n} ${n === 1 ? noun : plural}` : fallback;
  };
  if (!result || typeof result !== "object") return fallback;
  if (!ok) {
    if (name === "runBatch") return count("Batch failed after", result.completed, "step");
    if (result.partial) return count("Style failed after", result.completedNodeIds, "layer");
    return fallback;
  }
  if (result.verificationComplete === false) return `${label} · Checks incomplete`;
  if (result.undoWarning) return `${label} · Check undo`;
  if (result.warning) return `${label} · Warning`;
  switch (name) {
    case "getSelection": return count("Read", result.selection, "selected layer");
    case "setSelection": return count("Selected", result.selection, "layer");
    case "listPages": return count("Listed", result, "page");
    case "listArtboards": return count("Listed", result.count, "artboard");
    case "queryPageNodes": return count("Read", result.count ?? result.nodes, "layer");
    case "listFonts": return count("Listed", result, "font family", "font families");
    case "listDesignSystemAssets": return count("Scanned", result.scan?.nodeCount, "layer");
    case "getComponentKeys": return count("Looked up", result.count, "component");
    case "readFrameContent": return count("Read", result.textCount, "text layer");
    case "readCopy":
    case "readSpreadContent": return count("Read copy from", result.frameCount, "frame");
    case "prepareReviewData": return count("Prepared review for", result.content?.frameCount ?? (result.content?.frame ? 1 : undefined), "frame");
    case "auditTextOverflow": return count("Text audit found", result.warningCount, "warning");
    case "renameNodes": return count("Renamed", result.renamedCount, "layer");
    case "updateText":
    case "applyCopyUpdates": return count("Updated", result.mutatedNodeIds, "text layer");
    case "archiveNodes": return count("Archived", result.archive?.archivedNodeIds, "layer");
    case "composeFrame": return count("Composed frame with", result.elements, "element");
    case "applyDesignStyle":
    case "copyStyleFromNode": return count("Styled", result.mutatedNodeIds, "layer");
    case "createColorTokens": return count("Set", result.colors, "color token");
    case "createVariables": return count("Set", result.variables, "variable");
    case "createTextStyles": return count("Set", result.styles, "text style");
    case "createEffectStyles": return count("Set", result.styles, "effect style");
    case "createPaintStyles": return count("Set", result.styles, "paint style");
    case "bindVariables": return count("Bound", result.boundCount, "field");
    case "unbindVariables": return count("Unbound", result.unboundCount, "field");
    case "importSvgFiles": return count("Imported", result.importedCount, "SVG file");
    case "replaceVectorShapes": return count("Verified", result.completed, "vector");
    case "createComponents": return count("Created", result.createdNodeIds, "component");
    case "combineAsVariants": return count("Combined", result.variants, "variant");
    case "setInstanceProperties": return count("Updated", result.updatedCount, "instance");
    case "setDescription": return count("Set", result.updatedCount, "description");
    case "runBatch": return count("Completed", result.completed, "batch step");
    case "setConstraints": return result.mutatedNodeIds?.length === 0 ? "Constraints unchanged" : "Set constraints";
    case "setVariableMode":
      if (result.mutatedNodeIds?.length === 0) return "Variable mode unchanged";
      if (result.explicitModeId === undefined) return fallback;
      return result.explicitModeId === null ? "Cleared variable mode" : "Set variable mode";
    case "setInstanceExposure":
      if (result.mutatedNodeIds?.length === 0) return "Instance exposure unchanged";
      if (typeof result.isExposedInstance !== "boolean") return fallback;
      return result.isExposedInstance ? "Exposed nested instance" : "Removed instance exposure";
    case "addVariantInteractions":
      if (!Array.isArray(result.connections)) return fallback;
      return count("Added", result.connections.filter((item) => item?.added === true), "variant interaction");
    default: return fallback;
  }
}

function bridgeActivity(command, phase, { startedAt, ok, result } = {}) {
  const activity = activityForCommand(command.name);
  const message = { type: "bridge-activity", phase, ...activity };
  if (phase === "finish") {
    message.ok = ok;
    message.elapsedMs = Date.now() - startedAt;
    message.warning = Boolean(result?.undoWarning || result?.warning || result?.verificationComplete === false);
    message.summary = actionSummary(activity, ok, result);
  }
  postPanelMessage(message);
}

function bridgeProgress(command, progress) {
  postPanelMessage({ type: "bridge-activity", phase: "progress", ...activityForCommand(command.name), progress: { percent: progress.percent } });
}

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object") {
    if (typeof error.message === "string") return error.message;
    try { return JSON.stringify(error); } catch { return "Unknown local connection error"; }
  }
  return String(error);
}

async function bridgeRequest(path, options = {}) {
  const response = await fetch(`${bridgeUrl}${path}`, options);
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Bridge returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function bridgeContext() {
  return {
    pluginVersion,
    capabilities: ["composition-image-audit-v1", "composition-image-audit-v2", "design-system-v1", "design-system-v2", "ordered-batch-v1", "ordered-batch-v2", "ordered-batch-v3", "constraints-v1", "compact-nodes-v1", "compact-writes-v1", "read-properties-v1", "layer-index-v1", "ordered-batch-edits-v1", "structure-warnings-v1", "reconnect-diagnostics-v1", "vector-replacement-v1"],
    editorType: figma.editorType,
    pageId: figma.currentPage.id,
    pageName: figma.currentPage.name,
    fileKey: typeof figma.fileKey === "string" ? figma.fileKey : undefined,
    selectionCount: figma.currentPage.selection.length,
  };
}

function pollQuery(sessionId) {
  const context = bridgeContext();
  const params = {
    sessionId,
    pageId: context.pageId,
    pageName: context.pageName,
    selectionCount: String(context.selectionCount),
  };
  return `?${Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&")}`;
}

function isReplacementError(error) {
  return error?.status === 409 && /session (?:was )?replaced|newer figma plugin connection/i.test(errorMessage(error));
}

async function postHeartbeat(sessionId, vectorCommandId) {
  return bridgeRequest("/v1/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, vectorCommandId, info: bridgeContext() }),
  });
}

async function postOperationProgress(sessionId, command, progress) {
  return bridgeRequest("/v1/progress", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, id: command.id, progress, info: bridgeContext() }),
  });
}

async function executeWithHeartbeat(sessionId, command) {
  let heartbeatError = null;
  const vectorCommandId = command.name === "replaceVectorShapes" ? command.id : undefined;
  const heartbeat = () => postHeartbeat(sessionId, vectorCommandId).catch((error) => { heartbeatError = error; });
  // Require a positive session check before the first native action.
  await postHeartbeat(sessionId, vectorCommandId);
  const timer = setInterval(heartbeat, 10_000);
  try {
    const reportProgress = async (progress) => {
      if (isReplacementError(heartbeatError)) throw heartbeatError;
      bridgeProgress(command, progress);
      try {
        await postOperationProgress(sessionId, command, progress);
      } catch (error) {
        if (isReplacementError(error)) throw error;
      }
    };
    const verifyOwner = async () => {
      await postHeartbeat(sessionId, vectorCommandId);
      if (isReplacementError(heartbeatError)) throw heartbeatError;
    };
    const result = await execute(command.name, command.input, reportProgress,
      ["runBatch", "replaceVectorShapes"].includes(command.name) ? verifyOwner : undefined);
    if (isReplacementError(heartbeatError)) throw heartbeatError;
    return result;
  } finally {
    clearInterval(timer);
  }
}

function commitCommandUndo(name, result) {
  if (!mutatingCommands.has(name)) return;
  if (name === "replaceVectorShapes" && !result.uncertainNodeIds.length && !result.uncertainTemporaryNodeIds.length &&
      result.completed.every((entry) => entry.method === "unchanged")) return;
  if (designEdits.has(name) && !result.mutatedNodeIds.length) return;
  if (name === "runBatch" && !result.failed?.mayHaveChangedCanvas &&
      result.completed.every((step) => !step.createdNodeIds.length && !step.mutatedNodeIds.length)) return;
  try {
    figma.commitUndo();
  } catch (error) {
    if (name !== "runBatch" && name !== "replaceVectorShapes" && name !== "createComponents" && name !== "setInstanceProperties" && !designEdits.has(name)) throw error;
    // The native actions have already run. Preserve their IDs and original status.
    const message = errorMessage(error);
    result.undoWarning = `Figma could not confirm the undo boundary: ${name === "runBatch" ? message : message.slice(0, 500)}. Inspect page ${result.pageId ?? figma.currentPage.id} before repeating any edits.`;
  }
}

async function startBridge() {
  const generation = ++bridgeGeneration;
  bridgeStatus("connecting");
  updatePanelContext();
  let reconnect;
  while (generation === bridgeGeneration) {
    let connectedSessionId, commandId, originalError;
    let phase = "poll";
    try {
      const sessionId = `figma-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const connected = await bridgeRequest("/v1/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, clientId: bridgeClientId, info: bridgeContext(), reconnect }),
      });
      if (connected?.capabilities?.includes("reconnect-diagnostics-v1")) connectedSessionId = sessionId;
      reconnect = undefined;
      postPanelMessage({ type: "bridge-session", sessionId, clientId: bridgeClientId, bridgeUrl });
      bridgeStatus("connected");
      while (generation === bridgeGeneration) {
        phase = "poll";
        commandId = originalError = undefined;
        updatePanelContext();
        const message = await bridgeRequest(`/v1/poll${pollQuery(sessionId)}`);
        if (!message?.command || generation !== bridgeGeneration) continue;
        let result;
        commandId = message.command.id;
        phase = "command";
        const startedAt = Date.now();
        bridgeActivity(message.command, "start");
        try {
          if (message.command.name === "replaceVectorShapes" && !connected?.capabilities?.includes("vector-replacement-v1")) {
            throw new Error("Owner lacks vector-replacement-v1. No vector edits ran.");
          }
          result = await executeWithHeartbeat(sessionId, message.command);
          commitCommandUndo(message.command.name, result);
        } catch (error) {
          if (isReplacementError(error)) throw error;
          originalError = errorMessage(error);
          phase = "result";
          const { name, input } = message.command;
          const reportIds = input?.detail === "summary" && ["setInstanceProperties", "createComponents"].includes(name);
          const recovery = reportIds ? {
            requestedNodeIds: input.nodeIds ?? input.items.map((item) => item.nodeId),
            createdNodeIds: error.createdNodeIds ?? [], uncertainNodeIds: error.uncertainNodeIds ?? [],
          } : undefined;
          await bridgeRequest("/v1/result", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId, id: message.command.id, ok: false, error: originalError + (recovery ? " Recovery IDs: " + JSON.stringify(recovery) : ""), info: bridgeContext() }),
          });
          bridgeActivity(message.command, "finish", { startedAt, ok: false });
          continue;
        }
        phase = "result";
        if (result?.ok === false) originalError = result.failed?.error ?? result.error;
        await bridgeRequest("/v1/result", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId, id: message.command.id, ok: true, result, info: bridgeContext() }),
        });
        bridgeActivity(message.command, "finish", { startedAt, ok: result?.ok !== false, result });
      }
    } catch (error) {
      if (generation !== bridgeGeneration) return;
      if (isReplacementError(error)) {
        bridgeStatus("replaced");
        return;
      }
      if (connectedSessionId) {
        reconnect = {
          previousSessionId: connectedSessionId, phase, commandId,
          originalError: typeof originalError === "string" ? originalError.slice(0, 500) : undefined,
          transportError: commandId ? errorMessage(error).slice(0, 500) : undefined,
        };
      }
      bridgeStatus("waiting");
      updatePanelContext();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

function serializeNode(node) {
  const bounds = node.absoluteBoundingBox;
  const parent = node.parent && node.parent.type !== "DOCUMENT" ? node.parent : null;
  const style = {};
  if ("visible" in node) style.visible = node.visible;
  if ("locked" in node) style.locked = node.locked;
  if ("opacity" in node) style.opacity = node.opacity;
  if ("fills" in node) style.fills = node.fills === figma.mixed ? "mixed" : node.fills.slice(0, 4).map(summarizePaint);
  if ("strokes" in node) style.strokes = node.strokes === figma.mixed ? "mixed" : node.strokes.slice(0, 4).map(summarizePaint);
  if ("strokeWeight" in node) style.strokeWeight = mixedValue(node.strokeWeight);
  if ("cornerRadius" in node) style.cornerRadius = mixedValue(node.cornerRadius);
  if ("layoutMode" in node) style.layoutMode = node.layoutMode;
  if (node.type === "TEXT") {
    style.fontName = mixedValue(node.fontName);
    style.fontSize = mixedValue(node.fontSize);
    style.textAutoResize = node.textAutoResize;
    style.textAlignHorizontal = node.textAlignHorizontal;
    style.textCase = mixedValue(node.textCase);
  }
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    ...(bounds ? { bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } } : {}),
    ...(typeof node.x === "number" ? { x: node.x, y: node.y, width: node.width, height: node.height } : {}),
    ...(parent ? { parent: { id: parent.id, name: parent.name, type: parent.type } } : {}),
    childCount: "children" in node ? node.children.length : 0,
    style,
  };
}

function mixedValue(value) {
  return value === figma.mixed ? "mixed" : value;
}

function summarizePaint(paint) {
  const result = { type: paint.type, visible: paint.visible !== false, opacity: paint.opacity ?? 1 };
  if (paint.type === "SOLID") result.color = paint.color;
  if (paint.type === "IMAGE") result.scaleMode = paint.scaleMode;
  return result;
}

function nodePath(node) {
  const path = [];
  let current = node;
  while (current && current.type !== "DOCUMENT") {
    path.unshift({ id: current.id, name: current.name, type: current.type });
    current = current.parent;
  }
  return path;
}

// Minimal selector support: TYPE, *, [name=..] [name*=..] [name^=..] [name$=..] [type=..] [visible=..], with the descendant (space) and child (>) combinators.
function parseSelector(selector) {
  // Consume every character. A malformed condition must never widen the query.
  const tokens = selector.trim().match(/>|(?:\[[^\]]*\]|[^\s>\[])+/g) ?? [];
  if (tokens.join("").replace(/\s/g, "") !== selector.replace(/\s/g, "")) throw new Error("Unsupported selector syntax.");
  const parts = [];
  let combinator = " ";
  for (const token of tokens) {
    if (token === ">") {
      if (!parts.length || combinator === ">") throw new Error("Unsupported selector combinator.");
      combinator = ">";
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z_0-9]*|\*|)((?:\[[^\]]*\])*)$/.exec(token);
    if (!match || (!match[1] && !match[2])) throw new Error(`Unsupported selector "${token}". Supported: TYPE, *, [name=..], [name*=..], [name^=..], [name$=..], [type=..], [visible=..], combined with a space or >.`);
    const attributes = [];
    for (const [clause] of match[2].matchAll(/\[[^\]]*\]/g)) {
      const attribute = /^\[\s*(\w+)\s*(\*=|\^=|\$=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s'"\[\]=][^'"\[\]]*?))\s*\]$/.exec(clause);
      if (!attribute) throw new Error(`Unsupported selector "${clause}".`);
      const [, name, operator, quoted, singleQuoted, bare] = attribute;
      const value = quoted ?? singleQuoted ?? bare;
      if (!["name", "type", "visible"].includes(name)) throw new Error(`Unsupported selector attribute "${name}".`);
      if ((name !== "name" && operator !== "=") || (name === "visible" && !["true", "false"].includes(value))) throw new Error(`Unsupported selector "${clause}".`);
      attributes.push({ name, operator, value });
    }
    parts.push({ combinator, type: match[1] && match[1] !== "*" ? match[1].toUpperCase() : null, attributes });
    combinator = " ";
  }
  if (parts.length === 0) throw new Error("The selector is empty.");
  if (combinator === ">") throw new Error("Unsupported selector ending in >.");
  return parts;
}

function selectorMatchesNode(node, part) {
  if (part.type && node.type !== part.type) return false;
  return part.attributes.every(({ name, operator, value }) => {
    const actual = String(name === "visible" ? node.visible !== false : node[name]);
    if (operator === "=") return actual === value;
    if (operator === "*=") return actual.includes(value);
    if (operator === "^=") return actual.startsWith(value);
    return actual.endsWith(value);
  });
}

function selectorMatches(node, parts, budget, index = parts.length - 1) {
  if (--budget.tests < 0) throw new Error("Selector too complex. Narrow the filter or use exact nodeIds.");
  if (!selectorMatchesNode(node, parts[index])) return false;
  if (index === 0) return true;
  const combinator = parts[index].combinator;
  for (let ancestor = node.parent; ancestor && ancestor.type !== "PAGE" && ancestor.type !== "DOCUMENT"; ancestor = ancestor.parent) {
    if (selectorMatches(ancestor, parts, budget, index - 1)) return true;
    if (combinator === ">") return false;
  }
  return false;
}

function utf8Length(text) {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return bytes;
}

function readBytes(result) {
  const text = JSON.stringify(result);
  if (text.length > 1048576) throw new Error("Read exceeds 1 MiB. Request fewer fields or nodes.");
  const bytes = utf8Length(text);
  if (bytes > 1048576) throw new Error("Read exceeds 1 MiB. Request fewer fields or nodes.");
  return bytes;
}

function boundedRead(result) {
  readBytes(result);
  return result;
}

function variableIds(node) {
  const ids = new Set();
  let remaining = 10000;
  function collect(value) {
    if (--remaining < 0) throw new Error("Too many variable bindings. Request fewer fields.");
    if (!value || typeof value !== "object") return;
    if (value.type === "VARIABLE_ALIAS") ids.add(value.id);
    else for (const item of Object.values(value)) collect(item);
  }
  collect(node.boundVariables);
  for (const paints of [node.fills, node.strokes]) {
    if (!Array.isArray(paints)) continue;
    for (const paint of paints) {
      collect(paint.boundVariables);
      collect(paint.gradientStops);
    }
  }
  return [...ids];
}

function projectedPaints(paints) {
  if (paints === figma.mixed) return "mixed";
  if (!paints) return null;
  if (paints.length > 256) throw new Error("Too many paints. Omit fills or strokes.");
  return paints.map((paint) => ({
    ...summarizePaint(paint), boundVariables: paint.boundVariables ?? {},
    ...(paint.gradientStops ? { gradientStops: paint.gradientStops.map(({ position, color, boundVariables }) =>
      ({ position, color, boundVariables: boundVariables ?? {} })) } : {}),
  }));
}

async function projectNode(node, fields) {
  const row = {};
  for (const field of fields) {
    switch (field) {
      case "id": case "name": case "type": row[field] = node[field]; break;
      case "parentId": row.parentId = node.parent?.id ?? null; break;
      case "bounds": row.bounds = node.absoluteBoundingBox ?? null; break;
      case "visible": row.visible = node.visible !== false; break;
      case "text": row.text = node.type === "TEXT" ? node.characters : null; break;
      case "fills": case "strokes": row[field] = projectedPaints(node[field]); break;
      case "boundVariableIds": row.boundVariableIds = variableIds(node); break;
      case "mainComponentId": row.mainComponentId = node.type === "INSTANCE" ? (await node.getMainComponentAsync())?.id ?? null : null; break;
      default: throw new Error("Unknown node field.");
    }
  }
  return row;
}

// Traverse lazily. findAll would allocate every match even for limit:1.
// Bound visits, selector recursion, returned hierarchy size and encoded bytes.
async function queryPageNodes(input) {
  const fields = input.fields ?? (input.detail === "summary" ? ["id", "name", "type", "parentId", "bounds", "visible"] : null);
  if (input.nodeIds !== undefined || input.collectionId !== undefined) return boundedRead(await inspectDesignNodes(input, fields));
  const page = figma.currentPage;
  const result = { page: { id: page.id, name: page.name } };
  const parts = input.selector ? parseSelector(input.selector) : null;
  const query = input.query?.toLowerCase();
  const budget = { tests: 100000, bytes: 1048576 };
  let visits = 0, count = 0;
  const nodes = [];
  async function visit(children, depth, output) {
    for (const node of children) {
      if (++visits > (input.includeHierarchy ? 2000 : 20000) || depth > 128) {
        throw new Error("Query traversal limit reached. Reduce maxDepth or limit, or use exact nodeIds.");
      }
      const matches = input.includeHierarchy || ((!parts || selectorMatches(node, parts, budget)) &&
        (!query || node.name.toLowerCase().includes(query)) && (!input.nodeTypes?.length || input.nodeTypes.includes(node.type)));
      let row;
      if (matches) {
        count++;
        if (!input.countOnly) {
          row = fields ? await projectNode(node, fields) : serializeNode(node);
          if (!fields && !input.includeHierarchy) row.path = nodePath(node);
          budget.bytes -= readBytes(row);
          if (budget.bytes < 0) throw new Error("Read exceeds 1 MiB. Reduce limit or fields.");
          output.push(row);
          if (!input.includeHierarchy && count >= input.limit) return true;
        }
      }
      if ((!input.includeHierarchy || depth < input.maxDepth) && "children" in node) {
        const target = input.includeHierarchy ? (row.children = []) : output;
        if (await visit(node.children, depth + 1, target)) return true;
      }
    }
    return false;
  }
  await visit(input.includeHierarchy ? page.children.slice(0, input.limit) : page.children, 0, nodes);
  if (page.id !== figma.currentPage.id) throw new Error("Page changed during query.");
  if (!input.includeHierarchy) result.count = count;
  if (!input.countOnly) result.nodes = nodes;
  return boundedRead(result);
}

async function loadCurrentTextFonts(node) {
  const fonts = node.characters.length
    ? node.getStyledTextSegments(["fontName"]).map((segment) => segment.fontName)
    : [node.fontName];
  const seen = new Set();
  for (const font of fonts) {
    if (font === figma.mixed) continue;
    const key = `${font.family}\u0000${font.style}`;
    if (!seen.has(key)) {
      seen.add(key);
      await figma.loadFontAsync(font);
    }
  }
}

function textNodeById(nodeId) {
  const node = sceneNode(nodeId);
  if (node.type !== "TEXT") throw new Error(`Node ${nodeId} is not text.`);
  return node;
}

function styleSegmentCount(node) {
  return node.characters.length ? node.getStyledTextSegments(["fontName", "fontSize", "fills"]).length : 0;
}

function splitsSurrogatePair(text, index) {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function replaceTextPreservingStyles(node, nextText) {
  const previousText = node.characters;
  if (previousText === nextText) return { changed: false, prefixLength: previousText.length, removedLength: 0, insertedLength: 0, styleStrategy: "unchanged" };

  let prefixLength = 0;
  while (prefixLength < previousText.length && prefixLength < nextText.length && previousText[prefixLength] === nextText[prefixLength]) prefixLength += 1;
  let suffixLength = 0;
  while (
    suffixLength < previousText.length - prefixLength
    && suffixLength < nextText.length - prefixLength
    && previousText[previousText.length - 1 - suffixLength] === nextText[nextText.length - 1 - suffixLength]
  ) suffixLength += 1;

  if (splitsSurrogatePair(previousText, prefixLength) || splitsSurrogatePair(nextText, prefixLength)) prefixLength -= 1;
  while (suffixLength > 0 && (
    splitsSurrogatePair(previousText, previousText.length - suffixLength)
    || splitsSurrogatePair(nextText, nextText.length - suffixLength)
  )) suffixLength -= 1;

  const previousEnd = previousText.length - suffixLength;
  const nextEnd = nextText.length - suffixLength;
  const insertion = nextText.slice(prefixLength, nextEnd);
  const removesWholeValue = prefixLength === 0 && previousEnd === previousText.length;

  if (removesWholeValue && previousText.length > 0 && insertion.length > 0) {
    node.insertCharacters(0, insertion, "AFTER");
    node.deleteCharacters(insertion.length, insertion.length + previousText.length);
  } else {
    if (previousEnd > prefixLength) node.deleteCharacters(prefixLength, previousEnd);
    if (insertion.length > 0) node.insertCharacters(prefixLength, insertion, prefixLength > 0 ? "BEFORE" : "AFTER");
  }

  return {
    changed: true,
    prefixLength,
    removedLength: previousEnd - prefixLength,
    insertedLength: insertion.length,
    styleStrategy: removesWholeValue ? "first-existing-character" : "minimal-range",
  };
}

async function applyTextUpdates(updates) {
  const seen = new Set();
  const prepared = [];
  for (const update of updates) {
    if (seen.has(update.nodeId)) throw new Error(`Duplicate text update for ${update.nodeId}. Send each text node once per batch.`);
    seen.add(update.nodeId);
    const node = textNodeById(update.nodeId);
    if (update.expectedText !== undefined && node.characters !== update.expectedText) {
      throw new Error(`Text ${update.nodeId} changed since it was read. Re-read compact copy before applying this batch.`);
    }
    prepared.push({ update, node, before: node.characters, styleSegmentsBefore: styleSegmentCount(node) });
  }
  for (const item of prepared) await loadCurrentTextFonts(item.node);

  const results = [];
  for (const item of prepared) {
    const change = replaceTextPreservingStyles(item.node, item.update.text);
    results.push({
      nodeId: item.node.id,
      before: item.before,
      after: item.node.characters,
      ...change,
      styleSegmentsBefore: item.styleSegmentsBefore,
      styleSegmentsAfter: styleSegmentCount(item.node),
      verification: compactTextNode(figma.currentPage, item.node, 0),
    });
  }
  return {
    mutatedNodeIds: results.filter((item) => item.changed).map((item) => item.nodeId),
    updates: results,
  };
}

async function setTextFrame(input) {
  const node = textNodeById(input.nodeId);
  await loadCurrentTextFonts(node);
  const before = {
    width: node.width,
    height: node.height,
    textAutoResize: node.textAutoResize,
    textTruncation: node.textTruncation,
    maxLines: node.maxLines,
  };
  if (input.width !== undefined || input.height !== undefined) node.resize(input.width ?? node.width, input.height ?? node.height);
  if (input.autoResize !== undefined) {
    node.textAutoResize = input.autoResize === "fixed" ? "NONE" : input.autoResize === "height" ? "HEIGHT" : "WIDTH_AND_HEIGHT";
  }
  if (input.truncate !== undefined) node.textTruncation = input.truncate ? "ENDING" : "DISABLED";
  if (Object.prototype.hasOwnProperty.call(input, "maxLines")) {
    if (input.maxLines !== null) node.textTruncation = "ENDING";
    node.maxLines = input.maxLines;
  }
  focus(node);
  return {
    mutatedNodeIds: [node.id],
    before,
    after: {
      width: node.width,
      height: node.height,
      textAutoResize: node.textAutoResize,
      textTruncation: node.textTruncation,
      maxLines: node.maxLines,
    },
    text: compactTextNode(figma.currentPage, node, 0),
  };
}

async function setTextCase(input) {
  const node = textNodeById(input.nodeId);
  if (input.expectedText !== undefined && node.characters !== input.expectedText) {
    throw new Error(`Text ${node.id} changed since it was read. Re-read it before changing typographic case.`);
  }
  await loadCurrentTextFonts(node);
  const before = { text: node.characters, textCase: mixedValue(node.textCase) };
  node.textCase = figmaTextCase(input.textCase);
  focus(node);
  return {
    mutatedNodeIds: [node.id],
    before,
    after: { text: node.characters, textCase: mixedValue(node.textCase) },
    node: serializeNode(node),
  };
}

function hasInstanceAncestor(node) {
  let current = node.parent;
  while (current && current.type !== "DOCUMENT") {
    if (current.type === "INSTANCE") return true;
    current = current.parent;
  }
  return false;
}

async function splitTextBlock(input) {
  const node = textNodeById(input.nodeId);
  if (hasInstanceAncestor(node)) throw new Error("Text inside an instance cannot be split structurally. Detach or edit the source component first.");
  const parent = node.parent;
  if (!parent || !("insertChild" in parent) || !("children" in parent)) throw new Error("The text node's parent cannot accept a second text layer.");
  if (parent.layoutMode === "HORIZONTAL") throw new Error("Cannot split text into a vertical heading/body pair inside a horizontal auto-layout parent.");
  const original = node.characters;
  if (input.splitAt <= 0 || input.splitAt >= original.length) throw new Error("splitAt must leave non-empty heading and body text.");
  if (splitsSurrogatePair(original, input.splitAt)) throw new Error("splitAt falls inside a multi-unit character. Choose the boundary before or after it.");

  let headingEnd = input.splitAt;
  let bodyStart = input.splitAt;
  if (input.trimBoundary) {
    while (headingEnd > 0 && /\s/.test(original[headingEnd - 1])) headingEnd -= 1;
    while (bodyStart < original.length && /\s/.test(original[bodyStart])) bodyStart += 1;
  }
  if (headingEnd <= 0 || bodyStart >= original.length) throw new Error("The requested split would leave an empty heading or body after trimming.");
  if (splitsSurrogatePair(original, headingEnd) || splitsSurrogatePair(original, bodyStart)) throw new Error("The trimmed split falls inside a multi-unit character.");

  await loadCurrentTextFonts(node);
  const originalName = node.name;
  const originalWidth = node.width;
  const originalX = node.x;
  const originalY = node.y;
  const originalIndex = parent.children.indexOf(node);
  const body = node.clone();
  try {
    parent.insertChild(originalIndex + 1, body);
    body.deleteCharacters(0, bodyStart);
    body.name = input.bodyName ?? `${originalName} body`;
    if (input.autoResize === "height") {
      body.resize(originalWidth, Math.max(1, body.height));
      body.textAutoResize = "HEIGHT";
    }

    node.deleteCharacters(headingEnd, original.length);
    node.name = input.headingName ?? `${originalName} heading`;
    if (input.autoResize === "height") {
      node.resize(originalWidth, Math.max(1, node.height));
      node.textAutoResize = "HEIGHT";
    }

    if (parent.layoutMode !== "VERTICAL") {
      node.x = originalX;
      node.y = originalY;
      body.x = originalX;
      body.y = originalY + node.height + input.gap;
    }
    figma.currentPage.selection = [node, body];
    figma.viewport.scrollAndZoomIntoView([node, body]);
    return {
      mutatedNodeIds: [node.id],
      createdNodeIds: [body.id],
      heading: compactTextNode(figma.currentPage, node, 0),
      body: compactTextNode(figma.currentPage, body, 1),
    };
  } catch (error) {
    if (!body.removed) body.remove();
    throw error;
  }
}

async function applyCopyUpdates(input) {
  const updateResult = await applyTextUpdates(input.updates);
  const audits = [];
  for (const frameId of input.auditFrames) {
    try {
      audits.push({ frameId, result: await auditTextOverflow(sceneNode(frameId), { includeHidden: input.includeHidden }) });
    } catch (error) {
      audits.push({ frameId, error: errorMessage(error) });
    }
  }

  const exports = [];
  let totalExportBytes = 0;
  const maxBatchExportBytes = 45 * 1024 * 1024;
  for (const frameId of input.exportFrames) {
    try {
      const frame = sceneNode(frameId);
      const image = await screenshotNode(frame, input);
      const estimatedBytes = Math.floor(image.imageBase64.length * 0.75);
      if (totalExportBytes + estimatedBytes > maxBatchExportBytes) {
        exports.push({ frameId, error: "Skipped because successful batch exports would exceed the 45 MB bridge-response safety limit." });
        continue;
      }
      totalExportBytes += estimatedBytes;
      exports.push({ frameId, result: { ...image, nodeName: frame.name } });
    } catch (error) {
      exports.push({ frameId, error: errorMessage(error) });
    }
  }

  return {
    ...updateResult,
    audits,
    exports,
    verificationComplete: audits.every((item) => !item.error) && exports.every((item) => !item.error),
  };
}

function orderedByPosition(nodes) {
  return [...nodes].sort((left, right) => {
    const leftBounds = left.absoluteBoundingBox;
    const rightBounds = right.absoluteBoundingBox;
    if (!leftBounds && !rightBounds) return left.name.localeCompare(right.name);
    if (!leftBounds) return 1;
    if (!rightBounds) return -1;
    const rowTolerance = Math.max(4, Math.min(leftBounds.height, rightBounds.height) * 0.5);
    if (Math.abs(leftBounds.y - rightBounds.y) > rowTolerance) return leftBounds.y - rightBounds.y;
    return leftBounds.x - rightBounds.x;
  });
}

function layoutBounds(node) {
  const bounds = node?.absoluteBoundingBox;
  if (bounds) return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  if (!node || typeof node.x !== "number" || typeof node.y !== "number" || typeof node.width !== "number" || typeof node.height !== "number") return null;
  let x = node.x;
  let y = node.y;
  let parent = node.parent;
  while (parent && parent.type !== "PAGE" && parent.type !== "DOCUMENT") {
    x += typeof parent.x === "number" ? parent.x : 0;
    y += typeof parent.y === "number" ? parent.y : 0;
    parent = parent.parent;
  }
  return { x, y, width: node.width, height: node.height };
}

function layoutVisible(node) {
  let current = node;
  while (current && current.type !== "PAGE" && current.type !== "DOCUMENT") {
    if (current.visible === false || current.opacity === 0) return false;
    current = current.parent;
  }
  return true;
}

function intersectBounds(left, right) {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const width = Math.min(left.x + left.width, right.x + right.width) - x;
  const height = Math.min(left.y + left.height, right.y + right.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height, area: width * height } : null;
}

function unionBounds(bounds) {
  if (!bounds.length) return null;
  const minX = Math.min(...bounds.map((item) => item.x));
  const minY = Math.min(...bounds.map((item) => item.y));
  const maxX = Math.max(...bounds.map((item) => item.x + item.width));
  const maxY = Math.max(...bounds.map((item) => item.y + item.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function proposedAbsoluteBounds(proposed, parent) {
  const parentBounds = parent.type === "PAGE" ? { x: 0, y: 0 } : layoutBounds(parent);
  if (!parentBounds) throw new Error("The proposed parent has no readable canvas bounds.");
  return { x: parentBounds.x + proposed.x, y: parentBounds.y + proposed.y, width: proposed.width, height: proposed.height };
}

function siblingCollisionReport(targetBounds, parent, excludedIds = [], includeHidden = false, limit = 250) {
  const excluded = new Set(excludedIds);
  const candidates = "children" in parent ? parent.children : [];
  const overlaps = [];
  for (const candidate of candidates) {
    if (excluded.has(candidate.id) || (!includeHidden && !layoutVisible(candidate))) continue;
    const bounds = layoutBounds(candidate);
    if (!bounds) continue;
    const intersection = intersectBounds(targetBounds, bounds);
    if (intersection) overlaps.push({ node: serializeNode(candidate), intersection });
    if (overlaps.length >= limit) break;
  }
  return { clear: overlaps.length === 0, overlapCount: overlaps.length, overlaps };
}

function canvasLayout(input) {
  const topLevel = figma.currentPage.children.filter((node) => input.includeHidden || layoutVisible(node));
  const topLevelBounds = topLevel.map(layoutBounds).filter(Boolean);
  const sections = topLevel.filter((node) => node.type === "SECTION").map((section) => ({
    id: section.id,
    name: section.name,
    bounds: layoutBounds(section),
    childCount: section.children.length,
    artboards: section.children.filter((child) => ["FRAME", "COMPONENT", "INSTANCE"].includes(child.type)).map((child) => ({ id: child.id, name: child.name, type: child.type, bounds: layoutBounds(child) })),
  }));
  let target = null;
  let parent = figma.currentPage;
  let bounds = null;
  const excludedIds = [...(input.ignoreNodeIds ?? [])];
  if (input.nodeId) {
    const node = sceneNode(input.nodeId);
    parent = node.parent;
    if (!parent || !("children" in parent)) throw new Error("The target node has no inspectable sibling container.");
    bounds = layoutBounds(node);
    if (!bounds) throw new Error("The target node has no readable canvas bounds.");
    target = { kind: "node", node: serializeNode(node), bounds };
    excludedIds.push(node.id);
  } else if (input.proposed) {
    parent = pageNode(input.proposed.parentId);
    if (!("children" in parent)) throw new Error("The proposed parent cannot contain children.");
    bounds = proposedAbsoluteBounds(input.proposed, parent);
    target = { kind: "proposed", bounds, relativeBounds: { x: input.proposed.x, y: input.proposed.y, width: input.proposed.width, height: input.proposed.height }, parentId: parent.id };
  }
  const collision = bounds ? siblingCollisionReport(bounds, parent, excludedIds, input.includeHidden, input.limit) : null;
  return {
    page: { id: figma.currentPage.id, name: figma.currentPage.name, unbounded: true },
    contentBounds: unionBounds(topLevelBounds),
    sections,
    topLevelNodes: topLevel.slice(0, input.limit).map((node) => serializeNode(node)),
    ...(target ? { target, parent: { id: parent.id, name: parent.name, type: parent.type }, collision } : {}),
    note: "Figma pages are unbounded; contentBounds is the occupied top-level canvas envelope, not a page boundary.",
  };
}

function orderedChildren(container) {
  if (!("children" in container)) return [];
  if (container.layoutMode === "HORIZONTAL") {
    return [...container.children].sort((left, right) => (left.absoluteBoundingBox?.x ?? left.x) - (right.absoluteBoundingBox?.x ?? right.x));
  }
  if (container.layoutMode === "VERTICAL") {
    return [...container.children].sort((left, right) => (left.absoluteBoundingBox?.y ?? left.y) - (right.absoluteBoundingBox?.y ?? right.y));
  }
  return orderedByPosition(container.children);
}

function textNodesInReadingOrder(root) {
  const results = [];
  function visit(node) {
    if (node.type === "TEXT") {
      results.push(node);
      return;
    }
    for (const child of orderedChildren(node)) visit(child);
  }
  for (const child of orderedChildren(root)) visit(child);
  return results;
}

function relativeHierarchy(root, node) {
  const path = [];
  let current = node;
  while (current) {
    path.unshift({ id: current.id, name: current.name, type: current.type });
    if (current.id === root.id) return path;
    current = current.parent;
  }
  return path;
}

function fontSizesForText(node) {
  return [...new Set(node.getStyledTextSegments(["fontSize"]).map((segment) => segment.fontSize))].sort((left, right) => left - right);
}

function visibilityInfo(root, node) {
  let current = node;
  let effectiveOpacity = 1;
  const hiddenBy = [];
  while (current) {
    if ("visible" in current && current.visible === false) hiddenBy.push({ id: current.id, name: current.name, reason: "visible=false" });
    if ("opacity" in current && typeof current.opacity === "number") {
      effectiveOpacity *= current.opacity;
      if (current.opacity === 0) hiddenBy.push({ id: current.id, name: current.name, reason: "opacity=0" });
    }
    if (current.id === root.id) break;
    current = current.parent;
  }
  return {
    visible: node.visible,
    opacity: node.opacity,
    effectiveOpacity,
    effectiveVisible: current?.id === root.id && hiddenBy.length === 0 && effectiveOpacity > 0,
    hiddenBy,
  };
}

function compactTextNode(root, node, readingIndex) {
  const visibility = visibilityInfo(root, node);
  return {
    readingIndex,
    id: node.id,
    copy: node.characters,
    bounds: node.absoluteBoundingBox,
    fontSizes: fontSizesForText(node),
    visible: visibility.visible,
    opacity: visibility.opacity,
    effectiveOpacity: visibility.effectiveOpacity,
    effectiveVisible: visibility.effectiveVisible,
  };
}

function compactCopy(root, includeHidden = false) {
  if (!("findAllWithCriteria" in root)) throw new Error("The target node cannot contain text descendants.");
  const allText = textNodesInReadingOrder(root).map((node, index) => compactTextNode(root, node, index));
  const text = includeHidden ? allText : allText.filter((item) => item.effectiveVisible);
  return {
    frame: { id: root.id, name: root.name, bounds: root.absoluteBoundingBox },
    textCount: text.length,
    excludedHiddenTextCount: allText.length - text.length,
    text,
    copy: text.map((item) => item.copy).filter(Boolean).join("\n"),
  };
}

function textContent(root) {
  if (!("findAllWithCriteria" in root)) throw new Error("The target node cannot contain text descendants.");
  const textNodes = textNodesInReadingOrder(root);
  const text = textNodes.map((node, index) => {
    const visibility = visibilityInfo(root, node);
    return {
      readingIndex: index,
      id: node.id,
      name: node.name,
      characters: node.characters,
      bounds: node.absoluteBoundingBox,
      hierarchy: relativeHierarchy(root, node),
      fontSizes: fontSizesForText(node),
      ...visibility,
    };
  });
  const visibleText = text.filter((item) => item.effectiveVisible);
  return {
    frame: serializeNode(root),
    textCount: text.length,
    visibleTextCount: visibleText.length,
    hiddenTextCount: text.length - visibleText.length,
    text,
    copy: visibleText.map((item) => item.characters).filter(Boolean).join("\n"),
    allCopy: text.map((item) => item.characters).filter(Boolean).join("\n"),
  };
}

function containsBounds(outer, inner, tolerance = 0.5) {
  return inner.x >= outer.x - tolerance
    && inner.y >= outer.y - tolerance
    && inner.x + inner.width <= outer.x + outer.width + tolerance
    && inner.y + inner.height <= outer.y + outer.height + tolerance;
}

function clippingAncestorsWithin(root, node) {
  const ancestors = [];
  let current = node.parent;
  while (current && current.id !== root.id) {
    if ("clipsContent" in current && current.clipsContent && current.absoluteBoundingBox) ancestors.push(current);
    current = current.parent;
  }
  if (current?.id === root.id && "clipsContent" in current && current.clipsContent && current.absoluteBoundingBox) ancestors.push(current);
  return ancestors;
}

async function naturalTextMetrics(node) {
  if (node.hasMissingFont) return { error: "Missing font prevents reliable measurement." };
  await loadCurrentTextFonts(node);
  const probe = node.clone();
  try {
    figma.currentPage.appendChild(probe);
    probe.visible = false;
    probe.x = 100_000;
    probe.y = 100_000;
    probe.textAutoResize = "NONE";
    probe.resize(node.width, Math.max(1, node.height));
    probe.textAutoResize = "HEIGHT";
    const wrappedHeight = probe.height;
    probe.textAutoResize = "WIDTH_AND_HEIGHT";
    return { wrappedHeight, unwrappedWidth: probe.width, unwrappedHeight: probe.height };
  } finally {
    probe.remove();
  }
}

async function auditTextOverflow(root, options = {}) {
  if (!("findAllWithCriteria" in root)) throw new Error("The target node cannot contain text descendants.");
  const rootBounds = root.absoluteBoundingBox;
  const allTexts = textNodesInReadingOrder(root);
  const texts = options.includeHidden ? allTexts : allTexts.filter((node) => visibilityInfo(root, node).effectiveVisible);
  const results = [];
  for (const node of texts) {
    const bounds = node.absoluteBoundingBox;
    const warnings = [];
    let metrics;
    try {
      metrics = await naturalTextMetrics(node);
    } catch (error) {
      metrics = { error: errorMessage(error) };
      warnings.push({ code: "MEASUREMENT_FAILED", message: `Figma could not measure this text node: ${metrics.error}` });
    }
    if (node.hasMissingFont) warnings.push({ code: "MISSING_FONT", message: "Text uses a font unavailable to Figma, so overflow measurement is unreliable." });
    if (node.textTruncation === "ENDING" || node.textAutoResize === "TRUNCATE") {
      warnings.push({ code: "TRUNCATION_ENABLED", message: "Text is configured to truncate with an ellipsis." });
    }
    if (node.maxLines !== null && node.maxLines !== undefined) {
      warnings.push({ code: "MAX_LINES", message: `Text is limited to ${node.maxLines} lines.` });
    }
    if (metrics.wrappedHeight !== undefined && ["NONE", "TRUNCATE"].includes(node.textAutoResize) && metrics.wrappedHeight > node.height + 0.5) {
      warnings.push({ code: "VERTICAL_OVERFLOW", message: `Text needs approximately ${metrics.wrappedHeight.toFixed(1)}px height but its box is ${node.height.toFixed(1)}px.` });
    }
    if (bounds && rootBounds && !containsBounds(rootBounds, bounds)) {
      warnings.push({ code: "OUTSIDE_FRAME", message: "The text node extends outside the audited frame bounds." });
    }
    for (const ancestor of bounds ? clippingAncestorsWithin(root, node) : []) {
      if (!containsBounds(ancestor.absoluteBoundingBox, bounds)) {
        warnings.push({ code: "CLIPPED_BY_ANCESTOR", message: `Text extends outside clipping ancestor “${ancestor.name}” (${ancestor.id}).`, ancestorId: ancestor.id });
      }
    }
    const visibility = visibilityInfo(root, node);
    results.push({
      id: node.id,
      name: node.name,
      characters: node.characters,
      bounds,
      box: { width: node.width, height: node.height },
      hierarchy: relativeHierarchy(root, node),
      fontSizes: fontSizesForText(node),
      ...visibility,
      hasMissingFont: node.hasMissingFont,
      textAutoResize: node.textAutoResize,
      textTruncation: node.textTruncation,
      maxLines: node.maxLines,
      requiredSize: metrics.error ? { error: metrics.error } : { wrappedHeight: metrics.wrappedHeight, unwrappedWidth: metrics.unwrappedWidth, unwrappedHeight: metrics.unwrappedHeight },
      warnings,
    });
  }
  return {
    frame: serializeNode(root),
    includeHidden: options.includeHidden === true,
    textCount: results.length,
    skippedHiddenTextCount: allTexts.length - texts.length,
    warningCount: results.reduce((count, item) => count + item.warnings.length, 0),
    visibleWarningCount: results.filter((item) => item.effectiveVisible).reduce((count, item) => count + item.warnings.length, 0),
    text: results,
  };
}

function auditSummary(audit) {
  return {
    frame: { id: audit.frame.id, name: audit.frame.name, bounds: audit.frame.bounds },
    includeHidden: audit.includeHidden,
    textCount: audit.textCount,
    skippedHiddenTextCount: audit.skippedHiddenTextCount,
    warningCount: audit.warningCount,
    visibleWarningCount: audit.visibleWarningCount,
    text: audit.text.map((item) => ({
      id: item.id,
      name: item.name,
      copy: item.characters,
      bounds: item.bounds,
      fontSizes: item.fontSizes,
      effectiveVisible: item.effectiveVisible,
      warnings: item.warnings,
    })),
  };
}

function base64(bytes) {
  let result = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    result += String.fromCharCode(...bytes.subarray(index, Math.min(index + chunkSize, bytes.length)));
  }
  return btoa(result);
}

function constrainedScale(node, maxDimension, requestedScale) {
  const bounds = node.absoluteBoundingBox ?? node;
  const largestDimension = Math.max(bounds.width, bounds.height, 1);
  return Math.min(requestedScale, maxDimension / largestDimension);
}

async function screenshotNode(node, input) {
  if (!("exportAsync" in node)) throw new Error("The target node cannot be exported as an image.");
  const scale = constrainedScale(node, input.maxDimension, input.scale);
  const bytes = await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: scale } });
  const bounds = node.absoluteBoundingBox ?? node;
  return { imageBase64: base64(bytes), mimeType: "image/png", width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale), nodeId: node.id };
}

async function screenshotPage(input) {
  const sources = figma.currentPage.children.filter((node) => node.visible !== false && node.absoluteBoundingBox);
  if (sources.length === 0) throw new Error("The current page has no visible exportable nodes.");
  const boxes = sources.map((node) => node.absoluteBoundingBox);
  const minX = Math.min(...boxes.map((box) => box.x));
  const minY = Math.min(...boxes.map((box) => box.y));
  const maxX = Math.max(...boxes.map((box) => box.x + box.width));
  const maxY = Math.max(...boxes.map((box) => box.y + box.height));
  const temporary = figma.createFrame();
  temporary.name = "__Local MCP temporary page screenshot";
  temporary.resize(Math.max(1, maxX - minX), Math.max(1, maxY - minY));
  temporary.x = minX;
  temporary.y = minY;
  temporary.fills = [];
  temporary.clipsContent = true;
  try {
    for (const source of sources) {
      const copy = source.clone();
      try {
        temporary.appendChild(copy);
        const box = source.absoluteBoundingBox;
        copy.x = box.x - minX;
        copy.y = box.y - minY;
      } catch {
        copy.remove();
      }
    }
    const image = await screenshotNode(temporary, input);
    return { ...image, nodeId: undefined, pageId: figma.currentPage.id };
  } finally {
    temporary.remove();
  }
}

function focus(node) {
  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
}

function removeFailedCreation(node, error) {
  const id = node.id;
  try {
    if (!node.removed) node.remove();
    if (!node.removed) throw new Error("Removal was not confirmed.");
  } catch (cleanupError) {
    const failure = new Error(`${errorMessage(error)}. Inspect node ${id} before retrying. Cleanup failed: ${errorMessage(cleanupError)}`);
    failure.uncertainNodeIds = [id];
    throw failure;
  }
  throw error;
}

function compatibleAutoLayoutNode(node) {
  return node && ["FRAME", "COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(node.type) ? node : null;
}

const conversionHint = 'Conversion can replace IDs. After figma_create_components use createdNodeIds in input order. In a batch, reference the createComponents step, e.g. {"from":"convert","index":0}.';

function pageNode(nodeId) {
  if (!nodeId) return figma.currentPage;
  const node = figma.currentPage.findOne((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`Node ${nodeId} was not found on the current page. ${conversionHint}`);
  return node;
}

function appendToParent(node, parentId) {
  const parent = pageNode(parentId);
  if (!("appendChild" in parent)) {
    throw new Error("The supplied parent cannot contain children.");
  }
  if (node.parent === parent) return;
  parent.appendChild(node);
}

// Plan against the original sibling list before clone/create implicitly inserts
// anything. Re-read the actual list when applying, including for a new page node.
function planPlacement(input, { source, copy = false, type = source?.type, component } = {}) {
  const { index, parentId } = input;
  const parent = parentId && parentId !== figma.currentPage.id ? pageNode(parentId)
    : parentId ? figma.currentPage : source?.parent ?? figma.currentPage;
  for (let ancestor = source?.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === "INSTANCE" || ancestor.remote) throw new Error("Cannot restructure protected instance or library children.");
  }
  for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === "INSTANCE" || ancestor.remote || ancestor.type === "SLOT") throw new Error("Cannot insert into a protected instance, slot or library.");
    if ((source && ancestor.id === source.id) || (component && ancestor.id === component.id)) throw new Error("Cannot create a parenting or component cycle.");
    if (ancestor.type === "COMPONENT" && ["COMPONENT", "COMPONENT_SET"].includes(type)) throw new Error("Cannot nest main components.");
  }
  if (typeof parent?.appendChild !== "function") throw new Error("The supplied parent cannot contain children.");
  if (source?.remote || type === "SLOT" || (parent.type === "COMPONENT_SET" && type !== "COMPONENT") ||
      (type === "SECTION" && !["PAGE", "SECTION"].includes(parent.type))) {
    throw new Error("This layer or destination has protected structure.");
  }
  if (index === undefined) return (node) => {
    if (node.parent !== parent) parent.appendChild(node);
  };
  if (typeof parent.insertChild !== "function" || !["PAGE", "SECTION", "FRAME", "GROUP", "COMPONENT", "COMPONENT_SET"].includes(parent.type)) {
    throw new Error("This parent does not support indexed insertion.");
  }
  const max = parent.children.length - (source && !copy && source.parent?.id === parent.id ? 1 : 0);
  if (!Number.isSafeInteger(index) || index < 0 || index > max) throw new Error(`Invalid final index. Expected an integer from 0 to ${max} in parent ${parent.id}.`);
  return (node) => {
    const old = parent.children.findIndex((child) => child.id === node.id);
    if (old === index) return;
    // A host that indexes the gap before removing the child shifts it left
    // by one on forward moves. Adjust only on that exact observed result.
    parent.insertChild(index, node);
    if (old >= 0 && old < index && parent.children[index - 1]?.id === node.id) parent.insertChild(index + 1, node);
    if (parent.children[index]?.id !== node.id) {
      throw new Error(`Could not verify index ${index} for ${node.id} in ${parent.id}. Inspect sibling order before retrying.`);
    }
  };
}

function hexToColor(hex) {
  const value = hex.slice(1);
  return {
    r: Number.parseInt(value.slice(0, 2), 16) / 255,
    g: Number.parseInt(value.slice(2, 4), 16) / 255,
    b: Number.parseInt(value.slice(4, 6), 16) / 255,
  };
}

function solidPaint(hex, opacity = 1) {
  return { type: "SOLID", color: hexToColor(hex), opacity };
}

async function tokenPaint(hex, tokenId, opacity = 1) {
  const paint = solidPaint(hex ?? "#000000", opacity);
  if (!tokenId) return paint;
  const token = await figma.variables.getVariableByIdAsync(tokenId);
  if (!token || token.resolvedType !== "COLOR") throw new Error("The supplied colour token was not found or is not a colour variable.");
  const bound = figma.variables.setBoundVariableForPaint(paint, "color", token);
  // Binding can reset the paint to full opacity, so reapply the requested opacity explicitly.
  return opacity === 1 ? bound : { ...bound, opacity };
}

async function applyVisualStyle(node, input) {
  let fill;
  let stroke;
  const hasFillSource = input.fillColor !== undefined || input.fillTokenId !== undefined;
  if (input.noFill === true && hasFillSource) throw new Error("noFill cannot be combined with fillColor or fillTokenId.");
  // No fill requested: either noFill, or an opacity of 0 with no colour/token to apply it to.
  const clearFill = (input.noFill === true || (input.fillOpacity === 0 && !hasFillSource)) && "fills" in node;
  if (hasFillSource && "fills" in node) {
    fill = await tokenPaint(input.fillColor, input.fillTokenId, input.fillOpacity ?? 1);
  }
  if ((input.strokeColor !== undefined || input.strokeTokenId !== undefined) && "strokes" in node) {
    stroke = await tokenPaint(input.strokeColor, input.strokeTokenId, input.strokeOpacity ?? 1);
  }
  // Resolve both tokens before touching the existing node.
  if (clearFill) node.fills = [];
  else if (fill) node.fills = [fill];
  if (stroke) node.strokes = [stroke];
  if (input.strokeWeight !== undefined && "strokeWeight" in node) node.strokeWeight = input.strokeWeight;
  if (input.opacity !== undefined && "opacity" in node) node.opacity = input.opacity;
  if (input.cornerRadius !== undefined && "cornerRadius" in node) node.cornerRadius = input.cornerRadius;
  if (input.clipsContent !== undefined && "clipsContent" in node) node.clipsContent = input.clipsContent;
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function figmaTextCase(value = "original") {
  return value === "small-caps" ? "SMALL_CAPS" : value.toUpperCase();
}

async function createStyledText(input, parent) {
  // A composed tree supplies its own parent. Standalone text uses the same
  // preflight as shapes, and rechecks placement after the font lookup.
  const pageId = figma.currentPage.id;
  if (!parent) planPlacement(input);
  const fonts = [{ family: input.fontFamily, style: input.fontStyle }];
  for (const span of input.spans ?? []) {
    fonts.push({ family: span.fontFamily ?? input.fontFamily, style: span.fontStyle ?? input.fontStyle });
    if (span.end > input.text.length) throw new Error(`Styled span ${span.start}–${span.end} exceeds text length ${input.text.length}.`);
    if (splitsSurrogatePair(input.text, span.start) || splitsSurrogatePair(input.text, span.end)) throw new Error(`Styled span ${span.start}–${span.end} splits a multi-unit character.`);
  }
  const loaded = new Set();
  for (const font of fonts) {
    const key = `${font.family}\u0000${font.style}`;
    if (!loaded.has(key)) {
      loaded.add(key);
      await figma.loadFontAsync(font);
    }
  }

  if (!parent && figma.currentPage.id !== pageId) throw new Error("Page changed during font loading.");
  const place = parent ? (node) => parent.appendChild(node) : planPlacement(input);
  const node = figma.createText();
  try {
    place(node);
    node.name = input.name || input.text.replace(/\s+/g, " ").slice(0, 80) || "Text";
    node.fontName = fonts[0];
    node.fontSize = input.fontSize;
    if (input.lineHeight !== undefined) node.lineHeight = { unit: "PIXELS", value: input.lineHeight };
    if (input.letterSpacing !== undefined) node.letterSpacing = { unit: "PIXELS", value: input.letterSpacing };
    if (input.textAlign !== undefined) node.textAlignHorizontal = input.textAlign.toUpperCase();
    node.characters = input.text;
    node.textCase = figmaTextCase(input.textCase);
    if (input.width !== undefined) {
      node.resize(input.width, Math.max(1, node.height));
      node.textAutoResize = "HEIGHT";
    }
    node.x = input.x;
    node.y = input.y;
    await applyVisualStyle(node, input);

    for (const span of input.spans ?? []) {
      const font = { family: span.fontFamily ?? input.fontFamily, style: span.fontStyle ?? input.fontStyle };
      node.setRangeFontName(span.start, span.end, font);
      if (span.fontSize !== undefined) node.setRangeFontSize(span.start, span.end, span.fontSize);
      if (span.lineHeight !== undefined) node.setRangeLineHeight(span.start, span.end, { unit: "PIXELS", value: span.lineHeight });
      if (span.letterSpacing !== undefined) node.setRangeLetterSpacing(span.start, span.end, { unit: "PIXELS", value: span.letterSpacing });
      if (span.textCase !== undefined) node.setRangeTextCase(span.start, span.end, figmaTextCase(span.textCase));
      if (span.fillColor !== undefined) node.setRangeFills(span.start, span.end, [solidPaint(span.fillColor, span.fillOpacity ?? 1)]);
    }
    return node;
  } catch (error) {
    if (!node.removed) node.remove();
    throw error;
  }
}

function validateArchiveNodes(nodeIds, replacementNodeId) {
  const nodes = nodeIds.map(sceneNode);
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) throw new Error("Archive node IDs must be unique.");
  if (replacementNodeId && nodeIds.includes(replacementNodeId)) throw new Error("The replacement node cannot also be archived.");
  const parent = nodes[0].parent;
  if (!parent || !("children" in parent) || nodes.some((node) => node.parent !== parent)) throw new Error("Archive nodes must be siblings under the same page, frame, section, or group.");
  for (const node of nodes) {
    if (hasInstanceAncestor(node)) throw new Error(`Node ${node.id} is inside an instance and cannot be archived structurally.`);
    let current = node.parent;
    while (current && current !== parent) {
      if (nodeIds.includes(current.id)) throw new Error("Archive IDs cannot contain both an ancestor and its descendant.");
      current = current.parent;
    }
  }
  const replacement = replacementNodeId ? sceneNode(replacementNodeId) : null;
  return { nodes, parent, replacement };
}

function archiveNodes(input, prepared) {
  const { nodes, parent, replacement } = prepared ?? validateArchiveNodes(input.nodeIds, input.replacementNodeId);
  const previousChildren = new Set(parent.children);
  const snapshots = nodes.map((node) => ({ node, index: parent.children.indexOf(node), visible: node.visible, x: node.x, y: node.y, transform: node.relativeTransform ? cloneValue(node.relativeTransform) : null }));
  let group;
  try {
    group = figma.group(nodes, parent);
    group.name = input.archiveName;
    group.setPluginData("figma_local_bridge.archivedAt", new Date().toISOString());
    group.setPluginData("figma_local_bridge.replacementNodeId", replacement?.id ?? "");
    group.setPluginData("figma_local_bridge.reason", input.reason ?? "");
    group.visible = false;
    return {
      createdNodeIds: [group.id],
      mutatedNodeIds: nodes.map((node) => node.id),
      archive: { id: group.id, name: group.name, hidden: true, archivedNodeIds: nodes.map((node) => node.id), replacementNodeId: replacement?.id ?? null, reason: input.reason ?? null },
    };
  } catch (error) {
    // Grouping may throw after reparenting, before returning the new group.
    const groups = new Set([group, ...parent.children.filter((node) => !previousChildren.has(node) && node.type === "GROUP")].filter(Boolean));
    const unrestored = [];
    // Evacuate originals before removing temporary groups, so their indices
    // cannot displace unaffected siblings during final order restoration.
    for (const snapshot of snapshots) {
      try { parent.appendChild(snapshot.node); }
      catch (_) { unrestored.push(snapshot.node.id); }
    }
    for (const candidate of groups) if (!candidate.removed && candidate.children.length === 0) candidate.remove();
    for (const snapshot of snapshots.sort((a, b) => a.index - b.index)) {
      try {
        parent.insertChild(snapshot.index, snapshot.node);
        snapshot.node.visible = snapshot.visible;
        if (snapshot.transform) snapshot.node.relativeTransform = snapshot.transform;
        else { snapshot.node.x = snapshot.x; snapshot.node.y = snapshot.y; }
      } catch (_) {
        unrestored.push(snapshot.node.id);
      }
    }
    if (unrestored.length) throw new Error(`Archive failed and originals ${unrestored.join(", ")} could not be fully restored. Inspect these nodes before retrying.`);
    throw error;
  }
}

function applyComposedImage(node, element) {
  if (!element.imageSourceNodeId) return null;
  if (!("fills" in node)) throw new Error(`Composed element “${element.key}” cannot accept an image fill.`);
  const source = sceneNode(element.imageSourceNodeId);
  const { paint, adjustment } = copiedImagePaint(source, node, element.imageScaleMode, element.imageTransform);
  node.fills = [paint];
  return { sourceNodeId: source.id, scaleMode: paint.scaleMode, imageTransform: paint.imageTransform ?? null, adjustment };
}

function auditComposedImages(elements, byKey) {
  const required = elements.filter((element) => element.imageRequired || element.imageSourceNodeId);
  const warnings = [];
  for (const element of required) {
    const node = byKey.get(element.key);
    const fills = node && "fills" in node && node.fills !== figma.mixed ? node.fills : [];
    const filled = node && visibilityInfo(figma.currentPage, node).effectiveVisible
      && fills.some((fill) => fill.type === "IMAGE" && fill.imageHash && fill.visible !== false && (fill.opacity ?? 1) > 0);
    if (!filled) warnings.push({ key: element.key, nodeId: node?.id ?? null, name: element.name, warning: "Required image area has no visible image fill." });
  }
  return { requiredCount: required.length, filledCount: required.length - warnings.length, warningCount: warnings.length, warnings };
}

async function composeFrame(input, reportProgress = async () => {}) {
  await reportProgress({ phase: "preflight", message: "Checking composition inputs and archive targets.", current: 2, total: 100, percent: 2 });
  const keys = new Set();
  for (const element of input.elements) {
    if (keys.has(element.key)) throw new Error(`Duplicate compose element key “${element.key}”.`);
    if (element.parentKey && !keys.has(element.parentKey)) throw new Error(`Element “${element.key}” refers to parentKey “${element.parentKey}” before that parent is created.`);
    if (element.imageTransform && !element.imageSourceNodeId) throw new Error(`Element “${element.key}” supplies imageTransform without imageSourceNodeId.`);
    keys.add(element.key);
  }
  const preparedArchive = input.archiveNodeIds.length ? validateArchiveNodes(input.archiveNodeIds) : null;
  const root = figma.createFrame();
  const created = [root];
  const byKey = new Map();
  const imageFillAdjustments = [];
  try {
    await reportProgress({ phase: "root", message: "Creating the native root frame.", current: 8, total: 100, percent: 8 });
    root.name = input.frame.name;
    root.resize(input.frame.width, input.frame.height);
    appendToParent(root, input.frame.parentId);
    root.x = input.frame.x;
    root.y = input.frame.y;
    await applyVisualStyle(root, input.frame);
    applyAutoLayout(root, { direction: input.frame.layout ?? "none", itemSpacing: input.frame.itemSpacing ?? 0, padding: input.frame.padding ?? 0, ...extraFrameLayout(input.frame) });
    const checkPlacement = () => {
      const bounds = layoutBounds(root);
      if (!bounds || !root.parent || !("children" in root.parent)) throw new Error("The composed frame has no inspectable canvas placement.");
      const report = siblingCollisionReport(bounds, root.parent, [root.id, ...input.archiveNodeIds], false, 250);
      if ((input.collisionPolicy ?? "reject") === "reject" && !report.clear) {
        throw new Error(`The composed frame would overlap ${report.overlapCount} existing sibling node${report.overlapCount === 1 ? "" : "s"}. Inspect canvas layout or choose collisionPolicy=report only when the overlap is intentional.`);
      }
      return report;
    };
    checkPlacement();

    for (let index = 0; index < input.elements.length; index += 1) {
      const element = input.elements[index];
      const elementPercent = 12 + Math.round((index / Math.max(1, input.elements.length)) * 58);
      await reportProgress({ phase: "elements", message: `Creating ${element.name || element.key}.`, current: elementPercent, total: 100, percent: elementPercent });
      const parent = element.parentKey ? byKey.get(element.parentKey) : root;
      if (!parent || !("appendChild" in parent)) throw new Error(`Element “${element.key}” requires a frame parent.`);
      let node;
      if (element.type === "frame") {
        node = figma.createFrame();
        parent.appendChild(node);
        node.name = element.name;
        node.resize(element.width, element.height);
        node.x = element.x;
        node.y = element.y;
        await applyVisualStyle(node, element);
        applyAutoLayout(node, { direction: element.layout, itemSpacing: element.itemSpacing, padding: element.padding, ...extraFrameLayout(element) });
      } else if (element.type === "rectangle") {
        node = figma.createRectangle();
        parent.appendChild(node);
        node.name = element.name;
        node.resize(element.width, element.height);
        node.x = element.x;
        node.y = element.y;
        await applyVisualStyle(node, element);
      } else {
        node = await createStyledText(element, parent);
      }
      if (element.type !== "text") {
        const image = applyComposedImage(node, element);
        if (image?.adjustment) imageFillAdjustments.push({ key: element.key, nodeId: node.id, ...image.adjustment });
      }
      created.push(node);
      byKey.set(element.key, node);
    }

    if (created.length !== input.elements.length + 1 || byKey.size !== input.elements.length) {
      throw new Error(`Composition created ${created.length - 1} of ${input.elements.length} requested native elements.`);
    }

    await reportProgress({ phase: "image-audit", message: "Checking required image areas.", current: 74, total: 100, percent: 74 });
    const imageAudit = auditComposedImages(input.elements, byKey);
    if (input.audit) await reportProgress({ phase: "text-audit", message: "Auditing text overflow.", current: 80, total: 100, percent: 80 });
    const audits = input.audit ? [{ frameId: root.id, result: auditSummary(await auditTextOverflow(root, { includeHidden: false })) }] : [];
    if (input.export) await reportProgress({ phase: "export", message: "Exporting the composed frame preview.", current: 88, total: 100, percent: 88 });
    const exports = input.export ? [{ frameId: root.id, result: { ...(await screenshotNode(root, input)), nodeName: root.name } }] : [];
    focus(root);
    const verificationComplete = audits.every((item) => !item.error) && exports.every((item) => !item.error) && imageAudit.warningCount === 0;
    if (preparedArchive && verificationComplete) {
      await reportProgress({ phase: "archive", message: "Checking final layout before archiving.", current: 96, total: 100, percent: 96 });
    }
    // Auto-layout can resize the root as children are added. No asynchronous
    // boundary between this final check and archiving the previous layout.
    const placement = checkPlacement();
    const result = {
      ok: true,
      createdNodeIds: created.map((node) => node.id),
      frame: serializeNode(root),
      elements: [...byKey].map(([key, node]) => ({ key, id: node.id, name: node.name, type: node.type })),
      placement,
      audits,
      imageAudit,
      imageFillAdjustments,
      exports,
      verificationComplete,
    };
    if (preparedArchive && verificationComplete) {
      const archived = archiveNodes({ nodeIds: input.archiveNodeIds, replacementNodeId: root.id, archiveName: input.archiveName, reason: input.archiveReason }, { ...preparedArchive, replacement: root });
      result.archived = archived.archive;
    } else if (preparedArchive) {
      result.archiveSkipped = { reason: "Composition verification is incomplete; previous nodes were preserved.", nodeIds: input.archiveNodeIds };
    }
    // The layout is committed. A lost progress connection must not undo it.
    try {
      await reportProgress({ phase: "complete", message: verificationComplete ? "Composition complete and verified." : "Composition complete with verification warnings.", current: 100, total: 100, percent: 100 });
    } catch (_) {}
    return result;
  } catch (error) {
    if (!root.removed) root.remove();
    throw error;
  }
}

function colorHex(color) {
  const channel = (value) => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`.toUpperCase();
}

async function listPageTokens(input) {
  const [variables, paintStyles, textStyles, effectStyles] = await Promise.all([
    figma.variables.getLocalVariablesAsync(), figma.getLocalPaintStylesAsync(), figma.getLocalTextStylesAsync(), figma.getLocalEffectStylesAsync(),
  ]);
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const collectionById = new Map(collections.map((collection) => [collection.id, collection]));
  const result = {
    variables: variables.slice(0, input.limit).map((variable) => ({
      id: variable.id, name: variable.name, type: variable.resolvedType, scopes: variable.scopes,
      collection: collectionById.get(variable.variableCollectionId)?.name ?? null,
      valuesByMode: cloneValue(variable.valuesByMode),
    })),
    paintStyles: paintStyles.slice(0, input.limit).map((style) => ({ id: style.id, name: style.name, paints: style.paints.map(summarizePaint) })),
    textStyles: textStyles.slice(0, input.limit).map((style) => ({ id: style.id, name: style.name, fontName: style.fontName, fontSize: style.fontSize, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing })),
    effectStyles: effectStyles.slice(0, input.limit).map((style) => ({ id: style.id, name: style.name, effectCount: style.effects.length })),
  };
  if (input.includePageUsage) {
    const colors = new Map();
    const fonts = new Map();
    for (const node of figma.currentPage.findAll(() => true).slice(0, input.limit)) {
      if ("fills" in node && node.fills !== figma.mixed) {
        for (const paint of node.fills) if (paint.type === "SOLID") colors.set(colorHex(paint.color), { value: colorHex(paint.color), opacity: paint.opacity ?? 1 });
      }
      if (node.type === "TEXT") {
        for (const segment of node.getStyledTextSegments(["fontName", "fontSize"])) {
          const key = `${segment.fontName.family}\u0000${segment.fontName.style}\u0000${segment.fontSize}`;
          fonts.set(key, { family: segment.fontName.family, style: segment.fontName.style, size: segment.fontSize });
        }
      }
    }
    result.pageUsage = { colors: [...colors.values()], fonts: [...fonts.values()] };
  }
  return result;
}

// A variant cannot report component property definitions itself; its component set owns them.
function propertyOwner(component) {
  return component.parent?.type === "COMPONENT_SET" ? component.parent : component;
}

function componentSummary(component, usageCount = 0) {
  const owner = propertyOwner(component);
  return {
    id: component.id, key: component.key || null, name: component.name, description: component.description || "",
    remote: component.remote === true, usageCount,
    componentSet: component.parent?.type === "COMPONENT_SET"
      ? { id: component.parent.id, key: component.parent.key || null, name: component.parent.name, remote: component.parent.remote === true }
      : null,
    ...(component.parent?.type === "COMPONENT_SET" ? { variantProperties: cloneValue(component.variantProperties ?? {}) } : {}),
    componentProperties: cloneValue(owner.componentPropertyDefinitions ?? {}),
  };
}

function styleSummary(style, usageCount = 0) {
  return { id: style.id, key: style.key || null, name: style.name, type: style.type, description: style.description || "", remote: style.remote === true, usageCount };
}

async function listDesignSystemAssets(input) {
  const usageByComponentId = new Map();
  const usedStyleIds = new Map();
  const pageNodes = figma.currentPage.findAll(() => true).slice(0, input.scanLimit);
  for (const node of pageNodes) {
    if (node.type === "INSTANCE") {
      const main = await node.getMainComponentAsync();
      if (main) usageByComponentId.set(main.id, (usageByComponentId.get(main.id) ?? 0) + 1);
    }
    for (const [aspect, property] of [["fill", "fillStyleId"], ["stroke", "strokeStyleId"], ["effect", "effectStyleId"], ["grid", "gridStyleId"], ["text", "textStyleId"]]) {
      const styleId = node[property];
      if (typeof styleId === "string" && styleId) {
        const usage = usedStyleIds.get(styleId) ?? { aspects: new Set(), count: 0 };
        usage.aspects.add(aspect);
        usage.count += 1;
        usedStyleIds.set(styleId, usage);
      }
    }
  }
  await figma.loadAllPagesAsync();
  const definitions = figma.root.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] }).filter((node) => !node.remote);
  const localComponents = definitions.filter((node) => node.type === "COMPONENT");
  const localComponentSets = definitions.filter((node) => node.type === "COMPONENT_SET");
  const [localPaintStyles, localTextStyles, localEffectStyles, localGridStyles, localVariables, localCollections] = await Promise.all([
    figma.getLocalPaintStylesAsync(), figma.getLocalTextStylesAsync(),
    figma.getLocalEffectStylesAsync(), figma.getLocalGridStylesAsync(), figma.variables.getLocalVariablesAsync(), figma.variables.getLocalVariableCollectionsAsync(),
  ]);
  const usedComponents = [];
  for (const [id, count] of usageByComponentId) {
    const component = await figma.getNodeByIdAsync(id);
    if (component?.type === "COMPONENT") usedComponents.push(componentSummary(component, count));
  }
  const usedStyles = [];
  for (const [id, usage] of usedStyleIds) {
    const style = await figma.getStyleByIdAsync(id);
    if (style) usedStyles.push({ ...styleSummary(style, usage.count), aspects: [...usage.aspects] });
  }
  let linkedLibraryVariableCollections = [];
  let linkedLibraryWarning = null;
  if (input.includeLinkedLibraries && figma.teamLibrary?.getAvailableLibraryVariableCollectionsAsync) {
    try {
      linkedLibraryVariableCollections = (await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync()).slice(0, input.limit).map((collection) => ({ key: collection.key, name: collection.name, libraryName: collection.libraryName }));
    } catch (error) {
      linkedLibraryWarning = errorMessage(error);
    }
  }
  return {
    page: { id: figma.currentPage.id, name: figma.currentPage.name },
    scan: { nodeCount: pageNodes.length, truncated: pageNodes.length === input.scanLimit },
    components: {
      used: usedComponents.slice(0, input.limit),
      local: localComponents.slice(0, input.limit).map((component) => componentSummary(component, usageByComponentId.get(component.id) ?? 0)),
      localSets: localComponentSets.slice(0, input.limit).map((set) => ({ id: set.id, key: set.key || null, name: set.name, description: set.description || "", remote: set.remote === true, variantGroupProperties: cloneValue(set.variantGroupProperties ?? {}) })),
    },
    styles: {
      used: usedStyles.slice(0, input.limit),
      local: [...localPaintStyles, ...localTextStyles, ...localEffectStyles, ...localGridStyles].slice(0, input.limit).map((style) => styleSummary(style)),
    },
    variables: {
      localCollections: localCollections.slice(0, input.limit).map((collection) => ({ id: collection.id, key: collection.key || null, name: collection.name, modes: collection.modes, variableCount: collection.variableIds.length })),
      local: localVariables.slice(0, input.limit).map((variable) => ({ id: variable.id, key: variable.key || null, name: variable.name, type: variable.resolvedType, collectionId: variable.variableCollectionId, scopes: variable.scopes })),
      linkedLibraryCollections: linkedLibraryVariableCollections,
    },
    ...(linkedLibraryWarning ? { warning: `Linked library variables could not be listed: ${linkedLibraryWarning}` } : {}),
    guidance: "Prefer a matching used remote component/style, then a local component/style or bound variable. A library must already be enabled in this Figma file; plugins cannot enable libraries.",
  };
}

function variantComponents(set) {
  return (set.children ?? []).filter((child) => child.type === "COMPONENT");
}

function matchVariantProperty(variant, name) {
  const properties = variant.variantProperties ?? {};
  if (name in properties) return name;
  return Object.keys(properties).find((key) => key.toLowerCase() === name.toLowerCase());
}

// Picks the variant of a set that matches the requested properties; unspecified
// properties keep the set's default variant (or the base variant) values.
function resolveVariant(set, requested, base) {
  const variants = variantComponents(set);
  if (variants.length === 0) throw new Error(`Component set ${set.name} (${set.id}) has no variants.`);
  const start = base ?? set.defaultVariant ?? variants[0];
  const wanted = { ...(start.variantProperties ?? {}) };
  for (const [name, value] of Object.entries(requested ?? {})) {
    const key = matchVariantProperty(start, name);
    if (!key) throw new Error(`${set.name} has no variant property "${name}". Properties: ${Object.keys(start.variantProperties ?? {}).join(", ") || "none"}.`);
    wanted[key] = value;
  }
  const matches = variants.filter((variant) => Object.entries(wanted).every(([key, value]) => (variant.variantProperties ?? {})[key] === value));
  if (matches.length === 0) {
    const available = variants.map((variant) => JSON.stringify(variant.variantProperties ?? {})).slice(0, 20).join("; ");
    throw new Error(`${set.name} has no variant matching ${JSON.stringify(wanted)}. Available: ${available}.`);
  }
  return matches[0];
}

function batchMainAllowed(component, extended, placed) {
  if (!component || component.removed || component.type !== "COMPONENT") return false;
  const owner = propertyOwner(component);
  if (owner.removed) return false;
  if (component.remote || owner.remote) return extended && placed;
  if (belongsToCurrentPage(component)) return true;
  if (!extended || component.remote !== false || owner.remote !== false) return false;
  for (let parent = owner.parent; parent; parent = parent.parent) {
    if (parent.type === "PAGE") return !parent.removed && parent.parent?.type === "DOCUMENT" && parent.parent === figma.root;
  }
  return false;
}

function validateBatchInstance(component, properties, extended, placed = false) {
  if (!batchMainAllowed(component, extended, placed)) {
    throw new Error("A batch instance requires a verified local component in this file. Cross-page sources and placed library overrides need ordered-batch-edits-v1.");
  }
  const owner = propertyOwner(component);
  const definitions = owner.componentPropertyDefinitions ?? {};
  for (const [key, value] of Object.entries(properties ?? {})) {
    const type = Object.prototype.hasOwnProperty.call(definitions, key) ? definitions[key]?.type : undefined;
    if (type === "INSTANCE_SWAP" && typeof value === "string") {
      const swap = sceneNode(value);
      if (swap.type === "COMPONENT" && !swap.remote && !propertyOwner(swap).remote) continue;
    } else if (type === "BOOLEAN" && typeof value === "boolean") continue;
    else if (type === "TEXT" && typeof value === "string") continue;
    throw new Error(`Invalid batch instance override "${key}". Use exact exposed keys, current-page component IDs for swaps and variantProperties for variants.`);
  }
}

async function createComponentInstance(input, checkContext, extended) {
  const pageId = figma.currentPage.id;
  if (input.index !== undefined || input.parentId) planPlacement(input);
  let component;
  const hasVariantProperties = input.variantProperties && Object.keys(input.variantProperties).length > 0;
  if (input.componentId) {
    const source = await figma.getNodeByIdAsync(input.componentId);
    if (checkContext && (source?.id !== input.componentId || source.removed || source.remote)) {
      throw new Error("Batch creation requires the exact local component or set ID.");
    }
    if (source?.type === "COMPONENT_SET") {
      component = resolveVariant(source, input.variantProperties);
    } else if (source?.type === "COMPONENT") {
      if (hasVariantProperties) {
        if (source.parent?.type !== "COMPONENT_SET") throw new Error(`variantProperties only apply to a component set or one of its variants; ${source.name} is a standalone component.`);
        component = resolveVariant(source.parent, input.variantProperties, source);
      } else {
        component = source;
      }
    } else {
      throw new Error(`Component ${input.componentId} was not found in the current file. ${conversionHint}`);
    }
  } else {
    component = await figma.importComponentByKeyAsync(input.componentKey);
    if (hasVariantProperties) {
      if (component.parent?.type !== "COMPONENT_SET") throw new Error("variantProperties only apply to components that belong to a component set.");
      component = resolveVariant(component.parent, input.variantProperties, component);
    }
  }
  if (checkContext) {
    await checkContext();
    validateBatchInstance(component, input.componentProperties, extended);
  }
  if (figma.currentPage.id !== pageId) throw new Error("The page changed during component lookup.");
  const place = planPlacement(input, { component });
  const instance = component.createInstance();
  try {
    place(instance);
    instance.name = input.name ?? propertyOwner(component).name;
    instance.x = input.x;
    instance.y = input.y;
    if (input.componentProperties && Object.keys(input.componentProperties).length) instance.setProperties(input.componentProperties);
    focus(instance);
    return {
      createdNodeIds: [instance.id], instanceId: instance.id, component: componentSummary(component), instance: serializeNode(instance),
      ...(component.parent?.type === "COMPONENT_SET" ? { variantProperties: cloneValue(component.variantProperties ?? {}) } : {}),
      componentProperties: cloneValue(instance.componentProperties ?? {}),
      exposedPropertyKeys: Object.keys(instance.componentProperties ?? {}),
    };
  } catch (error) {
    removeFailedCreation(instance, error);
  }
}

function partialStyleResult(targets, completedCount, hasCurrentTarget) {
  return {
    ok: false,
    partial: true,
    completedNodeIds: targets.slice(0, completedCount).map((node) => node.id),
    potentiallyMutatedNodeIds: hasCurrentTarget ? [targets[completedCount].id] : [],
    unattemptedNodeIds: targets.slice(completedCount + (hasCurrentTarget ? 1 : 0)).map((node) => node.id),
    error: "Figma could not complete the style operation. Re-read the affected nodes before retrying.",
  };
}

async function applyDesignStyle(input) {
  const style = input.styleId ? await figma.getStyleByIdAsync(input.styleId) : await figma.importStyleByKeyAsync(input.styleKey);
  if (!style) throw new Error("The requested Figma style was not found.");
  const targets = input.targetNodeIds.map(sceneNode);
  const styleTypes = { fill: "PAINT", stroke: "PAINT", effect: "EFFECT", text: "TEXT" };
  const methods = { fill: "setFillStyleIdAsync", stroke: "setStrokeStyleIdAsync", effect: "setEffectStyleIdAsync", text: "setTextStyleIdAsync" };
  const method = methods[input.aspect];
  if (!method || style.type !== styleTypes[input.aspect]) throw new Error(`The requested style is incompatible with aspect ${input.aspect}.`);
  for (const target of targets) {
    if (typeof target[method] !== "function" || (input.aspect === "text" && target.type !== "TEXT")) throw new Error(`Node ${target.id} cannot accept a ${input.aspect} style.`);
  }
  if (input.aspect === "text") {
    for (const target of targets) await loadCurrentTextFonts(target);
    await figma.loadFontAsync(style.fontName);
  }
  for (let index = 0; index < targets.length; index++) {
    try { await targets[index][method](style.id); }
    catch (_) { return partialStyleResult(targets, index, true); }
  }
  try {
    if (targets.length) figma.viewport.scrollAndZoomIntoView(targets);
    return { style: styleSummary(style), aspect: input.aspect, mutatedNodeIds: targets.map((target) => target.id), targets: targets.map(serializeNode) };
  } catch (_) { return partialStyleResult(targets, targets.length, false); }
}

async function copyStyleFromNode(input) {
  const source = sceneNode(input.sourceNodeId);
  const targets = input.targetNodeIds.map(sceneNode);
  let textStyle = null;
  if (input.aspects.includes("typography")) {
    if (source.type !== "TEXT") throw new Error("Typography can only be copied from a text source node.");
    const segment = source.characters.length ? source.getStyledTextSegments(["fontName", "fontSize", "lineHeight", "letterSpacing", "textCase", "fills"])[0] : null;
    if (input.textSource === "whole" && [source.fontName, source.fontSize, source.lineHeight, source.letterSpacing, source.textCase].includes(figma.mixed)) throw new Error("Source typography is mixed; use textSource=first-span or choose a uniform source node.");
    textStyle = segment ?? { fontName: source.fontName, fontSize: source.fontSize, lineHeight: source.lineHeight, letterSpacing: source.letterSpacing, textCase: source.textCase, fills: source.fills };
    await figma.loadFontAsync(textStyle.fontName);
  }
  if (textStyle) {
    for (const target of targets) if (target.type !== "TEXT") throw new Error(`Typography target ${target.id} is not text.`);
    for (const target of targets) await loadCurrentTextFonts(target);
  }
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    try {
      if (input.aspects.includes("fills") && "fills" in source && "fills" in target && source.fills !== figma.mixed) target.fills = cloneValue(source.fills);
      if (input.aspects.includes("strokes") && "strokes" in source && "strokes" in target && source.strokes !== figma.mixed) {
        target.strokes = cloneValue(source.strokes);
        if ("strokeWeight" in source && "strokeWeight" in target && source.strokeWeight !== figma.mixed) target.strokeWeight = source.strokeWeight;
      }
      if (input.aspects.includes("effects") && "effects" in source && "effects" in target) target.effects = cloneValue(source.effects);
      if (input.aspects.includes("corners") && "cornerRadius" in source && "cornerRadius" in target && source.cornerRadius !== figma.mixed) target.cornerRadius = source.cornerRadius;
      if (input.aspects.includes("opacity") && "opacity" in source && "opacity" in target) target.opacity = source.opacity;
      if (input.aspects.includes("typography")) {
        target.fontName = textStyle.fontName;
        target.fontSize = textStyle.fontSize;
        target.lineHeight = textStyle.lineHeight;
        target.letterSpacing = textStyle.letterSpacing;
        target.textCase = textStyle.textCase;
        if (textStyle.fills && textStyle.fills !== figma.mixed) target.fills = cloneValue(textStyle.fills);
      }
    } catch (_) { return partialStyleResult(targets, index, true); }
  }
  try {
    if (targets.length) figma.viewport.scrollAndZoomIntoView(targets);
    return { sourceNodeId: source.id, mutatedNodeIds: targets.map((node) => node.id), targets: targets.map(serializeNode), aspects: input.aspects };
  } catch (_) { return partialStyleResult(targets, targets.length, false); }
}

function imageFill(node) {
  if (!("fills" in node) || node.fills === figma.mixed) throw new Error(`Node ${node.id} does not have readable fills.`);
  const paint = node.fills.find((fill) => fill.type === "IMAGE" && fill.imageHash);
  if (!paint) throw new Error(`Node ${node.id} has no image fill.`);
  return paint;
}

function aspectRatioChanged(width, height, nextWidth, nextHeight) {
  const horizontal = nextWidth * height;
  const vertical = nextHeight * width;
  return Math.abs(horizontal - vertical) > 1e-6 * Math.max(Math.abs(horizontal), Math.abs(vertical));
}

function copiedImagePaint(source, target, scaleMode, imageTransform) {
  const paint = cloneValue(imageFill(source));
  let adjustment = null;
  if (!scaleMode && !imageTransform && paint.scaleMode === "CROP"
    && aspectRatioChanged(source.width, source.height, target.width, target.height)) {
    paint.scaleMode = "FILL";
    adjustment = { from: "CROP", to: "FILL", reason: "aspect-ratio-changed" };
  }
  if (scaleMode) paint.scaleMode = scaleMode;
  if (imageTransform) {
    paint.scaleMode = "CROP";
    paint.imageTransform = imageTransform;
  } else if (paint.scaleMode !== "CROP") {
    delete paint.imageTransform;
  }
  return { paint, adjustment };
}

function copyImageFill(input) {
  const source = sceneNode(input.sourceNodeId);
  const target = sceneNode(input.targetNodeId);
  if (!("fills" in target)) throw new Error("Target node cannot accept image fills.");
  const { paint, adjustment } = copiedImagePaint(source, target, input.scaleMode, input.imageTransform);
  target.fills = [paint];
  focus(target);
  return { sourceNodeId: source.id, mutatedNodeIds: [target.id], target: serializeNode(target), image: { scaleMode: paint.scaleMode, imageTransform: paint.imageTransform ?? null, adjustment } };
}

function decodeBase64(value) {
  if (typeof figma.base64Decode === "function") return figma.base64Decode(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function placeLocalImage(input) {
  const place = planPlacement(input);
  const node = figma.createRectangle();
  try {
    node.name = input.name;
    node.resize(input.width, input.height);
    place(node);
    node.x = input.x;
    node.y = input.y;
    const image = figma.createImage(decodeBase64(input.imageBase64));
    const paint = { type: "IMAGE", imageHash: image.hash, scaleMode: input.imageTransform ? "CROP" : input.scaleMode };
    if (input.imageTransform) paint.imageTransform = input.imageTransform;
    node.fills = [paint];
    if (input.cornerRadius !== undefined) node.cornerRadius = input.cornerRadius;
    if (input.opacity !== undefined) node.opacity = input.opacity;
    focus(node);
    return { createdNodeIds: [node.id], node: serializeNode(node), source: { path: input.sourcePath, mimeType: input.mimeType }, image: { scaleMode: paint.scaleMode, imageTransform: paint.imageTransform ?? null } };
  } catch (error) {
    return removeFailedCreation(node, error);
  }
}

function sceneNode(nodeId) {
  const node = pageNode(nodeId);
  if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error("Select a visible object, not the page.");
  return node;
}

// Validate every rename before touching any node, so a stale or missing target
// leaves the whole batch unapplied rather than half-renamed.
function renameNodes(input) {
  const seen = new Set();
  const targets = input.renames.map((rename) => {
    if (seen.has(rename.nodeId)) throw new Error(`Rename stopped before any change: node ${rename.nodeId} appears more than once.`);
    seen.add(rename.nodeId);
    const name = rename.name.trim();
    if (!name) throw new Error(`Rename stopped before any change: the new name for node ${rename.nodeId} is blank.`);
    let node;
    try { node = sceneNode(rename.nodeId); }
    catch (error) { throw new Error(`Rename stopped before any change: node ${rename.nodeId} was not found as a scene node on the current page (${errorMessage(error)})`); }
    return { node, name, expectedName: rename.expectedName };
  });

  const mismatches = targets
    .filter((target) => target.expectedName !== undefined && target.node.name !== target.expectedName)
    .map((target) => ({ nodeId: target.node.id, expectedName: target.expectedName, currentName: target.node.name }));
  if (mismatches.length > 0) {
    throw new Error(`Rename stopped before any change: ${mismatches.length} node(s) no longer have the expected name. Re-read the names and retry. ${JSON.stringify(mismatches.slice(0, 10))}`);
  }

  const renamed = [];
  const unchanged = [];
  const attempted = [];
  try {
    for (const target of targets) {
      const previousName = target.node.name;
      if (previousName === target.name) {
        unchanged.push({ nodeId: target.node.id, name: previousName });
        continue;
      }
      attempted.push({ node: target.node, previousName });
      target.node.name = target.name;
      renamed.push({ nodeId: target.node.id, type: target.node.type, previousName, name: target.node.name });
    }
  } catch (error) {
    const uncertain = [];
    for (const { node, previousName } of attempted.reverse()) {
      try { if (node.name !== previousName) node.name = previousName; } catch (_) {}
      try { if (node.name !== previousName) uncertain.push(node.id); } catch (_) { uncertain.push(node.id); }
    }
    const recovery = uncertain.length ? `Inspect nodes ${uncertain.join(", ")} before retrying; their names may have changed.` : "Previous names verified.";
    const failure = new Error(`Rename failed: ${errorMessage(error)}. ${recovery}`);
    failure.uncertainNodeIds = uncertain;
    throw failure;
  }
  return {
    page: { id: figma.currentPage.id, name: figma.currentPage.name },
    mutatedNodeIds: renamed.map((entry) => entry.nodeId),
    renamedCount: renamed.length,
    unchangedCount: unchanged.length,
    renamed,
    unchanged,
  };
}

function autoLayoutNode(nodeId) {
  if (nodeId) {
    return compatibleAutoLayoutNode(pageNode(nodeId));
  }
  if (figma.currentPage.selection.length !== 1) {
    throw new Error("Select exactly one frame, component, component set, or instance—or provide its node ID.");
  }
  return compatibleAutoLayoutNode(figma.currentPage.selection[0]);
}

function applyAutoLayout(node, input) {
  node.layoutMode = input.direction === "none" ? "NONE" : input.direction === "horizontal" ? "HORIZONTAL" : "VERTICAL";
  if (node.layoutMode !== "NONE") {
    node.itemSpacing = input.itemSpacing;
    node.paddingTop = input.padding;
    node.paddingRight = input.padding;
    node.paddingBottom = input.padding;
    node.paddingLeft = input.padding;
  }
  // Additive: per-side padding, axis sizing and alignment apply only when supplied.
  const extras = extraFrameLayout(input);
  if (Object.keys(extras).length) applyAssignments(node, layoutPlan(node, extras));
}

// ---------------------------------------------------------------------------
// Design-system tools: variables, bindings, styles, components, pages, layout.
// Check known constraints before writing. Some native changes cannot be reversed.
// ---------------------------------------------------------------------------

const colorWithAlphaPattern = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const variableScopeNames = new Set([
  "ALL_SCOPES", "TEXT_CONTENT", "CORNER_RADIUS", "WIDTH_HEIGHT", "GAP", "ALL_FILLS", "FRAME_FILL", "SHAPE_FILL", "TEXT_FILL",
  "STROKE_COLOR", "STROKE_FLOAT", "EFFECT_FLOAT", "EFFECT_COLOR", "OPACITY", "FONT_FAMILY", "FONT_STYLE", "FONT_WEIGHT",
  "FONT_SIZE", "LINE_HEIGHT", "LETTER_SPACING", "PARAGRAPH_SPACING", "PARAGRAPH_INDENT",
]);

function hexToColorAlpha(hex) {
  return { ...hexToColor(hex), a: hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1 };
}

function describeValue(value) {
  return typeof value === "string" ? `"${value}"` : JSON.stringify(value);
}

function isAliasValue(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.alias === "string";
}

function validateVariableLiteral(type, value, where) {
  if (type === "COLOR") {
    if (typeof value !== "string" || !colorWithAlphaPattern.test(value)) throw new Error(`${where}: COLOR values must be #RRGGBB or #RRGGBBAA, got ${describeValue(value)}.`);
  } else if (type === "FLOAT") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${where}: FLOAT values must be finite numbers, got ${describeValue(value)}.`);
  } else if (type === "STRING") {
    if (typeof value !== "string") throw new Error(`${where}: STRING values must be strings, got ${describeValue(value)}.`);
  } else if (type === "BOOLEAN") {
    if (typeof value !== "boolean") throw new Error(`${where}: BOOLEAN values must be true or false, got ${describeValue(value)}.`);
  } else {
    throw new Error(`${where}: unsupported variable type "${type}".`);
  }
}

function variableLiteralValue(type, value) {
  return type === "COLOR" ? hexToColorAlpha(value) : value;
}

function variableAliasCycle(plan) {
  const modes = new Set(plan.flatMap((entry) => Object.keys(entry.values)));
  for (const mode of modes) {
    const state = new Map();
    const visit = (entry) => {
      if (state.get(entry) === "done") return false;
      if (state.get(entry) === "active") return true;
      state.set(entry, "active");
      const target = entry.aliases.get(mode);
      if (target?.entry && visit(target.entry)) return true;
      state.set(entry, "done");
      return false;
    };
    for (const entry of plan) if (visit(entry)) return true;
  }
  return false;
}

async function createVariables(input) {
  const fail = (message) => { throw new Error(`No variables were created or changed: ${message}`); };
  const modeNames = input.modes.map((mode) => mode.trim());
  if (modeNames.length === 0 || modeNames.some((mode) => !mode)) fail("every mode needs a name.");
  if (new Set(modeNames).size !== modeNames.length) fail("mode names must be unique.");
  if (input.variables.length === 0) fail("supply at least one variable.");
  if (input.variables.length > 200) fail("at most 200 variables can be created per call.");

  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const existingCollection = collections.find((candidate) => candidate.name === input.collectionName);
  const allVariables = await figma.variables.getLocalVariablesAsync();
  const sameCollection = existingCollection ? allVariables.filter((variable) => variable.variableCollectionId === existingCollection.id) : [];
  const existingByName = new Map(sameCollection.map((variable) => [variable.name, variable]));
  const otherVariables = allVariables.filter((variable) => !existingCollection || variable.variableCollectionId !== existingCollection.id);
  const existingModeNames = new Set((existingCollection?.modes ?? []).map((mode) => mode.name));
  const newModeNames = existingCollection ? modeNames.filter((mode) => !existingModeNames.has(mode)) : modeNames.slice(1);

  const seen = new Set();
  const plan = input.variables.map((spec) => {
    const name = spec.name.trim();
    if (!name) fail("a variable name is blank.");
    if (seen.has(name)) fail(`variable "${name}" appears more than once.`);
    seen.add(name);
    const where = `Variable "${name}"`;
    const existing = existingByName.get(name);
    if (existing && existing.resolvedType !== spec.type) fail(`${where} already exists in "${input.collectionName}" as ${existing.resolvedType}, not ${spec.type}.`);
    const values = spec.values ?? {};
    const valueModes = Object.keys(values);
    if (valueModes.length === 0) fail(`${where} has no values.`);
    for (const mode of valueModes) if (!modeNames.includes(mode)) fail(`${where} has a value for unknown mode "${mode}". Declared modes: ${modeNames.join(", ")}.`);
    if (!existing) for (const mode of modeNames) if (!(mode in values)) fail(`${where} is new, so it needs a value for mode "${mode}".`);
    for (const scope of spec.scopes ?? []) if (!variableScopeNames.has(scope)) fail(`${where} has unknown scope "${scope}".`);
    for (const mode of valueModes) if (!isAliasValue(values[mode])) validateVariableLiteral(spec.type, values[mode], `${where}, mode "${mode}"`);
    return { name, type: spec.type, values, scopes: spec.scopes, description: spec.description, existing, aliases: new Map() };
  });

  const plannedByName = new Map(plan.map((entry) => [entry.name, entry]));
  for (const entry of plan) {
    for (const [mode, value] of Object.entries(entry.values)) {
      if (!isAliasValue(value)) continue;
      const where = `Variable "${entry.name}", mode "${mode}"`;
      const reference = value.alias.trim();
      let target;
      if (reference.startsWith("VariableID:")) {
        const found = allVariables.find((variable) => variable.id === reference);
        if (!found) fail(`${where} aliases ${reference}, which was not found.`);
        const plannedMatch = plan.find((candidate) => candidate.existing?.id === found.id);
        target = plannedMatch ? { entry: plannedMatch, type: plannedMatch.type, label: plannedMatch.name } : { variable: found, type: found.resolvedType, label: found.name };
      } else if (plannedByName.has(reference)) {
        const found = plannedByName.get(reference);
        target = { entry: found, type: found.type, label: found.name };
      } else if (existingByName.has(reference)) {
        const found = existingByName.get(reference);
        target = { variable: found, type: found.resolvedType, label: found.name };
      } else {
        const matches = otherVariables.filter((variable) => variable.name === reference);
        if (matches.length === 0) fail(`${where} aliases "${reference}", which does not exist in this collection or any other local collection.`);
        if (matches.length > 1) fail(`${where} aliases "${reference}", which exists in ${matches.length} other collections. Alias it by variable ID instead.`);
        target = { variable: matches[0], type: matches[0].resolvedType, label: matches[0].name };
      }
      if (target.entry === entry) fail(`${where} aliases itself.`);
      if (target.type !== entry.type) fail(`${where} is ${entry.type} but aliases "${target.label}", which is ${target.type}.`);
      entry.aliases.set(mode, target);
    }
  }
  if (variableAliasCycle(plan)) fail("the supplied aliases form a cycle.");

  let collection = existingCollection;
  const createdCollection = !existingCollection;
  const createdVariables = [];
  const addedModeIds = [];
  const snapshots = [];
  try {
    if (!collection) {
      collection = figma.variables.createVariableCollection(input.collectionName);
      collection.renameMode(collection.defaultModeId, modeNames[0]);
    }
    for (const mode of newModeNames) addedModeIds.push(collection.addMode(mode));
    const modeIds = new Map(collection.modes.map((mode) => [mode.name, mode.modeId]));
    for (const entry of plan) {
      if (entry.existing) {
        entry.variable = entry.existing;
        snapshots.push({ variable: entry.variable, scopes: entry.variable.scopes, description: entry.variable.description, valuesByMode: { ...(entry.variable.valuesByMode ?? {}) }, modes: Object.keys(entry.values).map((mode) => modeIds.get(mode)) });
      } else {
        entry.variable = figma.variables.createVariable(entry.name, collection, entry.type);
        createdVariables.push(entry.variable);
      }
    }
    for (const entry of plan) {
      for (const [mode, value] of Object.entries(entry.values)) {
        const target = entry.aliases.get(mode);
        const resolved = target
          ? figma.variables.createVariableAlias(target.entry ? target.entry.variable : target.variable)
          : variableLiteralValue(entry.type, value);
        entry.variable.setValueForMode(modeIds.get(mode), resolved);
      }
      if (entry.scopes !== undefined) entry.variable.scopes = entry.scopes;
      if (entry.description !== undefined) entry.variable.description = entry.description;
    }
  } catch (error) {
    const uncertain = [];
    for (const snapshot of snapshots) {
      try {
        for (const modeId of snapshot.modes) if (snapshot.valuesByMode[modeId] !== undefined) snapshot.variable.setValueForMode(modeId, snapshot.valuesByMode[modeId]);
        snapshot.variable.scopes = snapshot.scopes;
        snapshot.variable.description = snapshot.description;
        // Restoring a literal cannot recover a previously unset mode.
        const unresolved = snapshot.modes.filter((id) => !addedModeIds.includes(id) &&
          snapshot.valuesByMode[id] === undefined && snapshot.variable.valuesByMode[id] !== undefined);
        if (unresolved.length) uncertain.push(`${snapshot.variable.id} (modes ${unresolved.join(", ")})`);
      } catch (_) { uncertain.push(snapshot.variable.id); }
    }
    for (const variable of createdVariables) {
      const id = variable.id;
      try { variable.remove(); } catch (_) { uncertain.push(id); }
    }
    if (createdCollection && collection) {
      const id = collection.id;
      try { collection.remove(); } catch (_) { uncertain.push(id); }
    } else for (const modeId of addedModeIds) {
      try { collection.removeMode(modeId); } catch (_) { uncertain.push(`${collection.id} (mode ${modeId})`); }
    }
    if (uncertain.length) throw new Error(`${errorMessage(error)}. Variable recovery incomplete. Inspect ${uncertain.join(", ")} before retrying.`);
    throw error;
  }

  return {
    collection: { id: collection.id, name: collection.name, modes: collection.modes.map((mode) => ({ modeId: mode.modeId, name: mode.name })) },
    createdCollection,
    addedModes: newModeNames,
    variables: plan.map((entry) => ({
      id: entry.variable.id,
      name: entry.variable.name,
      type: entry.type,
      created: !entry.existing,
      values: Object.fromEntries(Object.entries(entry.values).map(([mode, value]) => [mode, isAliasValue(value) ? { alias: entry.aliases.get(mode).label } : value])),
    })),
  };
}

const boundVariableTypes = {
  cornerRadius: "FLOAT", topLeftRadius: "FLOAT", topRightRadius: "FLOAT", bottomLeftRadius: "FLOAT", bottomRightRadius: "FLOAT",
  itemSpacing: "FLOAT", counterAxisSpacing: "FLOAT", paddingLeft: "FLOAT", paddingRight: "FLOAT", paddingTop: "FLOAT", paddingBottom: "FLOAT",
  width: "FLOAT", height: "FLOAT", minWidth: "FLOAT", maxWidth: "FLOAT", minHeight: "FLOAT", maxHeight: "FLOAT",
  strokeWeight: "FLOAT", opacity: "FLOAT", fontSize: "FLOAT", lineHeight: "FLOAT", letterSpacing: "FLOAT",
  visible: "BOOLEAN", characters: "STRING", fills: "COLOR", strokes: "COLOR",
};
const boundTextFields = new Set(["fontSize", "lineHeight", "letterSpacing", "characters"]);
const boundAutoLayoutFields = new Set(["itemSpacing", "counterAxisSpacing", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom"]);
const boundCornerFields = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];

function boundVariableId(node, field) {
  const binding = node.boundVariables?.[field];
  return Array.isArray(binding) ? binding[0]?.id : binding?.id;
}

async function bindVariables(input, checkContext) {
  const fail = (message) => { throw new Error(`No variables were bound: ${message}`); };
  if (input.bindings.length === 0) fail("supply at least one binding.");
  if (input.bindings.length > 200) fail("at most 200 bindings can be applied per call.");
  const seen = new Set();
  const variableCache = new Map();
  const loadedText = new Set();
  const plan = [];
  for (const binding of input.bindings) {
    const field = binding.field;
    const paintIndex = binding.paintIndex ?? 0;
    const where = `Binding ${binding.nodeId}.${field}`;
    if (!(field in boundVariableTypes)) fail(`${where}: "${field}" is not a bindable field.`);
    const key = `${binding.nodeId}\u0000${field}\u0000${field === "fills" || field === "strokes" ? paintIndex : 0}`;
    if (seen.has(key)) fail(`${where} appears more than once.`);
    seen.add(key);
    let node;
    try { node = sceneNode(binding.nodeId); }
    catch (error) { fail(`${where}: node ${binding.nodeId} was not found as a scene node on the current page (${errorMessage(error)})`); }
    if (!variableCache.has(binding.variableId)) variableCache.set(binding.variableId, await figma.variables.getVariableByIdAsync(binding.variableId));
    const variable = variableCache.get(binding.variableId);
    if (!variable) fail(`${where}: variable ${binding.variableId} was not found.`);
    if (checkContext && (variable.id !== binding.variableId || variable.remote)) fail("A batch needs an exact local variable ID.");
    if (variable.resolvedType !== boundVariableTypes[field]) fail(`${where}: ${field} needs a ${boundVariableTypes[field]} variable but "${variable.name}" is ${variable.resolvedType}.`);
    if (boundTextFields.has(field) && node.type !== "TEXT") fail(`${where}: ${field} applies to text nodes only (${node.name} is ${node.type}).`);
    if (boundAutoLayoutFields.has(field) && (!("layoutMode" in node) || node.layoutMode === "NONE")) fail(`${where}: ${field} needs an auto-layout frame, component or instance.`);
    if (field === "cornerRadius" && !("cornerRadius" in node)) fail(`${where}: ${node.name} (${node.type}) has no corner radius.`);
    if ((field === "fills" || field === "strokes")) {
      if (!(field in node)) fail(`${where}: ${node.name} (${node.type}) has no ${field}.`);
      const paints = node[field];
      if (paints === figma.mixed) fail(`${where}: ${field} are mixed; set one fill on the node first.`);
      if (paints.length === 0 && paintIndex !== 0) fail(`${where}: ${node.name} has no ${field}, so only paintIndex 0 is allowed.`);
      if (paints.length > 0 && !paints[paintIndex]) fail(`${where}: ${node.name} has no ${field} at paintIndex ${paintIndex}.`);
      if (paints.length > 0 && paints[paintIndex].type !== "SOLID") fail(`${where}: ${field}[${paintIndex}] is ${paints[paintIndex].type}; only solid paints can bind a colour variable.`);
    } else if (!(field in node) && field !== "cornerRadius") {
      fail(`${where}: ${node.name} (${node.type}) has no ${field}.`);
    }
    if (node.type === "TEXT" && boundTextFields.has(field) && !loadedText.has(node.id)) {
      loadedText.add(node.id);
      await loadCurrentTextFonts(node);
    }
    const snapshot = () => [mixedValue(node[field]), node.boundVariables?.[field] ?? null];
    plan.push({ node, field, paintIndex, variable, ...(checkContext ? { snapshot, before: cloneValue(snapshot()) } : {}) });
  }
  if (checkContext) {
    await checkContext();
    for (const { node, snapshot, before, variable } of plan) {
      if (node.removed || !belongsToCurrentPage(node) || variable.removed || variable.remote ||
          !sameDesignValue(snapshot(), before)) fail("Binding target changed before writing. Inspect " + node.id + ".");
    }
  }

  const undo = [];
  const restoreBinding = async (step) => {
    if (step.paints) { step.node[step.field] = step.paints; return; }
    for (const target of step.targets) {
      if (target.previousId) {
        const previous = await figma.variables.getVariableByIdAsync(target.previousId);
        if (checkContext) {
          await checkContext();
          if (!belongsToCurrentPage(step.node) || !previous) throw new Error("Cannot restore original binding.");
        }
        if (previous) { step.node.setBoundVariable(target.field, previous); continue; }
      }
      step.node.setBoundVariable(target.field, null);
      if (target.field === "width" || target.field === "height") {
        if (typeof target.value === "number") step.node.resize(target.field === "width" ? target.value : step.node.width, target.field === "height" ? target.value : step.node.height);
      } else if (target.value !== undefined && target.value !== figma.mixed) {
        step.node[target.field] = target.value;
      }
    }
  };
  try {
    for (const item of plan) {
      const { node, field, variable } = item;
      if (field === "fills" || field === "strokes") {
        const original = cloneValue(node[field]);
        undo.push({ node, field, paints: original });
        const paints = cloneValue(original);
        if (paints.length === 0) paints.push(solidPaint("#000000"));
        paints[item.paintIndex] = figma.variables.setBoundVariableForPaint(paints[item.paintIndex], "color", variable);
        node[field] = paints;
      } else {
        const fields = field === "cornerRadius" ? boundCornerFields : [field];
        const step = { node, targets: fields.map((target) => ({ field: target, previousId: boundVariableId(node, target), value: node[target] })) };
        undo.push(step);
        for (const target of fields) node.setBoundVariable(target, variable);
      }
    }
  } catch (error) {
    for (const step of undo.reverse()) {
      try {
        if (checkContext) {
          await checkContext();
          if (!belongsToCurrentPage(step.node)) continue;
        }
        await restoreBinding(step);
      } catch (_) { /* The batch reports all attempted targets as uncertain. */ }
    }
    if (checkContext) {
      const failure = new Error(errorMessage(error));
      failure.uncertainNodeIds = [...new Set(undo.map(({node}) => node.id))];
      throw failure;
    }
    throw error;
  }
  const nodeIds = [...new Set(plan.map((item) => item.node.id))];
  if (checkContext) {
    try {
      for (const { node, field, paintIndex, variable } of plan) {
        const matches = ["fills", "strokes"].includes(field)
          ? node[field]?.[paintIndex]?.boundVariables?.color?.id === variable.id
          : (field === "cornerRadius" ? boundCornerFields : [field]).every((key) => boundVariableId(node, key) === variable.id);
        if (!matches) throw new Error("Binding readback failed for " + node.id + ".");
      }
      return { mutatedNodeIds: nodeIds, verifiedCount: plan.length };
    } catch (error) {
      const failure = new Error(errorMessage(error));
      failure.mutatedNodeIds = failure.uncertainNodeIds = nodeIds;
      throw failure;
    }
  }
  return {
    mutatedNodeIds: nodeIds,
    boundCount: plan.length,
    bindings: plan.map((item) => ({ nodeId: item.node.id, field: item.field, ...(item.field === "fills" || item.field === "strokes" ? { paintIndex: item.paintIndex } : {}), variableId: item.variable.id, variableName: item.variable.name })),
  };
}

// ---- Styles ----------------------------------------------------------------

function styleNameList(styles, kind) {
  const names = new Set();
  for (const spec of styles) {
    const name = spec.name.trim();
    if (!name) throw new Error(`No ${kind} styles were created or changed: a style name is blank.`);
    if (names.has(name)) throw new Error(`No ${kind} styles were created or changed: style "${name}" appears more than once.`);
    names.add(name);
  }
}

async function applyStyleBatch(styles, existingStyles, createStyle, assign, snapshotKeys) {
  const byName = new Map(existingStyles.map((style) => [style.name, style]));
  const created = [];
  const snapshots = [];
  const results = [];
  try {
    for (const spec of styles) {
      const name = spec.name.trim();
      let style = byName.get(name);
      const isNew = !style;
      if (isNew) {
        style = createStyle();
        created.push(style);
      } else {
        snapshots.push({ style, values: Object.fromEntries(snapshotKeys.map((key) => [key, style[key]])) });
      }
      style.name = name;
      await assign(style, spec);
      if (spec.description !== undefined) style.description = spec.description;
      results.push({ id: style.id, name: style.name, created: isNew });
    }
  } catch (error) {
    for (const snapshot of snapshots) {
      for (const [key, value] of Object.entries(snapshot.values)) { try { snapshot.style[key] = value; } catch (_) {} }
    }
    for (const style of created) { try { style.remove(); } catch (_) {} }
    throw error;
  }
  return results;
}

function figmaMeasure(value, label, { allowAuto = false } = {}) {
  if (typeof value === "number") return { unit: "PIXELS", value };
  if (allowAuto && value === "auto") return { unit: "AUTO" };
  if (value && typeof value === "object" && (value.unit === "PIXELS" || value.unit === "PERCENT") && Number.isFinite(value.value)) return { unit: value.unit, value: value.value };
  throw new Error(`${label} must be a number of pixels or {unit: "PIXELS" | "PERCENT", value}.`);
}

function figmaTextDecoration(value = "none") {
  return value.toUpperCase();
}

async function createTextStyles(input) {
  if (input.styles.length === 0) throw new Error("No text styles were created or changed: supply at least one style.");
  styleNameList(input.styles, "text");
  const fontsLoaded = new Set();
  for (const spec of input.styles) {
    const label = `Text style "${spec.name}"`;
    if (!Number.isFinite(spec.fontSize) || spec.fontSize <= 0) throw new Error(`No text styles were created or changed: ${label} needs a positive fontSize.`);
    if (spec.lineHeight !== undefined) figmaMeasure(spec.lineHeight, `${label} lineHeight`, { allowAuto: true });
    if (spec.letterSpacing !== undefined) figmaMeasure(spec.letterSpacing, `${label} letterSpacing`);
    const key = `${spec.fontFamily}\u0000${spec.fontStyle}`;
    if (fontsLoaded.has(key)) continue;
    try { await figma.loadFontAsync({ family: spec.fontFamily, style: spec.fontStyle }); }
    catch (error) { throw new Error(`No text styles were created or changed: ${label} needs the font "${spec.fontFamily} ${spec.fontStyle}", which could not be loaded (${errorMessage(error)}). Use figma_list_fonts to see installed families and styles.`); }
    fontsLoaded.add(key);
  }
  const styles = await applyStyleBatch(
    input.styles,
    await figma.getLocalTextStylesAsync(),
    () => figma.createTextStyle(),
    async (style, spec) => {
      style.fontName = { family: spec.fontFamily, style: spec.fontStyle };
      style.fontSize = spec.fontSize;
      if (spec.lineHeight !== undefined) style.lineHeight = figmaMeasure(spec.lineHeight, "lineHeight", { allowAuto: true });
      if (spec.letterSpacing !== undefined) style.letterSpacing = figmaMeasure(spec.letterSpacing, "letterSpacing");
      if (spec.textCase !== undefined) style.textCase = figmaTextCase(spec.textCase);
      if (spec.textDecoration !== undefined) style.textDecoration = figmaTextDecoration(spec.textDecoration);
    },
    ["name", "description", "fontName", "fontSize", "lineHeight", "letterSpacing", "textCase", "textDecoration"],
  );
  return { styles };
}

function effectFromSpec(effect, label) {
  const visible = effect.visible ?? true;
  if (effect.type === "LAYER_BLUR" || effect.type === "BACKGROUND_BLUR") {
    if (!Number.isFinite(effect.radius) || effect.radius < 0) throw new Error(`${label}: blur effects need a radius of 0 or more.`);
    return { type: effect.type, radius: effect.radius, visible };
  }
  if (effect.type !== "DROP_SHADOW" && effect.type !== "INNER_SHADOW") throw new Error(`${label}: unsupported effect type "${effect.type}".`);
  const hex = effect.color ?? "#000000";
  if (!colorWithAlphaPattern.test(hex)) throw new Error(`${label}: shadow colour must be #RRGGBB or #RRGGBBAA.`);
  const color = hexToColorAlpha(hex);
  if (effect.opacity !== undefined) color.a = effect.opacity;
  for (const field of ["offsetX", "offsetY", "radius"]) {
    if (!Number.isFinite(effect[field])) throw new Error(`${label}: shadow effects need ${field}.`);
  }
  return {
    type: effect.type,
    color,
    offset: { x: effect.offsetX, y: effect.offsetY },
    radius: effect.radius,
    spread: effect.spread ?? 0,
    visible,
    blendMode: effect.blendMode ?? "NORMAL",
  };
}

async function createEffectStyles(input) {
  if (input.styles.length === 0) throw new Error("No effect styles were created or changed: supply at least one style.");
  styleNameList(input.styles, "effect");
  const prepared = new Map();
  for (const spec of input.styles) {
    if (!spec.effects || spec.effects.length === 0) throw new Error(`No effect styles were created or changed: style "${spec.name}" needs at least one effect.`);
    prepared.set(spec, spec.effects.map((effect, index) => effectFromSpec(effect, `Effect style "${spec.name}", effect ${index + 1}`)));
  }
  const styles = await applyStyleBatch(
    input.styles,
    await figma.getLocalEffectStylesAsync(),
    () => figma.createEffectStyle(),
    async (style, spec) => { style.effects = prepared.get(spec); },
    ["name", "description", "effects"],
  );
  return { styles };
}

async function createPaintStyles(input) {
  if (input.styles.length === 0) throw new Error("No paint styles were created or changed: supply at least one style.");
  styleNameList(input.styles, "paint");
  const paints = new Map();
  for (const spec of input.styles) {
    const label = `Paint style "${spec.name}"`;
    if (typeof spec.color !== "string" || !colorWithAlphaPattern.test(spec.color)) throw new Error(`No paint styles were created or changed: ${label} needs a #RRGGBB or #RRGGBBAA colour.`);
    if (spec.opacity !== undefined && (!Number.isFinite(spec.opacity) || spec.opacity < 0 || spec.opacity > 1)) throw new Error(`No paint styles were created or changed: ${label} opacity must be between 0 and 1.`);
    let variable;
    if (spec.colorVariableId) {
      variable = await figma.variables.getVariableByIdAsync(spec.colorVariableId);
      if (!variable || variable.resolvedType !== "COLOR") throw new Error(`No paint styles were created or changed: ${label} refers to a colour variable that was not found or is not COLOR.`);
    }
    const alpha = spec.opacity ?? (spec.color.length === 9 ? Number.parseInt(spec.color.slice(7, 9), 16) / 255 : 1);
    paints.set(spec, { hex: spec.color.slice(0, 7), alpha, variable });
  }
  const styles = await applyStyleBatch(
    input.styles,
    await figma.getLocalPaintStylesAsync(),
    () => figma.createPaintStyle(),
    async (style, spec) => {
      const { hex, alpha, variable } = paints.get(spec);
      let paint = solidPaint(hex, alpha);
      if (variable) paint = figma.variables.setBoundVariableForPaint(paint, "color", variable);
      style.paints = [paint];
    },
    ["name", "description", "paints"],
  );
  return { styles };
}

async function applyStyles(input) {
  const node = sceneNode(input.nodeId);
  const requests = [
    ["textStyleId", "TEXT", input.textStyleId, "setTextStyleIdAsync", (target) => target.type === "TEXT", "text nodes"],
    ["effectStyleId", "EFFECT", input.effectStyleId, "setEffectStyleIdAsync", (target) => "effects" in target, "nodes with effects"],
    ["fillStyleId", "PAINT", input.fillStyleId, "setFillStyleIdAsync", (target) => "fills" in target, "nodes with fills"],
    ["strokeStyleId", "PAINT", input.strokeStyleId, "setStrokeStyleIdAsync", (target) => "strokes" in target, "nodes with strokes"],
  ].filter(([, , id]) => id !== undefined);
  if (requests.length === 0) throw new Error("Supply at least one of textStyleId, effectStyleId, fillStyleId or strokeStyleId.");
  for (const [property, styleType, id, , supported, supportedLabel] of requests) {
    const style = await figma.getStyleByIdAsync(id);
    if (!style) throw new Error(`No styles were applied: ${property} ${id} was not found.`);
    if (style.type !== styleType) throw new Error(`No styles were applied: ${property} ${id} is a ${style.type} style, not ${styleType}.`);
    if (!supported(node)) throw new Error(`No styles were applied: ${property} only applies to ${supportedLabel}; ${node.name} is ${node.type}.`);
    if (node[property] === figma.mixed) throw new Error(`No styles were applied: ${node.id}.${property} is mixed and requires range-aware editing.`);
    if (styleType === "TEXT") {
      await loadCurrentTextFonts(node);
      await figma.loadFontAsync(style.fontName);
    }
  }
  const previous = [];
  try {
    for (const [property, , id, setter] of requests) {
      previous.push([property, setter, node[property]]);
      await node[setter](id);
    }
    focus(node);
    return {
      mutatedNodeIds: [node.id],
      applied: Object.fromEntries(requests.map(([property, , id]) => [property, id])),
      node: serializeNode(node),
    };
  } catch (error) {
    const uncertain = [];
    for (const [property, setter, value] of previous.reverse()) {
      try {
        if (typeof value === "string" && node[property] !== value) await node[setter](value);
        // Detaching a style cannot recreate arbitrary local formatting.
        if (!value || node[property] !== value) uncertain.push(property);
      } catch (_) { uncertain.push(property); }
    }
    if (uncertain.length) throw new Error(`${errorMessage(error)}. Inspect local formatting on ${node.id} before retrying: ${uncertain.join(", ")}.`);
    throw error;
  }
}

// ---- Current-page design-system edits --------------------------------------

function belongsToCurrentPage(node) {
  for (let parent = node?.parent; parent; parent = parent.parent) {
    if (parent.type === "PAGE") return parent.id === figma.currentPage.id;
  }
  return false;
}

function designId(value, limit = 200) {
  return typeof value === "string" && value.length > 0 && value.length <= limit && value.trim() === value;
}

function requireDesignFields(input, fields) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== fields.length || fields.some((field) => !Object.prototype.hasOwnProperty.call(input, field))) {
    throw new Error("Expected exactly these fields: " + fields.join(", ") + ".");
  }
}

function checkDesignNode(node, id, pageId) {
  if (figma.currentPage.id !== pageId || !node || node.removed || node.id !== id ||
      node.type === "PAGE" || node.type === "DOCUMENT" || !belongsToCurrentPage(node)) {
    throw new Error(`Node ${id} is unavailable on the original page ${pageId}.` + (!node || node.removed ? " " + conversionHint : ""));
  }
}

// Compare every field and preserve array order. Reaction-specific defaults
// are handled separately, never in this general comparison.
function sameDesignValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameDesignValue(a[key], b[key]));
}

// Each edit owns one native value. A setter may mutate and then reject.
// Compare the entire value by the same rules for no-op, verification and recovery.
async function applyDesignEdit(pageId, id, previous, next, read, write, report, equal = sameDesignValue) {
  const changed = !equal(previous, next);
  try {
    if (changed) {
      const pending = write(next);
      if (pending) await pending;
    }
    const actual = read();
    if (!equal(actual, next)) throw new Error("Figma readback did not match the requested change.");
    return { pageId, mutatedNodeIds: changed ? [id] : [], ...report(actual) };
  } catch (error) {
    let restored = false;
    if (changed) {
      try {
        if (equal(read(), next)) await write(previous);
      } catch (_) { /* Check the result even if the restoring setter rejected. */ }
      try { restored = equal(read(), previous); } catch (_) {}
    }
    const status = !changed ? "No write was attempted." : restored ? "Previous value verified." : "Outcome is unknown.";
    const failure = new Error(`${errorMessage(error).slice(0, 500)} ${status} Inspect node ${id} on page ${pageId} before retrying.`);
    if (changed && !restored) failure.uncertainNodeIds = [id];
    throw failure;
  }
}

const constraintTypes = ["MIN", "CENTER", "MAX", "STRETCH", "SCALE"];

function validConstraintAxes(value) {
  return constraintTypes.includes(value?.horizontal) && constraintTypes.includes(value?.vertical);
}

function validateConstraintsInput(input, allowReference = false) {
  requireDesignFields(input, ["nodeId", "horizontal", "vertical"]);
  const ref = allowReference && input.nodeId && typeof input.nodeId === "object" && !Array.isArray(input.nodeId);
  if (!ref && !designId(input.nodeId)) throw new Error("A valid explicit nodeId is required for constraints.");
  if (!validConstraintAxes(input)) throw new Error("Invalid constraints. Use MIN, CENTER, MAX, STRETCH or SCALE on both axes.");
}

function constraintSnapshot(node) {
  const value = node.constraints;
  if (!validConstraintAxes(value) || Object.keys(value).some((key) => key !== "horizontal" && key !== "vertical")) {
    throw new Error(`Node ${node.id} (${node.type}) does not support a valid native constraints pair.`);
  }
  // Figma exposes read-only axes. Keep a snapshot and assign the pair as a whole.
  return { horizontal: value.horizontal, vertical: value.vertical };
}

async function setConstraints(input, checkContext) {
  validateConstraintsInput(input);
  const { nodeId, horizontal, vertical } = input;
  const pageId = figma.currentPage.id;
  const node = await figma.getNodeByIdAsync(nodeId);
  if (checkContext) await checkContext();
  const read = () => {
    checkDesignNode(node, nodeId, pageId);
    // Groups and Boolean operations pass their containing frame through to children.
    let container = node.parent;
    while (container?.type === "GROUP" || container?.type === "BOOLEAN_OPERATION") container = container.parent;
    if (!["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SLOT", "SLIDE"].includes(container?.type)) {
      throw new Error(`Node ${nodeId} needs a containing frame. Top-level layers do not support resize constraints.`);
    }
    if (!("constraints" in node) || node.type === "GROUP" || node.type === "BOOLEAN_OPERATION") {
      throw new Error(`Node ${nodeId} (${node.type}) does not support native constraints.`);
    }
    if (parentAutoLayout(node) && node.layoutPositioning !== "ABSOLUTE") {
      throw new Error(`Node ${nodeId} is in auto-layout flow. To take it out of flow, explicitly use figma_set_layout with layoutPositioning "ABSOLUTE" first.`);
    }
    return constraintSnapshot(node);
  };
  const previous = read();
  return applyDesignEdit(pageId, nodeId, previous, { horizontal, vertical }, read,
    (value) => { node.constraints = { ...value }; }, (value) => ({ nodeId, previous, value }));
}

async function modeCollection(collectionId) {
  if (!designId(collectionId, 300) || typeof figma.variables?.getVariableCollectionByIdAsync !== "function") {
    throw new Error("A valid variable collection ID and collection lookup API are required.");
  }
  const collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
  if (collection?.id !== collectionId || !Array.isArray(collection.modes)) throw new Error(`Variable collection ${collectionId} was not found.`);
  return collection;
}

function modeForCollection(modes, collectionId) {
  if (!modes || typeof modes !== "object" || Array.isArray(modes)) throw new Error("Variable mode readback is unavailable.");
  if (!Object.prototype.hasOwnProperty.call(modes, collectionId)) return null;
  const value = modes[collectionId];
  if (!designId(value, 300)) throw new Error("Invalid variable mode readback.");
  return value;
}

function modeState(node, collectionId) {
  const explicitModeId = modeForCollection(node.explicitVariableModes, collectionId);
  const resolvedModeId = modeForCollection(node.resolvedVariableModes, collectionId);
  if (explicitModeId !== null && resolvedModeId !== explicitModeId) throw new Error("Explicit and resolved mode readback disagree.");
  return { explicitModeId, resolvedModeId };
}

async function setVariableMode(input) {
  requireDesignFields(input, ["nodeId", "collectionId", "modeId"]);
  const { nodeId, collectionId, modeId } = input;
  if (!designId(nodeId) || (modeId !== null && !designId(modeId, 300))) throw new Error("Supply nodeId and a modeId or null to clear.");
  const pageId = figma.currentPage.id;
  const [node, collection] = await Promise.all([figma.getNodeByIdAsync(nodeId), modeCollection(collectionId)]);
  checkDesignNode(node, nodeId, pageId);
  if (typeof node.setExplicitVariableModeForCollection !== "function" || typeof node.clearExplicitVariableModeForCollection !== "function") {
    throw new Error(`Node ${nodeId} does not support explicit variable modes.`);
  }
  const previous = modeState(node, collectionId);
  for (const id of [modeId, previous.explicitModeId]) {
    if (id !== null && !collection.modes.some((mode) => mode.modeId === id)) {
      throw new Error(`Mode ${id} does not belong to collection ${collectionId}. Check available mode IDs in figma_list_design_system_assets.`);
    }
  }
  const read = () => {
    checkDesignNode(node, nodeId, pageId);
    return modeForCollection(node.explicitVariableModes, collectionId);
  };
  const write = (value) => value === null ? node.clearExplicitVariableModeForCollection(collection)
    : node.setExplicitVariableModeForCollection(collection, value);
  return applyDesignEdit(pageId, nodeId, previous.explicitModeId, modeId, read, write,
    () => ({ nodeId, collectionId, collectionModeCount: collection.modes.length, previous, ...modeState(node, collectionId) }));
}

function exposureOwner(instance) {
  for (let owner = instance.parent; owner && owner.type !== "PAGE"; owner = owner.parent) {
    if (["COMPONENT", "COMPONENT_SET", "INSTANCE"].includes(owner.type)) return owner;
  }
  return null;
}

function exposureState(instance, isExposedInstance = instance.isExposedInstance) {
  // exposedInstances belongs to InstanceNode. Never infer a consumer's
  // exposed children from the definition or flatten keys onto its parent.
  const instances = instance.exposedInstances;
  if (!Array.isArray(instances) || typeof isExposedInstance !== "boolean") throw new Error("Instance exposure readback is unavailable.");
  return {
    isExposedInstance, exposedInstanceCount: instances.length,
    exposedInstances: instances.slice(0, 10).map((child) => {
      if (!designId(child.id)) throw new Error("Invalid exposed instance ID.");
      return { id: child.id, name: child.name.slice(0, 120) };
    }),
  };
}

function checkLocalComponent(component) {
  if (component?.type !== "COMPONENT" || component.remote || component.removed || propertyOwner(component).remote ||
      hasInstanceAncestor(component)) throw new Error("Expected an editable local main component or variant outside instances.");
}

async function setInstanceExposure(input) {
  requireDesignFields(input, ["componentId", "instanceId", "exposed"]);
  const { componentId, instanceId, exposed } = input;
  if (!designId(componentId) || !designId(instanceId) || componentId === instanceId || typeof exposed !== "boolean") {
    throw new Error("Supply distinct componentId and instanceId and a boolean exposed value.");
  }
  const pageId = figma.currentPage.id;
  const instance = await figma.getNodeByIdAsync(instanceId);
  const read = () => {
    checkDesignNode(instance, instanceId, pageId);
    if (instance.type !== "INSTANCE") throw new Error(`${instanceId} must be an INSTANCE.`);
    const owner = exposureOwner(instance);
    if (owner?.type === "INSTANCE") throw new Error("Cannot expose through another instance. Edit its main component first.");
    if (owner?.id !== componentId) {
      const hint = owner?.type === "COMPONENT" ? ` Inspect component ${owner.id}. Conversion can replace frame IDs.` : "";
      throw new Error(`${componentId} is not the nearest containing component of ${instanceId}.${hint}`);
    }
    checkLocalComponent(owner);
    const value = instance.isExposedInstance;
    if (typeof value !== "boolean") throw new Error("This instance does not support exposure.");
    return value;
  };
  const previous = read();
  if (!Array.isArray(instance.exposedInstances)) throw new Error("Instance exposure readback is unavailable.");
  return applyDesignEdit(pageId, instanceId, previous, exposed, read, (value) => { instance.isExposedInstance = value; },
    (actual) => ({ componentId, instanceId, previous, exposedInstancesOf: instanceId, ...exposureState(instance, actual) }));
}

const variantTriggers = ["ON_HOVER", "ON_PRESS"];

function variantReaction(trigger, destinationId) {
  return { trigger: { type: trigger }, actions: [{ type: "NODE", navigation: "CHANGE_TO", destinationId, transition: null }] };
}

// Desktop may materialise optional booleans. Compare only the known off
// values on a single instant variant change. Never strip fields from a write.
const variantFlags = ["preserveScrollPosition", "resetScrollPosition", "resetVideoPosition", "resetInteractiveComponents"];

function comparableReaction(record) {
  const action = record.actions[0];
  if (!variantTriggers.includes(record.trigger.type) || record.actions.length !== 1 ||
      action.type !== "NODE" || action.navigation !== "CHANGE_TO" || action.transition !== null) return record;
  const copy = { ...action };
  for (const flag of variantFlags) if (copy[flag] === false) delete copy[flag];
  return { ...record, actions: [copy] };
}

function sameReaction(a, b) {
  return sameDesignValue(comparableReaction(a), comparableReaction(b));
}

function sameReactions(a, b) {
  return a.length === b.length && a.every((record, index) => sameReaction(record, b[index]));
}

// Accept a legacy single action or the current ordered list. A redundant
// mirror must agree with the first action. Never repair an invalid list.
function reactionRecord(reaction) {
  if (!reaction?.trigger?.type) throw new Error("Cannot safely preserve an incomplete reaction.");
  const { action, ...record } = reaction;
  if (record.actions === undefined && action) record.actions = [action];
  if (!Array.isArray(record.actions) || !record.actions.length || record.actions.some((a) => !a?.type)) {
    throw new Error("Cannot safely preserve an incomplete reaction.");
  }
  if (action !== undefined && !sameDesignValue(action, record.actions[0]) &&
      (!action?.type || record.actions.length !== 1 || !sameReaction(record, { ...record, actions: [action] }))) {
    throw new Error("Cannot safely preserve an inconsistent reaction mirror.");
  }
  return record;
}

async function addVariantInteractions(input) {
  requireDesignFields(input, ["sourceId", "connections"]);
  const { sourceId, connections } = input;
  if (!designId(sourceId) || !Array.isArray(connections) || !connections.length || connections.length > 2) {
    throw new Error("Supply one source variant and one or two connections.");
  }
  const triggers = new Set();
  for (const connection of connections) {
    requireDesignFields(connection, ["trigger", "destinationId"]);
    const { trigger, destinationId } = connection;
    if (!variantTriggers.includes(trigger) || triggers.has(trigger) || !designId(destinationId) || destinationId === sourceId) {
      throw new Error("Use ON_HOVER or ON_PRESS once each and target a different variant.");
    }
    triggers.add(trigger);
  }

  const pageId = figma.currentPage.id;
  const ids = [sourceId, ...connections.map((c) => c.destinationId)];
  const variants = await Promise.all(ids.map((id) => figma.getNodeByIdAsync(id)));
  const source = variants[0];
  const componentSetId = source?.parent?.id;
  const read = () => {
    for (const [i, variant] of variants.entries()) {
      checkDesignNode(variant, ids[i], pageId);
      checkLocalComponent(variant);
      if (variant.parent?.type !== "COMPONENT_SET" || variant.parent.id !== componentSetId) {
        throw new Error("All variants must belong to the same local component set.");
      }
    }
    const reactions = source.reactions;
    if (!Array.isArray(reactions) || typeof source.setReactionsAsync !== "function") throw new Error("Variant reaction API is unavailable.");
    return cloneValue(reactions).map(reactionRecord);
  };
  const previous = read();
  const next = [...previous];
  const plan = connections.map(({ trigger, destinationId }) => {
    const requested = variantReaction(trigger, destinationId);
    const matches = previous.filter((r) => r.trigger.type === trigger);
    if (matches.length > 1 || (matches.length && !sameReaction(matches[0], requested))) {
      throw new Error(`Conflicting ${trigger} reaction on ${sourceId}. No interactions were added. Inspect figma_query_page_nodes with nodeIds ["${sourceId}"].`);
    }
    if (!matches.length) next.push(requested);
    return { trigger, destinationId, added: !matches.length };
  });
  // setReactionsAsync replaces the entire list. Snapshot it after all lookups,
  // preflight both triggers, then write once without yielding in between.
  return applyDesignEdit(pageId, sourceId, previous, next, read, (value) => source.setReactionsAsync(cloneValue(value)),
    (actual) => ({ sourceId, componentSetId, reactionCount: actual.length, connections: plan }), sameReactions);
}

function interactionSummary(reaction) {
  const { trigger: { type: trigger }, action, actions } = reaction;
  const summary = {
    trigger, destinationId: null,
    actionForm: actions === undefined ? (action === undefined ? "none" : "action") : (action === undefined ? "actions" : "both"),
    actionCount: Array.isArray(actions) ? actions.length : action ? 1 : 0,
  };
  // Do not expose URLs, variable values, conditionals or arbitrary action fields.
  let record;
  try { record = reactionRecord(reaction); }
  catch (_) { return { ...summary, issue: "invalid-reaction" }; }
  const first = record.actions[0];
  if (record.actions.length !== 1) summary.issue = "multiple-actions";
  else if (first.type !== "NODE" || first.navigation !== "CHANGE_TO") summary.issue = "not-change-to";
  else if (!designId(first.destinationId)) summary.issue = "invalid-destination";
  else if (first.transition !== null) summary.issue = "non-instant";
  else {
    const flags = variantFlags.filter((key) => typeof first[key] === "boolean");
    if (flags.length) summary.flags = Object.fromEntries(flags.map((key) => [key, first[key]]));
    if (sameReaction(record, variantReaction(trigger, first.destinationId))) summary.destinationId = first.destinationId;
    else summary.issue = "non-default-fields";
  }
  return summary;
}

function variantState(component) {
  const reactions = component.reactions;
  if (!Array.isArray(reactions)) throw new Error("Variant reaction readback is unavailable.");
  const interactions = [];
  const counts = new Map();
  let interactionCount = 0;
  for (const reaction of reactions) {
    const trigger = reaction?.trigger?.type;
    if (!variantTriggers.includes(trigger)) continue;
    interactionCount++;
    counts.set(trigger, (counts.get(trigger) ?? 0) + 1);
    if (interactions.length < 10) interactions.push(interactionSummary(cloneValue(reaction)));
  }
  for (const item of interactions) if (counts.get(item.trigger) > 1) item.duplicate = true;
  return { componentSetId: component.parent.id, reactionCount: reactions.length, interactionCount, interactions };
}

async function inspectDesignNodes(input, fields) {
  const { nodeIds, collectionId } = input;
  if (!Array.isArray(nodeIds) || !nodeIds.length || nodeIds.length > 10 || nodeIds.some((id) => !designId(id)) ||
      new Set(nodeIds).size !== nodeIds.length || input.query || input.selector || input.nodeTypes || input.includeHierarchy) {
    throw new Error("Inspect up to ten unique current-page IDs without filters or hierarchy.");
  }
  const page = figma.currentPage;
  const pageId = page.id;
  if (collectionId !== undefined) await modeCollection(collectionId);
  const targets = await Promise.all(nodeIds.map((id) => figma.getNodeByIdAsync(id)));
  if (fields) {
    const exactFields = new Set(["id", "type", ...fields]);
    const nodes = await Promise.all(targets.map((node, i) => {
      checkDesignNode(node, nodeIds[i], pageId);
      return projectNode(node, exactFields);
    }));
    for (const [i, node] of targets.entries()) {
      checkDesignNode(node, nodeIds[i], pageId);
      if (collectionId !== undefined) Object.assign(nodes[i], { collectionId }, modeState(node, collectionId));
    }
    return { page: { id: pageId, name: page.name.slice(0, 120) }, count: nodes.length, nodes };
  }
  const mains = await Promise.all(targets.map((node, i) => {
    checkDesignNode(node, nodeIds[i], pageId);
    if (node.type === "INSTANCE") return node.getMainComponentAsync?.();
  }));
  const nodes = targets.map((node, i) => {
    checkDesignNode(node, nodeIds[i], pageId);
    const summary = { id: node.id, name: node.name.slice(0, 120), type: node.type };
    if ("constraints" in node) summary.constraints = constraintSnapshot(node);
    if ("layoutPositioning" in node) summary.layoutPositioning = node.layoutPositioning;
    if (collectionId !== undefined) Object.assign(summary, { collectionId }, modeState(node, collectionId));
    if (node.type === "INSTANCE") {
      const owner = exposureOwner(node);
      const keys = Object.keys(node.componentProperties ?? {});
      Object.assign(summary, exposureState(node), {
        mainComponentId: mains[i]?.id ?? null,
        exposureOwner: owner ? { id: owner.id, type: owner.type } : null,
        propertyCount: keys.length, propertyKeys: keys.slice(0, 20).filter((key) => key.length <= 300),
      });
    }
    if (node.type === "COMPONENT_SET") {
      const variants = variantComponents(node);
      summary.variantCount = variants.length;
      summary.variants = variants.slice(0, 10).map((variant) => ({ id: variant.id, name: variant.name.slice(0, 120) }));
    }
    if (node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET") Object.assign(summary, variantState(node));
    return summary;
  });
  return { page: { id: pageId, name: page.name.slice(0, 120) }, count: nodes.length, nodes };
}

// ---- Components ------------------------------------------------------------

async function createComponents(input, imported) {
  const fail = (message) => { throw new Error(`No components were created: ${message}`); };
  if (input.nodeIds.length === 0) fail("supply at least one node ID.");
  if (input.nodeIds.length > 100) fail("at most 100 nodes can be converted per call.");
  if (input.names && input.names.length !== input.nodeIds.length) fail("names must have one entry per node ID.");
  if (input.descriptions && input.descriptions.length !== input.nodeIds.length) fail("descriptions must have one entry per node ID.");
  if (input.descriptionMarkdowns && input.descriptionMarkdowns.length !== input.nodeIds.length) fail("descriptionMarkdowns must have one entry per node ID.");
  const seen = new Set();
  const targets = input.nodeIds.map((nodeId, index) => {
    if (seen.has(nodeId)) fail(`node ${nodeId} appears more than once.`);
    seen.add(nodeId);
    let node;
    // Reuse only native handles from this batch. Recheck membership after
    // the ownership heartbeat without scanning the page once per asset.
    if (imported) {
      node = imported[index].node;
      if (node.removed || node.id !== nodeId || !belongsToCurrentPage(node) || !matchesImport(node, imported[index])) {
        fail("Imported asset changed before conversion. Inspect " + nodeId + ".");
      }
    } else {
      try { node = sceneNode(nodeId); }
      catch (error) { fail(`node ${nodeId} was not found as a scene node on the current page (${errorMessage(error)})`); }
    }
    if (node.type !== "FRAME" && node.type !== "GROUP") fail(`${node.name} (${nodeId}) is ${node.type}; only frames and groups can be converted.`);
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (["INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(ancestor.type)) {
        fail(`${node.name} (${nodeId}) is inside ${ancestor.type} ${ancestor.id} and cannot be converted.`);
      }
    }
    const name = input.names ? input.names[index].trim() : undefined;
    if (input.names && !name) fail(`the name for ${nodeId} is blank.`);
    return { node, name, description: input.descriptions?.[index], descriptionMarkdown: input.descriptionMarkdowns?.[index] };
  });
  for (const target of targets) {
    for (let ancestor = target.node.parent; ancestor; ancestor = ancestor.parent) {
      if (seen.has(ancestor.id)) fail(`${target.node.name} (${target.node.id}) is nested inside ${ancestor.name} (${ancestor.id}), which is also being converted. Convert them in separate calls, innermost first.`);
    }
  }
  const components = [];
  let convertingId;
  try {
    for (const target of targets) {
      convertingId = target.node.id;
      const component = figma.createComponentFromNode(target.node);
      convertingId = undefined;
      components.push(component);
      if (target.name) component.name = target.name;
      if (target.description !== undefined) component.description = target.description;
      if (target.descriptionMarkdown !== undefined && "descriptionMarkdown" in component) component.descriptionMarkdown = target.descriptionMarkdown;
    }
    if (imported) {
      for (const [index, component] of components.entries()) {
        const target = targets[index];
        if (component.type !== "COMPONENT" || component.remote || !belongsToCurrentPage(component) ||
            !matchesImport(component, imported[index], target.name) ||
            (target.description !== undefined && component.description !== target.description) ||
            (target.descriptionMarkdown !== undefined && component.descriptionMarkdown !== target.descriptionMarkdown)) {
          const error = new Error("Component readback failed for " + component.id + ". Inspect its metadata and bounds.");
          error.uncertainNodeIds = [component.id];
          throw error;
        }
      }
      focus(components[0]);
      return { createdNodeIds: components.map((node) => node.id), verifiedCount: components.length };
    }
    focus(components[0]);
    if (input.detail === "summary") return {
      pageId: figma.currentPage.id, createdCount: components.length, createdNodeIds: components.map((node) => node.id),
    };
    return {
      pageId: figma.currentPage.id,
      createdNodeIds: components.map((component) => component.id),
      components: components.map((component, i) => ({ ...serializeNode(component), sourceNodeId: input.nodeIds[i] })),
    };
  } catch (error) {
    const createdNodeIds = components.map((component) => component.id);
    const uncertain = convertingId ? ` Inspect source ${convertingId} before retrying.` : "";
    const failure = new Error(`${errorMessage(error)} (Converted ${components.length} of ${targets.length} before the failure: ${createdNodeIds.join(", ") || "none"}.)${uncertain}`);
    failure.createdNodeIds = createdNodeIds;
    if (convertingId) failure.uncertainNodeIds = [convertingId];
    else if (error.uncertainNodeIds) failure.uncertainNodeIds = error.uncertainNodeIds;
    throw failure;
  }
}

function parseVariantName(name) {
  const properties = new Map();
  for (const part of name.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) return null;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!key || !value || properties.has(key)) return null;
    properties.set(key, value);
  }
  return properties.size ? properties : null;
}

// Only native per-main lookups. A reported placement is a candidate, never
// proof that it has a particular override or will lose it.
async function instanceRisk(components, risk) {
  const sample = [];
  let observedInstanceCount = 0, checkedComponents = 0;
  for (const component of components.slice(0, 12)) {
    try {
      const instances = await component.getInstancesAsync();
      if (!Array.isArray(instances)) continue;
      observedInstanceCount += instances.length;
      for (const instance of instances.slice(0, 12 - sample.length)) {
        sample.push({ componentId: component.id, instanceId: instance.id });
      }
      checkedComponents++;
    } catch (_) { /* Inaccessible or unsupported lookups are incomplete. */ }
  }
  const incomplete = checkedComponents !== components.length;
  if (!incomplete && !observedInstanceCount) return null;
  return { risk, checkedComponents, requestedComponents: components.length, incomplete,
    observedInstanceCount, sample, samplePartial: incomplete || sample.length < observedInstanceCount };
}

function requireRiskAcceptance(warning, input) {
  if (!warning || input.acceptLossRisk === true) return;
  const error = new Error("Stopped before this edit. Inspect possibly affected placements with figma_preview_structure. Only proceed with acceptLossRisk:true if intended. " + JSON.stringify(warning));
  error.beforeWrite = true;
  error.warning = warning;
  throw error;
}

function containingMain(node) {
  for (let current = node; current; current = current.parent) {
    if (current.type === "COMPONENT") return current;
  }
  return null;
}

function leavingMain(node, parentId) {
  if (!parentId) return null;
  const source = containingMain(node.parent);
  const destination = parentId === figma.currentPage.id ? figma.currentPage : pageNode(parentId);
  return source && containingMain(destination)?.id !== source.id ? source : null;
}

const moveRisk = "Moving out of a main can discard placed overrides.";
const combineRisk = "Combining variants can reset non-overridden text in placed instances.";

// Only follow the source variant's own subtree. Match corresponding children
// by path, type and name and never rewrite a nested instance's internals.
function variantLinks(node, parentId) {
  if (node.type !== "COMPONENT" || node.parent?.type !== "COMPONENT_SET" || (parentId && parentId !== node.parent.id)) return [];
  const links = [];
  let remaining = 500;
  function visit(parent, path) {
    if (path.length > 40) throw new Error("Variant tree too deep to verify property links. No copy made.");
    const children = parent.children ?? [];
    if (children.length > remaining) throw new Error("Variant exceeds 500 layers. Cannot verify property links. No copy made.");
    remaining -= children.length;
    for (const [index, child] of children.entries()) {
      const refs = Object.entries(child.componentPropertyReferences ?? {}).filter(([, key]) => key != null);
      const next = [...path, index];
      if (refs.length) {
        if (links.length >= 100 || refs.some(([, key]) => !designId(key, 300))) throw new Error("Cannot safely verify all variant property links. No copy made.");
        links.push({ path: next, name: child.name, type: child.type, refs });
      }
      if (child.type !== "INSTANCE") visit(child, next);
    }
  }
  visit(node, []);
  return links;
}

function restoreVariantLinks(duplicate, links) {
  const failed = new Set();
  for (const { path, name, type, refs } of links) {
    let target;
    try {
      target = path.reduce((node, index) => node.children[index], duplicate);
      if (target?.type !== type || target.name !== name) target = null;
      if (target && refs.some(([field, key]) => target.componentPropertyReferences?.[field] !== key)) {
        target.componentPropertyReferences = { ...target.componentPropertyReferences, ...Object.fromEntries(refs) };
      }
    } catch (_) { /* Verify the actual keys, even after a rejected setter. */ }
    for (const [field, key] of refs) {
      try { if (target?.componentPropertyReferences?.[field] === key) continue; } catch (_) {}
      failed.add(key);
    }
  }
  if (failed.size) throw new Error("Copy could not retain variant property links: " + [...failed].join(", ") + ".");
}

async function previewStructure(input) {
  const pageId = figma.currentPage.id;
  let warning = null;
  let propertyKeys;
  if (input.action === "combineAsVariants") {
    if (!Array.isArray(input.componentIds) || !input.componentIds.length || input.componentIds.length > 200) throw new Error("Provide 1 to 200 main component IDs.");
    const components = await Promise.all(input.componentIds.map((id) => figma.getNodeByIdAsync(id)));
    components.forEach((node, i) => checkDesignNode(node, input.componentIds[i], pageId));
    if (components.some((node) => node.type !== "COMPONENT" || node.remote || node.parent?.type === "COMPONENT_SET")) throw new Error("Use standalone local components.");
    warning = await instanceRisk(components, combineRisk);
  } else if (input.action === "moveResizeReparent" || input.action === "duplicateNode") {
    const node = await figma.getNodeByIdAsync(input.nodeId);
    checkDesignNode(node, input.nodeId, pageId);
    planPlacement(input, { source: node, copy: input.action === "duplicateNode" });
    if (input.action === "duplicateNode") {
      propertyKeys = [...new Set(variantLinks(node, input.parentId).flatMap(({ refs }) => refs.map(([, key]) => key)))];
    } else {
      const main = leavingMain(node, input.parentId);
      if (main) warning = await instanceRisk([main], moveRisk);
    }
  } else throw new Error("Unsupported structural preview.");
  if (figma.currentPage.id !== pageId) throw new Error("Page changed during preview.");
  return boundedRead({ pageId, action: input.action, warning, propertyKeys });
}

async function combineAsVariants(input, checkContext) {
  const fail = (message) => { throw new Error(`No variant set was created: ${message}`); };
  const name = input.name.trim();
  if (!name) fail("the set name is blank.");
  if (input.componentIds.length === 0) fail("supply at least one component ID.");
  const seen = new Set();
  const components = input.componentIds.map((componentId) => {
    if (seen.has(componentId)) fail(`component ${componentId} appears more than once.`);
    seen.add(componentId);
    let node;
    try { node = sceneNode(componentId); }
    catch (error) { fail(`component ${componentId} was not found on the current page (${errorMessage(error)})`); }
    if (node.type !== "COMPONENT") fail(`${node.name} (${componentId}) is ${node.type}, not a standalone COMPONENT.`);
    if (node.remote) fail("A library source cannot be combined.");
    if (node.parent?.type === "COMPONENT_SET") fail(`${node.name} (${componentId}) is already a variant of a component set.`);
    return node;
  });
  const parsed = components.map((component) => {
    const properties = parseVariantName(component.name);
    if (!properties) fail(`"${component.name}" (${component.id}) is not in "Property=Value, Property=Value" form. Rename it first (figma_rename_nodes).`);
    return { component, properties };
  });
  const propertyKeys = [...parsed[0].properties.keys()].sort();
  const combinations = new Set();
  for (const { component, properties } of parsed) {
    const keys = [...properties.keys()].sort();
    if (keys.join("\u0000") !== propertyKeys.join("\u0000")) fail(`"${component.name}" has properties [${keys.join(", ")}] but the first variant has [${propertyKeys.join(", ")}]. Every variant needs the same property names.`);
    const combination = keys.map((key) => `${key}=${properties.get(key)}`).join("\u0000");
    if (combinations.has(combination)) fail(`"${component.name}" duplicates another variant's property values.`);
    combinations.add(combination);
  }
  const parent = components[0].parent;
  if (!parent || !("appendChild" in parent)) fail("the first component has no valid parent for the set.");
  if (components.some((component) => component.parent?.id !== parent.id)) fail("variants must share one parent. Explicitly place them together first.");
  if (input.layout && (!Number.isInteger(input.layout.columns) || input.layout.columns < 1)) fail("layout.columns must be a whole number of 1 or more.");

  const before = components.map((node) => node.name);
  const warning = await instanceRisk(components, combineRisk);
  requireRiskAcceptance(warning, input);
  if (checkContext) await checkContext();
  if (components.some((node, index) => node.removed || node.remote || !belongsToCurrentPage(node) ||
      node.parent !== parent || node.name !== before[index])) fail("A component changed during instance lookup.");
  let set;
  try {
    set = figma.combineAsVariants(components, parent);
  } catch (error) {
    const failure = new Error(`${errorMessage(error)}. Figma did not return a set. Inspect components ${input.componentIds.join(", ")} before retrying.`);
    failure.uncertainNodeIds = input.componentIds;
    throw failure;
  }
  try {
    set.name = name;
    if (input.layout) {
      const { columns, gapX = 16, gapY = 16, padding = 24 } = input.layout;
      const ordered = input.componentIds.every((id) => set.children.some((child) => child.id === id))
        ? input.componentIds.map((id) => set.children.find((child) => child.id === id))
        : [...set.children];
      const columnWidths = [];
      const rowHeights = [];
      ordered.forEach((child, index) => {
        const column = index % columns;
        const row = Math.floor(index / columns);
        columnWidths[column] = Math.max(columnWidths[column] ?? 0, child.width);
        rowHeights[row] = Math.max(rowHeights[row] ?? 0, child.height);
      });
      const columnOffsets = columnWidths.map((_, column) => padding + columnWidths.slice(0, column).reduce((sum, width) => sum + width + gapX, 0));
      const rowOffsets = rowHeights.map((_, row) => padding + rowHeights.slice(0, row).reduce((sum, height) => sum + height + gapY, 0));
      ordered.forEach((child, index) => {
        child.x = columnOffsets[index % columns];
        child.y = rowOffsets[Math.floor(index / columns)];
      });
      const width = padding * 2 + columnWidths.reduce((sum, value) => sum + value, 0) + gapX * Math.max(0, columnWidths.length - 1);
      const height = padding * 2 + rowHeights.reduce((sum, value) => sum + value, 0) + gapY * Math.max(0, rowHeights.length - 1);
      set.resize(width, height);
      set.fills = [solidPaint("#FFFFFF")];
    }
    focus(set);
    const propertyValues = {};
    for (const key of propertyKeys) propertyValues[key] = [...new Set(parsed.map(({ properties }) => properties.get(key)))];
    return {
      ...(warning ? { warning } : {}),
      createdNodeIds: [set.id],
      mutatedNodeIds: [set.id, ...input.componentIds],
      componentSet: serializeNode(set),
      propertyNames: propertyKeys,
      properties: propertyValues,
      variants: parsed.map(({ component, properties }) => ({ id: component.id, name: component.name, properties: Object.fromEntries(properties) })),
    };
  } catch (error) {
    const failure = new Error(`The variant set ${set.id} was created but setup or reporting failed: ${errorMessage(error)}`);
    failure.createdNodeIds = [set.id];
    failure.mutatedNodeIds = [set.id, ...input.componentIds];
    throw failure;
  }
}

function componentPropertyBaseName(key) {
  const index = key.lastIndexOf("#");
  return index >= 0 ? key.slice(0, index) : key;
}

function isInside(node, ancestor) {
  for (let current = node.parent; current; current = current.parent) if (current.id === ancestor.id) return true;
  return false;
}

async function componentProperties(input) {
  const fail = (message) => { throw new Error(`No component properties were changed: ${message}`); };
  const target = sceneNode(input.nodeId);
  if (target.type !== "COMPONENT" && target.type !== "COMPONENT_SET") fail(`${target.name} (${target.id}) is ${target.type}; use a component or component set.`);
  if (target.type === "COMPONENT" && target.parent?.type === "COMPONENT_SET") fail(`${target.name} is a variant; add properties to its component set (${target.parent.id}).`);
  const add = input.add ?? [];
  const edit = input.edit ?? [];
  const references = input.references ?? [];
  if (add.length + edit.length + references.length === 0) fail("supply add, edit or references.");

  const definitions = target.componentPropertyDefinitions ?? {};
  const keysByBase = (base) => Object.keys(definitions).filter((key) => key === base || componentPropertyBaseName(key) === base);
  const addedNames = new Set();
  const addTypes = new Map();
  for (const spec of add) {
    const where = `Property "${spec.name}"`;
    if (!spec.name || !spec.name.trim()) fail("a property name is blank.");
    if (addedNames.has(spec.name)) fail(`${where} appears more than once.`);
    addedNames.add(spec.name);
    if (keysByBase(spec.name).length) fail(`${where} already exists on ${target.name}.`);
    if (spec.preferredValues !== undefined && spec.type !== "INSTANCE_SWAP") fail(`${where}: only swaps accept preferred values.`);
    if (spec.type === "TEXT") { if (typeof spec.defaultValue !== "string") fail(`${where}: ${spec.type} properties need a string defaultValue.`); }
    else if (spec.type === "BOOLEAN") { if (typeof spec.defaultValue !== "boolean") fail(`${where}: BOOLEAN properties need a true/false defaultValue.`); }
    else if (spec.type === "INSTANCE_SWAP") {
      if (typeof spec.defaultValue !== "string") fail(`${where}: INSTANCE_SWAP properties need a component node ID as defaultValue.`);
      const swapTarget = await figma.getNodeByIdAsync(spec.defaultValue);
      if (swapTarget?.type !== "COMPONENT") fail(`${where}: defaultValue ${spec.defaultValue} is not a component in this file.`);
    } else fail(`${where}: unsupported type "${spec.type}".`);
    addTypes.set(spec.name, spec.type);
  }
  const editTargets = [];
  for (const spec of edit) {
    const keys = keysByBase(spec.propertyName);
    if (keys.length === 0) fail(`cannot edit "${spec.propertyName}": it does not exist on ${target.name}.`);
    if (keys.length > 1) fail(`"${spec.propertyName}" is ambiguous (${keys.join(", ")}); pass the full property key.`);
    if (spec.newName === undefined && spec.defaultValue === undefined && spec.preferredValues === undefined) fail(`edit of "${spec.propertyName}" changes nothing.`);
    const key = keys[0];
    const type = definitions[key].type;
    if (editTargets.some((entry) => entry.key === key)) fail(`${key} is edited more than once.`);
    if (!["TEXT", "BOOLEAN", "INSTANCE_SWAP", "VARIANT"].includes(type)) fail(`Unsupported property type ${type}.`);
    if (spec.preferredValues !== undefined && type !== "INSTANCE_SWAP") fail(`${key}: only swaps accept preferred values.`);
    if (spec.defaultValue !== undefined) {
      if (type === "VARIANT") fail(`${key}: VARIANT properties support renaming only.`);
      if (typeof spec.defaultValue !== (type === "BOOLEAN" ? "boolean" : "string")) fail(`${key}: invalid default for ${type}.`);
      if (type === "INSTANCE_SWAP" && (await figma.getNodeByIdAsync(spec.defaultValue))?.type !== "COMPONENT") fail(`${key}: a swap requires a component ID.`);
    }
    editTargets.push({ key, spec });
  }

  const referencePairs = { characters: ["TEXT", "TEXT"], visible: ["BOOLEAN", undefined], mainComponent: ["INSTANCE_SWAP", "INSTANCE"] };
  const linkedFields = new Set();
  const resolvedReferences = references.map((reference) => {
    const where = `Reference ${reference.layerId}.${reference.property}`;
    if (linkedFields.has(where)) fail(`${where} appears more than once.`);
    linkedFields.add(where);
    const pair = referencePairs[reference.property];
    if (!pair) fail(`${where}: property must be characters, visible or mainComponent.`);
    let layer;
    try { layer = sceneNode(reference.layerId); }
    catch (error) { fail(`${where}: layer ${reference.layerId} was not found on the current page (${errorMessage(error)})`); }
    if (!isInside(layer, target)) fail(`${where}: ${layer.name} is not inside ${target.name}.`);
    if (pair[1] && layer.type !== pair[1]) fail(`${where}: ${reference.property} needs a ${pair[1]} layer but ${layer.name} is ${layer.type}.`);
    let propertyType;
    let key;
    if (addedNames.has(reference.propertyName)) {
      propertyType = addTypes.get(reference.propertyName);
      key = { added: reference.propertyName };
    } else {
      const keys = keysByBase(reference.propertyName);
      if (keys.length === 0) fail(`${where}: property "${reference.propertyName}" is neither being added nor already defined.`);
      if (keys.length > 1) fail(`${where}: property "${reference.propertyName}" is ambiguous (${keys.join(", ")}).`);
      propertyType = definitions[keys[0]].type;
      key = { existing: keys[0] };
    }
    if (propertyType !== pair[0]) fail(`${where}: ${reference.property} links to a ${pair[0]} property, but "${reference.propertyName}" is ${propertyType}.`);
    return { layer, property: reference.property, key };
  });

  const addedKeys = [];
  const editedProperties = [];
  const touchedReferences = [];
  const keyByAddedName = new Map();
  const keyAfterEdit = new Map();
  const referenceKey = (reference) => reference.key.added !== undefined ? keyByAddedName.get(reference.key.added) : (keyAfterEdit.get(reference.key.existing) ?? reference.key.existing);
  try {
    for (const spec of add) {
      const options = spec.preferredValues ? { preferredValues: spec.preferredValues } : undefined;
      const key = options ? target.addComponentProperty(spec.name, spec.type, spec.defaultValue, options) : target.addComponentProperty(spec.name, spec.type, spec.defaultValue);
      addedKeys.push(key);
      keyByAddedName.set(spec.name, key);
    }
    for (const { key, spec } of editTargets) {
      const previous = target.componentPropertyDefinitions[key];
      const restore = {};
      if (spec.newName !== undefined) restore.name = previous.type === "VARIANT" ? key : componentPropertyBaseName(key);
      if (spec.defaultValue !== undefined) restore.defaultValue = previous.boundVariables?.defaultValue ?? previous.defaultValue;
      if (spec.preferredValues !== undefined) restore.preferredValues = previous.preferredValues ?? [];
      const prior = { key, currentKey: key, restore };
      editedProperties.push(prior);
      const values = {};
      if (spec.newName !== undefined) values.name = spec.newName;
      if (spec.defaultValue !== undefined) values.defaultValue = spec.defaultValue;
      if (spec.preferredValues !== undefined) values.preferredValues = spec.preferredValues;
      prior.currentKey = target.editComponentProperty(key, values);
      keyAfterEdit.set(key, prior.currentKey);
    }
    for (const reference of resolvedReferences) {
      const key = referenceKey(reference);
      touchedReferences.push({ layer: reference.layer, previous: { ...(reference.layer.componentPropertyReferences ?? {}) } });
      reference.layer.componentPropertyReferences = { ...(reference.layer.componentPropertyReferences ?? {}), [reference.property]: key };
    }
  } catch (error) {
    const uncertain = [];
    for (const touched of touchedReferences.reverse()) {
      try { touched.layer.componentPropertyReferences = touched.previous; } catch (_) { uncertain.push(touched.layer.id); }
    }
    for (const key of addedKeys.reverse()) {
      try { target.deleteComponentProperty(key); } catch (_) { uncertain.push(key); }
    }
    for (const edited of editedProperties.reverse()) {
      try {
        const restoredKey = target.editComponentProperty(edited.currentKey, edited.restore);
        if (restoredKey !== edited.key) uncertain.push(`${edited.key} now ${restoredKey}`);
      } catch (_) { uncertain.push(edited.currentKey); }
    }
    if (uncertain.length) throw new Error(`${errorMessage(error)}. Inspect component ${target.id} before retrying. Recovery uncertain for ${uncertain.join(", ")}.`);
    throw error;
  }
  focus(target);
  return {
    mutatedNodeIds: [target.id, ...new Set(resolvedReferences.map((reference) => reference.layer.id))],
    added: add.map((spec) => ({ name: spec.name, type: spec.type, key: keyByAddedName.get(spec.name) })),
    edited: editTargets.map(({ key, spec }) => ({ key: keyAfterEdit.get(key) ?? key, ...(spec.newName !== undefined ? { newName: spec.newName } : {}) })),
    references: resolvedReferences.map((reference) => ({ layerId: reference.layer.id, property: reference.property, propertyKey: referenceKey(reference) })),
    componentPropertyDefinitions: cloneValue(target.componentPropertyDefinitions ?? {}),
  };
}

// ---- Instance properties, unbinding and component keys ---------------------

async function setInstanceProperties(input, checkContext, checkPage, extended) {
  const fail = (message) => { throw new Error(`No instance properties were changed: ${message}`); };
  if (input.items.length === 0) fail("supply at least one item.");
  if (input.items.length > 100) fail("at most 100 instances can be changed per call.");
  const seen = new Set();
  const plan = [];
  for (const item of input.items) {
    if (seen.has(item.nodeId)) fail(`instance ${item.nodeId} appears more than once.`);
    seen.add(item.nodeId);
    let instance;
    try { instance = checkContext ? await figma.getNodeByIdAsync(item.nodeId) : sceneNode(item.nodeId); }
    catch (error) { fail(`node ${item.nodeId} was not found as a scene node on the current page (${errorMessage(error)})`); }
    if (checkContext && (instance?.id !== item.nodeId || !belongsToCurrentPage(instance))) fail("Instance is outside the confirmed page.");
    if (instance.type !== "INSTANCE") fail(`${instance.name} (${item.nodeId}) is ${instance.type}, not an INSTANCE.`);
    const exposed = instance.componentProperties ?? {};
    const main = typeof instance.getMainComponentAsync === "function" ? await instance.getMainComponentAsync() : null;
    if (checkContext) {
      if (!main || (item.expectedComponentId !== undefined && item.expectedComponentId !== main.id)) fail("Unexpected main component for " + item.nodeId + ".");
      validateBatchInstance(main, item.properties, extended, true);
    }
    const definitions = main ? propertyOwner(main).componentPropertyDefinitions ?? {} : {};
    const requested = Object.entries(item.properties ?? {});
    if (requested.length === 0) fail(`instance ${item.nodeId} has no properties to set.`);
    const resolved = {};
    const previous = {};
    for (const [name, value] of requested) {
      const where = `${instance.name} (${item.nodeId}) property "${name}"`;
      if (checkContext && (!Object.prototype.hasOwnProperty.call(exposed, name) || exposed[name].type !== definitions[name]?.type)) fail(where + " needs an exact exposed property key.");
      let keys = Object.keys(exposed).filter((key) => key === name);
      if (keys.length === 0) keys = Object.keys(exposed).filter((key) => componentPropertyBaseName(key) === name);
      if (keys.length === 0) keys = Object.keys(exposed).filter((key) => exposed[key].type === "VARIANT" && key.toLowerCase() === name.toLowerCase());
      if (keys.length === 0) fail(`${where} is not exposed on this instance. Exposed: ${Object.keys(exposed).join(", ") || "none"}.`);
      if (keys.length > 1) fail(`${where} is ambiguous (${keys.join(", ")}); pass the full key.`);
      const key = keys[0];
      if (key in resolved) fail(`${where} is given twice.`);
      const type = exposed[key].type;
      if (!["TEXT", "BOOLEAN", "INSTANCE_SWAP", "VARIANT"].includes(type)) fail(`${where} has unsupported type ${type}.`);
      if ((type === "TEXT" || type === "VARIANT" || type === "INSTANCE_SWAP") && typeof value !== "string") fail(`${where} is ${type} and needs a string.`);
      if (type === "BOOLEAN" && typeof value !== "boolean") fail(`${where} is BOOLEAN and needs true or false.`);
      if (type === "VARIANT") {
        const options = definitions[key]?.variantOptions;
        if (Array.isArray(options) && !options.includes(value)) fail(`${where} has no option "${value}". Options: ${options.join(", ")}.`);
      }
      if (!checkContext && type === "INSTANCE_SWAP") {
        const target = await figma.getNodeByIdAsync(value);
        if (!target || target.type !== "COMPONENT") fail(`${where}: ${value} is not a component ID. Use a variant's own component ID, from figma_get_component_keys.`);
      }
      resolved[key] = value;
      previous[key] = exposed[key].boundVariables?.value ?? exposed[key].value;
    }
    plan.push({ instance, main, resolved, previous });
  }
  if (checkContext) {
    // Lookups above yield to Figma. Check ownership, page, targets and stale
    // values again before the first write, with no intervening await.
    await checkContext();
    const current = await Promise.all(plan.map(({ instance }) => instance.getMainComponentAsync()));
    checkPage();
    for (const [index, { instance, main, resolved, previous }] of plan.entries()) {
      if (current[index]?.id !== main.id) fail("The main component changed during preflight. Inspect " + instance.id + ".");
      if (instance.removed || !belongsToCurrentPage(instance)) fail("Instance left the confirmed page.");
      validateBatchInstance(current[index], resolved, extended, true);
      const actual = instance.componentProperties;
      for (const [key, value] of Object.entries(previous)) {
        if (!actual[key] || actual[key].type !== propertyOwner(main).componentPropertyDefinitions[key]?.type ||
            (typeof value === "object" ? actual[key].boundVariables?.value?.id !== value.id : actual[key].boundVariables?.value || actual[key].value !== value)) {
          fail("Instance property changed during preflight. Inspect " + instance.id + ".");
        }
      }
    }
  }
  const applied = [];
  try {
    for (const entry of plan) {
      applied.push(entry);
      entry.instance.setProperties(entry.resolved);
    }
  } catch (error) {
    const uncertain = [];
    for (const entry of applied.reverse()) {
      try {
        entry.instance.setProperties(entry.previous);
        const actual = entry.instance.componentProperties;
        for (const [key, value] of Object.entries(entry.previous)) {
          const binding = actual[key]?.boundVariables?.value;
          if (typeof value === "object" ? binding?.id !== value.id : binding || actual[key]?.value !== value) uncertain.push(`${entry.instance.id}.${key}`);
        }
      } catch (_) { uncertain.push(entry.instance.id); }
    }
    if (uncertain.length) {
      const failure = new Error(errorMessage(error) + ". Inspect these instance properties before retrying: " + uncertain.join(", ") + ".");
      failure.uncertainNodeIds = applied.map(({ instance }) => instance.id).filter((id) => uncertain.some((key) => key === id || key.startsWith(id + ".")));
      throw failure;
    }
    throw error;
  }
  if (checkContext) {
    const mutatedNodeIds = plan.map(({ instance }) => instance.id);
    try {
      const mains = await Promise.all(plan.map(({ instance }) => instance.getMainComponentAsync()));
      checkPage();
      for (const [i, { instance, main, resolved }] of plan.entries()) {
        const actual = instance.componentProperties;
        if (mains[i]?.id !== main.id || !belongsToCurrentPage(instance) || !batchMainAllowed(mains[i], extended, true) ||
            Object.entries(resolved).some(([key, value]) => actual[key]?.value !== value || actual[key]?.boundVariables?.value)) {
          throw new Error("Instance linkage or override readback failed for " + instance.id + ".");
        }
      }
      return { mutatedNodeIds, verifiedCount: plan.length };
    } catch (error) {
      const failure = new Error(errorMessage(error));
      failure.mutatedNodeIds = mutatedNodeIds;
      failure.uncertainNodeIds = mutatedNodeIds;
      throw failure;
    }
  }
  if (input.detail === "summary") return {
    pageId: figma.currentPage.id, updatedCount: plan.length, mutatedNodeIds: plan.map((entry) => entry.instance.id),
  };
  return {
    mutatedNodeIds: plan.map((entry) => entry.instance.id),
    updatedCount: plan.length,
    items: plan.map((entry) => ({ nodeId: entry.instance.id, applied: entry.resolved, previous: entry.previous, componentProperties: cloneValue(entry.instance.componentProperties ?? {}) })),
  };
}

async function unbindVariables(input) {
  const fail = (message) => { throw new Error(`No variables were unbound: ${message}`); };
  if (input.bindings.length === 0) fail("supply at least one binding.");
  if (input.bindings.length > 200) fail("at most 200 bindings can be removed per call.");
  const seen = new Set();
  const loadedText = new Set();
  const plan = [];
  for (const binding of input.bindings) {
    const field = binding.field;
    const paintIndex = binding.paintIndex ?? 0;
    const where = `Binding ${binding.nodeId}.${field}`;
    if (!(field in boundVariableTypes)) fail(`${where}: "${field}" is not a bindable field.`);
    const key = `${binding.nodeId}\u0000${field}\u0000${field === "fills" || field === "strokes" ? paintIndex : 0}`;
    if (seen.has(key)) fail(`${where} appears more than once.`);
    seen.add(key);
    let node;
    try { node = sceneNode(binding.nodeId); }
    catch (error) { fail(`${where}: node ${binding.nodeId} was not found as a scene node on the current page (${errorMessage(error)})`); }
    if (field === "fills" || field === "strokes") {
      const paints = node[field];
      if (paints === figma.mixed || !Array.isArray(paints) || !paints[paintIndex]) fail(`${where}: ${node.name} has no ${field} at paintIndex ${paintIndex}.`);
      if (!paints[paintIndex].boundVariables?.color) fail(`${where}: ${field}[${paintIndex}] has no variable bound.`);
      plan.push({ node, field, paintIndex, paints: cloneValue(paints) });
    } else {
      const fields = field === "cornerRadius" ? boundCornerFields : [field];
      const bound = fields.filter((target) => boundVariableId(node, target));
      if (bound.length === 0) fail(`${where}: ${node.name} has no variable bound to ${field}.`);
      if (node.type === "TEXT" && boundTextFields.has(field)) {
        const binding = node.boundVariables?.[field];
        if (node[field] === figma.mixed || (Array.isArray(binding) && binding.length > 1)) fail(`${where}: mixed text bindings require range-aware editing.`);
        if (!loadedText.has(node.id)) {
          await loadCurrentTextFonts(node);
          loadedText.add(node.id);
        }
      }
      plan.push({ node, field, targets: bound.map((target) => ({ field: target, previousId: boundVariableId(node, target), value: node[target] })) });
    }
  }
  const done = [];
  try {
    for (const step of plan) {
      done.push(step);
      if (step.paints) {
        const next = cloneValue(step.node[step.field]);
        const paint = next[step.paintIndex];
        delete paint.boundVariables.color;
        if (Object.keys(paint.boundVariables).length === 0) delete paint.boundVariables;
        step.node[step.field] = next;
      } else {
        for (const target of step.targets) {
          step.node.setBoundVariable(target.field, null);
          // Reassigning characters can erase range styling even if the text looks identical.
          if (target.field === "characters") {
            if (step.node.characters !== target.value) throw new Error(`Unbinding text changed the characters on ${step.node.id}.`);
          } else if (target.value !== undefined && target.value !== figma.mixed && step.node[target.field] !== target.value) {
            if (target.field === "width" || target.field === "height") step.node.resize(target.field === "width" ? target.value : step.node.width, target.field === "height" ? target.value : step.node.height);
            else step.node[target.field] = target.value;
          }
        }
      }
    }
  } catch (error) {
    const uncertain = [];
    for (const step of done.reverse()) {
      try {
        if (step.paints) step.node[step.field] = step.paints;
        else for (const target of step.targets) {
          const variable = await figma.variables.getVariableByIdAsync(target.previousId);
          if (!variable) throw new Error("Missing previous variable.");
          step.node.setBoundVariable(target.field, variable);
        }
      } catch (_) { uncertain.push(`${step.node.id}.${step.field}`); }
    }
    if (uncertain.length) throw new Error(`${errorMessage(error)}. Inspect these bindings before retrying: ${uncertain.join(", ")}.`);
    throw error;
  }
  return {
    mutatedNodeIds: [...new Set(plan.map((step) => step.node.id))],
    unboundCount: plan.length,
    unbound: plan.map((step) => ({ nodeId: step.node.id, field: step.field, ...(step.paints ? { paintIndex: step.paintIndex } : {}) })),
  };
}

function componentKeyEntry(node) {
  if (node.type === "COMPONENT_SET") {
    return {
      id: node.id, key: node.key || null, name: node.name, type: node.type, description: node.description || "",
      variants: variantComponents(node).map((variant) => ({ id: variant.id, key: variant.key || null, name: variant.name, variantProperties: cloneValue(variant.variantProperties ?? {}) })),
      preferredValue: { type: "COMPONENT_SET", key: node.key || null },
    };
  }
  return {
    id: node.id, key: node.key || null, name: node.name, type: node.type, description: node.description || "",
    ...(node.parent?.type === "COMPONENT_SET" ? { componentSet: { id: node.parent.id, key: node.parent.key || null, name: node.parent.name }, variantProperties: cloneValue(node.variantProperties ?? {}) } : {}),
    preferredValue: { type: "COMPONENT", key: node.key || null },
  };
}

async function getComponentKeys(input) {
  const fail = (message) => { throw new Error(`No component keys were returned: ${message}`); };
  const ids = input.ids ?? [];
  if (ids.length === 0 && !input.namePrefix) fail("supply ids or namePrefix.");
  if (ids.length > 100) fail("at most 100 ids can be looked up per call.");
  const entries = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = await figma.getNodeByIdAsync(id);
    if (!node) fail(`${id} was not found. ${conversionHint}`);
    if (node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") fail(`${node.name} (${id}) is ${node.type}, not a component or component set.`);
    entries.push(componentKeyEntry(node));
  }
  let truncated = false;
  if (input.namePrefix) {
    await figma.loadAllPagesAsync();
    const prefix = input.namePrefix.toLowerCase();
    const matches = figma.root.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] })
      .filter((node) => !node.remote && node.parent?.type !== "COMPONENT_SET" && node.name.toLowerCase().startsWith(prefix) && !seen.has(node.id));
    const limit = input.limit ?? 100;
    truncated = matches.length > limit;
    for (const node of matches.slice(0, limit)) entries.push(componentKeyEntry(node));
  }
  return { count: entries.length, truncated, components: entries };
}

// ---- SVG file import -------------------------------------------------------
// The server screens source markup. A single dimension preserves the native ratio.

function resizeSvg(node, { width, height }) {
  if (width === undefined && height === undefined) return;
  const ratio = node.width / node.height;
  const w = width ?? height * ratio;
  const h = height ?? width / ratio;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error("SVG dimensions must be finite and positive.");
  node.resize(w, h);
}

function matchesImport(node, expected, name = expected.name) {
  return node.name === name && node.parent?.id === expected.parentId &&
    Math.abs(node.width - expected.width) < 0.001 && Math.abs(node.height - expected.height) < 0.001 &&
    (expected.x === undefined || Math.abs(node.x - expected.x) < 0.01) &&
    (expected.y === undefined || Math.abs(node.y - expected.y) < 0.01);
}

function importSvgFiles(input, batch = false) {
  const fail = (message) => { throw new Error(`No SVG files were imported: ${message}`); };
  if (input.files.length === 0) fail("supply at least one file.");
  if (input.files.length > 100) fail("at most 100 files can be imported per call.");
  for (const file of input.files) {
    const label = file.name || file.sourcePath || "SVG";
    if (typeof file.svg !== "string" || !/<svg[\s>]/i.test(file.svg)) fail(`${label} has no <svg> markup.`);
    if (!file.name || !String(file.name).trim()) fail("a file has no name.");
    for (const dimension of ["width", "height"]) if (file[dimension] !== undefined && !(file[dimension] > 0)) fail(`${label}: ${dimension} must be positive.`);
    if (file.parentId) {
      let parent;
      try { parent = pageNode(file.parentId); } catch (error) { fail(`${label}: ${errorMessage(error)}`); }
      if (!("appendChild" in parent)) fail(`${label}: the supplied parent cannot contain children.`);
    }
  }
  const parent = batch ? pageNode(input.parentId) : null;
  if (batch) {
    if (!["FRAME", "PAGE"].includes(parent.type)) fail("Use a normal frame or the current page for an SVG group.");
    for (let ancestor = parent.parent; ancestor; ancestor = ancestor.parent) {
      if (["INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(ancestor.type)) fail("The import frame is inside a component or instance.");
    }
  }
  const created = [];
  const results = [];
  try {
    for (const file of input.files) {
      const node = figma.createNodeFromSvg(file.svg);
      created.push(node);
      node.name = file.name;
      if (batch) {
        if (node.parent?.id !== parent.id) parent.appendChild(node);
      } else appendToParent(node, file.parentId);
      resizeSvg(node, file);
      if (file.x !== undefined) node.x = file.x;
      if (file.y !== undefined) node.y = file.y;
      if (batch) {
        const positioned = !parent.layoutMode || parent.layoutMode === "NONE";
        results.push({ node, name: file.name, parentId: parent.id, width: file.width ?? node.width, height: file.height ?? node.height,
          x: positioned ? file.x : undefined, y: positioned ? file.y : undefined });
      } else results.push({ name: file.name, ...(file.sourcePath ? { sourcePath: file.sourcePath } : {}), createdNodeIds: [node.id], node: serializeNode(node) });
    }
    if (batch) {
      for (const entry of results) {
        if (!matchesImport(entry.node, entry)) throw new Error("SVG readback failed for " + entry.node.id + ".");
      }
    }
    figma.currentPage.selection = created;
    figma.viewport.scrollAndZoomIntoView(created);
  } catch (error) {
    const uncertain = [];
    for (const node of created) {
      const id = node.id;
      try {
        if (!node.removed) node.remove();
        if (!node.removed) uncertain.push(id);
      } catch (_) { uncertain.push(id); }
    }
    if (uncertain.length) {
      const failure = new Error(errorMessage(error) + ". SVG cleanup incomplete. Inspect " + uncertain.join(", ") + " before retrying.");
      failure.uncertainNodeIds = uncertain;
      throw failure;
    }
    throw new Error(`${errorMessage(error)} (Removed the ${created.length} SVG import${created.length === 1 ? "" : "s"} created by this call.)`);
  }
  if (batch) return { createdNodeIds: created.map((node) => node.id), imported: results, verifiedCount: results.length };
  return { createdNodeIds: created.map((node) => node.id), importedCount: created.length, files: results };
}

// ---- In-place vector replacement ------------------------------------------

// The owner has screened the local files. Admit a deliberately small subset
// before native parsing too: no CSS, transforms, references or ignored siblings.
function checkVectorPath(data, stroke, native) {
  const fail = () => { throw new Error("Expected one finite, single-contour vector path (closed for a fill)."); };
  if (typeof data !== "string" || data.length > 2 * 1024 * 1024) fail();
  const sizes = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 };
  const token = /[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|[\s,]+/y;
  let end = 0, command, count = 0, points = 0;
  const finish = () => {
    if (!command || !count || count % sizes[command]) fail();
    points += count / sizes[command];
  };
  let part;
  while ((part = token.exec(data))) {
    if (part.index !== end) fail();
    end = token.lastIndex;
    if (/^[\s,]/.test(part[0])) continue;
    if (/^[a-zA-Z]/.test(part[0])) {
      if (command === "Z" || (native && !/^[MLCQZ]$/.test(part[0]))) fail();
      if (command) finish();
      command = part[0].toUpperCase();
      if ((points === 0) !== (command === "M") || (!sizes[command] && command !== "Z")) fail();
      count = 0;
    } else {
      if (!command || command === "Z" || Math.abs(Number(part[0])) > 100_000) fail();
      if (command === "A" && ([3, 4].includes(count % 7) ? !/^[01]$/.test(part[0]) : count % 7 < 2 && Number(part[0]) < 0)) fail();
      count++;
    }
  }
  if (command !== "Z") {
    if (!stroke) fail();
    finish();
  }
  if (end !== data.length || points < 2 || points > 10_000) fail();
}

function checkReplacementSvg({ svg, outlineStroke }) {
  const markup = svg.trim().replace(/^<\?xml\s+[^<>?]*\?>\s*/, "");
  const tags = /^<svg([^<>]*)>\s*<path([^<>]*?)(?:\/>|>\s*<\/path\s*>)\s*<\/svg\s*>$/.exec(markup);
  if (!tags) throw new Error("SVG must reduce to one VECTOR. Supply one direct <path> without groups, transforms, masks or other elements.");
  const paint = ["fill", "stroke", "fill-rule", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "id"];
  function attributes(source, allowed) {
    const attrs = {};
    const attr = /\s+([\w-]+)\s*=\s*(?:"([^"&<>]*)"|'([^'&<>]*)')/y;
    let end = 0, match;
    while ((match = attr.exec(source))) {
      const key = match[1];
      const value = (match[2] ?? match[3]).trim();
      if (match.index !== end || !allowed.includes(key) || key in attrs || !value || /url\s*\(|[\\{};]/i.test(value)) {
        throw new Error("Unsupported or repeated SVG attribute. Supply one plain path without transforms or references.");
      }
      attrs[key] = value;
      end = attr.lastIndex;
    }
    if (source.slice(end).trim()) throw new Error("Invalid attributes on the SVG or path.");
    return attrs;
  }
  const root = attributes(tags[1], [...paint, "xmlns", "width", "height", "viewBox", "version"]);
  const path = attributes(tags[2], [...paint, "d"]);
  if (root.xmlns && root.xmlns !== "http://www.w3.org/2000/svg") throw new Error("Unsupported SVG namespace.");
  const view = root.viewBox?.split(/[\s,]+/).map(Number);
  if (view && (view.length !== 4 || view.some((n) => !Number.isFinite(n) || Math.abs(n) > 100_000))) throw new Error("Invalid SVG viewBox.");
  for (const [index, key] of ["width", "height"].entries()) {
    const length = root[key] ? Number(root[key].replace(/px$/, "")) : view?.[index + 2];
    if (!(length > 0 && length <= 10_000) || (view && length !== view[index + 2])) {
      throw new Error("Use positive SVG dimensions up to 10000 px and a matching viewBox. Scaling is unsupported.");
    }
  }
  const fill = path.fill ?? root.fill ?? "black";
  const stroke = path.stroke ?? root.stroke ?? "none";
  const solid = (color) => /^(?:#[\da-f]{3}(?:[\da-f]{3})?|black|white|currentColor)$/i.test(color);
  if (outlineStroke ? fill !== "none" || !solid(stroke) : !solid(fill) || stroke !== "none") {
    throw new Error("Use one solid fill without a stroke, or set outlineStroke for one solid stroke with fill=none. Use a hex colour.");
  }
  const weight = Number(path["stroke-width"] ?? root["stroke-width"] ?? 1);
  if (!(weight > 0 && weight <= 10_000)) throw new Error("Invalid stroke width.");
  checkVectorPath(path.d, outlineStroke, false);
}

function translationOnly(node) {
  const { x, y, relativeTransform } = node;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !sameDesignValue(relativeTransform, [[1, 0, x], [0, 1, y]])) {
    throw new Error("Only unrotated, translation-only vectors and containers are supported.");
  }
}

function sameVectorSize(a, b) {
  return Math.abs(a.width - b.width) <= 0.001 && Math.abs(a.height - b.height) <= 0.001;
}

function vectorGeometry(node, stroke = false) {
  if (node?.type !== "VECTOR" || node.removed || node.isMask || node.visible === false || (node.cornerRadius ?? 0) !== 0) {
    throw new Error("Expected one visible VECTOR without a mask or corner treatment.");
  }
  translationOnly(node);
  const { x, y, width, height, vectorPaths: paths } = node;
  if (![width, height].every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000) ||
      !(stroke ? width || height : width && height)) throw new Error("Empty or unsafe vector bounds.");
  if (!Array.isArray(paths) || paths.length !== 1 ||
      !(stroke ? ["NONE", "NONZERO", "EVENODD"] : ["NONZERO", "EVENODD"]).includes(paths[0].windingRule)) {
    throw new Error("Expected one VECTOR with one usable path. Split or simplify compound artwork first.");
  }
  checkVectorPath(paths[0].data, stroke, true);
  return { box: { x, y, width, height }, paths: [{ windingRule: paths[0].windingRule, data: paths[0].data }] };
}

function checkVectorPaint(node, stroke = false) {
  if (!stroke && node.fillGeometry?.length === 0) throw new Error("Empty vector fill geometry.");
  const paints = stroke ? node.strokes : node.fills;
  const other = stroke ? node.fills : node.strokes;
  if (!Array.isArray(paints) || paints.length !== 1 || paints[0].type !== "SOLID" || paints[0].visible === false ||
      !["r", "g", "b"].every((key) => Number.isFinite(paints[0].color?.[key])) ||
      !((paints[0].opacity ?? 1) > 0) || !Array.isArray(other) || other.length ||
      (stroke && !(Number.isFinite(node.strokeWeight) && node.strokeWeight > 0))) {
    throw new Error(stroke ? "Outlining needs one visible solid stroke and no fill." : "Expected one visible solid fill and no strokes or mixed paints.");
  }
}

// Never transfer a source region's paint, style ID or vertex styling to a main.
function vectorNetworkGeometry(node) {
  const { vertices, segments, regions = [] } = node.vectorNetwork;
  const point = ({ x, y }) => {
    if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= 100_000)) throw new Error("Invalid network coordinates.");
    return { x, y };
  };
  const validIndex = (i, list) => Number.isSafeInteger(i) && i >= 0 && i < list.length;
  if (!Array.isArray(vertices) || !Array.isArray(segments) || !vertices.length || vertices.length !== segments.length || vertices.length > 10_000 ||
      !Array.isArray(regions) || regions.length > 1) throw new Error("Expected one bounded vector network.");
  // A single closed contour is a connected cycle. Also check networks
  // without explicit regions, where Figma fills all enclosed space.
  const edges = vertices.map(() => []);
  for (const { start, end } of segments) {
    if (!validIndex(start, vertices) || !validIndex(end, vertices)) throw new Error("Invalid vector segment.");
    edges[start].push(end);
    edges[end].push(start);
  }
  const connected = new Set([0]);
  for (const index of connected) for (const next of edges[index]) connected.add(next);
  if (connected.size !== vertices.length || edges.some((list) => list.length !== 2)) {
    throw new Error("Expected one closed vector contour without branches or gaps.");
  }
  // A diagonal line closed back on itself can have positive width and
  // height. Include curve handles so a loop with collinear anchors still works.
  let axis, hasArea = false;
  function direction(x, y) {
    if (x === 0 && y === 0) return;
    if (!axis) axis = { x, y };
    else if (axis.x * y !== axis.y * x) hasArea = true;
  }
  for (const vertex of vertices) direction(vertex.x - vertices[0].x, vertex.y - vertices[0].y);
  for (const { tangentStart, tangentEnd } of segments) {
    if (tangentStart) direction(tangentStart.x, tangentStart.y);
    if (tangentEnd) direction(tangentEnd.x, tangentEnd.y);
  }
  if (!hasArea) throw new Error("Collinear vector geometry cannot produce a fill.");
  return {
    vertices: vertices.map(point),
    segments: segments.map(({ start, end, tangentStart, tangentEnd }) => ({
      start, end, ...(tangentStart && { tangentStart: point(tangentStart) }), ...(tangentEnd && { tangentEnd: point(tangentEnd) }),
    })),
    regions: regions.map(({ windingRule, loops, fills, fillStyleId }) => {
      if ((fills !== undefined && !sameDesignValue(fills, node.fills)) || fillStyleId ||
          !["NONZERO", "EVENODD"].includes(windingRule) || loops.length !== 1 || loops[0].length !== segments.length ||
          new Set(loops[0]).size !== segments.length || loops[0].some((i) => !validIndex(i, segments))) {
        throw new Error("Compound paths and independently painted vector regions are unsupported.");
      }
      return { windingRule, loops: [loops[0].slice()] };
    }),
  };
}

function replacementTarget(node, item, pageId) {
  checkDesignNode(node, item.nodeId, pageId);
  const geometry = vectorGeometry(node);
  if (item.expectedName !== undefined && node.name !== item.expectedName) throw new Error("Vector no longer has the expected name.");
  if (node.locked || node.remote || (parentAutoLayout(node) && node.layoutPositioning !== "ABSOLUTE")) {
    throw new Error("Locked, library and in-flow auto-layout vectors are protected.");
  }
  const ancestors = [];
  for (let parent = node.parent; parent.type !== "PAGE"; parent = parent.parent) {
    if (!["FRAME", "COMPONENT", "COMPONENT_SET", "SECTION"].includes(parent.type) || parent.locked || parent.remote ||
        (["COMPONENT", "COMPONENT_SET"].includes(parent.type) && parent.remote !== false)) {
      throw new Error("Use a free-positioned local vector outside instances, libraries, groups, slots and protected containers.");
    }
    translationOnly(parent);
    ancestors.push(parent.id);
  }
  checkVectorPaint(node);
  vectorNetworkGeometry(node);
  if (node.fillStyleId === figma.mixed || node.boundVariables?.width || node.boundVariables?.height) {
    throw new Error("Mixed styles and variable-bound dimensions are unsupported.");
  }
  // Own immutable copies even if the host returns a mutable paint array.
  const preserved = JSON.parse(JSON.stringify({
    id: node.id, name: node.name, ancestors, constraints: constraintSnapshot(node),
    fills: node.fills, strokes: node.strokes, fillStyleId: node.fillStyleId, strokeStyleId: node.strokeStyleId,
    boundVariables: node.boundVariables, x: node.x, y: node.y, layoutPositioning: node.layoutPositioning,
  }));
  return { ...geometry, preserved };
}

function writeVectorGeometry(node, plan) {
  if (plan.method === "setVectorNetworkAsync") return node.setVectorNetworkAsync(plan.network);
  node.vectorPaths = plan.paths;
}

function verifyVectorGeometry(actual, expected, origin) {
  if (!sameDesignValue(actual.paths, expected.paths) || !sameVectorSize(actual.box, expected.box) ||
      actual.box.x !== origin.x || actual.box.y !== origin.y) {
    throw new Error("Native path, position or size drifted. Inspect the artwork and bounds.");
  }
}

// Track the full import tree (even rejected children), the separate outline
// and the rehearsal vector. Never infer ownership from selection or a name.
async function prepareVectorShape(plan, checkContext, uncertain) {
  const { item, before, node } = plan;
  const page = figma.currentPage;
  const existing = new Set(page.children.map((child) => child.id));
  const observed = new Map();
  const roots = [];
  function observeTree(root) {
    const pending = [root];
    while (pending.length) {
      const child = pending.pop();
      observed.set(child.id, child);
      if ("children" in child) for (const nested of child.children) pending.push(nested);
    }
  }
  function create(make) {
    try {
      const root = make();
      if (!root || existing.has(root.id) || (root.parent?.id !== page.id && !observed.has(root.parent?.id)) || observed.has(root.id)) {
        throw new Error("Expected a new temporary SVG, outline or rehearsal node.");
      }
      roots.push(root);
      observeTree(root);
      return root;
    } catch (error) {
      // A synchronous native call can throw before handing back a handle.
      // Report unexplained additions, but never infer permission to delete them.
      for (const child of page.children) if (!existing.has(child.id)) observeTree(child);
      throw error;
    }
  }
  let cause;
  try {
    const frame = create(() => figma.createNodeFromSvg(item.svg));
    if (frame.type !== "FRAME" || frame.children.length !== 1 || frame.children[0].type !== "VECTOR" ||
        !Array.isArray(frame.fills) || frame.fills.some((paint) => paint.visible !== false) ||
        frame.strokes?.length || frame.effects?.length || frame.isMask) {
      throw new Error("SVG must reduce to one VECTOR in a plain frame. Simplify the file before retrying.");
    }
    translationOnly(frame);
    let source = frame.children[0];
    if (item.outlineStroke) {
      vectorGeometry(source, true);
      checkVectorPaint(source, true);
      source = create(() => source.outlineStroke());
    }
    const { box, paths } = vectorGeometry(source);
    checkVectorPaint(source);
    const network = vectorNetworkGeometry(source);
    const matches = sameVectorSize(box, before.box);
    if (!matches && item.bounds !== "intrinsic") {
      throw new Error("Tight SVG bounds differ from the target. Use bounds=intrinsic only to adopt the native size at the original x/y.");
    }
    const method = matches && sameDesignValue(before.paths, paths) ? "unchanged"
      : matches || item.outlineStroke ? "vectorPaths" : "setVectorNetworkAsync";
    Object.assign(plan, { box, paths, method, network });
    if (method === "unchanged") return;
    if (method === "setVectorNetworkAsync" && typeof node.setVectorNetworkAsync !== "function") {
      throw new Error("Figma cannot write this vector network.");
    }

    // Figma normalises vector coordinates. Prove this exact round trip on a
    // disposable VECTOR first, without cloning a real layer or resizing it.
    checkContext();
    const probe = create(() => figma.createVector());
    probe.vectorPaths = before.paths;
    probe.x = before.box.x;
    probe.y = before.box.y;
    verifyVectorGeometry(vectorGeometry(probe), before, before.box);
    await writeVectorGeometry(probe, plan);
    verifyVectorGeometry(vectorGeometry(probe), plan, before.box);
  } catch (error) {
    cause = error;
    throw error;
  } finally {
    for (const root of roots.reverse()) {
      try { if (!root.removed) root.remove(); } catch (_) { /* Verify each ID below even after an exception. */ }
    }
    for (const [id, entry] of observed) {
      try {
        if (entry.removed === true && await figma.getNodeByIdAsync(id) === null) continue;
      } catch (_) { /* Absence cannot be established. */ }
      uncertain.push(id);
    }
    if (uncertain.length) throw new Error("Temporary vector cleanup could not be verified. Inspect uncertainTemporaryNodeIds. " +
      (cause ? errorMessage(cause) : ""));
  }
}

async function replaceVectorShapes(input, verifyOwner) {
  requireDesignFields(input, ["pageId", "items", "fileKey"]);
  const { pageId, items, fileKey } = input;
  if (!designId(pageId) || !(fileKey === null || designId(fileKey, 300)) ||
      !Array.isArray(items) || !items.length || items.length > 12 || typeof verifyOwner !== "function") {
    throw new Error("Use a confirmed Design session, page and 1–12 vector targets.");
  }
  const ids = items.map((item) => item.nodeId);
  if (!ids.every((id) => designId(id)) || new Set(ids).size !== ids.length) throw new Error("Expected unique explicit vector IDs.");
  const generation = bridgeGeneration;
  let changedPage = false;
  const noteChange = () => { changedPage = true; };
  function checkContext() {
    if (changedPage || figma.editorType !== "figma" || figma.currentPage.id !== pageId ||
        (figma.fileKey ?? null) !== fileKey || bridgeGeneration !== generation) {
      throw new Error("The document, page or bridge connection changed. Inspect the original page before continuing.");
    }
  }
  const plans = [];
  const completed = [], uncertainTemporaryNodeIds = [];
  const result = { pageId, completed, uncertainTemporaryNodeIds };
  let nodeId = ids[0], phase = "preflight";
  function recheck(plan) {
    nodeId = plan.item.nodeId;
    checkContext();
    if (!sameDesignValue(replacementTarget(plan.node, plan.item, pageId), plan.before)) {
      throw new Error("Target content, parent or placement changed after preflight.");
    }
  }
  figma.on("currentpagechange", noteChange);
  try {
    checkContext();
    let total = 0;
    for (const item of items) {
      nodeId = item.nodeId;
      const fields = ["nodeId", "svg", "bounds", "outlineStroke"];
      if (item.expectedName !== undefined) fields.push("expectedName");
      requireDesignFields(item, fields);
      if (typeof item.svg !== "string" || typeof item.outlineStroke !== "boolean" || !["match", "intrinsic"].includes(item.bounds) ||
          (item.expectedName !== undefined && (typeof item.expectedName !== "string" || item.expectedName.length > 1000))) {
        throw new Error("Invalid vector replacement input.");
      }
      const bytes = utf8Length(item.svg);
      if (bytes > 2 * 1024 * 1024 || (total += bytes) > 24 * 1024 * 1024) throw new Error("SVG byte limit exceeded.");
      checkReplacementSvg(item);
    }
    for (const item of items) {
      nodeId = item.nodeId;
      const node = await figma.getNodeByIdAsync(nodeId);
      checkContext();
      plans.push({ item, node, before: replacementTarget(node, item, pageId) });
    }
    await verifyOwner();
    for (const plan of plans) recheck(plan);
    phase = "import";
    for (const plan of plans) {
      nodeId = plan.item.nodeId;
      checkContext();
      await prepareVectorShape(plan, checkContext, uncertainTemporaryNodeIds);
    }
    // No synthetic node may survive this barrier. Revalidate the entire list
    // after asynchronous staging, then each target immediately before its turn.
    for (const [index, plan] of plans.entries()) {
      const { item, node, before, method } = plan;
      phase = "preflight";
      nodeId = item.nodeId;
      await verifyOwner();
      if (index === 0) for (const candidate of plans) recheck(candidate);
      recheck(plan);
      let after = before;
      if (method !== "unchanged") {
        phase = "write";
        await writeVectorGeometry(node, plan);
        const actual = await figma.getNodeByIdAsync(nodeId);
        checkContext();
        after = replacementTarget(actual, item, pageId);
        verifyVectorGeometry(after, plan, before.box);
        if (!sameDesignValue(after.preserved, before.preserved)) {
          throw new Error("Identity, placement, constraints, paint or binding readback changed.");
        }
      }
      completed.push({ nodeId, name: before.preserved.name, outlined: item.outlineStroke, method, before: before.box, after: after.box });
    }
    return { ...result, ok: true, uncertainNodeIds: [], unattemptedNodeIds: [] };
  } catch (error) {
    // A setter can reject after changing the node. Do not reassign paints,
    // reconstruct overrides or replay any completed write.
    const uncertainNodeIds = phase === "write" ? [nodeId] : [];
    return { ...result, ok: false, failed: { nodeId, phase, error: errorMessage(error).slice(0, 500) || "Vector replacement failed." },
      uncertainNodeIds, unattemptedNodeIds: ids.slice(completed.length + uncertainNodeIds.length) };
  } finally {
    figma.off("currentpagechange", noteChange);
  }
}

// ---- Descriptions ----------------------------------------------------------

async function describeTarget(id) {
  if (id.startsWith("VariableID:")) {
    const variable = await figma.variables.getVariableByIdAsync(id);
    return variable ? { kind: "variable", target: variable } : null;
  }
  if (id.startsWith("S:")) {
    const style = await figma.getStyleByIdAsync(id);
    return style ? { kind: "style", target: style } : null;
  }
  const node = await figma.getNodeByIdAsync(id);
  return node ? { kind: "node", target: node } : null;
}

async function setDescription(input) {
  const fail = (message) => { throw new Error(`No descriptions were changed: ${message}`); };
  if (input.items.length === 0) fail("supply at least one item.");
  if (input.items.length > 100) fail("at most 100 items can be changed per call.");
  const seen = new Set();
  const plan = [];
  for (const item of input.items) {
    if (seen.has(item.id)) fail(`${item.id} appears more than once.`);
    seen.add(item.id);
    if (typeof item.description !== "string") fail(`${item.id} needs a description string.`);
    const found = await describeTarget(item.id);
    if (!found) fail(`${item.id} was not found.` + (/^(VariableID|S):/.test(item.id) ? "" : " " + conversionHint));
    if (found.kind === "node" && found.target.type !== "COMPONENT" && found.target.type !== "COMPONENT_SET") fail(`${found.target.name} (${item.id}) is ${found.target.type}; only components and component sets carry descriptions.`);
    plan.push({ ...found, id: item.id, description: item.description, descriptionMarkdown: item.descriptionMarkdown });
  }
  const applied = [];
  try {
    for (const entry of plan) {
      applied.push({ target: entry.target, description: entry.target.description, descriptionMarkdown: entry.target.descriptionMarkdown });
      entry.target.description = entry.description;
      if (entry.descriptionMarkdown !== undefined && "descriptionMarkdown" in entry.target) entry.target.descriptionMarkdown = entry.descriptionMarkdown;
    }
  } catch (error) {
    for (const previous of applied.reverse()) {
      try {
        previous.target.description = previous.description;
        if (previous.descriptionMarkdown !== undefined) previous.target.descriptionMarkdown = previous.descriptionMarkdown;
      } catch (_) {}
    }
    throw error;
  }
  return {
    mutatedNodeIds: plan.filter((entry) => entry.kind === "node").map((entry) => entry.id),
    updatedCount: plan.length,
    updated: plan.map((entry) => ({ id: entry.id, kind: entry.kind, name: entry.target.name, description: entry.description })),
  };
}

// ---- Pages -----------------------------------------------------------------

async function createPage(input) {
  const name = input.name.trim();
  if (!name) throw new Error("The page name is blank.");
  if (figma.root.children.some((page) => page.name === name)) throw new Error(`A page named "${name}" already exists. Use figma_navigate_to_page to open it.`);
  const page = figma.createPage();
  try {
    page.name = name;
    if (input.switchTo) {
      await figma.setCurrentPageAsync(page);
      figma.currentPage.selection = [];
    }
  } catch (error) {
    if (!page.removed) page.remove();
    throw error;
  }
  return { createdNodeIds: [page.id], page: { id: page.id, name: page.name, isCurrent: page.id === figma.currentPage.id }, switched: Boolean(input.switchTo) };
}

// ---- Layout ----------------------------------------------------------------

const layoutDirections = { horizontal: "HORIZONTAL", vertical: "VERTICAL", none: "NONE" };

function parentAutoLayout(node) {
  const parent = node.parent;
  return Boolean(parent && parent.type !== "PAGE" && parent.type !== "DOCUMENT" && parent.layoutMode && parent.layoutMode !== "NONE");
}

function paddingSides(input) {
  const sides = {};
  if (typeof input.padding === "number") for (const side of ["top", "right", "bottom", "left"]) sides[side] = input.padding;
  else if (input.padding && typeof input.padding === "object") for (const side of ["top", "right", "bottom", "left"]) if (input.padding[side] !== undefined) sides[side] = input.padding[side];
  for (const side of ["Top", "Right", "Bottom", "Left"]) if (input[`padding${side}`] !== undefined) sides[side.toLowerCase()] = input[`padding${side}`];
  return sides;
}

// Builds the ordered list of [property, value] writes for a node, or throws before anything is written.
function layoutPlan(node, input) {
  const has = (key) => input[key] !== undefined;
  const plan = [];
  const sides = paddingSides(input);
  const containerKeys = ["primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign", "itemSpacing", "counterAxisSpacing", "wrap", "strokesIncludedInLayout"];
  const containerRequested = has("direction") || Object.keys(sides).length > 0 || containerKeys.some(has);
  let layoutMode = node.layoutMode;
  if (has("direction")) {
    if (!compatibleAutoLayoutNode(node)) throw new Error(`Direction needs a frame, component, component set or instance; ${node.name} is ${node.type}.`);
    layoutMode = layoutDirections[input.direction];
    if (!layoutMode) throw new Error(`Unknown direction "${input.direction}".`);
    plan.push(["layoutMode", layoutMode]);
  }
  const needsAutoLayout = Object.keys(sides).length > 0 || containerKeys.some(has);
  if (needsAutoLayout) {
    if (!compatibleAutoLayoutNode(node)) throw new Error(`Container layout fields need a frame, component, component set or instance; ${node.name} is ${node.type}.`);
    if (!layoutMode || layoutMode === "NONE") throw new Error(`Container layout fields need auto-layout; set direction to horizontal or vertical (${node.name} currently has none).`);
  }
  if (has("wrap")) {
    if (layoutMode !== "HORIZONTAL") throw new Error("Wrapping needs a horizontal auto-layout.");
    plan.push(["layoutWrap", input.wrap ? "WRAP" : "NO_WRAP"]);
  }
  if (has("itemSpacing")) plan.push(["itemSpacing", input.itemSpacing]);
  if (has("counterAxisSpacing")) {
    const wrapping = has("wrap") ? input.wrap : node.layoutWrap === "WRAP";
    if (!wrapping) throw new Error("counterAxisSpacing needs wrap to be enabled.");
    plan.push(["counterAxisSpacing", input.counterAxisSpacing]);
  }
  for (const side of ["top", "right", "bottom", "left"]) if (sides[side] !== undefined) plan.push([`padding${side[0].toUpperCase()}${side.slice(1)}`, sides[side]]);
  if (has("primaryAxisAlign")) plan.push(["primaryAxisAlignItems", input.primaryAxisAlign]);
  if (has("counterAxisAlign")) {
    if (input.counterAxisAlign === "BASELINE" && layoutMode !== "HORIZONTAL") throw new Error("BASELINE counter-axis alignment needs a horizontal auto-layout.");
    plan.push(["counterAxisAlignItems", input.counterAxisAlign]);
  }
  if (has("strokesIncludedInLayout")) plan.push(["strokesIncludedInLayout", input.strokesIncludedInLayout]);

  const inAutoLayout = parentAutoLayout(node);
  const axisSizing = { layoutSizingHorizontal: undefined, layoutSizingVertical: undefined };
  const sizeAxis = (axis, value) => {
    if (!["FIXED", "HUG", "FILL"].includes(value)) throw new Error(`Unknown sizing "${value}".`);
    const horizontal = (axis === "primary") === (layoutMode === "HORIZONTAL");
    if (inAutoLayout) {
      const property = horizontal ? "layoutSizingHorizontal" : "layoutSizingVertical";
      axisSizing[property] = value;
      plan.push([property, value]);
    } else {
      if (value === "FILL") throw new Error("FILL sizing needs a parent that uses auto-layout.");
      plan.push([axis === "primary" ? "primaryAxisSizingMode" : "counterAxisSizingMode", value === "HUG" ? "AUTO" : "FIXED"]);
    }
  };
  if (has("primaryAxisSizing")) sizeAxis("primary", input.primaryAxisSizing);
  if (has("counterAxisSizing")) sizeAxis("counter", input.counterAxisSizing);

  for (const property of ["layoutSizingHorizontal", "layoutSizingVertical"]) {
    if (!has(property)) continue;
    if (axisSizing[property] !== undefined) throw new Error(`${property} conflicts with primaryAxisSizing/counterAxisSizing for the same axis; supply one.`);
    const value = input[property];
    if (value === "FILL" && !inAutoLayout) throw new Error("FILL sizing needs a parent that uses auto-layout.");
    if (value === "HUG" && node.type !== "TEXT" && !(compatibleAutoLayoutNode(node) && layoutMode && layoutMode !== "NONE")) throw new Error("HUG sizing needs a text layer or an auto-layout frame.");
    plan.push([property, value]);
  }
  for (const property of ["layoutPositioning", "layoutGrow", "layoutAlign"]) {
    if (!has(property)) continue;
    if (!inAutoLayout) throw new Error(`${property} needs the node to sit inside an auto-layout frame.`);
    plan.push([property, input[property]]);
  }
  if (plan.length === 0 && !containerRequested) throw new Error("Supply at least one layout field to change.");
  return plan;
}

function applyAssignments(node, plan) {
  const applied = [];
  try {
    for (const [property, value] of plan) {
      applied.push([property, node[property]]);
      node[property] = value;
    }
  } catch (error) {
    for (const [property, previous] of applied.reverse()) { try { node[property] = previous; } catch (_) {} }
    throw error;
  }
}

function layoutTargetNode(nodeId) {
  if (nodeId) return sceneNode(nodeId);
  if (figma.currentPage.selection.length !== 1) throw new Error("Select exactly one node, or provide its node ID.");
  return figma.currentPage.selection[0];
}

function setLayout(input) {
  const node = layoutTargetNode(input.nodeId);
  const plan = layoutPlan(node, input);
  let applied = false;
  try {
    applyAssignments(node, plan);
    applied = true;
    focus(node);
    return layoutResult(node, plan);
  } catch (error) {
    const failure = new Error(`${errorMessage(error)}. Inspect layout on ${node.id} before retrying.`);
    if (applied) failure.mutatedNodeIds = [node.id];
    else failure.uncertainNodeIds = [node.id];
    throw failure;
  }
}

function layoutResult(node, plan) {
  return {
    mutatedNodeIds: [node.id],
    changed: Object.fromEntries(plan.map(([property, value]) => [property, value])),
    node: serializeNode(node),
    layout: {
      layoutMode: node.layoutMode,
      itemSpacing: node.itemSpacing,
      padding: "paddingTop" in node ? { top: node.paddingTop, right: node.paddingRight, bottom: node.paddingBottom, left: node.paddingLeft } : undefined,
      primaryAxisSizingMode: node.primaryAxisSizingMode,
      counterAxisSizingMode: node.counterAxisSizingMode,
      primaryAxisAlignItems: node.primaryAxisAlignItems,
      counterAxisAlignItems: node.counterAxisAlignItems,
      layoutWrap: node.layoutWrap,
      layoutSizingHorizontal: node.layoutSizingHorizontal,
      layoutSizingVertical: node.layoutSizingVertical,
    },
  };
}

const extraFrameLayoutFields = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "primaryAxisSizing", "counterAxisSizing", "primaryAxisAlign", "counterAxisAlign"];

function extraFrameLayout(input) {
  const extras = {};
  for (const key of extraFrameLayoutFields) if (input[key] !== undefined) extras[key] = input[key];
  return extras;
}

// Fixed action surface; adding a new operation requires an explicit schema and
// reference mapping. This dispatches native handlers, never user-supplied code.
const orderedBatchActions = {
  moveResizeReparent: { fields: ["nodeId", "parentId"], outputs: () => 0 },
  duplicateNode: { fields: ["nodeId", "parentId"], outputs: () => 1 },
  bindVariables: { items: "bindings", fields: ["nodeId"], outputs: () => 0 },
  importSvgFiles: { fields: ["parentId"], outputs: (input) => input.files.length },
  setInstanceProperties: { items: "items", fields: ["nodeId"], outputs: () => 0 },
  createFrame: { fields: ["parentId"], outputs: () => 1 },
  renameNodes: { items: "renames", fields: ["nodeId"], outputs: () => 0 },
  setLayout: { fields: ["nodeId"], outputs: () => 0 },
  setConstraints: { fields: ["nodeId"], outputs: () => 0 },
  createComponents: { arrays: ["nodeIds"], outputs: (input) => input.nodeIds.length },
  combineAsVariants: { arrays: ["componentIds"], outputs: () => 1 },
  createComponentInstance: { fields: ["componentId", "parentId"], outputs: () => 1 },
};

function mapBatchNodeIds(spec, input, transform) {
  const next = { ...input };
  if (spec.items) {
    if (!Array.isArray(input[spec.items])) throw new Error("Batch step is missing its target list.");
    next[spec.items] = input[spec.items].map((item) => ({ ...item, nodeId: transform(item.nodeId, item) }));
  } else {
    for (const key of spec.fields ?? []) if (key in input) next[key] = transform(input[key], key);
    for (const key of spec.arrays ?? []) {
      if (!Array.isArray(input[key])) throw new Error("Batch step is missing its node list.");
      next[key] = input[key].map(transform);
    }
  }
  return next;
}

function acceptsBatchSource(action, fieldIndex, source) {
  // A duplicate keeps its source type. Its native type is checked at use.
  if (source === "duplicateNode") return true;
  if (["moveResizeReparent", "duplicateNode"].includes(action) && fieldIndex === 1) return ["createFrame", "createComponents"].includes(source);
  if (action === "importSvgFiles" || action === "createComponents") return source === "createFrame";
  if (action === "setInstanceProperties") return source === "createComponentInstance";
  if (action === "combineAsVariants") return source === "createComponents";
  if (action === "createComponentInstance" && fieldIndex === 0) return source === "createComponents" || source === "combineAsVariants";
  if (action === "createComponentInstance" || action === "createFrame") return source === "createFrame" || source === "createComponents";
  return true;
}

async function runBatch({ pageId, steps, extendedSources }, verifyOwner = async () => {}) {
  const page = figma.currentPage;
  const generation = bridgeGeneration;
  const checkInitialPage = () => {
    if (page.id !== pageId || figma.currentPage.id !== pageId || bridgeGeneration !== generation) {
      throw new Error("The Figma page or connection changed. Inspect the intended page before continuing.");
    }
  };
  checkInitialPage();
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 24) throw new Error("Batches require 1 to 24 ordered steps.");
  const metadata = steps.map((step) => step?.action === "importSvgFiles" && Array.isArray(step.input?.files)
    ? { ...step, input: { ...step.input, files: step.input.files.map(({ svg, ...file }) => file) } } : step);
  if (utf8Length(JSON.stringify(metadata)) > 65536) throw new Error("Step metadata exceeds 64 KiB. No steps ran.");
  const planned = new Map();
  const consumed = new Set();
  let importGroup;
  let editedImport = false;
  let writes = 0;
  for (const step of steps) {
    if (!step || !Object.prototype.hasOwnProperty.call(orderedBatchActions, step.action) || !step.input || typeof step.input !== "object" ||
      typeof step.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(step.id) || planned.has(step.id)) {
      throw new Error("Invalid batch action, arguments, or step ID; no steps ran.");
    }
    const spec = orderedBatchActions[step.action];
    if (step.input.index !== undefined && (!["moveResizeReparent", "duplicateNode", "createFrame", "createComponentInstance"].includes(step.action) ||
        !Number.isSafeInteger(step.input.index) || step.input.index < 0)) throw new Error("Invalid batch layer index. No steps ran.");
    if (["moveResizeReparent", "duplicateNode"].includes(step.action) && step.input.nodeId === undefined) throw new Error("An explicit target is required.");
    if (step.action === "bindVariables" && (!Array.isArray(step.input.bindings) || step.input.bindings.some((b) =>
        !b || !designId(b.variableId, 300) || !Object.prototype.hasOwnProperty.call(boundVariableTypes, b.field) ||
        (b.paintIndex !== undefined && (!Number.isInteger(b.paintIndex) || b.paintIndex < 0 || b.paintIndex > 20))))) {
      throw new Error("Invalid batch binding. No steps ran.");
    }
    const group = step.action === "createComponents" && step.input.nodeIds?.allFrom;
    if (step.action === "importSvgFiles") {
      const files = step.input.files;
      if (importGroup || !Array.isArray(files) || !files.length || files.length > 100 ||
          files.some((file) => !file?.name || !file.svg || file.parentId !== undefined || file.path !== undefined || file.sourcePath !== undefined)) {
        throw new Error("One checked group of 1 to 100 SVG files is allowed.");
      }
      importGroup = step.id;
    } else if (group) {
      if (group !== importGroup || editedImport || consumed.has(group) || Object.keys(step.input.nodeIds).length !== 1) throw new Error("Invalid or already converted import group.");
      consumed.add(group);
    } else {
      const list = spec.items || spec.arrays?.[0];
      const count = list ? step.input[list]?.length : 1;
      if (!count || count > 12) throw new Error("Limit each direct action to 1 to 12 targets.");
      writes += count + (step.action === "combineAsVariants" ? 1 : 0);
      if (writes > 48) throw new Error("Limit one batch to 48 direct writes.");
    }
    const count = group ? planned.get(group).count : spec.outputs(step.input);
    if (step.action === "createComponents" && ["names", "descriptions", "descriptionMarkdowns"].some((key) =>
        step.input[key] !== undefined && step.input[key].length !== count)) throw new Error("Component metadata must match the output count.");
    if (step.action === "createComponentInstance" && (step.input.componentKey !== undefined || step.input.componentId === undefined)) throw new Error("A batch instance requires a local component or set ID.");
    if (step.action === "setLayout" && step.input.nodeId === undefined) throw new Error("A batch layout action requires an explicit node ID.");
    if (step.action === "setConstraints") validateConstraintsInput(step.input, true);
    if (step.action === "renameNodes" && (!Array.isArray(step.input.renames) || step.input.renames.some((item) => typeof item?.expectedName !== "string"))) {
      throw new Error("Each batch rename requires expectedName.");
    }
    const targets = new Set();
    if (!group) mapBatchNodeIds(spec, step.input, (reference, field) => {
      const invalid = () => { throw new Error(`Invalid reference in batch step "${step.id}"; no steps ran.`); };
      let key;
      if (typeof reference === "string") {
        if (!reference.trim() || reference !== reference.trim()) invalid();
        key = "id:" + reference;
      } else {
        const source = planned.get(reference?.from);
        if (source?.action === "importSvgFiles") editedImport = true;
        const index = reference?.index === undefined ? 0 : reference.index;
        if (!source || consumed.has(reference.from) || Object.keys(reference).some((k) => k !== "from" && k !== "index") ||
          !Number.isInteger(index) || index < 0 || index >= source.count ||
          !acceptsBatchSource(step.action, targets.size, source.action)) invalid();
        if (step.action === "setConstraints" && source.topLevel) throw new Error("Top-level layers need a containing frame for constraints. No steps ran.");
        key = `step:${reference.from}:${index}`;
      }
      if (step.action === "bindVariables") key = JSON.stringify([key, field.field, ["fills", "strokes"].includes(field.field) ? field.paintIndex ?? 0 : 0]);
      if (targets.has(key)) throw new Error("A batch action cannot repeat the same target.");
      targets.add(key);
      return reference;
    });
    if (step.action === "moveResizeReparent" && step.input.parentId && step.input.nodeId?.from) {
      const original = planned.get(step.input.nodeId.from);
      if (original && original.count === 1) original.topLevel = step.input.parentId === pageId;
    }
    const topLevel = step.input.parentId === pageId ||
      (["createFrame", "createComponentInstance", "importSvgFiles"].includes(step.action) && !step.input.parentId);
    planned.set(step.id, { action: step.action, count, group, topLevel });
  }

  let pageChanged = false;
  const notePageChange = () => { pageChanged = true; };
  figma.on?.("currentpagechange", notePageChange);
  const checkContext = () => {
    checkInitialPage();
    if (pageChanged) throw new Error("The Figma page changed during the batch. Inspect completed steps before retrying.");
  };
  const resultsByStep = new Map();
  let imported;
  const completed = [];
  const nodeIds = (ids) => Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  try {
    for (const [index, step] of steps.entries()) {
      let attempted = false;
      let input;
      try {
        await verifyOwner();
        checkContext();
        const spec = orderedBatchActions[step.action];
        const group = planned.get(step.id).group;
        input = group ? { ...step.input, nodeIds: resultsByStep.get(group) } : mapBatchNodeIds(spec, step.input, (value, field) => {
          const id = value === undefined || typeof value === "string" ? value : resultsByStep.get(value.from)?.[value.index ?? 0];
          if (value !== undefined && !id) throw new Error("Previous step did not return the referenced node.");
          // These handlers do their own exact lookup and page ancestry check.
          if (id && step.action !== "setInstanceProperties" && step.action !== "setConstraints" &&
              !(field === "componentId" && step.action === "createComponentInstance" && extendedSources) &&
              !(field === "parentId" && id === pageId && ["moveResizeReparent", "duplicateNode", "createFrame", "createComponentInstance"].includes(step.action))) sceneNode(id);
          return id;
        });
        attempted = true;
        const recheck = async () => {
          await verifyOwner();
          checkContext();
        };
        let result;
        if (step.action === "importSvgFiles") {
          result = importSvgFiles(input, true);
          imported = result.imported;
        } else if (group) {
          result = await createComponents(input, imported);
        } else if (step.action === "setInstanceProperties") {
          result = await setInstanceProperties(input, recheck, checkContext, extendedSources);
        } else if (step.action === "createComponentInstance") {
          result = await createComponentInstance(input, recheck, extendedSources);
        } else if (step.action === "bindVariables") {
          result = await bindVariables(input, recheck);
        } else {
          result = await execute(step.action, input, undefined, recheck);
        }
        const createdNodeIds = nodeIds(result?.createdNodeIds);
        if (result?.ok === false || createdNodeIds.length !== planned.get(step.id).count || new Set(createdNodeIds).size !== createdNodeIds.length) {
          const failure = new Error(result?.error || "Figma did not return all expected node IDs.");
          failure.createdNodeIds = [...new Set(createdNodeIds)];
          failure.mutatedNodeIds = nodeIds(result?.mutatedNodeIds);
          throw failure;
        }
        resultsByStep.set(step.id, createdNodeIds);
        completed.push({ id: step.id, action: step.action, createdNodeIds, mutatedNodeIds: nodeIds(result?.mutatedNodeIds),
          ...(result.warning ? { warning: result.warning } : {}),
          ...(step.action === "setConstraints" ? { nodeId: result.nodeId, previous: result.previous, value: result.value } : {}),
          ...(result.verifiedCount !== undefined ? { verifiedCount: result.verifiedCount } : {}) });
      } catch (error) {
        return {
          ok: false, pageId, completed,
          failed: {
            id: step.id, action: step.action, error: errorMessage(error),
            ...(error.warning ? { warning: error.warning } : {}),
            mayHaveChangedCanvas: step.action === "setConstraints" ? Boolean(error?.uncertainNodeIds?.length) : attempted && !error.beforeWrite,
            createdNodeIds: nodeIds(error?.createdNodeIds), mutatedNodeIds: nodeIds(error?.mutatedNodeIds),
            uncertainNodeIds: nodeIds(error?.uncertainNodeIds ??
              (attempted && !error.beforeWrite && step.action === "moveResizeReparent" ? [input.nodeId] : [])),
          },
          unattempted: steps.slice(index + 1).map(({ id, action }) => ({ id, action })),
          recovery: "Completed edits remain. Read the target page and inspect the failed step before retrying.",
        };
      }
    }
    return { ok: true, pageId, completed, unattempted: [] };
  } finally {
    figma.off?.("currentpagechange", notePageChange);
  }
}

async function execute(name, input, reportProgress = async () => {}, checkContext) {
  if (name === "runBatch") return runBatch(input, checkContext);
  if (name === "replaceVectorShapes") return replaceVectorShapes(input, checkContext);
  if (name === "getSelection") {
    return { page: { id: figma.currentPage.id, name: figma.currentPage.name }, selection: figma.currentPage.selection.map(serializeNode) };
  }

  if (name === "listPages") {
    return figma.root.children.map((page) => ({ id: page.id, name: page.name, isCurrent: page.id === figma.currentPage.id }));
  }

  if (name === "navigateToPage") {
    const page = figma.root.children.find((candidate) => candidate.id === input.pageId || candidate.name === input.pageName);
    if (!page) throw new Error("No page with that ID or exact name exists in this file.");
    await figma.setCurrentPageAsync(page);
    figma.currentPage.selection = [];
    return { page: { id: page.id, name: page.name } };
  }

  if (name === "queryPageNodes") return queryPageNodes(input);

  if (name === "readComponentProperties") {
    requireDesignFields(input, ["nodeId"]);
    const pageId = figma.currentPage.id;
    const node = await figma.getNodeByIdAsync(input.nodeId);
    checkDesignNode(node, input.nodeId, pageId);
    if (!["COMPONENT", "COMPONENT_SET"].includes(node.type)) throw new Error("Supply a component or component set ID.");
    const owner = propertyOwner(node);
    return boundedRead({ pageId, nodeId: node.id, ownerId: owner.id, componentPropertyDefinitions: owner.componentPropertyDefinitions ?? {} });
  }

  if (name === "inspectCanvasLayout") return canvasLayout(input);

  if (name === "listArtboards") {
    const artboards = [];
    for (const child of figma.currentPage.children) {
      if (["FRAME", "COMPONENT", "INSTANCE"].includes(child.type)) artboards.push(child);
      if (child.type === "SECTION") {
        for (const sectionChild of child.children) {
          if (["FRAME", "COMPONENT", "INSTANCE"].includes(sectionChild.type)) artboards.push(sectionChild);
        }
      }
    }
    const ordered = orderedByPosition(artboards);
    return {
      page: { id: figma.currentPage.id, name: figma.currentPage.name },
      count: ordered.length,
      artboards: ordered.map((node, index) => ({
        index,
        id: node.id,
        name: node.name,
        type: node.type,
        bounds: node.absoluteBoundingBox,
        parent: node.parent?.type === "SECTION" ? { id: node.parent.id, name: node.parent.name, type: node.parent.type } : null,
        childCount: "children" in node ? node.children.length : 0,
      })),
    };
  }

  if (name === "readFrameContent") {
    const root = sceneNode(input.nodeId);
    return input.detail === "full" ? textContent(root) : compactCopy(root, input.includeHidden);
  }

  if (name === "readCopy") {
    const frames = input.nodeIds.map((id) => compactCopy(sceneNode(id), input.includeHidden));
    return {
      page: { id: figma.currentPage.id, name: figma.currentPage.name },
      includeHidden: input.includeHidden === true,
      frameCount: frames.length,
      excludedHiddenTextCount: frames.reduce((count, frame) => count + frame.excludedHiddenTextCount, 0),
      frames,
      copy: frames.map((frame) => frame.copy).join("\n\n"),
    };
  }

  if (name === "readSpreadContent") {
    const frames = input.nodeIds.map((id) => input.detail === "full" ? textContent(sceneNode(id)) : compactCopy(sceneNode(id), input.includeHidden));
    return {
      page: { id: figma.currentPage.id, name: figma.currentPage.name },
      frameCount: frames.length,
      frames,
      copy: frames.map((frame) => frame.copy).join("\n\n"),
      ...(input.detail === "full" ? { allCopy: frames.map((frame) => frame.allCopy).join("\n\n") } : {}),
    };
  }

  if (name === "prepareReviewData") {
    const roots = input.nodeIds.map((id) => sceneNode(id));
    const frames = roots.map((root) => input.detail === "full" ? textContent(root) : compactCopy(root, false));
    const content = roots.length === 1 ? frames[0] : {
      page: { id: figma.currentPage.id, name: figma.currentPage.name },
      frameCount: frames.length,
      frames,
      copy: frames.map((frame) => frame.copy).join("\n\n"),
      ...(input.detail === "full" ? { allCopy: frames.map((frame) => frame.allCopy).join("\n\n") } : {}),
    };
    const overflowAudits = [];
    if (input.auditOverflow) {
      for (const root of roots) {
        const audit = await auditTextOverflow(root, { includeHidden: false });
        overflowAudits.push(input.detail === "full" ? audit : auditSummary(audit));
      }
    }
    return { content, overflowAudits };
  }

  if (name === "auditTextOverflow") {
    const audit = await auditTextOverflow(sceneNode(input.nodeId), { includeHidden: input.includeHidden });
    return input.detail === "full" ? audit : auditSummary(audit);
  }

  if (name === "applyCopyUpdates") return applyCopyUpdates(input);

  if (name === "exportFramePng") {
    const node = sceneNode(input.nodeId);
    const image = await screenshotNode(node, input);
    return { ...image, nodeName: node.name };
  }

  if (name === "screenshot") {
    return input.target === "page" ? screenshotPage(input) : screenshotNode(sceneNode(input.nodeId), input);
  }

  if (name === "setSelection") {
    const nodes = input.nodeIds.map((id) => sceneNode(id));
    figma.currentPage.selection = nodes;
    if (nodes.length > 0) figma.viewport.scrollAndZoomIntoView(nodes);
    return { page: { id: figma.currentPage.id, name: figma.currentPage.name }, selection: nodes.map(serializeNode) };
  }

  if (name === "renameNodes") return renameNodes(input);

  if (name === "moveResizeReparent") {
    const node = sceneNode(input.nodeId);
    let place = input.parentId || input.index !== undefined ? planPlacement(input, { source: node }) : null;
    const main = leavingMain(node, input.parentId);
    let warning;
    if (main) {
      const originalParent = node.parent;
      warning = await instanceRisk([main], moveRisk);
      requireRiskAcceptance(warning, input);
      if (checkContext) await checkContext();
      if (node.removed || !belongsToCurrentPage(node) || node.parent !== originalParent || leavingMain(node, input.parentId) !== main) {
        throw new Error("Move target changed during instance lookup.");
      }
      place = planPlacement(input, { source: node });
    }
    if (input.width !== undefined || input.height !== undefined) {
      if (!("resize" in node)) throw new Error("The target node cannot be resized.");
    }
    place?.(node);
    const imageResizeAdjustments = [];
    if (input.width !== undefined || input.height !== undefined) {
      const nextWidth = input.width ?? node.width;
      const nextHeight = input.height ?? node.height;
      // Compare relative proportions so very narrow/tall images use the same tolerance.
      const aspectChanged = aspectRatioChanged(node.width, node.height, nextWidth, nextHeight);
      const fills = "fills" in node && node.fills !== figma.mixed ? node.fills : null;
      const resetCropFills = aspectChanged && fills?.some((paint) => paint.type === "IMAGE" && paint.scaleMode === "CROP");
      const originalFills = resetCropFills ? cloneValue(fills) : null;

      if (resetCropFills) {
        const safeFills = cloneValue(fills);
        for (let index = 0; index < safeFills.length; index += 1) {
          const paint = safeFills[index];
          if (paint.type !== "IMAGE" || paint.scaleMode !== "CROP") continue;
          safeFills[index] = { ...paint, scaleMode: "FILL" };
          delete safeFills[index].imageTransform;
          imageResizeAdjustments.push({ fillIndex: index, from: "CROP", to: "FILL", reason: "aspect-ratio-changed" });
        }
        await node.setFillsAsync(safeFills);
        if (checkContext) {
          await checkContext();
          if (!belongsToCurrentPage(node)) throw new Error("Resize target left the confirmed page after crop adjustment.");
        }
      }

      try {
        node.resize(nextWidth, nextHeight);
      } catch (error) {
        if (originalFills) {
          try { await node.setFillsAsync(originalFills); }
          catch (_) { throw new Error(`Resize failed, and the original crop fill on node ${node.id} could not be restored. Inspect the node before retrying.`); }
        }
        throw error;
      }
    }
    if (input.x !== undefined) node.x = input.x;
    if (input.y !== undefined) node.y = input.y;
    focus(node);
    return { mutatedNodeIds: [node.id], node: serializeNode(node), imageResizeAdjustments, ...(warning ? { warning } : {}) };
  }

  if (name === "readText") {
    const node = sceneNode(input.nodeId);
    if (node.type !== "TEXT") throw new Error("The target node is not text.");
    return {
      ...serializeNode(node),
      text: node.characters,
      segments: node.getStyledTextSegments(["fontName", "fontSize", "textCase", "fills"]).map((segment) => ({
        start: segment.start,
        end: segment.end,
        characters: segment.characters,
        fontName: mixedValue(segment.fontName),
        fontSize: mixedValue(segment.fontSize),
        textCase: mixedValue(segment.textCase),
      })),
    };
  }

  if (name === "updateText") {
    const result = await applyTextUpdates([{ nodeId: input.nodeId, text: input.text, expectedText: input.expectedText }]);
    const node = textNodeById(input.nodeId);
    focus(node);
    return { ...result, node: serializeNode(node), text: node.characters };
  }

  if (name === "setTextFrame") return setTextFrame(input);

  if (name === "setTextCase") return setTextCase(input);

  if (name === "splitTextBlock") return splitTextBlock(input);

  if (name === "archiveNodes") return archiveNodes(input);

  if (name === "composeFrame") return composeFrame(input, reportProgress);

  if (name === "copyStyleFromNode") return copyStyleFromNode(input);

  if (name === "listPageTokens") return listPageTokens(input);

  if (name === "listDesignSystemAssets") return listDesignSystemAssets(input);

  if (name === "createComponentInstance") return createComponentInstance(input, checkContext);

  if (name === "applyDesignStyle") return applyDesignStyle(input);

  if (name === "copyImageFill") return copyImageFill(input);

  if (name === "placeLocalImage") return placeLocalImage(input);

  if (name === "deleteNode") {
    const node = sceneNode(input.nodeId);
    const deleted = serializeNode(node);
    node.remove();
    return { deletedNodeIds: [deleted.id], deleted };
  }

  if (name === "duplicateNode") {
    const node = sceneNode(input.nodeId);
    if (!("clone" in node)) throw new Error("The target node cannot be duplicated.");
    const place = planPlacement(input, { source: node, copy: true });
    const links = variantLinks(node, input.parentId);
    const duplicate = node.clone();
    try {
      duplicate.name = input.name ?? `${node.name} copy`;
      if (input.parentId || input.index !== undefined || links.length) place(duplicate);
      restoreVariantLinks(duplicate, links);
      if (input.x !== undefined || input.y !== undefined || input.parentId) {
        // Placed in a chosen parent or at chosen coordinates: x/y are in the parent's space and the offset is not applied.
        if (input.x !== undefined) duplicate.x = input.x;
        if (input.y !== undefined) duplicate.y = input.y;
      } else {
        duplicate.x += input.offsetX;
        duplicate.y += input.offsetY;
      }
    } catch (error) {
      removeFailedCreation(duplicate, error);
    }
    focus(duplicate);
    return { sourceNodeId: node.id, createdNodeIds: [duplicate.id], node: serializeNode(duplicate) };
  }

  if (name === "createSection") {
    const node = figma.createSection();
    try {
      node.name = input.name;
      node.resize(input.width, input.height);
      node.x = input.x;
      node.y = input.y;
      if (input.fillColor !== undefined) node.fills = [solidPaint(input.fillColor, input.fillOpacity ?? 1)];
      if (input.opacity !== undefined) node.opacity = input.opacity;
      const bounds = layoutBounds(node);
      if (!bounds) throw new Error("The new section has no readable canvas bounds.");
      const placement = siblingCollisionReport(bounds, figma.currentPage, [node.id], false, 250);
      if ((input.collisionPolicy ?? "reject") === "reject" && !placement.clear) {
        throw new Error(`The new section would overlap ${placement.overlapCount} existing top-level node${placement.overlapCount === 1 ? "" : "s"}. Inspect canvas layout or choose collisionPolicy=report only when the overlap is intentional.`);
      }
      focus(node);
      return { createdNodeIds: [node.id], section: serializeNode(node), placement };
    } catch (error) {
      return removeFailedCreation(node, error);
    }
  }

  if (name === "createFrame") {
    const place = planPlacement(input);
    const node = figma.createFrame();
    try {
      node.name = input.name;
      node.resize(input.width, input.height);
      place(node);
      node.x = input.x;
      node.y = input.y;
      await applyVisualStyle(node, input);
      if (checkContext) await checkContext();
      applyAutoLayout(node, { direction: input.layout, itemSpacing: input.itemSpacing, padding: input.padding, ...extraFrameLayout(input) });
      focus(node);
      return { createdNodeIds: [node.id], node: serializeNode(node) };
    } catch (error) {
      return removeFailedCreation(node, error);
    }
  }

  if (name === "createText") {
    let node;
    try {
      node = await createStyledText(input);
      focus(node);
      return { createdNodeIds: [node.id], node: serializeNode(node) };
    } catch (error) {
      if (node && !node.removed) node.remove();
      throw error;
    }
  }

  if (name === "createRectangle" || name === "createEllipse") {
    const place = planPlacement(input);
    const node = name === "createRectangle" ? figma.createRectangle() : figma.createEllipse();
    try {
      node.name = input.name;
      node.resize(input.width, input.height);
      place(node);
      node.x = input.x;
      node.y = input.y;
      await applyVisualStyle(node, input);
      focus(node);
      return { createdNodeIds: [node.id], node: serializeNode(node) };
    } catch (error) {
      return removeFailedCreation(node, error);
    }
  }

  if (name === "importSvg") {
    const place = planPlacement(input);
    const node = figma.createNodeFromSvg(input.svg);
    try {
      node.name = input.name;
      place(node);
      resizeSvg(node, input);
      node.x = input.x;
      node.y = input.y;
      if (input.opacity !== undefined) node.opacity = input.opacity;
      focus(node);
      return { createdNodeIds: [node.id], node: serializeNode(node) };
    } catch (error) {
      return removeFailedCreation(node, error);
    }
  }

  if (name === "styleNode") {
    const node = sceneNode(input.nodeId);
    await applyVisualStyle(node, input);
    focus(node);
    return { mutatedNodeIds: [node.id], node: serializeNode(node) };
  }

  if (name === "createColorTokens") {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    let collection = collections.find((candidate) => candidate.name === input.collectionName);
    const createdCollection = !collection;
    if (!collection) {
      collection = figma.variables.createVariableCollection(input.collectionName);
      collection.renameMode(collection.defaultModeId, input.modeName);
    }

    const existingVariables = await Promise.all(collection.variableIds.map((id) => figma.variables.getVariableByIdAsync(id)));
    const variablesByName = new Map(existingVariables.filter(Boolean).map((variable) => [variable.name, variable]));
    for (const color of input.colors) {
      const existing = variablesByName.get(color.name);
      if (existing && existing.resolvedType !== "COLOR") {
        throw new Error(`A non-colour variable named "${color.name}" already exists in ${input.collectionName}.`);
      }
    }
    const variableIds = [];
    for (const color of input.colors) {
      let variable = variablesByName.get(color.name);
      if (!variable) variable = figma.variables.createVariable(color.name, collection, "COLOR");
      variable.scopes = ["FRAME_FILL", "SHAPE_FILL", "TEXT_FILL", "STROKE_COLOR"];
      variable.setValueForMode(collection.defaultModeId, hexToColor(color.value));
      variablesByName.set(variable.name, variable);
      variableIds.push({ id: variable.id, name: variable.name, value: color.value });
    }

    return {
      collection: { id: collection.id, name: collection.name, modeName: collection.modes.find((mode) => mode.modeId === collection.defaultModeId)?.name },
      createdCollection,
      colors: variableIds,
    };
  }

  if (name === "listFonts") {
    const query = input.query?.toLowerCase();
    const fontMap = new Map();
    for (const font of await figma.listAvailableFontsAsync()) {
      if (query && !font.fontName.family.toLowerCase().includes(query)) continue;
      const styles = fontMap.get(font.fontName.family) ?? [];
      styles.push(font.fontName.style);
      fontMap.set(font.fontName.family, styles);
    }
    return [...fontMap.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, input.limit)
      .map(([family, styles]) => ({ family, styles }));
  }

  if (name === "createVariables") return createVariables(input);
  if (name === "setVariableMode") return setVariableMode(input);
  if (name === "setInstanceExposure") return setInstanceExposure(input);
  if (name === "addVariantInteractions") return addVariantInteractions(input);
  if (name === "bindVariables") return bindVariables(input);
  if (name === "createTextStyles") return createTextStyles(input);
  if (name === "createEffectStyles") return createEffectStyles(input);
  if (name === "createPaintStyles") return createPaintStyles(input);
  if (name === "applyStyles") return applyStyles(input);
  if (name === "createComponents") return createComponents(input);
  if (name === "previewStructure") return previewStructure(input);
  if (name === "combineAsVariants") return combineAsVariants(input, checkContext);
  if (name === "componentProperties") return componentProperties(input);
  if (name === "createPage") return createPage(input);
  if (name === "setLayout") return setLayout(input);
  if (name === "setConstraints") return setConstraints(input, checkContext);
  if (name === "setDescription") return setDescription(input);
  if (name === "importSvgFiles") return importSvgFiles(input);
  if (name === "setInstanceProperties") return setInstanceProperties(input);
  if (name === "unbindVariables") return unbindVariables(input);
  if (name === "getComponentKeys") return getComponentKeys(input);

  if (name === "setAutoLayout") {
    const node = autoLayoutNode(input.nodeId);
    if (!node) throw new Error("The target is not a frame, component, component set, or instance on the current page.");
    applyAutoLayout(node, input);
    focus(node);
    return { mutatedNodeIds: [node.id], node: serializeNode(node), layoutMode: node.layoutMode, itemSpacing: node.itemSpacing };
  }

  throw new Error(`Unsupported command: ${name}`);
}

figma.on?.("currentpagechange", updatePanelContext);
figma.ui.onmessage = async (message) => {
  if (message?.type === "start" && !panelChannel &&
      typeof message.panelChannel === "string" && /^[a-f0-9]{32}$/.test(message.panelChannel)) {
    panelChannel = message.panelChannel;
    startBridge();
  }
  if (message?.type === "resize" && panelChannel && message.panelChannel === panelChannel && [250, 600].includes(message.height)) figma.ui.resize(380, message.height);
};

figma.showUI(__html__, { width: 380, height: 250, title: "Local MCP Bridge" });
