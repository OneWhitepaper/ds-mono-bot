import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'

const EMPTY_LIST = []

export const isActiveBackgroundJob = item => item?.status === 'running' || item?.status === 'stopping'
export const backgroundJobTitle = item => item.description || item.label || item.id

export function useClassicBackgroundJobs(sessionId, feed, enabled = true) {
  const [snapshot, setSnapshot] = useState(null)
  const scope = useRef(null)

  const refresh = useCallback(async () => {
    const current = scope.current
    if (!enabled || !sessionId || current?.sessionId !== sessionId || current.feed !== feed) return
    // Frequent job output notices must not cancel a list request before it can settle.
    if (current.request) {
      current.refreshPending = true
      return
    }
    const request = new AbortController()
    current.request = request
    try {
      const res = await call('job-list', { sessionId }, request.signal)
      if (!request.signal.aborted) setSnapshot({ sessionId, feed, jobs: Array.isArray(res?.jobs) ? res.jobs : EMPTY_LIST })
    } catch {
      if (!request.signal.aborted) setSnapshot({ sessionId, feed, error: true })
    } finally {
      current.request = null
      if (!request.signal.aborted && current.refreshPending) {
        current.refreshPending = false
        void refresh()
      }
    }
  }, [enabled, sessionId, feed])

  useEffect(() => {
    if (!enabled || !sessionId) {
      setSnapshot(null)
      return undefined
    }
    const current = { sessionId, feed }
    scope.current = current
    void refresh()
    const off = feed?.on?.((event, data) => {
      if (event === 'jobs' && (!data?.sessionId || data.sessionId === sessionId)) void refresh()
      if (event === 'hello' && data?.resumed !== true) void refresh()
    })
    return () => {
      scope.current = null
      current.request?.abort()
      off?.()
    }
  }, [enabled, sessionId, feed, refresh])

  const current = enabled && snapshot?.sessionId === sessionId && snapshot?.feed === feed ? snapshot : null
  return {
    jobs: current?.jobs ?? EMPTY_LIST,
    loading: enabled && Boolean(sessionId) && !current,
    error: current?.error === true,
    refresh,
  }
}
