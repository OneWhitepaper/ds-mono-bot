export function sessionWorkflowScope(list, sessionId, workspaceId) {
  const row = list.byId?.[sessionId]
  const projected = list.projectionsBySession?.[sessionId]?.values?.workingDirectory ?? row?.projectionValues?.workingDirectory
  const cwd = typeof projected === 'string' ? projected : row?.cwd
  return JSON.stringify([workspaceId, cwd])
}

export function watchWorkflowScope(read, sources, sessionId, listener) {
  let previous = read(sessionId)
  const changed = () => {
    const next = read(sessionId)
    if (next === previous) return
    previous = next
    listener()
  }
  const offs = sources.filter(Boolean).map(source => source.subscribe(changed))
  return () => { for (const off of offs) off() }
}
