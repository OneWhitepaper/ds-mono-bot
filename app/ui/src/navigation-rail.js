import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ArchiveIcon, ClockIcon, HomeIcon, PuzzleIcon } from '../../../ds-bot/src/client/icons.js'
import { InboxIcon } from '../../../ds-bot/src/client/inbox-summary.js'
import { AccountLauncher } from '../../../ds-bot/src/client/sidebar.js'
import { ComfyMark } from './comfyui-card.js'
import { libraryText } from './library-copy.js'

function Tool({ id, label, accessibleName = label, icon, current, pending = false, onClick }) {
  return h('button', {
    type: 'button',
    className: id === 'inbox' ? 'dsb-nav-tool bt-ib-trigger' : 'dsb-nav-tool',
    'data-tool': id,
    'aria-label': accessibleName,
    'aria-current': current === id ? 'page' : undefined,
    onClick,
  }, h(icon), pending ? h('span', { className: 'dsb-nav-pending', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-nav-tip', 'aria-hidden': true }, label))
}

export function NavigationRail({ agent, current, inboxCount, settingsOpen, actions, onConversations, onAutomations, onInbox, onPlugins, onLibrary, onComfyEditor }) {
  return h('nav', { className: 'dsb-navigation-rail', 'aria-label': t('Navigation') },
    h(Tool, { id: 'conversations', label: t('Conversations'), icon: HomeIcon, current, onClick: onConversations }),
    agent
      ? h(Tool, { id: 'automations', label: t('Scheduled tasks'), icon: ClockIcon, current, onClick: onAutomations })
      : h(Tool, { id: 'inbox', label: t('Inbox'), icon: InboxIcon, current,
          accessibleName: inboxCount > 0 ? t('Inbox, {count} waiting for you', { count: inboxCount }) : t('Inbox'),
          pending: inboxCount > 0, onClick: onInbox }),
    h(Tool, { id: 'plugins', label: t('Plugins'), icon: PuzzleIcon, current, onClick: onPlugins }),
    h(Tool, { id: 'library', label: libraryText('Library'), icon: ArchiveIcon, current, onClick: onLibrary }),
    onComfyEditor ? h(Tool, { id: 'comfyui', label: 'ComfyUI', icon: ComfyMark, current, onClick: onComfyEditor }) : null,
    h('div', { className: 'dsb-nav-settings', 'data-tool': 'settings' },
      h(AccountLauncher, { seat: false, settingsOpen, actions, side: true, label: t('Settings') }),
      h('span', { className: 'dsb-nav-tip', 'aria-hidden': true }, t('Settings'))))
}
