import { useLayoutEffect, useRef, useState } from 'react'
import { call } from '../api.js'
import { hostText } from '../i18n.js'
import { onChanged } from './state.js'

const MUTATIONS = new Set(['save', 'script-save', 'edit', 'rename', 'delete', 'restore', 'undo', 'keep-fix', 'add-path'])
const ACTIVITY = new Set(['run', 'resume', 'cancel'])

export function useWorkflowRequest(scope, readOnly) {
  const pending = useRef(null)
  const current = useRef({ scope, readOnly, mounted: true })
  current.current = { scope, readOnly, mounted: current.current.mounted }
  const [state, setState] = useState({ scope, busy: false, error: '' })
  useLayoutEffect(() => {
    current.current.mounted = true
    return () => {
      current.current.mounted = false
      pending.current?.abort()
      pending.current = null
    }
  }, [scope])
  const cancel = () => {
    pending.current?.abort()
    pending.current = null
    setState({ scope, busy: false, error: '' })
  }
  const run = async (action, payload, accept, { write = true } = {}) => {
    if (!current.current.mounted || current.current.scope !== scope || (write && current.current.readOnly) || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setState({ scope, busy: true, error: '' })
    try {
      const value = await call(`workflow-${action}`, payload, controller.signal)
      if (pending.current !== controller || !current.current.mounted || current.current.scope !== scope) return
      accept?.(value)
      if (MUTATIONS.has(action) || ACTIVITY.has(action)) onChanged(payload.sessionId)
    } catch (error) {
      if (pending.current === controller && current.current.mounted && current.current.scope === scope && error?.name !== 'AbortError') setState({ scope, busy: false, error: hostText(error?.message ?? 'Request failed') })
    } finally {
      if (pending.current === controller) {
        pending.current = null
        if (current.current.mounted && current.current.scope === scope) setState(previous => ({ ...previous, busy: false }))
      }
    }
  }
  return { busy: state.scope === scope && state.busy, error: state.scope === scope ? state.error : '', run, cancel }
}
