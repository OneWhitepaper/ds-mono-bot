// Adapted from OpenMausBot server/skill-burger/edit.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Nested case removal fix from e76e23ddec18e3483428c31adebf4b3a5a2b61c3.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ../../../shared/workflows/upstream.json.
import { z } from "zod";
import { caseName, caseOf, onCase, workflowStepSchema } from "../../../shared/workflows/format.js";
const condition = z.object({ $step: z.string(), path: z.string().max(200).optional(), op: z.enum(["eq", "ne", "gt", "lt", "exists"]), value: z.unknown().optional() }).strict();
const editSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add_case"),
    /** The fork the case belongs to: an existing decide step's id, or a new one placed after `after`. */
    decide: z.object({
      id: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
      after: z.string().optional(),
      label: z.string().min(1).max(120).optional(),
      prompt: z.string().min(1).max(2e3).optional(),
      input: z.object({ $step: z.string(), path: z.string().max(200).optional() }).strict().optional()
    }).strict(),
    case: caseName,
    steps: z.array(z.unknown()).max(20)
  }).strict(),
  z.object({ action: z.literal("remove_case"), decide: z.string(), case: caseName }).strict(),
  z.object({ action: z.literal("set_when"), step: z.string(), when: condition.nullable() }).strict()
]);
const nextId = (workflow, stem) => {
  const taken = new Set(workflow.steps.map((step) => step.id));
  for (let n = 1; ; n += 1) if (!taken.has(`${stem}${n}`)) return `${stem}${n}`;
};
function rewriteRefs(node, renamed) {
  if (Array.isArray(node)) return node.map((item) => rewriteRefs(item, renamed));
  if (!node || typeof node !== "object") return node;
  const record = node;
  if (typeof record.$step === "string" && renamed.has(record.$step)) return { ...record, $step: renamed.get(record.$step) };
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, rewriteRefs(value, renamed)]));
}
function applyEdit(workflow, edit) {
  const steps = [...workflow.steps];
  if (edit.action === "set_when") {
    const at2 = steps.findIndex((step) => step.id === edit.step);
    if (at2 < 0) return { error: `there is no step ${edit.step}` };
    const { when: _old, ...rest } = steps[at2];
    steps[at2] = edit.when ? { ...rest, when: edit.when } : rest;
    return { ...workflow, steps };
  }
  if (edit.action === "remove_case") {
    const at2 = steps.findIndex((step) => step.id === edit.decide);
    const decide = steps[at2];
    if (decide?.kind !== "decide") return { error: `there is no decide step ${edit.decide}` };
    const removed = new Set();
    const kept = steps.filter((step) => {
      const on = caseOf(step);
      if (on && ((on.decide === edit.decide && on.case === edit.case) || removed.has(on.decide))) {
        removed.add(step.id);
        return false;
      }
      return true;
    });
    const cases = decide.cases.filter((one) => one !== edit.case);
    const rules = decide.rules?.filter((rule) => rule.case !== edit.case);
    const next = { ...decide, cases, ...rules ? { rules } : {}, ...decide.otherwise === edit.case ? { otherwise: void 0 } : {} };
    return { ...workflow, steps: cases.length ? kept.map((step) => step.id === edit.decide ? next : step) : kept.filter((step) => step.id !== edit.decide) };
  }
  let decideId = edit.decide.id;
  let at = decideId ? steps.findIndex((step) => step.id === decideId) : -1;
  if (decideId && at < 0) return { error: `there is no decide step ${decideId}` };
  if (at >= 0) {
    const decide = steps[at];
    if (decide.kind !== "decide") return { error: `step ${decideId} is not a decide step` };
    if (!decide.cases.includes(edit.case)) steps[at] = { ...decide, cases: [...decide.cases, edit.case].slice(0, 8) };
  } else {
    const after = edit.decide.after ? steps.findIndex((step) => step.id === edit.decide.after) : steps.length - 1;
    if (after < 0) return { error: `there is no step ${edit.decide.after}` };
    decideId = nextId(workflow, "d");
    at = after + 1;
    steps.splice(at, 0, {
      id: decideId,
      kind: "decide",
      label: edit.decide.label ?? "Which case is it",
      cases: [edit.case],
      prompt: edit.decide.prompt ?? `Which case is this? ${edit.decide.label ?? ""}`.trim(),
      ...edit.decide.input ? { input: edit.decide.input } : {}
    });
  }
  const end = (() => {
    let last = at;
    for (let index = at + 1; index < steps.length; index += 1) if (caseOf(steps[index])?.decide === decideId) last = index;
    return last;
  })();
  const added = [];
  const renamed = /* @__PURE__ */ new Map();
  for (const raw of edit.steps) {
    const id = nextId({ ...workflow, steps: [...steps, ...added] }, "c");
    const own = raw.id;
    if (typeof own === "string") renamed.set(own, id);
    const checked = workflowStepSchema.safeParse({ ...rewriteRefs(raw, renamed), id, when: onCase(decideId, edit.case) });
    if (!checked.success) {
      const issue = checked.error.issues[0];
      return { error: `a step isn't one a workflow can run: ${issue?.path?.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "invalid"}` };
    }
    added.push(checked.data);
  }
  steps.splice(end + 1, 0, ...added);
  return { ...workflow, steps };
}
export { applyEdit, editSchema };
