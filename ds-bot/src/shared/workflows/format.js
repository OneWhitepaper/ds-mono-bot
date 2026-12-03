// Adapted from OpenMausBot shared/skill-burger/format.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { z } from "zod";
const WORKFLOW_MAX_STEPS = 40;
const WORKFLOW_MAX_BYTES = 256 * 1024;
const SUMMARY_MAX = 160;
const ref = z.union([
  z.object({ $arg: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/) }).strict(),
  z.object({ $step: z.string().regex(/^[a-z0-9_]{1,40}$/), path: z.string().max(200).optional() }).strict()
]);
const condition = z.object({
  $step: z.string(),
  path: z.string().max(200).optional(),
  op: z.enum(["eq", "ne", "gt", "lt", "exists"]),
  value: z.unknown().optional()
}).strict();
const text = z.union([z.string().min(1).max(8e3), z.array(z.union([z.string().max(8e3), ref])).min(1).max(40)]);
const checkSchema = z.union([
  z.boolean(),
  z.object({
    says: z.string().min(1).max(1e3),
    rule: z.object({ path: z.string().max(200).optional(), op: z.enum(["eq", "ne", "gt", "lt", "exists"]), value: z.unknown().optional() }).strict().optional()
  }).strict()
]);
const teammate = z.object({ id: z.string().min(1).max(128).optional(), name: z.string().min(1).max(80), role: z.string().max(120).optional() }).strict();
const DELEGATE_MAX_ROUNDS = 3;
const common = {
  id: z.string().regex(/^[a-z0-9_]{1,40}$/),
  label: z.string().min(1).max(120),
  when: condition.optional(),
  timeoutMs: z.number().int().min(1e3).max(6e5).optional(),
  check: checkSchema.optional(),
  /** Where it ran, so a replay runs it in the same place: an app, the browser, the bot's computer, a cloud computer (VM), the person's computer. */
  where: z.enum(["app", "browser", "bot", "vm", "yourComputer"]).optional()
};
const caseName = z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N}][\p{L}\p{N} '&-]*$/u);
const caseRule = condition.extend({ case: caseName });
const COMPUTER_PLACES = ["yourComputer", "localVm", "cloud"];
const COMPUTER_ACTION_TOOLS = ["click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "drag", "invoke_menu", "launch_app", "bring_to_front"];
const COMPUTER_MAX_ACTIONS = 24;
const coordinate = z.number().finite().min(0).max(32767);
const point = z.object({ x: coordinate, y: coordinate }).strict();
const extent = z.number().int().min(1).max(32767);
const computerActionSchema = z.object({
  tool: z.enum(COMPUTER_ACTION_TOOLS),
  app: z.object({ bundleId: z.string().min(1).max(255).optional(), name: z.string().min(1).max(255).optional(), executablePath: z.string().min(1).max(1000).optional() }).strict().optional(),
  window: z.object({ title: z.string().max(500), width: extent.optional(), height: extent.optional() }).strict().optional(),
  element: z.object({ role: z.string().min(1).max(100), label: z.string().min(1).max(500), path: z.array(z.string().max(600)).max(40) }).strict().optional(),
  point: point.optional(),
  to: point.optional(),
  screen: z.object({ width: extent, height: extent, scale: z.number().finite().positive().optional() }).strict().optional(),
  text: z.union([z.string().max(4e3), ref]).optional(),
  key: z.string().min(1).max(100).optional(),
  keys: z.array(z.string().min(1).max(40)).min(1).max(8).optional(),
  modifiers: z.array(z.string().min(1).max(40)).max(6).optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  count: z.number().int().min(1).max(3).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(50).optional(),
  by: z.enum(["line", "page"]).optional(),
  menuPath: z.array(z.string().min(1).max(200)).min(1).max(8).optional(),
  operation: z.enum(["invoke", "click"]).optional(), foreground: z.literal(true).optional(), relative: z.literal(true).optional(),
  useSystemInput: z.boolean().optional()
}).strict().superRefine((action, issue) => {
  const problem = systemInputActionProblem(action);
  if (problem) issue.addIssue({ code: "custom", message: problem, path: ["useSystemInput"] });
});
const NEEDS_TEXT = /* @__PURE__ */ new Set(["type_text", "set_value"]);
const POINTER = /* @__PURE__ */ new Set(["click", "double_click", "right_click", "scroll", "drag"]);
function systemInputActionProblem(action) {
  if (action.useSystemInput === void 0) return null;
  if (typeof action.useSystemInput !== "boolean") return "useSystemInput must be a boolean";
  if (action.tool === "click" && (action.operation === void 0 || action.operation === "click")) return null;
  if (action.tool === "press_key" && action.operation === void 0) return null;
  return "useSystemInput is supported only for native click and press_key";
}
function computerActionProblem(action, on, provider) {
  const inputProblem = systemInputActionProblem(action);
  if (inputProblem) return inputProblem;
  if (action.useSystemInput !== void 0 && (provider !== "cua" || on !== "yourComputer")) return "useSystemInput requires CUA on your computer";
  if (NEEDS_TEXT.has(action.tool) && action.text === void 0) return `${action.tool} needs text`;
  if (action.tool === "press_key" && !action.key) return "press_key needs a key";
  if (action.tool === "hotkey" && !action.keys) return "hotkey needs keys";
  if (action.tool === "drag" && (!action.point || !action.to)) return "drag needs a start and an end";
  if (action.tool === "scroll" && !action.direction) return "scroll needs a direction";
  if (on === "cloud") {
    if (action.app || action.window || action.element || action.menuPath) return "a cloud computer action has only a point on the screen";
    if (["set_value", "invoke_menu", "launch_app", "bring_to_front", "hotkey"].includes(action.tool)) return `the cloud computer has no ${action.tool}`;
    if (POINTER.has(action.tool) && (!action.point || !action.screen)) return `${action.tool} needs a point and the screen's size`;
    return null;
  }
  if (!action.app?.bundleId && !action.app?.executablePath) return "the action does not name its app";
  if ((NEEDS_TEXT.has(action.tool) || ["press_key", "hotkey"].includes(action.tool)) && !action.element) return `${action.tool} needs a verified text field`;
  if (action.tool === "invoke_menu" && (!action.menuPath || !action.window)) return "invoke_menu needs its window and menu path";
  if (action.element && !action.window) return "an element needs its window";
  if (action.point && !(action.window?.width && action.window.height)) return "a point needs its window's size";
  if (POINTER.has(action.tool) && !action.element && !action.point) return `${action.tool} needs an element or a point`;
  if (["press_key", "hotkey"].includes(action.tool) && !action.element && !action.window) return "a key needs its window";
  return null;
}

const workflowStepSchema = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("shell"), run: z.string().min(1).max(2e4), cwd: z.string().max(1e3).optional(), stdin: ref.optional() }).strict(),
  z.object({ ...common, kind: z.literal("app"), app: z.string().min(1).max(64), tool: z.string().min(1).max(200), args: z.record(z.string(), z.unknown()), account: z.string().max(200).optional() }).strict(),
  z.object({ ...common, kind: z.literal("browser"), action: z.literal("open"), url: z.union([z.string().url(), ref]) }).strict(),
  z.object({ ...common, kind: z.literal("file"), path: z.string().min(1).max(1e3), content: z.union([z.string(), ref]) }).strict(),
  z.object({
    ...common,
    kind: z.literal("ai"),
    deterministic: z.literal(false),
    prompt: z.string().min(1).max(4e3),
    input: ref.optional(),
    example: z.string().max(4e3).optional()
  }).strict(),
  // A fork: rules on an earlier step's output pick a case, or the AI picks one by judgement. Steps for a case carry
  // `when: {"$step": <decide id>, "path": "case", "op": "eq", "value": <case>}`; the run takes only that case's steps.
  // Work handed to teammates at once, each with its own message: the run waits for every reply. `review` lets the bot
  // send a reply that falls short of its done-when back for up to `rounds` more rounds; `example` is what the extra round
  // asked last time.
  z.object({
    ...common,
    kind: z.literal("delegate"),
    tasks: z.array(z.object({ bot: teammate, message: text, doneWhen: z.string().max(1e3).optional() }).strict()).min(1).max(8),
    consult: z.boolean().optional(),
    review: z.object({ rounds: z.number().int().min(1).max(DELEGATE_MAX_ROUNDS), example: z.string().max(2e3).optional() }).strict().optional()
  }).strict(),
  z.object({ ...common, kind: z.literal("computer"), on: z.enum(COMPUTER_PLACES), provider: z.enum(["cua", "cua-driver"]), computerId: z.string().regex(/^[a-f0-9]{64}$/), actions: z.array(computerActionSchema).min(1).max(COMPUTER_MAX_ACTIONS) }).strict().superRefine((step, issue) => {
    if (step.provider === "cua" && step.on === "yourComputer") return;
    for (const [index, action] of step.actions.entries()) if (action.useSystemInput !== void 0) issue.addIssue({ code: "custom", message: "useSystemInput requires CUA on your computer", path: ["actions", index, "useSystemInput"] });
  }),
  z.object({
    ...common,
    kind: z.literal("decide"),
    cases: z.array(caseName).min(1).max(8),
    rules: z.array(caseRule).max(16).optional(),
    otherwise: caseName.optional(),
    prompt: z.string().min(1).max(2e3).optional(),
    input: ref.optional()
  }).strict()
]);
const workflowSchema = z.object({
  version: z.literal(1),
  summary: z.string().min(1).max(SUMMARY_MAX),
  args: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.object({ default: z.unknown().optional(), label: z.string().max(80).optional() }).strict()),
  steps: z.array(workflowStepSchema).min(1).max(WORKFLOW_MAX_STEPS)
}).strict().superRefine((workflow, issue) => {
  const seen = /* @__PURE__ */ new Map();
  for (const step of workflow.steps) {
    if (seen.has(step.id)) issue.addIssue({ code: "custom", message: `step id ${step.id} is used twice` });
    if (step.kind === "decide" && !step.rules?.length && !step.prompt) issue.addIssue({ code: "custom", message: `decide step ${step.id} needs rules or a prompt` });
    if (step.kind === "computer") for (const action of step.actions) {
      const problem = computerActionProblem(action, step.on, step.provider);
      if (problem) issue.addIssue({ code: "custom", message: `computer step ${step.id}: ${problem}` });
    }
    const fork = caseOf(step);
    if (fork) {
      const decide = seen.get(fork.decide);
      if (decide?.kind !== "decide") issue.addIssue({ code: "custom", message: `step ${step.id} follows a case of ${fork.decide}, which is no earlier decide step` });
      else if (!decide.cases.includes(fork.case)) issue.addIssue({ code: "custom", message: `step ${step.id} follows case "${fork.case}", which ${fork.decide} doesn't have` });
    }
    seen.set(step.id, step);
  }
});
function caseOf(step) {
  const when = step.when;
  if (!when || when.path !== "case" || when.op !== "eq" || typeof when.value !== "string") return null;
  return { decide: when.$step, case: when.value };
}
const onCase = (decide, name) => ({ $step: decide, path: "case", op: "eq", value: name });
function teammateNames(tasks, roles = true) {
  const names = [...new Map(tasks.map((task) => [task.bot.name, task.bot])).values()].map((bot) => roles && bot.role ? `${bot.name} (${bot.role})` : bot.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] ?? "";
}
function textLine(value) {
  return typeof value === "string" ? value : value.map((part) => typeof part === "string" ? part : "$arg" in part ? `{${part.$arg}}` : `{${part.$step}}`).join("");
}
export {
  COMPUTER_MAX_ACTIONS,
  computerActionProblem,
  computerActionSchema,
  DELEGATE_MAX_ROUNDS,
  SUMMARY_MAX,
  WORKFLOW_MAX_BYTES,
  WORKFLOW_MAX_STEPS,
  caseName,
  caseOf,
  checkSchema,
  onCase,
  teammateNames,
  textLine,
  workflowSchema,
  workflowStepSchema
};
