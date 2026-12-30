import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'

// SayHand v0.2.0, src/tray.rs and src/settings_window.rs. The tray owns the
// runtime. Only the settings WebView becomes a child of the MoMo window.
const TRAY = 'sayhand tray'
const SETTINGS = 'sayhand settings'
const AGAIN = 0x8000 + 2
const LEAVE = 0x8000 + 4
const WM_ACTIVATE = 0x06
const WM_CLOSE = 0x10
const GWL_STYLE = -16
const WS_CHILD = 0x40000000
const WS_VISIBLE = 0x10000000
const FRAME = 0x80000000 | 0x00c00000 | 0x00080000 | 0x00020000 // popup, caption, system menu, minimize
const SWP_NOACTIVATE = 0x10
const SWP_FRAMECHANGED = 0x20
const SWP_SHOWWINDOW = 0x40

let bindings
function native() {
  if (bindings) return bindings
  const koffi = createRequire(import.meta.url)('koffi')
  const user = koffi.load('user32.dll')
  const gdi = koffi.load('gdi32.dll')
  bindings = {
    find: user.func('void * __stdcall FindWindowExW(void *, void *, const char16_t *, const char16_t *)'),
    owner: user.func('uint32 __stdcall GetWindowThreadProcessId(void *, _Out_ uint32 *)'),
    post: user.func('int __stdcall PostMessageW(void *, uint32, uintptr_t, intptr_t)'),
    style: user.func('int __stdcall GetWindowLongW(void *, int)'),
    setStyle: user.func('int __stdcall SetWindowLongW(void *, int, int)'),
    parent: user.func('void * __stdcall GetParent(void *)'),
    setParent: user.func('void * __stdcall SetParent(void *, void *)'),
    dpi: user.func('uint32 __stdcall GetDpiForWindow(void *)'),
    bounds: user.func('int __stdcall GetWindowRect(void *, _Out_ int32 *)'),
    client: user.func('int __stdcall GetClientRect(void *, _Out_ int32 *)'),
    position: user.func('int __stdcall SetWindowPos(void *, void *, int, int, int, int, uint32)'),
    show: user.func('int __stdcall ShowWindow(void *, int)'),
    clip: user.func('int __stdcall SetWindowRgn(void *, void *, int)'),
    region: gdi.func('void * __stdcall CreateRectRgn(int, int, int, int)'),
    free: gdi.func('int __stdcall DeleteObject(void *)'),
  }
  return bindings
}

export function hasSayHandInstance() {
  return process.platform === 'win32' && Boolean(native().find(null, null, TRAY, null))
}

// WebView2 draws above the renderer. Give it its full layout size and clip
// the native surface to the scrollport, including fractional display scaling.
function placement(rect, scale, client) {
  const pixels = box => [
    Math.round(box.x * scale), Math.round(box.y * scale),
    Math.round((box.x + box.width) * scale), Math.round((box.y + box.height) * scale),
  ]
  const [x, y, right, bottom] = pixels(rect)
  const [left, top, end, base] = pixels(rect.clip ?? rect)
  const width = right - x
  const height = bottom - y
  const crop = [
    Math.max(0, left, x) - x, Math.max(0, top, y) - y,
    Math.min(client[2], end, right) - x, Math.min(client[3], base, bottom) - y,
  ]
  if (!(crop[2] > crop[0] && crop[3] > crop[1])) return
  if (crop[0] || crop[1] || crop[2] !== width || crop[3] !== height) return { x, y, width, height, crop }
  return { x, y, width, height }
}

export function createSayHandWindow({ pid, window }, api = native()) {
  let attached
  function owned(name, parent = null) {
    const hwnd = api.find(parent, null, name, null)
    const id = new Uint32Array(1)
    if (hwnd && api.owner(hwnd, id) && id[0] === pid) return hwnd
  }

  function notify(message) {
    const tray = owned(TRAY)
    return Boolean(tray && api.post(tray, message, 0, 0))
  }

  function current() {
    return attached && owned(SETTINGS, attached.parent) === attached.hwnd
  }

  function hide() {
    if (!current() || !(api.style(attached.hwnd, GWL_STYLE) & WS_VISIBLE)) return
    // A child loses focus without receiving the top-level deactivation
    // SayHand uses to release the global shortcut recorder.
    api.post(attached.hwnd, WM_ACTIVATE, 0, 0)
    api.show(attached.hwnd, 0)
    attached.last = undefined
  }

  function dismiss() {
    if (current()) api.post(attached.hwnd, WM_CLOSE, 0, 0)
    attached = undefined
  }

  function attach(parent) {
    const hwnd = owned(SETTINGS)
    if (!hwnd) return 'waiting'
    const style = api.style(hwnd, GWL_STYLE)
    // SayHand computes the initial size when its WebView becomes ready.
    if (!(style & WS_VISIBLE)) return 'waiting'
    const bounds = new Int32Array(4)
    if (!api.bounds(hwnd, bounds)) return 'external'
    if (!api.setStyle(hwnd, GWL_STYLE, (style & ~FRAME) | WS_CHILD)) return 'external'
    api.setParent(hwnd, parent)
    // SetParent returns the previous parent, which is null even on success.
    if (api.parent(hwnd) !== parent) {
      api.setStyle(hwnd, GWL_STYLE, style)
      return 'external'
    }
    attached = { hwnd, parent, style, bounds }
  }

  function restore() {
    if (current()) {
      const { hwnd, style, bounds: [x, y, right, bottom] } = attached
      api.clip(hwnd, null, 0)
      api.setParent(hwnd, null)
      api.setStyle(hwnd, GWL_STYLE, style)
      api.position(hwnd, null, x, y, right - x, bottom - y, SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOACTIVATE)
    }
    attached = undefined
    return 'external'
  }

  function place(rect) {
    if (attached && !current()) {
      attached = undefined
      return 'closed'
    }
    const host = window()
    if (!host || host.isDestroyed()) return 'waiting'
    const parent = host.getNativeWindowHandle().readBigUInt64LE()
    if (attached && attached.parent !== parent) {
      dismiss()
      return 'closed'
    }
    if (!attached) {
      const pending = attach(parent)
      if (pending) return pending
    }
    const client = new Int32Array(4)
    if (!api.client(parent, client)) return restore()
    const scale = host.webContents.getZoomFactor() * api.dpi(parent) / 96
    const frame = placement(rect, scale, client)
    if (!frame) {
      hide()
      return 'embedded'
    }
    const { hwnd, last } = attached
    const { x, y, width, height, crop } = frame
    if (isDeepStrictEqual(last, frame)) return 'embedded'
    if (!last || !isDeepStrictEqual(last.crop, crop)) {
      const region = crop ? api.region(...crop) : null
      if (crop && !region) return restore()
      if (!api.clip(hwnd, region, 1)) {
        // Windows owns the region only when SetWindowRgn succeeds.
        if (region) api.free(region)
        return restore()
      }
    }
    const flags = SWP_NOACTIVATE | SWP_SHOWWINDOW | (last ? 0 : SWP_FRAMECHANGED)
    if (!api.position(hwnd, null, x, y, width, height, flags)) return restore()
    attached.last = frame
    return 'embedded'
  }

  return {
    ready: () => Boolean(owned(TRAY)),
    open: () => notify(AGAIN),
    quit: () => notify(LEAVE),
    place, hide, dismiss,
  }
}
