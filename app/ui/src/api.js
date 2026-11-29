import { readEventStream } from './event-stream.js'

// The window talks only to ds-bot's own channel in the engine: POST api/bot for reads and
// actions (the Bot views' own `call`), api/bot/feed for team changes, and api/bot/session
// for a Session's follow stream (host/session-follow.js).
const RETRY_MS = [500, 1000, 2000, 5000]
const HEALTHY_MS = 5_000
// A Session that is gone, refused, or malformed stops the follow loop instead of retrying forever.
const TERMINAL_SESSION_ERRORS = new Set(['bot/not-found', 'bot/refused', 'bot/invalid'])

// Read over fetch: EventSource does not load from the window's own scheme. After a
// break the feed reconnects, and its first event (`hello`) tells the window to catch up.
export function openFeed(onEvent) {
  let stopped = false
  let controller
  let retryTimer
  let wakeRetry
  const run = async () => {
    for (let failures = 0; !stopped;) {
      controller = new AbortController()
      let receivedEvent = false
      let connectedAt = 0
      try {
        const response = await fetch('api/bot/feed', { signal: controller.signal, cache: 'no-store' })
        if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
        connectedAt = Date.now()
        await readEventStream(response.body, (event, data) => {
          receivedEvent = true
          failures = 0
          onEvent(event, data)
        })
      } catch {
        // The engine restarted or the window is going away; the loop decides.
      } finally {
        if (receivedEvent || (connectedAt > 0 && Date.now() - connectedAt >= HEALTHY_MS)) failures = 0
        controller.abort()
      }
      if (stopped) return
      onEvent('lost', {})
      const delay = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]
      await new Promise((resolve) => {
        wakeRetry = () => {
          if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
          wakeRetry = undefined
          resolve()
        }
        retryTimer = setTimeout(wakeRetry, delay)
      })
      if (stopped) return
      failures += 1
    }
  }
  void run()
  return () => {
    stopped = true
    controller?.abort()
    wakeRetry?.()
  }
}

/**
 * Follow one DSH Session through `GET api/bot/session` (SSE).
 * Reconnects with backoff on transient drops, stops on terminal errors (`bot/not-found`,
 * `bot/refused`, `bot/invalid`), and supports an immediate `reopen()` when the window sees
 * a frame gap or a read-only refresh signal.
 * @param {{ sessionId: string, parent?: string, mode?: string, max?: number }} request
 * @param {(event: 'frame' | 'error' | 'end' | 'lost', data: any) => void} onEvent
 * @returns {{ close: () => void, reopen: () => void }}
 */
export function openSessionFollow({ sessionId, parent, mode, max }, onEvent) {
  const params = new URLSearchParams({ id: sessionId })
  if (parent) params.set('parent', parent)
  if (mode) params.set('mode', mode)
  if (max !== undefined) params.set('max', String(max))
  const url = `api/bot/session?${params.toString()}`

  let stopped = false
  let terminal = false
  let reopenNow = false
  let running = false
  let controller = null
  let wakeTimer = 0
  let wakeResolve = null

  const wake = () => {
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = 0 }
    if (wakeResolve) { const done = wakeResolve; wakeResolve = null; done() }
  }

  const sleep = ms => new Promise((resolve) => {
    wakeResolve = resolve
    wakeTimer = setTimeout(() => { wakeTimer = 0; wakeResolve = null; resolve() }, ms)
  })

  const run = async () => {
    if (running) return
    running = true
    try {
      for (let failures = 0; !stopped && !terminal;) {
        reopenNow = false
        controller = new AbortController()
        const myController = controller
        let sawFrame = false
        try {
          const response = await fetch(url, { signal: myController.signal, cache: 'no-store' })
          if (!response.ok) {
            let body = null
            try { body = await response.json() } catch { /* plain status */ }
            const code = body?.error?.code ?? (response.status === 400 ? 'bot/invalid' : 'bot/error')
            const message = body?.error?.message ?? `HTTP ${response.status}`
            if (TERMINAL_SESSION_ERRORS.has(code) || response.status === 400) {
              terminal = true
              onEvent('error', { code, message })
              if (terminal) break
              continue
            }
            throw new Error(message)
          }
          if (response.body === null) throw new Error('Empty response body')
          await readEventStream(response.body, (event, data) => {
            if (stopped || myController.signal.aborted) return false
            if (event === 'frame') {
              sawFrame = true
              failures = 0
              onEvent('frame', data)
              return !reopenNow
            }
            if (event === 'error') {
              if (TERMINAL_SESSION_ERRORS.has(data?.code)) terminal = true
              onEvent('error', data ?? { code: 'bot/error', message: 'Session follow failed' })
              if (terminal) { myController.abort(); return false }
              return true
            }
            if (event === 'end') {
              onEvent('end', data ?? {})
              return false
            }
            return true
          })
        } catch {
          // Transient abort, network drop, or host restart; loop decides whether to reopen.
        }
        if (stopped || terminal) break
        if (reopenNow) {
          failures = 0
          continue
        }
        if (!sawFrame) onEvent('lost', {})
        await sleep(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)])
        if (!reopenNow) failures += 1
      }
    } finally {
      running = false
      if (reopenNow && !stopped && !terminal) void run()
    }
  }

  void run()
  return {
    close() {
      stopped = true
      controller?.abort()
      wake()
    },
    reopen() {
      if (stopped) return
      terminal = false
      reopenNow = true
      controller?.abort()
      wake()
      if (!running) void run()
    },
  }
}
