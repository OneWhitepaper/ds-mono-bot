import { useEffect } from 'react'
import { reducedEffects } from './motion.js'

const gazeEntries = new Map()
const gazeHub = {
  frame: 0,
  point: null,
  active: false,
  mounted: false,
  mutationObserver: null,
  intersectionObserver: null,
  media: null,
}

const gazeDisabled = () => reducedEffects() || document.body?.dataset.btMotion === 'quiet'
const clampGaze = value => Math.max(-1, Math.min(1, value))

function flushGaze() {
  gazeHub.frame = 0
  const point = gazeHub.point
  if (!point || gazeDisabled()) return
  const measured = []
  for (const entry of gazeEntries.values()) {
    if (!entry.visible || !entry.node.isConnected) continue
    measured.push([entry, entry.node.getBoundingClientRect()])
  }
  for (const [entry, box] of measured) {
    const gx = clampGaze((point.x - box.left - box.width / 2) / 160).toFixed(2)
    const gy = clampGaze((point.y - box.top - box.height / 2) / 160).toFixed(2)
    if (gx !== entry.gx) { entry.gx = gx; entry.node.style.setProperty('--bt-gx', gx) }
    if (gy !== entry.gy) { entry.gy = gy; entry.node.style.setProperty('--bt-gy', gy) }
  }
}

function onGazeMove(event) {
  if (gazeDisabled()) return
  gazeHub.point = { x: event.clientX, y: event.clientY }
  if (!gazeHub.frame) gazeHub.frame = requestAnimationFrame(flushGaze)
}

function onGazeLeave() {
  gazeHub.point = null
  for (const entry of gazeEntries.values()) {
    if (entry.gx !== '0') { entry.gx = '0'; entry.node.style.setProperty('--bt-gx', '0') }
    if (entry.gy !== '0') { entry.gy = '0'; entry.node.style.setProperty('--bt-gy', '0') }
  }
}

function clearGazeOffsets() {
  gazeHub.point = null
  if (gazeHub.frame) { cancelAnimationFrame(gazeHub.frame); gazeHub.frame = 0 }
  for (const entry of gazeEntries.values()) {
    if (entry.gx !== '') { entry.gx = ''; entry.node.style.removeProperty('--bt-gx') }
    if (entry.gy !== '') { entry.gy = ''; entry.node.style.removeProperty('--bt-gy') }
  }
}

function attachGazePointer() {
  if (gazeHub.active) return
  gazeHub.active = true
  window.addEventListener('pointermove', onGazeMove, { passive: true })
  document.documentElement.addEventListener('pointerleave', onGazeLeave)
}

function detachGazePointer() {
  if (!gazeHub.active) return
  gazeHub.active = false
  window.removeEventListener('pointermove', onGazeMove)
  document.documentElement.removeEventListener('pointerleave', onGazeLeave)
  clearGazeOffsets()
}

function syncGazeHub() {
  if (gazeEntries.size === 0 || gazeDisabled()) detachGazePointer()
  else attachGazePointer()
}

function mountGazeHub() {
  if (gazeHub.mounted) return
  gazeHub.mounted = true
  if (typeof MutationObserver === 'function' && document.body) {
    gazeHub.mutationObserver = new MutationObserver(syncGazeHub)
    gazeHub.mutationObserver.observe(document.body, { attributes: true, attributeFilter: ['data-bt-effects', 'data-bt-motion'] })
  }
  if (typeof IntersectionObserver === 'function') {
    gazeHub.intersectionObserver = new IntersectionObserver((records) => {
      for (const record of records) {
        const entry = gazeEntries.get(record.target)
        if (entry) entry.visible = record.isIntersecting
      }
    })
  }
  gazeHub.media = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null
  gazeHub.media?.addEventListener?.('change', syncGazeHub)
  syncGazeHub()
}

function unmountGazeHub() {
  if (!gazeHub.mounted) return
  gazeHub.mounted = false
  gazeHub.mutationObserver?.disconnect()
  gazeHub.mutationObserver = null
  gazeHub.intersectionObserver?.disconnect()
  gazeHub.intersectionObserver = null
  gazeHub.media?.removeEventListener?.('change', syncGazeHub)
  gazeHub.media = null
  detachGazePointer()
}

// Eyes follow the pointer on large marks.
export function useMoMoGaze(ref, enabled) {
  useEffect(() => {
    const node = ref.current
    if (!enabled || !node) return undefined
    const entry = { node, gx: '', gy: '', visible: true }
    gazeEntries.set(node, entry)
    mountGazeHub()
    gazeHub.intersectionObserver?.observe(node)
    return () => {
      gazeHub.intersectionObserver?.unobserve(node)
      gazeEntries.delete(node)
      node.style.removeProperty('--bt-gx')
      node.style.removeProperty('--bt-gy')
      if (gazeEntries.size === 0) unmountGazeHub()
    }
  }, [enabled])
}

