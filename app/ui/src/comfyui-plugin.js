import { useCallback, useEffect, useRef, useState } from 'react'
import { comfyRequest } from './comfyui-api.js'
import { comfyText as text } from './comfyui-copy.js'
import { runtimeActive } from './comfyui-status.js'

export function useComfyPlugin(active, available = true) {
  const [data, setData] = useState(null)
  const [failure, setFailure] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const activeRequest = useRef(null)
  const activeMutation = useRef(false)
  const alive = useRef(true)
  const refresh = useCallback(async () => {
    if (!alive.current || !available) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    try {
      const result = await comfyRequest('status', {}, controller.signal)
      if (!controller.signal.aborted) { setData(result); setFailure('') }
    } catch (failure) {
      if (!controller.signal.aborted) setFailure(failure.message)
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null
    }
  }, [available])
  useEffect(() => {
    alive.current = true
    void refresh()
    return () => { alive.current = false; activeRequest.current?.abort() }
  }, [refresh])
  const installing = ['install', 'installManaged', 'installManagedDefault', 'repairManaged'].includes(busy)
    || runtimeActive.has(data?.runtime?.managed?.state)
  useEffect(() => {
    if (!available || (!active && !installing)) return undefined
    if (!activeRequest.current) void refresh()
    const timer = setInterval(() => { if (!activeRequest.current) void refresh() }, 3500)
    return () => clearInterval(timer)
  }, [active, available, installing, refresh])
  const request = useCallback(async (action, args, onSuccess, successNotice) => {
    const interrupt = action === 'runtime' && args?.operation === 'cancel'
    if (!available || (activeMutation.current && !interrupt)) return
    if (!interrupt) {
      activeMutation.current = true
      setBusy(args?.operation || action)
    }
    setError('')
    setNotice('')
    try {
      const result = await comfyRequest(action, args)
      if (alive.current) {
        if (['install', 'enable', 'disable'].includes(action) && result?.enabled !== undefined) setData(result)
        if (action === 'runtime' && result?.managed) setData(previous => previous ? { ...previous, runtime: result } : previous)
        const instance = action === 'connect' ? result : action === 'detectExternal' ? result?.instance : null
        if (instance?.id) setData(previous => previous ? {
          ...previous, instances: [...(previous.instances ?? []).filter(item => item.id !== instance.id), instance],
        } : previous)
        if (action === 'disconnect' && result === true) setData(previous => previous ? {
          ...previous, instances: (previous.instances ?? []).filter(item => item.id !== args.instanceId),
        } : previous)
        const updated = action === 'addWorkflows' ? result.added : action === 'import' ? result
          : ['configure', 'compile', 'publish', 'unpublish'].includes(action) ? [result] : []
        if (updated.length) setData(previous => {
          const workflows = new Map(previous.workflows.map(item => [item.id, item]))
          for (const workflow of updated) workflows.set(workflow.id, workflow)
          return { ...previous, workflows: [...workflows.values()] }
        })
        if (action === 'trial') setData(previous => ({ ...previous, workflows: previous.workflows.map(workflow =>
          workflow.id === result.workflowId ? { ...workflow, lastTrial: result, previewUrl: null } : workflow) }))
        void refresh()
        if (successNotice) setNotice(text(successNotice))
        onSuccess?.(result)
      }
      return result
    } catch (failure) {
      if (alive.current) setError(failure.message)
    } finally {
      if (!interrupt) {
        activeMutation.current = false
        if (alive.current) setBusy('')
      }
    }
  }, [available, refresh])
  const clearMessages = useCallback(() => { setNotice(''); setError('') }, [])
  return { data, failure, error, notice, busy, request, refresh, clearMessages }
}
