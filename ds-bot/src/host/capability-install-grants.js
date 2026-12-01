const sameTarget = (a, b) => a?.kind === b?.kind && a?.key === b?.key
const index = value => Number.isSafeInteger(value) && value >= 0

// Only public session admission and tool-call events can connect a local prompt
// to the model execution consuming it. Missing evidence always requires review.
export function createInstallGrants() {
  const grants = new Map()
  const clear = id => id === undefined ? grants.clear() : grants.delete(id)
  function prune(now = Date.now()) {
    for (const [id, grant] of grants) if (grant.expires <= now) grants.delete(id)
  }
  function capture(id, details) {
    prune()
    if (grants.size >= 64) grants.delete(grants.keys().next().value)
    const grant = { ...details, accepted: false, calls: new Map() }
    grants.set(id, grant)
    const revoke = () => { if (grants.get(id) === grant) grants.delete(id) }
    revoke.accept = () => { if (grants.get(id) === grant) grant.accepted = true }
    return revoke
  }
  function event(id, event) {
    const grant = grants.get(id)
    if (!grant) return
    if (grant.expires <= Date.now()) { clear(id); return }
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      if (grant.admitted) { clear(id); return }
      grant.turn = index(data.turn) ? data.turn : undefined
      grant.step = undefined
      grant.calls.clear()
    } else if (event.type === 'step/start') {
      if (grant.turn === undefined && index(data.turn)) grant.turn = data.turn
      if (index(data.turn) && data.turn === grant.turn && index(data.step)) grant.step = data.step
      else grant.step = undefined
    } else if (event.type === 'user/message') {
      if (typeof grant.requestId === 'string' && grant.requestId && data.source?.kind === 'user'
        && data.source.rpcId === grant.requestId && index(grant.turn) && index(grant.step)) {
        grant.admitted = { turn: grant.turn, step: grant.step }
      } else if (grant.admitted) clear(id)
    } else if (event.type === 'tool/call' && grant.admitted && data.turn === grant.admitted.turn
      && data.turn === grant.turn && data.step === grant.step && data.step >= grant.admitted.step && typeof data.callId === 'string') {
      if (grant.calls.size >= 64) grant.calls.delete(grant.calls.keys().next().value)
      grant.calls.set(data.callId, { turn: data.turn, step: data.step })
    } else if (event.type === 'turn/end' && grant.admitted?.turn === data.turn) clear(id)
    else if (event.type === 'tool/result') grant.calls.delete(data.message?.source?.callId)
  }
  function consume(id, plan, execution) {
    prune()
    const grant = grants.get(id)
    const call = grant?.calls.get(execution?.rootCallId ?? execution?.callId)
    if (!grant?.accepted || !grant.admitted || !call || call.turn !== grant.admitted.turn
      || call.turn !== grant.turn || call.step < grant.admitted.step || call.step !== grant.step
      || grant.fingerprint !== plan.fingerprint || !sameTarget(grant.target, plan.target)) return false
    clear(id)
    return true
  }
  return { capture, consume, event, clear, prune }
}
