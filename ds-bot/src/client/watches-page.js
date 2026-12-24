import { createElement as h, useEffect, useRef, useState } from 'react'
import { dateLocale, hostText, t } from './i18n.js'
import { EmptyState, SelectMenu, SettingRow, SettingSection, StatusAlert, Switch } from './ui/controls.js'

const SOURCES = {
  session: 'Bot conversation activity', work: 'Bot work state', room: 'Group chat activity',
  watchdog: 'Stalled Bot turn', folder: 'Workspace folder changes', push: 'API push event',
  http: 'Public HTTPS page', github: 'GitHub repository',
  mail: 'Incoming mail',
}
const MODES = { notify: 'Notify in Inbox', context: 'Add context without waking', wake: 'Queue a Bot turn' }
const HTTP_CHECKS = { content: 'Page content', health: 'HTTP status', both: 'HTTP status and page content', rss: 'New RSS or Atom items' }
const GITHUB_CHECKS = { issues: 'GitHub issues', pulls: 'GitHub pull requests', runs: 'GitHub workflow runs', reviews: 'GitHub pull request reviews',
  events: 'GitHub repository events' }
const SIGNALS = {
  session: { turn_done: 'Completed turn', idle: 'Bot became idle', blocked: 'Bot waiting for input', error: 'Turn error', reply: 'Bot reply', part_switch: 'Chat part switched' },
  work: { completed: 'Work completed', blocked: 'Work blocked', failed: 'Work failed', stale: 'Work became stale' },
  room: { message: 'Group message', member_done: 'Member work completed', goal_change: 'Group goal changed', task_change: 'Group work changed' },
}
const STATUSES = {
  baseline: 'Baseline recorded', pending: 'Awaiting delivery', notified: 'Inbox notified',
  context: 'Context queued', queued: 'Bot turn queued', denied: 'Delivery refused',
  'source-error': 'Source unavailable', retry: 'Retry scheduled', 'dead-letter': 'Delivery failed',
  deferred: 'Waiting for the group',
  'rate-limited': 'Wake limit reached', cancelled: 'Cancelled', quiet: 'Waiting for quiet hours to end',
  'quiet-dropped': 'Skipped during quiet hours',
  coalesced: 'Combined with an earlier event',
  coalescing: 'Waiting to combine updates',
}
const blank = () => ({
  name: '', source: 'session', sourceBotId: '', roomId: '', path: '.', mode: 'notify',
  botId: '', targetRoomId: '', conversationId: '', intervalSec: 60, staleAfterSec: 900, keyId: '', pushSource: '', eventType: '',
  url: '', httpMode: 'content', repository: '', githubMode: 'issues', pullNumber: '', githubSignedIn: false,
  extensions: '', ignoredEntries: '', maxDepth: 8, maxEntries: 1_000, pushThreadKey: '', pushKeywords: '', signal: '', workRef: '',
  accountId: '', mailFolder: 'INBOX', mailFrom: '', mailSubject: '', mailUnreadOnly: true,
  once: false, quietStart: '', quietEnd: '', quietTimeZone: '', quietAction: 'defer', coalesceSec: 0, maxPerHour: 4, destinations: [],
})
const options = table => Object.entries(table).map(([value, label]) => ({ value, label: t(label) }))
const button = (label, onClick, disabled, type = 'button') => h('button', { type, className: 'bt-soft bt-soft-sm', onClick, disabled }, t(label))

function WatchEditor({ roster, draft, edit, busy, save, cancel }) {
  const bots = (roster.bots ?? []).filter(bot => bot.private !== true && bot.privacy !== true)
  const rooms = (roster.rooms ?? []).filter(room => room.private !== true)
  const botOptions = bots.map(bot => ({ value: bot.id, label: bot.name }))
  const groupAllowed = !['push', 'mail'].includes(draft.source) && !(draft.source === 'github' && draft.githubSignedIn)
  const routeOptions = [...botOptions.map(bot => ({ ...bot, value: `bot:${bot.value}` })),
    ...(groupAllowed ? rooms.map(room => ({ value: `room:${room.id}`, label: `${t('Group chat')} · ${room.name}` })) : [])]
  const modeOptions = route => options(route.targetRoomId ? { notify: MODES.notify, wake: 'Wake the group' } : MODES)
  const routeValue = route => route.targetRoomId ? `room:${route.targetRoomId}` : route.botId ? `bot:${route.botId}` : ''
  const selectRoute = (route, value) => value.startsWith('room:')
    ? { targetRoomId: value.slice(5), botId: '', conversationId: '', mode: route.mode === 'context' ? 'notify' : route.mode }
    : { targetRoomId: '', botId: value.slice(4), conversationId: '' }
  const target = bots.find(bot => bot.id === draft.botId)
  const conversations = (target?.conversations ?? []).filter(row => row.id !== draft.botId && !row.archived)
  const tokenOptions = (roster.api?.tokens ?? []).filter(token => !token.paused && !token.revoked && token.scopes.includes('event:ingest')
    && (token.expiresAt == null || token.expiresAt > Date.now())
    && (token.targetScope === 'all_public' || token.botIds.includes(draft.botId)))
    .map(token => ({ value: token.keyId, label: token.name }))
  const mail = roster.connectors?.mail
  const mailAccounts = (mail?.offFor ?? []).includes(draft.botId) ? [] : (mail?.accounts ?? [])
  const isNetwork = source => ['http', 'github', 'mail'].includes(source)
  const network = isNetwork(draft.source)
  const set = (key, value) => edit(current => ({
    ...current, [key]: value,
    ...(key === 'botId' ? { conversationId: '', keyId: '', accountId: '',
      ...(current.source === 'push' ? { destinations: current.destinations.map(route => ({ ...route, botId: value, conversationId: '' })) } : {}) } : {}),
    ...(key === 'source' ? { signal: '', workRef: '', ...(value === 'push' ? { destinations: [] } : {}) } : {}),
    ...((key === 'source' && ['push', 'mail'].includes(value) || key === 'githubSignedIn' && value) ? {
      targetRoomId: '', destinations: key === 'source' && value === 'push' ? [] : current.destinations.filter(route => !route.targetRoomId),
    } : {}),
    ...(key === 'source' && isNetwork(value) ? { intervalSec: Math.max(300, current.intervalSec) } : {}),
  }))
  const changeDestination = (index, patch) => edit(current => ({
    ...current, destinations: current.destinations.map((route, position) => index === position ? { ...route, ...patch } : route),
  }))
  const routeSelect = (label, value, items, onChange) => h(SettingRow, { label: t(label) }, h(SelectMenu, {
    label: t(label), placeholder: t('Choose…'), value, options: items, disabled: busy, onChange,
  }))
  const select = (label, key, items) => h(SettingRow, { label: t(label) }, h(SelectMenu, {
    label: t(label), placeholder: t('Choose…'), value: draft[key], options: items, disabled: busy, onChange: value => set(key, value),
  }))
  const input = (label, key, { type = 'text', ...props } = {}) => h(SettingRow, { label: t(label), asLabel: true }, h('input', {
    type, className: 'bt-bs-input', value: draft[key] ?? '', disabled: busy, required: true, ...props,
    onChange: event => set(key, type === 'number' && event.target.value !== '' ? event.target.valueAsNumber : event.target.value),
  }))
  let sourceFields = []
  let missingSource = false
  switch (draft.source) {
    case 'folder':
      sourceFields = [input('Workspace-relative folder', 'path', { maxLength: 400 }),
        input('File extensions', 'extensions', { maxLength: 200, required: false, placeholder: '.txt, .md' }),
        input('Ignored entries', 'ignoredEntries', { maxLength: 400, required: false, placeholder: 'node_modules, temp*' }),
        input('Maximum folder depth', 'maxDepth', { type: 'number', min: 0, max: 8 }),
        input('Maximum entries to scan', 'maxEntries', { type: 'number', min: 1, max: 1_000 })]
      break
    case 'room':
      sourceFields = [select('Group chat', 'roomId', rooms.map(room => ({ value: room.id, label: room.name })))]
      missingSource = !draft.roomId
      break
    case 'push':
      sourceFields = [input('Event source', 'pushSource', { maxLength: 80 }), input('Event type', 'eventType', { maxLength: 120 }),
        input('Event thread key', 'pushThreadKey', { maxLength: 160, required: false }),
        input('Event keywords', 'pushKeywords', { maxLength: 200, required: false })]
      missingSource = !tokenOptions.some(token => token.value === draft.keyId)
      break
    case 'http':
      sourceFields = [input('Public HTTPS URL', 'url', { type: 'url', maxLength: 1_000 }), select('Check for', 'httpMode', options(HTTP_CHECKS))]
      break
    case 'github':
      sourceFields = [input('GitHub owner/repository', 'repository', { placeholder: 'owner/repository', maxLength: 140 }),
        select('Check for', 'githubMode', options(GITHUB_CHECKS)),
        h(SettingRow, { label: t('Use connected GitHub account') }, h(Switch, { label: t('Use connected GitHub account'),
          on: draft.githubSignedIn, disabled: busy, onChange: signedIn => set('githubSignedIn', signedIn) }))]
      if (['reviews', 'pulls', 'runs'].includes(draft.githubMode)) sourceFields.push(input('Pull request number', 'pullNumber',
        { type: 'number', min: 1, required: draft.githubMode === 'reviews' }))
      break
    case 'mail':
      sourceFields = [input('Mail folder', 'mailFolder', { maxLength: 100 }),
        input('Mail sender filter', 'mailFrom', { maxLength: 100, required: false }),
        input('Mail subject filter', 'mailSubject', { maxLength: 120, required: false }),
        h(SettingRow, { label: t('Only unread messages') }, h(Switch, { label: t('Only unread messages'),
          on: draft.mailUnreadOnly, disabled: busy, onChange: unreadOnly => set('mailUnreadOnly', unreadOnly) }))]
      missingSource = !mailAccounts.some(account => account.id === draft.accountId)
      break
    default:
      sourceFields = [select('Bot to watch', 'sourceBotId', botOptions)]
      missingSource = !draft.sourceBotId
  }
  if (SIGNALS[draft.source]) sourceFields.push(select('Activity filter', 'signal', options({ '': 'All changes', ...SIGNALS[draft.source] })))
  if (draft.source === 'work' || draft.source === 'watchdog') sourceFields.push(input('Work reference', 'workRef', { maxLength: 130, required: false }))
  return h('form', { onSubmit: event => { event.preventDefault(); save() } },
    h(SettingSection, { title: t(draft.id ? 'Edit watch' : 'Add watch') },
      input('Watch name', 'name', { maxLength: 80 }),
      select('Watch source', 'source', options(SOURCES)),
      ...sourceFields,
      draft.source === 'watchdog' || (draft.source === 'work' && draft.signal === 'stale')
        ? input('Stall threshold in seconds', 'staleAfterSec', { type: 'number', min: 60, max: 86_400 }) : null,
      draft.source === 'push' ? null : input('Check interval in seconds', 'intervalSec', { type: 'number', min: network ? 300 : 30, max: 86_400 }),
      routeSelect('Watch destination', routeValue(draft), routeOptions,
        value => edit(current => {
          const route = selectRoute(current, value)
          return { ...current, ...route, keyId: '', accountId: '',
            ...(current.source === 'push' ? { destinations: current.destinations.map(destination => ({ ...destination, botId: route.botId, conversationId: '' })) } : {}) }
        })),
      select('Delivery mode', 'mode', modeOptions(draft)),
      draft.source === 'push' ? select('Event API token', 'keyId', tokenOptions) : null,
      draft.source === 'mail' ? select('Mailbox', 'accountId', mailAccounts.map(account => ({ value: account.id, label: account.address }))) : null,
      draft.mode !== 'notify' && conversations.length > 0
        ? select('Delivery conversation', 'conversationId', [{ value: '', label: t('Main chat') }, ...conversations.map(row => ({ value: row.id, label: row.title || t('Chat') }))]) : null,
      ...draft.destinations.map((route, index) => {
        const rows = (bots.find(bot => bot.id === route.botId)?.conversations ?? []).filter(row => row.id !== route.botId && !row.archived)
        return h(SettingSection, { key: index, title: t('Additional watch destination'),
          action: button('Remove', () => edit(current => ({ ...current, destinations: current.destinations.filter((_row, position) => position !== index) })), busy) },
        draft.source !== 'push' ? routeSelect('Watch destination', routeValue(route), routeOptions,
          value => changeDestination(index, selectRoute(route, value))) : null,
        routeSelect('Delivery mode', route.mode, modeOptions(route), mode => changeDestination(index, { mode })),
        route.mode !== 'notify' && rows.length > 0 ? routeSelect('Delivery conversation', route.conversationId,
          [{ value: '', label: t('Main chat') }, ...rows.map(row => ({ value: row.id, label: row.title || t('Chat') }))],
          conversationId => changeDestination(index, { conversationId })) : null)
      }),
      draft.destinations.length < 3 ? h(SettingRow, null, button('Add watch destination', () => edit(current => ({
        ...current, destinations: [...current.destinations, { botId: current.source === 'push' ? current.botId : '', mode: 'notify', conversationId: '' }],
      })), busy)) : null,
      h(SettingRow, { label: t('Stop after one delivery') }, h(Switch, { label: t('Stop after one delivery'), on: draft.once, disabled: busy, onChange: once => set('once', once) })),
      input('Combine updates (seconds)', 'coalesceSec', { type: 'number', min: 0, max: 3_600 }),
      draft.mode === 'wake' || draft.destinations.some(route => route.mode === 'wake')
        ? input('Maximum wakes per hour', 'maxPerHour', { type: 'number', min: 1, max: 4 }) : null,
      input('Quiet hours start', 'quietStart', { type: 'time', required: false }),
      input('Quiet hours end', 'quietEnd', { type: 'time', required: false }),
      draft.quietStart && draft.quietEnd
        ? input('Quiet-hours time zone', 'quietTimeZone', { required: false, maxLength: 64, placeholder: t('Local time zone') }) : null,
      draft.quietStart && draft.quietEnd ? h(SettingRow, { label: t('Skip deliveries during quiet hours') },
        h(Switch, { label: t('Skip deliveries during quiet hours'), on: draft.quietAction === 'drop', disabled: busy,
          onChange: drop => set('quietAction', drop ? 'drop' : 'defer') })) : null,
      h(SettingRow, null, button('Cancel', cancel, busy), button('Save', undefined,
        busy || !routeValue(draft) || draft.destinations.some(route => !routeValue(route)) || missingSource, 'submit'))))
}

function WatchHistory({ actions, roster }) {
  const [events, setEvents] = useState(null)
  const [event, setEvent] = useState(null)
  const [privateBotId, setPrivate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const privateBots = (roster.bots ?? []).filter(bot => bot.private || bot.privacy)
  const load = async action => {
    setBusy(true)
    setError('')
    try { await action() } catch (failure) { setError(hostText(failure?.message ?? String(failure))) }
    finally { setBusy(false) }
  }
  return h(SettingSection, { title: t('Watch event history'), action: button('Load Watch events', () => load(async () => {
    setEvents((await actions.watchEvents(privateBotId ? { privateBotId, includeShared: false } : {})).events)
    setEvent(null)
  }), busy) },
  h(StatusAlert, { error }),
  privateBots.length > 0 ? h(SettingRow, { label: t('Watch event scope') }, h(SelectMenu, {
    label: t('Watch event scope'), disabled: busy, value: privateBotId,
    options: [{ value: '', label: t('Shared events') }, ...privateBots.map(bot => ({ value: bot.id, label: bot.name }))],
    onChange: id => { setPrivate(id); setEvent(null); setEvents(null) },
  })) : null,
  events?.length === 0 ? h(EmptyState, null, t('No Watch events')) : null,
  events?.map(row => h(SettingRow, { key: row.id, label: row.title || row.eventType, hint: row.eventType },
    button('Details', () => load(async () => setEvent((await actions.watchEvent(row.id, row.privateBotId)).event)), busy))),
  event ? h(SettingSection, { title: event.title || event.eventType },
    h('div', { className: 'bt-set-hint' }, event.summary),
    h('pre', null, event.payload === undefined ? event.body : JSON.stringify(event.payload, null, 2))) : null)
}

export function WatchesPage({ actions, roster }) {
  const [view, setView] = useState(null)
  const [draft, edit] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [importFile, setImportFile] = useState(null)
  const [importKey, setImportKey] = useState('')
  const [importSummary, setImportSummary] = useState(null)
  const revision = useRef(0)
  const readOnly = Boolean(roster?.readOnly)
  const actionsRef = useRef(actions)
  actionsRef.current = actions

  useEffect(() => {
    let active = true
    let loading = false
    const read = async () => {
      if (!active || loading || document.hidden) return
      loading = true
      const last = revision.current
      try {
        const next = await actionsRef.current.watches()
        if (active && last === revision.current) setView(next)
      } catch (failure) {
        if (active && last === revision.current) setError(hostText(failure?.message ?? String(failure)))
      } finally { loading = false }
    }
    void read()
    const timer = setInterval(read, 15_000)
    document.addEventListener('visibilitychange', read)
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', read) }
  }, [])

  const perform = async (action, completed) => {
    if (busy || readOnly) return
    revision.current += 1
    setBusy(true)
    setError('')
    try {
      setView(await action())
      completed?.()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      revision.current += 1
      setBusy(false)
    }
  }

  const ready = view !== null
  const records = view?.records ?? []
  const rules = view?.rules ?? []
  const importTokens = (roster.api?.tokens ?? []).filter(token => !token.paused && !token.revoked && token.scopes.includes('event:ingest'))
  return h('div', null,
    h(StatusAlert, { error }),
    draft ? h(WatchEditor, { roster, draft, edit, busy: busy || readOnly, cancel: () => edit(null), save: () => perform(() => actions.saveWatch(draft), () => edit(null)) }) : null,
    h(SettingSection, { title: t('Watch rules'), action: button('Add watch', () => edit(blank()), !ready || busy || readOnly || Boolean(draft)) },
      !ready ? h(EmptyState, null, t(error ? 'Watch settings unavailable' : 'Loading…'))
        : rules.length === 0 ? h(EmptyState, null, t('No watches yet'))
          : rules.map(rule => {
            const ruleBusy = busy || readOnly || Boolean(draft)
            const state = rule.pauseReason === 'completed' ? 'Watch completed' : rule.pauseReason === 'rate-limit' ? 'Wake limit reached'
              : rule.pauseReason === 'bot-access-revoked' ? 'Bot Watch access removed' : null
            const deliveries = [rule, ...(rule.destinations ?? [])].map(route => route.targetRoomId
              ? (roster.rooms ?? []).find(room => room.id === route.targetRoomId)?.name
              : (roster.bots ?? []).find(bot => bot.id === route.botId)?.name)
            const hint = [t(SOURCES[rule.source]), t(rule.targetRoomId && rule.mode === 'wake' ? 'Wake the group' : MODES[rule.mode]),
              ...deliveries, state ? t(state) : null].filter(Boolean).join(' · ')
            return h(SettingRow, { key: rule.id, label: rule.name, hint, stack: true },
              h(Switch, { label: rule.name, on: rule.active, disabled: ruleBusy, onChange: active => perform(() => actions.toggleWatch(rule.id, active)) }),
              rule.source === 'push' ? null : button('Check now', () => perform(() => actions.checkWatch(rule.id)), ruleBusy || !rule.active),
              button('Edit', () => edit({ ...blank(), ...rule }), ruleBusy),
              button('Delete', () => perform(() => actions.deleteWatch(rule.id)), ruleBusy))
          })),
    ready && h(SettingSection, { title: t('Allow Bots to manage their own watches') }, (roster.bots ?? []).filter(bot => !bot.private && !bot.privacy).map(bot =>
      h(SettingRow, { key: bot.id, label: bot.name }, h(Switch, { label: bot.name, on: view.botAccess.includes(bot.id),
        disabled: busy || readOnly, onChange: allowed => perform(() => actions.setWatchBotAccess(bot.id, allowed)) })))),
    ready && h(SettingSection, { title: t('Watch decisions') }, records.length === 0
      ? h(EmptyState, null, t('No watch decisions yet'))
      : records.map(record => h(SettingRow, {
        key: record.id, label: record.name,
        hint: [new Intl.DateTimeFormat(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(record.at),
          record.coalesced ? t('{count} combined updates', { count: record.coalesced }) : null].filter(Boolean).join(' · '),
      }, h('span', { className: 'bt-set-hint' }, t(STATUSES[record.status] ?? record.status)),
      record.replayable ? button('Replay watch delivery', () => perform(() => actions.replayWatch(record.ruleId, record.id)), busy || readOnly || Boolean(draft)) : null))),
    ready && h(WatchHistory, { actions, roster }),
    ready && !readOnly && h(SettingSection, { title: t('Import DS-Bot watches') },
      h(SettingRow, { label: t('Watch or subscription JSON'), asLabel: true }, h('input', { type: 'file', className: 'bt-bs-input',
        accept: '.json,application/json', disabled: busy, onChange: event => setImportFile(event.target.files[0] ?? null) })),
      importTokens.length > 0 ? h(SettingRow, { label: t('Event API token') }, h(SelectMenu, {
        label: t('Event API token'), placeholder: t('Choose…'), value: importKey, disabled: busy,
        options: [{ value: '', label: t('No API token') }, ...importTokens.map(token => ({ value: token.keyId, label: token.name }))],
        onChange: setImportKey,
      })) : null,
      h(SettingRow, null, button('Import watches paused', () => perform(async () => {
        if (importFile.size > 128 * 1_024) throw new Error(t('Watch export exceeds 128 KiB.'))
        const result = await actions.importWatches(await importFile.text(), importKey || undefined)
        setImportSummary(result.importSummary)
        return result
      }), busy || !importFile)),
      importSummary && h('p', { className: 'bt-set-hint' }, t('{imported} imported, {duplicates} duplicates, {skipped} skipped', importSummary))))
}
