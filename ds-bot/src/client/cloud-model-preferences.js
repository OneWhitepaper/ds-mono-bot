import { createElement as h, useId, useState } from 'react'
import { ChevronDownIcon } from './icons.js'
import { t } from './i18n.js'
import { ModelInputChips, shortCapacity } from './model-editor.js'
import { effortStops } from './model-menu.js'
import { SelectMenu, Switch } from './ui/controls.js'

const protocols = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'image-generation': 'Images API',
}
const protocolOf = model => protocols[model.api] ?? model.api
const capacity = value => shortCapacity(value) || t('Not published')
const maxLocalTokens = 10_000_000
const cloudInput = model => model.input?.length ? model.input : ['text']
const localInput = model => model.preferences?.imageInput === false ? ['text'] : cloudInput(model)
export const cloudModelName = model => model.preferences?.displayName || model.name || model.model || model.id

function effortOptions(model) {
  const efforts = Object.entries(model.reasoningEfforts || {}).map(([id, wire]) => ({
    id, name: id === 'max' && typeof wire === 'string' && wire.toLowerCase() === 'ultra' ? t('Ultra') : id,
  }))
  const stops = effortStops({ efforts }).filter(stop => stop.effort !== undefined)
  return [{ value: '', label: t('Use cloud default') }, ...stops.map(stop => ({ value: stop.effort, label: stop.label }))]
}

function CloudPreferences({ model, inheritedVisible, disabled, visibilityLocked, save, revision, preferenceScope }) {
  const hintId = useId()
  const [draft, setDraft] = useState({})
  const [feedback, setFeedback] = useState('')
  const [snapshot] = useState(() => ({ revision, preferenceScope }))
  const stale = snapshot.revision !== revision || snapshot.preferenceScope !== preferenceScope
  const image = model.api === 'image-generation'
  const imageInput = model.input?.includes('image') === true
  const saved = model.preferences ?? {}
  const values = { displayName: saved.displayName ?? '', contextWindow: saved.contextWindow ?? '', maxTokens: saved.maxTokens ?? '', effort: saved.effort ?? '', imageInput: saved.imageInput !== false, visible: saved.visible ?? inheritedVisible, ...draft }
  const efforts = effortOptions(model)
  const set = (key, value) => { setDraft(current => ({ ...current, [key]: value })); setFeedback('') }
  const preferences = { ...saved }
  if (Object.hasOwn(draft, 'displayName')) {
    delete preferences.displayName
    if (values.displayName.trim()) preferences.displayName = values.displayName.trim()
  }
  if (!image) {
    for (const key of ['contextWindow', 'maxTokens', 'effort']) if (Object.hasOwn(draft, key)) {
      delete preferences[key]
      if (values[key] !== '') preferences[key] = key === 'effort' ? values[key] : Number(values[key])
    }
    if (imageInput && Object.hasOwn(draft, 'imageInput')) {
      delete preferences.imageInput
      if (!values.imageInput) preferences.imageInput = false
    }
  }
  if (!visibilityLocked && Object.hasOwn(draft, 'visible')) {
    delete preferences.visible
    if (values.visible !== inheritedVisible) preferences.visible = values.visible
  }
  const contextLimit = Math.min(model.contextWindow ?? maxLocalTokens, maxLocalTokens)
  const outputLimit = Math.min(model.maxTokens ?? maxLocalTokens, preferences.contextWindow ?? contextLimit, maxLocalTokens)
  const validBudget = (key, limit) => values[key] === '' || (/^\d+$/.test(String(values[key])) && Number.isSafeInteger(Number(values[key])) && Number(values[key]) > 0 && Number(values[key]) <= limit)
  const contextBad = !image && !validBudget('contextWindow', contextLimit)
  const outputBad = !image && !validBudget('maxTokens', outputLimit)
  const invalid = contextBad || outputBad
  const changes = Object.keys(draft).some(key => key !== 'visible' || !visibilityLocked)
    && [...new Set([...Object.keys(saved), ...Object.keys(preferences)])].some(key => preferences[key] !== saved[key])
  const apply = async next => {
    if (!save || disabled || stale) return
    const ok = await save(model, next, snapshot)
    if (ok === undefined) return
    if (ok) setDraft({})
    setFeedback(ok ? t('Preferences saved.') : t('Could not save model preferences. Retry.'))
  }
  const field = (label, key, props) => h('label', { className: 'bt-pv-mini' }, h('span', null, t(label)), h('input', {
    className: 'bt-input', 'aria-label': t(label), value: values[key], disabled,
    onChange: event => set(key, event.target.value), ...props,
  }))
  const toggle = (label, key, locked = false) => h('div', { className: 'bt-momo-pref-toggle' },
    h('span', null, t(label)), h(Switch, { label: t(label), on: locked ? (saved[key] ?? inheritedVisible) : values[key], disabled: disabled || locked, onChange: value => set(key, value) }))
  return h('form', { className: 'bt-momo-pref-panel', 'aria-label': t('Local preferences'), onSubmit: event => { event.preventDefault(); if (changes && !invalid) return apply(preferences) } },
    h('div', { className: 'bt-momo-pref-head' }, h('strong', null, t('Local preferences')), h('span', { className: 'bt-pv-fact' }, t('This account on this device'))),
    h('div', { className: 'bt-pv-grid' },
      field('Display name', 'displayName', { placeholder: model.name || model.model || model.id, maxLength: 50 }),
      !image && efforts.length > 1 ? h('div', { className: 'bt-pv-mini' }, h('span', null, t('Default thinking level')), h(SelectMenu, { 'aria-label': t('Default thinking level'), options: efforts, value: values.effort, disabled, onChange: value => set('effort', value) })) : null,
      !image ? field('Local context budget', 'contextWindow', { type: 'number', min: 1, step: 1, max: contextLimit, placeholder: capacity(model.contextWindow), 'aria-invalid': contextBad || undefined, 'aria-describedby': hintId }) : null,
      !image ? field('Local output budget', 'maxTokens', { type: 'number', min: 1, step: 1, max: outputLimit > 0 ? outputLimit : undefined, placeholder: capacity(model.maxTokens), 'aria-invalid': outputBad || undefined, 'aria-describedby': hintId }) : null),
    image ? null : h('p', { id: hintId, className: 'bt-set-hint' }, t('Leave budgets blank to use cloud defaults. Local budgets cannot raise cloud limits.')),
    h('div', { className: 'bt-momo-pref-toggles' },
      toggle('Show in model pickers', 'visible', visibilityLocked),
      !image && (values.imageInput === false || cloudInput(model).includes('text')) ? h(ModelInputChips, { input: ['text'] }) : null,
      imageInput && !image ? toggle('Allow image input', 'imageInput') : null),
    invalid ? h('p', { className: 'bt-momo-pref-error', role: 'alert' }, t('Enter positive whole token counts within the cloud limits. Output cannot exceed context.')) : null,
    stale ? h('p', { className: 'bt-momo-pref-error', role: 'alert' }, t('The cloud catalog changed. Reopen this model before saving.')) : null,
    h('div', { className: 'bt-momo-actions' },
      feedback ? h('span', { className: 'bt-set-hint', role: 'status' }, feedback) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || stale || (visibilityLocked && saved.visible !== undefined) || (!Object.keys(saved).length && !Object.keys(draft).length), onClick: () => Object.keys(saved).length ? apply(null) : (setDraft({}), setFeedback('')) }, t('Restore defaults')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || stale || invalid || !changes }, t('Save preferences'))))
}

function CloudFacts({ model }) {
  const image = model.api === 'image-generation'
  const fields = [['Model ID', model.model ?? model.id], ['Group / protocol', [model.group || model.providerLabel, protocolOf(model)].filter(Boolean).join(' · ') || t('Not published')]]
  if (!image) {
    fields.push(['Context window', capacity(model.contextWindow)], ['Max output', capacity(model.maxTokens)],
      ['Input', h(ModelInputChips, { input: cloudInput(model) })],
      ['Reasoning', effortOptions(model).slice(1).map(option => option.label).join(' · ') || t('Not published')])
  } else {
    fields.push(['Capabilities', [t('Image generation'), model.supportsEdits && t('Image editing')].filter(Boolean).join(' · ')])
  }
  return h('div', { className: 'bt-momo-pref-panel' },
    h('div', { className: 'bt-momo-pref-head' }, h('strong', null, t('Cloud details')), h('span', { className: 'bt-pv-fact' }, t('Managed by website'))),
    h('dl', { className: 'bt-pv-grid bt-momo-pref-facts' }, fields.map(([label, value]) => h('div', { key: label, className: 'bt-pv-mini' }, h('dt', { className: 'bt-set-hint' }, t(label)), h('dd', null, value)))))
}

function CloudModelDetails({ id, model, routes, inheritedVisible, disabled, visibilityLocked, save, revision, preferenceScope }) {
  const [active, setActive] = useState(model.api)
  const route = routes.find(entry => entry.api === active) ?? model
  return h('div', { id, className: 'bt-pv-form' },
    routes.length > 1 ? h(SelectMenu, { 'aria-label': t('Model protocol'), value: route.api, options: routes.map(item => ({ value: item.api, label: protocolOf(item) })), onChange: setActive, disabled }) : null,
    h(CloudFacts, { model: route }),
    h(CloudPreferences, { key: route.api, model: route, inheritedVisible, disabled, visibilityLocked, save, revision, preferenceScope }))
}

export function CloudModelRow({ model, routes, expanded, onToggle, quick, selected, inheritedVisible, disabled, visibilityLocked, save, revision, preferenceScope }) {
  const detailId = useId()
  const wire = model.model ?? model.id
  const name = cloudModelName(model)
  const badges = model.api === 'image-generation' ? [model.supportsEdits ? 'Image editing' : 'Image generation']
    : localInput(model).map(kind => kind === 'image' ? 'Images' : 'Text')
  return h('div', { className: 'bt-pv-model', 'data-open': expanded || undefined },
    h('div', { className: 'bt-pv-model-line' },
      quick ? h('label', { className: 'bt-momo-model-option', title: wire }, h('input', { type: 'checkbox', 'aria-label': name, checked: selected, disabled: disabled || model.preferences?.visible !== undefined, onChange: quick })) : null,
      h('button', { type: 'button', className: 'bt-pv-model-main', 'aria-expanded': expanded, 'aria-controls': expanded ? detailId : undefined, onClick: onToggle },
        h('span', { className: 'bt-pv-model-name' }, h('span', { className: 'bt-pv-model-title' }, name), name !== wire ? h('code', { className: 'bt-pv-model-id' }, wire) : null),
        h('span', { className: 'bt-momo-model-badges' },
          !selected ? h('span', { className: 'bt-pv-fact', title: t('Hidden in model pickers') }, t('Hidden')) : null,
          badges.map(label => h('span', { key: label, className: 'bt-pv-fact' }, t(label)))),
        h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': expanded || undefined }, h(ChevronDownIcon)))),
    expanded ? h(CloudModelDetails, { id: detailId, model, routes, inheritedVisible, disabled, visibilityLocked, save, revision, preferenceScope }) : null)
}
