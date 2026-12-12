import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as api from './api.js'
import { hostText, t } from './i18n.js'
import { NativeSelect, SelectMenu } from './ui/controls.js'

const kinds = { skill: 'Skill', mcp: 'MCP server', plugin: 'DSH plugin' }
const statuses = {
  review: 'Review installation', 'choose-skill': 'Selection required', 'waiting-credentials': 'Credentials required',
  'waiting-approval': 'Script approval required', installing: 'Installing…', installed: 'Installed', connected: 'Connected',
  discovered: 'Discovered', 'restart-required': 'Restart required', failed: 'Installation failed', cancelled: 'Cancelled',
  removed: 'Removed', unavailable: 'Unavailable',
}
const stages = { files: 'Copying skill files…', credentials: 'Saving credentials…', package: 'Installing package…', connecting: 'Connecting…', saving: 'Saving…', queued: 'Queued' }
const complete = new Set(['installed', 'connected', 'discovered', 'restart-required'])
const cancellable = new Set(['review', 'choose-skill', 'waiting-credentials', 'waiting-approval', 'installing'])
const transient = new Set(['installed', 'connected', 'discovered', 'cancelled', 'removed', 'unavailable'])
const noticeDuration = 5000
// Operation IDs are unique. Keep dismissed results out of the composer across
// session switches without removing their installations from Settings.
const dismissed = new Set()
const pollDelay = 1200
const options = entries => entries.map(([value, label]) => ({ value, label: t(label) }))
const endpoint = (action, sessionId, body, signal) => api.call(`capability-install-${action}`, { ...(sessionId ? { sessionId } : {}), ...body }, signal)
const errorText = error => hostText(error?.message ?? 'Request failed')
const hint = text => h('p', { className: 'bt-set-hint bt-install-hint' }, text)
const alert = error => error ? h('p', { className: 'bt-error bt-install-hint', role: 'alert' }, error) : null

function button(label, props) {
  const { primary, danger, ...rest } = props
  return h('button', { type: 'button', className: `bt-soft bt-soft-sm${primary ? ' bt-install-primary' : ''}${danger ? ' bt-danger' : ''}`, ...rest }, t(label))
}

function useRequest(sessionId, readOnly) {
  const pending = useRef(null)
  const allowed = useRef(!readOnly)
  const generation = useRef(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const reset = () => {
    generation.current++
    pending.current?.abort()
    pending.current = null
    setBusy(false)
    setError('')
  }
  useLayoutEffect(() => {
    allowed.current = !readOnly
    if (readOnly) { setBusy(false); setError('') }
    return () => {
      allowed.current = false
      pending.current?.abort()
      pending.current = null
    }
  }, [readOnly])
  const run = async (action, body, accept) => {
    if (!allowed.current || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    generation.current++
    setBusy(true)
    setError('')
    try {
      const result = await endpoint(action, sessionId, body, controller.signal)
      if (pending.current === controller) accept(result)
    } catch (failure) {
      if (pending.current === controller && failure?.name !== 'AbortError') setError(errorText(failure))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  return { busy, error, run, reset, generation }
}

function useList(sessionId, refreshKey, accept, revision, refresh) {
  const [error, setError] = useState('')
  const latest = useRef(accept)
  useLayoutEffect(() => { latest.current = accept })
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    const since = revision?.current
    endpoint('list', sessionId, {}, controller.signal).then(value => {
      if (!controller.signal.aborted) latest.current(value, since)
    }, failure => {
      if (!controller.signal.aborted && failure?.name !== 'AbortError') setError(errorText(failure))
    })
    return () => controller.abort()
  }, [sessionId, refreshKey, revision, refresh])
  return error
}

function useInstallProgress(view, sessionId, request, onChange) {
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const latest = useRef(onChange)
  const running = view.status === 'installing'
  const id = view.id
  const { busy, generation } = request
  const started = generation.current
  useLayoutEffect(() => { latest.current = onChange })
  useLayoutEffect(() => {
    setError('')
    if (!running || busy) return undefined
    const controller = new AbortController()
    let timer
    const poll = async () => {
      try {
        const result = await endpoint('status', sessionId, { id }, controller.signal)
        if (controller.signal.aborted || generation.current !== started) return
        latest.current(result)
        if (result.status === 'installing') timer = setTimeout(poll, pollDelay)
      } catch (failure) {
        if (!controller.signal.aborted && generation.current === started && failure?.name !== 'AbortError') setError(errorText(failure))
      }
    }
    timer = setTimeout(poll, pollDelay)
    return () => { clearTimeout(timer); controller.abort() }
  }, [id, sessionId, running, busy, retry, generation, started])
  return { error, retry: () => setRetry(value => value + 1) }
}

function reviewLabel(label) {
  if (label === 'Command') return t('Command')
  if (label === 'Arguments') return t('Arguments')
  if (label === 'URL') return t('URL')
  if (label.startsWith('Header: ')) return t('Header: {name}', { name: label.slice(8) })
  if (label.startsWith('Environment: ')) return t('Environment: {name}', { name: label.slice(13) })
  return label
}

function ConnectionDetails({ review }) {
  return h('dl', { className: 'bt-install-review', 'aria-label': t('Connection details') },
    review.map(({ label, value }, index) => h('div', { key: `${label}:${index}` },
      h('dt', null, reviewLabel(label)), h('dd', null, h('code', null, value)))))
}

function Details({ view }) {
  const activeStage = view.status === 'installing' ? stages[view.stage] : null
  const review = cancellable.has(view.status) ? view.review : undefined
  return h('div', { className: 'bt-install-details' },
    h('div', { className: 'bt-install-title' }, h('strong', null, view.name || t(kinds[view.kind] ?? 'Capability')),
      h('span', { className: 'bt-tag', 'data-install-status': view.status, role: 'status' }, t(activeStage ?? statuses[view.status] ?? 'Not checked'))),
    h('div', { className: 'bt-install-meta' }, t(kinds[view.kind] ?? 'Capability'), ' · ', t(view.scopeLabel ?? (view.scope === 'shared' ? 'Shared' : 'Current conversation'))),
    view.source && !review?.some(row => row.label === 'URL' && row.value === view.source) ? h('code', { className: 'bt-install-source' }, view.source) : null,
    review?.length ? h(ConnectionDetails, { review }) : null,
    view.revision ? hint(t('Revision: {revision}', { revision: view.revision })) : null,
    view.message || view.reason ? (view.status === 'failed' ? alert(hostText(view.message ?? view.reason)) : hint(hostText(view.message ?? view.reason))) : null,
    view.tools?.length ? h('div', { className: 'bt-install-tools' }, h('span', null, t('Available tools')), h('ul', null, view.tools.map((tool, index) => h('li', { key: typeof tool === 'string' ? tool : tool.name ?? index }, typeof tool === 'string' ? tool : tool.name)))) : null)
}

function ReviewCard({ view, sessionId, readOnly, onChange, onRetry, onSelection, onDismiss }) {
  const [selection, setSelection] = useState(null)
  const request = useRequest(sessionId, readOnly)
  const progress = useInstallProgress(view, sessionId, request, onChange)
  const { id, status, finishedAt } = view
  useEffect(() => {
    if (!onDismiss || !transient.has(status)) return
    const elapsed = finishedAt === undefined ? 0 : Math.max(0, Date.now() - finishedAt)
    const timer = setTimeout(() => onDismiss(id), Math.max(0, noticeDuration - elapsed))
    return () => clearTimeout(timer)
  }, [id, status, finishedAt, onDismiss])
  const disabled = readOnly || request.busy
  const apply = values => request.run('apply', { planId: id, ...values }, onChange)
  const candidates = view.candidates ?? []
  const requirements = status === 'waiting-credentials' ? (view.requirements ?? []) : []
  const choose = status === 'choose-skill' || (status === 'review' && candidates.length > 0)
  const candidate = candidates.find(item => item.path === selection)
  const chooseLabel = view.kind === 'skill' ? 'Select a skill' : 'Select an MCP server'
  const select = () => {
    if (candidate) return request.run('resolve', { planId: id, skillPath: candidate.path, scope: view.scope }, result => { onSelection?.(candidate.path); onChange(result) })
  }
  const approval = status === 'waiting-approval' && Boolean(view.buildApproval && view.pendingBuilds?.length)
  const credentialSubmit = event => {
    event.preventDefault()
    if (disabled) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const pairs = requirements.map(({ name }, index) => [name, fields.get(`credential-${index}`)])
    if (pairs.some(([, value]) => typeof value !== 'string' || !value.trim())) return
    const sending = apply({ credentials: Object.fromEntries(pairs) })
    form.reset()
    return sending
  }
  return h('article', { className: 'bt-set-card bt-install-card', 'aria-busy': request.busy || undefined }, h('div', { className: 'bt-install-body' },
    h(Details, { view }),
    choose && candidates.length ? h('div', { className: 'bt-install-field' },
      h('span', null, t(chooseLabel)),
      h(NativeSelect, { className: 'bt-select', 'aria-label': t(chooseLabel), value: selection ?? '', disabled, onChange: event => setSelection(event.target.value) },
        h('option', { value: '', disabled: true }, t('Choose an item')),
        candidates.map(({ path, name }) => h('option', { key: path, value: path }, name && name !== path ? `${name} (${path})` : path))), candidate?.description ? hint(candidate.description) : null) : null,
    approval ? h('div', { className: 'bt-install-approval' }, hint(t('These packages request permission to run install scripts.')),
      h('ul', null, view.pendingBuilds.map(spec => h('li', { key: spec }, h('code', null, spec))))) : null,
    requirements.length && !readOnly ? h('form', { className: 'bt-install-fields', onSubmit: credentialSubmit, autoComplete: 'off' },
      hint(t('Enter the credentials for this installation.')),
      requirements.map(({ name }, index) => h('label', { key: name, className: 'bt-install-field' }, name,
        h('input', { className: 'bt-input', type: 'password', autoComplete: 'off', spellCheck: false, name: `credential-${index}`, disabled, required: true }))),
      h('div', { className: 'bt-install-actions' }, button('Install capability', { type: 'submit', primary: true, disabled }))) : null,
    alert(request.error || progress.error),
    h('div', { className: 'bt-install-actions' },
      status === 'review' && !choose ? button('Install capability', { primary: true, disabled, onClick: () => apply({}) }) : null,
      choose ? button('Review selection', { primary: true, disabled: disabled || !candidate, onClick: select }) : null,
      approval ? button('Allow scripts and install', { primary: true, disabled, onClick: () => apply({ buildApproval: view.buildApproval }) }) : null,
      (status === 'failed' || status === 'cancelled') && onRetry ? button('Retry', { disabled, onClick: () => request.run('resolve', onRetry(), onChange) }) : null,
      progress.error ? button('Check status again', { disabled: request.busy, onClick: progress.retry }) : null,
      onDismiss && !cancellable.has(status) ? button('Dismiss', { onClick: () => onDismiss(id) }) : null,
      cancellable.has(status) ? button('Cancel installation', { disabled, onClick: () => request.run('cancel', { id }, onChange) }) : null)))
}

function InstalledCard({ view, sessionId, readOnly, onRemove }) {
  const [confirm, setConfirm] = useState(false)
  const request = useRequest(sessionId, readOnly)
  const disabled = readOnly || request.busy
  const remove = () => request.run('remove', { id: view.id }, () => onRemove(view.id))
  return h('article', { className: 'bt-set-card bt-install-card' }, h('div', { className: 'bt-install-body' },
    h(Details, { view }), alert(request.error),
    view.removable === true && !readOnly ? h('div', { className: 'bt-install-actions' }, confirm
      ? [button('Confirm removal', { key: 'confirm', danger: true, disabled, onClick: remove }), button('Keep installation', { key: 'keep', disabled, onClick: () => setConfirm(false) })]
      : button('Remove installation', { danger: true, disabled, onClick: () => setConfirm(true) })) : null))
}

function Installer({ sessionId, readOnly = false, onInstalled, showInstalled = true, refreshKey }) {
  const [input, setInput] = useState('')
  const [kind, setKind] = useState('')
  const [scope, setScope] = useState(sessionId ? 'current' : 'shared')
  const [view, setView] = useState(null)
  const [selection, setSelection] = useState(undefined)
  const [installed, setInstalled] = useState([])
  const [refresh, setRefresh] = useState(0)
  const request = useRequest(sessionId, readOnly)
  const revision = useRef(0)
  const lastRemoval = useRef(0)
  const listError = useList(sessionId, refreshKey, (value, since) => {
    if (lastRemoval.current <= since) setInstalled(value.installed ?? [])
    if (revision.current !== since) return
    const operations = (value.operations ?? []).filter(item => item.sessionId === sessionId)
    const outstanding = request.generation.current === 0 ? operations.find(item => cancellable.has(item.status)) ?? operations[0] : null
    setView(before => {
      if (!before) return outstanding ?? null
      const updated = operations.find(item => item.id === before.id)
      return updated ?? (cancellable.has(before.status) ? null : before)
    })
  }, revision, refresh)
  const resolved = (skillPath) => ({ input: input.trim(), ...(kind ? { kind } : {}), scope, ...(skillPath === undefined ? {} : { skillPath }) })
  const updateView = result => {
    revision.current++
    setView(result)
    if (result.installedId || complete.has(result.status)) {
      if (result.installedId) setRefresh(value => value + 1)
      onInstalled?.(result)
    }
  }
  const remove = id => {
    lastRemoval.current = ++revision.current
    setInstalled(items => items.filter(item => item.id !== id))
    setView(before => before?.installedId === id ? null : before)
    setRefresh(value => value + 1)
    onInstalled?.()
  }
  const change = (setter, value) => {
    revision.current++
    setter(value)
    setView(null)
    setSelection(undefined)
    request.reset()
  }
  const locked = view?.status === 'installing'
  const disabled = readOnly || locked
  return h('section', { className: 'bt-install-stack', 'aria-label': t('Install a capability') },
    h('form', { className: 'bt-set-card bt-install-card', 'aria-busy': request.busy || undefined, onSubmit: event => {
      event.preventDefault()
      if (!disabled && input.trim()) return request.run('resolve', resolved(), result => { setSelection(undefined); updateView(result) })
    } }, h('div', { className: 'bt-install-body' },
      h('label', { className: 'bt-install-field' }, t('Installation source'),
        h('textarea', { className: 'bt-input bt-input-area', value: input, disabled, required: true, spellCheck: false, autoComplete: 'off', placeholder: t('Paste a URL, install command, or MCP JSON'), onChange: event => change(setInput, event.target.value) })),
      hint(t('Use credential placeholders in the source. You can enter their values after review.')),
      h('div', { className: 'bt-install-selects' },
        h('div', { className: 'bt-install-field' }, h('span', null, t('Capability type')), h(SelectMenu, { 'aria-label': t('Capability type'), value: kind, disabled, options: options([['', 'Auto detect'], ...Object.entries(kinds)]), onChange: value => change(setKind, value) })),
        h('div', { className: 'bt-install-field' }, h('span', null, t('Install for')), h(SelectMenu, { 'aria-label': t('Install for'), value: scope, disabled, options: options([...(sessionId ? [['current', 'Current Bot or working folder']] : []), ['shared', 'Shared']]), onChange: value => change(setScope, value) }))),
      alert(request.error),
      h('div', { className: 'bt-install-actions' }, button(request.busy ? 'Resolving source…' : 'Review source', { type: 'submit', primary: true, disabled: disabled || request.busy || !input.trim() })))),
    view ? h(ReviewCard, { key: view.id, view: currentAvailability(view, installed.find(row => row.id === view.installedId)), sessionId, readOnly, onChange: updateView, onSelection: setSelection, onRetry: input.trim() ? () => resolved(selection) : undefined }) : null,
    alert(listError), listError ? button('Refresh installations', { onClick: () => setRefresh(value => value + 1) }) : null,
    showInstalled && installed.length ? h('div', { className: 'bt-install-stack' }, h('h3', null, t('Managed installations')),
      installed.map(item => h(InstalledCard, { key: item.id, view: item, sessionId, readOnly, onRemove: remove }))) : null)
}

function currentAvailability(operation, row) {
  if (!operation.installedId) return operation
  return { ...operation, status: row?.status ?? 'unavailable', tools: row?.tools, message: row?.message, reason: row?.reason }
}

function Dock({ sessionId, readOnly = false, refreshKey }) {
  const [snapshot, setSnapshot] = useState({ operations: [], installed: new Map() })
  const dismiss = useCallback(id => {
    dismissed.add(id)
    if (dismissed.size > 128) dismissed.delete(dismissed.values().next().value)
    setSnapshot(previous => ({ ...previous, operations: previous.operations.filter(item => item.id !== id) }))
  }, [])
  const [refresh, setRefresh] = useState(0)
  const changed = useRef(new Map())
  const revision = useRef(0)
  const listError = useList(sessionId, refreshKey, (value, since) => {
    const next = new Map((value.operations ?? []).filter(item => item.sessionId === sessionId).map(item => [item.id, item]))
    for (const [id, change] of changed.current) {
      if (change.version > since) {
        next.delete(id)
        next.set(change.view.id, change.view)
      } else changed.current.delete(id)
    }
    const cutoff = Date.now() - noticeDuration
    const operations = [...next.values()].filter(item => !dismissed.has(item.id)
      && !(transient.has(item.status) && item.finishedAt <= cutoff))
    setSnapshot({ operations, installed: new Map((value.installed ?? []).map(row => [row.id, row])) })
  }, revision, refresh)
  const update = (before, result) => {
    changed.current.set(before, { view: result, version: ++revision.current })
    setSnapshot(snapshot => ({ ...snapshot, operations: snapshot.operations.map(item => item.id === before ? result : item) }))
    if (result.installedId) setRefresh(value => value + 1)
  }
  if (!snapshot.operations.length) return null
  return h('section', { className: 'bt-install-stack bt-install-dock', 'aria-label': t('Capability installations') },
    alert(listError), snapshot.operations.map(operation => h(ReviewCard, {
      key: operation.id, view: currentAvailability(operation, snapshot.installed.get(operation.installedId)),
      sessionId, readOnly, onDismiss: dismiss, onChange: result => update(operation.id, result),
    })))
}

export function CapabilityInstaller(props) {
  return h(Installer, { ...props, key: props.sessionId ?? '' })
}

export function CapabilityInstallDock(props) {
  return props.sessionId ? h(Dock, { ...props, key: props.sessionId }) : null
}
