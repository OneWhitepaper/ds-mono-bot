import { createElement as h, useEffect, useRef, useState } from 'react'
import { ArrowUpIcon, CheckIcon, CloseIcon, PlusIcon, RefreshIcon, StopIcon } from '../../../ds-bot/src/client/icons.js'
import { ActionCard } from '../../../ds-bot/src/client/ui/card.js'
import { EmptyState, SelectMenu, StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyAgentText as text } from './comfyui-agent-copy.js'

const MESSAGE_LIMIT = 2000
const HISTORY_LIMIT = 8
const CANVAS_ERRORS = {
  stale: 'The canvas changed. Ask for an updated proposal.',
  unavailable: 'Open a workflow in ComfyUI and try again.',
  unsupported: 'This editor could not safely apply parameter changes.',
  invalid: 'Could not apply these changes.',
  autoQueue: 'Turn off ComfyUI automatic running before applying canvas changes.',
}

function errorText(problem, fallback) {
  const code = problem?.code ?? problem?.error
  return text(Object.hasOwn(CANVAS_ERRORS, code) ? CANVAS_ERRORS[code] : problem?.message || fallback)
}

function formatValue(value) {
  if (value === '' || value == null) return text('No value')
  if (typeof value === 'boolean') return text(value ? 'On' : 'Off')
  return String(value)
}

function previewChange(canvas, change) {
  const node = canvas.nodes.find(item => item.id === change.nodeId)
  const widget = node?.widgets.find(item => item.name === change.widget)
  return {
    change, label: node?.title || node?.type || text('Node {id}', { id: change.nodeId }),
    parameter: widget?.label || change.widget, previous: widget?.value,
  }
}

function ChangeProposal({ proposal, busy, readOnly, onToggle, onDismiss, onApply }) {
  const { canvas, changes, selected } = proposal
  return h(ActionCard, {
    className: 'dsb-comfy-agent-proposal',
    title: text('Proposed changes'),
    detail: text('Select changes to apply to {name}.', { name: canvas.name }),
    busy,
    buttons: [
      { label: text('Keep discussing'), onClick: onDismiss, disabled: busy },
      { label: text(busy ? 'Applying…' : 'Apply changes'), onClick: onApply,
        disabled: readOnly || busy || selected.length === 0, variant: 'primary' },
    ],
  }, h('div', { className: 'bt-q-list dsb-comfy-agent-changes' },
    changes.map(({ change, label, parameter, previous }, index) => h('button', {
      key: JSON.stringify([change.nodeId, change.widget]),
      type: 'button',
      className: 'bt-q-opt',
      'aria-pressed': selected.includes(index),
      disabled: busy || readOnly,
      onClick: () => onToggle(index),
    },
    h('span', { className: 'dsb-comfy-agent-check', 'aria-hidden': true }, selected.includes(index) ? h(CheckIcon) : null),
    h('span', { className: 'bt-q-body' },
      h('span', { className: 'bt-q-label' }, label, ' · ', parameter),
      h('span', { className: 'bt-q-desc dsb-comfy-agent-values' },
        h('s', null, formatValue(previous)), h('span', { 'aria-hidden': true }, ' → '), h('strong', null, formatValue(change.value))))))))
}

function requireCanvas(canvas) {
  if (!canvas?.revision || !canvas.tabId || !Array.isArray(canvas.nodes)) {
    throw new Error(errorText(canvas, 'Open a workflow in ComfyUI and try again.'))
  }
  return canvas
}

export function ComfyAgentPanel({ open, readCanvas, sendMessage, applyChanges, onClose, readOnly = false, loadTargets }) {
  const [canvas, setCanvas] = useState(null)
  const [reading, setReading] = useState(false)
  const [bots, setBots] = useState([])
  const [botId, setBotId] = useState('')
  const [draft, setDraft] = useState('')
  const [chatsByTab, setChatsByTab] = useState({})
  const [pending, setPending] = useState('')
  const [proposal, setProposal] = useState(null)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const request = useRef(null)
  const applyRequest = useRef(null)
  const field = useRef(null)
  const scroll = useRef(null)
  const readCanvasRef = useRef(readCanvas)
  const loadTargetsRef = useRef(loadTargets)
  readCanvasRef.current = readCanvas
  loadTargetsRef.current = loadTargets

  useEffect(() => () => {
    request.current?.abort()
    request.current = null
    applyRequest.current = null
  }, [])

  useEffect(() => {
    if (!open) return undefined
    let live = true
    setReading(true)
    void Promise.resolve().then(() => readCanvasRef.current()).then(requireCanvas).then(next => {
      if (!live) return
      setCanvas(next)
      setProposal(current => current?.canvas.revision === next.revision ? current : null)
    }, () => {
      if (live) setCanvas(null)
    }).finally(() => {
      if (live) setReading(false)
    })
    return () => { live = false }
  }, [open, refresh])

  useEffect(() => {
    if (!open || !loadTargets) return undefined
    let live = true
    void Promise.resolve().then(() => loadTargetsRef.current()).then(value => {
      if (!live) return
      const next = value?.bots ?? []
      setBots(next)
      setBotId(current => next.some(bot => bot.id === current) ? current : '')
    }, () => {})
    return () => { live = false }
  }, [open, Boolean(loadTargets)])

  useEffect(() => {
    if (open && !readOnly) field.current?.focus()
  }, [open, readOnly])

  const turns = canvas?.tabId ? chatsByTab[canvas.tabId] ?? [] : []
  const currentProposal = proposal && proposal.canvas.tabId === canvas?.tabId && proposal.canvas.revision === canvas?.revision ? proposal : null
  useEffect(() => {
    if (open && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [open, chatsByTab, canvas?.tabId, pending, proposal, error, notice])

  function newChat() {
    if (canvas?.tabId) setChatsByTab(current => ({ ...current, [canvas.tabId]: [] }))
    setDraft('')
    setError('')
    setNotice('')
    setProposal(null)
    field.current?.focus()
  }

  async function send() {
    const message = draft.trim()
    if (!message || readOnly || request.current || applyRequest.current || reading) return
    const controller = new AbortController()
    request.current = controller
    setPending(message)
    setDraft('')
    setError('')
    setNotice('')
    try {
      const current = requireCanvas(await readCanvas())
      if (request.current !== controller) return
      setCanvas(current)
      const history = chatsByTab[current.tabId] ?? []
      setProposal(null)
      const result = await sendMessage({ canvas: current, message, signal: controller.signal, botId: botId || undefined,
        history: history.slice(-HISTORY_LIMIT).map(turn => ({ role: turn.role, text: turn.text.slice(0, MESSAGE_LIMIT) })),
      })
      if (request.current !== controller) return
      if (typeof result?.reply !== 'string' || !result.reply.trim()) throw new Error(text('Could not get a response. Try again.'))
      setChatsByTab(currentChats => ({
        ...currentChats,
        [current.tabId]: [...history, { role: 'user', text: message }, { role: 'assistant', text: result.reply }],
      }))
      if (result.changes?.length) {
        setProposal({ canvas: current, changes: result.changes.map(change => previewChange(current, change)),
          selected: result.changes.map((_, index) => index) })
      }
    } catch (problem) {
      if (request.current !== controller) return
      setDraft(value => value || message)
      setError(errorText(problem, 'Could not get a response. Try again.'))
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending('')
      }
    }
  }

  function stop() {
    request.current?.abort()
    request.current = null
    setDraft(value => value || pending)
    setPending('')
    setNotice(text('Response stopped.'))
    field.current?.focus()
  }

  async function apply() {
    if (!proposal?.selected.length || readOnly || request.current || applyRequest.current) return
    const changes = proposal.changes.flatMap(({ change }, index) => proposal.selected.includes(index) ? [change] : [])
    const operation = {}
    applyRequest.current = operation
    setApplying(true)
    setError('')
    setNotice('')
    try {
      const current = requireCanvas(await readCanvas())
      if (applyRequest.current !== operation) return
      setCanvas(current)
      if (current.tabId !== proposal.canvas.tabId || current.revision !== proposal.canvas.revision) {
        setProposal(null)
        setError(text('The canvas changed. Ask for an updated proposal.'))
        return
      }
      const result = await applyChanges({ revision: current.revision, changes })
      if (applyRequest.current !== operation) return
      if (result?.error) {
        if (result.error === 'stale') setProposal(null)
        setError(errorText(result, 'Could not apply these changes.'))
        return
      }
      if (!result?.applied) throw new Error(text('Could not apply these changes.'))
      setProposal(null)
      const update = text('Changes applied. Save in ComfyUI to keep them.')
      setNotice(update)
      setChatsByTab(currentChats => ({
        ...currentChats,
        [current.tabId]: [...(currentChats[current.tabId] ?? []), { role: 'assistant', text: update }],
      }))
    } catch (problem) {
      if (applyRequest.current === operation) {
        if (problem.code === 'stale') setProposal(null)
        setError(errorText(problem, 'Could not apply these changes.'))
      }
    } finally {
      if (applyRequest.current === operation) {
        applyRequest.current = null
        setApplying(false)
      }
    }
  }

  function toggleChange(index) {
    setProposal(current => current && { ...current, selected: current.selected.includes(index)
      ? current.selected.filter(value => value !== index) : [...current.selected, index] })
  }

  const busy = Boolean(pending || applying)
  const workflowName = canvas?.name || text('Current workflow')
  const refreshCanvas = () => { setError(''); setNotice(''); setRefresh(version => version + 1) }
  const agentOptions = [{ value: '', label: text('MoMo Agent') }, ...bots.map(bot => ({
    value: bot.id, label: text('Use {name} model', { name: bot.name }), title: bot.name,
  }))]
  const canSend = !readOnly && !busy && !reading && Boolean(canvas && draft.trim())

  return h('aside', { className: 'dsb-comfy-agent', id: 'momo-comfy-agent-panel', hidden: !open,
    'aria-labelledby': 'momo-comfy-agent-heading', 'data-comfy-agent-panel': '' },
  h('header', { className: 'dsb-comfy-agent-head' },
    h('h2', { id: 'momo-comfy-agent-heading' }, text('Workflow agent')),
    h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': text('New workflow chat'),
      title: text('New workflow chat'), disabled: busy || !(turns.length || draft || proposal), onClick: newChat }, h(PlusIcon)),
    h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': text('Close workflow agent'),
      title: text('Close workflow agent'), onClick: onClose }, h(CloseIcon))),
  h('div', { className: 'dsb-comfy-agent-workflow' },
    h('span', { 'aria-live': 'polite' },
      h('small', null, text('Current workflow')),
      h('strong', { title: canvas?.name }, reading ? text('Reading the canvas…') : canvas ? workflowName : text('Workflow unavailable'))),
    h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': text('Read current workflow again'),
      title: text('Read current workflow again'), disabled: reading || busy, onClick: refreshCanvas }, h(RefreshIcon))),
  h('div', { className: 'dsb-comfy-agent-scroll', ref: scroll },
    h('div', { className: 'dsb-comfy-agent-messages', role: 'log', 'aria-label': text('Workflow agent') },
      !turns.length && !pending ? h(EmptyState, { className: 'dsb-comfy-agent-empty' },
        text(canvas || reading ? 'Ask about this workflow or describe the parameters you want to change.' : 'Open a workflow in ComfyUI and try again.')) : null,
      turns.map((turn, index) => h('p', { key: index, className: 'dsb-comfy-agent-message', 'data-role': turn.role }, turn.text)),
      pending ? h('p', { className: 'dsb-comfy-agent-message', 'data-role': 'user' }, pending) : null),
    pending ? h('p', { className: 'dsb-comfy-agent-progress', role: 'status' },
      h('span', { className: 'bt-loading-spin', 'aria-hidden': true }), text('Thinking…')) : null,
    currentProposal ? h(ChangeProposal, { proposal: currentProposal, busy: applying, readOnly: readOnly || Boolean(pending),
      onToggle: toggleChange, onDismiss: () => setProposal(null), onApply: () => void apply() }) : null,
    h(StatusAlert, { error: readOnly ? text('This MoMo workspace is currently read-only.') : error, notice })),
  h('form', { className: 'dsb-comfy-agent-composer', onSubmit: event => { event.preventDefault(); void send() } },
    h('textarea', {
      ref: field,
      className: 'bt-bs-input bt-bs-area dsb-comfy-agent-input',
      value: draft,
      rows: 3,
      'aria-label': text('Message to the workflow agent'),
      placeholder: text('Ask about or edit the workflow…'),
      maxLength: MESSAGE_LIMIT,
      disabled: readOnly,
      onInput: event => setDraft(event.currentTarget.value),
      onKeyDown: event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing || event.keyCode === 229) return
        event.preventDefault()
        void send()
      },
    }),
    h('div', { className: 'dsb-comfy-agent-composer-foot' },
      bots.length ? h(SelectMenu, { options: agentOptions, value: botId, onChange: setBotId, variant: 'compact',
        'aria-label': text('Workflow assistant'), disabled: readOnly || busy, menuClassName: 'dsb-comfy-agent-menu' }) : h('span', null, text('MoMo Agent')),
      pending
        ? h('button', { type: 'button', className: 'bt-send', 'aria-label': text('Stop response'), title: text('Stop response'),
            onClick: stop }, h(StopIcon))
        : h('button', { type: 'submit', className: 'bt-send', 'aria-label': text('Send message'), title: text('Send message'),
            disabled: !canSend }, h(ArrowUpIcon)))))
}
