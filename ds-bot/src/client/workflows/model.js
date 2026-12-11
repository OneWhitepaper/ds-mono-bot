import { isLocalRoute } from '../agent-routes.js'
import { activeAgentExecution, agentConversationId, conversationFor } from '../sources.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'

export function workflowTarget(roster, sessionId) {
  if (!workflowsEnabled(roster?.prefs)) return { allowed: false, reason: 'Workflows are turned off. Enable them in General settings.' }
  if (roster?.readOnly) return { allowed: false, reason: 'Workflows are read-only in this view.' }
  if (!sessionId || !roster?.ready) return { allowed: false, reason: 'Select a conversation to use workflows.' }
  if (roster.agentOf?.[sessionId] !== undefined) {
    const conversationId = agentConversationId(roster, sessionId)
    return activeAgentExecution(roster, conversationId) === sessionId
      ? { allowed: true }
      : { allowed: false, reason: 'Use an active conversation to use workflows.' }
  }
  const bot = roster.byId?.[sessionId]
  const conversation = conversationFor(roster, sessionId)
  if (!bot || !conversation || conversation.sessionId !== sessionId || conversation.archived) return { allowed: false, reason: 'Use an active conversation to use workflows.' }
  if (isLocalRoute(bot.model ?? bot.appliedModel)) return { allowed: false, reason: 'This local agent does not expose replayable actions.' }
  return { allowed: true }
}

export function inputText(value) {
  return value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value)
}

export function inputValue(text, definition) {
  const original = definition?.default
  if (original === undefined || typeof original === 'string') return text
  const value = JSON.parse(text)
  if (original !== null && (typeof value !== typeof original || Array.isArray(value) !== Array.isArray(original))) throw new Error('Keep the input value type.')
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Enter a finite number.')
  return value
}

export const RUN_STATUS = { running: 'Running', waiting: 'Waiting for input', failed: 'Failed', cancelled: 'Cancelled', done: 'Done', needs_verification: 'Needs verification' }
export const STEP_STATUS = { pending: 'Pending', waiting: 'Waiting for input', running: 'Running', done: 'Done', failed: 'Failed', skipped: 'Skipped', not_taken: 'Not taken' }
