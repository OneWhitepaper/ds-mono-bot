// The VM never holds the current Agent or its tools. Only committed host outcomes cross this port.
import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";

const defaults = Object.freeze({
  runTimeoutMs: 15 * 60_000, stepTimeoutMs: 60_000, snapshotMaxBytes: 4 * 1024 * 1024,
  outputMaxBytes: 512 * 1024, maxCalls: 1024, maxParallel: 32,
});
const SOURCE_MAX = 32 * 1024;
const INPUT_MAX = 256 * 1024;
const JOURNAL_MAX = 32 * 1024 * 1024;
const allowed = new Set(["step.shell", "step.app", "step.browser", "step.file", "ask.ai", "ask.decide", "local.job"]);
const isDurable = kind => kind.startsWith("ask.") || kind === "local.job" || kind === "step.shell";
const failure = (kind, message) => ({ status: "failed", error: { kind, message: String(message).slice(0, 2048) } });

function bound(value, max, label) {
  if (Buffer.byteLength(JSON.stringify(value)) > max) throw new RangeError(`${label} exceeds its byte limit.`);
}

function settings(options) {
  const limits = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (options[key] === undefined) continue;
    if (!Number.isSafeInteger(options[key]) || options[key] <= 0) throw new RangeError(`Invalid ${key}.`);
    limits[key] = Math.min(options[key], defaults[key]);
  }
  return limits;
}

// A thrown invoke is a control failure (including a failed persistence commit). Only an explicit ok:false
// is a committed business error that the program may catch. On cancellation invoke still owns late results.
export function runScript(options) {
  return interpreter(options, false);
}

// Compile previews in a bounded worker too. The current Agent and its tools never enter preview validation.
export async function validateScript(source) {
  const result = await interpreter({ source, limits: { runTimeoutMs: 5000 } }, true);
  return result.status === "done"
    ? { ok: true, ...(result.output?.capabilities?.length ? { capabilities: result.output.capabilities } : {}) }
    : { ok: false, error: result.error };
}

async function interpreter({ source, args = {}, journal = [], answers = {}, snapshot, signal, invoke, onEvent, limits: options = {}, metrics: previous = {} }, validateOnly) {
  const metrics = { activeMs: previous.activeMs ?? 0, replayMs: previous.replayMs ?? 0, calls: previous.calls ?? 0 };
  let limits;
  try {
    limits = settings(options);
    if (!Object.values(metrics).every(value => Number.isSafeInteger(value) && value >= 0)) throw new RangeError("Invalid runtime usage.");
    if (typeof source !== "string" || Buffer.byteLength(source) > SOURCE_MAX) throw new RangeError("Workflow source exceeds 32 KiB or is missing.");
    if (!Array.isArray(journal) || journal.length > limits.maxCalls) throw new RangeError("Workflow journal exceeds its call limit.");
    if (snapshot != null && (!(snapshot instanceof Uint8Array) || snapshot.byteLength > limits.snapshotMaxBytes)) throw new RangeError("Invalid snapshot size.");
    bound(args, INPUT_MAX, "Workflow arguments");
    bound(answers, limits.outputMaxBytes * limits.maxParallel, "Workflow answers");
    bound(journal, JOURNAL_MAX, "Workflow journal");
    metrics.calls = Math.max(metrics.calls, journal.length);
    const slots = new Set();
    const orders = new Set();
    const completions = new Set();
    for (const entry of journal) {
      if (!entry || typeof entry.slot !== "string" || !allowed.has(entry.kind) || typeof entry.asked !== "string" ||
          !Number.isSafeInteger(entry.order) || entry.order < 1 || slots.has(entry.slot) || orders.has(entry.order)) throw new Error("Invalid journal call identity.");
      slots.add(entry.slot);
      orders.add(entry.order);
      if (entry.retry === true && (typeof entry.ok === "boolean" || entry.waiting === true)) throw new Error("Ambiguous retry outcome.");
      if (entry.retry !== true && entry.ok !== true && entry.ok !== false && !(entry.waiting === true && isDurable(entry.kind))) {
        return { ...failure("NeedsVerification", `The outcome of ${entry.slot} is unknown.`), metrics };
      }
      if (entry.ok === true || entry.ok === false) {
        if (!Number.isSafeInteger(entry.completion) || entry.completion < 1 || completions.has(entry.completion)) throw new Error("Invalid completion order.");
        completions.add(entry.completion);
        bound(entry.ok ? entry.value : entry.error, limits.outputMaxBytes, "Journal result");
      }
    }
    // A checkpoint may already have suspended inside the durable call being retried. Match the
    // confirmed intent against the original program before starting its new attempt.
    if (journal.some(entry => entry.retry === true)) snapshot = undefined;
    if (signal?.aborted) return { status: "cancelled", metrics };
    if (metrics.activeMs >= limits.runTimeoutMs) return { ...failure("TimeoutExceeded", "Workflow active time is exhausted."), metrics };
  } catch (error) {
    return { ...failure("InvalidInput", error.message), metrics };
  }

  const start = performance.now();
  let replayStart = journal.length ? start : null;
  let worker;
  try {
    worker = new Worker(new URL("./script-worker.js", import.meta.url), {
      execArgv: [], env: {}, workerData: { source, args, answers, journal, snapshot, limits, validateOnly },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
  } catch (error) {
    return { ...failure("WorkerFailed", error.message), metrics };
  }

  return new Promise(resolve => {
    const stop = new AbortController();
    const pending = new Set();
    let ended = false;
    let final;
    function endReplay() {
      if (replayStart === null) return;
      metrics.replayMs += Math.ceil(performance.now() - replayStart);
      replayStart = null;
    }
    function finish(outcome) {
      if (ended) return;
      ended = true;
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", cancel);
      stop.abort();
      endReplay();
      metrics.activeMs += Math.ceil(performance.now() - start);
      worker.terminate().then(() => resolve({ ...outcome, metrics }), error => resolve({ ...failure("WorkerFailed", error.message), metrics }));
    }
    const cancel = () => finish({ status: "cancelled" });
    const watchdog = setTimeout(() => finish(failure("TimeoutExceeded", "Workflow active time is exhausted.")), limits.runTimeoutMs - metrics.activeMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) return cancel();

    async function dispatch(call) {
      if (!allowed.has(call.kind) || call.input?.where === "vm" || call.input?.tool === "vm" || typeof invoke !== "function") {
        return finish(failure("Unavailable", `The host cannot dispatch ${call.kind}.`));
      }
      if (metrics.calls >= limits.maxCalls || pending.size >= limits.maxParallel || pending.has(call.slot)) {
        return finish(failure("LimitExceeded", "Workflow call or concurrency limit reached."));
      }
      metrics.calls++;
      pending.add(call.slot);
      const requested = call.input?.timeoutMs;
      const timeout = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, limits.stepTimeoutMs) : limits.stepTimeoutMs;
      const timer = setTimeout(() => finish(failure("StepTimeout", `Host call ${call.slot} exceeded its deadline. Check its outcome before resuming.`)), timeout);
      try {
        bound(call.input, INPUT_MAX, "Host request");
        onEvent?.({ type: "started", slot: call.slot, kind: call.kind });
        const result = await invoke(call, stop.signal);
        if (ended) return;
        let reply;
        if (result?.ok === true) reply = { ok: true, value: result.value ?? null };
        else if (result?.ok === false && typeof result.error === "string") reply = { ok: false, error: result.error };
        else if (result?.waiting === true && isDurable(call.kind)) reply = { waiting: true, request: result.request ?? call.input };
        else return finish(failure("HostProtocolError", `Invalid outcome for ${call.slot}.`));
        bound(reply, limits.outputMaxBytes, "Host result");
        onEvent?.({ type: reply.waiting ? "waiting" : "completed", slot: call.slot, kind: call.kind, ok: reply.ok });
        if (!final) worker.postMessage({ type: "reply", slot: call.slot, reply });
      } catch (error) {
        finish(failure(error?.kind || "HostFailure", error?.message || error));
      } finally {
        clearTimeout(timer);
        pending.delete(call.slot);
        if (final && !pending.size) finish(final);
      }
    }
    worker.on("message", message => {
      if (ended || final) return;
      if (message.type === "invoke") void dispatch(message.call);
      else if (message.type === "replayed") endReplay();
      else if (message.type === "end") {
        final = message.outcome;
        if (!pending.size || final.status === "failed") finish(final);
      } else finish(failure("WorkerFailed", "Unexpected runtime message."));
    });
    worker.on("error", error => finish(failure("WorkerFailed", error.message)));
    worker.on("exit", code => { if (!ended) finish(failure("WorkerFailed", `Interpreter worker exited (${code}).`)); });
  });
}
