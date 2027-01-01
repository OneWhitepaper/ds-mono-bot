import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ArchiveIcon, ClockIcon, HomeIcon, PuzzleIcon } from '../../../ds-bot/src/client/icons.js'
import { InboxIcon } from '../../../ds-bot/src/client/inbox-summary.js'
import { AccountLauncher } from '../../../ds-bot/src/client/sidebar.js'
import { libraryText } from './library-copy.js'
import { FLOW_ID, FLOW_NAME } from './momo-flow.js'
import { FlowMark } from './momo-flow-mark.js'
import { SAYHAND_ID, SAYHAND_NAME, SayHandIcon } from './sayhand.js'

function FlowIcon() {
  return h(FlowMark, { size: 20 })
}

function Tool({ id, label, accessibleName = label, icon, current, pending = false, onClick }) {
  // SayHand's native child window can cover HTML tooltips on narrow screens.
  const nativeTip = current === SAYHAND_ID
  return h('button', {
    type: 'button',
    className: id === 'inbox' ? 'dsb-nav-tool bt-ib-trigger' : 'dsb-nav-tool',
    'data-tool': id,
    title: nativeTip ? label : undefined,
    'aria-label': accessibleName,
    'aria-current': current === id ? 'page' : undefined,
    onClick,
  }, h(icon), pending ? h('span', { className: 'dsb-nav-pending', 'aria-hidden': true }) : null,
  !nativeTip && h('span', { className: 'dsb-nav-tip', 'aria-hidden': true }, label))
}

export function NavigationRail({ agent, current, inboxCount, settingsOpen, actions, onConversations, onSayHand, onAutomations, onInbox, onPlugins, onLibrary, onFlow }) {
  const settingsLabel = t('Settings')
  return h('nav', { className: 'dsb-navigation-rail', 'aria-label': t('Navigation') },
    h(Tool, { id: 'conversations', label: t('Conversations'), icon: HomeIcon, current, onClick: onConversations }),
    h(Tool, { id: SAYHAND_ID, label: SAYHAND_NAME, icon: SayHandIcon, current, onClick: onSayHand }),
    agent
      ? h(Tool, { id: 'automations', label: t('Scheduled tasks'), icon: ClockIcon, current, onClick: onAutomations })
      : h(Tool, { id: 'inbox', label: t('Inbox'), icon: InboxIcon, current,
          accessibleName: inboxCount > 0 ? t('Inbox, {count} waiting for you', { count: inboxCount }) : t('Inbox'),
          pending: inboxCount > 0, onClick: onInbox }),
    h(Tool, { id: 'plugins', label: t('Plugins'), icon: PuzzleIcon, current, onClick: onPlugins }),
    h(Tool, { id: 'library', label: libraryText('Library'), icon: ArchiveIcon, current, onClick: onLibrary }),
    onFlow ? h(Tool, { id: FLOW_ID, label: FLOW_NAME, icon: FlowIcon, current, onClick: onFlow }) : null,
    h('div', { className: 'dsb-nav-settings', 'data-tool': 'settings', title: current === SAYHAND_ID ? settingsLabel : undefined },
      h(AccountLauncher, { seat: false, settingsOpen, actions: { ...actions, setSurface: undefined }, side: true, label: settingsLabel }),
      current !== SAYHAND_ID && h('span', { className: 'dsb-nav-tip', 'aria-hidden': true }, settingsLabel)))
}
