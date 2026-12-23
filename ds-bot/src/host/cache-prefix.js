// Prompt-cache prefix reuse markers, warm-cache heuristics, cache-aware pruning
// and tail calibration, and session-scoped system-prompt pinning.
import { createHash } from 'node:crypto'

const prefixReusableCompactions = new WeakSet()

// A prefix used within the last 5 minutes counts as warm on every route. Past
// that, routes differ by orders of magnitude (some gateways drop a prefix after
// 5 minutes, DeepSeek keeps it for hours), so a session only counts as cold once
// its route's recent evidence shows prefixes expiring after a gap that long.
// Treating a warm prefix as cold would make cold-wakeup cleanup bust a cache that
// still hits; treating a cold one as warm only skips that cleanup.
export const DEFAULT_WARM_CACHE_WINDOW_MS = 5 * 60_000
export const DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS = 8_000

const USAGE_SCAN_LIMIT = 400

// Retention evidence: a request that read at least half of the previous prompt from
// cache shows the prefix survived the gap; one that read under a tenth of it with no
// history or header change in between shows the prefix expired.
const RETENTION_SURVIVED_RATIO = 0.5
const RETENTION_EXPIRED_RATIO = 0.1
const RETENTION_MIN_EXPIRIES = 2
const RETENTION_FIRST_SCAN_LIMIT = 2_000
const RETENTION_ROUTES_MAX = 256
const RETENTION_SAMPLES_MAX = 32
// Evidence older than this stops counting, so a wrong verdict (or a route whose
// policy changed) cannot stick: the route falls back to warm and is measured again.
const RETENTION_SAMPLE_MAX_AGE_MS = 24 * 60 * 60_000
const SENT_SESSIONS_MAX = 512
const SENDS_PER_SESSION_MAX = 16
const HASH_STRING_CHUNK_CHARS = 32_768
// Reused scratch buffer for raw UTF-16LE string hashing so large strings never
// allocate temporary per-chunk `Buffer`/`ArrayBuffer` instances that wait on GC.
// Its 64 KiB footprint is reserved out of the 8 MiB default send budget below.
const HASH_SCRATCH_U8 = new Uint8Array(HASH_STRING_CHUNK_CHARS * 2)
// Total byte budget for pending sends across every session. Settled requests are
// reclaimed as their step or turn ends (settleSentRequests) and a released session
// drops its pending sends, so this only ever bounds in-flight or never-settled
// sends; it is a backstop, not the primary reclamation. Costs are the exact
// typed-array byteLength of a send's digests plus a fixed overhead per record that
// covers the object, its index entries, the session key, and backing-store slack,
// and the default budget reserves `HASH_SCRATCH_U8.byteLength` so total native
// ArrayBuffer retention (digests + fixed hash scratch) stays strictly <= 8 MiB.
const SENT_BYTES_MAX = 8 * 1024 * 1024 - HASH_SCRATCH_U8.byteLength
// Each per-message prefix digest is the first 12 bytes (96 bits) of the request
// hash — the collision strength of the 16 base64 characters stored before — packed
// contiguously into one flat Uint8Array per send instead of one string per message.
export const SENT_DIGEST_BYTES = 12
const SENT_SEND_OVERHEAD_BYTES = 256
const SENT_ENTRY_OVERHEAD_BYTES = 256
const SENT_BASELINE_BYTES = 192
// Tracked heap cost of everything `sentBySession` holds. Every insertion adds its
// exact bytes and every removal subtracts exactly them, so a session whose sends
// all settle or drop returns the total to what it was before.
let sentBytesTotal = 0
// Insertion sequence of every pending send: the causal order the requests went out
// in, immune to wall-clock step-backs. Eviction victims come out of these indexes
// oldest-first in O(1) — real sends and tombstones each in insertion order —
// instead of rescanning every session's queue for the minimum stamped time.
let sendSeq = 0
const pendingRealBySeq = new Map()
const pendingStoneBySeq = new Map()

export function markPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.add(options)
  return options
}

export function unmarkPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.delete(options)
}

export function isPrefixReusableCompaction(options) {
  return options !== null && typeof options === 'object' && prefixReusableCompactions.has(options)
}

export function carryPrefixReusableCompaction(from, to) {
  if (isPrefixReusableCompaction(from) && to !== null && typeof to === 'object') {
    prefixReusableCompactions.add(to)
  }
  return to
}

const nonNegativeInt = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

// Prompt usage of one assistant/message, or undefined when it carries none.
function promptUsageOf(event) {
  const usage = event?.data?.usage
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  const inputTokens = nonNegativeInt(usage.inputTokens)
  const cacheReadTokens = nonNegativeInt(usage.cacheReadTokens)
  const cacheWriteTokens = nonNegativeInt(usage.cacheWriteTokens)
  const outputTokens = nonNegativeInt(usage.outputTokens)
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  if (promptTokens <= 0) return undefined
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens }
}

// The provider and model that answered an assistant/message (DSH records both on
// the message source). Prefix retention is a property of this route; an answer
// without one has no route and yields no evidence. The log does not record the
// endpoint, so a provider name moved to another gateway keeps the old gateway's
// evidence until it ages out (a day at most).
function routeOf(event) {
  const source = event?.data?.message?.source
  const provider = typeof source?.provider === 'string' ? source.provider : ''
  const model = typeof source?.model === 'string' ? source.model : ''
  return provider === '' || model === '' ? undefined : `${provider}\n${model}`
}

// Reads the latest assistant/message with provider usage metadata from a Session.
export function lastSessionUsage(session) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq) || session.seq <= 0) return undefined
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  const floor = Math.max(baseSeq, session.seq - USAGE_SCAN_LIMIT)
  for (let seq = session.seq - 1; seq >= floor; seq -= 1) {
    const event = eventAtSafe(session, seq)
    if (event?.type !== 'assistant/message') continue
    const usage = promptUsageOf(event)
    if (usage === undefined) continue
    return {
      seq,
      time: Number.isFinite(event.time) ? event.time : undefined,
      route: routeOf(event),
      ...usage,
    }
  }
  return undefined
}

// Per route, the most recent long-gap samples (gap at least the warm floor):
// whether the prefix was still read from cache after that gap.
const retentionByRoute = new Map()
const retentionScans = new WeakMap()
// Per route, when it last reported a cache read above zero. Some adapters (pi-ai)
// leave the cache-read count out when it is zero, and so does a gateway that never
// reports cache use: a miss without the count is evidence only on a route that is
// known to report it.
const cacheReadsByRoute = new Map()

// Send-time proof that a request repeated its predecessor's prefix. Hooks rewrite
// requests in `llm/stream` (image readings, tool filters, vault masks) without
// writing Session events, so the log alone cannot show a prefix was unchanged.
// The last `llm/stream` listener notes each Session request after every rewrite;
// a miss counts as an expiry only when its request began with exactly the request
// that produced the previous answer. The adapter still projects the request after
// that (file text, text-only images, tool updates), from these same fields except
// for inputs outside the request such as an attachment's saved path. Kept in
// memory only: after a restart, misses are not evidence until requests are seen
// again (survivals still are).
const sentBySession = new Map()

function hexNibble(code) {
  return code <= 57 ? code - 48 : (code | 32) - 87
}

// Writes the first `SENT_DIGEST_BYTES` of `hash.copy()` directly into `target`
// via `digest('hex')` (a JS string, zero `ArrayBuffer` / Node Buffer-pool slab
// allocation per message), keeping peak `arrayBuffers` strictly within budget.
function writeDigestPrefix(hash, target, offset) {
  const hex = hash.copy().digest('hex')
  for (let i = 0; i < SENT_DIGEST_BYTES; i += 1) {
    target[offset + i] = (hexNibble(hex.charCodeAt(i * 2)) << 4) | hexNibble(hex.charCodeAt(i * 2 + 1))
  }
}

// Streams a canonical structural representation directly into `hash` without
// allocating an intermediate `JSON.stringify` string (a 5 MiB string of control
// characters would otherwise expand into ~30 MiB of temporary escaped JSON).
// Strings are hashed as raw UTF-16LE code units so distinct lone surrogates
// (`\uD800`, `\uD801`, `\uFFFD`) and chunk-boundary surrogate pairs never collide.
function hashValue(hash, value, seen) {
  if (value === null || value === undefined) {
    hash.update('N;')
    return
  }
  const kind = typeof value
  if (kind === 'string') {
    hash.update(`S${value.length}:`)
    for (let offset = 0; offset < value.length; offset += HASH_STRING_CHUNK_CHARS) {
      const len = Math.min(HASH_STRING_CHUNK_CHARS, value.length - offset)
      for (let i = 0; i < len; i += 1) {
        const code = value.charCodeAt(offset + i)
        HASH_SCRATCH_U8[i * 2] = code & 0xff
        HASH_SCRATCH_U8[i * 2 + 1] = code >>> 8
      }
      hash.update(HASH_SCRATCH_U8.subarray(0, len * 2))
    }
    hash.update(';')
    return
  }
  if (kind === 'number') {
    hash.update(`D${Number.isFinite(value) ? Object.is(value, -0) ? '0' : String(value) : 'null'};`)
    return
  }
  if (kind === 'boolean') {
    hash.update(value ? 'T;' : 'F;')
    return
  }
  if (kind === 'bigint') {
    hash.update(`I${value};`)
    return
  }
  if (kind !== 'object') {
    hash.update('N;')
    return
  }
  if (seen.has(value)) throw new TypeError('Converting circular structure')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      hash.update(`A${value.length}[`)
      for (let i = 0; i < value.length; i += 1) hashValue(hash, value[i], seen)
      hash.update(']')
      return
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      hash.update(`B${bytes.byteLength}:`)
      hash.update(bytes)
      hash.update(';')
      return
    }
    if (typeof value.toJSON === 'function') {
      hashValue(hash, value.toJSON(), seen)
      return
    }
    const keys = Object.keys(value)
    hash.update('O{')
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      const prop = value[key]
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue
      hashValue(hash, key, seen)
      hash.update(':')
      hashValue(hash, prop, seen)
    }
    hash.update('}')
  } finally {
    seen.delete(value)
  }
}

// Digests of the model-facing request (route, system, tools, then each message's
// role, content and tool-call link): the digest at position i covers the first i
// messages, packed contiguously into one flat Uint8Array (12 bytes per position)
// instead of one slice-string per message — a single allocation whose byteLength
// is the exact heap cost.
function promptPrints(options, printCount) {
  const prints = new Uint8Array(printCount * SENT_DIGEST_BYTES)
  try {
    const hash = createHash('sha256')
    const seen = new Set()
    hashValue(hash, [options.provider ?? null, options.model ?? null, options.system ?? null, options.tools ?? null, options.toolHistory ?? null], seen)
    writeDigestPrefix(hash, prints, 0)
    const messages = Array.isArray(options.messages) ? options.messages : []
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      hashValue(hash, [message?.role ?? null, message?.content ?? null, message?.toolCallId ?? null, message?.isError ?? null], seen)
      writeDigestPrefix(hash, prints, (index + 1) * SENT_DIGEST_BYTES)
    }
    return prints
  } catch (err) {
    releaseBackingBuffer(prints)
    throw err
  }
}

// Whether two packed digests are the same request prefix.
const sameDigest = (a, offsetA, b) => {
  if (a.length - offsetA < SENT_DIGEST_BYTES || b.length !== SENT_DIGEST_BYTES) return false
  for (let index = 0; index < SENT_DIGEST_BYTES; index += 1) {
    if (a[offsetA + index] !== b[index]) return false
  }
  return true
}

// An entry whose sends are all gone and which never baselined an answer holds
// nothing; keeping it would only ever grow the session map.
function releaseEmptyEntry(sessionId, entry) {
  if (entry.sends.length === 0 && entry.answered === undefined) {
    if (sentBySession.delete(sessionId)) sentBytesTotal -= SENT_ENTRY_OVERHEAD_BYTES
  }
}

// The answered baseline of one session: the digest and message count of the
// request that produced its latest answer, kept in a small copy of its own. It is
// the only send evidence worth keeping across a recoverable unload — a Session
// reloaded from disk answers again, and its next request is compared against this
// baseline to prove the prefix was unchanged.
function setBaseline(entry, baseline) {
  if (entry.answered !== undefined) {
    releaseBackingBuffer(entry.answered.digest)
    sentBytesTotal -= SENT_BASELINE_BYTES
  }
  entry.answered = baseline
  if (baseline !== undefined) sentBytesTotal += SENT_BASELINE_BYTES
}

// Synchronously detaches and releases the backing ArrayBuffer of a dedicated
// digest Uint8Array via ES2024 `ArrayBuffer.prototype.transfer(0)` so evicted
// or dropped sends free native ArrayBuffer memory immediately without waiting
// for V8 GC (keeping real `process.memoryUsage().arrayBuffers` strictly <= maxBytes).
function releaseBackingBuffer(view) {
  if (view === null || view === undefined) return
  const buf = view.buffer
  if (
    buf instanceof ArrayBuffer
    && !buf.detached
    && typeof buf.transfer === 'function'
    && view.byteOffset === 0
    && view.byteLength === buf.byteLength
  ) {
    try { buf.transfer(0) } catch { /* non-transferable */ }
  }
}

// Untracks one send's bytes and sequence index; the caller removes it from the
// session queue.
function dropSend(send) {
  sentBytesTotal -= send.bytes
  const index = send.prints === null ? pendingStoneBySeq : pendingRealBySeq
  index.delete(send.seq)
  if (send.prints !== null) {
    releaseBackingBuffer(send.prints)
    send.prints = null
  }
}

// Tombstones in place: the request content becomes unknown while the slot and its
// position in the causal order stay, so an answer that really belongs to this
// request can never fall back to an earlier failed send of the same step. The
// marker costs only the fixed record overhead — no digest bytes.
function convertToTombstone(send) {
  if (send.prints === null) return
  releaseBackingBuffer(send.prints)
  send.prints = null
  pendingRealBySeq.delete(send.seq)
  pendingStoneBySeq.set(send.seq, send)
  sentBytesTotal -= send.bytes - SENT_SEND_OVERHEAD_BYTES
  send.bytes = SENT_SEND_OVERHEAD_BYTES
}

// Evicts one pending send under the byte budget, returning false when nothing is
// left to evict. Real sends are the only significant cost, so the oldest real send
// (by insertion sequence, immune to wall-clock step-backs) goes first: it becomes
// a tombstone, keeping its causal position as proof of an unknown request. Only
// when no real send is left does the oldest tombstone leave its queue entirely.
function evictOldestSend(keepSessionId) {
  const realSeq = pendingRealBySeq.keys().next()
  if (!realSeq.done) {
    convertToTombstone(pendingRealBySeq.get(realSeq.value))
    return true
  }
  const stoneSeq = pendingStoneBySeq.keys().next()
  if (stoneSeq.done) return false
  const victim = pendingStoneBySeq.get(stoneSeq.value)
  dropSend(victim)
  const entry = sentBySession.get(victim.sessionId)
  if (entry !== undefined) {
    const at = entry.sends.indexOf(victim)
    if (at !== -1) entry.sends.splice(at, 1)
    if (victim.sessionId !== keepSessionId) releaseEmptyEntry(victim.sessionId, entry)
  }
  return true
}

// Appends one send to its session's queue and tracks it everywhere, then enforces
// the per-session cap (the trimmed entries are the session's oldest in causal
// order, so no earlier send survives that an answer could be misattributed to, and
// they drop out entirely without a tombstone) and the total byte budget.
function trackSend(entry, send, maxBytes) {
  entry.sends.push(send)
  sentBytesTotal += send.bytes
  ;(send.prints === null ? pendingStoneBySeq : pendingRealBySeq).set(send.seq, send)
  while (entry.sends.length > SENDS_PER_SESSION_MAX) {
    dropSend(entry.sends.shift())
  }
  while (sentBytesTotal > maxBytes) {
    if (!evictOldestSend()) break
  }
}

// Notes one request of a Session as it goes to the provider (called by the last
// `llm/stream` listener, after every rewrite). The exact byte cost of the request's
// digests is checked BEFORE a single message is hashed or allocated: a request
// whose digests alone would exceed the budget is never fingerprinted at all and
// leaves only a tiny tombstone (no digest bytes) in the causal order, so a later
// answer proves nothing instead of falling back to an earlier failed send.
export function noteSentRequest(sessionId, options, { now = Date.now(), maxBytes = SENT_BYTES_MAX, atSeq, owner } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '' || options === null || typeof options !== 'object') return
  let entry = sentBySession.get(sessionId)
  if (entry === undefined) {
    if (sentBySession.size >= SENT_SESSIONS_MAX) {
      // The entry that has been in the map longest leaves whole: its pending sends
      // drop out in causal order, and evicting entire entries needs no tombstones —
      // a send noted after the eviction starts a fresh entry whose requests can
      // never be misattributed to it, since they are newer than anything dropped.
      const evictedId = sentBySession.keys().next().value
      const evicted = sentBySession.get(evictedId)
      for (const send of evicted.sends) dropSend(send)
      if (evicted.answered !== undefined) setBaseline(evicted, undefined)
      if (sentBySession.delete(evictedId)) sentBytesTotal -= SENT_ENTRY_OVERHEAD_BYTES
    }
    entry = { answered: undefined, sends: [] }
    sentBySession.set(sessionId, entry)
    sentBytesTotal += SENT_ENTRY_OVERHEAD_BYTES
  }
  const messages = Array.isArray(options.messages) ? options.messages : []
  const printCount = messages.length + 1
  const digestBytes = printCount * SENT_DIGEST_BYTES
  const bytes = digestBytes + SENT_SEND_OVERHEAD_BYTES
  // Cap any single send's digest allocation to half the byte budget so that even
  // if V8 has not yet GC'd a freshly evicted Uint8Array when the next send
  // allocates, live + pending-GC ArrayBuffer memory still stays within `maxBytes`.
  const singleSendDigestCap = Math.floor(maxBytes / 2)
  const seqStamp = Number.isInteger(atSeq) && atSeq >= 0 ? atSeq : undefined
  const send = { seq: ++sendSeq, time: now, atSeq: seqStamp, sessionId, owner, prints: null, bytes: SENT_SEND_OVERHEAD_BYTES }
  if (bytes <= maxBytes && digestBytes <= singleSendDigestCap) {
    // Evict older pending digests BEFORE allocating the new Uint8Array so peak
    // digest memory stays within `maxBytes` rather than spiking above it first.
    while (sentBytesTotal + bytes > maxBytes) {
      if (!evictOldestSend(sessionId)) break
    }
    if (sentBytesTotal + bytes <= maxBytes) {
      try {
        send.prints = promptPrints(options, printCount)
        send.bytes = bytes
      } catch {
        // A request that cannot be fingerprinted leaves a tombstone instead of
        // digests: its content is unknown, so a later answer must not match an
        // earlier send of the same step.
      }
    }
  }
  trackSend(entry, send, maxBytes)
}

// Pending-send heap cost as tracked right now: sessions with an entry, pending
// sends (and how many of them are tombstones), and the bytes they account for.
// Diagnostics and tests read this; nothing in the cache logic does.
export function sentRequestFootprint() {
  let sessions = 0
  let sends = 0
  let stones = 0
  for (const entry of sentBySession.values()) {
    sessions += 1
    sends += entry.sends.length
    for (const send of entry.sends) if (send.prints === null) stones += 1
  }
  return { sessions, sends, stones, bytes: sentBytesTotal }
}

// Drops every pending send of a step or turn that just closed. Called with the
// closer's log time, but settlement never compares wall-clock stamps: a step ends
// only after every request it sent has either logged its answer (which already
// consumed its send) or settled without one — failed, errored, aborted, or never
// started — and the next step cannot send before this one ends, so every send
// still pending when the closer fires causally belongs to the closed step or turn,
// even when the clock stepped backwards and its stamped time reads as later.
// `through` is accepted for the call site's convenience and deliberately unused.
export function settleSentRequests(sessionId, through) {
  void through
  if (typeof sessionId !== 'string' || sessionId === '') return
  const entry = sentBySession.get(sessionId)
  if (entry === undefined) return
  for (const send of entry.sends) dropSend(send)
  entry.sends = []
  releaseEmptyEntry(sessionId, entry)
}

// Drops ONLY the pending unsettled sends of a Session whose in-memory copy is
// being disposed but whose log survives on disk (an idle unload, or DSH's own
// session/agent disposal): those sends can never match an answer again, but the
// tiny answered baseline stays — the reloaded Session answers again, and its next
// request is compared against this baseline for cache-expiry evidence even when
// the gap spans the unload.
export function clearPendingSentRequests(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const entry = sentBySession.get(sessionId)
  if (entry === undefined) return
  for (const send of entry.sends) dropSend(send)
  entry.sends = []
  releaseEmptyEntry(sessionId, entry)
}

// Drops every pending send tagged with `owner` across all tracked sessions while
// leaving other owners' sends and answered baselines intact. Used on plugin
// teardown so ownership cleanup never relies on a duplicate bounded session set
// that could desync with `sentBySession` across settlements or evictions.
export function clearPendingSentRequestsByOwner(owner) {
  if (owner === undefined) return
  for (const [sessionId, entry] of sentBySession) {
    if (entry.sends.length === 0) continue
    const kept = []
    let changed = false
    for (const send of entry.sends) {
      if (send.owner === owner) {
        dropSend(send)
        changed = true
      } else {
        kept.push(send)
      }
    }
    if (changed) {
      entry.sends = kept
      releaseEmptyEntry(sessionId, entry)
    }
  }
}

// Drops every trace of a Session that is gone for good — archived, deleted,
// retired, or replaced by a new part: no answer will ever match its sends again,
// and its answered baseline belongs to a conversation that does not continue.
export function releaseSentRequests(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const entry = sentBySession.get(sessionId)
  if (entry === undefined) return
  for (const send of entry.sends) dropSend(send)
  if (entry.answered !== undefined) setBaseline(entry, undefined)
  entry.sends = []
  releaseEmptyEntry(sessionId, entry)
}

// Whether the request that produced an answer began with exactly the request that
// produced the previous answer. The answer's request is the latest one sent before
// it in causal order (a failed request in between breaks the pair in the log
// anyway). Consumable sends up to the answer are dropped, and its request becomes
// the next baseline. A consumable tombstone — a request whose digests were never
// recorded — yields no evidence and clears the baseline: the answer's request is
// unknown, so nothing must ever fall back to an earlier send of the same step.
function takeSend(sessionId, answerTime, answerSeq) {
  const entry = typeof sessionId === 'string' ? sentBySession.get(sessionId) : undefined
  if (entry === undefined || !Number.isFinite(answerTime)) return undefined
  // A reloaded Session (fresh object after an idle unload) replays its historical
  // log from seq 0. Never let replay of already-answered historical events clear
  // the baseline that was intentionally preserved across the idle unload.
  if (
    entry.sends.length === 0
    && entry.answered !== undefined
    && Number.isInteger(answerSeq)
    && Number.isInteger(entry.answered.seq)
    && answerSeq <= entry.answered.seq
  ) {
    return undefined
  }
  let found
  const later = []
  const consumed = []
  const hasAnswerSeq = Number.isInteger(answerSeq) && answerSeq >= 0
  for (const send of entry.sends) {
    // Prefer causal log sequence (`atSeq <= answerSeq`) over wall-clock time when
    // available (all live DSH sessions): immune to wall-clock step-backs between
    // send and answer, including same-step retries.
    const isLater = hasAnswerSeq && send.atSeq !== undefined
      ? send.atSeq > answerSeq
      : send.time > answerTime
    if (isLater) later.push(send)
    else {
      consumed.push(send)
      found = send
    }
  }
  if (consumed.length === 0) {
    // A genuinely new answer arrived without any consumable send (for example
    // after a wall-clock step-back without `atSeq`, or an unobserved send).
    // Clear the previous baseline so a later answer cannot match a stale pre-gap baseline.
    if (
      entry.answered !== undefined
      && (!hasAnswerSeq || !Number.isInteger(entry.answered.seq) || answerSeq > entry.answered.seq)
    ) {
      setBaseline(entry, undefined)
      releaseEmptyEntry(sessionId, entry)
    }
    return undefined
  }
  const baseline = entry.answered
  if (found.prints === null) {
    for (const send of consumed) dropSend(send)
    entry.sends = later
    setBaseline(entry, undefined)
    releaseEmptyEntry(sessionId, entry)
    return undefined
  }
  const length = found.prints.byteLength / SENT_DIGEST_BYTES - 1
  const digest = found.prints.slice(length * SENT_DIGEST_BYTES, (length + 1) * SENT_DIGEST_BYTES)
  const unchanged = baseline !== undefined && sameDigest(found.prints, baseline.length * SENT_DIGEST_BYTES, baseline.digest)
  for (const send of consumed) dropSend(send)
  entry.sends = later
  setBaseline(entry, { length, digest, seq: hasAnswerSeq ? answerSeq : undefined })
  releaseEmptyEntry(sessionId, entry)
  return { unchanged }
}

function noteCacheReads(route, time) {
  if (!cacheReadsByRoute.has(route) && cacheReadsByRoute.size >= RETENTION_ROUTES_MAX) {
    cacheReadsByRoute.delete(cacheReadsByRoute.keys().next().value)
  }
  cacheReadsByRoute.set(route, Math.max(cacheReadsByRoute.get(route) ?? -Infinity, time))
}

const isRecent = (time, now) => now - time >= 0 && now - time <= RETENTION_SAMPLE_MAX_AGE_MS

function recordRetention(route, sample) {
  let samples = retentionByRoute.get(route)
  if (samples === undefined) {
    if (retentionByRoute.size >= RETENTION_ROUTES_MAX) retentionByRoute.delete(retentionByRoute.keys().next().value)
    samples = []
    retentionByRoute.set(route, samples)
  }
  // One physical observation is counted once: a reloaded Session re-reads its log,
  // and a fork copies its parent's events (same times) into another Session.
  if (samples.some(existing => existing.at === sample.at && existing.gap === sample.gap)) return
  samples.push(sample)
  samples.sort((a, b) => a.at - b.at)
  if (samples.length > RETENTION_SAMPLES_MAX) samples.splice(0, samples.length - RETENTION_SAMPLES_MAX)
}

// The route's retention estimate from its recent samples: the threshold T that
// misjudges the fewest of them (a survival at a gap >= T, or an expiry below T,
// is a misjudgment). Retention is monotone, so one threshold explains consistent
// evidence; stray misses or hits are outvoted rather than trusted. Ties keep the
// larger threshold, and "never expires" (Infinity) wins every tie, so a prefix is
// treated as gone only when the evidence clearly says so. Returns Infinity, or the
// second-shortest of the expiries at or above the best threshold (at least two),
// so one stray short miss cannot pull it down: an overnight expiry only says the
// prefix is gone within that long gap, and a miss already outvoted by survivals
// past it does not count.
function retentionThreshold(samples) {
  const expiries = samples.filter(sample => !sample.survived)
  if (expiries.length < RETENTION_MIN_EXPIRIES) return Infinity
  let best = Infinity
  let bestErrors = expiries.length
  const candidates = [...new Set(expiries.map(sample => sample.gap))].sort((a, b) => b - a)
  for (const threshold of candidates) {
    let errors = 0
    for (const sample of samples) {
      if (sample.survived ? sample.gap >= threshold : sample.gap < threshold) errors += 1
    }
    if (errors < bestErrors) {
      best = threshold
      bestErrors = errors
    }
  }
  if (best === Infinity) return Infinity
  const supported = expiries.filter(sample => sample.gap >= best).map(sample => sample.gap).sort((a, b) => a - b)
  return supported.length >= RETENTION_MIN_EXPIRIES ? supported[RETENTION_MIN_EXPIRIES - 1] : Infinity
}

// True when the route's evidence from the last day says a prefix is gone after
// `elapsed`: past the route's threshold, and at this gap the direct evidence agrees
// (at least two expiries at or below it, outnumbering survivals at or above it).
// A sample dated in the future (the clock moved back) does not count, nor does a
// miss without a cache-read count on a route not known to report one.
function routeDropsPrefixAfter(route, elapsed, now) {
  const samples = retentionByRoute.get(route)
  if (samples === undefined) return false
  // A read dated in the future still shows the route reports cache reads.
  const reads = cacheReadsByRoute.get(route)
  const reportsReads = reads !== undefined && now - reads <= RETENTION_SAMPLE_MAX_AGE_MS
  const recent = samples.filter(sample => isRecent(sample.at, now) && (sample.survived || sample.reported || reportsReads))
  if (elapsed < retentionThreshold(recent)) return false
  let dead = 0
  let alive = 0
  for (const sample of recent) {
    if (sample.survived) {
      if (sample.gap >= elapsed) alive += 1
    } else if (sample.gap <= elapsed) {
      dead += 1
    }
  }
  return dead >= RETENTION_MIN_EXPIRIES && dead > alive
}

// Request headers are compared by content: a header that differs from the previous
// one (new tools, model, or parameters) can bust the prefix on its own.
function headerKeyOf(event) {
  const header = event?.data?.header
  if (header === undefined) return undefined
  try {
    return JSON.stringify(header)
  } catch {
    return undefined
  }
}

const startsHeaderSeries = event => event.data?.reason === 'initial' || event.data?.reason === 'series' || event.data?.startsSeries === true

const hasToolUpdate = event => event?.type === 'developer/message'
  && Array.isArray(event.data?.message?.content)
  && event.data.message.content.some(block => block?.type === 'tool-addition' || block?.type === 'tool-removal')

const eventAtSafe = (session, seq) => {
  try {
    return session.eventAt(seq) ?? undefined
  } catch {
    return undefined
  }
}

// Header state a scan starts from when its window cuts into an existing log: the
// latest request/header before the window, and whether its declaration series may
// already carry tool updates (a new series then re-renders the tools).
function headerBefore(session, from, floor) {
  let seriesUpdates = false
  for (let seq = from - 1; seq >= floor; seq -= 1) {
    const event = eventAtSafe(session, seq)
    if (event === undefined) continue
    if (hasToolUpdate(event)) seriesUpdates = true
    if (event.type !== 'request/header') continue
    return { header: headerKeyOf(event), seriesUpdates: seriesUpdates || !startsHeaderSeries(event) }
  }
  return { header: undefined, seriesUpdates: true }
}

// Events that change the prompt prefix between two answers. A `system/message`
// appended at the tail (in-history routes) keeps the prefix; one that replaces
// node 0 is caught by its surfaceOp.
function changesPrefix(event) {
  if (event.type === 'compaction/prune' || event.type === 'compaction/summary' || event.type === 'image/offload') return true
  if (event.type === 'request/context' || event.type === 'model/selection') return true
  const op = event.surfaceOp?.op
  return op === 'replace' || op === 'remove'
}

// Reads retention evidence from a Session's log once per event. For each pair of
// consecutive same-route answers the gap runs from the earlier answer to the
// `step/start` of the step whose request produced the later one (events written
// while that request streams, such as inbox splices or job notices, do not count).
// A retried, failed, or interrupted request, or a fork, breaks the chain: the
// request that failed may have refreshed the cache, an interrupted answer's usage
// may be partial, and a fork runs under its own cache key. A pair can only show an
// expiry when nothing in the log between them changed the prefix and the later
// request was seen going out with the earlier one's exact prefix (noteSentRequest).
// The thresholds are the module defaults, so every caller feeds the same evidence.
function ingestRetention(session) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq)) return
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  let state = retentionScans.get(session)
  if (state === undefined || state.next < baseSeq || state.next > session.seq) {
    const next = Math.max(baseSeq, session.seq - RETENTION_FIRST_SCAN_LIMIT)
    const { header, seriesUpdates } = next > baseSeq
      ? headerBefore(session, next, Math.max(baseSeq, next - RETENTION_FIRST_SCAN_LIMIT))
      : { header: undefined, seriesUpdates: false }
    state = { next, prev: undefined, stepStart: undefined, stepAnswered: false, changed: false, header, seriesUpdates }
    retentionScans.set(session, state)
  }
  for (let seq = state.next; seq < session.seq; seq += 1) {
    const event = eventAtSafe(session, seq)
    if (event === undefined) continue
    switch (event.type) {
      case 'assistant/message': {
        const usage = event.data?.interrupted === true ? undefined : promptUsageOf(event)
        const route = routeOf(event)
        const prev = state.prev
        const send = takeSend(session.id, event.time, seq)
        if (usage !== undefined && route !== undefined && usage.cacheReadTokens > 0 && Number.isFinite(event.time)) {
          noteCacheReads(route, event.time)
        }
        if (
          usage !== undefined
          && route !== undefined
          && prev?.route === route
          && prev.promptTokens >= DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS
          && Number.isFinite(state.stepStart)
        ) {
          const gap = state.stepStart - prev.time
          if (gap >= DEFAULT_WARM_CACHE_WINDOW_MS) {
            const at = Number.isFinite(event.time) ? event.time : state.stepStart
            if (usage.cacheReadTokens >= prev.promptTokens * RETENTION_SURVIVED_RATIO) {
              recordRetention(route, { at, gap, survived: true })
            } else if (!state.changed && send?.unchanged === true && usage.cacheReadTokens < prev.promptTokens * RETENTION_EXPIRED_RATIO) {
              const reported = Number.isFinite(event.data?.usage?.cacheReadTokens)
              recordRetention(route, { at, gap, survived: false, reported })
            }
          }
        }
        state.prev = usage !== undefined && route !== undefined && Number.isFinite(event.time)
          ? { route, time: event.time, promptTokens: usage.promptTokens }
          : undefined
        state.stepStart = undefined
        state.stepAnswered = true
        state.changed = false
        break
      }
      case 'step/start':
        state.stepStart = Number.isFinite(event.time) ? event.time : undefined
        state.stepAnswered = false
        break
      case 'step/end':
        // A step that ended without an answer sent a request that failed.
        if (!state.stepAnswered) state.prev = undefined
        break
      case 'assistant/attempt':
      case 'llm/retry':
      case 'llm/retry-started':
        state.prev = undefined
        break
      case 'session/end-seed':
        // A fork's first request runs under its own cache key: never pair across it.
        if (event.data?.inherited === true) state.prev = undefined
        break
      case 'request/header': {
        const key = headerKeyOf(event)
        const comparable = key !== undefined && state.header !== undefined
        if (comparable ? key !== state.header : event.data?.reason !== 'initial') state.changed = true
        if (startsHeaderSeries(event)) {
          // A new declaration series renders every active tool up front instead of
          // the earlier series' baseline plus updates.
          if (state.seriesUpdates) state.changed = true
          state.seriesUpdates = false
        }
        if (key !== undefined) state.header = key
        break
      }
      default:
        if (hasToolUpdate(event)) {
          state.seriesUpdates = true
          state.changed = true
        } else if (changesPrefix(event)) {
          state.changed = true
        }
    }
  }
  state.next = session.seq
}

// Feeds a Session's new log events into the shared retention evidence. Called when
// an answer is written, so every route learns from every Session as it goes, not
// only when a later check happens to look past the warm floor.
export function observeCacheRetention(session) {
  try {
    ingestRetention(session)
  } catch {
    // Evidence is best effort; a malformed log must never break the caller.
  }
}

// True when the session's last provider response had a substantial prompt prefix
// that is likely still resident in the provider's KV cache: always within the warm
// floor, and past it unless the route's evidence from the last day says prefixes
// are gone after a gap this long (see retentionThreshold).
export function isSessionPrefixWarm(session, {
  now = Date.now(),
  warmWindowMs = DEFAULT_WARM_CACHE_WINDOW_MS,
  minPromptTokens = DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS,
} = {}) {
  const latest = lastSessionUsage(session)
  if (latest === undefined || latest.time === undefined) return false
  if (latest.promptTokens < minPromptTokens) return false
  const elapsed = now - latest.time
  if (latest.route !== undefined) observeCacheRetention(session)
  // An answer dated in the future means the clock moved back since: it is recent.
  if (elapsed < warmWindowMs) return true
  if (latest.route === undefined) return true
  return !routeDropsPrefixAfter(latest.route, elapsed, now)
}
