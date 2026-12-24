const WORLD_ID = 1017
const CANCEL_KEY = '__momoBrowserCancelElementPick'

function pickElement(cancelKey) {
  globalThis[cancelKey]?.()
  const root = document.documentElement
  if (!root) return null
  return new Promise(resolve => {
    const host = document.createElement('div')
    const shield = document.createElement('div')
    const outline = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'closed' })
    Object.assign(host.style, { all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'auto' })
    Object.assign(shield.style, { position: 'absolute', inset: '0', cursor: 'crosshair', touchAction: 'none' })
    Object.assign(outline.style, {
      position: 'fixed', boxSizing: 'border-box', pointerEvents: 'none',
      border: '2px solid #4188ff', background: '#4188ff33', display: 'none',
    })
    shadow.append(shield, outline)
    const listeners = new AbortController()
    let timeout
    const done = (result = null) => {
      clearTimeout(timeout)
      listeners.abort()
      host.remove()
      if (globalThis[cancelKey] === done) delete globalThis[cancelKey]
      resolve(result)
    }
    const attach = (type, listener) => window.addEventListener(type, listener, {
      capture: true, passive: false, signal: listeners.signal,
    })
    const block = (event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const targetAt = (event) => {
      host.style.pointerEvents = 'none'
      shield.style.pointerEvents = 'none'
      try {
        let target = document.elementFromPoint(event.clientX, event.clientY)
        for (let depth = 0; depth < 8 && target?.shadowRoot; depth++) {
          const child = target.shadowRoot.elementFromPoint?.(event.clientX, event.clientY)
          if (!child || child === target) break
          target = child
        }
        return target
      } finally {
        host.style.pointerEvents = 'auto'
        shield.style.pointerEvents = 'auto'
      }
    }
    const selectorPart = (target) => {
      const slug = value => /^[a-z_][a-z0-9_-]{0,63}$/iu.test(value)
      const tag = target.localName
      if (!slug(tag)) return 'element'
      if (slug(target.id)) return `${tag}#${CSS.escape(target.id)}`
      const classes = [...target.classList].filter(slug).slice(0, 2).map(value => `.${CSS.escape(value)}`).join('')
      const siblings = target.parentNode?.children
      const matches = siblings && [...siblings].filter(item => item.localName === tag)
      const nth = matches?.length > 1 ? `:nth-of-type(${matches.indexOf(target) + 1})` : ''
      return `${tag}${classes}${nth}`
    }
    const describe = (target) => {
      const parts = []
      let node = target
      for (let depth = 0; node && depth < 6; depth++) {
        parts.unshift(selectorPart(node))
        const container = node.getRootNode()
        if (node.parentElement && node.parentElement !== root) node = node.parentElement
        else if (container instanceof ShadowRoot) {
          parts.unshift('(shadow root)')
          node = container.host
        } else break
      }
      const rect = target.getBoundingClientRect()
      const custom = target.closest('[is]')?.getAttribute('is') ?? target.localName
      return {
        selector: parts.join(' > ').slice(0, 768),
        width: Math.min(100000, Math.round(rect.width)), height: Math.min(100000, Math.round(rect.height)),
        component: /^[a-z][a-z0-9-]{0,62}-[a-z0-9-]+$/iu.test(custom) ? custom.slice(0, 64) : '',
      }
    }
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu', 'dragstart', 'wheel']) attach(type, block)
    attach('pointermove', (event) => {
      block(event)
      const rect = targetAt(event)?.getBoundingClientRect()
      if (!rect) { outline.style.display = 'none'; return }
      Object.assign(outline.style, {
        display: 'block', left: `${rect.left}px`, top: `${rect.top}px`,
        width: `${rect.width}px`, height: `${rect.height}px`,
      })
    })
    attach('click', (event) => {
      block(event)
      if (!event.isTrusted || event.button !== 0) return
      const target = targetAt(event)
      done(target ? describe(target) : null)
    })
    attach('keydown', (event) => {
      if (!event.isTrusted) return
      block(event)
      if (event.key === 'Escape') done()
    })
    attach('pagehide', () => done())
    globalThis[cancelKey] = done
    timeout = setTimeout(done, 60000)
    root.append(host)
    document.activeElement?.blur?.()
  })
}

export const ELEMENT_PICK_SCRIPT = `(${pickElement})(${JSON.stringify(CANCEL_KEY)})`
export const ELEMENT_PICK_CANCEL = `globalThis[${JSON.stringify(CANCEL_KEY)}]?.()`

export function inspectBrowserElement(contents, cancel = false) {
  return contents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: cancel ? ELEMENT_PICK_CANCEL : ELEMENT_PICK_SCRIPT }])
}
