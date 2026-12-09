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
      if (!pending.current?.onCommitted) pending.current?.controller.abort()
      pending.current = null
    }
  }, [scope])
  const cancel = () => {
    pending.current?.controller.abort()
    pending.current = null
    setState({ scope, busy: false, error: '' })
  }
  const isCurrent = operation => pending.current === operation && current.current.mounted && current.current.scope === scope
  const run = async (action, payload, accept, { write = true, onCommitted, onSettled } = {}) => {
    if (!current.current.mounted || current.current.scope !== scope || (write && current.current.readOnly) || pending.current) { onSettled?.(); return }
    const controller = new AbortController()
    const operation = { controller, onCommitted }
    pending.current = operation
    setState({ scope, busy: true, error: '' })
    try {
      const value = await call(`workflow-${action}`, payload, controller.signal)
      const notify = () => {
        if (MUTATIONS.has(action) || ACTIVITY.has(action)) onChanged(payload.sessionId)
      }
      if (onCommitted) {
        try {
          onCommitted(value)
          if (isCurrent(operation)) accept?.(value)
        } finally { notify() }
      } else if (isCurrent(operation)) {
        accept?.(value)
        notify()
      }
    } catch (error) {
      if (isCurrent(operation) && error?.name !== 'AbortError') setState({ scope, busy: false, error: hostText(error?.message ?? 'Request failed') })
    } finally {
      if (isCurrent(operation)) setState(previous => ({ ...previous, busy: false }))
      if (pending.current === operation) pending.current = null
      onSettled?.()
    }
  }
  return { busy: state.scope === scope && state.busy, error: state.scope === scope ? state.error : '', run, cancel }
}
