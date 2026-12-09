import { useEffect, useMemo, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const nonblank = value => typeof value === 'string' && value.trim() !== ''

function changeFile(file) {
  if (!nonblank(file?.path) || count(file.index) === null) {
    throw new TypeError('Invalid workspace change file')
  }
  return {
    index: file.index,
    path: file.path,
    name: nonblank(file.display) ? file.display : file.path,
    added: count(file.added),
    deleted: count(file.deleted),
    binary: file.binary === true,
    oversized: file.oversized === true,
  }
}

function changeSummary(value, { sessionId, seq }) {
  if (value?.sessionId !== sessionId || value.seq !== seq || !Array.isArray(value.files)) {
    throw new TypeError('Invalid workspace change summary')
  }
  if (!value.files.length) return null
  const total = count(value.total)
  return {
    turn: count(value.turn),
    total: total !== null && total >= value.files.length ? total : null,
    added: count(value.added),
    deleted: count(value.deleted),
    files: value.files.map(changeFile),
  }
}

export function useAgentSummaryChanges({ sessionId, seq, enabled }) {
  const [snapshot, setSnapshot] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const request = useMemo(() => enabled && nonblank(sessionId) && count(seq) !== null
    ? { sessionId, seq, attempt }
    : null, [enabled, sessionId, seq, attempt])

  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const update = (status, summary = null) => {
      if (!controller.signal.aborted) setSnapshot({ request, status, summary })
    }
    const { sessionId: target, seq: targetSeq } = request
    void call('workspace-changes', { sessionId: target, seq: targetSeq }, controller.signal)
      .then(value => {
        const summary = changeSummary(value, request)
        update(summary ? 'ready' : 'unavailable', summary)
      })
      .catch(error => update(
        error?.code === 'bot/stale' || error?.code === 'bot/not-found' ? 'unavailable' : 'error',
      ))
    return () => controller.abort()
  }, [request])

  const current = request && snapshot?.request === request ? snapshot : null
  return {
    status: current?.status ?? (request ? 'loading' : 'idle'),
    summary: current?.summary ?? null,
    retry: () => setAttempt(value => value + 1),
  }
}
