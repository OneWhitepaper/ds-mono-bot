// Adapted from OpenMausBot shared/skill-burger/draft-view.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
const ARG_NAME = /^[a-z][a-z0-9_]{0,39}$/;
function composedFor(id) {
  return /^(.+)_write(?:_\d+)?$/.exec(id)?.[1] ?? null;
}
function refsIn(node, into = /* @__PURE__ */ new Set()) {
  if (Array.isArray(node)) node.forEach((item) => refsIn(item, into));
  else if (node && typeof node === "object") {
    const record = node;
    if (typeof record.$step === "string") into.add(record.$step);
    for (const value of Object.values(record)) refsIn(value, into);
  }
  return into;
}
const needsOf = (step) => [...refsIn({ ...step, id: void 0 })].filter((id) => id !== step.id);
function dependents(steps, id) {
  const out = /* @__PURE__ */ new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const step of steps) if (!out.has(step.id) && step.needs.some((need) => need === id || out.has(need))) {
      out.add(step.id);
      grew = true;
    }
  }
  return [...out];
}
function renameArg(steps, from, to) {
  const env = new RegExp(`OMB_ARG_${from.toUpperCase()}(?![A-Z0-9_])`, "g");
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const record = node;
    if (record.$arg === from && Object.keys(record).length === 1) return { $arg: to };
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, walk(value)]));
  };
  return steps.map((step) => {
    const renamed = walk(step);
    if (renamed.kind === "shell") renamed.run = renamed.run.replace(env, `OMB_ARG_${to.toUpperCase()}`);
    if ((renamed.kind === "ai" || renamed.kind === "decide") && renamed.prompt) renamed.prompt = renamed.prompt.replaceAll(`{${from}}`, `{${to}}`);
    if (renamed.check && typeof renamed.check === "object") renamed.check.says = renamed.check.says.replaceAll(`{${from}}`, `{${to}}`);
    return renamed;
  });
}
function applyChoices(workflow, choices) {
  if (!choices) return workflow;
  const skip = new Set(choices.skip ?? []);
  let steps = workflow.steps.filter((step) => {
    const parent = composedFor(step.id);
    return !skip.has(step.id) && !(parent && skip.has(parent));
  });
  if (!steps.length) return { error: "Keep at least one step." };
  const kept = new Set(steps.map((step) => step.id));
  for (const step of steps) {
    const missing = needsOf(step).find((id) => !kept.has(id) && workflow.steps.some((one) => one.id === id));
    if (missing) return { error: `"${step.label}" uses what "${workflow.steps.find((one) => one.id === missing).label}" returns; leave both out or keep both.` };
  }
  const args = {};
  const used = (name) => JSON.stringify(steps).includes(`"$arg":"${name}"`) || JSON.stringify(steps).includes(`{${name}}`) || steps.some((step) => step.kind === "shell" && new RegExp(`OMB_ARG_${name.toUpperCase()}(?![A-Z0-9_])`).test(step.run));
  for (const [name, arg] of Object.entries(workflow.args)) {
    const choice = choices.inputs?.[name];
    const to = choice?.name?.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_") || name;
    if (!ARG_NAME.test(to)) return { error: `"${choice?.name}" can't be an input's name: use letters, numbers and _ only, starting with a letter.` };
    if (to !== name && (to in args || to in workflow.args && !choices.inputs?.[to]?.name)) return { error: `There is already an input named ${to}.` };
    if (to !== name) steps = renameArg(steps, name, to);
    if (!used(to)) continue;
    args[to] = { ...arg, ...choice?.value !== void 0 ? { default: choice.value } : {} };
  }
  return { ...workflow, args, steps };
}
export { applyChoices, composedFor, dependents, needsOf };
