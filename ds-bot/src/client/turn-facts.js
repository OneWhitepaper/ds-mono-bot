import { useEffect, useState } from 'react'

const EMPTY_TURN_FACTS = { turns: undefined, openTurn: undefined }

export function useTurnFacts(sessionId, actions, active = true) {
  const [facts, setFacts] = useState(() => (active ? actions.turnFacts(sessionId) : EMPTY_TURN_FACTS))
  useEffect(() => {
    if (!active) {
      setFacts(EMPTY_TURN_FACTS)
      return undefined
    }
    let live = true
    const read = () => {
      if (!live) return
      const next = actions.turnFacts(sessionId)
      setFacts(current => (current.turns === next.turns && current.openTurn === next.openTurn ? current : next))
    }
    read()
    const off = actions.watchTurns(sessionId, read)
    return () => { live = false; off() }
  }, [sessionId, actions, active])
  return facts
}
