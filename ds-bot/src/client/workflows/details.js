import { createElement as h } from 'react'
import { useLocalText } from './copy.js'
import { actionLine } from '../../shared/workflows/computer.js'

const valueText = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2)

export function WorkflowDraftDetails({ step, view, composed = [], embedded = false }) {
  const text = useLocalText()
  const asked = view?.asked ?? (step.tasks ?? []).map(task => ({ who: task.bot.name, text: valueText(task.message) }))
  const back = view?.back ?? []
  const computerActions = step.kind === 'computer' ? step.actions : []
  const detail = view?.detail || step.prompt || step.run || step.path
  const hasContent = detail || asked.length || back.length || computerActions?.length || composed.length || view?.tries || view?.rounds || view?.reviewRounds || view?.doneWhen || view?.manualReason
  if (!hasContent) return null
  return h(embedded ? 'div' : 'details', { className: 'bt-workflow-draft-detail', 'data-workflow-step-details': step.id },
    embedded ? null : h('summary', null, text('Step details')),
    detail ? h('pre', { className: 'bt-workflow-output', tabIndex: 0 }, detail) : null,
    view?.who?.length ? h('p', { className: 'bt-set-hint' }, view.who.map(who => [who.name, who.role].filter(Boolean).join(' · ')).join(', ')) : null,
    asked.length ? h('div', null, h('strong', null, text('Asked')), asked.map((one, index) => h('p', { key: index }, h('b', null, one.who), ' · ', one.text))) : null,
    back.length ? h('div', null, h('strong', null, text('Came back')), back.map((one, index) => h('p', { key: index, className: one.ok === false ? 'bt-error' : undefined },
      h('b', null, one.who), one.round ? ` · ${text('Round {count}', { count: one.round })}` : '', ' · ', one.text))) : null,
    view?.rounds ? h('p', { className: 'bt-set-hint' }, text('{count} rounds', { count: view.rounds })) : null,
    view?.tries ? h('p', { className: 'bt-set-hint' }, text('{count} attempts', { count: view.tries + 1 })) : null,
    view?.doneWhen ? h('p', { className: 'bt-set-hint' }, text('Done when'), ': ', view.doneWhen) : null,
    view?.reviewRounds ? h('p', { className: 'bt-set-hint' }, text('Review rounds'), ': ', view.reviewRounds) : null,
    view?.manualReason ? h('p', { className: 'bt-set-hint', role: 'status' }, view.manualReason) : null,
    computerActions?.length ? h('ol', null, computerActions.map((action, index) => h('li', { key: index }, actionLine(action, step.on)))) : null,
    composed.map(one => h('div', { key: one.id }, h('strong', null, text('Composed from current input')), h('p', { className: 'bt-set-hint' }, one.label), one.example ? h('pre', { className: 'bt-workflow-output' }, one.example) : null)))
}
