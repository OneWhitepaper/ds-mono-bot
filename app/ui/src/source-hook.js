import { useRef, useSyncExternalStore } from 'react'

// A new selector can pick a different field even if the store hasn't published a snapshot.
export function useSelect(source, selector) {
  const kept = useRef(null)
  const read = () => {
    const snapshot = source.getSnapshot()
    const last = kept.current
    if (last && Object.is(last.snapshot, snapshot) && last.selector === selector) return last.value
    const value = selector(snapshot)
    kept.current = { snapshot, selector, value }
    return value
  }
  return useSyncExternalStore(source.subscribe, read, read)
}

export function createSourceHook(source) {
  return function useSource(selector) {
    return useSelect(source, selector)
  }
}
