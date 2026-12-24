import { readServiceMember } from './host-service.js'
import { createSource } from './sources.js'

const EMPTY = []
const BUILTIN_MENU_KINDS = new Set(['files', 'terminal', 'guide'])

export const emptySideApps = createSource(EMPTY)

export function createSideAppLauncher(ctx, openTab) {
  const source = createSource(EMPTY)
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
    scope.effect(() => {
      const tabs = scope.get('sidebarRightTabs')
      const canOpen = () => typeof readServiceMember(scope, 'sidebarRight', 'openTab') === 'function'
      if (typeof tabs?.guide !== 'function' || typeof tabs.get !== 'function' || typeof tabs.subscribe !== 'function' || !canOpen()) return

      let live = true
      const refresh = () => {
        const items = []
        for (const entry of tabs.guide()) {
          if (BUILTIN_MENU_KINDS.has(entry.kind)) continue
          const provider = tabs.get(entry.kind)
          if (!provider || provider.id !== entry.providerId || (provider.priority ?? 'extension') !== 'extension') continue
          items.push({
            ...entry,
            open: () => {
              if (live && tabs.get(entry.kind) === provider && canOpen()) openTab(entry.kind)
            },
          })
        }
        source.set(items.length > 0 ? items : EMPTY)
      }
      const unsubscribe = tabs.subscribe(refresh)
      refresh()
      return () => {
        live = false
        unsubscribe()
        source.set(EMPTY)
      }
    }, 'ds-bot: Harness Side Apps')
  })
  return source
}
