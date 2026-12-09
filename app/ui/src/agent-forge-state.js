import { useCallback, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { followAgentChangeRequests } from './agent-change-requests-api.js'

const EMPTY = Object.freeze({ state: null, error: null })
const sessions = new Map()

function publish(entry, snapshot) {
  entry.snapshot = snapshot
  for (const listener of entry.listeners) listener()
}

function start(sessionId, entry) {
  entry.controller?.abort()
  const controller = new AbortController()
  entry.controller = controller
  if (entry.snapshot !== EMPTY) publish(entry, EMPTY)
  void followAgentChangeRequests(sessionId, controller.signal, state => {
    if (!controller.signal.aborted) publish(entry, { state, error: null })
  }).then(() => {
    if (!controller.signal.aborted) {
      publish(entry, { state: entry.snapshot.state, error: new Error(t('The change request connection closed.')) })
    }
  }, error => {
    if (!controller.signal.aborted) publish(entry, { state: entry.snapshot.state, error })
  })
}

function subscribe(sessionId, listener) {
  let entry = sessions.get(sessionId)
  if (!entry) {
    entry = { listeners: new Set(), snapshot: EMPTY, controller: null }
    sessions.set(sessionId, entry)
  }
  entry.listeners.add(listener)
  if (!entry.controller) start(sessionId, entry)
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size === 0) {
      entry.controller?.abort()
      sessions.delete(sessionId)
    }
  }
}

const getEmpty = () => EMPTY
const noSubscription = () => () => {}

export function useForgeStatus(sessionId, enabled = true) {
  const active = enabled && Boolean(sessionId)
  const attach = useCallback(listener => active ? subscribe(sessionId, listener) : noSubscription(), [active, sessionId])
  const getSnapshot = useCallback(() => active ? sessions.get(sessionId)?.snapshot ?? EMPTY : EMPTY, [active, sessionId])
  const snapshot = useSyncExternalStore(attach, getSnapshot, getEmpty)
  const reconnect = useCallback(() => {
    const entry = active ? sessions.get(sessionId) : null
    if (entry) start(sessionId, entry)
  }, [active, sessionId])
  return { ...snapshot, reconnect }
}

export function refreshForge(sessionId, signal) {
  return call('workspace-forge-refresh', { sessionId }, signal)
}
