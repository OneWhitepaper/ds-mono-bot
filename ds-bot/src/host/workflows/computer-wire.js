// Adapted from OpenMausBot server/saved-steps/driver-wire.ts at f146eefbcc51e51c776625180c288b33c8b84a3f.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
const MAX_ELEMENTS = 1500;
const ROOT_ROLES = /* @__PURE__ */ new Set(["AXWindow", "AXApplication"]);
const isRec = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function pick(source, keys, types) {
  const out = {};
  for (const key of keys) if (typeof source[key] === types[key]) out[key] = source[key];
  return out;
}
const ELEMENT_TYPES = { element_index: "number", element_token: "string", role: "string", label: "string", parent_index: "number", depth: "number" };
const APP_TYPES = { pid: "number", name: "string", bundle_id: "string", running: "boolean" };
const WINDOW_TYPES = { window_id: "number", pid: "number", title: "string", app_name: "string" };
const TOP_TYPES = { pid: "number", window_id: "number", bundle_id: "string", name: "string", app_name: "string", window_title: "string" };
function slimList(value, types, required, max = Infinity, mark) {
  if (!Array.isArray(value)) return void 0;
  const items = [];
  for (const item of value) {
    if (items.length >= max) break;
    if (!isRec(item)) continue;
    const slim = pick(item, Object.keys(types), types);
    mark?.(item, slim);
    if (required.every((key) => key in slim)) items.push(slim);
  }
  return items;
}
const markValueRead = (raw, slim) => {
  if (typeof raw.value === "string") slim.value_read = true;
};
const markBounds = (raw, slim) => {
  const bounds = raw.bounds;
  if (!isRec(bounds)) return;
  const box = pick(bounds, ["x", "y", "width", "height"], { x: "number", y: "number", width: "number", height: "number" });
  if (Object.keys(box).length === 4 && Object.values(box).every((value) => Number.isFinite(value))) slim.bounds = box;
};
const COUNTS = ["element_count", "total_element_count", "returned_element_count", "filtered_element_count"];
const hasText = (value) => typeof value === "string" && value.trim() !== "";
const countFits = (count, returned) => count === void 0 || count === null || typeof count === "number" && count <= returned;
const MARKDOWN_ROW = /^\s*- \[(\d+)\] (.+)$/;
const LABELLED_ROW = /^(.+?) ("(?:[^"\\]|\\.)*")(?: |$)/;
function markdownRow(index, rest, snapshot) {
  const labelled = LABELLED_ROW.exec(rest);
  let label;
  try {
    label = labelled ? JSON.parse(labelled[2]) : void 0;
  } catch {
    return null;
  }
  const role = (labelled ? labelled[1] : rest.split(/ [[(]/, 1)[0]).trim();
  return role ? { element_index: index, element_token: `${snapshot}:${index}`, role, ...typeof label === "string" ? { label } : {}, depth: 0 } : null;
}
function treeElements(state) {
  if (Array.isArray(state.elements)) return state.elements;
  const snapshot = state.snapshot_id;
  if (typeof state.tree_markdown !== "string" || typeof snapshot !== "string" || state.since_status !== void 0) return void 0;
  const rows = [];
  for (const line of state.tree_markdown.split("\n")) {
    const found = MARKDOWN_ROW.exec(line);
    if (!found) continue;
    const row = markdownRow(Number(found[1]), found[2], snapshot);
    if (!row) return void 0;
    rows.push(row);
  }
  return rows;
}
function wholeTree(state) {
  const returned = treeElements(state)?.length ?? 0;
  return state.elements_complete === true && state.truncated !== true && !hasText(state.truncation_reason) && COUNTS.every((key) => countFits(state[key], returned));
}
const treeDegraded = (state) => state.degraded === true || hasText(state.degraded_reason);
function slimStructured(raw) {
  const out = pick(raw, Object.keys(TOP_TYPES), TOP_TYPES);
  const tree = treeElements(raw);
  const elements = slimList(tree, ELEMENT_TYPES, ["element_index", "role", "depth"], MAX_ELEMENTS, markValueRead);
  const apps = slimList(raw.apps, APP_TYPES, ["pid", "name"]);
  const windows = slimList(raw.windows, WINDOW_TYPES, ["window_id", "title"], Infinity, markBounds);
  if (elements) out.elements = elements;
  if (elements && elements.length === tree.length && wholeTree(raw) && !treeDegraded(raw)) out.elements_complete = true;
  if (apps) out.apps = apps;
  if (windows) out.windows = windows;
  if (isRec(raw.refusal)) {
    const refusal = pick(raw.refusal, ["code", "message"], { code: "string", message: "string" });
    out.refusal = refusal;
  }
  return out;
}
function slimResponse(frame) {
  if (!isRec(frame)) return { isError: true, rpcError: true };
  if (frame.error !== void 0) return { isError: true, rpcError: true };
  const result = isRec(frame.result) ? frame.result : {};
  const slim = { isError: result.isError === true };
  if (isRec(result.structuredContent)) slim.structured = slimStructured(result.structuredContent);
  return slim;
}
function elementPath(elements, element) {
  if (elements.every((candidate) => candidate.parent_index === void 0)) return [];
  const byIndex = new Map(elements.map((candidate) => [candidate.element_index, candidate]));
  const chain = [];
  const seen = /* @__PURE__ */ new Set([element.element_index]);
  let node = element;
  while (node.parent_index !== void 0) {
    const parent = byIndex.get(node.parent_index);
    if (!parent || seen.has(parent.element_index)) return null;
    seen.add(parent.element_index);
    if (!ROOT_ROLES.has(parent.role)) chain.push(`${parent.role}:${parent.label ?? ""}`);
    node = parent;
  }
  return node.depth > 0 ? null : chain.reverse();
}
export {
  MAX_ELEMENTS,
  elementPath,
  slimResponse,
  treeDegraded,
  treeElements,
  wholeTree
};
