// MoMo agent sidebar, session header, and blank-session hero for the desktop
// app's own interface (docs/plans/2026-11-21-own-frontend.md): a plain session list
// (create, rename, archive) sharing the exact same conversation view and workspace right panel.
import { createElement as h, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MoMoMark } from '../../../ds-bot/src/client/brand.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ArchiveIcon, BlocksIcon, ClockIcon, DotsIcon, FolderIcon, PencilIcon, PlusIcon, SidebarIcon } from '../../../ds-bot/src/client/icons.js'
import { SPRING_POP } from '../../../ds-bot/src/client/motion.js'
import { relativeShort } from '../../../ds-bot/src/client/text.js'
import { MOMO_AGENT_NAME } from '../../../ds-bot/src/shared/brand.js'
import { activityTime } from '../../../ds-bot/src/shared/conversation-order.js'

const heroMotion = { '--dsb-brand-motion-ms': `${SPRING_POP.duration}ms`, '--dsb-brand-motion-curve': SPRING_POP.easing }
const sessionLabel = session => (!session.blank && session.title && session.title.trim() !== '' ? session.title : t('New session'))
const legacyTeamWorkspaceNames = new Set(['DS Bot', 'DeepSeek Bot', 'MoMo bot'])

function folderBaseName(cwd) {
  if (typeof cwd !== 'string') return ''
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function ClassicSessionRow({ session, agent, actions, renaming, readOnly }) {
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  useLayoutEffect(() => {
    if (!renaming) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [renaming])

  if (renaming) {
    const initialTitle = session.blank ? '' : session.title
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === initialTitle) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, session.id, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('div', { className: 'dsb-classic-row dsb-classic-editing', role: 'listitem' },
      h('input', {
        ref: inputRef,
        className: 'bt-input dsb-classic-input',
        defaultValue: initialTitle,
        placeholder: t('New session'),
        'aria-label': t('Rename'),
        onKeyDown: (event) => {
          if (event.nativeEvent?.isComposing) return
          if (event.key === 'Enter') commit(true)
          else if (event.key === 'Escape') {
            event.stopPropagation()
            commit(false)
          }
        },
        onBlur: () => commit(true),
      }))
  }

  return h('div', {
    className: 'dsb-classic-row',
    role: 'listitem',
    'data-active': session.active ? '' : undefined,
    'data-has-actions': !readOnly ? '' : undefined,
    'data-session-id': session.id,
  },
  h('button', {
    type: 'button',
    className: 'dsb-classic-btn',
    'aria-current': session.active ? 'page' : undefined,
    onClick: () => actions.openAgentSession(session.id),
    onContextMenu: (event) => {
      event.preventDefault()
      event.stopPropagation()
      actions.openMenu?.({ kind: 'agent-session', id: session.id, agentId: agent.id, x: event.clientX, y: event.clientY })
    },
  },
  session.running ? h('span', { className: 'dsb-classic-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-classic-title' }, sessionLabel(session)),
  session.at > 0 ? h('span', { className: 'dsb-classic-time' }, relativeShort(session.at)) : null),
  !readOnly ? h('div', { className: 'dsb-classic-acts' },
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act',
      'aria-label': t('Rename'),
      title: t('Rename'),
      onClick: (event) => {
        event.stopPropagation()
        actions.beginAgentRename?.(session.id)
      },
    }, h(PencilIcon)),
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act dsb-classic-archive',
      'aria-label': t('Archive'),
      title: t('Archive'),
      onClick: (event) => {
        event.stopPropagation()
        void actions.archiveAgentSession(agent.id, session.id).catch(error => actions.reportError?.(error, 'agent-archive'))
      },
    }, h(ArchiveIcon))) : null)
}

function AgentNavigation({ page, actions, children }) {
  return h('nav', { className: 'dsb-agent-nav', 'aria-label': t('MoMo agent navigation') },
    h('button', {
      type: 'button', className: 'dsb-agent-nav-row',
      'aria-current': page?.id === 'automations' ? 'page' : undefined,
      onClick: () => actions.openAgentPage?.('automations'),
    }, h(ClockIcon), h('span', null, t('Scheduled tasks'))),
    children)
}

export function ClassicSidebar({ useRoster, useSessions, useSessionStatus, useUi, actions, wide, page, pluginRows }) {
  const roster = useRoster(value => value)
  const agent = (roster.agents ?? [])[0] ?? null
  const readOnly = Boolean(roster.readOnly)
  const renaming = useUi(value => value.renameAgent)

  const sessionIds = agent?.sessions ?? []
  const infoKey = useSessions(list => JSON.stringify(sessionIds.map((id, order) => {
    const row = list.byId[id]
    const blank = row?.blank === true
    return {
      id,
      order,
      blank,
      title: blank ? '' : (row?.displayTitle || row?.title || ''),
      at: activityTime(row?.updatedAt),
      running: row?.running === true,
      active: !page && (row?.retainedBy?.mainView ?? 0) > 0,
      workspaceId: row?.workspaceId || '',
      workspaceName: row?.workspaceName || '',
    }
  }).sort((a, b) => (b.at - a.at) || (b.order - a.order))))

  const workspacesKey = useSessions(list => JSON.stringify(list.workspaces ?? []))
  const [folded, setFolded] = useState(() => new Set())
  const statusKey = useSessionStatus(map => JSON.stringify(sessionIds.map(id => ({
    id,
    running: map.get(id)?.running === true,
  }))))

  const sessions = useMemo(() => {
    const statuses = Object.fromEntries(JSON.parse(statusKey).map(entry => [entry.id, entry]))
    return JSON.parse(infoKey).map(entry => ({
      ...entry,
      running: statuses[entry.id]?.running ?? entry.running,
    }))
  }, [infoKey, statusKey])

  const createSession = (options) => {
    if (readOnly) return
    const promise = agent
      ? actions.newAgentSession(agent.id, options)
      : actions.addAgent(options)
    void Promise.resolve(promise).catch(error => actions.reportError?.(error, 'agent-session'))
  }

  if (!wide) {
    return h('div', { className: 'dsb-classic-rail', 'data-classic-sidebar': 'rail' },
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-rail-btn',
        disabled: readOnly,
        'aria-label': t('New session'),
        title: t('New session'),
        onClick: () => createSession(),
      }, h(PencilIcon)))
  }

  const workspaceName = (id, name) => id && id === roster.workspaceId && legacyTeamWorkspaceNames.has(name) ? t('MoMo default workspace') : name
  const workspaceList = JSON.parse(workspacesKey)
  const byWorkspace = new Map(workspaceList.map(ws => [ws.id, { ...ws, name: workspaceName(ws.id, ws.name), sessions: [] }]))
  for (const session of sessions) {
    const id = session.workspaceId || ''
    if (!byWorkspace.has(id)) byWorkspace.set(id, { id, name: workspaceName(id, session.workspaceName) || t(id ? 'Workspace' : 'Ungrouped'), sessions: [] })
    byWorkspace.get(id).sessions.push(session)
  }
  const groups = [...byWorkspace.values()]

  return h('div', { className: 'dsb-classic-side', 'data-classic-sidebar': 'wide' },
    h('div', { className: 'dsb-classic-head' },
      h('span', { className: 'dsb-classic-brand' },
        h('span', { className: 'dsb-classic-brand-logo', 'aria-hidden': true }, h(MoMoMark, { size: 28 })),
        h('span', { className: 'dsb-classic-brand-name' }, MOMO_AGENT_NAME)),
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-collapse',
        'aria-label': t('Collapse sidebar'),
        title: t('Collapse sidebar'),
        onClick: () => actions.toggleSidebar?.(),
      }, h(SidebarIcon))),
    h('button', {
      type: 'button',
      className: 'dsb-classic-new',
      disabled: readOnly,
      onClick: () => createSession(),
    },
    h('span', { className: 'dsb-classic-new-ico', 'aria-hidden': true }, h(PencilIcon)),
    h('span', { className: 'dsb-classic-new-label' }, t('New session'))),
    h(AgentNavigation, { page, actions },
      !readOnly && actions.openAgentWorkspace ? h('button', {
        type: 'button', className: 'dsb-agent-nav-row dsb-classic-workspace-add', 'aria-haspopup': 'dialog',
        onClick: () => actions.openAgentWorkspace(result => {
          if (result?.id) setFolded(previous => {
            if (!previous.has(result.id)) return previous
            const next = new Set(previous)
            next.delete(result.id)
            return next
          })
        }),
      }, h(PlusIcon), h('span', null, t('Add project workspace'))) : null),
    pluginRows,
    h('div', { className: 'dsb-classic-list' },
      groups.length === 0 ? h('div', { className: 'dsb-classic-empty' },
        h('span', { className: 'dsb-classic-empty-text' }, t('No messages yet'))) : groups.map(group => h('div', { key: group.id },
          h('div', { className: 'dsb-classic-workspace' },
            h('button', { type: 'button', className: 'dsb-classic-workspace-title', 'aria-expanded': !folded.has(group.id), onClick: () => {
              setFolded(previous => {
                const next = new Set(previous)
                if (next.has(group.id)) next.delete(group.id)
                else next.add(group.id)
                return next
              })
            } }, h(FolderIcon), h('span', null, group.name)),
            group.id && !readOnly ? h('button', { type: 'button', className: 'bt-icon-btn dsb-classic-workspace-plus',
              'aria-label': t('New session in {name}', { name: group.name }), title: t('New session in {name}', { name: group.name }),
              onClick: () => {
                setFolded(previous => { const next = new Set(previous); next.delete(group.id); return next })
                createSession({ workspaceId: group.id })
              },
            }, h(PlusIcon)) : null),
          !folded.has(group.id) && group.sessions.length ? h('div', { role: 'list', 'aria-label': group.name },
            group.sessions.map(session => h(ClassicSessionRow, { key: session.id, session, agent, actions, renaming: renaming === session.id, readOnly }))) : null))))
}

const NO_STATUS_MAP = new Map()
const NO_UI_STATE = {}
const useNoStatus = selector => selector(NO_STATUS_MAP)
const useNoUi = selector => selector(NO_UI_STATE)

export function ClassicHeader({ sessionId, agent, useSessions, useSessionStatus, useUi, actions, readOnly = false, sidebarWide = true, controls = null }) {
  const hasRow = useSessions(list => list.byId[sessionId] !== undefined)
  const title = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row || row.blank === true) return ''
    return row.displayTitle || row.title || ''
  })
  const blank = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row) return true
    if (row.blank !== true) return false
    const outline = row.projectionValues?.turnOutline
    return !Array.isArray(outline) || outline.length === 0
  })
  const running = (useSessionStatus ?? useNoStatus)(map => map.get(sessionId)?.running === true)
  const renaming = (useUi ?? useNoUi)(value => value.renameAgent === sessionId)
  const moreRef = useRef(null)
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  const inlineRename = renaming && !sidebarWide

  useLayoutEffect(() => {
    if (!inlineRename) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [inlineRename])

  const named = !blank && title.trim() !== ''
  const label = named ? title : t('New session')
  const showActions = !readOnly && Boolean(agent) && hasRow && !blank

  if (inlineRename && agent) {
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === title) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, sessionId, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('header', { className: 'dsb-classic-bar dsb-classic-bar-editing' },
      h('div', { className: 'dsb-classic-bar-edit' },
        h('input', {
          ref: inputRef,
          className: 'bt-input dsb-classic-bar-input',
          defaultValue: title,
          placeholder: t('New session'),
          'aria-label': t('Rename'),
          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing) return
            if (event.key === 'Enter') commit(true)
            else if (event.key === 'Escape') {
              event.stopPropagation()
              commit(false)
            }
          },
          onBlur: () => commit(true),
        })))
  }

  const openActionsMenu = (event) => {
    event.stopPropagation()
    const rect = moreRef.current?.getBoundingClientRect?.()
    const x = rect ? Math.round(rect.left) : event.clientX
    const y = rect ? Math.round(rect.bottom + 6) : event.clientY
    actions.openMenu?.({ kind: 'agent-session', id: sessionId, agentId: agent.id, x, y })
  }

  const capabilities = sessionId && typeof actions.openSettings === 'function' ? h('button', {
    type: 'button', className: 'bt-icon-btn', 'aria-label': t('Current capabilities'), title: t('Current capabilities'),
    onClick: () => actions.openSettings('capabilities', sessionId),
  }, h(BlocksIcon)) : null
  const sessionControls = h('div', { className: 'dsb-classic-bar-controls' }, capabilities, controls)

  if (blank) {
    return h('header', { className: 'dsb-classic-bar', 'data-blank': '' }, sessionControls)
  }

  return h('header', {
    className: 'dsb-classic-bar',
    'data-has-actions': showActions ? '' : undefined,
  },
  h('div', { className: 'dsb-classic-bar-center' },
    h('span', { className: 'dsb-classic-bar-title', title: label }, label),
    running ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null,
    showActions ? h('button', {
      ref: moreRef,
      type: 'button',
      className: 'dsb-classic-bar-more',
      'aria-label': t('Session actions'),
      'aria-haspopup': 'menu',
      title: t('Session actions'),
      onClick: openActionsMenu,
    }, h(DotsIcon)) : null), sessionControls)
}

export function AgentEmptyHero({ cwd, actions, readOnly = false, noSession = false }) {
  const folderName = folderBaseName(cwd)
  const canOpenFiles = typeof actions?.openFiles === 'function'

  return h('div', { className: 'dsb-agent-hero', 'data-agent-hero': '' },
    h('div', { className: 'dsb-agent-hero-head' },
      h('span', { className: 'dsb-agent-hero-mark', style: heroMotion }, h(MoMoMark, { size: 112 })),
      h('h1', { className: 'dsb-agent-hero-title' }, MOMO_AGENT_NAME)),
    noSession
      ? h('button', {
        type: 'button',
        className: 'bt-soft dsb-agent-hero-cta',
        disabled: readOnly,
        onClick: () => {
          void Promise.resolve(actions?.createClassicSession?.()).catch(error => actions?.reportError?.(error, 'agent-session'))
        },
      }, h(PlusIcon), h('span', null, t('New session')))
      : folderName
        ? (canOpenFiles
            ? h('button', {
              type: 'button',
              className: 'dsb-agent-hero-folder',
              title: cwd,
              'aria-label': `${t('Working folder')}: ${folderName}`,
              onClick: () => actions.openFiles(),
            },
            h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
            h('span', { className: 'dsb-agent-hero-folder-name' }, folderName))
            : h('span', { className: 'dsb-agent-hero-folder is-static', title: cwd },
              h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
              h('span', { className: 'dsb-agent-hero-folder-name' }, folderName)))
        : null)
}
