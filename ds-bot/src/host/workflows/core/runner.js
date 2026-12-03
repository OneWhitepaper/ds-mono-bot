// Adapted from OpenMausBot server/skill-burger/runner.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ../../../shared/workflows/upstream.json.
import { randomUUID } from "node:crypto";
import { caseOf, teammateNames } from "../../../shared/workflows/format.js";
import { redactSecretsInText } from "../../../shared/workflows/redact.js";
import { appMeta } from "../../../shared/workflows/apps.js";
import { collect, matchTeammates, missingPrompt, readReassignment, readReview, repliesText, reviewPrompt, sendRound } from "./delegate-step.js";
const STEP_TIMEOUT_MS = 6e4;
const RUN_TIMEOUT_MS = 15 * 6e4;
const OUTPUT_MAX_BYTES = 512 * 1024;
const HANDED_INPUT_MAX = 8e3;
const ERROR_MAX = 400;
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
function valueAt(value, path) {
  if (!path) return value;
  let current = value;
  for (const part of path.split(".")) {
    if (Array.isArray(current) && Object.hasOwn(current, Number(part))) current = current[Number(part)];
    else if (isRecord(current) && Object.hasOwn(current, part)) current = current[part];
    else return void 0;
  }
  return current;
}
const isRef = (value) => isRecord(value) && (typeof value.$arg === "string" || typeof value.$step === "string") && Object.keys(value).every((key) => key === "$arg" || key === "$step" || key === "path");
function resolve(node, args, results) {
  if (isRef(node)) return "$arg" in node ? args[node.$arg] : valueAt(results[node.$step]?.output, node.path);
  if (Array.isArray(node)) return node.map((item) => resolve(item, args, results));
  if (isRecord(node)) return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value, args, results)]));
  return node;
}
const asText = (value) => value === void 0 || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);
function asNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}
function compare(left, op, right) {
  switch (op) {
    case "exists":
      return left !== void 0 && left !== null && left !== "" && !(Array.isArray(left) && left.length === 0);
    case "eq":
      return asText(left) === asText(right);
    case "ne":
      return asText(left) !== asText(right);
    case "gt":
      return asNumber(left) > asNumber(right);
    case "lt":
      return asNumber(left) < asNumber(right);
    default:
      return false;
  }
}
const holds = (when, results) => compare(valueAt(results[when.$step]?.output, when.path), when.op, when.value);
function runArgs(workflow, given = {}) {
  const out = {};
  for (const [name, arg] of Object.entries(workflow.args)) if (arg.default !== void 0) out[name] = arg.default;
  for (const [name, value] of Object.entries(given)) if (Object.hasOwn(workflow.args, name)) out[name] = value;
  return out;
}
function argEnv(args) {
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [`OMB_ARG_${name.toUpperCase()}`, asText(value)]));
}
const clip = (text, max) => text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
function parsed(output) {
  if (typeof output !== "string") return output;
  const trimmed = output.trim();
  if (!/^[[{]/.test(trimmed)) return output;
  try {
    return JSON.parse(trimmed);
  } catch {
    return output;
  }
}
async function timed(ms, outer, run) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  outer?.addEventListener("abort", stop, { once: true });
  let timer;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise((done) => {
        timer = setTimeout(() => {
          controller.abort();
          done("timeout");
        }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
  }
}
function checkRule(step) {
  if (!step.check) return null;
  return step.check === true ? { says: "the result looks right for what the request asked" } : step.check;
}
const TEAMMATES_PROMPT = (names, token) => `${names} have the work now. End your turn: their replies resume you. Then call run_workflow with resume ${JSON.stringify(token)} and response "back".`;
function fillPrompt(prompt, args) {
  return prompt.replace(/\{([a-z][a-z0-9_]{0,39})\}/g, (whole, name) => Object.hasOwn(args, name) ? asText(args[name]) : whole);
}
function handedPrompt(step, type, missing) {
  if (type === "missing_case") return `The run reached the "${missing.case}" case of "${step.label}", which has no saved steps yet. Do that part yourself, by judgement, then resume the run with a one-line note of what you did.`;
  if (step.kind === "decide") return `${step.prompt ?? `Decide: ${step.label}`} Answer with exactly one of: ${step.cases.map((one) => JSON.stringify(one)).join(", ")}.`;
  if (step.kind === "ai") return `${step.prompt} Resume the run with what you wrote as the response.`;
  const where = step.where === "yourComputer" ? " on the person's own computer" : step.where === "vm" ? " on the cloud computer" : "";
  return `Do this step yourself${where}: ${step.label}. Look before acting, then resume the run with a one-line note of what you did.`;
}
async function runFrom(state, deps) {
  const { id, name, workflow, args, results } = state;
  const now = deps.now ?? Date.now;
  const started = now();
  const envelope = (extra) => ({
    protocolVersion: 1,
    ok: true,
    run: id,
    steps: workflow.steps.filter((step) => results[step.id]).map((step) => ({ id: step.id, label: step.label, state: results[step.id].state, ...results[step.id].case ? { case: results[step.id].case } : {} })),
    ...extra
  });
  const end = (step, result) => {
    results[step.id] = result;
    deps.events.ended(id, name, step, result);
  };
  const hand = (step, type, missing, extra = {}) => {
    if (type !== "teammates" && type !== "review") results[step.id] = { ...type === "check" ? results[step.id] : {}, state: "handed", ...missing ? { case: missing.case, output: { case: missing.case } } : {} };
    if (type !== "missing_case" && type !== "teammates") deps.events.started(id, name, step);
    const { delegation: _old, ...rest } = state;
    deps.save({ ...rest, results, waiting: { step: step.id, type }, ...extra.delegation ? { delegation: extra.delegation } : {}, createdAt: now() });
    const input = step.kind === "ai" || step.kind === "decide" ? step.input : void 0;
    const value = extra.input ?? (input ? resolve(input, args, results) : void 0);
    return envelope({
      status: "needs_input",
      requiresInput: {
        type,
        step: step.id,
        label: step.label,
        prompt: fillPrompt(extra.prompt ?? handedPrompt(step, type, missing), args),
        resumeToken: id,
        ...value !== void 0 ? { input: clip(redactSecretsInText(asText(value)), HANDED_INPUT_MAX) } : {},
        ...step.kind === "ai" && step.example ? { example: step.example } : {},
        ...step.kind === "decide" && type === "decide" ? { cases: step.cases } : {}
      }
    });
  };
  const fail = (step, type, message, detail) => {
    if (step.kind === "computer") {
      const counts = [results[step.id]?.detail?.actionsDone, detail?.actionsDone].filter((done) => Number.isSafeInteger(done) && done >= 0 && done <= step.actions.length);
      detail = { ...detail, actionsDone: Math.max(0, ...counts), actionsTotal: step.actions.length };
    }
    end(step, { state: "failed", error: message, ...detail ? { detail } : {} });
    deps.save({ ...state, results, waiting: { step: step.id, type: "failed" }, createdAt: now() });
    return envelope({ ok: false, error: { type, message: type === "timeout" ? message : `"${step.label}" failed: ${message}`, step: step.id, resumeToken: id } });
  };
  const startDelegation = async (step, chosen) => {
    const exec = deps.exec;
    if (!exec.teammates || !exec.delegate || !exec.assignment) return fail(step, "step_failed", "this bot can't hand work to teammates here");
    const signal = deps.signal ?? new AbortController().signal;
    const roster = await exec.teammates(signal).catch(() => []);
    const { who, missing } = matchTeammates(step, roster, chosen);
    const delegation = state.delegation?.step === step.id && state.delegation.pendingSend ? { ...state.delegation, who } : { step: step.id, round: 1, who, requests: [], replies: {}, pendingSend: {} };
    if (missing.length) return hand(step, "missing_bot", void 0, { prompt: missingPrompt(missing), delegation });
    const sent = await sendRound(step, delegation, (ref) => resolve(ref, args, results), exec, signal, delegation.pendingSend?.fixes, delegation.requests, () => deps.events.started(id, name, step));
    delegation.requests = sent.requests;
    if (!sent.ok) {
      state.delegation = delegation;
      return fail(step, "step_failed", clip(redactSecretsInText(sent.error), ERROR_MAX));
    }
    delete delegation.pendingSend;
    const names = [...new Set(sent.requests.map((request) => request.name))];
    results[step.id] = { state: "handed", detail: { waitingOn: names, rounds: delegation.round } };
    return hand(step, "teammates", void 0, { prompt: TEAMMATES_PROMPT(teammateNames(names.map((one) => ({ bot: { name: one } })), false), id), delegation });
  };
  for (let index = state.from; index < workflow.steps.length; index += 1) {
    const step = workflow.steps[index];
    if (deps.signal?.aborted) return envelope({ status: "cancelled" });
    if (now() - started > RUN_TIMEOUT_MS) return envelope({ ok: false, error: { type: "timeout", message: "The run went past its time limit.", step: step.id } });
    if (step.when && !holds(step.when, results)) {
      end(step, { state: caseOf(step) ? "not_taken" : "skipped" });
      continue;
    }
    if (step.kind === "decide") {
      const ruled = step.rules?.find((rule) => compare(valueAt(results[rule.$step]?.output, rule.path), rule.op, rule.value))?.case ?? (step.rules?.length ? step.otherwise : void 0);
      if (!ruled) return hand(step, "decide");
      deps.events.started(id, name, step);
      end(step, { state: "done", case: ruled, output: { case: ruled } });
      const missing = takeCase(workflow, index, ruled);
      if (missing) return hand(step, "missing_case", { decide: step.id, case: ruled });
      continue;
    }
    if (step.kind === "ai" || (step.where === "yourComputer" && step.kind !== "computer")) return hand(step, "ai_step");
    if (step.kind === "delegate") {
      const chosen = state.delegation?.step === step.id ? state.delegation.who : {};
      if (step.tasks.every((task) => chosen[task.bot.name] === null)) {
        end(step, { state: "skipped" });
        continue;
      }
      return startDelegation(step, chosen);
    }
    deps.events.started(id, name, step);
    const limit = step.timeoutMs ?? STEP_TIMEOUT_MS;
    const outcome = await timed(limit, deps.signal, (signal) => execute(step, args, results, deps.exec, signal)).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    if (deps.signal?.aborted) return envelope({ status: "cancelled" });
    if (outcome === "timeout") return fail(step, "timeout", `"${step.label}" took longer than ${Math.round(limit / 1e3)} s and was stopped.`);
    if (!outcome.ok) return fail(step, outcome.tooLarge ? "output_too_large" : "step_failed", clip(redactSecretsInText(outcome.error), ERROR_MAX), step.kind === "computer" ? { actionsDone: outcome.done ?? 0, actionsTotal: step.actions.length } : undefined);
    const output = parsed(outcome.output);
    const actionDetail = step.kind === "computer" ? { actionsDone: step.actions.length, actionsTotal: step.actions.length } : undefined;
    const check = checkRule(step);
    if (check?.rule) {
      if (!compare(valueAt(output, check.rule.path), check.rule.op, check.rule.value)) return fail(step, "step_failed", `its check didn't hold: ${check.says}`, { ...actionDetail, check: { passed: false, says: check.says } });
    } else if (check) {
      results[step.id] = { state: "done", output, ...actionDetail ? { detail: actionDetail } : {} };
      return hand(step, "check", void 0, { prompt: `Check this step's result against: "${check.says}". Resume with "pass", or "fail: <why>".`, input: asText(output) });
    }
    end(step, { state: "done", output, ...actionDetail || check?.rule ? { detail: { ...actionDetail, ...check?.rule ? { check: { passed: true, says: check.says } } : {} } } : {} });
  }
  const last = [...workflow.steps].reverse().find((step) => results[step.id]?.state === "done" && results[step.id]?.output !== void 0);
  return envelope({ status: "ok", ...last ? { output: results[last.id].output } : {} });
}
function takeCase(workflow, index, chosen) {
  const decide = workflow.steps[index].id;
  return !workflow.steps.slice(index + 1).some((step) => {
    const on = caseOf(step);
    return on?.decide === decide && on.case === chosen;
  });
}
async function execute(step, args, results, exec, signal) {
  switch (step.kind) {
    case "computer": {
      if (!exec.computer) return { ok: false, done: 0, error: "The computer replay service is unavailable." };
      const saved = results[step.id]?.detail?.actionsDone;
      const done = Number.isSafeInteger(saved) && saved >= 0 && saved <= step.actions.length ? saved : 0;
      const outcome = await exec.computer({ ...step, startAction: done, actions: resolve(step.actions.slice(done), args, results), signal });
      return outcome.ok ? { ...outcome, output: { actions: step.actions.length } } : { ...outcome, done: done + (outcome.done ?? 0) };
    }
    case "shell": {
      const stdin = step.stdin ? asText(resolve(step.stdin, args, results)) : void 0;
      const where = step.where === "vm" ? "vm" : "bot";
      return exec.shell({ command: step.run, ...step.cwd ? { cwd: step.cwd } : {}, env: argEnv(args), ...stdin !== void 0 ? { stdin } : {}, where, tool: where === "vm" ? "vm" : "shell", signal, maxBytes: OUTPUT_MAX_BYTES });
    }
    case "app":
      return exec.app({ app: step.app, tool: step.tool, args: resolve(step.args, args, results), ...step.account ? { account: step.account } : {}, signal, maxBytes: OUTPUT_MAX_BYTES });
    case "browser": {
      const url = asText(resolve(step.url, args, results));
      return /^https?:\/\//i.test(url) ? exec.browser({ url, where: step.where === "vm" ? "vm" : "browser", signal }) : { ok: false, error: `not a web address: ${clip(url, 80)}` };
    }
    case "file":
      return exec.file({ path: step.path, content: asText(resolve(step.content, args, results)), signal });
    default:
      return { ok: false, error: "this step can't run on its own" };
  }
}
const squash = (slug) => slug.toLowerCase().replace(/[^a-z0-9]/g, "");
async function missingApps(workflow, exec) {
  const needed = [...new Set(workflow.steps.flatMap((step) => step.kind === "app" && !step.when ? [step.app] : []))];
  if (!needed.length || !exec.connected) return [];
  const connected = await exec.connected().catch(() => null);
  if (!connected) return [];
  const have = new Set(connected.map(squash));
  return needed.filter((app) => !have.has(squash(app)));
}
async function startRun(input, deps) {
  const missing = await missingApps(input.workflow, deps.exec);
  if (missing.length) {
    const names = missing.map((app) => appMeta(app).label);
    return { protocolVersion: 1, ok: false, run: randomUUID(), steps: [], error: { type: "needs_connection", apps: missing, message: `Nothing ran: this workflow needs ${names.join(", ")}, which ${names.length > 1 ? "aren't" : "isn't"} connected for this bot.` } };
  }
  const given = input.args ?? {};
  const defaults = Object.entries(input.workflow.args).filter(([name, arg]) => !Object.hasOwn(given, name) && arg.default !== void 0).map(([name, arg]) => ({ name, value: arg.default }));
  const envelope = await runFrom({ id: randomUUID(), name: input.name, botId: input.botId, threadId: input.threadId, sha256: input.sha256, workflow: input.workflow, args: runArgs(input.workflow, input.args), results: {}, from: 0 }, deps);
  return defaults.length ? { ...envelope, defaults } : envelope;
}
const refused = (state, message, step) => ({ protocolVersion: 1, ok: false, run: state.id, steps: [], error: { type: "runtime_error", message, ...step ? { step } : {} } });
async function resumeRun(state, response, deps) {
  const { workflow, results, waiting } = state;
  const index = workflow.steps.findIndex((step2) => step2.id === waiting.step);
  const step = workflow.steps[index];
  if (!step) return refused(state, "This run's saved steps changed; start it again.");
  const goOn = (from) => runFrom({ ...state, results, from }, deps);
  const ask = (type, prompt, extra = {}, input) => {
    deps.save({ ...state, results, ...extra, waiting: { step: step.id, type }, createdAt: Date.now() });
    return { protocolVersion: 1, ok: true, status: "needs_input", run: state.id, steps: [], requiresInput: { type, step: step.id, label: step.label, prompt, resumeToken: state.id, ...input ? { input: clip(redactSecretsInText(input), HANDED_INPUT_MAX) } : {} } };
  };
  if (waiting.type === "failed") {
    return goOn(index);
  }
  if (waiting.type === "check") {
    const verdict = response.trim();
    if (/^pass\b/i.test(verdict)) {
      results[step.id] = { ...results[step.id], state: "done", detail: { ...results[step.id]?.detail, check: { passed: true, says: checkRule(step)?.says ?? "" } } };
      deps.events.ended(state.id, state.name, step, results[step.id]);
      return goOn(index + 1);
    }
    const why = verdict.replace(/^fail[:\s-]*/i, "").slice(0, ERROR_MAX) || "it didn't meet its check";
    results[step.id] = { state: "failed", error: why, detail: { ...results[step.id]?.detail, check: { passed: false, says: checkRule(step)?.says ?? "", why } } };
    deps.events.ended(state.id, state.name, step, results[step.id]);
    deps.save({ ...state, results, waiting: { step: step.id, type: "failed" }, createdAt: Date.now() });
    return { protocolVersion: 1, ok: false, run: state.id, steps: [], error: { type: "step_failed", message: `"${step.label}" didn't pass its check: ${why}`, step: step.id, resumeToken: state.id } };
  }
  if (step.kind === "delegate" && (waiting.type === "teammates" || waiting.type === "review" || waiting.type === "missing_bot")) {
    const delegation = state.delegation;
    const exec = deps.exec;
    const signal = deps.signal ?? new AbortController().signal;
    if (!delegation || delegation.step !== step.id || !exec.assignment) return refused(state, "This run lost track of its teammates; start it again.", step.id);
    const fill = (ref) => resolve(ref, state.args, results);
    if (waiting.type === "missing_bot") {
      const roster = await exec.teammates(signal).catch(() => []);
      const { missing } = matchTeammates(step, roster, delegation.who);
      const picked = readReassignment(response, missing, roster);
      if ("error" in picked) return ask("missing_bot", `${picked.error} ${missingPrompt(missing)}`, { delegation });
      return runFrom({ ...state, results, from: index, delegation: { ...delegation, who: { ...delegation.who, ...picked } } }, deps);
    }
    const finish = (unmet = []) => {
      const replies = Object.values(delegation.replies);
      results[step.id] = {
        state: "done",
        output: { replies: Object.fromEntries(Object.entries(delegation.replies).map(([part, reply]) => [part, reply.text])), text: repliesText(delegation.replies), rounds: delegation.round, ...unmet.length ? { unmet } : {} },
        detail: { rounds: delegation.round, replies: replies.map((reply) => ({ name: reply.name, ok: reply.ok, text: reply.text.slice(0, 600) })) }
      };
      deps.events.ended(state.id, state.name, step, results[step.id]);
      const { delegation: _done, ...rest } = state;
      return runFrom({ ...rest, results, from: index + 1 }, deps);
    };
    if (waiting.type === "teammates") {
      const got = await collect(delegation, exec, signal);
      if ("waiting" in got) return ask("teammates", `Still waiting on ${got.waiting.join(", ")}. End your turn; their replies resume you. Then call run_workflow with resume ${JSON.stringify(state.id)} again.`, { delegation });
      delegation.replies = got.replies;
      const roundsLeft = (step.review?.rounds ?? 0) - (delegation.round - 1);
      if (roundsLeft > 0) return ask("review", reviewPrompt(step, delegation), { delegation }, repliesText(delegation.replies));
      return finish();
    }
    const redo = readReview(response, delegation);
    if (!redo) return ask("review", `Answer with JSON only. ${reviewPrompt(step, delegation)}`, { delegation }, repliesText(delegation.replies));
    const parts = Object.keys(redo);
    if (!parts.length) return finish();
    if (delegation.round - 1 >= (step.review?.rounds ?? 0)) return finish(parts);
    const next = { ...delegation, round: delegation.round + 1, requests: [], pendingSend: { fixes: redo } };
    // Recovery must retain the same round and feedback if a handoff settles after interruption.
    deps.save({ ...state, results, delegation: next, waiting: { step: step.id, type: "failed" }, createdAt: Date.now() });
    const sent = await sendRound(step, next, fill, exec, signal, redo, [], () => deps.events.started(state.id, state.name, step));
    next.requests = sent.requests;
    if (!sent.ok) {
      results[step.id] = { state: "failed", error: clip(sent.error, ERROR_MAX) };
      deps.events.ended(state.id, state.name, step, results[step.id]);
      deps.save({ ...state, results, delegation: next, waiting: { step: step.id, type: "failed" }, createdAt: Date.now() });
      return { protocolVersion: 1, ok: false, run: state.id, steps: [], error: { type: "step_failed", message: `"${step.label}" couldn't send the work back: ${clip(sent.error, ERROR_MAX)}`, step: step.id, resumeToken: state.id } };
    }
    delete next.pendingSend;
    const names = [...new Set(sent.requests.map((request) => request.name))];
    results[step.id] = { state: "handed", detail: { waitingOn: names, rounds: next.round } };
    return ask("teammates", TEAMMATES_PROMPT(names.join(", "), state.id), { delegation: next });
  }
  if (waiting.type === "decide" && step.kind === "decide") {
    const chosen = step.cases.find((one) => one.toLowerCase() === response.trim().replace(/^["']|["']$/g, "").toLowerCase());
    if (!chosen) {
      deps.save(state);
      return refused(state, `Answer with one of: ${step.cases.map((one) => JSON.stringify(one)).join(", ")}.`, step.id);
    }
    results[step.id] = { state: "done", case: chosen, output: { case: chosen } };
    deps.events.ended(state.id, state.name, step, results[step.id]);
    if (takeCase(workflow, index, chosen)) {
      results[step.id] = { state: "handed", case: chosen, output: { case: chosen } };
      deps.save({ ...state, results, waiting: { step: step.id, type: "missing_case" }, createdAt: Date.now() });
      return {
        protocolVersion: 1,
        ok: true,
        status: "needs_input",
        run: state.id,
        steps: [],
        requiresInput: { type: "missing_case", step: step.id, label: step.label, prompt: handedPrompt(step, "missing_case", { decide: step.id, case: chosen }), resumeToken: state.id }
      };
    }
  } else if (waiting.type === "missing_case") {
    const chosen = results[step.id]?.case;
    results[step.id] = { state: "done", ...chosen ? { case: chosen, output: { case: chosen } } : {} };
  } else {
    const output = parsed(response);
    const check = checkRule(step);
    if (check?.rule && !compare(valueAt(output, check.rule.path), check.rule.op, check.rule.value)) {
      const why = `its check didn't hold: ${check.says}`;
      results[step.id] = { state: "failed", error: why, detail: { check: { passed: false, says: check.says } } };
      deps.events.ended(state.id, state.name, step, results[step.id]);
      deps.save({ ...state, results, waiting: { step: step.id, type: "failed" }, createdAt: Date.now() });
      return { protocolVersion: 1, ok: false, run: state.id, steps: [], error: { type: "step_failed", message: `"${step.label}" failed: ${why}`, step: step.id, resumeToken: state.id } };
    }
    results[step.id] = { state: "done", output, ...check?.rule ? { detail: { check: { passed: true, says: check.says } } } : {} };
    if (check && !check.rule) return ask("check", fillPrompt(`Check this step's result against: "${check.says}". Resume with "pass", or "fail: <why>".`, state.args), {}, asText(output));
    deps.events.ended(state.id, state.name, step, results[step.id]);
  }
  return goOn(index + 1);
}
export {
  OUTPUT_MAX_BYTES,
  RUN_TIMEOUT_MS,
  STEP_TIMEOUT_MS,
  argEnv,
  fillPrompt,
  missingApps,
  resolve,
  resumeRun,
  runArgs,
  runFrom,
  startRun,
  valueAt
};
