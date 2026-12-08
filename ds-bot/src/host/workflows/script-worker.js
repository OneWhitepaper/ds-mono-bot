// Adapted from OpenMausBot server/skill-burger/script/run.ts at 943763575e33edc35af9903a6bded672e38543c3.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0. See NOTICE.
import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { globalNames, Host, Runtime, toBytes } from "psychoscript";
import { analyzeScript } from "./script-analysis.js";

const { source, args, answers, journal, snapshot, limits } = workerData;
const entries = new Map(journal.map(entry => [entry.slot, entry]));
const waiting = new Map();
const replies = new Map();
const sleeping = () => new Promise(() => {});
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const signature = digest([source, args]);
const failed = (kind, message) => ({ status: "failed", error: { kind, message: String(message).slice(0, 2048) } });
let stopped = false;
let announceWait;
const firstWait = new Promise(resolve => { announceWait = resolve; });

function control(kind, message) {
  if (!stopped) {
    stopped = true;
    parentPort.postMessage({ type: "end", outcome: failed(kind, message) });
  }
  throw Host.fail(kind, message);
}

// The counters live in VM metadata, so a resumed loop reuses the same call names as a replay.
function nextCall(state, kind, [step, input = {}]) {
  if (typeof step !== "string" || !step.trim() || step.length > 128 || !input || typeof input !== "object" || Array.isArray(input)) {
    return control("InvalidCall", "A workflow call requires a step name and an options object.");
  }
  if (input.where === "vm" || input.tool === "vm") return control("Unavailable", "Remote VM execution is unavailable.");
  if (Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) return control("LimitExceeded", "Host request exceeds its byte limit.");
  const countKey = "#" + step;
  state.counts[countKey] = (state.counts[countKey] || 0) + 1;
  return { slot: `${step}#${state.counts[countKey]}`, order: ++state.order, step, kind, input, asked: digest([kind, input]) };
}

// Compare calls in original start order and resolve their promises in committed completion order.
// A snapshot already includes prior effects and resolved answers. Its open durable calls and the
// journal tail still need delivery (including results committed after that snapshot).
class Replay {
  constructor(state) {
    this.unseen = journal.filter(entry => entry.order > state.order).sort((a, b) => a.order - b.order);
    this.completions = journal.filter(entry => typeof entry.ok === "boolean" &&
      (entry.order > state.order || Object.hasOwn(state.open, entry.slot))).sort((a, b) => a.completion - b.completion);
    this.ready = new Map();
    this.draining = false;
    this.done = Promise.withResolvers();
    this.check();
  }
  check() {
    if (!this.unseen.length && !this.completions.length && !this.finished) {
      this.finished = true;
      this.done.resolve();
      parentPort.postMessage({ type: "replayed" });
    }
  }
  read(call) {
    const entry = entries.get(call.slot);
    if (entry) {
      if (this.unseen[0] !== entry || entry.asked !== call.asked || entry.kind !== call.kind || entry.order !== call.order) {
        return control("ReplayDiverged", `Journal order or input differs at ${call.slot}.`);
      }
      this.unseen.shift();
      this.check();
      return entry;
    }
    if (this.unseen.length) return control("ReplayDiverged", `Unexpected call ${call.slot} during replay.`);
  }
  deliver(entry) {
    if (this.finished || !this.completions.includes(entry)) return entry;
    const delivery = Promise.withResolvers();
    this.ready.set(entry.slot, delivery);
    this.drain();
    return delivery.promise;
  }
  drain() {
    if (this.draining || !this.completions.length || !this.ready.has(this.completions[0].slot)) return;
    this.draining = true;
    // Separate turns let VM promise reactions observe the first result before the next is ready.
    setImmediate(() => {
      const entry = this.completions.shift();
      this.ready.get(entry.slot).resolve(entry);
      this.ready.delete(entry.slot);
      this.draining = false;
      this.check();
      this.drain();
    });
  }
  async finish() {
    if (this.unseen.length || this.completions.some(entry => !this.ready.has(entry.slot))) {
      control("ReplayDiverged", "The program ended or suspended before consuming its journal.");
    }
    // Promise.race can finish while earlier-started effects still have committed results to release.
    await this.done.promise;
  }
}

function settled(call, reply) {
  if (!reply.ok) throw Host.fail("StepFailed", `Step ${call.step} failed: ${reply.error}`);
  return reply.value;
}

async function invoke(replay, call) {
  if (stopped) return sleeping();
  const known = replay.read(call);
  if (known && known.retry !== true) return known;
  // A verified retry is already part of the original call order and has just matched its input digest.
  // Only this named attempt may execute before the remaining known parallel calls have replayed.
  if (!known) await replay.done.promise;
  if (stopped) return sleeping();
  const pending = Promise.withResolvers();
  replies.set(call.slot, pending);
  parentPort.postMessage({ type: "invoke", call });
  return pending.promise;
}

parentPort.on("message", message => {
  if (stopped || message.type !== "reply") return;
  const pending = replies.get(message.slot);
  if (!pending) return;
  replies.delete(message.slot);
  pending.resolve(message.reply);
});

const blocked = new Set(["Date", "crypto", "vm", "process", "require", "globalThis", "fetch", "ArrayBuffer", "Buffer",
  "DataView", "Uint8Array", "TextEncoder", "TextDecoder"]);
const math = Object.fromEntries(Object.getOwnPropertyNames(Math).map(name => {
  const value = Math[name];
  if (name === "random") return [name, Host.fn(() => control("UnmanagedInput", "Randomness must be supplied as a recorded input."))];
  return [name, typeof value === "function" ? Host.fn(values => value(...values)) : value];
}));

let replay;
function makeRuntime() {
  return Runtime.make({
    limits: { timeoutMs: limits.runTimeoutMs, maxOutputBytes: limits.outputMaxBytes },
    globals: run => {
      run.metadata ??= { signature, counts: {}, order: 0, open: {} };
      if (run.metadata.signature !== signature) return control("SnapshotError", "The snapshot belongs to another program or set of arguments.");
      const state = run.metadata;
      replay = new Replay(state);
      const effect = kind => Host.fn(async params => {
        const call = nextCall(state, kind, params);
        const reply = await invoke(replay, call);
        return settled(call, await replay.deliver(reply));
      }, { type: "async" });
      const durable = (kind, type) => Host.durableFn({
        start: async params => {
          const call = nextCall(state, kind, params);
          const reply = await invoke(replay, call);
          state.open[call.slot] = true;
          return { call, reply: reply.waiting ? { waiting: true, request: reply.request ?? call.input }
            : { ok: reply.ok, ...(reply.ok ? {value:reply.value} : {error:reply.error}) } };
        },
        wait: async ({ call, reply }) => {
          const known = entries.get(call.slot);
          if (known && (call.asked !== known.asked || call.kind !== known.kind || call.order !== known.order)) {
            return control("ReplayDiverged", `The saved wait differs from the journal at ${call.slot}.`);
          }
          const answer = known && typeof known.ok === "boolean" ? await replay.deliver(known) : reply;
          if (typeof answer.ok === "boolean" || Object.hasOwn(answers, call.slot)) {
            delete state.open[call.slot];
            waiting.delete(call.slot);
            if (typeof answer.ok === "boolean") return settled(call, answer);
            return answers[call.slot];
          }
          waiting.set(call.slot, { slot: call.slot, step: call.step, order: call.order, asked: call.asked,
            kind, type, request: answer.request ?? call.input });
          setImmediate(announceWait);
          return sleeping();
        },
        cancel: ({ call }) => { waiting.delete(call.slot); delete state.open[call.slot]; },
      });
      return {
        ...Object.fromEntries([...blocked].map(name => [name, null])), Math: math,
        step: { shell: durable("step.shell", "job"), app: effect("step.app"), browser: effect("step.browser"), file: effect("step.file") },
        ask: { ai: durable("ask.ai", "ai"), decide: durable("ask.decide", "decide") }, local: { job: durable("local.job", "job") },
      };
    },
  });
}

// Port of upstream saveWhenWaiting. A non-durable side effect or durable start cannot be cut in half by a snapshot.
async function saveWhenWaiting(program) {
  await firstWait;
  for (;;) {
    try { return await program.suspend({ maxBytes: limits.snapshotMaxBytes }); }
    catch (error) {
      if (error.name !== "SuspendError" || !Array.isArray(error.running)) throw error;
      if (error.running.length === 0) throw Object.assign(new Error(error.message), { name: "SaveFailed" });
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}

async function drive() {
  const runtime = makeRuntime();
  const compiled = runtime.compile(source);
  if (!compiled.ok) return failed(compiled.error.kind, compiled.error.message);
  const analysis = analyzeScript(compiled.value, blocked, globalNames);
  if (analysis.error) return failed("Unavailable", analysis.error);
  if (workerData.validateOnly) return { status: "done", output: analysis };
  const program = snapshot ? runtime.resume(snapshot) : runtime.program(compiled.value, { bindings: { args } });
  const outcome = await Promise.race([program.run(), saveWhenWaiting(program)]);
  await replay?.finish();
  if (outcome.ok === "suspended") {
    const bytes = toBytes(outcome.state);
    if (bytes.byteLength > limits.snapshotMaxBytes) return failed("SaveFailed", "Snapshot exceeds its byte limit.");
    return { status: "waiting", waiting: [...waiting.values()].sort((a,b) => a.order - b.order), snapshot: bytes };
  }
  if (outcome.truncated) return failed("LimitExceeded", "Workflow output exceeds its byte limit.");
  if (!outcome.ok) return failed(outcome.error.kind, outcome.error.message);
  return { status: "done", output: outcome.value };
}

try {
  const outcome = await drive();
  if (!stopped) parentPort.postMessage({ type: "end", outcome });
} catch (error) {
  if (!stopped) parentPort.postMessage({ type: "end", outcome: failed(error.name || "WorkerFailed", error.message || error) });
}
