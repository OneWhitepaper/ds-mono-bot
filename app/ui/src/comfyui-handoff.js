import { createElement as h, Fragment, useEffect, useMemo, useState } from 'react'
import { CheckIcon } from '../../../ds-bot/src/client/icons.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { EmptyState, SearchInput, StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyText as text } from './comfyui-copy.js'
import { ComfyButton } from './comfyui-card.js'

const MANAGE_STATES = new Set(['unregistered', 'unpublished', 'changed', 'unverified', 'unavailable'])

function searchText(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase()
}

function matches(value, query) {
  const target = searchText(value)
  return searchText(query).trim().split(/\s+/u).filter(Boolean).every(word => target.includes(word))
}

export function handoffWorkflows(workflows = [], destinations = []) {
  const destinationIds = new Set(destinations.flatMap(item => typeof item?.id === 'string' ? [item.id] : []))
  return workflows.filter(workflow => typeof workflow?.id === 'string'
    && workflow.published === true
    && Array.isArray(workflow.destinationIds)
    && workflow.destinationIds.some(id => destinationIds.has(id)))
}

export function handoffDestinations(workflow, destinations = []) {
  const eligible = new Set(Array.isArray(workflow?.destinationIds) ? workflow.destinationIds : [])
  return destinations.filter(item => typeof item?.id === 'string' && eligible.has(item.id))
}

function stateMessage(state) {
  switch (state) {
    case 'ready': return ['This saved ComfyUI workflow matches a published workflow.', '']
    case 'unregistered': return ['This workflow has not been added to My workflows yet.', 'Add or import this workflow in ComfyUI management before sharing it.']
    case 'unpublished': return ['This workflow is not published for Agent or Bot conversations.', 'Publish this workflow in ComfyUI management before sharing it.']
    case 'changed': return ['The saved canvas has changed since this workflow was published.', 'Import, test and publish the changed workflow before sharing it.']
    case 'unverified': return ['Could not verify which saved ComfyUI workflow is open.', 'Choose a published workflow below or check the workflow in ComfyUI management.']
    case 'unavailable': return ['This workflow has no available conversations.', 'Review which conversations can use this workflow in ComfyUI management.']
    default: return []
  }
}

function destinationType(destination) {
  return destination.kind === 'agent' ? text('Agent conversation')
    : destination.kind === 'bot' ? text('Bot chat')
      : destination.kind === 'room' ? text('Group chat') : text('Conversation')
}

function ChoiceRow({ selected, title, detail, badge, onClick }) {
  return h('button', {
    type: 'button',
    className: 'dsb-comfy-handoff-choice',
    role: 'radio',
    'aria-checked': selected,
    onClick,
  },
  h('span', { className: 'dsb-comfy-handoff-radio', 'aria-hidden': true },
    selected ? h(CheckIcon) : null),
  h('span', { className: 'dsb-comfy-handoff-copy' },
    h('strong', { title }, title),
    detail ? h('small', { title: detail }, detail) : null),
  badge ? h('span', { className: 'dsb-comfy-handoff-badge' }, badge) : null)
}

function WorkflowChoices({ workflows, selectedId, onSelect }) {
  const [query, setQuery] = useState('')
  const visible = useMemo(() => workflows.filter(workflow => matches(
    `${workflow.name} ${workflow.sourcePath}`, query,
  )), [workflows, query])

  return h('section', { className: 'dsb-comfy-handoff-section', 'aria-labelledby': 'comfy-handoff-workflow-title' },
    h('div', { className: 'dsb-comfy-handoff-heading' },
      h('h3', { id: 'comfy-handoff-workflow-title' }, text('Workflow')),
      workflows.length > 1 ? h('span', { className: 'dsb-comfy-handoff-count' }, workflows.length) : null),
    workflows.length > 4 ? h(SearchInput, {
      className: 'dsb-comfy-handoff-search',
      value: query,
      placeholder: text('Choose a workflow by name or path'),
      onChange: setQuery,
    }) : null,
    visible.length > 0
      ? h('div', { className: 'dsb-comfy-handoff-list', role: 'radiogroup', 'aria-labelledby': 'comfy-handoff-workflow-title' },
          visible.map(workflow => h(ChoiceRow, {
            key: workflow.id,
            selected: selectedId === workflow.id,
            title: workflow.name,
            detail: workflow.sourcePath,
            onClick: () => onSelect(workflow.id),
          })))
      : h(EmptyState, { className: 'dsb-comfy-handoff-empty' },
          text(query ? 'No matching workflows.' : 'No published workflows are available to these conversations.')))
}

function DestinationChoices({ destinations, selectedId, query, onQuery, onSelect }) {
  const visible = destinations.filter(destination => matches(
    `${destination.label} ${destinationType(destination)} ${destination.description ?? ''}`, query,
  ))
  return h('section', { className: 'dsb-comfy-handoff-section', 'aria-labelledby': 'comfy-handoff-destination-title' },
    h('div', { className: 'dsb-comfy-handoff-heading' },
      h('h3', { id: 'comfy-handoff-destination-title' }, text('Choose a conversation')),
      h('span', { className: 'dsb-comfy-handoff-count' }, destinations.length)),
    destinations.length > 2 ? h(SearchInput, {
      className: 'dsb-comfy-handoff-search',
      value: query,
      placeholder: text('Search Agent and Bot conversations'),
      onChange: onQuery,
    }) : null,
    visible.length > 0
      ? h('div', { className: 'dsb-comfy-handoff-list dsb-comfy-handoff-destinations', role: 'radiogroup', 'aria-labelledby': 'comfy-handoff-destination-title' },
          visible.map(destination => h(ChoiceRow, {
            key: destination.id,
            selected: selectedId === destination.id,
            title: destination.label,
            detail: destination.description,
            badge: destinationType(destination),
            onClick: () => onSelect(destination.id),
          })))
      : h(EmptyState, { className: 'dsb-comfy-handoff-empty' },
          text(query ? 'No matching conversations.' : 'No Agent or Bot conversation is available for this workflow.')))
}

export function ComfyHandoffDialog({
  open = true,
  leaving = false,
  workflowPath,
  workflows = [],
  destinations = [],
  currentStatus = null,
  loading = false,
  submitting = false,
  error = '',
  onClose,
  onRetry,
  onManage,
  onContinue,
}) {
  const availableWorkflows = useMemo(() => handoffWorkflows(workflows, destinations), [workflows, destinations])
  const [workflowId, setWorkflowId] = useState('')
  const [destinationId, setDestinationId] = useState('')
  const [destinationQuery, setDestinationQuery] = useState('')
  const [request, setRequest] = useState('')

  useEffect(() => {
    if (!open || leaving || currentStatus !== 'ready' || !workflowPath || workflowId) return
    const exactMatch = availableWorkflows.find(workflow => workflow.sourcePath === workflowPath)
    if (!exactMatch) return
    setWorkflowId(exactMatch.id)
  }, [open, leaving, currentStatus, workflowPath, workflowId, availableWorkflows])

  const workflow = availableWorkflows.find(item => item.id === workflowId) ?? null
  const choices = useMemo(() => handoffDestinations(workflow, destinations), [workflow, destinations])
  const destination = choices.find(item => item.id === destinationId) ?? null
  const [statusTitle, statusHint] = stateMessage(currentStatus)
  const canManage = !loading && onManage && (MANAGE_STATES.has(currentStatus) || !availableWorkflows.length)
  const canContinue = Boolean(workflow && destination && !loading && !submitting && !error && typeof onContinue === 'function')

  useEffect(() => {
    if (workflowId && !availableWorkflows.some(item => item.id === workflowId)) {
      setWorkflowId('')
      setDestinationId('')
    }
  }, [availableWorkflows, workflowId])

  useEffect(() => {
    if (destinationId && !choices.some(item => item.id === destinationId)) setDestinationId('')
  }, [choices, destinationId])

  const selectWorkflow = id => {
    setWorkflowId(id)
    setDestinationId('')
    setDestinationQuery('')
  }

  const continueInChat = () => {
    if (!canContinue) return
    onContinue?.({ workflow, destination, request: request.slice(0, 4000).trim() })
  }

  return h(Dialog, {
    open,
    leaving,
    title: text('Send to MoMo'),
    label: text('Send to MoMo'),
    size: 'md',
    portal: true,
    focusTrap: true,
    closeOnBackdrop: !submitting,
    onClose: submitting ? null : onClose,
    className: 'dsb-comfy-handoff-dialog',
    dataAttrs: { 'data-comfy-handoff-dialog': '' },
    footer: h('div', { className: 'dsb-comfy-handoff-footer' },
      h(ComfyButton, { label: 'Cancel', disabled: submitting, onClick: onClose }),
      h(ComfyButton, {
        label: submitting ? 'Opening…' : 'Continue in chat',
        primary: true,
        disabled: !canContinue,
        onClick: continueInChat,
      })),
  },
  h('div', { className: 'dsb-comfy-handoff-body' },
    h(StatusAlert, { error }),
    error && onRetry ? h(ComfyButton, { label: 'Retry', disabled: loading || submitting, onClick: onRetry }) : null,
    !loading && statusTitle ? h('section', { className: 'dsb-comfy-handoff-status', 'aria-live': 'polite' },
      h('strong', null, text(statusTitle)),
      statusHint ? h('p', null, text(statusHint)) : null) : null,
    !loading && !error && !workflowPath ? h('p', { className: 'dsb-comfy-handoff-save-hint' },
      text('Save the canvas in ComfyUI to select it here automatically.')) : null,
    canManage ? h(ComfyButton, { label: 'Manage ComfyUI workflows', disabled: submitting, onClick: onManage }) : null,
    loading ? h('div', { className: 'dsb-comfy-handoff-empty', role: 'status' }, text('Loading…'))
      : availableWorkflows.length
        ? h(WorkflowChoices, { workflows: availableWorkflows, selectedId: workflowId, onSelect: selectWorkflow })
        : h('section', { className: 'dsb-comfy-handoff-section', 'aria-labelledby': 'comfy-handoff-workflow-title' },
            h('h3', { id: 'comfy-handoff-workflow-title' }, text('Workflow')),
            h(EmptyState, { className: 'dsb-comfy-handoff-empty' }, text('No published workflows are available to these conversations.'))),
    workflow
      ? h(Fragment, null,
          h(DestinationChoices, {
            destinations: choices,
            selectedId: destinationId,
            query: destinationQuery,
            onQuery: setDestinationQuery,
            onSelect: setDestinationId,
          }),
          h('section', { className: 'dsb-comfy-handoff-preview' },
            h('label', { className: 'dsb-comfy-handoff-preview-label', htmlFor: 'comfy-handoff-request' }, text('Instructions (optional)')),
            h('textarea', {
              id: 'comfy-handoff-request',
              className: 'bt-bs-input bt-bs-area dsb-comfy-handoff-request',
              'aria-label': text('Instructions (optional)'),
              placeholder: text('Type what you want to do with this workflow.'),
              maxLength: 4000,
              rows: 3,
              value: request,
              disabled: submitting,
              onChange: event => setRequest(event.target.value),
            }),
            h('p', null, text('The message opens as a draft in the chosen conversation. You can edit it, then send it yourself.'))))
      : null))
}
