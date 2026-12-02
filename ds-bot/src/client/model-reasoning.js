import { createElement as h, useEffect, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'

const LEVEL_NAMES = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' }
const unavailable = () => new Error('Thinking levels cannot be configured for this model here.')
const configuredModel = (detail, id) => ({
  ...(Array.isArray(detail?.models?.user) ? detail.models.user : detail?.models?.inherited ?? []).find(item => item.id === id),
  ...detail?.models?.overrides?.[id],
})

export function reasoningPatch(detail, modelId, reasoningEfforts) {
  if (detail?.writable === false || detail?.family !== 'pi-ai' || !detail?.models?.reasoningLevels?.length) throw unavailable()
  const fields = detail.fields ?? []
  const models = detail.models
  const list = Array.isArray(models.user) ? models.user : models.inherited?.length ? models.inherited : undefined
  if (list && fields.includes('models')) {
    if (!list.some(model => model.id === modelId)) throw unavailable()
    const overrides = models.overrides ?? {}
    if (Object.keys(overrides).some(id => !list.some(model => model.id === id))) throw unavailable()
    // DSH accepts a model list or overrides. Preserve existing per-model fields in the list.
    return { models: list.map(model => ({ ...model, ...overrides[model.id], id: model.id, ...(model.id === modelId ? { reasoningEfforts } : {}) })) }
  }
  if (fields.includes('modelOverrides')) {
    if (![...(models.installed ?? []), ...(models.served ?? [])].some(model => model.id === modelId)) throw unavailable()
    const overrides = models.overrides ?? {}
    return { modelOverrides: { ...overrides, [modelId]: { ...overrides[modelId], reasoningEfforts } } }
  }
  throw unavailable()
}

export function ModelReasoningSetup({ modelRef, actions, disabled, onSaved }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState(null)
  const [selected, setSelected] = useState([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const live = useRef(true)
  const pending = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const slash = modelRef.indexOf('/')
  const provider = modelRef.slice(0, slash)
  const modelId = modelRef.slice(slash + 1)
  const levelsOf = value => (value?.models?.reasoningLevels ?? []).filter(level => typeof level === 'string' && level.length > 0 && !(value.models.levelsOnly && level === 'off'))
  const levels = levelsOf(detail)
  const model = configuredModel(detail, modelId)
  const start = async () => {
    if (disabled || pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    setOpen(true)
    try {
      const next = await actions.providerDetail(provider)
      reasoningPatch(next, modelId, { low: 'low' })
      if (!live.current) return
      const available = levelsOf(next)
      const current = configuredModel(next, modelId)
      const existing = current?.reasoningEfforts
      setDetail(next)
      setSelected(available.filter(level => existing && typeof existing === 'object' ? Object.hasOwn(existing, level) : ['low', 'medium', 'high'].includes(level)))
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      pending.current = false
      if (live.current) setBusy(false)
    }
  }
  const save = async () => {
    if (disabled || pending.current || !selected.some(level => level !== 'off')) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const mapping = Object.fromEntries(levels.filter(level => selected.includes(level)).map(level => [level, model?.reasoningEfforts && Object.hasOwn(model.reasoningEfforts, level) ? model.reasoningEfforts[level] : level === 'off' ? null : level]))
      const patch = reasoningPatch(detail, modelId, mapping)
      await actions.saveProvider({ provider, revision: detail.revision, patch })
      await onSaved?.()
      if (live.current) setOpen(false)
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      pending.current = false
      if (live.current) setBusy(false)
    }
  }
  return h('div', { className: 'bt-reasoning-setup', role: 'group', 'aria-label': t('Thinking level') },
    h('div', { className: 'bt-effort-head' }, h('span', { className: 'bt-effort-label' }, t('Thinking level')), h('span', { className: 'bt-effort-label' }, t('Not configured'))),
    !open ? h('button', { type: 'button', disabled, onClick: () => { void start() } }, t('Configure thinking levels…')) : null,
    open && busy && !detail ? h('p', { className: 'bt-set-hint', role: 'status' }, t('Loading…')) : null,
    open && detail ? h('div', { className: 'bt-reasoning-form' },
      h('p', { className: 'bt-set-hint' }, t('Choose the thinking levels this model supports.')),
      h('div', { className: 'bt-reasoning-levels', role: 'group', 'aria-label': t('Reasoning levels') }, levels.map(level => h('button', {
        key: level, type: 'button', 'aria-pressed': selected.includes(level), disabled: disabled || busy,
        onClick: () => setSelected(current => current.includes(level) ? current.filter(item => item !== level) : [...current, level]),
      }, level === 'max' && model?.reasoningEfforts?.max === 'ultra' ? 'Ultra' : t(Object.hasOwn(LEVEL_NAMES, level) ? LEVEL_NAMES[level] : level)))),
      h('div', { className: 'bt-reasoning-actions' },
        h('button', { type: 'button', disabled: busy, onClick: () => { setOpen(false); setError('') } }, t('Cancel')),
        h('button', { type: 'button', disabled: disabled || busy || !selected.some(level => level !== 'off'), onClick: () => { void save() } }, t('Save')))) : null,
    error ? h('p', { className: 'bt-set-hint bt-danger', role: 'alert' }, error) : null,
    open && !detail && !busy ? h('button', { type: 'button', disabled, onClick: () => { void start() } }, t('Retry')) : null)
}

export const MODEL_REASONING_CSS = `
.bt-reasoning-setup{display:flex;flex-direction:column;gap:6px;padding:4px 6px;max-height:45vh;overflow-y:auto;overscroll-behavior:contain}
.bt-reasoning-setup .bt-set-hint{margin:0;overflow-wrap:anywhere}
.bt-reasoning-form{display:flex;flex-direction:column;gap:8px}
.bt-reasoning-levels{display:flex;flex-wrap:wrap;gap:4px}
.bt-reasoning-setup .bt-reasoning-levels button{width:auto;flex:1 1 auto;min-height:28px;border:1px solid var(--bt-line);border-radius:6px;padding:4px 8px;justify-content:center;font-size:12px;line-height:16px}
.bt-reasoning-setup .bt-reasoning-levels button[aria-pressed=true]{border-color:var(--bt-accent);background:var(--bt-active);color:var(--bt-accent)}
.bt-reasoning-actions{display:flex;gap:6px;justify-content:flex-end}
.bt-reasoning-setup .bt-reasoning-actions button{width:auto;min-height:28px;padding:4px 12px;justify-content:center;font-size:12px;line-height:16px;background:var(--bt-hover)}
.bt-reasoning-setup button:disabled{opacity:.45;cursor:default}
`
