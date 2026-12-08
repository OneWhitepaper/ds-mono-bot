import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../api.js'
import { hostText } from '../i18n.js'
import { RUN_STATUS, STEP_STATUS } from './model.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'
import { ScriptRepair } from './script-editor.js'
import { WorkflowLearning } from './learning.js'
import { RunEvents } from './run-events.js'

function RunStep({ step, text, script }) {
  const detail = step.detail
  return h('li', { 'data-workflow-state': step.state, className: step.depth ? 'bt-workflow-branch-step' : undefined },
    step.caseHeading ? h('p', { className: 'bt-set-hint' }, text('Branch: {name}', { name: step.caseHeading })) : null,
    h('div', { className: 'bt-workflow-step-head' }, h('span', null, step.label), h('span', { className: 'bt-tag' }, text(STEP_STATUS[step.state] ?? step.state))),
    step.chosen ? h('p', { className: 'bt-set-hint' }, text('Selected branch: {name}', { name: step.chosen })) : null,
    step.error ? h('p', { className: 'bt-error' }, typeof step.error === 'string' ? step.error : step.error.message) : null,
    script && step.output !== undefined ? h('details', null, h('summary', null, text('Step output')), h('pre', { className: 'bt-workflow-output', tabIndex: 0 }, typeof step.output === 'string' ? step.output : JSON.stringify(step.output, null, 2))) : null,
    detail?.check?.says ? h('p', { className: 'bt-set-hint' }, text(detail.check.passed ? 'Check passed: {name}' : 'Check failed: {name}', { name: detail.check.says })) : null,
    Array.isArray(detail?.replies) && detail.replies.length ? h('details', null, h('summary', null, text('Teammate replies')), detail.replies.map((reply, index) =>
      h('p', { key: index, className: reply.ok ? 'bt-set-hint' : 'bt-error' }, h('strong', null, reply.name), ' · ', reply.text))) : null)
}

export function WorkflowRun({ run, readOnly, onChange, turn, onWorkflowChanged, managed = false }) {
  const text = useLocalText()
  const [response, setResponse] = useState('')
  const [verified, setVerified] = useState(false)
  const [pollError, setPollError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const update = useRef(onChange)
  update.current = onChange
  const scope = `${run.sessionId}:${run.id}`
  const request = useWorkflowRequest(scope, readOnly)
  const input = run.requiresInput
  const verification = run.status === 'needs_verification' || input?.type === 'failed' || input?.type === 'verification'
    || (run.status === 'failed' && run.error?.canRetry === true && Boolean(run.error?.step))
  const teammates = input?.type === 'teammates'
  const job = input?.type === 'job'
  const script = run.kind === 'script'
  const stopping = script && run.status === 'cancelled' && run.cleanupPending
  const canContinue = !readOnly && !request.busy && Boolean(run.sessionId)
  useEffect(() => { setResponse(''); setVerified(false) }, [scope, run.status, input?.type, input?.step, input?.label])
  useEffect(() => {
    if (managed || !run.sessionId || (run.status !== 'running' && !(run.status === 'waiting' && job) && !run.cleanupPending)) return undefined
    const controller = new AbortController()
    let timer
    const poll = () => {
      call('workflow-run-status', { sessionId: run.sessionId, runId: run.id }, controller.signal).then(value => {
        if (!controller.signal.aborted) {
          setPollError('')
          update.current(value)
          if (value.status === 'running' || (value.status === 'waiting' && value.requiresInput?.type === 'job') || value.cleanupPending) timer = setTimeout(poll, 1200)
        }
      }, error => {
        if (!controller.signal.aborted && error?.name !== 'AbortError') setPollError(hostText(error.message))
      })
    }
    timer = setTimeout(poll, 1200)
    return () => { clearTimeout(timer); controller.abort() }
  }, [scope, run.status, run.cleanupPending, job, refresh, managed])
  const target = { sessionId: run.sessionId, runId: run.id }
  const check = () => { setPollError(''); void request.run('run-status', target, value => { setRefresh(previous => previous + 1); onChange(value) }, { write: false }) }
  const resume = (action, selected = response) => {
    if (!canContinue || (verification && !verified) || (script && action === 'skip' && !selected.trim())) return
    void request.run('resume', { ...target, ...(input?.askId ? { askId: input.askId } : {}), ...(selected ? { response: selected } : {}), ...(action ? { action, verified: true } : {}) }, value => { setPollError(''); setRefresh(previous => previous + 1); onChange(value) })
  }
  return h('section', { className: 'bt-workflow-run', 'aria-label': text('Run workflow'), 'aria-busy': request.busy },
    h('div', { className: 'bt-workflow-step-head' }, h('h3', null, run.title || text('Run workflow')), h('span', { className: 'bt-tag', role: 'status', 'data-workflow-state': run.status }, text(RUN_STATUS[run.status] ?? run.status))),
    run.kind === 'script' && Number.isInteger(run.revision) ? h('p', { className: 'bt-set-hint' }, text('Revision {number}', { number: run.revision })) : null,
    run.defaults?.length ? h('details', null, h('summary', null, text('Saved defaults used')), h('dl', null, run.defaults.map(one => h('div', { key: one.name }, h('dt', null, one.name), h('dd', { className: 'bt-workflow-output' }, typeof one.value === 'string' ? one.value : JSON.stringify(one.value)))))) : null,
    h('ol', { className: 'bt-workflow-steps', 'aria-label': text('Workflow steps') }, (run.steps ?? []).map(step => h(RunStep, { key: step.id, step, text, script: run.kind === 'script' }))),
    script && run.totalSteps > (run.steps?.length ?? 0) ? h('p', { className: 'bt-set-hint' }, text('Showing {shown} of {total} recorded actions.', { shown: run.steps?.length ?? 0, total: run.totalSteps })) : null,
    run.error ? h('p', { className: 'bt-error', role: 'alert' }, run.error.message) : null,
    (input || verification) && !['done', 'cancelled'].includes(run.status) ? h('div', { className: 'bt-workflow-response' },
      h('h3', null, input?.label || text(verification ? 'Verify before continuing' : job ? 'Waiting for local task' : 'Waiting for input')),
      input?.prompt ? h('p', { className: 'bt-set-hint' }, input.prompt) : null,
      input?.input !== undefined ? h('details', { open: true }, h('summary', null, text('Input context')), h('pre', { className: 'bt-workflow-output', tabIndex: 0, 'aria-label': text('Input context') }, typeof input.input === 'string' ? input.input : JSON.stringify(input.input, null, 2))) : null,
      input?.example ? h('details', null, h('summary', null, text('Saved example')), h('pre', { className: 'bt-workflow-output', tabIndex: 0, 'aria-label': text('Saved example') }, input.example)) : null,
      verification ? h('label', { className: 'bt-workflow-check' }, h('input', { type: 'checkbox', checked: verified, disabled: !canContinue, onChange: event => setVerified(event.target.checked) }), text('I checked whether the step completed')) : null,
      verification ? h('p', { className: 'bt-set-hint' }, text('Check whether the step completed before choosing to continue or retry.')) : null,
      !teammates && !job ? h('label', null, text('Response'), h('textarea', { className: 'bt-input bt-input-area', 'aria-label': text('Response'), value: response, disabled: !canContinue, onChange: event => setResponse(event.target.value) })) : null,
      h('div', { className: 'bt-workflow-actions' },
        verification ? [
          h('button', { key: 'skip', type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canContinue || !verified || (script && !response.trim()), onClick: () => resume('skip') }, text(script ? 'Use verified result' : 'Skip completed step')),
          run.error?.canRetry !== false ? h('button', { key: 'retry', type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canContinue || !verified, onClick: () => resume('retry') }, text('Retry failed step')) : null,
        ] : job ? null : teammates ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canContinue, onClick: () => resume(undefined, 'back') }, text('Continue run')) : input?.cases?.length ? input.cases.map(entry => {
          const value = typeof entry === 'string' ? entry : entry.value ?? entry.name
          return h('button', { key: value, type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canContinue, onClick: () => resume(undefined, value) }, typeof entry === 'string' ? entry : entry.label ?? value)
        }) : h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canContinue || !response.trim(), onClick: () => resume() }, text('Continue run')))) : null,
    run.output !== undefined ? h('details', null, h('summary', null, text('Run output')), h('pre', { className: 'bt-workflow-output' }, typeof run.output === 'string' ? run.output : JSON.stringify(run.output, null, 2))) : null,
    script ? h(RunEvents, { key: `${scope}:events`, run }) : null,
    stopping ? h('div', { className: 'bt-workflow-response' },
      h('p', { className: 'bt-set-hint' }, text('Verify that the previous tasks have stopped before starting another run.')),
      h('label', { className: 'bt-workflow-check' }, h('input', { type: 'checkbox', checked: verified, disabled: !canContinue, onChange: event => setVerified(event.target.checked) }), text('I verified that the tasks have stopped')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canContinue || !verified, onClick: () => {
        if (canContinue && verified) void request.run('cancel', { ...target, verified: true }, onChange)
      } }, text('Confirm stopped'))) : null,
    request.error || pollError ? h('p', { className: 'bt-error', role: 'alert' }, request.error || pollError) : null,
    run.kind === 'script'
      ? ['failed', 'needs_verification'].includes(run.status) && run.workflowId ? h(ScriptRepair, { key: scope, run, readOnly, onChanged: onWorkflowChanged }) : null
      : h(WorkflowLearning, { key: scope, run, turn, readOnly, onChanged: onWorkflowChanged }),
    h('div', { className: 'bt-workflow-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: request.busy || !run.sessionId, onClick: check }, text('Check run status')),
      ['running', 'waiting', 'needs_verification'].includes(run.status) || (run.cleanupPending && ['done', 'failed'].includes(run.status)) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: !canContinue, onClick: () => { if (canContinue) void request.run('cancel', target, onChange) } }, text(['done', 'failed'].includes(run.status) ? 'Stop remaining tasks' : 'Cancel run')) : null))
}
