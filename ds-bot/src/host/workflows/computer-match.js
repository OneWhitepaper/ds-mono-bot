// Adapted from OpenMausBot server/saved-steps/resolve.ts at f146eefbcc51e51c776625180c288b33c8b84a3f.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
import { elementPath } from "./computer-wire.js";
const APP = { required: { pid: "number", name: "string" }, optional: { bundle_id: "string", running: "boolean" } };
const WINDOW = { required: { window_id: "number", pid: "number", title: "string" }, optional: {}, id: "window_id" };
const ELEMENT = {
  required: { element_index: "number", role: "string", depth: "number" },
  optional: { element_token: "string", label: "string", parent_index: "number" },
  id: "element_index"
};
const NONE = { ok: false, reason: "none" };
const AMBIGUOUS = { ok: false, reason: "ambiguous" };
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function readEntry(item, shape) {
  if (!isRecord(item)) return null;
  const entry = {};
  for (const [key, kind] of Object.entries(shape.required)) {
    if (typeof item[key] !== kind) return null;
    entry[key] = item[key];
  }
  for (const [key, kind] of Object.entries(shape.optional)) {
    const value = item[key];
    if (value === void 0 || value === null) continue;
    if (typeof value !== kind) return null;
    entry[key] = value;
  }
  return entry;
}
function readList(value, shape) {
  if (!Array.isArray(value)) return null;
  const entries = [];
  const ids = /* @__PURE__ */ new Set();
  for (const item of value) {
    const entry = readEntry(item, shape);
    if (entry === null) return null;
    if (shape.id !== void 0) {
      if (ids.has(entry[shape.id])) return null;
      ids.add(entry[shape.id]);
    }
    entries.push(entry);
  }
  return entries;
}
function only(candidates) {
  const [first, ...rest] = candidates;
  if (first === void 0) return NONE;
  return rest.length ? AMBIGUOUS : { ok: true, value: first };
}
function matchApp(apps, app) {
  const list = readList(apps, APP);
  const sameApp = app.bundleId ? (live) => live.bundle_id === app.bundleId : app.name ? (live) => live.name === app.name : null;
  if (!list || !sameApp) return NONE;
  return only(list.filter((live) => live.pid > 0 && live.running !== false && sameApp(live)).map((live) => live.pid));
}
function matchWindow(windows, pid, window) {
  const list = readList(windows, WINDOW);
  if (!list) return NONE;
  return only(list.filter((live) => live.pid === pid && live.title === window.title).map((live) => live.window_id));
}
const samePath = (path, saved) => path.length === saved.length && path.every((part, index) => part === saved[index]);
function matchElement(elements, element) {
  const list = readList(elements, ELEMENT);
  if (!list) return NONE;
  const candidates = list.filter((live) => live.role === element.role && live.label === element.label).map((live) => ({ live, path: elementPath(list, live) })).filter(({ path }) => path === null || samePath(path, element.path));
  const match = only(candidates);
  if (!match.ok) return match;
  return match.value.path === null ? NONE : { ok: true, value: match.value.live };
}
export {
  matchApp,
  matchElement,
  matchWindow
};
