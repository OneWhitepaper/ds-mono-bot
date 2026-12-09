import { createElement as h, Fragment, useEffect, useId, useState } from 'react'
import { applyChoices, composedFor, dependents, needsOf } from '../../shared/workflows/draft-choices.js'
import { inputText, inputValue } from './model.js'
import { useLocalText } from './copy.js'
import { ChevronRightIcon } from '../icons.js'
import { useLinger } from '../motion.js'
import { WorkflowDraftDetails } from './details.js'

const STEP_KINDS = {
  shell: 'Terminal command',
  app: 'App action',
  browser: 'Browser action',
  file: 'File action',
  ai: 'AI task',
  delegate: 'Bot collaboration',
  computer: 'Computer action',
  decide: 'Decision',
}

// Check only what the editor renders; the host owns full workflow validation.
function editableShape(value) {
  const record = node => node !== null && typeof node === 'object' && !Array.isArray(node)
  const string = (node, max) => typeof node === 'string' && node.length > 0 && node.length <= max
  if (!record(value) || value.version !== 1 || !string(value.summary, 160) || !record(value.args) || !Array.isArray(value.steps) || !value.steps.length || value.steps.length > 40) return false
  if (JSON.stringify(value).length > 256 * 1024) return false
  if (!Object.entries(value.args).every(([name, argument]) => string(name, 40) && record(argument) && (argument.label === undefined || typeof argument.label === 'string'))) return false
  return value.steps.every(step => record(step) && string(step.id, 40) && string(step.kind, 40) && string(step.label, 120)
    && (step.check === undefined || typeof step.check === 'boolean' || (record(step.check) && typeof step.check.says === 'string'))
    && (step.kind !== 'delegate' || (Array.isArray(step.tasks) && step.tasks.length > 0 && step.tasks.length <= 8 && step.tasks.every(task => record(task) && record(task.bot) && typeof task.bot.name === 'string' && (task.doneWhen === undefined || typeof task.doneWhen === 'string')))))
}

export function visibleWorkflowSteps(steps) {
  const ids = new Set(steps.map(step => step.id))
  return steps.filter(step => !ids.has(composedFor(step.id)))
}

function StepNameInput({ step, disabled, onRename }) {
  const text = useLocalText()
  return h('input', {
    className: 'bt-input', 'aria-label': text('Step name') + ': ' + step.id,
    value: step.label, maxLength: 120, disabled,
    onChange: event => onRename(step.id, event.target.value),
  })
}

function WorkflowStep({ step, view, composed, included, onToggleStep, onRenameStep, disabled, number }) {
  const text = useLocalText()
  const [expanded, setExpanded] = useState(false)
  const [showDetails] = useLinger(expanded, 200)
  const detailId = useId()
  const capture = number !== undefined
  const exact = view?.exact ?? (step.kind !== 'ai' && !(step.kind === 'decide' && !step.rules?.length))
  const status = step.where === 'yourComputer' && step.kind !== 'computer' ? 'Manual step' : exact && !composed.length ? 'Repeat action' : 'Needs judgement'
  const includeLabel = text('Include step: {name}', { name: step.label })
  const label = onRenameStep
    ? h(StepNameInput, { step, disabled: disabled || !included, onRename: onRenameStep })
    : h('span', { className: capture ? 'bt-workflow-step-label' : undefined, title: capture ? step.label : undefined }, step.label)
  const kind = status === 'Manual step' ? status : STEP_KINDS[step.kind] ?? status
  const tag = h('span', { className: capture ? 'bt-workflow-step-kind' : 'bt-tag', 'data-manual': capture && status === 'Manual step' || undefined }, text(capture ? kind : included ? status : 'Excluded'))
  const name = capture ? h('span', { className: 'bt-workflow-step-caption' }, label, tag) : label
  const reveal = capture ? h('button', { type: 'button', className: 'bt-workflow-step-reveal', 'aria-expanded': expanded, 'aria-controls': detailId,
    'aria-label': text('Step details: {name}', { name: step.label }), onClick: () => setExpanded(value => !value) }, h(ChevronRightIcon)) : null
  const toggle = onToggleStep ? h('input', {
    className: 'bt-workflow-step-toggle', type: 'checkbox', checked: included, disabled,
    'aria-label': includeLabel, title: includeLabel, onChange: () => onToggleStep(step.id),
  }) : null
  return h('li', { 'data-included': capture ? String(included) : undefined },
    h('div', { className: onRenameStep ? 'bt-workflow-step-head bt-workflow-edit-step' : 'bt-workflow-step-head', 'data-workflow-state': included ? undefined : 'skipped' },
      capture && toggle ? h('label', { className: 'bt-workflow-step-check-hitbox' }, toggle) : toggle,
      capture ? h('span', { className: 'bt-workflow-step-number', 'aria-hidden': true }, number) : null,
      name, capture ? reveal : tag),
    capture ? h('div', { className: 'bt-workflow-step-detail', id: detailId, 'data-open': expanded || undefined, 'aria-hidden': !expanded || undefined, inert: !expanded ? true : undefined },
      h('div', { className: 'bt-workflow-step-detail-clip' }, showDetails ? h('div', { className: 'bt-workflow-step-detail-content' },
        h(StepDetails, { step, view, composed, capture })) : null)) : h(StepDetails, { step, view, composed }))
}

function StepDetails({ step, view, composed, capture = false }) {
  const text = useLocalText()
  return h(Fragment, null,
    !capture && view?.detail ? h('p', { className: 'bt-set-hint' }, view.detail) : null,
    step.when ? h('p', { className: 'bt-set-hint' }, text('Conditional step'), ' · ', JSON.stringify(step.when)) : null,
    view?.needs?.length ? h('p', { className: 'bt-set-hint' }, text('Depends on'), ': ', view.needs.join(', ')) : null,
    step.check && typeof step.check === 'object' ? h('p', { className: 'bt-set-hint' }, step.check.says) : null,
    step.kind === 'delegate' ? step.tasks.map((task, index) => h('p', { className: 'bt-set-hint', key: index }, task.bot.name, task.doneWhen ? ' · ' + task.doneWhen : '')) : null,
    h(WorkflowDraftDetails, { step, view, composed, embedded: capture }))
}

export function WorkflowSteps({ workflow, views = [], skipped, onToggleStep, onRenameStep, disabled, capture }) {
  const text = useLocalText()
  const steps = workflow?.steps ?? []
  const className = capture ? 'bt-workflow-steps bt-workflow-capture-steps' : 'bt-workflow-steps'
  return h('ol', { className, 'aria-label': text('Workflow steps') }, visibleWorkflowSteps(steps).map((step, index) => h(WorkflowStep, {
    key: step.id, step, view: views.find(entry => entry.id === step.id), composed: steps.filter(one => composedFor(one.id) === step.id),
    included: !skipped?.has(step.id), onToggleStep, onRenameStep, disabled, number: capture ? index + 1 : undefined,
  })))
}

function toggleStep(steps, skipped, id) {
  const next = new Set(skipped)
  const graph = steps.map(step => {
    const needs = needsOf(step)
    const parent = composedFor(step.id)
    return { id: step.id, parent, needs: parent ? [...needs, parent] : needs }
  })
  if (!next.has(id)) {
    next.add(id)
    for (const dependent of dependents(graph, id)) next.add(dependent)
  } else {
    const required = new Set([id])
    for (const stepId of required) {
      next.delete(stepId)
      for (const need of graph.find(step => step.id === stepId)?.needs ?? []) required.add(need)
      for (const step of graph) {
        if (step.parent === stepId) required.add(step.id)
      }
    }
  }
  return next
}

function captureSelection(advanced, definition, workflow, skipped) {
  if (!advanced) return visibleWorkflowSteps(workflow.steps).filter(step => !skipped.has(step.id)).length
  try {
    const parsed = JSON.parse(definition)
    if (editableShape(parsed)) return visibleWorkflowSteps(parsed.steps).length
  } catch {}
  return 0
}

export function WorkflowEditor({ initial, title: initialTitle, views, disabled, busy, onSave, onCancel, saveLabel = 'Save workflow', allowSharing = false, shared: initialShared = false, fragment = false, lockedInputs = [], capture = false, onSelectionChange, onValidationError, formId, captureHint, saved = false, preparing = false, initialSkipped }) {
  const text = useLocalText()
  const [title, setTitle] = useState(initialTitle ?? initial.summary ?? '')
  const [workflow, setWorkflow] = useState(initial)
  const [definition, setDefinition] = useState(JSON.stringify(initial, null, 2))
  const [advanced, setAdvanced] = useState(false)
  const [choices, setChoices] = useState({})
  const [skipped, setSkipped] = useState(() => new Set(initialSkipped))
  const [defaults, setDefaults] = useState(() => Object.fromEntries(Object.entries(initial.args ?? {}).map(([name, argument]) => [name, inputText(argument.default)])))
  const [shared, setShared] = useState(initialShared)
  const [error, setError] = useState('')
  const selectedCount = capture
    ? captureSelection(advanced, definition, workflow, skipped)
    : 0
  useEffect(() => {
    if (capture) onSelectionChange?.(selectedCount)
  }, [capture, onSelectionChange, selectedCount])
  const change = next => { setWorkflow(next); setDefinition(JSON.stringify(next, null, 2)); setError('') }
  const edited = () => {
    let value = { ...workflow, args: Object.fromEntries(Object.entries(workflow.args ?? {}).map(([name, argument]) => [name,
      argument.default === undefined && !defaults[name] ? argument : { ...argument, default: inputValue(defaults[name] ?? '', argument) },
    ])) }
    if (skipped.size || Object.keys(choices).length) {
      const selected = applyChoices(value, { skip: [...skipped], inputs: Object.fromEntries(Object.entries(choices).map(([name, choice]) => [name, { name: choice.name }])) })
      if (selected.error) throw new Error(text(selected.error))
      value = selected
    }
    return value
  }
  const submit = event => {
    event.preventDefault()
    if (disabled || busy || (capture && (preparing || !selectedCount))) return
    try {
      const value = advanced ? JSON.parse(definition) : edited()
      if (!editableShape(value)) throw new Error(text('Check the workflow steps and inputs.'))
      if (!title.trim()) throw new Error(text('Enter a workflow name.'))
      setError('')
      if (fragment) {
        const inputs = Object.fromEntries(Object.entries(workflow.args ?? {}).filter(([name]) => !lockedInputs.includes(name)).map(([name, argument]) => [name, {
          ...(choices[name]?.name ? { name: choices[name].name } : {}),
          ...(argument.default === undefined && !defaults[name] ? {} : { value: inputValue(defaults[name] ?? '', argument) }),
        }]))
        onSave({ choices: { skip: [...skipped], inputs } })
      } else onSave({ title: title.trim(), workflow: value, shared })
    } catch (failure) { setError(failure.message); onValidationError?.() }
  }
  const metadata = h(Fragment, null,
    !fragment ? h('label', null, text('Workflow name'), h('input', { className: 'bt-input', 'aria-label': text('Workflow name'), value: title, maxLength: 120, required: !capture, disabled: disabled || busy, onChange: event => setTitle(event.target.value) })) : null,
    !fragment ? h('label', null, text('Summary'), h('input', { className: 'bt-input', value: workflow.summary, maxLength: 160, disabled: disabled || busy || advanced, onChange: event => change({ ...workflow, summary: event.target.value }) })) : h('p', { className: 'bt-set-hint' }, workflow.summary),
    Object.entries(workflow.args ?? {}).length ? h('fieldset', { disabled: disabled || busy || advanced }, h('legend', null, text('Inputs')),
      Object.entries(workflow.args).map(([name]) => h('div', { className: 'bt-workflow-input-row', key: name },
        h('label', null, text('Input name'), h('input', { className: 'bt-input', disabled: lockedInputs.includes(name), 'aria-label': `${text('Input name')}: ${name}`, value: choices[name]?.name ?? name, onChange: event => setChoices(previous => ({ ...previous, [name]: { name: event.target.value } })) })),
        h('label', null, text('Default value'), h('input', { className: 'bt-input', disabled: lockedInputs.includes(name), 'aria-label': `${text('Default value')}: ${name}`, value: defaults[name] ?? '', onChange: event => setDefaults(previous => ({ ...previous, [name]: event.target.value })) }))))) : null)
  const renameStep = (id, label) => change({ ...workflow, steps: workflow.steps.map(step => step.id === id ? { ...step, label } : step) })
  const steps = h('fieldset', { disabled: disabled || busy || advanced }, capture ? null : h('legend', null, text('Workflow steps')),
      h(WorkflowSteps, {
        workflow, views, skipped, capture,
        onToggleStep: id => { setSkipped(previous => toggleStep(workflow.steps, previous, id)); setError('') },
        onRenameStep: fragment || capture ? undefined : renameStep,
        disabled: disabled || busy || advanced,
      }))
  const options = h(Fragment, null,
    capture ? h('details', { className: 'bt-workflow-capture-options' },
      h('summary', null, text('Edit step names')),
      h('fieldset', { disabled: disabled || busy || advanced },
        visibleWorkflowSteps(workflow.steps).map(step => h('label', { key: step.id }, step.label,
          h(StepNameInput, { step, disabled: skipped.has(step.id), onRename: renameStep }))))) : null,
    !fragment ? h('label', { className: 'bt-workflow-check' }, h('input', { type: 'checkbox', checked: advanced, disabled: disabled || busy, onChange: event => {
      try {
        if (event.target.checked) setDefinition(JSON.stringify(edited(), null, 2))
        else {
          const value = JSON.parse(definition)
          if (!editableShape(value)) throw new Error('Invalid editor shape')
          change(value)
          setDefaults(Object.fromEntries(Object.entries(value.args).map(([name, argument]) => [name, inputText(argument.default)])))
          setChoices({})
          setSkipped(new Set())
        }
        setAdvanced(event.target.checked)
        setError('')
      } catch { setError(text('Check the workflow steps and inputs.')) }
    } }), text('Edit workflow definition (JSON)')) : null,
    advanced ? h('label', null, text('Workflow definition (JSON)'), h('textarea', { className: 'bt-input bt-input-area bt-workflow-json', 'aria-label': text('Workflow definition (JSON)'), value: definition, spellCheck: false, disabled: disabled || busy, onChange: event => setDefinition(event.target.value) })) : null,
    allowSharing ? h('label', { className: 'bt-workflow-check' }, h('input', { type: 'checkbox', checked: shared, disabled: disabled || busy, onChange: event => setShared(event.target.checked) }), text('Share with other conversations')) : null)
  const footer = h('div', { className: capture ? 'bt-workflow-actions bt-workflow-capture-footer' : 'bt-workflow-actions' },
    capture ? h('span', { className: 'bt-set-hint' }, text('Removing a step also removes the steps that depend on it.')) : null,
    onCancel && !capture ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, text('Cancel')) : null,
    h('button', { type: 'submit', className: capture ? 'bt-q-submit' : 'bt-send bt-soft-sm', disabled: disabled || busy || (capture && (preparing || !selectedCount)) }, text(saved ? 'Saved' : busy && !preparing ? 'Saving…' : capture ? 'Add to Workflows' : saveLabel)))
  return h('form', { id: formId, className: capture ? 'bt-workflow-editor bt-workflow-capture-editor' : 'bt-workflow-editor', onSubmit: submit, 'aria-label': text('Edit workflow') },
    capture ? h('div', { className: 'bt-workflow-capture-scroll', inert: preparing || undefined },
      steps,
      captureHint ? h('p', { className: 'bt-set-hint' }, captureHint) : null,
      h('details', { className: 'bt-workflow-capture-options' }, h('summary', null, text('Workflow settings')), metadata, options),
      error ? h('p', { className: 'bt-error', role: 'alert', tabIndex: -1 }, error) : null)
      : h(Fragment, null, metadata, steps, options, error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null),
    footer)
}
