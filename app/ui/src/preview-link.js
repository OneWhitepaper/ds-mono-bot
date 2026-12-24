import { localPreviewHref } from '../../../ds-bot/src/shared/preview-url.js'

export { localPreviewHref }

export function openLocalPreviewLink(event, owner, actions) {
  if (event.defaultPrevented || event.nativeEvent?.isTrusted !== true || event.button !== 0
    || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const link = event.target?.closest?.('a[href]')
  if (!link || link.hasAttribute('download') || !event.currentTarget.contains(link)) return
  const href = localPreviewHref(link.getAttribute('href'))
  if (href === null || typeof actions?.browserNavigate !== 'function') return
  const tab = actions.browserNewTab?.(owner)
  if (tab == null) return
  event.preventDefault()
  void actions.browserNavigate(tab, href)
}
