// Adapted from DeepSeek Harness dsh-v0.2.3-alpha.4 TurnNavigator.tsx (MIT; see NOTICE).
import { createElement as h, Fragment, memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { reducedMotion, useLinger } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { MENU_EXIT_MS, PopoverMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { getAppLocale } from './locale.js'

const TURN_SPACING_PX = 10
const RAIL_INSET_PX = 6
const FADE_PX = 24
const OVERSCAN = 3
const PREVIEW_HEIGHT = 100
const PREVIEW_WIDTH = 300
const EMPTY_VIEW = { top: 0, height: 0 }
const noop = () => {}
const subscribeLocale = notify => getAppLocale()?.subscribe(notify) ?? noop
const localeRevision = () => getAppLocale()?.getSnapshot().revision ?? 0

const markCenter = index => index * TURN_SPACING_PX + RAIL_INSET_PX
const railHeight = count => count ? markCenter(count - 1) + RAIL_INSET_PX : 0

function railRange(top, height, count, focused, tabIndex) {
  if (!height) return []
  const first = Math.max(0, Math.floor((top - RAIL_INSET_PX) / TURN_SPACING_PX) - OVERSCAN)
  const last = Math.min(count - 1, Math.ceil((top + height - RAIL_INSET_PX) / TURN_SPACING_PX) + OVERSCAN)
  const indexes = new Set()
  for (let index = first; index <= last; index += 1) indexes.add(index)
  // Keep the keyboard target mounted if wheel scrolling takes it off screen.
  indexes.add(tabIndex)
  if (focused !== undefined) {
    for (let index = Math.max(0, focused - 1); index <= Math.min(count - 1, focused + 1); index += 1) indexes.add(index)
  }
  return [...indexes].sort((left, right) => left - right)
}

function revealMark(node, index, center, behavior) {
  if (!node?.clientHeight) return
  const mark = markCenter(index)
  const height = node.clientHeight
  const top = node.scrollTop
  const inset = Math.min(FADE_PX, height / 3)
  if (!center && mark >= top + inset && mark <= top + height - inset) return
  const target = Math.max(0, Math.min(node.scrollHeight - height, mark - height / 2))
  if (target === top) return
  if (behavior === 'smooth' && !reducedMotion()) node.scrollTo({ top: target, behavior: 'smooth' })
  else node.scrollTop = target
}

function placePreview(scroller, rail, trigger) {
  if (!scroller || !rail || !trigger) return null
  const pane = scroller.getBoundingClientRect()
  const frame = rail.getBoundingClientRect()
  const mark = trigger.getBoundingClientRect()
  if (mark.bottom <= frame.top || mark.top >= frame.bottom) return null
  const right = mark.left - 10
  const width = Math.min(PREVIEW_WIDTH, right - Math.max(8, pane.left + 8))
  if (width < 160) return null
  const upper = Math.max(8, pane.top + 8)
  const lower = Math.min(scroller.ownerDocument.defaultView.innerHeight - 8, pane.bottom - 8)
  const maxHeight = Math.min(PREVIEW_HEIGHT, lower - upper)
  if (maxHeight < 36) return null
  const top = Math.max(upper, Math.min((mark.top + mark.bottom - maxHeight) / 2, lower - maxHeight))
  return { left: right - width, top, width, maxHeight }
}

export const NativeTurnRail = memo(function NativeTurnRail({ items, activeTurn, busyTurn, onNavigate, scrollerRef, previewContent }) {
  useSyncExternalStore(subscribeLocale, localeRevision, localeRevision)
  const [view, setView] = useState(EMPTY_VIEW)
  const [focusedTurn, setFocusedTurn] = useState(null)
  const [preview, setPreview] = useState(null)
  const [shown, leaving] = useLinger(preview, MENU_EXIT_MS)
  const previewId = useId()
  const rail = useRef(null)
  const pointerInside = useRef(false)
  const previousFollow = useRef(null)
  const pendingFocus = useRef(null)
  const currentPreview = useRef(null)
  const hasRail = items.length >= 2
  const turnIndexes = useMemo(() => new Map(items.map((item, index) => [item.turn, index])), [items])
  const activeIndex = turnIndexes.get(activeTurn)
  const focusedIndex = turnIndexes.get(focusedTurn)
  const tabIndex = focusedIndex ?? activeIndex ?? 0
  const measure = useCallback(() => {
    const node = rail.current
    if (!node) return
    const { scrollTop: top, clientHeight: height } = node
    setView(previous => previous.top === top && previous.height === height ? previous : { top, height })
  }, [])
  const close = useCallback(() => {
    currentPreview.current = null
    setPreview(null)
  }, [])
  useEscape(close, preview !== null, { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  useLayoutEffect(() => {
    const node = rail.current
    if (!hasRail || !node) return undefined
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    resize?.observe(node)
    measure()
    return () => {
      resize?.disconnect()
      previousFollow.current = null
      pendingFocus.current = null
      pointerInside.current = false
    }
  }, [hasRail, measure])

  useLayoutEffect(() => {
    if (view.height <= 0) {
      previousFollow.current = null
      return
    }
    if (activeIndex === undefined || pointerInside.current || focusedIndex !== undefined) return
    const previous = previousFollow.current
    if (previous?.index === activeIndex && previous.count === items.length && previous.height === view.height) return
    previousFollow.current = { index: activeIndex, count: items.length, height: view.height }
    const behavior = previous?.count === items.length && previous.height === view.height ? 'smooth' : 'instant'
    revealMark(rail.current, activeIndex, previous === null, behavior)
    if (behavior === 'instant') measure()
  }, [activeIndex, focusedIndex, items.length, measure, view.height])

  useLayoutEffect(() => {
    const turn = pendingFocus.current
    if (turn === null) return
    const index = turnIndexes.get(turn)
    const button = index === undefined ? null : rail.current?.querySelector(`[data-turn-nav-index="${index}"]`)
    if (button) {
      pendingFocus.current = null
      button.focus({ preventScroll: true })
    }
  }, [focusedIndex, turnIndexes, view])

  useLayoutEffect(() => {
    const node = scrollerRef.current
    if (!node || !preview) return undefined
    const window = node.ownerDocument.defaultView
    const width = node.clientWidth
    const height = node.clientHeight
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (node.clientWidth !== width || node.clientHeight !== height) close()
    }) : null
    resize?.observe(node)
    node.addEventListener('scroll', close, { passive: true })
    window.addEventListener('resize', close)
    return () => {
      resize?.disconnect()
      node.removeEventListener('scroll', close)
      window.removeEventListener('resize', close)
    }
  }, [close, preview, scrollerRef])

  if (!hasRail) return null
  const total = railHeight(items.length)
  const indexes = railRange(view.top, view.height, items.length, focusedIndex, tabIndex)
  const show = (trigger, item) => {
    if (currentPreview.current === item.turn) return
    const place = placePreview(scrollerRef.current, rail.current, trigger)
    if (!place) return
    const content = previewContent ? previewContent(item) : item
    currentPreview.current = item.turn
    setPreview({ turn: item.turn, place, prompt: content?.prompt, response: content?.response })
  }
  const moveFocus = (event, index) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
    if (next === index) return
    const turn = items[next].turn
    pendingFocus.current = turn
    setFocusedTurn(turn)
    revealMark(rail.current, next, false, 'instant')
    measure()
  }

  return h(Fragment, null,
    h('nav', {
      className: 'dsb-turn-nav', 'aria-label': t('Conversation navigation'),
      onPointerEnter: () => { pointerInside.current = true },
      onPointerLeave: () => { pointerInside.current = false; close() },
    }, h('div', {
      ref: rail, className: 'dsb-turn-nav-ticks',
      'data-fade-top': view.top > 1 ? '' : undefined,
      'data-fade-bottom': view.top < total - view.height - 1 ? '' : undefined,
      onScroll: () => { measure(); if (pointerInside.current) close() },
      onWheel: close,
    }, h('div', { className: 'dsb-turn-nav-marks', style: { height: total } }, indexes.map(index => {
      const item = items[index]
      if (!item) return null
      const { turn } = item
      const loaded = item.anchor.kind === 'loaded'
      return h('button', {
        key: turn, type: 'button', 'data-turn-nav-tick': '', 'data-turn-nav-turn': turn, 'data-turn-nav-index': index,
        'data-unloaded': loaded ? undefined : '', 'data-preview': preview?.turn === turn ? '' : undefined,
        'aria-current': turn === activeTurn ? 'location' : undefined, 'aria-busy': turn === busyTurn ? true : undefined,
        'aria-label': t(loaded ? 'Jump to turn {turn}' : 'Load and jump to turn {turn}', { turn }),
        'aria-describedby': preview?.turn === turn ? previewId : undefined, tabIndex: index === tabIndex ? 0 : -1,
        style: { transform: `translateY(${markCenter(index) - TURN_SPACING_PX / 2}px)` },
        onPointerMove: event => { if (event.pointerType !== 'touch') show(event.currentTarget, item) },
        onFocus: event => {
          setFocusedTurn(turn)
          if (event.currentTarget.matches(':focus-visible')) show(event.currentTarget, item)
        },
        onBlur: () => { setFocusedTurn(null); close() },
        onKeyDown: event => moveFocus(event, index),
        onClick: () => { close(); onNavigate(item) },
      })
    })))),
    shown && turnIndexes.has(shown.turn) ? h(PopoverMenu, {
      id: previewId, place: shown.place, leaving, role: 'tooltip', className: 'dsb-turn-nav-preview',
    },
    h('div', { className: 'dsb-turn-nav-prompt' }, shown.prompt || t('Turn {turn}', { turn: shown.turn })),
    shown.response ? h('div', { className: 'dsb-turn-nav-response' }, shown.response) : null) : null)
})
