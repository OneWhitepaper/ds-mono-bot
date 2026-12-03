// Adapted from OpenMausBot shared/skill-burger/draft-view.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
import { actionView } from "./computer.js";
import { askOf } from "./layers.js";
import { workflowSchema } from "./format.js";
import { applyChoices as choose, composedFor, needsOf } from "./draft-choices.js";
export { composedFor, dependents } from "./draft-choices.js";
const ASKED_MAX = 1200;
const BACK_MAX = 1500;
const OUTCOME_MAX = 1500;
const clip = (text, max) => text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
function applyChoices(workflow, choices) {
  return choose(workflow, choices, (chosen, renamed) => {
    const parsed = workflowSchema.safeParse(chosen);
    const limit = !parsed.success && parsed.error.issues.find((issue) => issue.code === "too_big" && issue.origin === "string" && issue.path[0] === "steps");
    if (!limit) return;
    const inputs = renamed.map(([from, to]) => `"${from}" to "${to}"`).join(", ");
    return { error: `Renaming input names (${inputs}) makes "${chosen.steps[Number(limit.path[1])].label}" exceed its ${limit.maximum}-character limit.` };
  });
}
function detailOf(step) {
  switch (step.kind) {
    case "shell":
      return step.run.split("\n").find((line) => line.trim() && !/^cd\s/.test(line.trim()))?.trim().slice(0, 200);
    case "app":
      return step.tool;
    case "browser":
      return typeof step.url === "string" ? step.url : `{${"$arg" in step.url ? step.url.$arg : step.url.$step}}`;
    case "file":
      return step.path;
    default:
      return void 0;
  }
}
function filled(value, args) {
  return typeof value === "string" ? value : value.map((part) => typeof part === "string" ? part : "$arg" in part ? String(args[part.$arg]?.default ?? `{${part.$arg}}`) : `{${part.$step}}`).join("");
}
function draftView(workflow, layers, messages) {
  const layerOf = (id) => layers[Number(/^s(\d+)/.exec(id)?.[1] ?? 0) - 1];
  const steps = workflow.steps.map((step) => {
    const layer = layerOf(step.id);
    const base = {
      id: step.id,
      kind: step.kind,
      label: step.label,
      exact: (step.kind === "computer" || step.where !== "yourComputer") && step.kind !== "ai" && !(step.kind === "decide" && !step.rules?.length),
      needs: needsOf(step),
      ...(step.kind === "computer" ? { actions: step.actions.map(action => actionView(action, step.on)) } : {}),
      ...(layer?.manualReason ? { manualReason: layer.manualReason } : {}),
      ...step.kind === "app" ? { app: step.app } : {},
      ...detailOf(step) ? { detail: detailOf(step) } : {},
      ...layer?.tries && !composedFor(step.id) ? { tries: layer.tries } : {}
    };
    if (step.kind !== "delegate") return base;
    const delegation = layer?.delegation;
    const done = [...new Set(step.tasks.map((task) => task.doneWhen).filter((one) => Boolean(one)))];
    return {
      ...base,
      who: step.tasks.map((task) => ({ name: task.bot.name, ...task.bot.role ? { role: task.bot.role } : {} })),
      asked: step.tasks.map((task) => ({ who: task.bot.name, text: clip(filled(task.message, workflow.args), ASKED_MAX) })),
      ...delegation ? { back: delegation.replies.map((reply) => ({ who: reply.name, text: clip(reply.text, BACK_MAX), ok: reply.ok, round: reply.round })), rounds: delegation.rounds.length } : {},
      ...step.review ? { reviewRounds: step.review.rounds } : {},
      ...done.length ? { doneWhen: done.join(" / ") } : {}
    };
  });
  const lastText = [...messages].reverse().find((message) => message.role === "bot" && message.kind === "text" && !message.roomRequest && message.text?.trim());
  const inputs = Object.entries(workflow.args).map(([name, arg]) => ({ name, value: typeof arg.default === "string" ? arg.default : JSON.stringify(arg.default ?? ""), ...arg.label ? { label: arg.label } : {} }));
  return { goal: workflow.summary || askOf(messages) || "", inputs, steps, ...lastText ? { outcome: clip(lastText.text.trim(), OUTCOME_MAX) } : {} };
}
export { applyChoices, draftView };
