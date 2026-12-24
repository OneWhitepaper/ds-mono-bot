import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { desktopSidebarMetrics } from './agent-layout.js'
import { createSourceHook } from './source-hook.js'

const NARROW_MEDIA_QUERY = '(max-width: 768px)'

export function useCaptionClearance(mainRef) {
  useLayoutEffect(() => {
    const main = mainRef.current
    const win = main?.ownerDocument?.defaultView
    const platform = win?.navigator?.platform ?? ''
    const windows = /^win/iu.test(platform) && win.navigator.windowControlsOverlay
    if (!windows && !/^mac/iu.test(platform)) return undefined

    // On Windows the right panel moves this edge, and on macOS the left sidebar moves it.
    const property = windows ? '--dsb-chat-right-gap' : '--dsb-chat-left-gap'
    const sync = () => {
      const rect = main.getBoundingClientRect()
      const gap = Math.max(0, windows ? win.innerWidth - rect.right : rect.left)
      main.style.setProperty(property, `${gap}px`)
    }
    const resize = new win.ResizeObserver(sync)
    resize.observe(main)
    win.addEventListener('resize', sync)
    sync()
    return () => {
      resize.disconnect()
      win.removeEventListener('resize', sync)
      main.style.removeProperty(property)
    }
  }, [mainRef])
}

export function readNarrowViewport(win = typeof window === 'undefined' ? null : window) {
  if (!win) return false
  if (typeof win.matchMedia === 'function') {
    const mql = win.matchMedia(NARROW_MEDIA_QUERY)
    if (typeof mql?.matches === 'boolean') return mql.matches
  }
  return typeof win.innerWidth === 'number' ? win.innerWidth <= 768 : false
}

// Subscribes ONLY to crossing the 768px narrow breakpoint via `matchMedia`, so continuous
// window resizing within desktop or narrow ranges never re-renders `<App>`.
export function useNarrowViewport(win = typeof window === 'undefined' ? null : window) {
  const [isNarrow, setIsNarrow] = useState(() => readNarrowViewport(win))
  useEffect(() => {
    if (!win) return undefined
    let current = readNarrowViewport(win)
    setIsNarrow(prev => (prev === current ? prev : current))
    if (typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(NARROW_MEDIA_QUERY)
      if (mql) {
        const onChange = (event) => {
          const next = typeof event?.matches === 'boolean' ? event.matches : Boolean(mql.matches)
          if (next === current) return
          current = next
          setIsNarrow(next)
        }
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onChange)
          return () => mql.removeEventListener('change', onChange)
        }
        if (typeof mql.addListener === 'function') {
          mql.addListener(onChange)
          return () => mql.removeListener(onChange)
        }
      }
    }
    const onResize = () => {
      const next = typeof win.innerWidth === 'number' ? win.innerWidth <= 768 : false
      if (next === current) return
      current = next
      setIsNarrow(next)
    }
    win.addEventListener?.('resize', onResize)
    return () => win.removeEventListener?.('resize', onResize)
  }, [win])
  return isNarrow
}

function buildOwnFrameSnapshot({ isNarrow, sidebarWidth, drawerOpen, agent, classicHidden }) {
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const metrics = desktopSidebarMetrics(sidebarWidth, vw, agent, isNarrow)
  return {
    ...metrics,
    collapsedWidth: isNarrow && drawerOpen ? 88 : 0,
    conversationWidth: agent ? (isNarrow || classicHidden ? 0 : metrics.sidebarWidth) : null,
  }
}

// Bot mode renders `.dsb-frame[data-surface=bot]` as a single column and lets TeamSidebar's
// portalled `.bt-leftcol` own left offset via `chatRoom.setLeft(pushed)`. Keeping collapsedWidth
// at 0 on desktop makes `chatRoom.setLeft` the single source of truth for both layout and drag.
// Backed by an external store so resize updates reach `useFrame` subscribers without re-rendering `<App>`.
function createFrameStore(params) {
  const listeners = new Set()
  let snap = buildOwnFrameSnapshot(params)
  let raf = 0
  const syncSnap = () => {
    const next = buildOwnFrameSnapshot(params)
    if (next.viewport === snap.viewport && next.sidebarWidth === snap.sidebarWidth && next.collapsedWidth === snap.collapsedWidth
      && next.leadingWidth === snap.leadingWidth && next.conversationWidth === snap.conversationWidth) return false
    snap = next
    return true
  }
  const refresh = () => {
    if (!syncSnap()) return
    for (const listener of listeners) listener()
  }
  const onResize = () => {
    if (typeof requestAnimationFrame === 'function') {
      if (raf) return
      raf = requestAnimationFrame(() => { raf = 0; refresh() })
    } else {
      refresh()
    }
  }
  return {
    update(next) {
      params = next
      refresh()
    },
    getSnapshot: () => snap,
    subscribe: (listener) => {
      if (listeners.size === 0) {
        syncSnap()
        if (typeof window !== 'undefined') window.addEventListener('resize', onResize)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          if (typeof window !== 'undefined') window.removeEventListener('resize', onResize)
          if (raf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(raf); raf = 0 }
        }
      }
    },
  }
}

export function useDesktopFrame({ isNarrow, sidebarWidth, drawerOpen, agent, classicHidden }) {
  const ref = useRef(null)
  if (!ref.current) ref.current = createFrameStore({ isNarrow, sidebarWidth, drawerOpen, agent, classicHidden })
  const store = ref.current
  useLayoutEffect(() => {
    store.update({ isNarrow, sidebarWidth, drawerOpen, agent, classicHidden })
  }, [store, isNarrow, sidebarWidth, drawerOpen, agent, classicHidden])
  return useMemo(() => createSourceHook(store), [store])
}
