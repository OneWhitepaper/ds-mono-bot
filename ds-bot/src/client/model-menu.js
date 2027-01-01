import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { currentConversationPart } from './sources.js'
import { CheckIcon, CloudAccountIcon, SlidersIcon, TerminalIcon } from './icons.js'
import { BotMark } from './mark.js'
import { KeyIcon } from './secret-card.js'
import { SPRING_POP, SPRING_SHAPE, SPRING_TAP, Segmented, spring, stepMenuFocus, useLinger } from './motion.js'
import { hostText, t } from './i18n.js'
import { botEngineOf, isEngineSwitch, isLocalRoute, modelsFor, routeOf } from '../shared/agent-routes.js'
import { engineSwitchPatch } from './bot-draft.js'
import { AgentLogo, EngineSwitchConfirm, LocalAgentMenuList, mergeLocalAgents, useLocalAgents } from './agent-cards.js'
import { lruGet, lruSet } from './memo.js'
import { AgentBadge } from './agent-badge.js'
import { matchProviderId, ProviderLogo } from './provider-logos.js'
import { cloudModelFamily } from './cloud-model-presentation.js'
import { adjustableCloudAlternative, adjustableCloudRoute, cloudEfforts, cloudSource, modelIdOf } from '../shared/cloud-model-routes.js'
import { ModelReasoningSetup, MODEL_REASONING_CSS } from './model-reasoning.js'
import { Slider } from './ui/slider.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, DeepViewOptions, useCardAction } from './ui/deep-view-blocks.js'
import { Collapse, useAnchoredMenu, useInlineMenu } from './ui/popover.js'

export { Collapse, useAnchoredMenu, useInlineMenu }

export { engineSwitchPatch }

const MAX_EFFORT_CACHE = 200

// -------------------------------------------------------------------------
// A Bot's model: the picker in its details panel and settings, and the message its
// chat opens on while it has none. Models come from DeepSeek Harness, grouped by provider.

const providerIdOf = model => model.provider ?? (routeOf(model.ref) || model.providerName || '')
const pickerVisible = model => !model.pickerHidden
const groupIdOf = model => cloudSource(model) ? 'source:momo-cloud' : providerIdOf(model)
const cloudProtocols = new Map([
  ['momo-cloud', 'OpenAI Chat'],
  ['momo-cloud-responses', 'OpenAI Responses'],
  ['momo-cloud-anthropic', 'Anthropic Messages'],
])
const cloudProtocol = model => cloudProtocols.get(providerIdOf(model)) ?? providerIdOf(model)

export function modelSourceLabel(model, provider = model?.providerName ?? (model && providerIdOf(model))) {
  if (model?.source === 'momo-cloud') return t('MoMo Cloud')
  if (model?.source === 'custom-api') return provider ? `${t('Custom API')} · ${provider}` : t('Custom API')
  return undefined
}

export const groupModels = (models, refs) => filterModelGroups(models, '', refs)

const servedOf = (roster, ref) => (roster.models ?? []).find(model => model.ref === ref)
const nameOf = model => (model.id === 'default' && isLocalRoute(model.ref) ? t('CLI default') : model.name)

// What a Bot runs on, for display: the chosen model, else the one it last ran on.
export function modelOf(bot, roster) {
  const ref = bot.model ?? bot.appliedModel
  if (!ref) return undefined
  const served = servedOf(roster, ref)
  const [provider, ...rest] = ref.split('/')
  const source = modelSourceLabel(served)
  return { ref, name: served === undefined ? rest.join('/') : nameOf(served), provider: served?.providerName ?? provider, served: served !== undefined, ...(source ? { source } : {}) }
}

// The thinking levels of one model, `{efforts, defaultEffort?}` or undefined when it
// has none. The catalog carries them for models Bots use; any other ref asks the host.
export const effortCache = new Map()
function useEfforts(served, ref, actions, version, isOpen) {
  const [fetched, setFetched] = useState(undefined)
  const catalogReasoning = served?.reasoning
  // An open cloud picker can outlive a catalog refresh. Its last lookup belongs to
  // the capabilities it saw at the time, which can change without a new model ref.
  const cloudKey = version > 0 && served?.source === 'momo-cloud'
    ? JSON.stringify([served.reasoningKey, catalogReasoning?.defaultEffort, catalogReasoning?.efforts?.map(effort => [effort.id, effort.name, effort.description])])
    : undefined
  const catalogKey = cloudKey ?? catalogReasoning
  const shared = cloudKey === undefined
  const shouldRead = shared || isOpen
  useEffect(() => {
    if (!shouldRead || ref === undefined || actions?.efforts === undefined) return undefined
    if (version === 0 && catalogReasoning?.efforts?.length > 0) return undefined
    if (!shared) setFetched(undefined)
    let live = true
    if (shared && effortCache.has(ref)) setFetched({ ref, version, reasoning: lruGet(effortCache, ref) })
    else void Promise.resolve(actions.efforts(ref)).then((value) => {
      if (!live) return
      const reasoning = value?.efforts ? value : null
      if (shared) lruSet(effortCache, ref, reasoning, MAX_EFFORT_CACHE)
      setFetched({ ref, version, cloudKey, reasoning })
    }).catch(() => { if (live && !shared) setFetched({ ref, version, cloudKey, failed: true }) })
    return () => { live = false }
  }, [ref, catalogKey, actions, version, shouldRead])
  const current = fetched?.ref === ref && fetched?.version === version && fetched?.cloudKey === cloudKey ? fetched : undefined
  return {
    reasoning: current && !current.failed ? current.reasoning : catalogReasoning,
    status: current?.failed ? 'failed' : current === undefined && !shared && isOpen && actions?.efforts ? 'reading' : undefined,
  }
}

const EFFORT_RANK = new Map(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((id, rank) => [id, rank]))
const EFFORT_NAMES = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' }
const effortName = effort => {
  const standard = Object.hasOwn(EFFORT_NAMES, effort.id) ? EFFORT_NAMES[effort.id] : undefined
  const name = effort.name ?? effort.id
  return standard && [effort.id, standard.toLowerCase()].includes(name.toLowerCase()) ? t(standard) : name
}

function orderedEfforts(efforts) {
  if (efforts.length < 2) return efforts
  const rankOf = effort => EFFORT_RANK.get(String(effort?.id ?? '').trim().toLowerCase())
  if (!efforts.some(effort => rankOf(effort) !== undefined)) return efforts
  return efforts
    .map((effort, index) => ({ effort, index, rank: rankOf(effort) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank || a.index - b.index
      if (a.rank !== undefined) return -1
      if (b.rank !== undefined) return 1
      return a.index - b.index
    })
    .map(entry => entry.effort)
}

// The stops along the thinking-level slider: when the model names its default level,
// the stops are the levels themselves and the reset action clears back to Default;
// otherwise Default sits at the first stop.
export function effortStops(reasoning) {
  const efforts = orderedEfforts(reasoning?.efforts ?? [])
  if (efforts.length === 0) return []
  const hasDefault = efforts.some(effort => effort.id === reasoning.defaultEffort)
  return hasDefault
    ? efforts.map(effort => ({ effort: effort.id, label: effortName(effort) }))
    : [{ effort: undefined, label: t('Default') }, ...efforts.map(effort => ({ effort: effort.id, label: effortName(effort) }))]
}

const ResetIcon = () => h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M2.8 6.5A5.5 5.5 0 1 1 4 11.8' }),
  h('path', { d: 'M2.5 3.2v3.4h3.4' }))

function strengthHeading({ label, modelName, onOpenModels, onReset, resetDisabled, disabled }) {
  return h('div', { className: 'bt-strength-head' },
    h('button', { type: 'button', className: 'bt-strength-model', 'aria-label': t('Choose a model'), 'aria-haspopup': 'menu', disabled, onClick: onOpenModels },
      h('span', { className: 'bt-strength-value', 'aria-live': 'polite' }, label),
      h('span', { className: 'bt-strength-name' }, h('span', null, modelName), h(Caret))),
    h('button', { type: 'button', className: 'bt-effort-reset', 'aria-label': t('Default'), disabled: disabled || resetDisabled, onClick: onReset }, h(ResetIcon)))
}

export function EffortBar({ reasoning, current, onPick, card = false, modelName, onOpenModels, disabled = false }) {
  const stops = effortStops(reasoning)
  const [picked, setPicked] = useState(current)
  // One write at a time. A pick that lands while a write is out replaces the single
  // pending target and follows it, so an older save cannot land last and pull the knob
  // off the level the user chose. The knob keeps that level until the queue finishes,
  // and a failed save falls back to the roster.
  const queue = useRef({ busy: false, hasPending: false, pending: undefined })
  const dragging = useRef(false)
  const chosen = useRef(undefined)
  const latest = useRef(current)
  const pick = useRef(onPick)
  latest.current = current
  pick.current = onPick
  const same = (a, b) => (a ?? null) === (b ?? null)
  useEffect(() => {
    if (dragging.current || queue.current.busy || queue.current.hasPending) return
    if (chosen.current !== undefined && !same(current, chosen.current)) return
    chosen.current = undefined
    setPicked(current)
  }, [current])
  if (stops.length === 0) return null
  const hasDefault = (reasoning?.efforts ?? []).some(effort => effort.id === reasoning?.defaultEffort)
  const activeEffort = picked ?? (hasDefault ? reasoning.defaultEffort : undefined)
  const activeIndex = Math.max(0, stops.findIndex(stop => (stop.effort ?? null) === (activeEffort ?? null)))
  const active = stops[activeIndex]
  const drain = async () => {
    const state = queue.current
    if (state.busy) return
    state.busy = true
    let written
    let didWrite = false
    let failed = false
    try {
      while (state.hasPending) {
        const effort = state.pending
        state.hasPending = false
        if (didWrite && same(effort, written)) continue
        let saving
        try { saving = pick.current(effort) }
        catch { failed = true; break }
        if (saving === false) { failed = true; break }
        if (typeof saving?.then === 'function') {
          let ok = true
          try { ok = await saving }
          catch { ok = false }
          if (ok === false) {
            if (state.hasPending && !same(state.pending, effort)) continue
            failed = true
            break
          }
        }
        written = effort
        didWrite = true
      }
    } finally {
      state.busy = false
    }
    if (failed) {
      state.hasPending = false
      chosen.current = undefined
      if (!dragging.current) setPicked(latest.current)
      return
    }
    if (didWrite) chosen.current = written ?? null
    if (state.hasPending) void drain()
    else if (chosen.current !== undefined && same(latest.current, chosen.current)) chosen.current = undefined
  }
  const commit = (effort) => {
    setPicked(effort)
    const state = queue.current
    const shown = chosen.current !== undefined ? chosen.current : latest.current
    if (!state.busy && !state.hasPending && same(effort, shown)) return
    state.pending = effort
    state.hasPending = true
    if (!state.busy) void drain()
  }
  const slider = h(Slider, {
    label: t('Thinking level'),
    trackOnly: true,
    stops: stops.map(stop => ({ key: stop.effort ?? 'default', value: stop.effort, label: stop.label })),
    activeIndex,
    showDots: true,
    disabled,
    onDragChange: activeDrag => { dragging.current = activeDrag },
    onDragCancel: () => setPicked(queue.current.busy || queue.current.hasPending ? queue.current.pending : chosen.current ?? latest.current),
    onChange: effort => setPicked(effort),
    onCommit: commit,
  })
  return h('div', { className: `bt-effort-bar${card ? ' bt-effort-card' : ''}`, role: 'group', 'aria-label': t('Thinking level'), 'data-peak': card && activeIndex === stops.length - 1 && stops.length > 1 ? '' : undefined },
    card ? strengthHeading({ label: active.label, modelName, onOpenModels, onReset: () => commit(undefined), resetDisabled: picked === undefined, disabled }) : h('div', { className: 'bt-effort-head' },
      h('span', { className: 'bt-effort-label' }, t('Thinking level')),
      h('span', { className: 'bt-effort-meta' },
        picked === undefined && hasDefault ? h('span', { className: 'bt-effort-tag' }, t('Default')) : null,
        h('span', { className: 'bt-effort-val' }, active.label),
        picked !== undefined || !hasDefault
          ? h('button', { type: 'button', className: 'bt-effort-reset', 'aria-label': t('Default'), disabled: disabled || picked === undefined, onClick: () => commit(undefined) }, h(ResetIcon))
          : null)),
    slider,
    card ? null : h('div', { className: 'bt-effort-scale', 'aria-hidden': true },
      h('span', null, stops[0].label),
      stops.length > 1 ? h('span', null, stops[stops.length - 1].label) : null))
}

// The group that holds the Bot's model, by that id; undefined when the model is no
// longer served, or the Bot has none.
function currentGroupId(groups, current) {
  if (current === undefined || current === null) return undefined
  const found = groups.find(([, list]) => list.some(model => model.ref === current))
  return found === undefined ? undefined : groupIdOf(found[1][0])
}

// A group is open when the user opened or closed it during this opening of the menu.
// Otherwise the current model's provider is open, or the first provider when the model
// is not in the catalog. A search opens every group it matched, so a result is never
// hidden behind a heading, and the manual state applies again once the search clears.
export function groupOpen({ id, index, currentId, filtering, manual }) {
  if (filtering) return true
  const chosen = manual[id]
  if (chosen !== undefined) return chosen
  return currentId === undefined ? index === 0 : id === currentId
}

// The manual state after a heading is clicked, `open` being what the heading showed.
export const toggledGroup = (manual, id, open) => ({ ...manual, [id]: !open })

function claudeModelDetail(model, repeatedName) {
  if (!claudeRoute(routeOf(model.ref))) return undefined
  const label = nameOf(model)
  const resolved = typeof model.resolvedModel === 'string' ? model.resolvedModel.trim() : ''
  const details = []
  if (resolved && resolved !== label) details.push(resolved)
  if (model.id !== 'default' && model.id !== label && (repeatedName || resolved === label)) details.push(model.id)
  return [...new Set(details)].filter(Boolean).join(' ') || undefined
}

function distinctModelDetail(model, repeatedName) {
  const id = modelIdOf(model)
  return model.pickerProtocol ?? claudeModelDetail(model, repeatedName)
    ?? (repeatedName && model.source && id !== nameOf(model) ? id : undefined)
}

const nameCounts = models => {
  const names = new Map()
  for (const model of models) names.set(nameOf(model), (names.get(nameOf(model)) ?? 0) + 1)
  return names
}

function modelRowLabel(model, repeatedName) {
  const detail = distinctModelDetail(model, repeatedName)
  const label = h('span', { className: 'bt-menu-label' }, nameOf(model))
  return detail ? h('span', { className: 'bt-model-flat-copy' }, label,
    h('span', { className: 'bt-model-flat-provider' }, detail)) : label
}

// The provider headings and the models under the open ones. A search shows the plain
// headings of every matched group, with nothing to collapse: every result is visible.
// Kept apart from the state so a test can open and close a group the way its heading does.
export function ModelGroupList({ groups, current, currentId, defaultModel, onPick, manual, onToggle, filtering = false }) {
  return groups.map(([provider, list], index) => {
    const id = groupIdOf(list[0])
    const open = groupOpen({ id, index, currentId, filtering, manual })
    const names = nameCounts(list)
    return h(Fragment, { key: `group:${id || provider}` },
      filtering
        ? h('div', { className: 'bt-model-group', role: 'presentation' }, provider)
        : h('button', {
            type: 'button', role: 'menuitem', className: 'bt-model-group bt-model-group-toggle',
            'aria-expanded': open, 'data-open': open ? '' : undefined,
            onClick: () => onToggle(id, open),
          },
          h(Caret), h('span', { className: 'bt-menu-label' }, provider)),
      open ? list.map(model => h('button', {
        key: model.ref, type: 'button', role: 'menuitemradio', 'aria-checked': model.ref === current, 'aria-description': model.ref,
        onClick: () => onPick(model.ref),
      },
      modelRowLabel(model, names.get(nameOf(model)) > 1),
      model.needsKey ? h('span', { className: 'bt-menu-hint' }, t('Needs an API key')) : null,
      model.ref === defaultModel ? h('span', { className: 'bt-menu-hint' }, t('Default')) : null,
      h('span', { className: 'bt-model-tick', 'aria-hidden': true }, model.ref === current ? h(CheckIcon) : null))) : null)
  })
}

const NO_MANUAL = {}
// The manual state belongs to one opening of the menu. The leaving menu lives through
// its 120ms exit animation, so a reopen can land on the same mounted rows; asking with
// the new opening number then reads the default again instead of the old choices.
export const manualFor = (state, opening) => (state.opening === opening ? state.manual : NO_MANUAL)

const describeCloudProtocol = model => ({
  ...model,
  pickerProtocol: [model.cloudGroup, cloudProtocol(model), cloudEfforts(model) ? t('Adjustable thinking') : undefined].filter(Boolean).join(' · '),
})

function cloudChoices(list, matches, current, defaultModel) {
  const byId = new Map()
  for (const model of list) {
    const id = modelIdOf(model)
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id).push(model)
  }
  return [...byId.values()].flatMap(routes => {
    const matching = routes.filter(matches)
    if (matching.length === 0) return []
    const preferred = adjustableCloudRoute(matching, defaultModel)
    const selected = matching.find(model => model.ref === current)
    if (selected && preferred && !cloudEfforts(selected)) return [selected, preferred].map(describeCloudProtocol)
    const choice = selected ?? preferred ?? matching.find(model => model.ref === defaultModel) ?? matching[0]
    return [choice.cloudCatalogId || matching.length < routes.length ? describeCloudProtocol(choice) : choice]
  })
}

// Keep provider labels stable through a search, including when two providers share a name.
export function filterModelGroups(models, query, { current, defaultModel } = {}) {
  const tokens = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
  const groups = new Map()
  for (const model of models ?? []) {
    if (!pickerVisible(model)) continue
    const id = groupIdOf(model)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(model)
  }
  const providerNames = new Map()
  for (const [id, list] of groups) {
    if (cloudSource(list[0])) continue
    const name = list[0].providerName ?? id
    providerNames.set(name, (providerNames.get(name) ?? 0) + 1)
  }
  return [...groups].flatMap(([id, list]) => {
    const cloud = cloudSource(list[0])
    const name = list[0].providerName ?? id
    const provider = providerNames.get(name) > 1 ? `${name} (${id})` : name
    const label = modelSourceLabel(list[0], provider) ?? provider
    const matches = model => {
      if (tokens.length === 0) return true
      const source = cloud ? 'MoMo Cloud' : model.source === 'custom-api' ? 'Custom API' : ''
      const protocol = cloud ? cloudProtocol(model) : ''
      const hay = `${nameOf(model) ?? ''} ${model.name ?? ''} ${model.ref} ${model.provider ?? ''} ${model.providerName ?? ''} ${label} ${source} ${protocol} ${model.cloudGroup ?? ''} ${model.cloudWireModel ?? ''} ${claudeRoute(routeOf(model.ref)) ? model.resolvedModel ?? '' : ''}`.toLowerCase()
      return tokens.every(token => hay.includes(token))
    }
    const shown = cloud ? cloudChoices(list, matches, current, defaultModel) : list.filter(matches)
    return shown.length > 0 ? [[label, shown]] : []
  })
}

export function ModelRows({ roster, current, onPick, query = '', filtering = false, opening = 0 }) {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  const groups = filterModelGroups(roster.models, trimmed, { current, defaultModel: roster.defaultModel })
  const [state, setState] = useState({ opening, manual: NO_MANUAL })
  if (groups.length === 0) return h('div', { className: 'bt-model-none', role: 'status' }, t('No matching models.'))
  const manual = manualFor(state, opening)
  return h(ModelGroupList, {
    groups, current, currentId: currentGroupId(groups, current), defaultModel: roster.defaultModel, onPick, filtering: filtering || trimmed.length > 0, manual,
    onToggle: (id, open) => setState(previous => ({ opening, manual: toggledGroup(manualFor(previous, opening), id, open) })),
  })
}

export function FlatModelRows({ models, current, onPick, query = '', defaultModel, disabled = false, noModelsSelected = false }) {
  const refs = { current, defaultModel }
  const all = groupModels(models, refs)
  const groups = typeof query === 'string' && query.trim() ? filterModelGroups(models, query, refs) : all
  if (groups.length === 0) return h('div', { className: 'bt-model-none', role: 'status' }, t(noModelsSelected ? 'No cloud models are selected.' : 'No matching models.'))
  const names = nameCounts(all.flatMap(([, list]) => list))
  const namesByGroup = new Map(all.map(([, list]) => [groupIdOf(list[0]), nameCounts(list)]))
  return groups.flatMap(([label, list]) => list.map(model => {
    const source = model.source && label
    const repeated = (source ? namesByGroup.get(groupIdOf(list[0])) : names)?.get(nameOf(model)) > 1
    const distinct = distinctModelDetail(model, repeated)
    const detail = source ? [source, distinct].filter(Boolean).join(' · ') : distinct ?? (repeated ? label : undefined)
    return h('button', {
      key: model.ref, type: 'button', role: 'menuitemradio', className: 'bt-model-flat-row',
      'aria-checked': model.ref === current, 'aria-description': model.ref, disabled,
      onClick: () => onPick(model.ref),
    },
    h('span', { className: 'bt-model-flat-copy' },
      h('span', { className: 'bt-menu-label' }, nameOf(model)),
      detail ? h('span', { className: 'bt-model-flat-provider' }, detail) : null),
    model.ref === defaultModel ? h('span', { className: 'bt-menu-hint' }, t('Default')) : null,
    h('span', { className: 'bt-model-tick', 'aria-hidden': true }, model.ref === current ? h(CheckIcon) : null))
  }))
}

export const Caret = () => h('svg', { className: 'bt-model-caret', width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M5.5 8l4.5 4.5L14.5 8' }))

const claudeRoute = route => typeof route === 'string' && (route === 'local-claude-code' || route.startsWith('local-claude-code@'))
const claudeCatalogs = new WeakMap()

function claudeCatalogFor(rpc, route) {
  let routes = claudeCatalogs.get(rpc)
  if (!routes) claudeCatalogs.set(rpc, routes = new Map())
  let source = routes.get(route)
  if (!source) {
    const listeners = new Set()
    source = {
      value: { route, models: [], known: false, reading: false, error: false },
      pending: null,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      set(patch) { source.value = { ...source.value, ...patch }; for (const listener of listeners) listener(source.value) },
    }
    routes.set(route, source)
  }
  return source
}

function readClaudeCatalog(rpc, route) {
  const source = claudeCatalogFor(rpc, route)
  if (source.pending) return source.pending
  source.set({ reading: true, error: false })
  let response
  try { response = rpc(route) } catch (error) { response = Promise.reject(error) }
  source.pending = Promise.resolve(response).then(response => {
    const models = Array.isArray(response) ? response : response?.items
    if (!Array.isArray(models) || models.length === 0 || response?.stale) {
      source.set({ error: true, ...(!source.value.known && Array.isArray(models) && models.length ? { models } : {}) })
      return source.value.models
    }
    source.set({ models, known: true, error: false })
    return models
  }, () => { source.set({ error: true }); return source.value.models }).finally(() => {
    source.pending = null
    source.set({ reading: false })
  })
  return source.pending
}

// Claude discovery is shared by creation, settings and chat pickers. A successful
// result is authoritative even while the roster or another mounted picker is older.
export function useAgentModels(actions, route = '') {
  const [reading, setReading] = useState(false)
  const [probed, setProbed] = useState({ route: '', models: [] })
  const request = useRef(0)
  const rpc = actions?.agentModels
  const shared = typeof rpc === 'function' && claudeRoute(route) ? claudeCatalogFor(rpc, route) : null
  useEffect(() => {
    if (!shared) return undefined
    const stop = shared.subscribe(setProbed)
    setProbed(shared.value)
    return stop
  }, [shared])
  const read = (route) => {
    if (rpc === undefined) return Promise.resolve([])
    if (claudeRoute(route)) {
      setReading(true)
      return readClaudeCatalog(rpc, route).finally(() => setReading(false))
    }
    const current = ++request.current
    setReading(true)
    let response
    try { response = rpc(route) } catch { response = [] }
    return Promise.resolve(response).then(models => {
      const list = Array.isArray(models) ? models : Array.isArray(models?.items) ? models.items : []
      if (request.current === current) setProbed({ route, models: list })
      return list
    }, () => []).finally(() => {
      if (request.current === current) setReading(false)
    })
  }
  const result = shared?.value ?? probed
  return [shared ? result.reading : reading, read, result, Boolean(shared && result.error)]
}

function localCatalog(route, models, probed, authoritative = false) {
  const original = modelsFor(models, `${route}/default`)
  const known = new Map(original.map(model => [model.ref, model]))
  const entries = authoritative ? new Map() : new Map(known)
  const providerName = original.find(model => model.providerName)?.providerName ?? route
  for (const model of probed ?? []) {
    if (typeof model?.id !== 'string' || model.id === '') continue
    const ref = typeof model.ref === 'string' ? model.ref : `${route}/${model.id}`
    if (routeOf(ref) !== route) continue
    const existing = entries.get(ref) ?? known.get(ref)
    entries.set(ref, {
      ...existing,
      ...model,
      ref,
      provider: model.provider ?? existing?.provider ?? route,
      providerName: model.providerName ?? existing?.providerName ?? providerName,
      id: model.id,
      name: model.name ?? existing?.name ?? model.id,
    })
  }
  return [...entries.values()]
}

// What the model picker reads from the Bot and the roster; the popup and the inline form share it.
function useModelPicker({ bot, roster, actions, run, isOpen, onPick, onPickEffort, withEfforts, fallbackModel, localModels: suppliedModels, disabled = false, allowEngineSwitch = false, presets }) {
  const inherited = !bot.model && !bot.appliedModel && (roster.models ?? []).some(model => model.ref === fallbackModel && !model.needsKey && !isLocalRoute(model.ref))
  const current = bot.model ?? bot.appliedModel ?? (inherited ? fallbackModel : undefined)
  const local = isLocalRoute(current)
  const route = local ? routeOf(current) : ''
  const [reading, readModels, probedModels, modelError] = useAgentModels(actions, route)
  const currentEngine = botEngineOf(bot)
  const [tab, setTab] = useState(() => (local ? 'local' : 'model'))
  const localAgents = useLocalAgents(allowEngineSwitch && isOpen && tab === 'local')
  const [expandedRoute, setExpandedRoute] = useState('')
  const [expandedReading, readExpanded, expandedCatalog] = useAgentModels(actions, expandedRoute)
  const authoritative = claudeRoute(route) && probedModels.known
  const probed = (authoritative ? [probedModels] : [suppliedModels, probedModels])
    .filter(entry => entry?.route === route)
    .flatMap(entry => entry.models ?? [])
  const catalog = local ? localCatalog(route, roster.models, probed, authoritative) : roster.models ?? []
  // An expanded CLI may belong to another account. Its models must be available
  // before confirmation without changing the active Bot's model or effort.
  let agentModels = roster.models ?? []
  if (allowEngineSwitch && tab === 'local') {
    if (local) agentModels = [...agentModels.filter(model => routeOf(model.ref) !== route), ...catalog]
    if (expandedRoute && expandedRoute !== route && expandedCatalog.route === expandedRoute) {
      const expanded = localCatalog(expandedRoute, agentModels, expandedCatalog.models, expandedCatalog.known)
      agentModels = [...agentModels.filter(model => routeOf(model.ref) !== expandedRoute), ...expanded]
    }
  }
  const modelRoster = catalog === roster.models ? roster : { ...roster, models: catalog }
  const shown = authoritative && !servedOf(modelRoster, current)
    ? { ...modelOf({ ...bot, model: current }, roster), served: false }
    : modelOf({ ...bot, model: current }, modelRoster)
  const served = servedOf(modelRoster, current)
  const [opening, setOpening] = useState(0)
  const [query, setQuery] = useState('')
  const { reasoning, status: effortStatus } = useEfforts(served, withEfforts ? current : undefined, actions, opening, isOpen)
  // The level the Bot runs on: its pick when the model serves it, else the model's own.
  const picked = reasoning?.efforts?.some(effort => effort.id === bot.effort) ? bot.effort : undefined
  const currentEffort = picked ?? reasoning?.defaultEffort
  const effortLabel = currentEffort === undefined
    ? (reasoning?.efforts?.length > 0 ? t('Default') : undefined)
    : effortName(reasoning.efforts.find(effort => effort.id === currentEffort) ?? { id: currentEffort })
  const routeModels = allowEngineSwitch ? modelsFor(roster.models) : modelsFor(catalog, current)
  const models = routeModels.filter(pickerVisible)
  const cloud = routeModels.some(cloudSource)
  const configureEfforts = Boolean(withEfforts && current && shown?.served && served?.reasoningWritable !== false && !local && actions?.providerDetail && actions?.saveProvider)
  return {
    bot, roster, actions, presets, currentEngine, localAgents, tab, agentModels,
    readingRoute: expandedReading ? expandedRoute : reading ? route : '',
    readModels: target => {
      if (target === route) return readModels(route)
      setExpandedRoute(target)
      return readExpanded(target)
    },
    shown, served, current, inherited, local, reasoning, picked, effortLabel, effortStatus, models, opening, query, setQuery, reading, modelError, withEfforts, disabled,
    modelCount: routeModels.length,
    noModelsSelected: models.length === 0 && cloud,
    manage: allowEngineSwitch && tab === 'local'
      ? actions.openSettings && (() => actions.openSettings('local-agents'))
      : local && !allowEngineSwitch ? undefined : manageModels(actions),
    allowEngineSwitch,
    chooseCloud: cloud ? chooseCloudModels(actions) : undefined,
    hasEfforts: withEfforts && effortStops(reasoning).length > 0,
    configureEfforts,
    configuredEfforts: async () => {
      effortCache.delete(current)
      await actions?.refreshModels?.()
      setOpening(count => count + 1)
    },
    switchTab: (next) => {
      if (next === tab) return
      setTab(next)
      setQuery('')
      if (next === 'local') {
        if (currentEngine) readModels(currentEngine)
      } else {
        effortCache.clear()
        void actions?.refreshModels?.()
      }
    },
    // DSH settings can change the list at any time, so opening asks again.
    opened: () => {
      const startTab = local ? 'local' : 'model'
      if (allowEngineSwitch) setTab(startTab)
      if (local) readModels(routeOf(current))
      else {
        effortCache.clear()
        void actions?.refreshModels?.()
      }
      setQuery('')
      setOpening(count => count + 1)
    },
    choose: (ref) => {
      if (disabled) return false
      if (onPick) return onPick(ref)
      if (ref !== current || !bot.model) {
        const saving = actions.updateBot(bot.id, { model: ref })
        return run ? run(saving) : saving
      }
      return true
    },
    // Hands the save back, so the slider can tell when the Bot has caught up with its pick.
    chooseEffort: effort => (disabled ? false : onPickEffort ? onPickEffort(effort) : (run ?? (saving => saving))(actions.updateBot(bot.id, { effort: effort ?? null }))),
  }
}

function compactModelMark({ shown, served, current, local }) {
  if (local) return h(AgentBadge, { engine: routeOf(current), size: 16 })
  if (served && cloudSource(served)) {
    const logoId = cloudModelFamily(served)
    return logoId ? h(ProviderLogo, { logoId, size: 16 }) : h('span', { className: 'bt-model-monogram' }, 'M')
  }
  const mark = { provider: routeOf(current), providerName: shown?.provider, model: current, name: shown?.name }
  return matchProviderId(mark) ? h(ProviderLogo, { ...mark, size: 16 })
    : h('span', { className: 'bt-model-monogram' }, (shown?.provider ?? shown?.name ?? 'M').slice(0, 1).toUpperCase())
}

const modelTrigger = (picker, { wide, compact, disabled, button, isOpen, onClick, unsetLabel }) => {
  const { shown, modelCount, withEfforts, effortLabel, inherited } = picker
  const emptyLabel = unsetLabel ?? t('Choose a model')
  if (compact && (picker.presets || picker.allowEngineSwitch)) {
    const { presets, models, local, current } = picker
    const sub = withEfforts && effortLabel !== undefined ? effortLabel : null
    const name = presets?.list.find(({ id }) => id === presets.current)?.name ?? (local && current.endsWith('/default') ? shown?.provider : shown?.name) ?? emptyLabel
    return h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger bt-model-trigger-compact',
      disabled,
      'aria-haspopup': 'menu', 'aria-expanded': isOpen,
      'aria-label': [`${picker.presets ? picker.bot.name : t('Model')}: ${name}`, sub].filter(Boolean).join(' · '),
      title: [name, sub].filter(Boolean).join(' · '),
      'data-missing': shown !== undefined && !shown.served && models.length > 0 ? '' : undefined,
      'data-empty': !shown || undefined,
      onClick,
    },
    h('span', { className: 'bt-model-name' }, name),
    sub ? h('span', { className: 'bt-model-compact-effort' }, sub) : null,
    h(Caret))
  }
  const provider = shown?.source ?? shown?.provider
  const label = shown?.source ? `${shown.name} · ${shown.source}` : shown?.name ?? t('none')
  return h('button', {
    ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': wide || undefined, 'data-compact': compact || undefined, disabled: disabled || picker.disabled,
    'aria-haspopup': 'menu', 'aria-expanded': isOpen, 'aria-label': unsetLabel !== undefined ? `${picker.bot.name}: ${shown?.name ?? unsetLabel}` : t('Model: {model}', { model: label }),
    'data-source': shown?.source ? '' : undefined,
    'data-missing': shown !== undefined && !shown.served && modelCount > 0 ? '' : undefined, onClick,
    'data-empty': !shown || undefined,
  },
  !compact && picker.local ? h(AgentLogo, { route: routeOf(picker.current), name: shown?.provider ?? '', size: 16, className: 'bt-model-cli-logo' }) : null,
  compact ? h('span', { className: 'bt-model-mark', 'aria-hidden': true }, compactModelMark(picker)) : null,
  h('span', { className: 'bt-model-copy' },
    h(wide ? 'span' : Fragment, wide ? { className: 'bt-model-label' } : null,
    h('span', { className: 'bt-model-name' }, shown?.name ?? unsetLabel ?? t('Choose a model')),
    shown ? h('span', { className: 'bt-model-provider' }, shown.served || modelCount === 0
      ? (compact || !withEfforts || effortLabel === undefined ? provider : `${provider} · ${effortLabel}`)
      : t('{provider} · not available', { provider })) : null),
    inherited ? h('span', { className: 'bt-model-default' }, t('Default')) : null),
  compact && effortLabel ? h('span', { className: 'bt-model-effort-current', 'aria-label': t('Thinking level') }, effortLabel) : null,
  h(Caret))
}

const modelEngineTabs = (picker) => {
  if (!picker.allowEngineSwitch) return null
  return h('div', { className: 'bt-model-tabs', role: 'presentation' },
    h(Segmented, { label: t('Engine'), value: picker.tab },
      h('button', { type: 'button', 'aria-pressed': picker.tab === 'model', onClick: () => picker.switchTab('model') }, t('Models')),
      h('button', { type: 'button', 'aria-pressed': picker.tab === 'local', onClick: () => picker.switchTab('local') }, t('Local agents'))))
}

// The query box sits inside the menu and takes focus on open, so the arrow keys are
// handed from it to the rows. The input stands in for the trigger in stepMenuFocus: on
// the input the step starts from before the first row and lands on the first (or, going
// up, the last) menuitemradio, matching how the trigger behaves. Escape is left to
// bubble so the menu's window handler closes it from the input too.
const modelSearch = ({ models, query, setQuery, allowEngineSwitch, tab, localAgents, roster, currentEngine }, menu) => {
  const inLocal = allowEngineSwitch && tab === 'local'
  const show = inLocal
    ? mergeLocalAgents(localAgents.agents, roster.models, currentEngine).length > 0
    : models.length > 0
  return show ? h('div', { className: 'bt-model-search', role: 'presentation' },
    h('input', {
      type: 'search', className: 'bt-input bt-model-search-input',
      placeholder: inLocal ? t('Search local agents…') : t('Search models…'),
      'aria-label': inLocal ? t('Search local agents') : t('Search models'),
      value: query, autoFocus: true, autoComplete: 'off', spellCheck: false,
      onChange: event => setQuery(event.target.value),
      onKeyDown: event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) stepMenuFocus(menu.current, event, event.currentTarget)
      },
    })) : null
}

const modelScroll = (picker, pick, unsetLabel, close) => {
  const { roster, models, presets, currentEngine, local, reading, readingRoute, readModels, opening, query, allowEngineSwitch, tab, localAgents, actions } = picker
  const current = presets?.current ? undefined : picker.current
  if (allowEngineSwitch && tab === 'local') {
    return h('div', { className: 'bt-model-scroll' },
      h(LocalAgentMenuList, {
        ...localAgents,
        rosterModels: picker.agentModels,
        current,
        currentEngine,
        query,
        opening,
        readingRoute,
        onExpand: route => readModels(route),
        onPick: pick,
        actions,
        onClose: close,
      }))
  }
  return h('div', { className: 'bt-model-scroll' },
    unsetLabel !== undefined ? h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': current === undefined, onClick: () => pick(null) },
      h('span', { className: 'bt-menu-label' }, unsetLabel),
      h('span', { className: 'bt-model-tick', 'aria-hidden': true }, current === undefined ? h(CheckIcon) : null)) : null,
    presets?.list.length > 0 && !query.trim() ? h(Fragment, null,
      h('div', { className: 'bt-model-group', role: 'presentation' }, presets.label),
      presets.list.map(({ id, name }) => h('button', { key: id, type: 'button', role: 'menuitemradio', 'aria-checked': id === presets.current, onClick: () => { close(); presets.pick(id) } },
        h('span', { className: 'bt-menu-label' }, name),
        h('span', { className: 'bt-model-tick', 'aria-hidden': true }, id === presets.current ? h(CheckIcon) : null)))) : null,
    models.length > 0 ? h(ModelRows, { roster: { ...roster, models }, current, onPick: pick, query, opening })
      : local && !allowEngineSwitch ? null : h('div', { className: 'bt-model-none' }, t(picker.noModelsSelected ? 'No cloud models are selected.' : 'No models are set up in DeepSeek Harness yet.')),
    reading && !allowEngineSwitch ? h('div', { className: 'bt-model-none' }, t('Reading models…')) : null)
}

const manageButton = (manage, close, isLocalTab = false) => h('button', { type: 'button', role: 'menuitem', onClick: () => { close(); manage() } },
  isLocalTab ? h(TerminalIcon) : h(SlidersIcon),
  h('span', { className: 'bt-menu-label' }, isLocalTab ? t('Local agents…') : t('Models and providers…')))

const settingsButton = (open, close, Icon, label) => h('button', { type: 'button', role: 'menuitem', onClick: () => { close(); open() } },
  h(Icon), h('span', { className: 'bt-menu-label' }, t(label)))

const modelSettingsButtons = ({ chooseCloud, manage, allowEngineSwitch, tab }, close) => h(Fragment, null,
  chooseCloud && (!allowEngineSwitch || tab !== 'local') ? settingsButton(chooseCloud, close, CloudAccountIcon, 'Choose cloud models') : null,
  manage ? manageButton(manage, close, allowEngineSwitch && tab === 'local') : null)

const modelMenuLabel = bot => t('Model for {name}', { name: bot.name })
const modelDiscoveryError = picker => picker.modelError
  ? h('div', { className: 'bt-model-none bt-danger', role: 'status' }, t('Could not refresh models. Open the model list again to retry.')) : null

const modelThinking = (picker, actions) => picker.hasEfforts
  ? h(EffortBar, { key: picker.current ?? '', reasoning: picker.reasoning, current: picker.picked, onPick: picker.chooseEffort, disabled: picker.disabled })
  : picker.configureEfforts ? h(ModelReasoningSetup, { key: picker.current, modelRef: picker.current, actions, disabled: picker.disabled || picker.roster.readOnly, onSaved: picker.configuredEfforts }) : null

// The model picker. It opens as a menu under its trigger; `inline` opens it in the flow
// instead and keeps the Thinking slider under it, for a place with room for both.
// `onPick`/`onPickEffort` replace saving to the Bot, for a Bot that does not exist yet.
// `withEfforts: false` keeps the Thinking level out, for a pick that has no level of its own.
export function ModelMenu(props) {
  return props.inline ? h(InlineModelMenu, props) : h(PopupModelMenu, props)
}

// Compact chat pickers open the strength card before the configured-model list.
function PopupModelMenu({ bot, roster, actions, run, wide = false, compact = false, disabled = false, busy = false, align = 'right', onPick, onPickEffort, withEfforts = true, fallbackModel, localModels, unsetLabel, portalRef, openRef, allowEngineSwitch = false, onStageEngineSwitch, presets }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(compact ? 280 : wide ? 260 : 240, align, undefined, undefined, withEfforts ? 400 : undefined)
  const [view, setView] = useState('strength')
  const [selecting, setSelecting] = useState(false)
  const picker = useModelPicker({ bot, roster, actions, run, isOpen, onPick, onPickEffort, withEfforts, fallbackModel, localModels, allowEngineSwitch, presets, disabled: disabled || busy || selecting })
  const { chooseCloud, manage, hasEfforts } = picker
  const hasModels = picker.models.length > 0
  const strengthPicker = compact && !allowEngineSwitch && !presets
  const canShowStrength = strengthPicker && withEfforts && Boolean(picker.current && picker.shown?.served)
  const shownView = canShowStrength && view === 'strength' ? 'strength' : 'models'
  useEffect(() => { if (disabled) close() }, [disabled])
  useEffect(() => {
    if (compact && isOpen && shownView === 'strength') menu.current?.querySelector?.('[role="slider"], .bt-strength-model')?.focus({ preventScroll: true })
  }, [compact, isOpen, shownView, picker.current])
  useEffect(() => {
    if (!openRef) return undefined
    openRef.current = () => {
      if (picker.disabled) return
      button.current?.focus?.()
      if (!isOpen) {
        setView('strength')
        picker.opened()
        open()
      }
    }
    return () => { openRef.current = undefined }
  }, [openRef, disabled, isOpen, picker, open, button])
  useLayoutEffect(() => {
    if (!wide || typeof ResizeObserver !== 'function') return
    const provider = button.current?.querySelector('.bt-model-provider')
    if (!provider) return
    const update = () => provider.toggleAttribute('data-squeezed', provider.clientWidth < Math.min(48, provider.scrollWidth))
    const observer = new ResizeObserver(update)
    observer.observe(provider)
    update()
    return () => observer.disconnect()
  }, [wide, button, picker.shown?.provider, picker.shown?.source, picker.shown?.served, picker.effortLabel, withEfforts, hasModels])
  const toggle = () => {
    if (picker.disabled) return
    if (isOpen) { close(); return }
    setView('strength')
    picker.opened()
    open()
  }
  const pick = (ref, meta) => {
    if (picker.disabled) return false
    if (allowEngineSwitch && isEngineSwitch(bot, ref)) {
      close()
      onStageEngineSwitch?.({ target: ref, agent: meta?.agent })
      return
    }
    if (allowEngineSwitch) onStageEngineSwitch?.(null)
    if (strengthPicker && withEfforts) setView('strength')
    else close()
    let saving
    try { saving = picker.choose(ref) }
    catch (error) { actions?.reportError?.(error, 'model'); return false }
    if (typeof saving?.then !== 'function') return saving
    setSelecting(true)
    return Promise.resolve(saving).catch(error => { actions?.reportError?.(error, 'model'); return false }).finally(() => setSelecting(false))
  }
  const openModels = () => { if (!picker.disabled) { picker.setQuery(''); setView('models') } }
  const alternative = shownView === 'strength' && !hasEfforts
    ? adjustableCloudAlternative(picker.served, picker.models, roster.defaultModel)
    : undefined
  const cloudNote = !hasEfforts && cloudSource(picker.served) && (picker.effortStatus === 'reading' ? 'Reading thinking levels…'
    : picker.effortStatus === 'failed' ? 'Could not read thinking levels. Reopen the menu to retry.'
      : 'No adjustable thinking levels are listed for this route.')
  const strength = hasEfforts
    ? h(EffortBar, { key: picker.current ?? '', reasoning: picker.reasoning, current: picker.picked, onPick: picker.chooseEffort, card: true, modelName: picker.shown?.name, onOpenModels: openModels, disabled: picker.disabled })
    : h('div', { className: 'bt-strength-empty' },
      strengthHeading({ label: picker.configureEfforts ? t('Not configured') : t('Default'), modelName: picker.shown?.name, onOpenModels: openModels, resetDisabled: true, disabled: picker.disabled }),
      cloudNote ? h('p', { className: 'bt-strength-note', role: 'status' }, alternative ? `${cloudProtocol(picker.served)} · ${t(cloudNote)}` : t(cloudNote)) : null,
      alternative ? h('button', { type: 'button', role: 'menuitem', className: 'bt-strength-alternative', disabled: picker.disabled, onClick: () => pick(alternative.ref) }, describeCloudProtocol(alternative).pickerProtocol) : null,
      modelThinking(picker, actions))
  return h(Fragment, null,
    modelTrigger(picker, { wide, compact, disabled, button, isOpen, onClick: toggle, unsetLabel }),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu${compact ? ' bt-model-compact' : ''}${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, 'data-wide': wide || undefined, 'data-view': compact ? shownView : undefined, 'aria-busy': busy || selecting || undefined, role: 'menu', 'aria-label': modelMenuLabel(bot), style: shownPlace, 'data-leaving': leaving || undefined, inert: leaving || undefined },
      compact && shownView === 'strength' ? strength : h(Fragment, null,
        modelEngineTabs(picker),
        strengthPicker ? h('div', { className: 'bt-model-list-head' },
          canShowStrength ? h('button', { type: 'button', className: 'bt-model-back', 'aria-label': t('Back'), onClick: () => { picker.setQuery(''); setView('strength') } }, h(Caret)) : null,
          h('span', null, t('Choose a model'))) : null,
        modelSearch(picker, menu),
        strengthPicker ? h('div', { className: 'bt-model-scroll' },
          h(FlatModelRows, { models: picker.models, current: picker.current, query: picker.query, defaultModel: roster.defaultModel, disabled: picker.disabled, noModelsSelected: picker.noModelsSelected, onPick: pick }),
          picker.reading ? h('div', { className: 'bt-model-none', role: 'status' }, t('Reading models…')) : null) : modelScroll(picker, pick, unsetLabel, close),
        (!strengthPicker && (hasEfforts || picker.configureEfforts)) || chooseCloud || manage ? h('div', { className: 'bt-model-foot' },
          strengthPicker ? null : modelThinking(picker, actions),
          !strengthPicker && (hasEfforts || picker.configureEfforts) && (chooseCloud || manage) ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
          modelSettingsButtons(picker, close)) : null),
      modelDiscoveryError(picker)), portalRef?.current ?? document.body) : null)
}

// The list opens under the trigger and pushes what follows it down; the Thinking slider
// stays under the trigger, or under the list while it is open.
function InlineModelMenu({ bot, roster, actions, run, wide = false, disabled = false, localModels, onPick, onPickEffort, withEfforts = true, allowEngineSwitch = false, onStageEngineSwitch }) {
  const { isOpen, root, button, menu, open, close } = useInlineMenu()
  const picker = useModelPicker({ bot, roster, actions, run, onPick, onPickEffort, withEfforts, allowEngineSwitch, isOpen, disabled, localModels })
  const { manage, chooseCloud, hasEfforts } = picker
  useEffect(() => { if (disabled) close() }, [disabled])
  const [pending, setPending] = useState(null)
  const [confirming, setConfirming] = useState(false)
  const confirmGenRef = useRef(0)
  // Drop any staged engine switch if the drawer switches Bots or the Bot's engine changes elsewhere.
  useEffect(() => {
    confirmGenRef.current += 1
    setPending(null)
    setConfirming(false)
    return () => { confirmGenRef.current += 1 }
  }, [bot.id, picker.currentEngine])
  const toggle = () => {
    if (disabled || confirming) return
    if (isOpen) { close(); return }
    picker.opened()
    open()
  }
  const pick = (ref, meta) => {
    close()
    button.current?.focus()
    if (disabled || confirming) return
    if (allowEngineSwitch && isEngineSwitch(bot, ref)) {
      if (onStageEngineSwitch) onStageEngineSwitch({ target: ref, agent: meta?.agent })
      else setPending({ target: ref, agent: meta?.agent })
      return
    }
    if (allowEngineSwitch) {
      onStageEngineSwitch?.(null)
      setPending(null)
    }
    picker.choose(ref)
  }
  const confirmPending = () => {
    if (!pending || confirming || disabled) return
    const mine = ++confirmGenRef.current
    setConfirming(true)
    void Promise.resolve()
      .then(() => run(actions.updateBot(bot.id, engineSwitchPatch(bot, pending.target))))
      .catch(() => false)
      .then((done) => { if (confirmGenRef.current === mine && done !== false) setPending(null) })
      .finally(() => { if (confirmGenRef.current === mine) setConfirming(false) })
  }
  const showConfirm = allowEngineSwitch && !onStageEngineSwitch && pending !== null
  return h('div', { ref: root, className: 'bt-model-inline' },
    modelTrigger(picker, { wide, disabled: disabled || confirming, button, isOpen, onClick: toggle }),
    h(Collapse, { open: isOpen },
      h('div', { ref: menu, className: 'bt-menu bt-model-menu bt-model-inline-menu', role: 'menu', 'aria-label': modelMenuLabel(bot) },
        modelEngineTabs(picker),
        modelSearch(picker, menu),
        modelScroll(picker, pick, undefined, close),
        modelDiscoveryError(picker),
        chooseCloud || manage ? h('div', { className: 'bt-model-foot' }, modelSettingsButtons(picker, close)) : null)),
    ...(allowEngineSwitch && !onStageEngineSwitch
      ? [h(Collapse, { open: showConfirm },
          showConfirm ? h('div', { className: 'bt-model-confirm' },
            h(EngineSwitchConfirm, {
              bot, roster, target: pending.target, agent: pending.agent, busy: confirming,
              onConfirm: confirmPending, onCancel: () => setPending(null),
            })) : null)]
      : []),
    h(Collapse, { open: hasEfforts || picker.configureEfforts },
      hasEfforts || picker.configureEfforts ? h('div', { className: 'bt-model-effort' }, modelThinking(picker, actions)) : null))
}

// The card a Bot's chat opens on while the Bot has no model, or has one that is no
// longer served. The first Main Bot greets the user only after a pick.
export function ModelChoiceTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const bot = roster.byId?.[sessionId]
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const shown = Boolean(bot) && currentConversationPart(roster, sessionId) === sessionId && roster.ready
  useEffect(() => { if (shown) void actions.refreshModels?.() }, [shown, sessionId])
  if (!bot || currentConversationPart(roster, sessionId) !== sessionId || !roster.ready) return null
  // A local agent that is gone gets the repair card; picking a model here would change what it runs on.
  if (isLocalRoute(bot.model)) return null
  const models = modelsFor(roster.models)
  // A model whose provider has no API key fails every turn, so it is no choice.
  const usable = models.filter(model => !model.needsKey && pickerVisible(model))
  const chooseCloud = models.some(cloudSource) ? chooseCloudModels(actions) : undefined
  const noCloudSelected = models.some(model => cloudSource(model) && model.pickerHidden) && !usable.some(cloudSource)
  const lost = bot.model ? !models.some(model => model.ref === bot.model) : false
  // An unknown catalog (none listed) cannot tell a lost model from a slow provider.
  if (bot.model && (!lost || models.length === 0)) return null
  // The missing key is taken here, through the host.
  const keyFor = usable.length === 0 && !actions.openMoMoAccount && actions.setProviderKey ? models.find(model => model.needsKey) : undefined
  const manage = manageModels(actions)
  const pick = (ref) => {
    setBusy(ref)
    setError('')
    void Promise.resolve(actions.updateBot(bot.id, { model: ref }))
      .catch((failure) => { setError(failure?.message ?? String(failure)); void actions.refreshModels?.() })
      .finally(() => setBusy(''))
  }
  const refresh = actions.refreshMoMoModelSetup ? async () => {
    setBusy('momo-account')
    setError('')
    try { await actions.refreshMoMoModelSetup() }
    catch (failure) { setError(hostText(failure?.message ?? String(failure))) }
    finally { setBusy('') }
  } : undefined
  const momo = usable.length === 0 && actions.openMoMoAccount
    ? (noCloudSelected && chooseCloud
        ? { text: t('No cloud models are selected.'), action: [t('Choose cloud models'), chooseCloud] }
        : momoModelSetup(roster.momoAccountConnection, actions.openMoMoAccount, refresh, busy === 'momo-account')) : null
  // The pick reads as the Bot's own first message, with the choices as replies under it.
  const text = momo?.text ?? (lost
    ? t('{model} is not available anymore. Pick another model for me.', { model: bot.model.split('/').slice(1).join('/') })
    : keyFor
      ? t("Hi, I'm {name}. I need a {provider} API key before I can start.", { name: bot.name, provider: keyFor.providerName ?? keyFor.provider })
      : usable.length === 0
        ? t("Hi, I'm {name}. I don't have a model yet. How do you want to set one up?", { name: bot.name })
        : t("Hi, I'm {name}. Pick a model for me first. You can change it later in my details.", { name: bot.name }))

  if (keyFor) {
    return h('div', { className: 'bt-q-inline' },
      h(ModelKeyCard, {
        key: keyFor.provider,
        model: keyFor,
        actions,
        icon: h(BotMark, { bot, size: 22 }),
        detail: text,
      }))
  }

  const body = usable.length === 0
    ? h(DeepViewOptions, {
        keys: false,
        ariaLabel: t('Choose a model'),
        options: setupChoices(actions, momo).map(([label, run]) => ({ key: label, label, run })),
        onPick: (_val, option) => option.run?.(),
      })
    : h('div', { className: 'bt-model-choice-groups' },
        h(DeepViewOptions, {
          keys: false,
          ariaLabel: t('Choose a model'),
          groups: groupModels(usable).map(([provider, list]) => ({
            key: list[0].provider ?? provider,
            label: provider,
            options: list.map(model => ({
              key: model.ref,
              value: model.ref,
              label: model.name,
              ariaLabel: `${model.name} · ${provider}`,
              title: model.ref === roster.defaultModel ? `${model.ref} · ${t('Harness default')}` : model.ref,
              disabled: busy !== '',
              busy: busy === model.ref,
              trailing: busy === model.ref
                ? h('span', { className: 'bt-model-spin', 'aria-label': t('Saving…') })
                : model.ref === roster.defaultModel
                  ? h('span', { className: 'bt-q-badge' }, t('Default'))
                  : null,
            })),
          })),
          onPick: ref => pick(ref),
          trailingRow: manage
            ? h('button', { type: 'button', className: 'bt-q-opt bt-model-manage-opt', onClick: manage },
                h('span', { className: 'bt-q-opt-ico', 'aria-hidden': true }, h(SlidersIcon)),
                h('span', { className: 'bt-q-body' }, h('span', { className: 'bt-q-label' }, t('Manage models'))))
            : null,
        }))

  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      wide: true,
      className: 'bt-model-choice',
      icon: h(BotMark, { bot, size: 22 }),
      title: text,
      busy: busy !== '',
      error,
    }, body))
}

const DEEPSEEK_KEYS_URL = 'https://platform.deepseek.com/api_keys'

// The provider's API key, saved through the host; once it is set, the provider's
// models become the choices. `onSaved` runs once the host took the key.
export function ModelKeyCard({ model, actions, onSaved, icon = null, detail = null }) {
  const [value, setValue] = useState('')
  const label = t('{provider} API key', { provider: model.providerName ?? model.provider })
  const { busy, error, run } = useCardAction(
    () => actions.setProviderKey(model.provider, value),
    { onSuccess: () => { setValue(''); onSaved?.() } },
  )
  const ready = value.trim() !== '' && !busy
  const save = () => { if (ready) void run() }
  const official = model.provider === 'deepseek-official'
  return h(DeepView, {
    className: 'bt-model-key',
    ariaLabel: label,
    busy,
    icon: icon ?? h(KeyIcon),
    title: label,
    detail,
    error,
    footer: h(DeepViewActions, {
      start: actions.openModels
        ? h('button', { type: 'button', className: 'bt-q-btn', onClick: actions.openModels }, t('Another provider'))
        : null,
      actions: [
        { key: 'save', label: busy ? t('Saving…') : t('Save'), variant: 'primary', disabled: !ready, onClick: save },
      ],
    }),
  },
  h(DeepViewFields, {
    busy,
    onSubmit: save,
    fields: [{
      id: 'api-key',
      kind: 'secret',
      ariaLabel: label,
      placeholder: label,
      value,
      autoFocus: true,
      onChange: setValue,
    }],
  }),
  official ? h('div', { className: 'bt-model-key-help' },
    h('a', { className: 'bt-model-key-link', href: DEEPSEEK_KEYS_URL, target: '_blank', rel: 'noopener noreferrer' }, t('Create a key on the DeepSeek platform ↗')),
    h('span', { className: 'bt-model-key-note' }, t('The API is billed by usage; the account needs a balance first.'))) : null)
}

// Where the providers are set up: the Models page of Settings.
export const manageModels = actions => actions.openModels ?? (actions.openSettings ? () => actions.openSettings('models') : undefined)

const chooseCloudModels = actions => actions.openMoMoAccount ? () => actions.openMoMoAccount('momo-cloud-models') : undefined

function momoModelSetup(connection, open, refresh, refreshing) {
  const view = (text, label, run) => ({ text: t(text), action: run ? [t(label), run] : null })
  const state = connection?.state
  if (!state || state === 'unknown') return view('Checking MoMo account…')
  if (state === 'signed-out') return view('Sign in to use your MoMo cloud models and wallet.', 'Sign in to MoMo', open)
  if (state === 'expired') return view('Your desktop authorization expired. Sign in again.', 'Sign in to MoMo', open)
  if (state === 'unconfigured') return view('Set the HTTPS address of your MoMo model website to continue.', 'Set up MoMo account', open)
  if (state === 'authorizing') return view('Complete sign-in and desktop authorization in your browser.')
  if (state !== 'connected') return view('The MoMo account service is unavailable. Retry to refresh its status.', 'Retry', refreshing ? null : refresh)
  if (refreshing || connection.catalog === 'syncing' || connection.catalog === 'checking') return view('Syncing MoMo cloud models…')
  const text = connection.catalog === 'empty' ? 'No cloud models are currently available on the desktop.'
    : connection.catalog === 'failed' ? 'Could not load cloud models. Retry.'
      : 'MoMo is connected. Refresh your model list to continue.'
  return view(text, 'Refresh cloud models', refresh)
}

// The desktop uses its own account. A standalone Harness plugin uses the shell's sign-in.
function setupChoices(actions, momo) {
  const custom = manageModels(actions)
  const account = actions.openMoMoAccount
    ? momo?.action
    : actions.canSignIn?.() ? [t('Sign in to DeepSeek'), () => actions.signIn()] : null
  return [
    account,
    actions.openMoMoAccount && actions.canSignIn?.() ? [t('Sign in to DeepSeek'), () => actions.signIn()] : null,
    actions.openHarnessOnboarding ? [t('Enter a DeepSeek API key'), () => actions.openHarnessOnboarding('deepseek-official')] : null,
    custom ? [t('Open settings to set up a custom model'), () => custom()] : null,
  ].filter(Boolean)
}

// The shell's own DeepSeek sign-in dialog, borrowed from its account plugin: the
// plugin's model sign-in entry renders here with the plugin's own operations.
export function DeepSeekSignIn({ useUi, actions, ...standardProps }) {
  const open = useUi(state => state.signIn)
  const [shown, leaving] = useLinger(open, 160)
  const entry = shown ? actions.signInEntry?.() : null
  if (!entry) return null
  return h(SignInHost, { key: shown, entry, actions, leaving, standardProps })
}

function makeSourceHook(source) {
  return function useBoundSource(selector) {
    return useSyncExternalStore(source.subscribe, () => selector(source.getSnapshot()))
  }
}

const useFallbackSignInTheme = (sel) => {
  const id = typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light'
  const snap = { active: { id, colorScheme: id }, preference: id }
  return typeof sel === 'function' ? sel(snap) : snap
}

function SignInHost({ entry, actions, leaving = false, standardProps = {} }) {
  const [ops] = useState(() => entry.inject?.() ?? {})
  const close = () => actions.closeSignIn()
  const [hooks] = useState(() => ({
    ...(ops.hooks?.account ? { useAccount: makeSourceHook(ops.hooks.account) } : {}),
    useTheme: ops.hooks?.theme ? makeSourceHook(ops.hooks.theme) : (standardProps.useTheme ?? useFallbackSignInTheme),
  }))
  return h(entry.component, {
    ...standardProps,
    ...ops,
    ...hooks,
    leaving,
    t: actions.accountT(),
    complete: close,
    useApiKey: () => {
      close()
      if (typeof actions.openHarnessOnboarding === 'function') actions.openHarnessOnboarding('deepseek-official')
      else actions.openModels?.()
    },
  })
}

export const MODEL_CSS = MODEL_REASONING_CSS + `
.bt-model-trigger{display:inline-flex;align-items:center;gap:8px;box-sizing:border-box;max-width:100%;min-width:0;height:auto;min-height:32px;padding:4px 8px 4px 10px;border:0;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-model-trigger:hover,.bt-model-trigger[aria-expanded=true]{background:var(--bt-active)}
.bt-model-trigger:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-model-trigger:disabled{cursor:default;opacity:.6}
.bt-model-trigger[data-compact]{height:36px;min-height:36px;max-width:100%;padding:0 12px;gap:6px;border:.5px solid var(--bt-glass-rim);border-radius:999px;background:var(--bt-glass-bg);box-shadow:var(--bt-glass-shadow);color:var(--bt-ink-2);box-sizing:border-box}
.bt-model-trigger[data-compact]:hover:not(:disabled),.bt-model-trigger[data-compact][aria-expanded=true]{background:var(--bt-hover);color:var(--bt-ink)}
.bt-model-trigger[data-compact] .bt-model-provider,.bt-model-trigger[data-compact] .bt-model-default{display:none}
.bt-model-trigger[data-compact] .bt-model-name{font-weight:400}
.bt-model-trigger[data-compact][data-source] .bt-model-name{line-height:16px}
.bt-model-trigger[data-compact][data-source] .bt-model-provider{display:block;line-height:12px}
.bt-model-effort-current{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-model-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;color:var(--bt-accent)}
.bt-model-mark .bt-agent-badge{margin-left:0!important}
.bt-model-monogram{font-size:12px;line-height:16px;font-weight:600}
.bt-model-trigger[data-missing] .bt-model-provider{color:var(--bt-danger)}
.bt-model-trigger[data-wide]{display:flex;flex:0 1 auto;width:auto;min-width:min(200px,100%);max-width:min(340px,100%);height:34px;min-height:34px;box-sizing:border-box;padding:0 10px 0 12px;justify-content:space-between;border-radius:8px;border:.5px solid var(--bt-line-2);background:var(--bt-hover);font-size:13px;font-weight:450;outline:none}
:is(.bt-drawer-model,.bt-field) .bt-model-trigger[data-wide]{width:100%;max-width:100%}
.bt-model-trigger[data-wide]:hover,.bt-model-trigger[data-wide][aria-expanded=true]{background:var(--bt-active)}
.bt-model-trigger[data-wide]:focus-visible{outline:none;border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-model-trigger[data-wide] .bt-model-copy{flex-direction:row;align-items:center;gap:6px;flex:1}
.bt-model-trigger[data-wide] .bt-model-name{font-weight:450}
.bt-model-trigger[data-wide] .bt-model-provider{flex-shrink:2}
.bt-model-label{display:contents}
@media (min-width:641px){
  .bt-model-trigger[data-wide] .bt-model-label{display:flex;align-items:center;gap:6px;flex:1;min-width:0}
  .bt-model-trigger[data-wide] .bt-model-name{flex-shrink:0;max-width:100%}
  .bt-model-trigger[data-wide] .bt-model-provider[data-squeezed]{visibility:hidden}
}
.bt-model-trigger[data-wide][data-empty] .bt-model-name{color:var(--bt-ink-3)}
.bt-model-trigger[data-wide] .bt-model-caret{background:var(--bt-select-arrow) center/12px 12px no-repeat}
.bt-model-trigger[data-wide] .bt-model-caret path{display:none}
.bt-model-default,.bt-model-menu[data-wide] .bt-menu-hint{flex:none;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:14px;border-radius:4px;padding:1px 5px}
.bt-model-menu[data-wide] .bt-model-search-input:focus-visible{outline:none;border-color:transparent;box-shadow:0 0 0 1px color-mix(in srgb,var(--bt-accent) 40%,transparent)}
.bt-model-copy{display:flex;flex-direction:column;min-width:0}
.bt-model-name{font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-provider{font-size:11px;line-height:14px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-caret{flex:none;color:var(--bt-ink-3);transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-model-trigger[aria-expanded=true] .bt-model-caret{transform:rotate(180deg)}
.bt-model-menu{overflow-y:auto;scrollbar-width:thin}
.bt-model-menu:not(.bt-folder-menu){padding:0;overflow:hidden;display:flex;flex-direction:column;gap:0}
.bt-model-search{flex:none;display:flex;padding:6px 6px 4px;border-bottom:.5px solid var(--bt-line-2)}
.bt-model-search-input{flex:1 1 auto;width:100%;box-sizing:border-box;height:28px;padding:4px 8px;border:0;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:12px;line-height:18px;outline:0}
.bt-model-search-input:focus-visible{box-shadow:inset 0 0 0 1px var(--bt-accent)}
.bt-model-search-input::placeholder{color:var(--bt-ink-3)}
.bt-model-search-input::-webkit-search-cancel-button{cursor:pointer}
.bt-model-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-width:thin;overscroll-behavior:contain;padding:6px;display:flex;flex-direction:column;gap:2px}
.bt-model-foot{flex:none;display:flex;flex-direction:column;gap:2px;padding:4px 6px 6px;border-top:.5px solid var(--bt-line-2)}
.bt-model-inline{display:flex;flex-direction:column;min-width:0}
/* The inline list is a menu in the flow: the popup's float, glass and entrance give way to a card the width of its trigger. */
.bt-menu.bt-model-inline-menu{position:static;z-index:auto;min-width:0;margin-top:4px;background:var(--bt-card);-webkit-backdrop-filter:none;backdrop-filter:none;border:0;box-shadow:inset 0 0 0 1px var(--bt-line);animation:none}
.bt-model-inline-menu .bt-model-scroll{max-height:min(280px,45vh)}
.bt-collapse{display:grid;grid-template-rows:0fr;transition:${spring(SPRING_SHAPE, 'grid-template-rows')}}
.bt-collapse[data-open]{grid-template-rows:1fr}
.bt-collapse:not([data-open]){pointer-events:none}
.bt-collapse-in{min-height:0;overflow:hidden}
/* The collapse clips at its box: the extra 3px keeps the slider's focus ring inside it. */
.bt-model-effort{padding:2px 0 3px}
.bt-model-effort .bt-effort-bar{padding:4px 12px 5px}
.bt-effort-bar{display:flex;flex-direction:column;gap:6px;padding:4px 6px 5px}
.bt-effort-head{display:flex;align-items:center;justify-content:space-between;gap:8px;height:18px;padding:0 2px}
.bt-effort-label{font-size:11px;line-height:14px;font-weight:500;color:var(--bt-ink-3)}
.bt-effort-meta{display:inline-flex;align-items:center;gap:5px;min-width:0}
.bt-effort-tag{font-size:11px;line-height:14px;color:var(--bt-ink-3)}
.bt-effort-val{font-size:12px;line-height:16px;font-weight:600;color:var(--bt-accent);white-space:nowrap}
.bt-effort-bar button.bt-effort-reset{flex:none;position:relative;width:28px;height:28px;min-height:0;margin:-5px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing};transition:color .12s ease}
.bt-effort-bar button.bt-effort-reset::before{content:"";position:absolute;inset:5px;border-radius:50%;background:var(--bt-hover);transition:background-color .12s ease}
.bt-effort-bar button.bt-effort-reset svg{position:relative;width:11px;height:11px;margin:0}
.bt-effort-bar button.bt-effort-reset:hover:not(:disabled){color:var(--bt-ink)}
.bt-effort-bar button.bt-effort-reset:hover:not(:disabled)::before{background:var(--bt-active)}
.bt-effort-bar button.bt-effort-reset:disabled{opacity:.35;cursor:default}
.bt-effort-bar button.bt-effort-reset:disabled::before{background:none}
.bt-effort-bar button.bt-effort-reset:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-effort-track{position:relative;height:28px;border-radius:999px;cursor:ew-resize;user-select:none;touch-action:none}
.bt-effort-track::before{content:"";position:absolute;left:11px;right:11px;top:11px;height:6px;border-radius:999px;background:var(--bt-hover);box-shadow:inset 0 0 0 .5px var(--bt-line)}
.bt-effort-track:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-effort-fill{position:absolute;left:11px;top:11px;height:6px;width:calc((100% - 22px) * var(--bt-effort-p,0));border-radius:999px;background:var(--bt-accent);pointer-events:none;transition:${spring(SPRING_TAP, 'width')}}
.bt-effort-dot{position:absolute;top:50%;left:calc(11px + (100% - 22px) * var(--bt-dot-p,0));width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:50%;background:color-mix(in srgb,var(--bt-ink-3) 45%,transparent);pointer-events:none;transition:background-color .12s ease}
.bt-effort-dot[data-filled]{background:color-mix(in srgb,var(--bt-accent-ink) 65%,transparent)}
.bt-effort-knob{position:absolute;top:6px;left:calc(11px + (100% - 22px) * var(--bt-effort-p,0) - 8px);box-sizing:border-box;width:16px;height:16px;border:2px solid var(--bt-accent);border-radius:50%;background:var(--bt-card);box-shadow:0 1px 3px rgba(0,0,0,.15);pointer-events:none;transition:${spring(SPRING_TAP, 'left')},${spring(SPRING_TAP, 'scale')}}
.bt-effort-dot,.bt-effort-knob{corner-shape:round}
.bt-effort-track[data-dragging] .bt-effort-fill,.bt-effort-track[data-dragging] .bt-effort-knob{transition:none}
.bt-effort-track:hover .bt-effort-knob,.bt-effort-track[data-dragging] .bt-effort-knob{scale:1.08}
.bt-effort-scale{display:flex;justify-content:space-between;gap:12px;margin:0 11px;color:var(--bt-ink-3);font-size:11px;line-height:16px}
.bt-effort-scale span{min-width:0;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-effort-scale span:last-child{text-align:right}
.bt-menu.bt-model-compact{border-radius:16px}
.bt-effort-card{gap:12px;padding:12px 14px 14px}
.bt-strength-head{position:relative;display:flex;justify-content:center;flex:none;min-height:56px;padding:0 28px;box-sizing:border-box}
.bt-model-menu button.bt-strength-model{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-width:0;width:100%;min-height:52px;height:auto;margin:0;padding:4px 8px;border:0;border-radius:8px;background:transparent;color:var(--bt-ink);font:inherit;text-align:center;cursor:pointer}
.bt-model-menu button.bt-strength-model:hover:not(:disabled){background:var(--bt-hover)}
.bt-model-menu button.bt-strength-model:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-strength-value{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-accent);font-size:17px;line-height:22px;font-weight:600}
.bt-strength-name{display:flex;align-items:center;justify-content:center;gap:4px;max-width:100%;color:var(--bt-ink-2);font-size:13px;line-height:18px}
.bt-strength-name>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-strength-name .bt-model-caret{transform:rotate(-90deg);color:var(--bt-ink-3)}
.bt-strength-head button.bt-effort-reset{position:absolute;right:0;top:2px;display:flex;align-items:center;justify-content:center;width:28px;height:28px;min-height:28px;margin:0;padding:0;border:0;border-radius:50%;background:transparent;color:var(--bt-ink-2);cursor:pointer}
.bt-strength-head button.bt-effort-reset svg{position:relative;width:16px;height:16px;margin:0}
.bt-strength-head button.bt-effort-reset::before{background:transparent}
.bt-strength-head button.bt-effort-reset:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-strength-head button.bt-effort-reset:disabled{opacity:.35;cursor:default}
.bt-strength-head button.bt-effort-reset:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-effort-card .bt-effort-track{height:32px}
.bt-effort-card .bt-effort-track::before{left:0;right:0;top:4px;height:24px}
.bt-effort-card .bt-effort-fill{left:0;top:4px;height:24px;width:calc(22px + (100% - 22px) * var(--bt-effort-p,0))}
.bt-effort-card .bt-effort-knob{top:2px;left:calc(11px + (100% - 22px) * var(--bt-effort-p,0) - 14px);width:28px;height:28px;border:1px solid var(--bt-line-2);background:var(--bt-card);box-shadow:0 1px 4px var(--bt-line-2),0 0 0 .5px var(--bt-line)}
.bt-effort-card .bt-effort-dot{width:4px;height:4px}
.bt-effort-card[data-peak] .bt-effort-fill{background:linear-gradient(100deg,color-mix(in srgb,var(--bt-accent) 85%,var(--bt-user)),var(--bt-accent),color-mix(in srgb,var(--bt-accent) 70%,var(--bt-accent-ink)))}
.bt-effort-card[data-peak] .bt-effort-fill::after{content:"";position:absolute;inset:0;border-radius:inherit;background:radial-gradient(circle at 9% 70%,var(--bt-accent-ink) 0 1px,transparent 1.5px),radial-gradient(circle at 17% 34%,var(--bt-accent-ink) 0 1px,transparent 1.5px),radial-gradient(circle at 29% 58%,var(--bt-accent-ink) 0 .75px,transparent 1.25px),radial-gradient(circle at 41% 29%,var(--bt-accent-ink) 0 1px,transparent 1.5px),radial-gradient(circle at 52% 63%,var(--bt-accent-ink) 0 1px,transparent 1.5px),radial-gradient(circle at 62% 39%,var(--bt-accent-ink) 0 .75px,transparent 1.25px),radial-gradient(circle at 74% 66%,var(--bt-accent-ink) 0 1px,transparent 1.5px),radial-gradient(circle at 85% 31%,var(--bt-accent-ink) 0 1px,transparent 1.5px);opacity:.45}
.bt-effort-track[aria-disabled=true]{opacity:.5;cursor:default}
.bt-strength-empty{padding:12px 14px 14px}
.bt-strength-note{margin:4px 0 0;color:var(--bt-ink-2);font-size:12px;line-height:16px;text-align:center}
.bt-model-menu button.bt-strength-alternative{width:100%;min-height:32px;margin:8px 0 0;padding:5px 8px;border:0;border-radius:8px;background:var(--bt-hover);color:var(--bt-accent);font:inherit;font-size:12px;line-height:16px;text-align:center;cursor:pointer}
.bt-model-menu button.bt-strength-alternative:hover:not(:disabled){background:var(--bt-active)}
.bt-model-menu button.bt-strength-alternative:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-strength-empty .bt-reasoning-setup{margin-top:8px;padding:4px 0}
.bt-model-list-head{display:flex;align-items:center;gap:6px;min-height:32px;padding:6px 12px 2px;color:var(--bt-ink-2);font-size:12px;line-height:18px}
.bt-model-menu button.bt-model-back{display:flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;min-height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-2);cursor:pointer}
.bt-model-back .bt-model-caret{transform:rotate(90deg)}
.bt-model-compact .bt-model-scroll{max-height:min(360px,55vh)}
.bt-model-menu .bt-model-flat-row{align-items:center;gap:8px;min-height:36px;padding:8px 10px}
.bt-model-flat-copy{display:flex;flex-direction:column;flex:1;min-width:0;gap:2px}
.bt-model-flat-copy .bt-menu-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-flat-provider{color:var(--bt-ink-3);font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-group{flex:none;padding:8px 8px 2px;font-size:11px;line-height:14px;font-weight:500;color:var(--bt-ink-3);text-transform:none}
.bt-model-group:first-child{padding-top:2px}
/* A heading that opens and closes its group: the same type as the plain headings other
menus use, with the menu item's hover, focus ring and a caret that points at the state. */
.bt-model-group-toggle{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;margin:0;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-3);font:inherit;font-size:11px;line-height:14px;font-weight:500;text-align:left;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-model-group-toggle:hover{background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-model-group-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-model-group-toggle .bt-model-caret{color:inherit}
.bt-model-group-toggle[aria-expanded=false] .bt-model-caret{transform:rotate(-90deg)}
.bt-model-tick{flex:none;width:16px;height:16px;display:inline-flex;color:var(--bt-ink-2)}
.bt-model-tick svg{animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} 60ms backwards}
.bt-model-none{padding:8px;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
/* DSH centers the message column inside its scroll padding, which can sit a few px off this dock's center; the side shadows keep the band over the column's edges. */
.bt-model-dock{width:100%;max-width:var(--bt-chat-w,748px);margin:0 auto;display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:0 0 10px;box-sizing:border-box;background:var(--bt-main);box-shadow:-12px 0 0 var(--bt-main),12px 0 0 var(--bt-main);animation:bt-model-in ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
/* The scroll box clips at its padding edge, so 3px of padding keeps the chips' focus rings visible; the negative margins cancel it so the chips stay in place. */
.bt-model-chips{display:flex;flex-wrap:wrap;gap:6px;box-sizing:border-box;padding:3px;margin:-3px 0 -3px 27px;max-width:min(566px,calc(100% - 27px));max-height:min(246px,calc(36vh + 6px));max-height:min(246px,calc(36dvh + 6px));overflow-y:auto;scrollbar-width:thin}
.bt-model-choice-group{display:flex;flex-direction:column;gap:6px;width:100%;min-width:0}
.bt-model-choice-provider{padding-top:4px;font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-model-choice-chips{display:flex;flex-wrap:wrap;gap:6px}
.bt-model-chip{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:5px 12px;border:.5px solid var(--bt-line-2);border-radius:999px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
.bt-model-chip:hover:not(:disabled){background:var(--bt-hover)}
.bt-model-chip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-model-chip-quiet{color:var(--bt-ink-2)}
.bt-model-chip svg{width:14px;height:14px}
.bt-model-chip:disabled{cursor:default}
.bt-model-chip:disabled:not([aria-busy]){opacity:.5}
.bt-model-error{margin-left:30px}
.bt-q.bt-model-key{margin:0 0 0 30px;width:min(480px,calc(100% - 30px));gap:10px}
.bt-model-key-title{display:flex;align-items:center;gap:6px;font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink-2)}
.bt-model-key-title svg{flex:none;width:16px;height:16px}
.bt-model-key .bt-q-foot{margin-top:2px}
.bt-model-key-help{display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-model-key-link{align-self:flex-start;color:var(--bt-ink);text-decoration:underline;text-decoration-color:var(--bt-line-2);text-underline-offset:2px}
.bt-model-key-link:hover{text-decoration-color:currentColor}
.bt-model-key-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px;border-radius:4px}
.bt-model-key-other{margin-right:auto}
@keyframes bt-model-in{from{opacity:0;transform:translateY(6px)}}
.bt-model-spin{flex:none;width:14px;height:14px;border-radius:50%;border:1.5px solid var(--bt-line-2);border-top-color:var(--bt-ink-2);animation:bt-model-spin .7s linear infinite}
@keyframes bt-model-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.bt-collapse{transition:none}.bt-model-dock{animation:none}.bt-model-spin{animation-duration:2s}.bt-model-caret,.bt-effort-fill,.bt-effort-knob{transition:none}.bt-model-tick svg{animation:none}}

.bt-model-cli-logo{flex:none;width:16px;height:16px;border-radius:4px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover;font-size:8px}
.bt-model-tabs{flex:none;padding:6px 6px 0}
.bt-model-tabs .bt-seg{width:100%}
.bt-model-tabs .bt-seg button{height:28px;font-size:12px;padding:0 8px}
.bt-model-confirm{padding-top:8px}
.bt-model-choice-groups{max-height:min(280px,38dvh);overflow-y:auto;scrollbar-width:thin;padding:0 8px;margin:0 -8px}
.bt-model-manage-opt .bt-q-label{color:var(--bt-ink-2)}
.bt-model-key .bt-card-icon svg{width:16px;height:16px}
`
