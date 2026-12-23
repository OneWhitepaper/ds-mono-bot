export const groupNewPart = 'Start a new part in a Bot chat.'
export const commandOnly = 'Send /new-part on its own, without text or attachments.'
export const browserNewPart = 'Not available from a browser. Use the phone app or the computer.'

const repairableFailures = new Set(['CONTEXT_WINDOW_EXCEEDED', 'REQUEST_TOO_LARGE', 'INPUT_CONTENT_BLOCKED', 'TOOL_HISTORY_INVALID', 'INVALID_REPLAY_STATE'])
export const newPartRepairs = (code: string) => repairableFailures.has(code)

export function newPartCommand(draft: string, kind: 'bot' | 'room' | 'agent', attachments: number, allowed: boolean) {
  if (kind === 'agent') return 'none'
  const command = /^\/(new-part|换段|新的一段|换到新的一段)(?=\s|$)/iu.exec(draft.trim())
  if (command === null) return 'none'
  if (kind === 'room') return groupNewPart
  if (!allowed) return browserNewPart
  if (attachments > 0 || draft.trim() !== command[0]) return commandOnly
  return 'run'
}

export function isArchivedPart(shown: string | undefined, current: string | undefined, parts: string[] | undefined) {
  return shown !== undefined && current !== undefined && shown !== current && parts?.includes(shown) === true
}

export function newPartBody(botId: string, sessionId?: string) {
  return { botId, ...(sessionId ? { sessionId } : {}), manual: true, clean: true }
}
