import { createContext, createElement as h, Fragment, useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { CheckIcon, ChevronLeftIcon, FileIcon, PlusIcon, SearchIcon } from '../../../ds-bot/src/client/icons.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY } from '../../../ds-bot/src/client/overlay-hooks.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { ActionCard } from '../../../ds-bot/src/client/ui/card.js'
import { EmptyState, SearchInput, SelectMenu, SettingRow, SettingSection, StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyErrorText, comfyRequest } from './comfyui-api.js'
import { ComfyButton } from './comfyui-card.js'
import { comfyText as text } from './comfyui-copy.js'
import { runtimeActive, runtimeState } from './comfyui-status.js'

const JSON_LIMIT = 4 * 1024 * 1024
const IMAGE_LIMIT = 8 * 1024 * 1024
const TRIAL_LIMIT = 12 * 1024 * 1024 - 1024
const MAX_IMPORT = 24
const trialDone = new Set(['completed', 'succeeded', 'success', 'delivered'])
const unconfirmedTrial = new Set(['submission_unknown', 'recovering'])
const types = [['string', 'Text'], ['number', 'Number'], ['integer', 'Integer'], ['boolean', 'Boolean'], ['image', 'Image']]
const groups = [['projectIds', 'projects', 'Projects'], ['botIds', 'bots', 'Bots'], ['roomIds', 'rooms', 'Group chats']]
const options = entries => entries.map(([value, label]) => ({ value, label: text(label) }))
const fieldKey = ({ nodeId, input }) => JSON.stringify([String(nodeId), input])
const match = (value, query) => {
  const name = String(value ?? '').normalize('NFKC').toLocaleLowerCase()
  return query.trim().normalize('NFKC').toLocaleLowerCase().split(/\s+/u).every(word => name.includes(word))
}
const bindingLabel = binding => text(binding.label || binding.name)
const target = workflow => ({ workflowId: workflow.id, revision: workflow.revision })
const previewOf = workflow => /^\/?api\/momo-comfyui\/preview\/[0-9a-f-]+\/\d+$/u.test(workflow.previewUrl) ? workflow.previewUrl : null

export const ComfyErrorContext = createContext('')

function Field({ label, children }) {
  return h('label', { className: 'dsb-comfy-field' }, h('span', null, text(label)), children)
}

function Check({ checked, disabled, onChange, children, highlighted = false }) {
  return h('label', { className: 'dsb-comfy-check', 'data-comfy-current-workflow': highlighted ? '' : undefined },
    h('input', { type: 'checkbox', checked, disabled, onChange: event => onChange(event.target.checked) }), children)
}

function getError(error, fallback) {
  return error instanceof Error && error.message ? error.message : text(fallback)
}

export function ComfyDialog({ title, open, leaving, onClose, busy = false, footer, children, ...props }) {
  const error = useContext(ComfyErrorContext)
  return h(Dialog, {
    title: text(title), label: text(title), open, leaving, size: 'lg', portal: true, focusTrap: true,
    escapePriority: ESCAPE_PRIORITY.MODAL_CHILD, closeOnBackdrop: !busy,
    onClose: busy ? null : onClose, footer, ...props,
  }, h('div', { className: 'dsb-comfy-dialog-body' }, h(StatusAlert, { error }), children))
}

function OpenFile({ label, accept, onChange, disabled, filename }) {
  const ref = useRef(null)
  return h('div', { className: 'dsb-comfy-file' },
    h('input', { ref, hidden: true, type: 'file', accept, onChange: event => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file) void onChange(file)
    } }),
    h(ComfyButton, { label, icon: h(FileIcon), disabled, onClick: () => ref.current?.click() }),
    filename ? h('span', null, filename) : null)
}

export async function comfyReadGraph(file) {
  if (file.size > JSON_LIMIT) throw new Error(text('The file is too large.'))
  let value
  try { value = JSON.parse(await file.text()) } catch { throw new Error(text('Could not read this workflow JSON file.')) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(text('Could not read this workflow JSON file.'))
  }
  return value
}

function ToolReadiness({ cli, busy, request, count = 0, onPreparing }) {
  if (cli?.state === 'ready') return null
  const installing = cli?.state === 'installing'
  return h(SettingSection, null,
    h(SettingRow, { label: text(installing ? 'Preparing ComfyUI tools…' : 'ComfyUI tools'),
      hint: cli?.error ? comfyErrorText(cli.error) : text('MoMo needs these tools to read and run workflows. Your existing engine is used.'),
    }, installing ? h(ComfyButton, { label: 'Cancel', disabled: busy, onClick: () => void request('runtime', { operation: 'cancel' }) })
      : h(ComfyButton, { label: count ? 'Prepare and add ({count})' : 'Set up tools', params: { count }, primary: true, disabled: busy,
        onClick: () => void request('runtime', { operation: 'setupCli' }, result => {
          if (count && ['installing', 'ready'].includes(result.cli?.state)) onPreparing()
        }),
      })))
}

function InstanceWorkflows({ instance, instanceControl, workflows, cli, scan, busy, request, onAdded, focusedPath }) {
  const [results, setResults] = useState(null)
  const [query, setQuery] = useState('')
  const choices = useRef(null)
  const [selection, setSelection] = useState([])
  const [pending, setPending] = useState(null)
  const [failures, setFailures] = useState([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const instanceId = instance.id
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    comfyRequest('discover', { instanceId, start: false }, controller.signal).then(items => {
      if (controller.signal.aborted) return
      setResults(items)
      setSelection(previous => previous.filter(path => items.some(item => item.path === path)))
    }).catch(failure => {
      if (controller.signal.aborted) return
      setResults(null)
      setError(getError(failure, 'Could not reach the ComfyUI plugin.'))
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [instanceId, scan])
  const add = useCallback(paths => {
    setFailures([])
    void request('addWorkflows', { instanceId, paths }, ({ added, failed }) => {
      setSelection(failed.map(item => item.path))
      setFailures(failed)
      if (!failed.length) setQuery('')
      if (added.length) onAdded(added, !failed.length)
    })
  }, [request, instanceId, onAdded])
  useEffect(() => {
    if (!pending || busy || cli?.state === 'installing') return
    setPending(null)
    if (cli?.state === 'ready') add(pending)
  }, [pending, busy, cli?.state, add])
  const existing = new Set(workflows.filter(flow => flow.instanceId === instanceId).map(flow => flow.sourcePath))
  const available = (results ?? []).filter(item => !existing.has(item.path))
  const focused = focusedPath ? available.find(item => item.path === focusedPath) : null
  const ordered = focused ? [focused, ...available.filter(item => item !== focused)] : available
  const visible = query.trim() ? ordered.filter(item => match(`${item.name} ${item.path}`, query)) : ordered
  const count = selection.length
  const locked = busy || Boolean(pending) || loading
  const ready = cli?.state === 'ready'
  const importFile = async file => {
    setError('')
    try {
      const graph = await comfyReadGraph(file)
      await request('import', { instanceId, name: file.name.replace(/\.json$/i, ''), graph }, added => onAdded(added, true))
    } catch (failure) { setError(getError(failure, 'Could not read this workflow JSON file.')) }
  }
  return h('div', { className: 'dsb-comfy-catalog' },
    h(ToolReadiness, { cli, busy, request, count: results && !loading ? count : 0, onPreparing: () => setPending(selection) }),
    h(SettingSection, { className: 'dsb-comfy-browser',
      title: h(Fragment, null, text('On this instance'), available.length > 0 ? h('span', {
        className: 'dsb-comfy-result-count', role: 'status',
      }, query.trim() ? `${visible.length} / ${available.length}` : available.length) : null),
      action: h('div', { className: 'dsb-comfy-actions' },
        results && !loading ? h('span', { className: 'dsb-comfy-tag dsb-comfy-connection-state', 'data-status': 'verified', role: 'status' },
          h(CheckIcon), text('Connection successful')) : null,
        h(OpenFile, { label: 'Import JSON file', accept: '.json,application/json', disabled: busy || Boolean(pending), onChange: importFile }),
        ready && available.length ? h(ComfyButton, {
          label: 'Add selected ({count})', params: { count }, primary: true, disabled: locked || !count,
          onClick: () => add(selection),
        }) : null),
    },
    h('div', { className: 'dsb-comfy-toolbar' },
      available.length > 0 || query ? h(SearchInput, {
        value: query, placeholder: text('Search workflows by name or folder'),
        onChange: value => {
          setQuery(value)
          if (choices.current) choices.current.scrollTop = 0
        },
      }) : null,
      instanceControl),
    h(StatusAlert, { error }),
    failures.map(failure => h(StatusAlert, { key: failure.path, error: failure.path + ' · ' + comfyErrorText(failure.error) })),
    loading ? h(SettingRow, { label: h('span', { role: 'status' }, text('Loading…')) }) : null,
    results && !loading && focusedPath && !focused ? h(SettingRow, {
      label: text('The saved workflow was not found on this instance.'), hint: focusedPath,
    }) : null,
    results && !loading && visible.length ? h('div', { ref: choices, className: 'dsb-comfy-choices' }, visible.map(item => {
      const checked = selection.includes(item.path)
      const folder = item.path.split('/').slice(1, -1).join(' / ')
      return h(Check, { key: item.path, checked, highlighted: item === focused, disabled: locked || count >= MAX_IMPORT && !checked,
        onChange: value => setSelection(previous => value ? [...previous, item.path] : previous.filter(path => path !== item.path)),
      }, h('span', { title: item.path }, h('strong', null, item.name), folder ? h('small', null, folder) : null),
      item === focused ? h('span', { className: 'dsb-comfy-tag' }, text('Current workflow')) : null)
    })) : null,
    results && !loading && !visible.length ? h(SettingRow, { label: text(!results.length ? 'No workflows found on this instance.'
      : !available.length ? 'All workflows on this instance have been added.' : 'No matching workflows.') }) : null,
    count >= MAX_IMPORT ? h(SettingRow, { label: text('Select up to 24 workflows at a time.') }) : null))
}

function valueForType(value, type) {
  if (value === '' || value === undefined) return undefined
  if (type === 'boolean') return value === true || value === 'true'
  if (type === 'number' || type === 'integer') {
    const number = Number(value)
    if (!Number.isFinite(number) || (type === 'integer' && !Number.isSafeInteger(number))) throw new Error(text('Check the number value.'))
    return number
  }
  return value
}

function InputValue({ type, label, value, onChange, disabled, placeholder, id, min, max, choices }) {
  if (choices?.length) {
    const fallback = [text('Use workflow default'), placeholder].filter(Boolean).join(' · ')
    return h(SelectMenu, {
      id, 'aria-label': text(label), value: value ?? '', onChange, disabled,
      options: [{ value: '', label: fallback }, ...choices.map(choice => ({ value: choice, label: choice }))],
    })
  }
  if (type === 'boolean') return h(SelectMenu, {
    id, 'aria-label': text(label), value: value === undefined || value === '' ? '' : String(value),
    options: options([['', 'Use workflow default'], ['true', 'True'], ['false', 'False']]),
    onChange, disabled,
  })
  if (type === 'image') return null
  return h('input', {
    id, type: type === 'number' || type === 'integer' ? 'number' : 'text', step: type === 'integer' ? 1 : 'any', min, max,
    className: 'bt-input', 'aria-label': text(label), value: value ?? '', onChange: event => onChange(event.target.value), disabled, placeholder,
  })
}

function BindingFields({ binding, fields, disabled, update, onRemove }) {
  const selected = fields.find(field => fieldKey(field) === fieldKey(binding))
  const fieldNames = fields.map(field => ({
    value: fieldKey(field),
    label: [field.nodeType, '#' + field.nodeId, field.input].filter(Boolean).join(' · '),
  }))
  return h('div', { className: 'dsb-comfy-binding' },
    h(Field, { label: 'Input name' }, h('input', { className: 'bt-input', value: binding.name, disabled, required: true, maxLength: 64,
      pattern: '[a-zA-Z][a-zA-Z0-9_\\-]*', title: text('Use letters, numbers, hyphens or underscores. Start with a letter.'),
      onChange: event => update({ name: event.target.value }) })),
    h(Field, { label: 'Display name (optional)' }, h('input', { className: 'bt-input', value: binding.label ?? '', disabled, maxLength: 100,
      onChange: event => update({ label: event.target.value }) })),
    h(Field, { label: 'Node input' }, h(SelectMenu, { 'aria-label': text('Node input'), value: selected ? fieldKey(selected) : '',
      placeholder: text('Choose a node input'), options: fieldNames, disabled,
      onChange: value => {
        const field = fields.find(field => fieldKey(field) === value)
        if (field) update({ nodeId: field.nodeId, input: field.input, type: types.some(([type]) => type === field.type) ? field.type : 'string', default: undefined })
      } })),
    h('div', { className: 'dsb-comfy-field' }, text('Input type'),
      h('span', { className: 'dsb-comfy-type' }, text(types.find(([type]) => type === binding.type)?.[1] ?? 'Unavailable'))),
    binding.type !== 'image' ? h(Field, { label: 'Default value' }, h(InputValue, {
      label: 'Default value', type: binding.type, value: binding.default, min: selected?.min, max: selected?.max, choices: selected?.choices,
      placeholder: selected?.default === undefined ? undefined : String(selected.default), onChange: value => update({ default: value }), disabled,
    })) : null,
    h('div', { className: 'dsb-comfy-actions dsb-comfy-span' },
      h(Check, { checked: Boolean(binding.required), disabled, onChange: required => update({ required }) }, text('Required input')),
      h(ComfyButton, { label: 'Remove input', disabled, onClick: onRemove })))
}

function Bindings({ workflow, busy, request, open, leaving, onClose, connected }) {
  const [draft, setDraft] = useState(() => (workflow.bindings ?? []).map((binding, key) => ({ ...binding, key })))
  const [error, setError] = useState('')
  const [dirty, setDirty] = useState(false)
  const key = useRef(draft.length)
  const [fields, setFields] = useState(workflow.fields ?? [])
  const disabled = busy
  const recognize = () => void request('suggest', target(workflow), result => {
    setFields(result.fields)
    if (!result.bindings.length) {
      setError(text('No common inputs found. Choose a node input manually.'))
      return
    }
    setError('')
    setDraft(result.bindings.map(binding => ({ ...binding, key: key.current++ })))
    setDirty(true)
  })
  const save = event => {
    event.preventDefault()
    setError('')
    try {
      const bindings = draft.map(binding => {
        const name = binding.name.trim()
        if (!name || !binding.input || !fields.some(field => fieldKey(field) === fieldKey(binding))) {
          throw new Error(text('Enter a name and node input for each parameter.'))
        }
        const value = valueForType(binding.default, binding.type)
        return { name, ...(binding.label?.trim() ? { label: binding.label.trim() } : {}),
          nodeId: binding.nodeId, input: binding.input, type: binding.type, required: Boolean(binding.required),
          ...(value === undefined ? {} : { default: value }) }
      })
      if (new Set(bindings.map(binding => binding.name)).size !== bindings.length || new Set(bindings.map(fieldKey)).size !== bindings.length) {
        throw new Error(text('Choose different names and node inputs.'))
      }
      void request('configure', { ...target(workflow), bindings }, onClose, 'Settings saved.')
    } catch (failure) { setError(failure.message) }
  }
  return h(ComfyDialog, { title: 'Edit inputs', open, leaving, onClose, busy, as: 'form', onSubmit: save,
    footer: h('div', { className: 'dsb-comfy-actions' },
      h(ComfyButton, { label: 'Detect inputs', disabled: disabled || !connected, onClick: recognize }),
      h(ComfyButton, {
        label: 'Add input', icon: h(PlusIcon), disabled: disabled || !fields.length || draft.length >= Math.min(48, fields.length),
        onClick: () => {
          const next = { key: key.current++, name: '', nodeId: '', input: '', type: 'string' }
          setDraft(previous => [...previous, next]); setDirty(true)
        },
      }),
      h(ComfyButton, { label: 'Save', type: 'submit', primary: true, disabled: disabled || !dirty })),
  },
  h('div', { className: 'dsb-comfy-settings-form' },
    h(StatusAlert, { error }),
    workflow.published ? h('p', { className: 'bt-set-hint' }, text('Changing inputs will unpublish this workflow until you test and publish it again.')) : null,
    draft.length ? draft.map(binding => h(BindingFields, { key: binding.key, binding, fields, disabled,
      update: patch => { setDirty(true); setDraft(previous => previous.map(item => item.key === binding.key ? { ...item, ...patch } : item)) },
      onRemove: () => { setDirty(true); setDraft(previous => previous.filter(item => item.key !== binding.key)) },
    })) : h('p', { className: 'bt-set-hint' }, text('No editable inputs are configured.'))))
}

function PublishAccess({ workflow, subjects, open, leaving, busy, onClose, request }) {
  const [access, setAccess] = useState(() => Object.fromEntries(groups.map(([key, source]) => [key,
    (workflow.access?.[key] ?? []).filter(id => subjects?.[source]?.some(entry => entry.id === id)),
  ])))
  const [query, setQuery] = useState('')
  const [maxRuns, setMaxRuns] = useState(workflow.maxRuns ?? 1)
  const selected = access.projectIds.length + access.botIds.length
  const missingMembers = (subjects?.rooms ?? []).filter(room => access.roomIds.includes(room.id)
    && Array.isArray(room.members) && !room.members.some(id => access.botIds.includes(id)))
  const needsBot = missingMembers.length > 0 || access.roomIds.length > 0 && !access.botIds.length
  const update = (key, id, checked) => setAccess(previous => ({
    ...previous, [key]: checked ? [...previous[key], id] : previous[key].filter(value => value !== id),
  }))
  return h(ComfyDialog, { title: 'Access', open, leaving, onClose, busy,
    footer: h(ComfyButton, { label: workflow.published ? 'Save' : 'Publish', primary: true, disabled: busy || !selected || needsBot,
      onClick: () => void request('publish', { ...target(workflow), access, maxRuns }, onClose, 'Access saved.'),
    }) },
  workflow.variationParameter ? h(SettingRow, {
    label: text('Separate runs per request'),
    hint: text('Each variation uses a different ID or seed and may be billed separately.'),
  }, h(SelectMenu, { 'aria-label': text('Separate runs per request'), disabled: busy, value: maxRuns, onChange: setMaxRuns,
    options: Array.from({ length: workflow.runLimit }, (_, index) => ({
      value: index + 1, label: index ? text('Up to {count} runs', { count: index + 1 }) : text('One run only'),
    })),
  })) : null,
  h(SearchInput, { value: query, onChange: setQuery, placeholder: text('Search access') }),
  h('p', { className: 'bt-set-hint' }, text(needsBot ? 'Select at least one member Bot for each selected group.' : 'A group member needs both Bot and group access.')),
  groups.map(([key, source, title]) => {
    const entries = (subjects?.[source] ?? []).filter(entry => match(entry.name, query) || match(entry.id, query))
    const selectedNames = key === 'botIds' ? missingMembers : []
    return h(SettingSection, { key, title: text(title) }, h('div', { className: 'dsb-comfy-choices' },
      entries.length ? entries.map(({ id, name }) => h(Check, { key: id, disabled: busy, checked: access[key].includes(id),
        onChange: checked => update(key, id, checked) }, h('span', null, name || id,
        selectedNames.filter(room => room.members.includes(id)).map(room => h('small', { key: room.id }, room.name)))))
        : h('p', { className: 'bt-set-hint' }, text('No matches.'))))
  }))
}

async function readImage(file) {
  if (file.size > IMAGE_LIMIT) throw new Error(text('The file is too large.'))
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(text('Could not read this image.')))
    reader.onload = () => {
      const value = String(reader.result)
      const data = value.split(',', 2)[1]
      if (data) resolve({ name: file.name, data })
      else reject(new Error(text('Could not read this image.')))
    }
    reader.readAsDataURL(file)
  })
}

function TrialInput({ binding, value, setValue, disabled, onError, onReading }) {
  const id = useId()
  const label = bindingLabel(binding)
  const [reading, setReading] = useState(false)
  if (binding.type === 'image') {
    return h('div', { className: 'dsb-comfy-field dsb-comfy-image-input' },
      h('span', null, label, ' · ', text(binding.required ? 'Required input' : 'Optional')),
      h('div', { className: 'dsb-comfy-actions' },
        value ? h('img', { className: 'dsb-comfy-thumbnail', src: 'data:image/png;base64,' + value.data, alt: label }) : null,
        h(OpenFile, { label: 'Choose an image', accept: 'image/png,image/jpeg,image/webp', filename: value?.name, disabled: disabled || reading,
          onChange: async file => {
            setReading(true)
            onReading(1)
            setValue(undefined)
            try { setValue(await readImage(file)) } catch (failure) { onError(failure.message) }
            finally { setReading(false); onReading(-1) }
          },
        }),
        value ? h(ComfyButton, { label: 'Remove', disabled, onClick: () => setValue(undefined) }) : null))
  }
  return h('label', { className: 'dsb-comfy-field', htmlFor: id }, h('span', null, label, binding.required ? ' · ' + text('Required input') : null),
    h(InputValue, { id, label, type: binding.type, value, onChange: setValue, disabled, min: binding.min, max: binding.max, choices: binding.choices,
      placeholder: binding.default === undefined ? undefined : String(binding.default),
    }))
}

function TrialRun({ workflow, open, leaving, busy, blockedReason, onClose, request }) {
  const [values, setValues] = useState({})
  const [imagesReading, setImagesReading] = useState(0)
  const [error, setError] = useState('')
  const [requestId] = useState(() => globalThis.crypto.randomUUID())
  const valueFor = name => Object.hasOwn(values, name) ? values[name] : undefined
  const requiredMissing = workflow.bindings?.some(binding => {
    if (!binding.required) return false
    const draft = valueFor(binding.name)
    const value = draft === undefined || draft === '' ? binding.default : draft
    return value === undefined || typeof value === 'string' && !value.trim()
  })
  const disabled = busy || Boolean(blockedReason) || imagesReading > 0 || requiredMissing
  const submit = event => {
    event.preventDefault()
    if (disabled) return
    try {
      const params = Object.fromEntries((workflow.bindings ?? []).flatMap(binding => {
        const value = valueForType(valueFor(binding.name), binding.type)
        return value === undefined ? [] : [[binding.name, value]]
      }))
      if (new TextEncoder().encode(JSON.stringify(params)).length > TRIAL_LIMIT) {
        throw new Error(text('Images are too large to upload together.'))
      }
      void request('trial', { ...target(workflow), params, requestId }, onClose)
    } catch (failure) { setError(failure.message) }
  }
  return h(ComfyDialog, { title: 'Trial run', open, leaving, busy, onClose, as: 'form', onSubmit: submit,
    footer: h(ComfyButton, { label: 'Start trial', primary: true, type: 'submit', disabled }) },
  h('strong', null, workflow.name),
  blockedReason ? h('p', { className: 'bt-set-hint', role: 'status' }, text(blockedReason)) : null,
  !blockedReason && unconfirmedTrial.has(workflow.lastTrial?.status) ? h('p', { className: 'bt-set-hint' },
    text('The previous task may still be running. Check the ComfyUI queue before starting another trial.')) : null,
  h(StatusAlert, { error }),
  workflow.bindings?.length ? workflow.bindings.map(binding => h(TrialInput, { key: binding.name, binding, value: valueFor(binding.name), disabled: busy,
    onReading: delta => setImagesReading(count => count + delta),
    setValue: value => { setError(''); setValues(previous => ({ ...previous, [binding.name]: value })) }, onError: setError,
  })) : h('p', { className: 'bt-set-hint' }, text('No editable inputs are configured.')))
}

function WorkflowDetail({ workflow, instances, subjects, busy, readOnly, request, onBack, onJobs, onOpenEditor, cli, jobStatus, publish, onDismissPublish }) {
  const [modal, setModal] = useState(publish ? 'access' : null)
  const [kept, leaving] = useLinger(modal, 160)
  const [error, setError] = useState('')
  const instance = instances.find(item => item.id === workflow.instanceId)
  const published = Boolean(workflow.published)
  const trial = workflow.lastTrial
  const succeeded = trial && trialDone.has(trial.status)
  const uncertain = unconfirmedTrial.has(trial?.status)
  const running = trial && !succeeded && !['failed', 'cancelled', 'delivery_failed'].includes(trial.status)
  const ready = cli?.state === 'ready'
  let trialBlock = ''
  if (!instance) trialBlock = 'Reconnect this ComfyUI instance before using its workflows.'
  else if (!ready) trialBlock = 'Install the ComfyUI command-line tools from the plugin first.'
  else if (running && !uncertain) trialBlock = 'A trial is already in progress. Check its status in Jobs.'
  const preview = previewOf(workflow)
  const canPublish = Boolean(succeeded && instance && ready)
  const disabled = busy || running
  const close = () => {
    setModal(null)
    if (publish) onDismissPublish()
  }
  const dialog = { workflow, busy, open: Boolean(modal), leaving, onClose: close, request }
  const updateSource = () => void request('import', {
    instanceId: workflow.instanceId, paths: [workflow.sourcePath], revision: workflow.revision,
  }, null, 'Settings saved.')
  return h('div', { className: 'dsb-comfy-detail' },
    h('div', { className: 'dsb-comfy-actions' },
      h(ComfyButton, { label: 'Workflows', icon: h(ChevronLeftIcon), disabled: busy, onClick: onBack }),
      h('h2', null, workflow.name), h('span', { className: 'dsb-comfy-tag' }, text(published ? 'Published' : 'Draft'))),
    h(StatusAlert, { error: error || (!instance ? text('Reconnect this ComfyUI instance before using its workflows.') : '') }),
    !readOnly && instance ? h(ToolReadiness, { cli, busy, request }) : null,
    trial ? h(SettingSection, null,
      h(SettingRow, { label: h('span', { className: 'dsb-comfy-job-title', role: 'status' },
        text('Last trial'), h('span', { className: 'dsb-comfy-tag', 'data-status': trial.status }, jobStatus(trial.status))),
        hint: trial.error ? comfyErrorText(trial.error) : null, className: 'dsb-comfy-row-actions',
      }, h(ComfyButton, { label: 'Jobs', onClick: onJobs }),
      !readOnly && !published && canPublish ? h(ComfyButton, { label: 'Choose access and publish', primary: true, disabled: busy, onClick: () => setModal('access') }) : null),
      running && trial.progress?.total > 0 ? h('progress', { value: trial.progress.current, max: trial.progress.total, 'aria-label': jobStatus(trial.status) }) : null,
      preview ? h('img', { className: 'dsb-comfy-preview', src: preview, alt: workflow.name }) : null) : null,
    workflow.compileError ? h(SettingSection, { title: text('Workflow inputs') },
      h(SettingRow, { label: comfyErrorText(workflow.compileError) }, !readOnly && ready && instance
        ? h(ComfyButton, { label: 'Prepare inputs', primary: true, disabled, onClick: () => void request('compile', target(workflow)) }) : null))
      : h(SettingSection, { title: text(workflow.inputsAutomatic && workflow.bindings.length ? 'Detected inputs' : 'Workflow inputs'),
        action: readOnly ? null : h(ComfyButton, { label: 'Edit inputs', disabled, onClick: () => setModal('bindings') }),
      }, workflow.bindings.length ? workflow.bindings.map(binding => h(SettingRow, { key: binding.name,
        label: bindingLabel(binding), className: 'dsb-comfy-input-row',
        hint: [binding.nodeType, '#' + binding.nodeId, binding.input].join(' · '),
      }, h('span', { className: 'bt-set-hint' }, text(types.find(([type]) => type === binding.type)?.[1] ?? 'Unavailable'), ' · ',
        text(binding.required ? 'Required input' : 'Optional')))) : h(SettingRow, { label: text('No editable inputs are configured.') })),
    readOnly ? null : h('div', { className: 'dsb-comfy-actions' },
      ready && !workflow.compileError ? h(ComfyButton, { label: uncertain ? 'Start another trial' : 'Trial run', primary: !succeeded && !published,
        disabled: busy || Boolean(trialBlock), onClick: () => setModal('trial') }) : null,
      published ? h(ComfyButton, { label: 'Access', primary: true, disabled, onClick: () => setModal('access') }) : null,
      published ? h(ComfyButton, { label: 'Unpublish', disabled: busy, onClick: () => void request('unpublish', target(workflow)) }) : null,
      !published && !succeeded && !running ? h('span', { className: 'bt-set-hint' }, text('Run a successful test before publishing.')) : null),
    h(SettingSection, { title: text('Workflow settings'), className: 'dsb-comfy-settings' },
      h(SettingRow, { label: text('ComfyUI instance'), hint: instance?.label || instance?.url || text('Unavailable') },
        instance && onOpenEditor ? h(ComfyButton, { label: 'Open editor', disabled: busy, onClick: () => onOpenEditor(instance.id) }) : null),
      workflow.sourcePath ? h(SettingRow, { label: text('Source'), hint: workflow.sourcePath },
        instance && !readOnly ? h(ComfyButton, { label: 'Update from source', disabled, onClick: updateSource }) : null) : null,
      h(SettingRow, { label: text('Version'), hint: String(workflow.revision ?? 1) }, readOnly ? null : h(OpenFile, {
        label: 'Add API JSON', accept: '.json,application/json', disabled: disabled || !instance,
        onChange: async file => {
          setError('')
          try { await request('import', { ...target(workflow), graph: await comfyReadGraph(file) }, null, 'Settings saved.') }
          catch (failure) { setError(failure.message) }
        },
      }))),
    !readOnly && kept === 'bindings' ? h(Bindings, { ...dialog, connected: Boolean(instance) }) : null,
    !readOnly && kept === 'access' ? h(PublishAccess, { ...dialog, subjects }) : null,
    !readOnly && kept === 'trial' ? h(TrialRun, { ...dialog, blockedReason: trialBlock }) : null)
}

function WorkflowCard({ workflow, instance, onOpen }) {
  const preview = previewOf(workflow)
  const status = workflow.published ? 'Published' : workflow.lastTrial?.status === 'succeeded' ? 'Ready to publish' : 'Draft'
  return h(ActionCard, {
    icon: h(FileIcon), className: 'dsb-comfy-workflow-card', title: workflow.name, wrap: false,
    detail: instance?.label || instance?.url || text('Unavailable'),
    badge: h('span', { className: 'dsb-comfy-tag' }, text(status)),
    footer: h('div', { className: 'dsb-comfy-card-foot' },
      h('span', { className: 'bt-set-hint' }, workflow.sourcePath || 'JSON'),
      h(ComfyButton, { label: 'Open', 'aria-label': text('Open') + ' ' + workflow.name, onClick: onOpen })),
  }, preview ? h('img', { className: 'dsb-comfy-preview', src: preview, alt: workflow.name, loading: 'lazy' }) : null)
}

export function ComfyWorkflows({ data, busy, readOnly, request, onConnect, onRuntime, onJobs, onOpenEditor, jobStatus,
  preferredId, setPreferredId, selected, setSelected, scan }) {
  const [savedQuery, setSavedQuery] = useState('')
  const managed = data.runtime?.managed
  const connected = data.instances ?? []
  const instances = managed?.installed && !connected.some(item => item.id === 'managed')
    ? [{ id: 'managed', kind: 'managed', label: 'MoMo ComfyUI' }, ...connected] : connected
  const workflows = data.workflows ?? []
  const focusedPath = selected?.sourcePath
  const current = focusedPath
    ? workflows.find(workflow => workflow.instanceId === preferredId && workflow.sourcePath === focusedPath)
    : workflows.find(workflow => workflow.id === selected?.id)
  const preferred = instances.find(item => item.id === preferredId)
  const instance = preferred ?? instances.find(item => item.kind === 'managed' && managed?.installed) ?? instances[0]
  const stopped = instance?.kind === 'managed' && managed?.state !== 'running'
  const visible = !savedQuery.trim() ? workflows : workflows.filter(workflow => match([
    workflow.name, workflow.sourcePath, ...(workflow.bindings ?? []).flatMap(binding => [binding.name, binding.label, bindingLabel(binding)]),
  ].join(' '), savedQuery))
  const onAdded = useCallback((added, complete) => {
    if (!complete) return
    setSavedQuery('')
    if (added.length === 1) setSelected({ id: added[0].id })
  }, [setSelected])
  if (current) return h(WorkflowDetail, {
    key: current.id + ':' + current.revision, workflow: current, instances, subjects: data.subjects, busy, readOnly, request, jobStatus,
    cli: data.runtime?.cli, onBack: () => setSelected(null), onJobs, onOpenEditor, publish: selected.publish,
    onDismissPublish: () => setSelected({ id: current.id }),
  })
  const instanceControl = instance && (instances.length > 1 ? h(SelectMenu, {
    value: instance.id, 'aria-label': text('ComfyUI instance'),
    options: instances.map(item => ({ value: item.id, label: [item.label, item.url, item.user].filter(Boolean).join(' · ') })),
    onChange: setPreferredId, disabled: busy,
  }) : h('span', { className: 'bt-set-hint' }, [instance.label, instance.url, instance.user].filter(Boolean).join(' · ')))
  return h('div', { className: 'dsb-comfy-workflows' },
    focusedPath && !preferred ? h(StatusAlert, { notice: text('Reconnect this ComfyUI instance before using its workflows.') }) : null,
    !readOnly && !instance ? h('div', { className: 'dsb-comfy-actions' },
      h(ComfyButton, { label: 'Connect existing ComfyUI', icon: h(PlusIcon), primary: true, disabled: busy, onClick: onConnect })) : null,
    !readOnly && instance && (stopped ? h(SettingSection, { action: instanceControl }, h(SettingRow, { label: runtimeState(managed?.state) },
      managed?.installed && h(ComfyButton, { label: 'Start engine', disabled: busy || runtimeActive.has(managed.state),
        onClick: () => void request('runtime', { operation: 'startManaged' }) }),
      h(ComfyButton, { label: 'Runtime', onClick: onRuntime }))) : h(InstanceWorkflows, {
      key: instance.id, instance, instanceControl, workflows, cli: data.runtime?.cli, scan, busy, request, onAdded,
      focusedPath: instance === preferred ? focusedPath : null,
    })),
    workflows.length ? h('div', { className: 'dsb-comfy-toolbar' },
      h('h3', { className: 'dsb-comfy-saved-title' }, text('My workflows')),
      h(SearchInput, { value: savedQuery, onChange: setSavedQuery, placeholder: text('Search my workflows') })) : null,
    visible.length ? h('div', { className: 'dsb-comfy-grid' }, visible.map(workflow => h(WorkflowCard, {
      key: workflow.id, workflow, instance: instances.find(item => item.id === workflow.instanceId), onOpen: () => setSelected({ id: workflow.id }),
    }))) : !instance || workflows.length || readOnly ? h(EmptyState, { className: 'dsb-comfy-empty' },
      h(SearchIcon, { 'aria-hidden': true }),
      h('p', null, text(savedQuery.trim() ? 'No matching workflows.' : instance ? 'No workflows imported yet.' : 'Connect a local ComfyUI instance to import workflows.'))) : null)
}
