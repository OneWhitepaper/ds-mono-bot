import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { CloudModelRow, cloudModelName } from './cloud-model-preferences.js'
import { groupCloudModels } from './cloud-model-presentation.js'
import { hostText, language, t } from './i18n.js'
import { CheckIcon, ChevronDownIcon, MoveIcon, RefreshIcon } from './icons.js'
import { MODEL_EDITOR_CSS } from './model-editor.js'
import { SettingSection, StatusAlert } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { useLinger } from './motion.js'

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

export function MoMoAccountPage({ Section, actions, readOnly = false, focusModels = false, modelsOnly = false, onOpenAccount, configAction, request = call }) {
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
  const [connectionsRevision, setConnectionsRevision] = useState(0)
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
      return true
    } catch {
      if (live.current && version === revision.current) setCatalogError(t('Could not load cloud models. Retry.'))
      return false
    }
  }
  const loadCloud = async version => {
    if (modelsOnly) return loadModels(version)
    setUsageError('')
    const [models, bills] = await Promise.allSettled([loadModels(version), invoke('usage', { page: latestPage.current, pageSize: PAGE_SIZE })])
    if (!live.current || version !== revision.current) return
    if (bills.status === 'fulfilled') { setUsage(bills.value); setUsageError('') }
    else setUsageError(t('Could not load cloud usage. Retry.'))
    return models.status === 'fulfilled' && models.value === true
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
  }, [request, modelsOnly])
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
      if (name === 'refresh') {
        const refreshed = next?.state === 'connected' && !identityChanged && await loadCloud(version)
        if (!live.current || version !== revision.current) return
        setConnectionsRevision(value => value + 1)
        if (refreshed) setNotice(t('Models have been refreshed.'))
      }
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
      setNotice(t('Model display settings saved.'))
      void actions?.refreshModels?.()
    } catch {
      if (live.current && version === revision.current) setModelSaveError(t('Could not save model selection. Retry.'))
    } finally {
      if (live.current && version === revision.current) { operation.current = null; setBusy(null) }
    }
  }
  const savePreferences = async (model, preferences, snapshot) => {
    if (readOnly || operation.current || !modelSelection) return
    const version = ++revision.current
    operation.current = 'model-preferences'; setBusy('model-preferences')
    try {
      const next = await invoke('model-preferences-set', { id: model.id, api: model.api, preferences, ...snapshot })
      if (!live.current || version !== revision.current) return
      setModelSelection(next); setCatalogError('')
      void actions?.refreshModels?.()
      return true
    } catch {
      if (live.current && version === revision.current) return false
    } finally {
      if (live.current && version === revision.current) { operation.current = null; setBusy(null) }
    }
  }
  const connectionsChanged = async () => {
    const version = ++revision.current
    const next = await invoke('status')
    if (!live.current || version !== revision.current) return
    const refreshed = accept(next, version) === false && next?.state === 'connected' && await loadCloud(version)
    void actions?.refreshModels?.()
    return refreshed
  }
  const connectionsBusy = value => {
    if (value) {
      revision.current++
      operation.current = 'connection-repair'
      setBusy('connection-repair')
    } else if (operation.current === 'connection-repair') {
      operation.current = null
      if (live.current) setBusy(null)
    }
  }
  return h(MoMoAccountControls, { Section, status, issuer, setIssuer, cloudSection, models: modelSelection?.models ?? null, imageModels: modelSelection?.imageModels, revision: modelSelection?.revision, preferenceScope: modelSelection?.preferenceScope, modelIds: modelSelection?.modelIds, modelDraft, catalogError, modelSaveError, toggleModel, clearModels, saveModels, savePreferences, usage, page, busy, error, statusError, notice, usageError, readOnly, operate, changePage, modelsOnly, onOpenAccount, configAction, request, connectionsRevision, onConnectionsChanged: connectionsChanged, onConnectionsBusy: connectionsBusy, focusModels })
}

export function CloudRouteRepairs({ request = call, disabled = false, onChanged, onBusyChange, refreshKey, issuer, models, imageModels, catalogError, refreshing, onManageModels, onRefresh, configAction }) {
  const [view, setView] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [confirm, setConfirm] = useState(null)
  const [detailsOpen, setDetailsOpen] = useState(false), [notice, setNotice] = useState('')
  const current = useRef(null), live = useRef(false), running = useRef(false), reads = useRef(0)
  const restoring = confirm?.method === 'restore-route'
  const [shown, leaving] = useLinger(Boolean(restoring), 120)
  if (restoring) current.current = confirm
  const load = async () => {
    const read = ++reads.current
    try {
      const next = await request('momo-account-route-repairs')
      if (live.current && read === reads.current) setView(next)
    } catch { if (live.current && read === reads.current) setError(t('Could not inspect cloud connections. Retry.')) }
  }
  useEffect(() => { live.current = true; setError(''); void load(); return () => { live.current = false; reads.current++ } }, [request, refreshKey])
  const perform = async () => {
    if (running.current || disabled || !confirm) return
    const next = confirm
    running.current = true
    setBusy(true); setError(''); setNotice(''); onBusyChange?.(true)
    try {
      const target = next.providers ? { providers: next.providers } : { provider: next.id }
      await request(`momo-account-${next.method}`, { ...target, revision: next.revision })
      if (!live.current) return
      const refreshed = await onChanged?.(next.method)
      if (!live.current) return
      setConfirm(null)
      if (next.method === 'restore-route') setNotice(t('Previous connection settings restored.'))
      else if (refreshed !== false) setNotice(t('Connection repaired. Models have been refreshed.'))
    } catch (failure) {
      if (live.current) { setError(hostText(failure?.message ?? String(failure)) || t('Connection repair did not complete. Try again.')); setConfirm(null) }
    } finally {
      if (live.current) { await load(); setBusy(false) }
      running.current = false
      onBusyChange?.(false)
    }
  }
  const choose = (candidate, method) => {
    const providers = method === 'repair-route' && view.candidates.length > 1 ? view.candidates.map(item => item.id) : undefined
    setError(''); setNotice(''); setConfirm({ ...candidate, method, providers, revision: view.revision })
  }
  const candidates = view?.candidates ?? []
  const backups = view?.backups ?? []
  const repairing = confirm && !restoring
  const ready = view !== null && !busy && !refreshing && !error && !catalogError && !candidates.length && models != null && Boolean(models.length || imageModels?.length)
  const checking = (!view && !error) || refreshing
  let title = 'No cloud models are currently available on the desktop.'
  let description = null
  if (busy) {
    title = 'Repairing connection…'
    description = 'Updating the connection and synchronizing models…'
  } else if (repairing) {
    title = 'Reconnect cloud models to this account?'
    description = confirm.providers ? 'Save a backup of each of these {count} old connections, clear them, and synchronize models from the current account.'
      : 'Save a backup of this old connection, clear it, and synchronize models from the current account.'
  } else if (checking) {
    title = 'Checking cloud connections…'
  } else if (candidates.length) {
    title = 'Cloud model connection needs repair'
    description = 'Old connection settings are preventing model synchronization.'
  } else if (error || catalogError) {
    title = 'Model synchronization failed'
    description = 'Refresh the cloud model list to try again.'
  } else if (ready) {
    title = 'Cloud models are ready'
    description = 'Models are synchronized. Choose a model in your chat.'
  } else if (models == null) {
    title = 'Checking cloud connections…'
  }
  const inactive = disabled || busy
  const item = current.current
  return h('div', { className: 'bt-momo-connection', 'data-cloud-route-repairs': '' },
    h(SettingSection, { title: t('Cloud models'), className: 'bt-momo-cloud-section', action: h('span', { className: 'bt-momo-status', 'data-tone': ready ? 'ready' : candidates.length || error || catalogError ? 'warn' : undefined, role: 'status' }, t(busy ? 'Repairing connection…' : ready ? 'Ready' : !checking && candidates.length ? 'Connection issue' : '')) },
      h('div', { className: 'bt-momo-cloud-state', 'data-tone': ready ? 'ready' : candidates.length || error || catalogError ? 'warn' : undefined, 'aria-busy': busy || undefined },
        h('span', { className: 'bt-momo-cloud-icon', 'aria-hidden': true }, h(ready ? CheckIcon : RefreshIcon)),
        h('div', { className: 'bt-momo-cloud-copy', 'aria-live': 'polite' },
          h('h4', null, t(title)),
          description ? h('p', null, t(description, { count: confirm?.providers?.length })) : null,
          !busy ? h('div', { className: 'bt-momo-actions' },
            repairing ? [h('button', { key: 'repair', type: 'button', className: 'bt-send bt-soft-sm', disabled: inactive, onClick: perform }, t('Start repair')), h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: inactive, onClick: () => setConfirm(null) }, t('Cancel'))]
              : candidates.length ? [h('button', { key: 'repair', type: 'button', className: 'bt-send bt-soft-sm', disabled: inactive, onClick: () => choose(candidates[0], 'repair-route') }, t('Repair connection')), h('button', { key: 'why', type: 'button', className: 'bt-soft bt-soft-sm bt-momo-quiet', onClick: () => setDetailsOpen(value => !value) }, t('View reason'))]
                : ready ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: inactive, onClick: onManageModels }, t('Manage displayed models'))
                  : error || catalogError || view && models != null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: inactive, onClick: async () => { setError(''); await load(); await onRefresh?.() } }, t('Retry')) : null) : null))),
    h(StatusAlert, { error, notice }),
    h('details', { className: 'bt-momo-details', open: detailsOpen, onToggle: event => setDetailsOpen(event.currentTarget.open) },
      h('summary', null, t('Connection details and repair history'), h(ChevronDownIcon)),
      h('div', { className: 'bt-momo-details-body' },
        h('dl', { className: 'bt-momo-connection-facts' },
          issuer ? [h('dt', { key: 'site-label' }, t('Model website')), h('dd', { key: 'site' }, issuer)] : null,
          candidates.map(candidate => [h('dt', { key: `${candidate.id}-label` }, t('Local connection')), h('dd', { key: candidate.id }, h('code', null, candidate.id), h('p', { className: 'bt-set-hint' }, t('This old connection is not linked to the current account.')))])),
        backups.map(saved => h('div', { className: 'bt-momo-backup', key: saved.id },
          h('div', null, h('p', null, t('Last repair backup')), h('p', { className: 'bt-set-hint' }, t('Restore the connection settings saved before the last repair.')), h('code', null, saved.id)),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: inactive, onClick: () => choose(saved, 'restore-route') }, t('Undo last repair')))),
        configAction)),
    shown ? h(Dialog, { open: Boolean(restoring), leaving, title: t('Undo the last connection repair?'), label: t('Undo the last connection repair?'), size: 'sm', portal: true, focusTrap: true, onClose: busy ? null : () => setConfirm(null), footer: [
      h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setConfirm(null) }, t('Cancel')),
      h('button', { key: 'apply', type: 'button', className: 'bt-send bt-soft-sm', disabled: inactive, onClick: perform }, t('Undo repair')),
    ] }, h('div', { className: 'bt-momo-content' },
      h('p', null, t('Restore the previous connection settings and credential. Cloud models may need another repair afterward.')),
      h('p', { className: 'bt-set-hint' }, h('code', null, item?.id)))) : null)
}

function CloudModelControls({ sectionRef, models, imageModels, revision, preferenceScope, modelIds, draft, catalogError, saveError, disabled, saving, toggle, clear, save, savePreferences, modelsOnly }) {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(null)
  const groups = useMemo(() => groupCloudModels(models ?? []), [models])
  const routes = useMemo(() => {
    const byId = new Map()
    for (const model of models ?? []) {
      if (!byId.has(model.id)) byId.set(model.id, [])
      byId.get(model.id).push(model)
    }
    return byId
  }, [models])
  const options = groups.flatMap(group => group.models)
  const inherited = model => modelIds == null || modelIds.includes(model.id)
  const selected = (model, image = false) => model.preferences?.visible ?? (image || (draft === undefined ? inherited(model) : draft.includes(model.id)))
  const selectedCount = options.filter(model => selected(model)).length
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const images = (imageModels ?? []).map(model => ({ ...model, api: 'image-generation' }))
  const seenGroups = [...groups, { id: 'images', label: t('Image models'), models: images }]
  const visibleGroups = seenGroups.map(group => {
    const label = group.id === 'other' ? t('Other models') : group.label
    const visible = group.models.filter(model => {
      const labels = (routes.get(model.id) ?? []).map(item => item.preferences?.displayName).filter(Boolean).join(' ')
      const text = `${cloudModelName(model)} ${model.name ?? ''} ${model.model ?? model.id} ${model.group ?? ''} ${labels} ${label} ${group.id === 'other' ? '' : group.id}`.toLowerCase()
      return tokens.every(token => text.includes(token))
    })
    return { id: group.id, label, models: visible }
  }).filter(group => group.models.length > 0)
  const problem = catalogError || saveError
  return h('div', { id: 'momo-cloud-models', ref: sectionRef, 'aria-busy': saving || undefined },
    problem ? h('p', { className: 'bt-error', role: 'alert' }, problem) : null,
    models == null ? (!catalogError ? h('div', { className: 'bt-momo-content', role: 'status' }, t('Loading…')) : null)
      : options.length || images.length ? h('div', { className: 'bt-momo-content bt-momo-model-controls' },
        h('p', { className: 'bt-set-hint' }, t(modelsOnly ? 'Models sync from your MoMo account. Local preferences are shared by Agent and Bot.' : 'Choose the cloud models shown in Agent and Bot model pickers.')),
        !modelsOnly && options.some(model => model.preferences?.visible !== undefined) ? h('p', { className: 'bt-set-hint' }, t('An individual visibility preference takes priority over the list selection.')) : null,
        h('input', { type: 'search', className: 'bt-input', value: query, placeholder: t('Search models…'), 'aria-label': t('Search models'), autoComplete: 'off', spellCheck: false, onChange: event => setQuery(event.target.value) }),
        visibleGroups.length > 0 ? h('div', { className: 'bt-momo-models' }, visibleGroups.map(group =>
          h('div', { key: group.id, className: 'bt-momo-model-group', role: 'group', 'aria-label': group.label },
            h('div', { className: 'bt-momo-model-family' }, group.label),
            group.models.map(model => {
              const image = group.id === 'images'
              const key = JSON.stringify([image, model.id])
              return h(CloudModelRow, { key, model, routes: image ? [model] : routes.get(model.id) ?? [model], expanded: expanded === key,
                onToggle: () => setExpanded(current => current === key ? null : key), save: savePreferences, disabled, revision, preferenceScope,
                quick: modelsOnly || image ? null : event => toggle?.(model.id, event.target.checked), selected: selected(model, image),
                inheritedVisible: image || (draft === undefined ? inherited(model) : draft.includes(model.id)), visibilityLocked: !image && draft !== undefined })
            })))) : h('p', { className: 'bt-set-hint', role: 'status' }, t('No matching models.')),
        !modelsOnly && options.length ? h('div', { className: 'bt-momo-actions' },
          h('span', { className: 'bt-set-hint', role: 'status' }, t('{selected} of {total} selected', { selected: selectedCount, total: options.length })),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || selectedCount === 0, onClick: clear }, t('Clear selection')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || (modelIds == null && draft === undefined), onClick: () => save?.(null) }, t('Show all models')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || draft === undefined, onClick: () => save?.(draft) }, t('Save model selection'))) : null)
        : catalogError ? null : h('div', { className: 'bt-momo-content bt-set-hint' }, t('No cloud models are currently available on the desktop.')))
}

export function MoMoAccountControls({ Section, status, issuer = '', setIssuer, cloudSection, models, imageModels, revision, preferenceScope, modelIds, modelDraft, catalogError, modelSaveError, toggleModel, clearModels, saveModels, savePreferences, usage, page = 1, busy = null, error = '', statusError = '', notice = '', usageError = '', readOnly = false, operate, changePage, modelsOnly = false, onOpenAccount, configAction, request = call, connectionsRevision, onConnectionsChanged, onConnectionsBusy, focusModels = false }) {
  const [dialog, setDialog] = useState(null)
  const lastDialog = useRef(null)
  const [shown, leaving] = useLinger(dialog !== null, 120)
  if (dialog) lastDialog.current = dialog
  const state = status?.state
  const account = status?.account
  const connected = state === 'connected'
  const working = busy !== null
  const connection = status?.code === 'secure-storage-unavailable' ? SECURE_STORAGE : TEXT[state] ?? (statusError ? 'Unavailable' : 'Checking MoMo account…')
  const button = (label, name, body, disabled = working || readOnly, primary = false, external = false) => h('button', { key: `${name}-${label}`, type: 'button', className: `${primary ? 'bt-send' : 'bt-soft bt-with-icon'} bt-soft-sm${name === 'sign-out' ? ' bt-secret-danger' : ''}`, disabled, onClick: () => name === 'sign-out' ? setDialog('sign-out') : operate?.(name, body) }, t(label), external ? h(MoveIcon) : null)
  const time = value => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    const date = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
  }
  useEffect(() => { setDialog(null) }, [status?.issuer, account?.id])
  useEffect(() => { if (focusModels && connected) setDialog('models') }, [focusModels, connected])
  const modelControls = connected ? h(CloudModelControls, {
    key: `${status.issuer ?? ''}/${account?.id ?? ''}`, sectionRef: cloudSection, models, imageModels, revision, preferenceScope, modelIds,
    draft: modelDraft, catalogError, saveError: modelSaveError, disabled: working || readOnly, saving: busy === 'model-selection' || busy === 'model-preferences',
    toggle: toggleModel, clear: clearModels, save: saveModels, savePreferences, modelsOnly,
  }) : null
  const style = h('style', null, MOMO_ACCOUNT_CSS)
  if (modelsOnly) return h('div', { className: 'bt-momo-account' }, style,
    h(Section, { title: t('MoMo cloud models'), action: connected ? button('Refresh cloud models', 'refresh') : null },
      modelControls ?? h('p', { className: 'bt-momo-note bt-set-hint', role: 'status' }, t(state === 'signed-out' ? 'Sign in from MoMo account settings to use cloud models.' : connection)),
      statusError || error ? h('p', { className: 'bt-error', role: 'alert' }, error || statusError) : null,
      statusError || state === 'unavailable' || (onOpenAccount && ['signed-out', 'expired', 'unconfigured'].includes(state)) ? h('div', { className: 'bt-momo-actions' },
        statusError || state === 'unavailable' ? button('Retry', 'status') : null,
        onOpenAccount && ['signed-out', 'expired', 'unconfigured'].includes(state) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpenAccount }, t('Manage MoMo account')) : null) : null))
  const signOut = h('div', { className: 'bt-momo-signout' },
    h('div', null, h('p', { className: 'bt-momo-label' }, t('Sign out of this account')), h('p', { className: 'bt-set-hint' }, t('Signing out returns to your local space and restarts MoMo.'))),
    button('Sign out', 'sign-out'))
  return h('div', { className: 'bt-momo-account bt-momo-overview' }, style,
    h('div', { className: 'bt-momo-toolbar' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon bt-momo-quiet', disabled: working || readOnly, onClick: () => operate?.(connected ? 'refresh' : 'status') }, h(RefreshIcon), t(busy === 'refresh' ? 'Loading…' : 'Refresh'))),
    h(StatusAlert, { error: error || statusError, notice }),
    connected ? h('div', { className: 'bt-momo-profile' },
      h('span', { className: 'bt-momo-avatar', 'aria-hidden': true }, (account?.displayName || account?.username || 'MoMo').slice(0, 2).toUpperCase()),
      h('div', { className: 'bt-momo-profile-copy' }, h('p', { className: 'bt-momo-name' }, account?.displayName || account?.username), h('span', { className: 'bt-momo-status', 'data-tone': 'ready' }, t('Signed in'))),
      button('Manage devices', 'open', { page: 'security' }, working || readOnly, false, true)) : null,
    connected ? h(Section, { className: 'bt-momo-wallet-section' },
      h('div', { className: 'bt-momo-wallet' },
        h('div', { className: 'bt-momo-wallet-top' },
          h('div', null, h('p', { className: 'bt-set-hint' }, t('Wallet balance')), h('strong', { className: 'bt-momo-balance', 'data-cloud-balance': '' }, formatCloudQuota(account?.quota, status.billing))),
          h('div', { className: 'bt-momo-actions' }, button('Top up on website', 'open', { page: 'topup' }, working || readOnly, true, true), button('View bills', 'open', { page: 'billing' }, working || readOnly, false, true))),
        h('div', { className: 'bt-momo-wallet-bottom' }, h('p', null, t('Cloud model calls are charged to your wallet by usage.')), h('p', null, t('Total cloud usage'), ' ', h('span', { className: 'bt-momo-quota' }, formatCloudQuota(account?.usedQuota, status.billing)))))) : null,
    connected ? h(CloudRouteRepairs, { key: `${status.issuer}/${account?.id}`, request, disabled: readOnly || working && busy !== 'connection-repair', refreshKey: connectionsRevision,
      onChanged: onConnectionsChanged, onBusyChange: onConnectionsBusy, issuer: status.issuer, models, imageModels, catalogError,
      refreshing: busy === 'refresh', onManageModels: () => setDialog('models'), onRefresh: () => operate?.('refresh'), configAction }) : null,
    !connected ? h('div', { className: 'bt-momo-signin' },
      h('h3', null, t('Sign in to MoMo to use cloud models')),
      h('p', { className: 'bt-set-hint', role: 'status' }, t(['signed-out'].includes(state) ? 'Sign in to choose cloud models and view your wallet and bills.' : connection)),
      h('div', { className: 'bt-momo-actions', 'aria-busy': working || undefined },
        ['signed-out', 'expired'].includes(state) ? [button('Sign in to MoMo', 'sign-in', { intent: 'login' }, working || readOnly, true, true), button('Register', 'sign-in', { intent: 'register' })] : null,
        statusError || state === 'unavailable' ? button('Retry', 'status') : null,
        state === 'authorizing' ? button('Cancel', 'cancel', undefined, readOnly || working && busy !== 'sign-in') : null),
      state && state !== 'unsupported' ? h('p', { className: 'bt-set-hint' }, t('Signing in opens a separate local account space and restarts MoMo. Existing local data stays on this device.')) : null,
      status && !['unsupported', 'authorizing'].includes(state) ? h('details', { className: 'bt-momo-details', open: state === 'unconfigured' || undefined },
        h('summary', null, t('Model website'), h(ChevronDownIcon)),
        h('form', { className: 'bt-momo-site', onSubmit: event => { event.preventDefault(); void operate?.('configure', { issuer }) } },
          h('label', { htmlFor: 'momo-account-issuer' }, t('Model website')),
          h('div', { className: 'bt-momo-actions' }, h('input', { id: 'momo-account-issuer', type: 'url', className: 'bt-input', placeholder: 'https://models.example.com', value: issuer, disabled: working || readOnly || Boolean(account), onChange: event => setIssuer?.(event.target.value), autoComplete: 'url', spellCheck: false, required: true }), h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: working || readOnly || Boolean(account) || !issuer.trim() }, t('Save website')))), configAction) : null,
      h('p', { className: 'bt-set-hint bt-momo-local-note' }, t('Local models and local agents remain available.')),
      account && state !== 'authorizing' ? signOut : null) : null,
    connected ? h('details', { className: 'bt-momo-details bt-momo-ledger' }, h('summary', null, t('Cloud usage and bills'), h(ChevronDownIcon)), h(Section, null,
      h('p', { className: 'bt-set-hint bt-momo-note' }, t('Amounts come from the model website after settlement.')),
      usageError ? h('p', { className: 'bt-error', role: 'alert' }, usageError) : null,
      usage === null ? (usageError ? null : h('div', { className: 'bt-momo-content', role: 'status' }, t('Loading…'))) : usage.items?.length ? h('div', { className: 'bt-momo-table-scroll', tabIndex: 0, role: 'region', 'aria-label': t('Cloud usage and bills') }, h('table', { className: 'bt-momo-table' },
        h('thead', null, h('tr', null, ['Time', 'Model', 'Input tokens', 'Output tokens', 'Charge', 'Request ID'].map(label => h('th', { key: label, scope: 'col' }, t(label))))),
        h('tbody', null, usage.items.map((item, index) => h('tr', { key: item.id || `${page}-${index}` }, h('td', null, time(item.timestamp)), h('td', null, item.model || '—'), h('td', null, item.inputTokens?.toLocaleString() ?? '—'), h('td', null, item.outputTokens?.toLocaleString() ?? '—'), h('td', null, formatCloudQuota(item.quota, status.billing)), h('td', null, h('code', null, item.requestId || '—'))))))) : h('div', { className: 'bt-momo-content bt-set-hint' }, t('No cloud usage yet.')),
      usage ? h('div', { className: 'bt-momo-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: working || page <= 1, onClick: () => changePage(page - 1) }, t('Previous')), h('span', { className: 'bt-set-hint', role: 'status' }, t('Page {page}', { page })), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: working || page * PAGE_SIZE >= usage.total, onClick: () => changePage(page + 1) }, t('Next'))) : null)) : null,
    connected ? signOut : null,
    shown ? h(Dialog, { open: dialog !== null, leaving, title: t(lastDialog.current === 'models' ? 'Manage displayed models' : 'Sign out and restart MoMo?'), size: lastDialog.current === 'models' ? 'lg' : 'sm', portal: true, focusTrap: true, onClose: working ? null : () => setDialog(null), className: lastDialog.current === 'models' ? 'bt-momo-model-dialog' : '', footer: lastDialog.current === 'models'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: working, onClick: () => setDialog(null) }, t('Done'))
      : [h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: working, onClick: () => setDialog(null) }, t('Cancel')), h('button', { key: 'confirm', type: 'button', className: 'bt-send bt-soft-sm', disabled: working || readOnly, onClick: async () => { await operate?.('sign-out'); setDialog(null) } }, t('Sign out and restart'))] },
    lastDialog.current === 'models' ? h('div', { className: 'bt-momo-account' }, h(StatusAlert, { notice }), modelControls) : h('p', null, t('MoMo will restart into your local space. Sign in again to return to this account’s local chats.'))) : null)
}

const MOMO_ACCOUNT_CSS = `
${MODEL_EDITOR_CSS}
.bt-momo-account{min-width:0}.bt-momo-wrap{overflow-wrap:anywhere}.bt-momo-site{padding:12px 16px;display:grid;gap:8px}.bt-momo-site .bt-input{min-width:0;flex:1}.bt-momo-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px}.bt-momo-site .bt-momo-actions,.bt-momo-model-controls .bt-momo-actions{padding:0}.bt-momo-note,.bt-momo-content{padding:12px 16px;margin:0}.bt-momo-model-controls{display:grid;gap:8px}.bt-momo-model-controls p{margin:0}
.bt-momo-models{display:grid;gap:8px;min-width:0;padding:4px}
.bt-momo-model-group{display:grid;grid-template-columns:minmax(0,1fr);min-width:0}
.bt-momo-model-group+.bt-momo-model-group{padding-top:8px;border-top:1px solid var(--bt-line)}
.bt-momo-model-family{padding:3px 8px;color:var(--bt-ink-2);font-size:12px;font-weight:600}
.bt-momo-model-group .bt-pv-model-id{max-width:60%}
.bt-momo-model-option{display:flex;align-items:center;padding:8px}.bt-momo-model-option input{accent-color:var(--bt-accent);flex:none}
.bt-momo-pref-panel{min-width:0;display:grid;gap:12px;padding:12px;border:1px solid var(--bt-line);border-radius:8px}.bt-momo-pref-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.bt-momo-pref-facts,.bt-momo-pref-facts dd{margin:0}.bt-momo-pref-facts dd{overflow-wrap:anywhere}.bt-momo-pref-toggles{display:flex;align-items:center;flex-wrap:wrap;gap:8px 18px}.bt-momo-pref-toggle{display:flex;align-items:center;gap:8px;font-size:12px}.bt-momo-pref-error{color:var(--bt-danger);font-size:12px}.bt-momo-model-controls .bt-momo-pref-panel .bt-momo-actions{justify-content:flex-end}
.bt-momo-model-badges{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px;max-width:50%}
.bt-momo-model-badges .bt-pv-fact{white-space:nowrap}
.bt-momo-table-scroll{overflow:auto;max-width:100%;padding:0 16px}.bt-momo-table{width:100%;border-collapse:collapse;font-size:12px;text-align:left}.bt-momo-table th,.bt-momo-table td{padding:10px 8px;border-bottom:1px solid var(--bt-line);white-space:nowrap}.bt-momo-table th{font-weight:500;color:var(--bt-ink-2)}.bt-momo-table code{font-size:11px}.bt-momo-account .bt-error{margin:12px 16px}.bt-momo-account .bt-secret-danger{color:var(--bt-danger)}.bt-momo-account :focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-momo-overview{display:flex;flex-direction:column;gap:24px;container-type:inline-size}
.bt-momo-overview>.bt-momo-toolbar{display:flex;justify-content:flex-end;margin-bottom:-14px}
.bt-momo-overview>.bt-error,.bt-momo-overview>.bt-set-hint{margin:0}
.bt-momo-profile{display:flex;align-items:center;gap:12px;min-width:0}
.bt-momo-avatar{flex:none;width:44px;height:44px;display:grid;place-items:center;border-radius:12px;background:var(--bt-hover);font-size:15px;font-weight:600}
.bt-momo-profile-copy{min-width:0;flex:1}.bt-momo-name{margin:0;font-size:15px;font-weight:600;overflow-wrap:anywhere}
.bt-momo-profile>.bt-soft{background:none;box-shadow:none}
.bt-momo-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--bt-ink-2)}
.bt-momo-status:empty{display:none}.bt-momo-status:not(:empty)::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.bt-momo-status[data-tone=ready]{color:color-mix(in srgb,var(--bt-green) 40%,var(--bt-ink))}.bt-momo-status[data-tone=warn]{color:var(--bt-warn)}
.bt-momo-overview p{margin:0}.bt-momo-overview button svg{width:15px;height:15px;flex:none}
.bt-momo-overview .bt-send{height:auto;min-height:34px;width:auto;padding:7px 13px;font-size:12px;border-radius:8px;background:var(--bt-user);color:var(--bt-user-ink);gap:7px;flex:none;box-sizing:border-box;white-space:normal}
.bt-momo-overview .bt-soft{height:auto;min-height:34px;white-space:normal;border-radius:8px;line-height:18px}
.bt-momo-overview .bt-momo-quiet{background:none;box-shadow:none;color:var(--bt-ink-2)}
.bt-momo-wallet-section>.bt-set-card{box-shadow:none;border-color:var(--bt-line-2)}
.bt-momo-wallet{padding:22px 24px;display:grid;gap:18px}
.bt-momo-wallet-top,.bt-momo-wallet-bottom{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.bt-momo-wallet-top>.bt-momo-actions{padding:0}.bt-momo-wallet-bottom{align-items:baseline;color:var(--bt-ink-2);font-size:12px}
.bt-momo-balance{display:block;margin-top:6px;font-size:29px;line-height:1.3;font-weight:600;letter-spacing:-.025em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.bt-momo-quota{font-variant-numeric:tabular-nums}
.bt-momo-cloud-section>.bt-la-sec-head>h3{font-size:16px;line-height:22px;font-weight:600;color:var(--bt-ink);padding:0}
.bt-momo-cloud-section>.bt-la-sec-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-momo-cloud-section>.bt-set-card{border:0;box-shadow:none;background:var(--bt-hover)}
.bt-momo-cloud-section>.bt-set-card:has([data-tone=warn]){background:color-mix(in srgb,var(--bt-warn) 6%,var(--bt-card))}
.bt-momo-cloud-section>.bt-set-card:has([data-tone=ready]){background:color-mix(in srgb,var(--bt-green) 5%,var(--bt-card))}
.bt-momo-cloud-state{display:flex;align-items:flex-start;gap:12px;padding:20px;color:var(--bt-ink)}
.bt-momo-cloud-state[data-tone=warn]{color:var(--bt-warn)}
.bt-momo-cloud-icon{padding-top:2px;display:flex;flex:none}.bt-momo-cloud-icon svg{width:19px;height:19px}
.bt-momo-cloud-state[data-tone=ready] .bt-momo-cloud-icon{color:color-mix(in srgb,var(--bt-green) 40%,var(--bt-ink))}
.bt-momo-cloud-copy{flex:1;min-width:0}.bt-momo-cloud-copy h4{margin:0;font-size:14px;font-weight:600;line-height:22px}
.bt-momo-cloud-copy>p{font-size:12px;line-height:1.75;margin-top:5px;color:var(--bt-ink-2)}
.bt-momo-cloud-state[data-tone=warn] .bt-momo-cloud-copy>p{color:var(--bt-warn)}
.bt-momo-cloud-copy>.bt-momo-actions{padding:14px 0 0}
.bt-momo-details{min-width:0}.bt-momo-details>summary{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 0;list-style:none;cursor:pointer;font-size:12px;color:var(--bt-ink-2)}
.bt-momo-details>summary::-webkit-details-marker{display:none}.bt-momo-details>summary svg{width:14px;height:14px;flex:none}.bt-momo-details[open]>summary svg{transform:rotate(180deg)}
.bt-momo-details-body{padding:4px 0 12px}.bt-momo-connection-facts{display:grid;grid-template-columns:100px minmax(0,1fr);gap:10px 12px;margin:0;font-size:12px}
.bt-momo-connection-facts dt{color:var(--bt-ink-2)}.bt-momo-connection-facts dd{margin:0;overflow-wrap:anywhere}.bt-momo-connection-facts code,.bt-momo-backup code{font-size:11px;overflow-wrap:anywhere}
.bt-momo-backup{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid var(--bt-line);margin-top:16px;padding-top:16px;font-size:12px}
.bt-momo-backup>div{min-width:0;flex:1 1 200px}.bt-momo-backup .bt-set-hint{margin-top:3px}.bt-momo-details-body>button,.bt-momo-details-body>.bt-settings-actions{margin-top:16px}
.bt-momo-connection>.bt-set-hint,.bt-momo-connection>.bt-error{font-size:12px;margin:12px 0}
.bt-momo-ledger{margin-top:-24px}.bt-momo-ledger>.bt-set-section>.bt-set-card{box-shadow:none}
.bt-momo-signout{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;border-top:1px solid var(--bt-line);padding-top:22px}
.bt-momo-signout>div{min-width:0;flex:1 1 220px}.bt-momo-label{font-size:13px;font-weight:500}.bt-momo-signout .bt-set-hint{margin-top:4px;font-size:12px}
.bt-momo-signin{display:grid;gap:16px;padding:16px 0}.bt-momo-signin>h3{margin:0;font-size:20px;font-weight:600}.bt-momo-signin>.bt-momo-actions{padding:0}.bt-momo-signin .bt-momo-site{padding:8px 0}
.bt-momo-local-note{border-top:1px solid var(--bt-line);padding-top:20px}.bt-momo-model-dialog .bt-ui-dialog-body{min-width:0}
@container (max-width:560px){.bt-momo-wallet{padding:18px}.bt-momo-balance{font-size:26px}.bt-momo-profile{flex-wrap:wrap}.bt-momo-profile>.bt-with-icon{margin-left:auto}.bt-momo-cloud-state{padding:16px;gap:9px}.bt-momo-connection-facts{grid-template-columns:84px minmax(0,1fr)}}
`
