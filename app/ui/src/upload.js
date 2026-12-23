const UPLOAD_STALL_MS = 30_000
const UPLOAD_RESPONSE_MS = 125_000

/**
 * Uploads one raw binary attachment to `POST api/bot/upload` with real XHR upload progress
 * and AbortSignal support, avoiding base64-in-JSON memory expansion for large files.
 * @param {Blob|File} file
 * @param {{ isImage?: boolean, mediaType?: string, name?: string, sessionId?: string, onProgress?: (pct: number) => void, signal?: AbortSignal, stallTimeoutMs?: number, responseTimeoutMs?: number }} [options]
 * @returns {Promise<{ id: string }>}
 */
export function uploadAttachment(file, { isImage = false, mediaType = '', name = '', sessionId = '', onProgress, signal, stallTimeoutMs = UPLOAD_STALL_MS, responseTimeoutMs = UPLOAD_RESPONSE_MS } = {}) {
  const makeAbort = () => {
    const err = new Error('Upload aborted')
    err.name = 'AbortError'
    return err
  }
  if (signal?.aborted) return Promise.reject(makeAbort())
  if (typeof globalThis.XMLHttpRequest !== 'function') {
    return Promise.reject(Object.assign(new Error('Binary upload unavailable'), { code: 'bot/upload-unavailable' }))
  }
  return new Promise((resolve, reject) => {
    const xhr = new globalThis.XMLHttpRequest()
    let settled = false
    let timer
    let uploaded = 0
    let bodySent = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn()
    }
    const stopUpload = error => finish(() => {
      try { xhr.abort() } catch { /* The request has already ended. */ }
      reject(error)
    })
    const networkError = (message) => Object.assign(new Error(message), { code: 'bot/network' })
    const onTimeout = () => stopUpload(networkError('Upload timed out'))
    const armTimer = (duration) => {
      clearTimeout(timer)
      timer = setTimeout(onTimeout, duration)
    }
    const onAbort = () => stopUpload(makeAbort())
    signal?.addEventListener?.('abort', onAbort, { once: true })
    xhr.open('POST', 'api/bot/upload', true)
    xhr.setRequestHeader('X-Upload-Kind', isImage ? 'image' : 'file')
    if (name) xhr.setRequestHeader('X-File-Name', encodeURIComponent(name))
    const contentType = mediaType || file?.type || 'application/octet-stream'
    xhr.setRequestHeader('X-Media-Type', contentType)
    if (sessionId) xhr.setRequestHeader('X-Session-Id', sessionId)
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled) return
        if (!bodySent && event.loaded > uploaded) {
          uploaded = event.loaded
          armTimer(stallTimeoutMs)
        }
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.max(5, Math.min(95, Math.round((event.loaded / event.total) * 95)))
          onProgress?.(pct)
        }
      }
      xhr.upload.onload = () => {
        if (settled) return
        bodySent = true
        armTimer(responseTimeoutMs)
      }
    }
    xhr.onload = () => {
      let body = null
      try { body = JSON.parse(xhr.responseText || '{}') } catch { body = null }
      if (xhr.status === 404 || xhr.status === 405) {
        finish(() => reject(Object.assign(new Error(`HTTP ${xhr.status}`), { code: 'bot/upload-unavailable', status: xhr.status })))
        return
      }
      if (xhr.status >= 200 && xhr.status < 300 && body?.ok === true && body.value?.id) {
        onProgress?.(100)
        finish(() => resolve(body.value))
        return
      }
      const msg = body?.error?.message || `HTTP ${xhr.status}`
      const code = body?.error?.code || 'bot/error'
      finish(() => reject(Object.assign(new Error(msg), { code, status: xhr.status })))
    }
    const onNetworkError = () => finish(() => reject(networkError('Upload failed')))
    xhr.onerror = onNetworkError
    xhr.ontimeout = onTimeout
    xhr.onabort = () => {
      if (signal?.aborted) finish(() => reject(makeAbort()))
      else onNetworkError()
    }
    armTimer(xhr.upload ? stallTimeoutMs : responseTimeoutMs)
    try {
      xhr.send(file)
    } catch (err) {
      finish(() => reject(err))
    }
  })
}
