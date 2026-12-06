import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { groupCloudModels } from './cloud-model-presentation.js'
import { hostText, language, t } from './i18n.js'

const TEXT = {
  unsupported: 'MoMo account sign-in requires the desktop app.',
  unconfigured: 'Set the HTTPS address of your MoMo model website to continue.',
  'signed-out': 'Sign in to use your MoMo cloud models and wallet.',
  authorizing: 'Complete sign-in and desktop authorization in your browser.',
  connected: 'Connected',
  expired: 'Your desktop authorization expired. Sign in again.',
  unavailable: 'The MoMo account service is unavailable. Retry to refresh its status.',
}
const PAGE_SIZE = 20
const SECURE_STORAGE = 'MoMo could not access secure storage. Unlock your system keychain and try again.'
const statusMessage = failure => failure?.details?.momoAccountCode ? hostText(failure.message) : t('Could not read the MoMo account. Retry.')

export function formatCloudQuota(quota, billing) {
  if (typeof quota !== 'number' || !Number.isFinite(quota)) return '—'
  const units = () => `${quota.toLocaleString()} ${t('quota units')}`
  const scale = billing?.quotaPerUnit
  if (billing?.currency === 'TOKENS' || !(typeof scale === 'number' && Number.isFinite(scale) && scale > 0)) return units()
  const rate = billing?.exchangeRate ?? (billing?.currency === 'USD' ? 1 : undefined)
  if (!(typeof rate === 'number' && Number.isFinite(rate) && rate > 0)) return units()
  const amount = quota / scale * rate
  if (!Number.isFinite(amount)) return units()
  if (/^[A-Z]{3}$/.test(billing?.currency ?? '')) {
    try { return new Intl.NumberFormat(language(), { style: 'currency', currency: billing.currency, maximumFractionDigits: 6 }).format(amount) } catch { /* A site may use a custom currency. */ }
  }
  if (billing?.currency === 'CUSTOM' && typeof billing.currencySymbol === 'string' && billing.currencySymbol) return `${billing.currencySymbol}${amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}`
  return units()
}

export function MoMoAccountPage({ Section, Row, actions, readOnly = false, focusModels = false, request = call }) {
  const [status, setStatus] = useState(null)
  const [issuer, setIssuer] = useState('')
  const [modelSelection, setModelSelection] = useState(null)
  const [modelDraft, setModelDraft] = useState(undefined)
  const [catalogError, setCatalogError] = useState('')
  const [modelSaveError, setModelSaveError] = useState('')
  const [usage, setUsage] = useState(null)
  const [page, setPage] = useState(1)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')
  const [statusError, setStatusError] = useState('')
  const [notice, setNotice] = useState('')
  const [usageError, setUsageError] = useState('')
  const cloudSection = useRef(null)
  const live = useRef(false)
  useEffect(() => {
    if (focusModels && status?.state === 'connected') cloudSection.current?.scrollIntoView?.({ block: 'start' })
  }, [focusModels, status?.state])
  const revision = useRef(0)
  const operation = useRef(null)
  const lastStatus = useRef(null)
  const identity = useRef(null)
  const latestPage = useRef(1)
  latestPage.current = page
  const invoke = (name, body) => request(`momo-account-${name}`, body)
  const loadModels = async version => {
    try {
      const selection = await invoke('model-selection')
      if (!live.current || version !== revision.current) return
      setModelSelection(selection); setCatalogError('')
    } catch {
      if (live.current && version === revision.current) setCatalogError(t('Could not load cloud models. Retry.'))
    }
  }
  const loadCloud = async version => {
    setUsageError('')
    const [, bills] = await Promise.allSettled([loadModels(version), invoke('usage', { page: latestPage.current, pageSize: PAGE_SIZE })])
    if (!live.current || version !== revision.current) return
    if (bills.status === 'fulfilled') { setUsage(bills.value); setUsageError('') }
    else setUsageError(t('Could not load cloud usage. Retry.'))
  }
  const accept = (next, version) => {
    if (!live.current || version !== revision.current) return
    lastStatus.current = next
    setStatus(next)
    setStatusError('')
    if (next?.issuer) setIssuer(current => current || next.issuer)
    const key = next?.state === 'connected' ? `${next.issuer}/${next.account?.id}` : null
    const changed = key !== identity.current
    if (changed) {
      identity.current = key
      setModelSelection(null); setModelDraft(undefined); setCatalogError(''); setModelSaveError('')
      setUsage(null); setPage(1); latestPage.current = 1; setUsageError('')
      if (key) void loadCloud(version)
    }
    return changed
  }
  useEffect(() => {
    live.current = true
    let timer
    let stopped = false
    let polling = false
    const poll = async () => {
      if (polling || stopped) return
      if (operation.current) { timer = setTimeout(poll, 1500); return }
      polling = true
      const version = revision.current
      let next
      try {
        next = await invoke('status')
        if (accept(next, version) === false && next?.state === 'connected') await loadModels(version)
      } catch (failure) {
        if (!stopped && version === revision.current) setStatusError(statusMessage(failure))
      }
      polling = false
      if (!stopped) timer = setTimeout(poll, next?.state === 'authorizing' ? 1500 : 15000)
    }
    const focus = () => { clearTimeout(timer); if (!stopped) void poll() }
    void poll()
    globalThis.addEventListener?.('focus', focus)
    return () => { stopped = true; live.current = false; revision.current++; clearTimeout(timer); globalThis.removeEventListener?.('focus', focus) }
  }, [request])
  const operate = async (name, body) => {
    if (operation.current && !(name === 'cancel' && operation.current === 'sign-in')) return
    const version = ++revision.current
    operation.current = name
    setBusy(name); setError(''); setStatusError(''); setNotice('')
    if (name === 'sign-in') setStatus(current => ({ ...current, state: 'authorizing' }))
    try {
      const next = await invoke(name, body)
      if (!live.current || version !== revision.current) return
      const identityChanged = name !== 'open' && accept(next, version)
      if (next?.state === 'connected' && !identityChanged && name === 'refresh') await loadCloud(version)
      if (next?.remoteRevocationConfirmed === false) setError(t('Local credentials were cleared, but remote revocation was not confirmed.'))
      if (['refresh', 'sign-in', 'sign-out', 'configure'].includes(name)) void actions?.refreshModels?.()
    } catch (failure) {
      if (!live.current || version !== revision.current) return
      if (name === 'status') { setStatusError(statusMessage(failure)); return }
      if (name === 'sign-in') setStatus(lastStatus.current)
      const message = hostText(failure?.message ?? String(failure))
      if (failure?.details?.momoAccountCode === 'cancelled') setNotice(message)
      else setError(message)
      void Promise.resolve().then(() => invoke('status')).then(next => accept(next, version)).catch(() => {})
    } finally {
      if (live.current && version === revision.current) { operation.current = null; setBusy(null) }
    }
  }
  const changePage = async next => {
    if (busy) return
    const version = ++revision.current
    operation.current = 'usage'; setBusy('usage'); setUsageError('')
    try {
      const result = await invoke('usage', { page: next, pageSize: PAGE_SIZE })
      if (live.current && version === revision.current) { setUsage(result); setPage(next) }
    } catch { if (live.current && version === revision.current) setUsageError(t('Could not load cloud usage. Retry.')) }
    finally { if (live.current && version === revision.current) { operation.current = null; setBusy(null) } }
  }
  const toggleModel = (id, checked) => {
    setModelSaveError('')
    setModelDraft(previous => {
      const selected = new Set(previous ?? modelSelection.modelIds ?? modelSelection.models.map(model => model.id))
      if (checked) selected.add(id)
      else selected.delete(id)
      return [...selected]
    })
  }
  const clearModels = () => { setModelDraft([]); setModelSaveError('') }
  const saveModels = async modelIds => {
    if (readOnly || operation.current || !modelSelection || modelIds === undefined) return
    const version = ++revision.current
    operation.current = 'model-selection'; setBusy('model-selection'); setModelSaveError('')
    try {
      const available = new Set(modelSelection.models.map(model => model.id))
      const next = await invoke('model-selection-set', { modelIds: modelIds === null ? null : modelIds.filter(id => available.has(id)) })
      if (!live.current || version !== revision.current) return
      setModelSelection(next); setModelDraft(undefined); setCatalogError('')
      void actions?.refreshModels?.()
    } catch {
      if (live.current && version === revision.current) setModelSaveError(t('Could not save model selection. Retry.'))
    } finally {
      if (live.current && version === revision.current) { operation.current = null; setBusy(null) }
    }
  }
  return h(MoMoAccountControls, { Section, Row, status, issuer, setIssuer, cloudSection, models: modelSelection?.models ?? null, modelIds: modelSelection?.modelIds, modelDraft, catalogError, modelSaveError, toggleModel, clearModels, saveModels, usage, page, busy, error, statusError, notice, usageError, readOnly, operate, changePage })
}

function CloudModelControls({ sectionRef, models, modelIds, draft, catalogError, saveError, disabled, saving, toggle, clear, save }) {
  const [query, setQuery] = useState('')
  const groups = useMemo(() => groupCloudModels(models ?? []), [models])
  const options = groups.flatMap(group => group.models)
  const selected = new Set(draft ?? modelIds ?? options.map(model => model.id))
  const selectedCount = options.filter(model => selected.has(model.id)).length
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const visibleGroups = groups.map(group => {
    const label = group.id === 'other' ? t('Other models') : group.label
    const visible = group.models.filter(model => {
      const text = `${model.name ?? ''} ${model.id} ${label} ${group.id === 'other' ? '' : group.id}`.toLowerCase()
      return tokens.every(token => text.includes(token))
    })
    return { id: group.id, label, models: visible }
  }).filter(group => group.models.length > 0)
  const problem = catalogError || saveError
  return h('div', { id: 'momo-cloud-models', ref: sectionRef, 'aria-busy': saving || undefined },
    problem ? h('p', { className: 'bt-error', role: 'alert' }, problem) : null,
    models == null ? (!catalogError ? h('div', { className: 'bt-momo-content', role: 'status' }, t('Loading…')) : null)
      : options.length ? h('div', { className: 'bt-momo-content bt-momo-model-controls' },
        h('p', { className: 'bt-set-hint' }, t('Choose the cloud models shown in Agent and Bot model pickers.')),
        h('input', { type: 'search', className: 'bt-input', value: query, placeholder: t('Search models…'), 'aria-label': t('Search models'), autoComplete: 'off', spellCheck: false, onChange: event => setQuery(event.target.value) }),
        visibleGroups.length > 0 ? h('div', { className: 'bt-momo-models' }, visibleGroups.map(group =>
          h('div', { key: group.id, className: 'bt-momo-model-group', role: 'group', 'aria-label': group.label },
            h('div', { className: 'bt-momo-model-family' }, group.label),
            group.models.map(model => {
              const name = model.name || model.id
              return h('label', { key: model.id, className: 'bt-momo-model-option', title: model.id },
                h('input', { type: 'checkbox', checked: selected.has(model.id), disabled, onChange: event => toggle?.(model.id, event.target.checked) }),
                h('span', { className: 'bt-momo-wrap' }, name, name !== model.id ? h('span', { className: 'bt-set-hint' }, model.id) : null))
            })))) : h('p', { className: 'bt-set-hint', role: 'status' }, t('No matching models.')),
        h('div', { className: 'bt-momo-actions' },
          h('span', { className: 'bt-set-hint', role: 'status' }, t('{selected} of {total} selected', { selected: selectedCount, total: options.length })),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || selectedCount === 0, onClick: clear }, t('Clear selection')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || (modelIds == null && draft === undefined), onClick: () => save?.(null) }, t('Show all models')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || draft === undefined, onClick: () => save?.(draft) }, t('Save model selection'))))
        : h('div', { className: 'bt-momo-content bt-set-hint' }, t('No cloud models are available for this account.')))
}

export function MoMoAccountControls({ Section, Row, status, issuer = '', setIssuer, cloudSection, models, modelIds, modelDraft, catalogError, modelSaveError, toggleModel, clearModels, saveModels, usage, page = 1, busy = null, error = '', statusError = '', notice = '', usageError = '', readOnly = false, operate, changePage }) {
  const state = status?.state
  const account = status?.account
  const connected = state === 'connected'
  const working = busy !== null
  const connection = status?.code === 'secure-storage-unavailable' ? SECURE_STORAGE : TEXT[state] ?? (statusError ? 'Unavailable' : 'Checking MoMo account…')
  const button = (label, name, body, disabled = working || readOnly) => h('button', { key: `${name}-${label}`, type: 'button', className: `bt-soft bt-soft-sm${name === 'sign-out' ? ' bt-secret-danger' : ''}`, disabled, onClick: () => operate(name, body) }, t(label))
  const time = value => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    const date = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
  }
  const row = (label, value) => h(Row, { label: t(label) }, value)
  return h('div', { className: 'bt-momo-account' }, h('style', null, MOMO_ACCOUNT_CSS),
    h(Section, { title: t('MoMo account') },
      row('Connection', h('span', { role: 'status' }, t(connection))),
      status?.issuer ? row('Model website', h('span', { className: 'bt-set-hint bt-momo-wrap' }, status.issuer)) : null,
      (!status || state === 'unsupported') ? null : (!account && state !== 'authorizing') ? h('form', { className: 'bt-momo-site', onSubmit: event => { event.preventDefault(); void operate('configure', { issuer }) } },
        h('label', { htmlFor: 'momo-account-issuer' }, t('Model website')),
        h('div', { className: 'bt-momo-actions' }, h('input', { id: 'momo-account-issuer', type: 'url', className: 'bt-input', placeholder: 'https://models.example.com', value: issuer, disabled: working || readOnly, onChange: event => setIssuer(event.target.value), autoComplete: 'url', spellCheck: false, required: true }), h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: working || readOnly || !issuer.trim() }, t('Save website')))) : null,
      account ? row('Account', h('span', { className: 'bt-momo-wrap' }, account.displayName || account.username, account.group ? ` · ${account.group}` : '')) : null,
      connected ? row('Wallet balance', h('strong', { 'data-cloud-balance': '' }, formatCloudQuota(account?.quota, status.billing))) : null,
      connected ? row('Total cloud usage', formatCloudQuota(account?.usedQuota, status.billing)) : null,
      !connected && state !== 'unsupported' ? h('p', { className: 'bt-set-hint bt-momo-note' }, t('Signing in opens a separate local account space and restarts MoMo. Existing local data stays on this device.')) : null,
      connected ? h('p', { className: 'bt-set-hint bt-momo-note' }, t('Cloud models use your New API wallet.')) : null,
      h('div', { className: 'bt-momo-actions', 'aria-busy': working || undefined },
        statusError || state === 'unavailable' ? button('Retry', 'status') : null,
        state === 'authorizing' ? button('Cancel', 'cancel', undefined, readOnly || (working && busy !== 'sign-in')) : null,
        ['signed-out', 'expired'].includes(state) ? [button('Sign in', 'sign-in', { intent: 'login' }), button('Register', 'sign-in', { intent: 'register' })] : null,
        connected ? [button('Top up', 'open', { page: 'topup' }), button('View website bills', 'open', { page: 'billing' }), button('Manage devices', 'open', { page: 'security' }), button('Refresh', 'refresh')] : null,
        account && state !== 'authorizing' ? button('Sign out', 'sign-out') : null),
      connected ? h('p', { className: 'bt-set-hint bt-momo-note' }, t('Signing out returns to your local space and restarts MoMo.')) : null,
      error || statusError ? h('p', { className: 'bt-error', role: 'alert' }, error || statusError) : null,
      notice ? h('p', { className: 'bt-set-hint bt-momo-note', role: 'status' }, notice) : null),
    connected ? h(Section, { title: t('MoMo Cloud') },
      h(CloudModelControls, { key: `${status.issuer ?? ''}/${account?.id ?? ''}`, sectionRef: cloudSection, models, modelIds, draft: modelDraft, catalogError, saveError: modelSaveError, disabled: working || readOnly, saving: busy === 'model-selection', toggle: toggleModel, clear: clearModels, save: saveModels }),
      h('p', { className: 'bt-set-hint bt-momo-note' }, t('Local agents and your own model connections use their own billing.'))) : null,
    connected ? h(Section, { title: t('Cloud usage and bills') },
      h('p', { className: 'bt-set-hint bt-momo-note' }, t('Amounts come from the model website after settlement.')),
      usageError ? h('p', { className: 'bt-error', role: 'alert' }, usageError) : null,
      usage === null ? (usageError ? null : h('div', { className: 'bt-momo-content', role: 'status' }, t('Loading…'))) : usage.items?.length ? h('div', { className: 'bt-momo-table-scroll', tabIndex: 0, role: 'region', 'aria-label': t('Cloud usage and bills') }, h('table', { className: 'bt-momo-table' },
        h('thead', null, h('tr', null, ['Time', 'Model', 'Input tokens', 'Output tokens', 'Charge', 'Request ID'].map(label => h('th', { key: label, scope: 'col' }, t(label))))),
        h('tbody', null, usage.items.map((item, index) => h('tr', { key: item.id || `${page}-${index}` }, h('td', null, time(item.timestamp)), h('td', null, item.model || '—'), h('td', null, item.inputTokens?.toLocaleString() ?? '—'), h('td', null, item.outputTokens?.toLocaleString() ?? '—'), h('td', null, formatCloudQuota(item.quota, status.billing)), h('td', null, h('code', null, item.requestId || '—'))))))) : h('div', { className: 'bt-momo-content bt-set-hint' }, t('No cloud usage yet.')),
      usage ? h('div', { className: 'bt-momo-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: working || page <= 1, onClick: () => changePage(page - 1) }, t('Previous')), h('span', { className: 'bt-set-hint', role: 'status' }, t('Page {page}', { page })), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: working || page * PAGE_SIZE >= usage.total, onClick: () => changePage(page + 1) }, t('Next'))) : null) : null)
}

const MOMO_ACCOUNT_CSS = `
.bt-momo-account{min-width:0}.bt-momo-wrap{overflow-wrap:anywhere}.bt-momo-site{padding:12px 16px;display:grid;gap:8px}.bt-momo-site .bt-input{min-width:0;flex:1}.bt-momo-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px}.bt-momo-site .bt-momo-actions,.bt-momo-model-controls .bt-momo-actions{padding:0}.bt-momo-note,.bt-momo-content{padding:12px 16px;margin:0}.bt-momo-model-controls{display:grid;gap:8px}.bt-momo-model-controls p{margin:0}
.bt-momo-models{display:grid;gap:8px;max-height:20rem;overflow:auto;padding:4px}
.bt-momo-model-group{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,16rem),1fr));gap:2px 12px;min-width:0}
.bt-momo-model-group+.bt-momo-model-group{padding-top:8px;border-top:1px solid var(--bt-line)}
.bt-momo-model-family{grid-column:1/-1;color:var(--bt-ink-2);font-size:12px;font-weight:600}
.bt-momo-model-option{display:flex;align-items:center;gap:8px;min-width:0;padding:4px 0}.bt-momo-model-option .bt-set-hint{display:block}.bt-momo-model-option input{accent-color:var(--bt-accent);flex:none}.bt-momo-table-scroll{overflow:auto;max-width:100%;padding:0 16px}.bt-momo-table{width:100%;border-collapse:collapse;font-size:12px;text-align:left}.bt-momo-table th,.bt-momo-table td{padding:10px 8px;border-bottom:1px solid var(--bt-line);white-space:nowrap}.bt-momo-table th{font-weight:500;color:var(--bt-ink-2)}.bt-momo-table code{font-size:11px}.bt-momo-account .bt-error{margin:12px 16px}.bt-momo-account .bt-secret-danger{color:var(--bt-danger)}.bt-momo-account :focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
`
