import { useEffect, useState } from 'react'

const EMPTY_TURN_FACTS = { turns: undefined, openTurn: undefined }

export function useTurnFacts(sessionId, actions, active = true) {
  const [state, setState] = useState(() => ({ sessionId, actions, facts: active ? actions.turnFacts(sessionId) : EMPTY_TURN_FACTS }))
  useEffect(() => {
    if (!active) {
      setState({ sessionId, actions, facts: EMPTY_TURN_FACTS })
      return undefined
    }
    let live = true
    const read = () => {
      if (!live) return
      const next = actions.turnFacts(sessionId)
      setState(current => (current.sessionId === sessionId && current.actions === actions && current.facts.turns === next.turns && current.facts.openTurn === next.openTurn && current.facts.workflowActivity?.turn === next.workflowActivity?.turn && current.facts.workflowActivity?.key === next.workflowActivity?.key && current.facts.workflowCaptureTurn === next.workflowCaptureTurn ? current : { sessionId, actions, facts: next }))
    }
    read()
    const off = actions.watchTurns(sessionId, read)
    return () => { live = false; off() }
  }, [sessionId, actions, active])
  return active && state.sessionId === sessionId && state.actions === actions ? state.facts : EMPTY_TURN_FACTS
}
