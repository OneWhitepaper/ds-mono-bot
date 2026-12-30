import { createElement as h, useState } from 'react'
import { conversationsOf } from './sources.js'
import { t, hostText } from './i18n.js'
import { ArchiveIcon, ChevronRightIcon, CloseIcon, CopyIcon, DotsIcon, FolderIcon, PencilIcon, PinIcon, PlusIcon, SearchIcon, UnreadIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'
import { dialogSurfaceProps } from './ui/dialog.js'
import { conversationTitle as titleOf } from './text.js'
import { inboxReadMarker } from './inbox-model.js'
import { SPRING_POP, spring } from './motion.js'

const NOTHING_RETAINED = () => false

async function setConversationArchived(actions, bot, conversation, archived) {
  await actions.updateConversation(bot.id, conversation.id, { archived })
  if (archived) actions.openSession(bot.id)
}

function ConversationRow({ bot, conversation, actions, roster, useSessionRetainInfo, useSessionStatus, useBotCompletions, useWork, archived, readOnly, showChatSelection }) {
  const active = (useSessionRetainInfo ?? NOTHING_RETAINED)(conversation.sessionId, info => (info?.retainedBy?.mainView ?? 0) > 0)
  const selected = showChatSelection && active
  const running = (useSessionStatus ?? NOTHING_RETAINED)(map => map.get(conversation.sessionId)?.running === true)
  const completed = (useBotCompletions ?? NOTHING_RETAINED)(map => map[conversation.sessionId] === true)
  const approval = (useWork ?? NOTHING_RETAINED)(work => (work.approvals ?? []).some(entry => entry.sessionId === conversation.sessionId && entry.answerable !== false))
  const pending = roster?.questions?.[conversation.sessionId] !== undefined || roster?.views?.[conversation.sessionId] !== undefined
  const marker = inboxReadMarker(roster, conversation.sessionId)
  const unread = (useSessionStatus ?? NOTHING_RETAINED)(map => (useBotCompletions === undefined && marker === undefined && map.get(conversation.sessionId)?.completionUnread === true) || map.get(conversation.sessionId)?.pendingInteraction !== undefined)
  const openMenu = event => {
    event.preventDefault()
    event.stopPropagation()
    actions.openMenu({ kind: 'conversation', id: conversation.id, botId: bot.id, x: event.clientX, y: event.clientY })
  }
  return h('div', { className: 'bt-bot-conversation', 'data-active': selected || undefined, 'data-archived': archived || undefined },
    h('button', {
      type: 'button', className: 'bt-bot-conversation-open', 'aria-current': selected ? 'page' : undefined,
      title: conversation.workDir || titleOf(conversation, bot), onClick: () => actions.openConversation(bot.id, conversation.id), onContextMenu: openMenu,
    },
    conversation.pinned ? h(PinIcon) : h('span', { className: 'bt-conversation-dot', 'data-running': running || undefined }),
    h('span', { className: 'bt-bot-conversation-title' }, titleOf(conversation, bot)),
    conversation.isMain ? h('span', { className: 'bt-chip' }, t('Main')) : null,
    (!active && (conversation.manualUnread || marker?.unread || unread || completed || approval || pending)) ? h('span', { className: 'bt-unread', 'aria-label': t('Unread activity') }) : null),
    h('div', { className: 'bt-bot-conversation-actions' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Conversation actions'), onClick: openMenu }, h(DotsIcon)),
      !readOnly && !conversation.isMain && !conversation.archived ? h('button', {
        type: 'button', className: 'bt-icon-btn bt-bot-conversation-archive', 'aria-label': t('Archive conversation'), title: t('Archive conversation'),
        onClick: event => {
          event.preventDefault()
          event.stopPropagation()
          void setConversationArchived(actions, bot, conversation, true).catch(error => actions.reportError(error, 'conversation'))
        },
      }, h(ArchiveIcon)) : null))
}

export function BotConversations({ bot, actions, roster, useSessionRetainInfo, useSessionStatus, useBotCompletions, useWork, readOnly = false, expanded: expandedProp, onExpandedChange, showHeading = true, showChatSelection = true }) {
  const [localExpanded, setLocalExpanded] = useState(true)
  const expanded = expandedProp ?? localExpanded
  const [archived, setArchived] = useState(false)
  const rows = conversationsOf(bot)
  const visible = rows.filter(row => Boolean(row.archived) === archived)
    .sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)) || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const oldCount = rows.filter(row => row.archived).length
  if (typeof actions.openConversation !== 'function') return null
  const toggle = () => {
    if (onExpandedChange) onExpandedChange(!expanded)
    else setLocalExpanded(!expanded)
  }
  return h('div', { className: 'bt-bot-conversations', 'aria-label': t('{name} conversations', { name: bot.name }) },
    showHeading ? h('div', { className: 'bt-bot-conversations-heading' },
      h('button', { type: 'button', className: 'bt-bot-conversations-toggle', 'aria-expanded': expanded, onClick: toggle },
        h('span', { className: 'bt-bot-conversations-chevron', 'data-open': expanded || undefined }, h(ChevronRightIcon)),
        t('Conversations')),
      !readOnly ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('New conversation with {name}', { name: bot.name }), title: t('New conversation'), onClick: () => actions.newBotConversation(bot.id) }, h(PlusIcon)) : null) : null,
    expanded ? h('div', { className: 'bt-bot-conversations-list' },
      visible.map(conversation => h(ConversationRow, { key: conversation.id, bot, conversation, actions, roster, useSessionRetainInfo, useSessionStatus, useBotCompletions, useWork, archived, readOnly: readOnly || Boolean(roster?.readOnly), showChatSelection })),
      oldCount > 0 || archived ? h('button', { type: 'button', className: 'bt-bot-conversations-archived', onClick: () => setArchived(!archived) },
        h(ArchiveIcon), archived ? t('Back to conversations') : t('Archived conversations · {count}', { count: oldCount })) : null) : null)
}

export function ConversationMenu({ menu, roster, actions, innerRef, place, leaving }) {
  const conversation = roster.conversationsById?.[menu.id]
  const bot = roster.byId[menu.botId]
  if (!conversation || !bot) return null
  const change = patch => actions.updateConversation(bot.id, conversation.id, patch)
  const items = [
    [t('New conversation'), PlusIcon, () => actions.newBotConversation(bot.id)],
    [t('New conversation in a folder…'), FolderIcon, () => actions.newBotConversation(bot.id, { withFolder: true })],
    [t('Rename conversation'), PencilIcon, () => actions.editBotConversation(bot.id, conversation.id)],
    !conversation.isMain ? [conversation.pinned ? t('Unpin') : t('Pin'), PinIcon, () => change({ pinned: !conversation.pinned })] : null,
    [conversation.manualUnread ? t('Mark as read') : t('Mark as Unread'), UnreadIcon, () => change({ manualUnread: !conversation.manualUnread })],
    [t('Search this conversation'), SearchIcon, () => actions.openConversationSearch({ botId: bot.id, conversationId: conversation.id })],
    typeof actions.openSessionTrace === 'function' ? [t('Trajectory'), SearchIcon, () => actions.openSessionTrace(conversation.sessionId)] : null,
    [t('Conversation notes'), PencilIcon, () => actions.openConversationMemory(bot.id, conversation.id, titleOf(conversation, bot))],
    [t('Branch into a new conversation'), CopyIcon, () => actions.newBotConversation(bot.id, { fromSessionId: conversation.sessionId })],
    !conversation.isMain ? [conversation.archived ? t('Restore conversation') : t('Archive conversation'), ArchiveIcon, () => setConversationArchived(actions, bot, conversation, !conversation.archived)] : null,
  ].filter(Boolean)
  return h('div', { ref: innerRef, className: 'bt-menu', role: 'menu', 'aria-label': t('Conversation actions'), style: place, 'data-leaving': leaving || undefined },
    items.map(([label, Icon, run]) => h('button', {
      key: label, type: 'button', role: 'menuitem', disabled: Boolean(roster.readOnly) && ![t('Search this conversation'), t('Conversation notes'), t('Trajectory')].includes(label),
      onClick: () => { actions.closeMenu(); void Promise.resolve(run()).catch(error => actions.reportError(error, 'conversation')) },
    }, h(Icon), h('span', { className: 'bt-menu-label' }, label))))
}

export function ConversationEditor({ editor, roster, actions, leaving = false }) {
  const bot = roster.byId[editor.botId]
  const existing = roster.conversationsById?.[editor.conversationId]
  const [title, setTitle] = useState(existing ? titleOf(existing, bot) : '')
  const [workDir, setWorkDir] = useState(existing?.workDir ?? '')
  const [withFolder, setWithFolder] = useState(editor.withFolder || Boolean(existing?.workDir))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => { if (!busy) actions.closeConversationEditor() }
  useEscape(close, !leaving)
  if (!bot) return null
  const save = async event => {
    event.preventDefault()
    if (busy || roster.readOnly || !title.trim()) return
    setBusy(true)
    setError('')
    try {
      const value = existing
        ? await actions.updateConversation(bot.id, existing.id, { title: title.trim() })
        : await actions.createConversation(bot.id, { title: title.trim(), ...(!editor.fromSessionId && withFolder && workDir.trim() ? { workDir: workDir.trim() } : {}), ...(editor.fromSessionId ? { fromSessionId: editor.fromSessionId } : {}) })
      actions.closeConversationEditor()
      const conversation = value?.conversation ?? value
      if (conversation?.id) actions.openConversation(bot.id, conversation.id)
    } catch (failure) { setError(hostText(failure?.message ?? String(failure))) } finally { setBusy(false) }
  }
  const pick = async () => {
    try { const path = await actions.folderPick(); if (path) { setWorkDir(path); setWithFolder(true) } } catch (failure) { setError(hostText(failure?.message ?? String(failure))) }
  }
  return h('div', { className: 'bt-palette-layer', 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-backdrop', onMouseDown: close }),
    h('form', { ...dialogSurfaceProps(), className: 'bt-palette bt-conversation-editor', 'aria-label': t(existing ? 'Rename conversation' : 'New conversation'), onSubmit: save },
      h('div', { className: 'bt-conversation-editor-heading' },
        h('h2', null, t(existing ? 'Rename conversation' : 'New conversation')),
        h('button', { type: 'button', className: 'bt-icon-btn', disabled: busy, onClick: close, 'aria-label': t('Close') }, h(CloseIcon))),
      h('p', { className: 'bt-note' }, bot.name),
      h('label', { className: 'bt-conversation-editor-field' }, t('Conversation name'),
        h('input', { autoFocus: true, className: 'bt-input', value: title, maxLength: 120, disabled: busy, onChange: event => setTitle(event.target.value), placeholder: t('What are you working on?') })),
      !existing && !editor.fromSessionId ? h('div', { className: 'bt-conversation-editor-field' },
        h('label', null, h('input', { type: 'checkbox', checked: withFolder, disabled: busy, onChange: event => setWithFolder(event.target.checked) }), ' ', t('Use a different working folder')),
        withFolder ? h('div', { className: 'bt-conversation-editor-folder' },
          h('input', { className: 'bt-input', value: workDir, disabled: busy, 'aria-label': t('Working folder'), placeholder: bot.workDir || t('Working folder'), onChange: event => setWorkDir(event.target.value) }),
          h('button', { type: 'button', className: 'bt-icon-btn', disabled: busy, 'aria-label': t('Choose a folder…'), onClick: () => { void pick() } }, h(FolderIcon))) : null) : null,
      editor.fromSessionId ? h('p', { className: 'bt-note' }, t('Starts with a copy of this conversation’s completed history.')) : null,
      error ? h('p', { className: 'bt-danger', role: 'alert' }, error) : null,
      h('div', { className: 'bt-conversation-editor-actions' },
        h('button', { type: 'button', className: 'bt-soft', disabled: busy, onClick: close }, t('Cancel')),
        h('button', { type: 'submit', className: 'bt-send', disabled: busy || Boolean(roster.readOnly) || !title.trim() }, t(busy ? 'Saving…' : existing ? 'Save' : 'Create')))))
}

// Pointer clicks leave focus behind; only visible focus should hold the actions open.
const ACTIVE_BOT_ROW = '.bt-bot-row-line:is(:hover,:has(:focus-visible))'

export const BOT_CONVERSATIONS_CSS = `
.bt-bot-conversations{padding:2px 0 8px 36px;min-width:0;color:var(--bt-ink)}
.bt-bot-row-group{min-width:0}
.bt-bot-row-group[data-featured]{padding:8px 0 10px}
.bt-bot-row-group[data-featured]>.bt-bot-conversations{padding-left:12px}
.bt-bot-row-line{position:relative;min-width:0}
.bt-bot-row-line>.bt-row:not(.bt-chief-row){min-width:0;padding-right:70px}
.bt-bot-row-line:has(.bt-bot-row-actions>:only-child)>.bt-row:not(.bt-chief-row){padding-right:40px}
.bt-row.bt-chief-row{position:relative;flex-direction:column;justify-content:center;min-width:0;min-height:144px;padding:14px 16px;gap:7px;text-align:center}
.bt-chief-row>.bt-row-body{flex:none;width:100%;align-items:center;gap:4px}
.bt-chief-row .bt-row-name{max-width:100%;font-size:15px;font-weight:500}
.bt-chief-row .bt-chief-role{max-width:100%;box-sizing:border-box;font-size:12px}
.bt-chief-row>.bt-chief-badges{position:absolute;inset-inline-start:14px;top:32px;display:flex;flex-direction:column;align-items:flex-start;gap:4px}
.bt-chief-row>.bt-unread{position:absolute;inset-inline-start:14px;top:14px;margin:0}
${ACTIVE_BOT_ROW}>.bt-row:not([aria-current=page]){background:var(--bt-hover)}
.bt-bot-row-actions{position:absolute;right:6px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:2px;opacity:0;pointer-events:none;transition:opacity .12s ease}
.bt-bot-row-group[data-featured]>.bt-bot-row-line>.bt-bot-row-actions{top:8px;transform:none}
${ACTIVE_BOT_ROW}>.bt-bot-row-actions{opacity:1}
${ACTIVE_BOT_ROW}>.bt-bot-row-actions>button{pointer-events:auto}
@media(hover:none),(pointer:coarse){.bt-bot-row-actions{opacity:1}.bt-bot-row-actions>button{pointer-events:auto}}
@media(hover:hover) and (pointer:fine){
  .bt-bot-row-actions{translate:-6px;scale:.84;transition:opacity .16s ease,${spring(SPRING_POP, 'translate', 'scale')}}
  ${ACTIVE_BOT_ROW}>.bt-bot-row-actions{translate:0;scale:1}
}
@media(prefers-reduced-motion:reduce){.bt-bot-row-actions{transition:none}}
.bt-bot-row-chevron{display:grid;place-items:center;flex:none;width:28px;height:28px;color:var(--bt-ink-2)}
.bt-bot-row-chevron svg{width:14px;height:14px}
.bt-bot-row-chevron[data-open] svg{transform:rotate(90deg)}
.bt-bot-conversations-heading{display:flex;align-items:center;gap:4px;min-height:28px}
.bt-bot-conversations-toggle{border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;display:flex;align-items:center;gap:4px;padding:4px 0;flex:1;text-align:left;cursor:pointer}
.bt-bot-conversations-chevron{display:flex;width:14px;height:14px}.bt-bot-conversations-chevron svg{width:14px;height:14px}.bt-bot-conversations-chevron[data-open]{transform:rotate(90deg)}
.bt-bot-conversations-list{display:flex;flex-direction:column;gap:2px}
.bt-bot-conversation{display:flex;align-items:center;min-width:0;border-radius:8px}
.bt-bot-conversation[data-active]{background:var(--bt-active)}
.bt-bot-conversation:hover{background:var(--bt-hover)}
.bt-bot-conversation-actions{display:flex;align-items:center;gap:2px;flex:none;opacity:0;pointer-events:none;transition:opacity .12s ease}
.bt-bot-conversation-actions .bt-icon-btn{flex:none}
.bt-bot-conversation-actions .bt-icon-btn.bt-bot-conversation-archive{color:var(--bt-danger)}
.bt-bot-conversation:hover .bt-bot-conversation-actions,.bt-bot-conversation:has(:focus-visible) .bt-bot-conversation-actions{opacity:1;pointer-events:auto}
@media(hover:none),(pointer:coarse){.bt-bot-conversation-actions{opacity:1;pointer-events:auto}}
.bt-bot-conversation-open{display:flex;align-items:center;gap:6px;min-width:0;flex:1;border:0;background:none;color:inherit;font:inherit;font-size:13px;line-height:18px;padding:6px 8px;text-align:left;cursor:pointer}
.bt-bot-conversation-open>svg{width:12px;height:12px;flex:none;color:var(--bt-ink-3)}
.bt-bot-conversation-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-conversation-dot{width:6px;height:6px;border-radius:50%;background:var(--bt-line-2);flex:none}.bt-conversation-dot[data-running]{background:var(--bt-green)}
.bt-bot-conversation[data-archived]{color:var(--bt-ink-2)}
.bt-bot-conversations-archived{display:flex;align-items:center;gap:6px;border:0;background:none;color:var(--bt-ink-3);font:inherit;font-size:12px;padding:6px 8px;cursor:pointer;text-align:left}.bt-bot-conversations-archived svg{width:14px;height:14px}
.bt-conversation-editor{padding:20px;display:flex;flex-direction:column;gap:16px}
.bt-conversation-editor-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.bt-conversation-editor-heading h2{margin:0;font-size:17px;font-weight:500}
.bt-conversation-editor-field{display:flex;flex-direction:column;gap:8px;font-size:13px}.bt-conversation-editor-folder{display:flex;align-items:center;gap:6px}.bt-conversation-editor-folder .bt-input{flex:1;min-width:0}
.bt-conversation-editor-actions{display:flex;justify-content:flex-end;gap:8px}
`
