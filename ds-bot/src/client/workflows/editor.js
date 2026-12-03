import { createElement as h, useState } from 'react'
import { applyChoices, composedFor, dependents, needsOf } from '../../shared/workflows/draft-choices.js'
import { inputText, inputValue } from './model.js'
import { useLocalText } from './copy.js'
import { WorkflowDraftDetails } from './details.js'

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

export function WorkflowSteps({ workflow, views = [], skipped, onToggleStep, onRenameStep, disabled }) {
  const text = useLocalText()
  const steps = workflow?.steps ?? []
  return h('ol', { className: 'bt-workflow-steps', 'aria-label': text('Workflow steps') }, steps.filter(step => !steps.some(parent => parent.id === composedFor(step.id))).map(step => {
    const view = views.find(entry => entry.id === step.id)
    const composed = steps.filter(one => composedFor(one.id) === step.id)
    const exact = view?.exact ?? (step.kind !== 'ai' && !(step.kind === 'decide' && !step.rules?.length))
    const included = !skipped?.has(step.id)
    const status = step.where === 'yourComputer' && step.kind !== 'computer' ? 'Manual step' : exact && !composed.length ? 'Repeat action' : 'Needs judgement'
    const includeLabel = text('Include step: {name}', { name: step.label })
    return h('li', { key: step.id },
      h('div', { className: `bt-workflow-step-head${onRenameStep ? ' bt-workflow-edit-step' : ''}`, 'data-workflow-state': included ? undefined : 'skipped' },
        onToggleStep ? h('input', { className: 'bt-workflow-step-toggle', type: 'checkbox', checked: included, disabled, 'aria-label': includeLabel, title: includeLabel, onChange: () => onToggleStep(step.id) }) : null,
        onRenameStep ? h('input', { className: 'bt-input', 'aria-label': `${text('Step name')}: ${step.id}`, value: step.label, maxLength: 120, disabled: disabled || !included, onChange: event => onRenameStep(step.id, event.target.value) }) : h('span', null, step.label),
        h('span', { className: 'bt-tag' }, text(included ? status : 'Excluded'))),
      view?.detail ? h('p', { className: 'bt-set-hint' }, view.detail) : null,
      step.when ? h('p', { className: 'bt-set-hint' }, text('Conditional step'), ' · ', JSON.stringify(step.when)) : null,
      view?.needs?.length ? h('p', { className: 'bt-set-hint' }, text('Depends on'), ': ', view.needs.join(', ')) : null,
      step.check && typeof step.check === 'object' ? h('p', { className: 'bt-set-hint' }, step.check.says) : null,
      step.kind === 'delegate' ? step.tasks.map((task, index) => h('p', { className: 'bt-set-hint', key: index }, task.bot.name, task.doneWhen ? ` · ${task.doneWhen}` : '')) : null,
      h(WorkflowDraftDetails, { step, view, composed }))
  }))
}

function toggleStep(steps, skipped, id) {
  const next = new Set(skipped)
  const graph = steps.map(step => {
    const needs = needsOf(step)
    const parent = composedFor(step.id)
    return { id: step.id, needs: parent ? [...needs, parent] : needs }
  })
  if (!next.has(id)) {
    next.add(id)
    for (const dependent of dependents(graph, id)) next.add(dependent)
  } else {
    const required = new Set([id])
    for (const stepId of required) {
      next.delete(stepId)
      for (const need of graph.find(step => step.id === stepId)?.needs ?? []) required.add(need)
    }
  }
  return next
}

export function WorkflowEditor({ initial, title: initialTitle, views, disabled, busy, onSave, onCancel, saveLabel = 'Save workflow', allowSharing = false, shared: initialShared = false, fragment = false, lockedInputs = [] }) {
  const text = useLocalText()
  const [title, setTitle] = useState(initialTitle ?? initial.summary ?? '')
  const [workflow, setWorkflow] = useState(initial)
  const [definition, setDefinition] = useState(JSON.stringify(initial, null, 2))
  const [advanced, setAdvanced] = useState(false)
  const [choices, setChoices] = useState({})
  const [skipped, setSkipped] = useState(() => new Set())
  const [defaults, setDefaults] = useState(() => Object.fromEntries(Object.entries(initial.args ?? {}).map(([name, argument]) => [name, inputText(argument.default)])))
  const [shared, setShared] = useState(initialShared)
  const [error, setError] = useState('')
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
    if (disabled || busy) return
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
    } catch (failure) { setError(failure.message) }
  }
  return h('form', { className: 'bt-workflow-editor', onSubmit: submit, 'aria-label': text('Edit workflow') },
    !fragment ? h('label', null, text('Workflow name'), h('input', { className: 'bt-input', 'aria-label': text('Workflow name'), value: title, maxLength: 120, required: true, disabled: disabled || busy, onChange: event => setTitle(event.target.value) })) : null,
    !fragment ? h('label', null, text('Summary'), h('input', { className: 'bt-input', value: workflow.summary, maxLength: 160, disabled: disabled || busy || advanced, onChange: event => change({ ...workflow, summary: event.target.value }) })) : h('p', { className: 'bt-set-hint' }, workflow.summary),
    Object.entries(workflow.args ?? {}).length ? h('fieldset', { disabled: disabled || busy || advanced }, h('legend', null, text('Inputs')),
      Object.entries(workflow.args).map(([name]) => h('div', { className: 'bt-workflow-input-row', key: name },
        h('label', null, text('Input name'), h('input', { className: 'bt-input', disabled: lockedInputs.includes(name), 'aria-label': `${text('Input name')}: ${name}`, value: choices[name]?.name ?? name, onChange: event => setChoices(previous => ({ ...previous, [name]: { name: event.target.value } })) })),
        h('label', null, text('Default value'), h('input', { className: 'bt-input', disabled: lockedInputs.includes(name), 'aria-label': `${text('Default value')}: ${name}`, value: defaults[name] ?? '', onChange: event => setDefaults(previous => ({ ...previous, [name]: event.target.value })) }))))) : null,
    h('fieldset', { disabled: disabled || busy || advanced }, h('legend', null, text('Workflow steps')),
      h(WorkflowSteps, {
        workflow, views, skipped,
        onToggleStep: id => { setSkipped(previous => toggleStep(workflow.steps, previous, id)); setError('') },
        onRenameStep: fragment ? undefined : (id, label) => change({ ...workflow, steps: workflow.steps.map(step => step.id === id ? { ...step, label } : step) }),
        disabled: disabled || busy || advanced,
      })),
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
    allowSharing ? h('label', { className: 'bt-workflow-check' }, h('input', { type: 'checkbox', checked: shared, disabled: disabled || busy, onChange: event => setShared(event.target.checked) }), text('Share with other conversations')) : null,
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-workflow-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, text('Cancel')), h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: disabled || busy }, text(busy ? 'Saving…' : saveLabel))))
}
