import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { reducedMotion } from '../../../ds-bot/src/client/effects.js'

const EDGE = 2
const EMPTY = { range: null, previousDisabled: true, nextDisabled: true }

const direction = node => node.ownerDocument.defaultView.getComputedStyle(node).direction === 'rtl' ? -1 : 1
const clamp = (value, max) => Math.max(0, Math.min(max, value))

function stripGeometry(node) {
  const max = node.scrollWidth - node.clientWidth
  if (max <= EDGE) return null
  const sign = direction(node)
  const offset = sign * node.scrollLeft
  const left = node.getBoundingClientRect().left + node.clientLeft
  const right = left + node.clientWidth
  const items = Array.from(node.children, child => {
    const rect = child.getBoundingClientRect()
    return {
      start: offset + (sign === 1 ? rect.left - left : right - rect.right),
      width: rect.width,
    }
  })
  return { max, sign, offset: clamp(offset, max), items }
}

function stops({ max, items }) {
  const first = items[0]?.start ?? 0
  return [...new Set([0, ...items.map(item => clamp(item.start - first, max)), max])]
}

function scrollTo(node, sign, offset) {
  node.scrollTo({ left: sign * offset, behavior: reducedMotion() ? 'instant' : 'smooth' })
}

export function useImageStrip({ active, itemCount, resetKey }) {
  const [node, ref] = useState(null)
  const [view, setView] = useState(EMPTY)
  const [dragging, setDragging] = useState(false)
  const reset = useRef({ node: null, key: resetKey })
  const target = useRef(null)

  const measure = useCallback(() => {
    const geometry = active && node && stripGeometry(node)
    if (!geometry) {
      setView(EMPTY)
      return
    }
    const { offset, items, max } = geometry
    const end = offset + node.clientWidth
    const visible = items.flatMap(({ start, width }, index) => {
      const center = start + width / 2
      return center >= offset - EDGE && center <= end + EDGE ? [index + 1] : []
    })
    const from = visible[0]
    const to = visible.at(-1)
    const previousDisabled = offset <= EDGE
    const nextDisabled = max - offset <= EDGE
    if (target.current !== null && Math.abs(offset - target.current) <= EDGE) target.current = null
    setView(current => current.range?.from === from && current.range?.to === to
      && current.previousDisabled === previousDisabled && current.nextDisabled === nextDisabled
      ? current
      : { range: from === undefined ? null : { from, to }, previousDisabled, nextDisabled })
  }, [active, node])

  useLayoutEffect(() => {
    if (!node || !active) {
      measure()
      return
    }
    if (reset.current.node !== node || reset.current.key !== resetKey) {
      reset.current = { node, key: resetKey }
      target.current = null
      node.scrollTo({ left: 0, behavior: 'instant' })
    }
    measure()
    const Observer = node.ownerDocument.defaultView.ResizeObserver
    if (!Observer) return
    const observer = new Observer(() => {
      target.current = null
      measure()
    })
    observer.observe(node)
    for (const child of node.children) observer.observe(child)
    return () => observer.disconnect()
  }, [active, node, itemCount, resetKey, measure])

  const move = useCallback(delta => {
    const geometry = active && node && stripGeometry(node)
    if (!geometry) return false
    const offset = target.current ?? geometry.offset
    const positions = stops(geometry)
    const next = delta > 0
      ? positions.find(left => left > offset + EDGE)
      : positions.findLast(left => left < offset - EDGE)
    if (next !== undefined) {
      target.current = next
      scrollTo(node, geometry.sign, next)
    }
    return true
  }, [active, node])
  const previous = useCallback(() => move(-1), [move])
  const next = useCallback(() => move(1), [move])
  const onKeyDown = useCallback(event => {
    if (!node || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (move((event.key === 'ArrowRight' ? 1 : -1) * direction(node))) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, [node, move])

  useLayoutEffect(() => {
    setDragging(false)
    if (!active || !node) return
    let drag = null
    let suppressClick = false
    const resumeNativeScroll = () => { target.current = null }
    const pointerDown = event => {
      resumeNativeScroll()
      suppressClick = false
      if (event.pointerType !== 'mouse' || event.button !== 0) return
      const geometry = stripGeometry(node)
      if (geometry) drag = { id: event.pointerId, x: event.clientX, y: event.clientY, ...geometry, moved: false }
    }
    const pointerMove = event => {
      if (!drag || drag.id !== event.pointerId) return
      const dx = event.clientX - drag.x
      if (!drag.moved) {
        if (Math.abs(dx) < 7 || Math.abs(dx) < Math.abs(event.clientY - drag.y)) return
        drag.moved = true
        suppressClick = true
        node.setAttribute('data-image-strip-dragging', '')
        node.setPointerCapture(event.pointerId)
        setDragging(true)
      }
      node.scrollTo({ left: drag.sign * clamp(drag.offset - dx * drag.sign, drag.max), behavior: 'instant' })
    }
    const finishDrag = (event, snap = false) => {
      if (!drag || drag.id !== event.pointerId) return
      const gesture = drag
      drag = null
      if (!gesture.moved) return
      const geometry = stripGeometry(node)
      node.removeAttribute('data-image-strip-dragging')
      setDragging(false)
      if (!snap || !geometry) return
      const positions = stops(geometry)
      const closest = left => positions.reduce((best, pos) => Math.abs(left - pos) < Math.abs(left - best) ? pos : best, 0)
      let next = closest(geometry.offset)
      const origin = closest(gesture.offset)
      // A short flick should advance even when it did not cross the midpoint between thumbnails.
      const dx = (gesture.x - event.clientX) * gesture.sign
      if (next === origin && Math.abs(dx) > 28) next = positions[positions.indexOf(origin) + Math.sign(dx)] ?? origin
      scrollTo(node, geometry.sign, next)
    }
    const click = event => {
      if (!suppressClick || !event.detail) return
      suppressClick = false
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const preventImageDrag = event => { if (drag) event.preventDefault() }
    const listeners = [
      ['scroll', measure, { passive: true }],
      ['wheel', resumeNativeScroll, { passive: true }],
      ['pointerdown', pointerDown],
      ['pointermove', pointerMove],
      ['pointerup', event => finishDrag(event, true)],
      ['pointercancel', finishDrag],
      ['lostpointercapture', finishDrag],
      ['pointerleave', event => { if (!drag?.moved) finishDrag(event) }],
      ['click', click, true],
      ['dragstart', preventImageDrag],
    ]
    for (const args of listeners) node.addEventListener(...args)
    return () => {
      for (const args of listeners) node.removeEventListener(...args)
      node.removeAttribute('data-image-strip-dragging')
      target.current = null
    }
  }, [active, node, measure])

  return { ref, ...view, previous, next, onKeyDown, dragging }
}
