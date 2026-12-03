// Adapted from OpenMausBot server/skill-burger/delegate-step.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ../../../shared/workflows/upstream.json.
import { teammateNames } from "../../../shared/workflows/format.js";
const SETTLED = /* @__PURE__ */ new Set(["completed", "failed", "cancelled", "done"]);
const REPLY_MAX = 3e3;
const REPLIES_MAX = 9e3;
const norm = (value) => value.trim().toLowerCase().replace(/^@/, "");
function textOf(value, fill) {
  if (typeof value === "string") return value;
  return value.map((part) => {
    if (typeof part === "string") return part;
    const got = fill(part);
    return got === void 0 || got === null ? "" : typeof got === "string" ? got : JSON.stringify(got);
  }).join("");
}
function matchTeammates(step, roster, chosen = {}) {
  const who = { ...chosen };
  const missing = [];
  for (const task of step.tasks) {
    if (Object.hasOwn(who, task.bot.name)) continue;
    const byId = task.bot.id ? roster.find((bot) => bot.id === task.bot.id) : void 0;
    const byName = roster.filter((bot) => norm(bot.name) === norm(task.bot.name));
    const byRole = task.bot.role ? roster.filter((bot) => bot.title && norm(bot.title) === norm(task.bot.role)) : [];
    const found = byId ?? (byName.length === 1 ? byName[0] : void 0) ?? (byRole.length === 1 ? byRole[0] : void 0);
    if (found) who[task.bot.name] = { id: found.id, name: found.name };
    else missing.push(task);
  }
  return { who, missing };
}
function readReassignment(response, missing, roster) {
  const out = {};
  const pairs = /[=:]/.test(response) ? response.split(/[,;\n]+/).map((pair) => pair.split(/[=:]/).map((side) => side.trim())) : [[missing[0]?.bot.name ?? "", response.trim()]];
  for (const [part = "", pick = ""] of pairs) {
    const task = missing.find((one) => norm(one.bot.name) === norm(part));
    if (!task) continue;
    if (/^(?:skip|none|no one|nobody)$/i.test(pick)) {
      out[task.bot.name] = null;
      continue;
    }
    const bot = roster.find((one) => norm(one.name) === norm(pick) || one.id === pick);
    if (!bot) return { error: `${pick} isn't one of your teammates. Answer with a name from list_bots, or "skip".` };
    out[task.bot.name] = { id: bot.id, name: bot.name };
  }
  const left = missing.filter((task) => !Object.hasOwn(out, task.bot.name));
  return left.length ? { error: `Say who does ${teammateNames(left, false)}'s part ("${left[0].bot.name}=<teammate>", or "skip").` } : out;
}
function missingPrompt(missing) {
  const parts = missing.map((task) => `${task.bot.name}${task.bot.role ? ` (${task.bot.role})` : ""}`).join(", ");
  return `${parts} ${missing.length > 1 ? "aren't" : "isn't"} one of your teammates any more. Pick who does ${missing.length > 1 ? "each" : "that"} part from list_bots and resume with ${missing.length > 1 ? '"Name=Teammate, \u2026"' : "their name"}, or "skip" to leave it out. If you can't tell who fits, ask the person once, then resume.`;
}
async function sendRound(step, state, fill, exec, signal, fixes, accepted = [], beforeDispatch) {
  const calls = /* @__PURE__ */ new Map();
  for (const task of step.tasks) {
    const to = state.who[task.bot.name];
    if (!to || fixes && !Object.hasOwn(fixes, task.bot.name) || accepted.some((request) => request.part === task.bot.name)) continue;
    const base = textOf(task.message, fill);
    const message = fixes ? `${fixes[task.bot.name]}

The work, as first asked:
${base}` : base;
    const key = `${message}\0${task.doneWhen ?? ""}`;
    const call = calls.get(key) ?? { parts: [], botIds: [], message, ...task.doneWhen ? { doneWhen: task.doneWhen } : {} };
    if (!call.botIds.includes(to.id)) {
      call.parts.push(task.bot.name);
      call.botIds.push(to.id);
    }
    calls.set(key, call);
  }
  const requests = [...accepted];
  for (const call of calls.values()) {
    for (let at = 0; at < call.botIds.length; at += 4) {
      const botIds = call.botIds.slice(at, at + 4);
      // The host persists intent before an externally visible handoff can happen.
      await beforeDispatch?.();
      const sent = await exec.delegate({ botIds, message: call.message, round: state.round, ...call.doneWhen ? { doneWhen: call.doneWhen } : {}, ...fixes ? { rework: true } : {}, ...step.consult ? { consult: true } : {}, signal });
      for (const [index, botId] of botIds.entries()) {
        const receipt = sent.receipts?.find((one) => one.botId === botId);
        if (receipt?.requestId) requests.push({ part: call.parts[at + index], botId, name: receipt.name, requestId: receipt.requestId });
      }
      if (!sent.ok) return { ok: false, error: sent.error, requests };
    }
  }
  return requests.length ? { ok: true, requests } : { ok: false, error: "no teammate took the work", requests };
}
async function collect(state, exec, signal) {
  const replies = { ...state.replies };
  const waiting = [];
  for (const request of state.requests) {
    const got = await exec.assignment(request.requestId, signal);
    if (!got || !SETTLED.has(got.status)) {
      waiting.push(request.name);
      continue;
    }
    replies[request.part] = { name: request.name, ok: got.status === "completed" || got.status === "done", text: got.result.slice(0, REPLY_MAX * 4), round: state.round };
  }
  return waiting.length ? { waiting } : { replies };
}
function repliesText(replies) {
  const each = Math.max(600, Math.floor(REPLIES_MAX / Math.max(1, Object.keys(replies).length)));
  return Object.entries(replies).map(([part, reply]) => `## ${reply.name}${reply.name !== part ? ` (for ${part})` : ""}${reply.ok ? "" : " (did not finish)"}
${reply.text.slice(0, Math.min(each, REPLY_MAX))}`).join("\n\n");
}
function reviewPrompt(step, state) {
  const done = step.tasks.map((task) => task.doneWhen ? `${task.bot.name}: ${task.doneWhen.replace(/[.\s]+$/, "")}` : "").filter(Boolean);
  const left = (step.review?.rounds ?? 0) - (state.round - 1);
  return [
    `Check each teammate's reply${done.length ? ` against what done means:
${done.join("\n")}` : " for whether it does what was asked"}`,
    step.review?.example ? `When this workflow was saved, the extra round asked: ${step.review.example.replace(/\s+/g, " ").slice(0, 600)}` : "",
    `Answer with JSON only: {"redo": {"<teammate>": "what to fix or check again"}} for replies that fall short, or {"redo": {}} when all are done. ${left} more round${left === 1 ? "" : "s"} allowed.`
  ].filter(Boolean).join("\n");
}
function readReview(response, state) {
  const json = /\{[\s\S]*\}/.exec(response)?.[0];
  if (!json) return /^\s*(?:done|all done|pass|ok)\b/i.test(response) ? {} : null;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const redo = parsed && typeof parsed === "object" ? parsed.redo : void 0;
  if (!redo || typeof redo !== "object" || Array.isArray(redo)) return null;
  const out = {};
  for (const [name, fix] of Object.entries(redo)) {
    const part = Object.entries(state.replies).find(([key, reply]) => norm(key) === norm(name) || norm(reply.name) === norm(name))?.[0];
    if (!part || typeof fix !== "string" || !fix.trim()) return null;
    out[part] = fix.trim().slice(0, 2e3);
  }
  return out;
}
export {
  collect,
  matchTeammates,
  missingPrompt,
  readReassignment,
  readReview,
  repliesText,
  reviewPrompt,
  sendRound,
  textOf
};
