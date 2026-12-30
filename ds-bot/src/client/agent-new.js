// Until the DSH list catches up, the create result is the only record of
// the Session we just opened. Once listed, use DSH's blank flag.
export function agentSessionToReuse(list, latest, pending, facts = {}) {
  const waiting = pending !== undefined && list.byId[pending] === undefined
  const id = waiting ? pending : latest
  const row = list.byId[id]
  const outline = list.projectionsBySession?.[id]?.values?.turnOutline ?? row?.projectionValues?.turnOutline
  if (id === undefined || (!waiting && row?.blank !== true) || row?.running || outline?.length
    || facts.running || facts.pending || facts.hasContent || facts.draft) return undefined
  return id
}

// Read existing public Session/input faces, without opening a conversation or sending.
export function sessionCreationFacts(ctx, id) {
  const list = ctx.sessions.list.getSnapshot()
  const row = list.byId[id]
  const facts = {
    shown: (row?.retainedBy?.mainView ?? 0) > 0,
    running: row?.running === true,
    hasContent: row?.blank === false || Boolean((list.projectionsBySession?.[id]?.values?.turnOutline ?? row?.projectionValues?.turnOutline)?.length),
    pending: false,
    draft: false,
  }
  try {
    const binding = ctx.sessions.binding(id)
    const session = binding?.session.getSnapshot()
    const input = binding?.ctx ? ctx.get('conversation')?.input?.for(binding.ctx)?.state.getSnapshot() : undefined
    const status = ctx.get('uiSession')?.sessionStatus?.getSnapshot().get(id)
    facts.running ||= session?.running === true || status?.running === true
    facts.hasContent ||= session?.blank === false || session?.promptAttempted === true
    facts.pending = Boolean(session?.inbox?.hasUnsettled || session?.pendingSubmissions?.length || session?.awaitingFirstTurn
      || input?.queue?.length || ['adjudicating', 'submitting', 'sending'].includes(input?.phase))
    facts.draft = Boolean(input?.draft || input?.attachmentIds?.length || input?.occurrences?.length || input?.claim)
  } catch { facts.pending = true }
  return facts
}

/**
 * Run one call per key at a time: a second caller while the first is in flight gets the
 * same promise instead of asking the host again (two clicks in one go made two
 * Sessions). The entry clears when the call settles, so the next click starts over.
 * @param {Map<string, Promise<unknown>>} map in-flight calls, by key
 * @param {string} key
 * @param {() => Promise<unknown>} run
 * @returns {Promise<unknown>}
 */
export function singleFlight(map, key, run) {
  const running = map.get(key)
  if (running !== undefined) return running
  const call = Promise.resolve().then(run)
  const tracked = call.finally(() => { if (map.get(key) === tracked) map.delete(key) })
  map.set(key, tracked)
  return tracked
}
