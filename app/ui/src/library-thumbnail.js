import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { ArchiveIcon, FileIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { decodeBase64ToBytes } from './image-cache.js'

const RASTER_MIME = /^image\/(?:png|jpeg|gif|webp)$/
const THUMBNAIL_EDGE = 512
const MAX_IMAGE_DATA = 512 * 1024
const MAX_WIRE_DATA = 4 * Math.ceil(2 * 1024 * 1024 / 3)
const CACHE_ENTRIES = 64
const CACHE_SIZE = 6 * 1024 * 1024
const MAX_CONCURRENT = 2

async function readThumbnail(request, signal) {
  const value = await call('library-read-artifact-thumbnail', JSON.parse(request), signal)
  if (value?.kind === 'text' && typeof value.text === 'string' && value.text.trim()) {
    return { text: value.text.slice(0, 1600) }
  }
  if (value?.kind === 'table' && Array.isArray(value.rows) && value.rows.length) {
    const rows = value.rows.filter(Array.isArray).slice(0, 5)
      .map(row => row.slice(0, 4).map(cell => String(cell ?? '').slice(0, 60)))
    return rows.length ? { rows } : null
  }
  if (value?.kind !== 'image' || !RASTER_MIME.test(value.mime) || typeof value.base64 !== 'string' || !value.base64) return null
  if (!value.resize && value.base64.length <= MAX_IMAGE_DATA) return { url: `data:${value.mime};base64,${value.base64}` }
  if (value.base64.length > MAX_WIRE_DATA) return null
  const bytes = decodeBase64ToBytes(value.base64)
  signal.throwIfAborted()
  const bitmap = await createImageBitmap(new Blob([bytes], { type: value.mime }))
  try {
    signal.throwIfAborted()
    const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const url = canvas.toDataURL('image/webp', 0.78)
    return url.startsWith('data:image/') && url.length <= MAX_IMAGE_DATA ? { url } : null
  } finally { bitmap.close() }
}

export function createArtifactThumbnails() {
  const cache = new Map()
  const queue = new Set()
  const watchers = new Map()
  let cacheSize = 0
  let running = 0
  let observer

  const pump = () => {
    while (running < MAX_CONCURRENT && queue.size) {
      const job = queue.values().next().value
      queue.delete(job)
      running += 1
      const signal = job.controller.signal
      void (async () => {
        try {
          let value
          try { value = await readThumbnail(job.request, signal) } catch (error) {
            if (error?.code !== 'bot/busy' || signal.aborted) throw error
            await new Promise(resolve => setTimeout(resolve, 350))
            signal.throwIfAborted()
            value = await readThumbnail(job.request, signal)
          }
          if (signal.aborted) return
          const size = value?.url?.length ?? JSON.stringify(value).length * 2
          cacheSize -= cache.get(job.request)?.size ?? 0
          cache.delete(job.request)
          cache.set(job.request, { value, size })
          cacheSize += size
          while (cache.size > CACHE_ENTRIES || cacheSize > CACHE_SIZE) {
            const oldest = cache.keys().next().value
            cacheSize -= cache.get(oldest).size
            cache.delete(oldest)
          }
          job.apply(value)
        } catch { /* The file tile remains usable even when it has no thumbnail. */ }
        finally { running -= 1; pump() }
      })()
    }
  }

  return {
    observe(node, onVisible) {
      if (typeof IntersectionObserver !== 'function') {
        onVisible(true)
        return () => {}
      }
      observer ??= new IntersectionObserver(entries => {
        for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting)
      }, { rootMargin: '140px' })
      watchers.set(node, onVisible)
      observer.observe(node)
      return () => {
        observer.unobserve(node)
        watchers.delete(node)
        if (!watchers.size) { observer.disconnect(); observer = undefined }
      }
    },
    request(request, apply) {
      const cached = cache.get(request)
      if (cached) {
        cache.delete(request)
        cache.set(request, cached)
        apply(cached.value)
        return () => {}
      }
      const job = { request, apply, controller: new AbortController() }
      queue.add(job)
      pump()
      return () => { queue.delete(job); job.controller.abort() }
    },
  }
}

export function ArtifactThumbnail({ row, request, thumbnails }) {
  const ref = useRef(null)
  const [loaded, setLoaded] = useState(null)
  const current = loaded?.request === request && loaded.thumbnails === thumbnails ? loaded : null
  const thumbnail = row.available === false ? null : current?.value
  const extension = row.name.match(/\.([a-z\d]{1,8})$/i)?.[1]?.toUpperCase()
  const archive = /^(ZIP|RAR|7Z|GZ|TAR)$/.test(extension ?? '')
  useEffect(() => {
    if (row.available === false || archive) return undefined
    let cancel
    const unobserve = thumbnails.observe(ref.current, visible => {
      if (visible) cancel ??= thumbnails.request(request, value => setLoaded({ request, thumbnails, value }))
      else if (cancel) { cancel(); cancel = undefined; setLoaded(null) }
    })
    return () => { unobserve(); cancel?.() }
  }, [thumbnails, request, row.available, archive])

  const Icon = row.kind === 'image' ? ImageIcon : archive ? ArchiveIcon : FileIcon
  const kind = thumbnail?.url ? 'image' : thumbnail?.text ? 'text' : thumbnail?.rows ? 'table' : 'fallback'
  return h('span', { ref, className: 'dsb-library-artifact-thumbnail', 'aria-hidden': true, 'data-thumbnail': kind },
    kind === 'image' ? h('img', { src: thumbnail.url, alt: '', decoding: 'async', draggable: false,
      onError: () => setLoaded(value => value === current ? { ...value, value: null } : value) })
      : kind === 'text' ? h('span', { className: 'dsb-library-thumbnail-text' }, thumbnail.text)
        : kind === 'table' ? h('span', { className: 'dsb-library-thumbnail-table' }, thumbnail.rows.map((cells, rowIndex) => (
          h('span', { key: rowIndex }, cells.map((cell, column) => h('span', { key: column }, cell)))
        ))) : h('span', { className: 'dsb-library-thumbnail-fallback' }, h(Icon), extension ? h('span', null, extension) : null))
}
