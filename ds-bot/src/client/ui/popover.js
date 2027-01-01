// Canonical anchored popover / menu carrier (`PopoverMenu`, `useAnchoredMenu`,
// `useInlineMenu`, `Collapse`), re-exporting lightweight hover & scroll-fade
// primitives from `ui/hover.js` and `ui/scroll-fade.js`.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { ownedPopups, registerPopupOwner } from '../popup-ownership.js'
import { Collapse } from './collapse.js'
import { measureScrollFade, useScrollFade } from './scroll-fade.js'

export { Collapse }
export { HOVER_TIMING, HoverTip, TIP_EXIT_MS, createHoverGroup, measureTipPlace, useHoverIntent } from './hover.js'
export { measureScrollFade, useScrollFade }

export const MENU_EXIT_MS = 120

// A menu that opens under its trigger, or above when the window has no room below.
// A click outside, Escape, or scrolling the page or a trigger ancestor closes it.
export function useAnchoredMenu(minWidth = 240, align = 'right', onDismiss, getUpperEdge, room = 260) {
  const [anchor, setAnchor] = useState(null)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, MENU_EXIT_MS)
  const button = useRef(null)
  const menu = useRef(null)
  const scrollPositions = useRef(new Map())
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  useLayoutEffect(() => registerPopupOwner(button, menu), [button, menu])
  const tick = useViewport(anchor !== null || Boolean(shownPlace))
  const close = () => { setAnchor(null); setPlace(null) }
  const dismiss = (reason) => {
    close()
    dismissRef.current?.(reason)
  }
  useEffect(() => {
    if (place === null) return undefined
    const onDown = (event) => {
      if (menu.current?.contains(event.target) || button.current?.contains(event.target)
        || (menu.current && ownedPopups([menu.current]).some(popup => popup.contains(event.target)))) return
      dismiss('outside')
    }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    const onScroll = ({ target }) => {
      if (target !== document && !(target instanceof Element)) return
      if (menu.current?.contains(target)) return
      if (target === document || target === document.scrollingElement || target.contains(button.current)) {
        const scroller = target === document ? document.scrollingElement : target
        const before = scrollPositions.current.get(scroller)
        // Scrolling the trigger into view can deliver its event after the menu opens.
        if (before && Number.isFinite(before[0]) && before[0] === scroller.scrollLeft && before[1] === scroller.scrollTop) return
        dismiss('scroll')
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [place])
  useEscape(() => { dismiss('escape'); button.current?.focus() }, place !== null, { priority: ESCAPE_PRIORITY.MENU })
  const open = () => {
    const positions = new Map()
    for (let node = button.current?.parentElement; node; node = node.parentElement) positions.set(node, [node.scrollLeft, node.scrollTop])
    const page = document.scrollingElement
    if (page) positions.set(page, [page.scrollLeft, page.scrollTop])
    scrollPositions.current = positions
    setAnchor({})
  }
  // Re-reads the trigger's rect whenever the visible viewport moves: the menu
  // tracks its anchor through the on-screen keyboard, not past it.
  useLayoutEffect(() => {
    if (anchor === null || !button.current) return
    const rect = button.current.getBoundingClientRect()
    const width = Math.min(Math.max(minWidth, rect.width), window.innerWidth - 16)
    const rawLeft = align === 'left' ? rect.left : rect.right - width
    const left = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8))
    const below = viewBottom() - rect.bottom
    const upperEdge = getUpperEdge?.(button.current)
    const above = Number.isFinite(upperEdge) ? Math.min(upperEdge, rect.top) : rect.top
    const originX = align === 'left' ? 'left' : 'right'
    setPlace(below >= room || below >= above
      ? { left, width, top: rect.bottom + 4, maxHeight: below - 16, '--bt-origin': `top ${originX}` }
      : { left, width, bottom: viewBottom() - above + (above === rect.top ? 4 : 8), maxHeight: above - 16, '--bt-origin': `bottom ${originX}` })
  }, [anchor, tick, minWidth, align, getUpperEdge, room])
  return { isOpen: place !== null, shownPlace, leaving, button, menu, open, close }
}

// The same menu opened in the flow under its trigger, so what follows it moves with it.
export function useInlineMenu() {
  const [isOpen, setOpen] = useState(false)
  const root = useRef(null)
  const button = useRef(null)
  const menu = useRef(null)
  const close = () => setOpen(false)
  useEffect(() => {
    if (!isOpen) return undefined
    const onDown = (event) => { if (!root.current?.contains(event.target)) close() }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [isOpen])
  useEscape(() => { close(); button.current?.focus() }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
  return { isOpen, root, button, menu, open: () => setOpen(true), close }
}

// Declarative portal popover menu backed by `useAnchoredMenu`, with scroll-edge fades
// when capped height clips overflow items.
export function PopoverMenu({
  id,
  menuRef,
  place,
  leaving = false,
  label,
  role = 'menu',
  className = '',
  style = null,
  portalTarget,
  children,
}) {
  // An explicit null waits for the inline host, preserving child state on resize.
  const target = portalTarget === undefined ? globalThis.document?.body : portalTarget
  const scrollRef = useRef(null)
  useScrollFade(scrollRef, { axis: 'y', active: Boolean(place && target) && !leaving })
  if (!place || !target) return null
  const up = place.bottom !== undefined
  const classes = ['bt-menu', up ? 'bt-menu-up' : '', className].filter(Boolean).join(' ')
  return createPortal(h('div', {
    id,
    ref: menuRef,
    className: classes,
    role,
    'aria-label': label,
    'data-leaving': leaving ? '' : undefined,
    style: style ? { ...place, ...style } : place,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, children)), target)
}
