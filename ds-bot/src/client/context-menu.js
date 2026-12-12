import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { momoAgentName } from '../shared/brand.js'
import { isMuted, toggleMuted } from './notifications.js'
import { inkFill } from './inks.js'
import { isMainOf } from './sources.js'
import { HEADER, currentPart, stripHeader } from './text.js'
import { ArchiveIcon, ChevronRightIcon, ClockIcon, GearIcon, OpenExternalIcon, PinIcon, UnreadIcon, PencilIcon, StarLineIcon, CopyIcon, HideIcon, TrashIcon, DuplicateIcon, FolderIcon, PlusIcon, CheckIcon, PeopleIcon, SearchIcon, SignOutIcon, TerminalIcon } from './icons.js'
import { writeClipboard } from './dsh-primitives.js'
import { BotMark, RoomAvatar } from './mark.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from './motion.js'
import { MENU_EXIT_MS, PopoverMenu } from './ui/popover.js'
import { t } from './i18n.js'
import { ConversationMenu } from './bot-conversations.js'

const SECTION_COLORS = ['blue', 'orange', 'green', 'violet', 'rose']

function sectionMoveItems(entry, roster, actions) {
  const sections = roster.sections ?? []
  return [
    ...sections.map(sec => [
      sec.name,
      FolderIcon,
      () => actions.setFlags(entry.id, { sectionId: entry.sectionId === sec.id ? null : sec.id }),
      false,
      entry.sectionId === sec.id,
    ]),
    entry.sectionId ? [t('Remove from section'), FolderIcon, () => actions.setFlags(entry.id, { sectionId: null })] : null,
    [t('Move to new section…'), PlusIcon, async () => {
      const sec = await actions.saveSection({ items: [entry.id] })
      if (sec?.id) actions.beginSectionRename(sec.id)
    }],
  ].filter(Boolean)
}

const useNullWork = () => 'null'
const useNullSessions = () => null

function transcriptOf(list, id, name, hiddenTurns = []) {
  const outline = list?.projectionsBySession?.[id]?.values?.turnOutline ?? list?.byId?.[id]?.projectionValues?.turnOutline
  if (!Array.isArray(outline)) return ''
  const lines = []
  for (const entry of outline) {
    if (hiddenTurns.includes(entry.turn)) continue
    if (entry.prompt && !HEADER.test(entry.prompt)) lines.push(`**${t('You')}:** ${entry.prompt.trim()}`)
    if (entry.response) lines.push(`**${name}:** ${stripHeader(entry.response).trim()}`)
  }
  return lines.join('\n\n')
}

export function ContextMenu({ menu, roster, actions, useWork, useSessions, leaving = false }) {
  const ref = useRef(null)
  const trigger = useRef(menu.trigger ?? (typeof document === 'undefined' ? null : document.activeElement))
  useEscape(() => {
    actions.closeMenu()
    if (menu.kind === 'agent-session') trigger.current?.focus?.({ preventScroll: true })
  }, !leaving, { priority: ESCAPE_PRIORITY.MENU })
  const [armedDelete, setArmedDelete] = useState(false)
  useEffect(() => {
    const onDown = (event) => {
      if (menu.origin === 'sidebar' && event.button === 0 && trigger.current?.contains?.(event.target)) return
      if (!(event.target instanceof Element) || !event.target.closest('.bt-menu')) actions.closeMenu()
    }
    const onKey = (event) => { stepMenuFocus(ref.current, event, trigger.current) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [])
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8)) })
  }, [menu.x, menu.y, tick])
  const isSpecial = menu.kind === 'conversation' || menu.kind === 'agent' || menu.kind === 'agent-session' || menu.kind === 'section' || menu.kind === 'section-add'
  const bot = isSpecial ? undefined : roster.byId[menu.id]
  const room = isSpecial ? undefined : roster.roomsById[menu.id]
  // Only a Bot that is waiting on a hand-off offers to give one up. Keep hook order unconditional.
  const useReadWork = useWork ?? useNullWork
  const waitsRaw = useReadWork(work => JSON.stringify(bot ? (work.waiting?.[bot.id] ?? null) : null))
  const waits = useMemo(() => JSON.parse(waitsRaw), [waitsRaw])
  const sessionsRef = useRef(null)
  const useReadSessions = useSessions ?? useNullSessions
  useReadSessions((list) => {
    sessionsRef.current = list
    const row = list?.byId?.[menu.id]
    return menu.kind === 'agent-session' ? JSON.stringify([row?.pinned, row?.unread, list?.sessionPinAvailable, list?.sessionUnreadAvailable]) : null
  })
  if (menu.kind === 'agent' || menu.kind === 'agent-session') return h(AgentMenu, { menu, roster, actions, leaving, sessions: sessionsRef.current })
  if (menu.kind === 'section' || menu.kind === 'section-add') return h(SectionMenu, { menu, roster, actions, leaving })
  if (menu.kind === 'conversation') return h(ConversationMenu, { menu, roster, actions, innerRef: ref, place, leaving })
  const entry = bot ?? room
  if (entry === undefined) return null
  const isMainBot = isMainOf(roster, menu.id)
  const isTile = roster.mainBotId === menu.id
  const mainCount = (roster.mainBotIds ?? []).length
  const isPrivate = bot?.private === true
  const deleteLabel = armedDelete
    ? t('Click again to delete')
    : (room ? t('Delete group') : t('Delete'))
  const groups = [
    bot && actions.newBotConversation ? [
      [t('New conversation'), PlusIcon, () => actions.newBotConversation(bot.id)],
      [t('New conversation in a folder…'), FolderIcon, () => actions.newBotConversation(bot.id, { withFolder: true })],
      [t('Search all conversations'), PencilIcon, () => actions.openConversationSearch({ botId: bot.id })],
    ] : [],
    [
      isTile ? null : [entry.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(menu.id, { pinned: !entry.pinned })],
      [t('Mark as Unread'), UnreadIcon, () => actions.markUnread(menu.id)],
      [isMuted(entry.id) ? t('Unmute notifications') : t('Mute notifications'), UnreadIcon, () => toggleMuted(entry.id)],
    ],
    isTile ? [] : sectionMoveItems(entry, roster, actions),
    [
      bot ? [t('Rename Bot'), PencilIcon, () => actions.renameBot(bot.id)] : null,
      bot ? [t('Edit Bot'), GearIcon, () => actions.openSettings('bots', bot.id)] : null,
      room ? [t('Group settings'), GearIcon, () => actions.openSettings('groups', room.id)] : null,
      room ? [t('Rename group'), PencilIcon, () => actions.renameBot(room.id)] : null,
      bot && !isPrivate ? [t('Duplicate'), DuplicateIcon, async () => { const copy = await actions.duplicateBot(bot.id); actions.openSession(copy.id) }] : null,
      bot && !isMainBot && !isPrivate ? [t('Make Main Bot'), StarLineIcon, () => actions.setMain(bot.id, true)] : null,
      bot && isMainBot && mainCount > 1 ? [t('Remove Main Bot role'), StarLineIcon, () => actions.setMain(bot.id, false)] : null,
    ],
    [
      typeof actions.openSessionTrace === 'function' && bot ? [t('Trajectory'), SearchIcon, () => actions.openSessionTrace(currentPart(bot))] : null,
      [t('Copy conversation as Markdown'), CopyIcon, () => {
        const part = bot ? currentPart(bot) : menu.id
        const transcript = transcriptOf(sessionsRef.current, part, bot?.name ?? room?.name ?? t('Bot'), roster.exchangeTurns?.[part])
        if (transcript) return navigator.clipboard?.writeText(transcript)
      }],
      [t('Copy conversation ID'), CopyIcon, () => navigator.clipboard?.writeText(bot ? currentPart(bot) : menu.id)],
    ],
    bot ? (waits?.waits ?? []).map(item => [t('Give up waiting for {name}', { name: item.name ?? t('a Bot') }), SignOutIcon, () => actions.abandonWork(item.id)]) : [],
    [
      isMainBot ? null : [t('Hide from sidebar'), HideIcon, () => actions.setFlags(menu.id, { hidden: true })],
      isMainBot ? null : [deleteLabel, TrashIcon, () => (bot ? actions.deleteBot(bot.id) : actions.deleteRoom(menu.id)), true, false, true],
    ],
  ].map(group => group.filter(Boolean)).filter(group => group.length > 0)
  return h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: bot?.name ?? room.name }), style: place, 'data-leaving': leaving || undefined },
    groups.map((group, index) => h(Fragment, { key: index },
      index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      group.map(([label, Icon, run, danger, checked, confirm]) => h('button', {
        key: confirm ? 'delete' : label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
        'data-confirm': confirm && armedDelete ? '' : undefined,
        onClick: () => {
          if (confirm && !armedDelete) { setArmedDelete(true); return }
          actions.closeMenu()
          void Promise.resolve(run()).catch(error => actions.reportError(error, 'menu'))
        },
      }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)))))
}

function SectionMenu({ menu, roster, actions, leaving }) {
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  useEffect(() => {
    const onKey = (event) => { stepMenuFocus(ref.current, event, trigger.current) }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8)) })
  }, [menu.x, menu.y, tick])
  const sections = roster.sections ?? []
  const index = sections.findIndex(sec => sec.id === menu.id)
  const sec = sections[index]
  if (sec === undefined) return null
  if (menu.kind === 'section-add') {
    const candidates = [
      ...roster.bots.filter(bot => bot.id !== roster.mainBotId && !bot.hidden).map(bot => ({ kind: 'bot', item: bot })),
      ...roster.rooms.filter(room => !room.hidden).map(room => ({ kind: 'room', item: room })),
    ]
    return h('div', { ref, className: 'bt-menu bt-sec-add-menu', role: 'menu', 'aria-label': t('Add to {name}', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
      }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('group', sec.id) },
      }, h(PeopleIcon), h('span', { className: 'bt-menu-label' }, t('Create group chat'))),
      candidates.length > 0 ? h(Fragment, null,
        h('div', { className: 'bt-menu-sep', role: 'separator' }),
        h('div', { className: 'bt-menu-sub-head' }, t('Add existing')),
        h('div', { className: 'bt-sec-add-list' },
          candidates.map(({ kind, item }) => {
            const inside = item.sectionId === sec.id
            const otherSec = item.sectionId && !inside ? sections.find(s => s.id === item.sectionId)?.name : undefined
            return h('button', {
              key: item.id, type: 'button', role: 'menuitem',
              onClick: () => {
                actions.closeMenu()
                void Promise.resolve(actions.setFlags(item.id, { sectionId: inside ? null : sec.id })).catch(error => actions.reportError(error, 'menu'))
              },
            },
            kind === 'room' ? h(RoomAvatar, { room: item, roster, size: 18 }) : h(BotMark, { bot: item, size: 18 }),
            h('span', { className: 'bt-menu-label' }, item.name),
            inside ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : otherSec ? h('span', { className: 'bt-menu-hint' }, otherSec) : null)
          }))) : null)
  }
  const move = (delta) => {
    const next = sections.map(entry => entry.id)
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const [picked] = next.splice(index, 1)
    next.splice(target, 0, picked)
    void Promise.resolve(actions.reorderSections(next)).catch(error => actions.reportError(error, 'menu'))
  }
  return h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.beginSectionRename(sec.id) },
    }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, t('Rename section'))),
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
    }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('div', { className: 'bt-menu-sub-head' }, t('Section color')),
    h('div', { className: 'bt-menu-colors' },
      h('button', {
        type: 'button', className: 'bt-menu-color-dot', 'aria-label': t('None'), title: t('None'), 'aria-pressed': !sec.color,
        style: { background: 'var(--bt-hover)' },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color: null })).catch(error => actions.reportError(error, 'menu')) },
      }),
      SECTION_COLORS.map(color => h('button', {
        key: color, type: 'button', className: 'bt-menu-color-dot', 'aria-label': t(color[0].toUpperCase() + color.slice(1)), title: t(color[0].toUpperCase() + color.slice(1)), 'aria-pressed': sec.color === color,
        style: { background: inkFill(color) },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color })).catch(error => actions.reportError(error, 'menu')) },
      }))),
    index > 0 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(-1) } }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Move section up'))) : null,
    index < sections.length - 1 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(1) } }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Move section down'))) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('button', {
      type: 'button', role: 'menuitem', className: 'bt-danger',
      onClick: () => { actions.closeMenu(); void Promise.resolve(actions.deleteSection(sec.id)).catch(error => actions.reportError(error, 'menu')) },
    }, h(TrashIcon), h('span', { className: 'bt-menu-label' }, t('Ungroup section'))))
}

// Menus for the standalone agent and its Sessions.
function AgentMenu({ menu, roster, actions, leaving, sessions }) {
  const ref = useRef(null)
  const trigger = useRef(menu.trigger ?? (typeof document === 'undefined' ? null : document.activeElement))
  useEffect(() => {
    if (leaving) return undefined
    const onKey = (event) => {
      if (event.key === 'Tab' && menu.kind === 'agent-session') {
        if (document.activeElement?.closest('.bt-session-menu')) trigger.current?.focus?.({ preventScroll: true })
        actions.closeMenu()
        return
      }
      stepMenuFocus(ref.current, event, trigger.current)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [leaving])
  useEffect(() => {
    if (menu.focusFirst) ref.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
  }, [])
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.offsetWidth - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.offsetHeight - 8)) })
  }, [menu.x, menu.y, tick, sessions?.sessionPinAvailable, sessions?.sessionUnreadAvailable])
  const agent = roster.agentsById[menu.kind === 'agent' ? menu.id : menu.agentId]
  if (agent === undefined) return null
  if (menu.kind === 'agent-session') return h(AgentSessionMenu, { menu, agent, actions, leaving, sessions, readOnly: Boolean(roster.readOnly), menuRef: ref, place })
  const groups = [
    [[agent.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(agent.id, { pinned: !agent.pinned })]],
    sectionMoveItems(agent, roster, actions),
    [[t('Remove MoMo agent'), TrashIcon, () => actions.removeAgent(agent.id), true]],
  ].filter(group => group.length > 0)
  return h(PopoverMenu, { menuRef: ref, label: momoAgentName(agent.name), place, leaving },
    groups.map((group, index) => h(Fragment, { key: index },
      index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      group.map(([label, Icon, run, danger, checked]) => h('button', {
        key: label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
        onClick: () => { actions.closeMenu(); void Promise.resolve().then(run).catch(error => actions.reportError(error, 'menu')) },
      }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)))))
}

function AgentSessionMenu({ menu, agent, actions, leaving, sessions, readOnly, menuRef, place }) {
  const session = sessions?.byId?.[menu.id]
  const appButton = useRef(null)
  const appMenu = useRef(null)
  const focusApp = useRef(false)
  const [appsOpen, setAppsOpen] = useState(false)
  const [apps, setApps] = useState(null)
  const [appError, setAppError] = useState(false)
  const [appAttempt, setAppAttempt] = useState(0)
  const [appPlace, setAppPlace] = useState(null)
  const [shownAppPlace, appLeaving] = useLinger(appsOpen && !leaving ? appPlace : null, MENU_EXIT_MS)
  const tick = useViewport(appsOpen)

  const closeApps = () => { setAppsOpen(false); appButton.current?.focus() }
  useEscape(closeApps, appsOpen && !leaving, { priority: ESCAPE_PRIORITY.MENU + 1 })
  useEffect(() => {
    if (!appsOpen) return undefined
    const onKey = (event) => {
      if (event.key === 'ArrowLeft' && appMenu.current?.contains(document.activeElement)) {
        event.preventDefault()
        closeApps()
      } else stepMenuFocus(appMenu.current, event)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [appsOpen])
  useEffect(() => {
    if (!appsOpen) return undefined
    let cancelled = false
    setAppError(false)
    setApps(null)
    void Promise.resolve().then(() => actions.listAgentSessionApps(menu.id)).then(result => {
      if (!cancelled) setApps(Array.isArray(result?.apps) ? result.apps : [])
    }).catch(() => { if (!cancelled) setAppError(true) })
    return () => { cancelled = true }
  }, [appsOpen, menu.id, appAttempt])
  useLayoutEffect(() => {
    if (!appsOpen) return
    const trigger = appButton.current?.getBoundingClientRect()
    if (!trigger) return
    const parent = menuRef.current?.getBoundingClientRect() ?? trigger
    const width = Math.min(220, window.innerWidth - 16)
    const height = appMenu.current?.offsetHeight ?? 44
    const rightSpace = window.innerWidth - parent.right
    const side = rightSpace >= width || rightSpace >= parent.left ? 'right' : 'left'
    const left = side === 'right' ? parent.right - 2 : parent.left - width + 2
    setAppPlace({
      left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(trigger.top - 6, viewBottom() - height - 8)),
      width, minWidth: 0,
    })
  }, [appsOpen, apps, appError, tick, place.left, place.top])
  useEffect(() => {
    if (appsOpen && focusApp.current && (apps || appError) && appPlace) {
      appMenu.current?.querySelector('[role="menuitem"]')?.focus()
      focusApp.current = false
    }
  }, [appsOpen, apps, appError, appPlace])

  const run = (fn) => {
    if (document.activeElement?.closest?.('.bt-session-menu')) menu.trigger?.focus?.({ preventScroll: true })
    actions.closeMenu()
    try { void Promise.resolve(fn()).catch(error => actions.reportError?.(error, 'session-menu')) }
    catch (error) { actions.reportError?.(error, 'session-menu') }
  }
  const item = (key, Icon, label, fn) => h('button', {
    key, type: 'button', role: 'menuitem',
    onPointerEnter: () => setAppsOpen(false),
    onFocus: () => setAppsOpen(false),
    onClick: () => run(fn),
  }, h(Icon), h('span', { className: 'bt-menu-label' }, label))
  const separator = key => h('div', { key, className: 'bt-menu-sep', role: 'separator' })
  const openApps = (focus = false) => {
    if (focus) {
      const first = appsOpen && appMenu.current?.querySelector('[role="menuitem"]')
      if (first) first.focus()
      else focusApp.current = true
    }
    setAppsOpen(true)
  }

  const menuProps = { menuRef, label: t('Session actions'), place, leaving, className: 'bt-session-menu' }
  const historyItem = menu.onOpenEditHistory ? item('edit-history', ClockIcon, t('View edit history'), menu.onOpenEditHistory) : null
  if (menu.historyOnly) return h(PopoverMenu, menuProps, historyItem)

  return h(Fragment, null,
    h(PopoverMenu, menuProps,
      !readOnly ? [
        item('rename', PencilIcon, t('Rename'), () => actions.beginAgentRename(menu.id)),
        sessions?.sessionPinAvailable && actions.setAgentSessionPinned
          ? item('pin', PinIcon, t(session?.pinned ? 'Unpin session' : 'Pin session'), () => actions.setAgentSessionPinned(menu.id, !session?.pinned)) : null,
        sessions?.sessionUnreadAvailable && actions.markAgentSessionUnread
          ? item('unread', UnreadIcon, t('Mark as Unread'), () => actions.markAgentSessionUnread(menu.id)) : null,
        separator('manage'),
        actions.forkSession ? item('fork', DuplicateIcon, t('Fork session'), () => actions.forkSession(menu.id)) : null,
      ] : null,
      historyItem,
      actions.openSessionTrace ? item('trace', SearchIcon, t('Trajectory'), () => actions.openSessionTrace(menu.id)) : null,
      !readOnly || historyItem || actions.openSessionTrace ? separator('inspect') : null,
      item('copy', CopyIcon, t('Copy Session ID'), async () => {
        if (!await writeClipboard(menu.id)) throw new Error(t('Could not copy Session ID'))
      }),
      actions.listAgentSessionApps && actions.openAgentSessionInApp ? h('button', {
        ref: appButton, type: 'button', role: 'menuitem', 'aria-haspopup': 'menu',
        'aria-expanded': appsOpen, 'aria-controls': shownAppPlace ? 'bt-session-app-menu' : undefined,
        onPointerEnter: (event) => { if (event.pointerType === 'mouse') openApps() },
        onClick: () => openApps(true),
        onKeyDown: (event) => {
          if (event.key === 'ArrowRight') { event.preventDefault(); openApps(true) }
        },
      }, h(OpenExternalIcon), h('span', { className: 'bt-menu-label' }, t('Open in app')), h(ChevronRightIcon)) : null,
      !readOnly ? [separator('archive'), item('archive', ArchiveIcon, t('Archive'), () => actions.archiveAgentSession(agent.id, menu.id))] : null),
    h(PopoverMenu, { id: 'bt-session-app-menu', menuRef: appMenu, label: t('Open in app'), place: shownAppPlace, leaving: appLeaving || leaving, className: 'bt-session-menu' },
      appError ? [
        h('span', { key: 'error', className: 'bt-session-menu-note', role: 'status' }, t('Could not load apps')),
        h('button', { key: 'retry', type: 'button', role: 'menuitem', onClick: () => { focusApp.current = true; setAppAttempt(value => value + 1) } }, t('Retry')),
      ] : apps === null ? h('span', { className: 'bt-session-menu-note', role: 'status' }, t('Loading…'))
        : apps.length === 0 ? h('span', { className: 'bt-session-menu-note', role: 'status' }, t('No supported apps installed'))
          : apps.map(app => h('button', { key: app.id, type: 'button', role: 'menuitem', onClick: () => run(() => actions.openAgentSessionInApp(menu.id, app.id)) },
            h(app.category === 'terminal' ? TerminalIcon : OpenExternalIcon), h('span', { className: 'bt-menu-label' }, app.name)))))
}
