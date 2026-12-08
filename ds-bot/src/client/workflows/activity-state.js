import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../api.js'
import { hostText } from '../i18n.js'
import { conversationFor } from '../sources.js'
import { subscribe } from './state.js'

const EMPTY = { runs: [], changes: [], drafts: [], error: '' }
const entries = new Map()
const POLL_MS = 1800

function publish(entry) {
  for (const listener of entry.listeners) listener(entry.snapshot)
}

function schedule(entry) {
  clearTimeout(entry.timer)
  if (entry.listeners.size && entry.snapshot.runs.some(run => run.cleanupPending || ['running', 'waiting'].includes(run.status))) entry.timer = setTimeout(() => { void read(entry) }, POLL_MS)
}

async function read(entry) {
  if (!entry.listeners.size) return
  if (entry.controller) { entry.dirty = true; return }
  clearTimeout(entry.timer)
  const controller = new AbortController()
  const epoch = entry.epoch
  entry.controller = controller
  try {
    const value = await call('workflow-runs', { sessionId: entry.sessionId }, controller.signal)
    if (controller.signal.aborted || entry.controller !== controller) return
    if (entry.epoch !== epoch) { entry.dirty = true; return }
    entry.snapshot = { runs: value.runs ?? [], changes: value.changes ?? [], drafts: value.drafts ?? [], error: '' }
    entry.loaded = true
    publish(entry)
  } catch (error) {
    if (!controller.signal.aborted && error?.name !== 'AbortError') {
      if (entry.epoch !== epoch) { entry.dirty = true; return }
      entry.snapshot = { ...EMPTY, error: hostText(error.message) }
      publish(entry)
    }
  } finally {
    if (entry.controller === controller) {
      entry.controller = null
      if (entry.dirty && entry.listeners.size) { entry.dirty = false; void read(entry) }
      else schedule(entry)
    }
  }
}

function connect(key, sessionId, listener) {
  let entry = entries.get(key)
  if (!entry) {
    entry = { sessionId, snapshot: EMPTY, listeners: new Set(), evidence: new Map(), controller: null, loaded: false, latestTurn: -1, epoch: 0 }
    entries.set(key, entry)
    entry.off = subscribe(event => {
      if (!event?.sessionId || event.sessionId === sessionId) { entry.epoch++; void read(entry) }
    })
  }
  entry.listeners.add(listener)
  listener(entry.snapshot)
  if (!entry.loaded && !entry.controller) void read(entry)
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size) return
    clearTimeout(entry.timer)
    entry.controller?.abort()
    entry.controller = null
    entry.off()
    entries.delete(key)
  }
}

function observe(key, evidence, initial) {
  const entry = entries.get(key)
  if (!entry || !evidence?.key || !Number.isSafeInteger(evidence.turn)) return
  const prior = entry.evidence.get(evidence.turn)
  if (prior === evidence.key) return
  entry.evidence.set(evidence.turn, evidence.key)
  if (entry.evidence.size > 96) entry.evidence.delete(entry.evidence.keys().next().value)
  // Loading earlier transcript pages is not a new model action.
  const newer = evidence.turn >= entry.latestTurn
  entry.latestTurn = Math.max(entry.latestTurn, evidence.turn)
  if (newer && (!initial || prior !== undefined)) { entry.epoch++; void read(entry) }
}

export function workflowActivityScope(roster, sessionId, sessionScope) {
  const bot = roster.byId?.[sessionId]
  const agentId = roster.agentOf?.[sessionId]
  const owner = bot ?? roster.agentsById?.[agentId]
  const conversation = conversationFor(roster, sessionId)
  return JSON.stringify([sessionId, bot?.id ?? agentId, owner?.private, owner?.workDir, conversation?.workDir, conversation?.id, conversation?.sessionId, conversation?.archived, sessionScope, roster.prefs?.workflows])
}

export function useWorkflowActivityScope(roster, sessionId, actions, enabled) {
  const scopeOf = actions?.workflowScope
  const watch = actions?.watchWorkflowScope
  const subscribeScope = useCallback(listener => enabled && watch ? watch(sessionId, listener) : () => {}, [sessionId, enabled, watch])
  const readScope = useCallback(() => enabled && scopeOf ? scopeOf(sessionId) : undefined, [sessionId, enabled, scopeOf])
  const scope = useSyncExternalStore(subscribeScope, readScope, readScope)
  return workflowActivityScope(roster, sessionId, scope)
}

export function useWorkflowActivityState(sessionId, enabled, key, evidence) {
  const [state, setState] = useState({ key, snapshot: EMPTY })
  const observed = useRef()
  useEffect(() => {
    if (!enabled || !sessionId) return undefined
    return connect(key, sessionId, snapshot => setState({ key, snapshot }))
  }, [key, sessionId, enabled])
  useEffect(() => {
    if (!enabled) { observed.current = undefined; return }
    const initial = observed.current !== key
    observed.current = key
    observe(key, evidence, initial)
  }, [key, enabled, evidence?.turn, evidence?.key])
  const update = run => {
    const entry = entries.get(key)
    if (!entry || run.sessionId !== sessionId) return
    entry.epoch++
    entry.snapshot = { ...entry.snapshot, runs: entry.snapshot.runs.some(row => row.id === run.id) ? entry.snapshot.runs.map(row => row.id === run.id ? run : row) : [run, ...entry.snapshot.runs] }
    publish(entry)
    schedule(entry)
  }
  return { ...(enabled && state.key === key ? state.snapshot : EMPTY), update, refresh: () => { const entry = entries.get(key); if (entry) void read(entry) } }
}
