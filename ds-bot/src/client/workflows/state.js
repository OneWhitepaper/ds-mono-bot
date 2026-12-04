// Adapted from OpenMausBot skill-burger.ts and SkillBurgerSlot.tsx at e76e23d.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
const CHANGED = 'momo:workflows-changed'
const CLOSE_KEY = 'momo-workflow-closes'
const CLOSE_LIMIT = 3
const CLOSE_COOLDOWN = 7 * 24 * 60 * 60_000
const saved = new Set()
const dismissed = new Set()
const listeners = new Set()
let closes = { count: 0, lastClose: 0 }

export function subscribe(listener) {
  if (typeof window !== 'undefined') {
    window.addEventListener(CHANGED, listener)
    return () => window.removeEventListener(CHANGED, listener)
  }
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function onChanged(sessionId) {
  if (typeof window !== 'undefined') {
    const event = new window.Event(CHANGED)
    event.sessionId = sessionId
    window.dispatchEvent(event)
  } else for (const listener of listeners) listener({ sessionId })
}

function closeState() {
  try {
    const storage = globalThis.localStorage
    if (!storage) return closes
    const raw = storage.getItem(CLOSE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && Number.isSafeInteger(parsed.count) && parsed.count >= 0
      && Number.isFinite(parsed.lastClose) && parsed.lastClose >= 0 && parsed.lastClose <= Date.now()
      ? parsed : { count: 0, lastClose: 0 }
  } catch { return closes }
}

function saveCloseState(value) {
  closes = value
  try {
    if (value.count) globalThis.localStorage?.setItem(CLOSE_KEY, JSON.stringify(value))
    else globalThis.localStorage?.removeItem(CLOSE_KEY)
  } catch {}
}

export function markSaved(scope) {
  if (!scope) return
  saved.add(scope)
  dismissed.delete(scope)
  saveCloseState({ count: 0, lastClose: 0 })
}

export const isSaved = scope => saved.has(scope)

export function dismiss(scope) {
  if (!scope || dismissed.has(scope)) return
  dismissed.add(scope)
  const state = closeState()
  saveCloseState({ count: Math.min(state.count + 1, CLOSE_LIMIT), lastClose: Date.now() })
}

export function isDismissed(scope) {
  const state = closeState()
  return dismissed.has(scope) || (state.count >= CLOSE_LIMIT && Date.now() - state.lastClose < CLOSE_COOLDOWN)
}

export function clear(scope) {
  saved.delete(scope)
  dismissed.delete(scope)
}
