export const CORRUPT_SESSION_CODE = 'bot/session-corrupt'
export const CORRUPT_SESSION_MESSAGE = 'The saved conversation log could not be read.'

export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (['SessionPersistenceCorruptionError', 'SessionFormatError'].includes(error.name)) return true
  if ([CORRUPT_SESSION_CODE, 'session/log_unreadable', 'SESSION_QUERY_CORRUPT_SESSION'].includes(error.code)) return true
  const message = String(error.message ?? error)
  return /\bis corrupt\b|\bcorrupt session log\b|\bcorrupt Zstandard session log\b|\bSessionFormatError\b|\btool\/result is outside an open turn\b|\btool\/result does not match an open turn and step\b|\bleaves unresolved tool call\b|\bhas seq gap\b/i.test(message)
}
