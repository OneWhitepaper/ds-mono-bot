// Adapted from OpenMausBot shared/skill-burger/computer.ts at f146eefbcc51e51c776625180c288b33c8b84a3f.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
const LABEL_MAX = 120;
const QUOTED_MAX = 40;
const MAC_KEYS = { cmd: "\u2318", command: "\u2318", meta: "\u2318", super: "\u2318", option: "\u2325", alt: "\u2325", opt: "\u2325", shift: "\u21E7", ctrl: "\u2303", control: "\u2303" };
const OTHER_KEYS = { cmd: "Super", command: "Super", meta: "Super", super: "Super", option: "Alt", alt: "Alt", opt: "Alt", shift: "Shift", ctrl: "Ctrl", control: "Ctrl" };
const NAMED = { return: "Return", enter: "Enter", escape: "Esc", esc: "Esc", tab: "Tab", space: "Space", delete: "Delete", backspace: "Backspace", up: "\u2191", down: "\u2193", left: "\u2190", right: "\u2192" };
const clip = (text, max = QUOTED_MAX) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}\u2026` : text;
const quoted = (text) => `\u201C${clip(text)}\u201D`;
function keysLine(action, on) {
  const parts = action.keys ?? [...action.modifiers ?? [], ...action.key ? action.key.split("+") : []];
  const mac = on === "yourComputer";
  const names = parts.map((part) => {
    const lower = part.toLowerCase();
    const modifier = (mac ? MAC_KEYS : OTHER_KEYS)[lower];
    if (modifier) return { text: modifier, modifier: true };
    return { text: NAMED[lower] ?? (part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)), modifier: false };
  });
  if (!mac) return names.map((name) => name.text).join("+");
  return names.filter((name) => name.modifier).map((name) => name.text).join("") + names.filter((name) => !name.modifier).map((name) => name.text).join("+");
}
function typedLine(text) {
  if (text === void 0) return "";
  if (typeof text === "string") return quoted(text);
  const ref = text;
  return "$arg" in ref ? `{${ref.$arg}}` : `{${ref.$step}}`;
}
const appName = (action) => action.app?.name ?? action.app?.bundleId ?? "";
const inApp = (action) => appName(action) ? ` in ${appName(action)}` : "";
function target(action) {
  if (action.element) return `${quoted(action.element.label)}${inApp(action)}`;
  const at = action.point ? `at ${Math.round(action.point.x)},${Math.round(action.point.y)}` : "";
  if (action.window) return `${at} in ${quoted(action.window.title || appName(action))}`.trim();
  return at || "the screen";
}
function actionLine(action, on) {
  switch (action.tool) {
    case "click":
      return `Click ${target(action)}`;
    case "double_click":
      return `Double-click ${target(action)}`;
    case "right_click":
      return `Right-click ${target(action)}`;
    case "type_text":
      return `Type ${typedLine(action.text)}${action.element ? ` in ${quoted(action.element.label)}` : ""}`;
    case "set_value":
      return `Fill ${action.element ? quoted(action.element.label) : "the field"} with ${typedLine(action.text)}`;
    case "press_key":
    case "hotkey":
      return `Press ${keysLine(action, on)}`;
    case "scroll":
      return `Scroll ${action.direction ?? "down"} ${action.element ? `in ${quoted(action.element.label)}` : target(action)}`.trim();
    case "drag":
      return `Drag ${action.window ? `in ${quoted(action.window.title || appName(action))}` : "on the screen"}`;
    case "invoke_menu":
      return `Choose ${(action.menuPath ?? []).join(" \u203A ")}${inApp(action)}`;
    case "launch_app":
      return `Open ${appName(action) || "the app"}`;
    case "bring_to_front":
      return `Bring ${appName(action) || "the app"} to the front`;
  }
}
function computerLabel(actions, on) {
  const lines = actions.map((action) => actionLine(action, on));
  let label = lines[0] ?? "Use the computer";
  for (let index = 1; index < lines.length; index += 1) {
    const rest = lines.length - index;
    const next = `${label}, ${lines[index][0].toLowerCase()}${lines[index].slice(1)}`;
    const more = rest > 1 ? `, and ${rest - 1} more` : "";
    if (`${next}${more}`.length > LABEL_MAX) return clip(`${label}, and ${rest} more`, LABEL_MAX);
    label = next;
  }
  return clip(label, LABEL_MAX);
}
const placeWhere = (on) => on === "yourComputer" ? "yourComputer" : "vm";
const VIEW_KIND = {
  click: "click",
  double_click: "doubleClick",
  right_click: "rightClick",
  type_text: "type",
  set_value: "fill",
  press_key: "press",
  hotkey: "press",
  scroll: "scroll",
  drag: "drag",
  invoke_menu: "menu",
  launch_app: "open",
  bring_to_front: "front"
};
function actionView(action, on) {
  const name = appName(action);
  const where = action.element ? { label: clip(action.element.label), app: name } : action.window ? { window: clip(action.window.title || name) } : action.point ? { screen: true } : void 0;
  const input = action.text === void 0 ? void 0 : typeof action.text === "string" ? "text" : "$arg" in action.text ? action.text.$arg : action.text.$step;
  return {
    kind: VIEW_KIND[action.tool],
    ...where ? { on: where } : {},
    ...input ? { input } : {},
    ...action.tool === "press_key" || action.tool === "hotkey" ? { keys: keysLine(action, on) } : {},
    ...action.menuPath ? { menu: action.menuPath.join(" \u203A ") } : {},
    ...name ? { app: name } : {},
    ...action.direction ? { direction: action.direction } : {}
  };
}
export {
  actionLine,
  actionView,
  computerLabel,
  keysLine,
  placeWhere,
  typedLine
};
