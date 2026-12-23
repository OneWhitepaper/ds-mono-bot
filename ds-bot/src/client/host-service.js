// Safe Cordis service member access across DSH versions.
//
// A Cordis `Service` instance is wrapped in a traceable proxy whose `get` trap redirects
// `service.<prop>` to an associated service when it is registered in `ctx.reflect.props`.
// That access enforces injection even when the parent was read with ctx.get(). Cordis
// uses colon keys in DSH 0.4.0 and dotted keys in older hosts.

const EMPTY_SESSION_STATUS = new Map()

export function hasContextProperty(ctx, name) {
  const props = ctx?.reflect?.props
  return Boolean(props && (Object.hasOwn(props, name) || Object.hasOwn(props, name.replaceAll('.', ':'))))
}

function associatedKey(ctx, serviceName, propName) {
  const key = `${serviceName}:${propName}`
  return hasContextProperty(ctx, key) ? key : `${serviceName}.${propName}`
}

export function readServiceMember(ctx, serviceName, propName) {
  const key = associatedKey(ctx, serviceName, propName)
  const direct = ctx?.get?.(key)
  if (direct !== undefined) return direct
  if (hasContextProperty(ctx, key)) return undefined
  return ctx?.get?.(serviceName)?.[propName]
}

export function callServiceMethod(ctx, serviceName, methodName, ...args) {
  const key = associatedKey(ctx, serviceName, methodName)
  const direct = ctx?.get?.(key)
  if (typeof direct === 'function') return direct(...args)
  if (hasContextProperty(ctx, key)) return undefined
  const service = ctx?.get?.(serviceName)
  return typeof service?.[methodName] === 'function' ? service[methodName](...args) : undefined
}

// Reactive `HostObservable` bridge for `uiSession.sessionStatus`.
// Reading `ctx.uiSession` directly enforces the top-level `uiSession` inject declaration.
// Subscribe to the associated service in a child fiber. Hosts with a plain
// `sessionStatus` property can still activate and bind immediately.
export function createSessionStatusSource(ctx) {
  const uiSession = ctx.uiSession
  const key = associatedKey(ctx, 'uiSession', 'sessionStatus')
  const listeners = new Set()
  let disposed = false
  let active = null
  let unsubActive = null
  let associatedSource = null
  let fallbackSource = null

  const emit = () => {
    if (disposed) return
    for (const listener of Array.from(listeners)) listener()
  }

  const rebind = () => {
    if (disposed) return
    const next = associatedSource ?? fallbackSource ?? null
    if (next === active) return
    unsubActive?.()
    unsubActive = null
    active = next
    if (active && typeof active.subscribe === 'function') {
      unsubActive = active.subscribe(emit)
    }
    emit()
  }

  const associatedFiber = typeof ctx.inject === 'function'
    ? ctx.inject([key], (scope) => {
      scope.effect(() => {
        if (disposed) return () => {}
        const status = scope[key]
        associatedSource = status && typeof status.getSnapshot === 'function' ? status : null
        rebind()
        return () => {
          associatedSource = null
          rebind()
        }
      }, 'ds-bot: Session status')
    })
    : null

  if (!hasContextProperty(ctx, key)) {
    const direct = uiSession?.sessionStatus
    if (direct && typeof direct.getSnapshot === 'function') {
      fallbackSource = direct
      rebind()
    }
  }

  return {
    source: {
      getSnapshot: () => (disposed ? EMPTY_SESSION_STATUS : active?.getSnapshot?.() ?? EMPTY_SESSION_STATUS),
      subscribe: (listener) => {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubActive?.()
      unsubActive = null
      active = null
      associatedSource = null
      fallbackSource = null
      listeners.clear()
      associatedFiber?.dispose?.()
    },
  }
}
