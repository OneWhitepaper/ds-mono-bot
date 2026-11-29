import { hasDraft, seedDraft } from '../../../ds-bot/src/client/draft-keep.js'

export const agentDraftKey = sessionId => typeof sessionId === 'string' && sessionId ? `agent:${sessionId}` : null

export const hasAgentDraft = sessionId => hasDraft(agentDraftKey(sessionId))

export function seedAgentDraft(sessionId, text) {
  return seedDraft(agentDraftKey(sessionId), sessionId, text)
}
