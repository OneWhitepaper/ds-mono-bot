import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon, CloseIcon, FolderIcon, PlusIcon, StackIcon } from '../../../ds-bot/src/client/icons.js'
import { SelectMenu } from '../../../ds-bot/src/client/ui/controls.js'
import { dialogSurfaceProps } from '../../../ds-bot/src/client/ui/dialog.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { useForgeStatus } from './agent-forge-state.js'

const WORKTREE_BLOCKERS = {
  'not-git': 'Choose a Git workspace before creating a worktree.',
  'outside-writable-root': 'This session cannot write the repository or its Git folder.',
  'read-only': 'This session is read-only.',
}

function action(label, onClick, { disabled = false, icon } = {}) {
  return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick, disabled }, icon ? h(icon) : null, t(label))
}

function Message({ children, error = false }) {
  return h('p', {
    className: error ? 'dsb-worktree-error' : 'dsb-worktree-note',
    role: error ? 'alert' : 'status',
  }, children)
}

function WorktreeRequestForm({ sessionId, worktree, onCancel, onRequest, busy }) {
  const [search, setSearch] = useState('')
  const [from, setFrom] = useState(worktree.request?.from ?? '')
  const [name, setName] = useState(worktree.request?.name ?? '')
  const [branches, setBranches] = useState(null)
  const searchInput = useRef(null)
  useLayoutEffect(() => { searchInput.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void call('workspace-forge-worktree-bases', { sessionId, query: search.trim() }, controller.signal).then(
        value => { if (!controller.signal.aborted) setBranches({ search, value }) },
        error => { if (!controller.signal.aborted) setBranches({ search, error }) },
      )
    }, search === '' ? 0 : 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [sessionId, search])
  const result = branches?.search === search ? branches : null
  const list = result?.value
  const candidates = list ? [list.current, ...list.defaults, ...list.local, ...list.remotes.flatMap(remote => remote.branches)] : []
  const refs = new Map(candidates.filter(Boolean).map(value => [value.ref, value.name]))
  if (from && !refs.has(from)) refs.set(from, from.replace(/^refs\/(?:heads|remotes)\//, ''))
  const baseChoices = [{ value: '', label: t('Current checkout (HEAD)') }, ...Array.from(refs, ([value, label]) => ({ value, label }))]
  return h('form', { className: 'dsb-worktree-form', onSubmit: event => {
    event.preventDefault()
    if (!busy) onRequest({ from: from || null, name: name.trim() || null })
  } },
  h('p', { className: 'dsb-worktree-note' }, t('The worktree is created when you send the next message in this session.')),
  h('label', { className: 'dsb-worktree-field' }, t('Search branches'),
    h('input', { ref: searchInput, className: 'bt-input', type: 'search', maxLength: 256, value: search, disabled: busy, onChange: event => setSearch(event.target.value) })),
  h('div', { className: 'dsb-worktree-fields' },
    h('div', { className: 'dsb-worktree-field' }, h('span', null, t('Base branch')),
      h(SelectMenu, { label: t('Base branch'), value: from, options: baseChoices, disabled: busy, onChange: setFrom })),
    h('label', { className: 'dsb-worktree-field' }, t('New branch name (optional)'),
      h('input', { className: 'bt-input', value: name, maxLength: 255, disabled: busy,
        placeholder: worktree.namePrefix ? `${worktree.namePrefix}…` : undefined, onChange: event => setName(event.target.value) }))),
  result?.error ? h(Message, { error: true }, hostText(result.error.message))
    : !result ? h(Message, null, t('Loading branches…')) : null,
  h('div', { className: 'dsb-worktree-actions', 'data-align': 'end' },
    action('Cancel', onCancel, { disabled: busy }),
    h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy }, t('Save worktree request'))))
}

function useWorktreeWrite(sessionId, readOnly, onSaved) {
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState(null)
  const running = useRef(null)
  useEffect(() => () => running.current?.abort(), [])
  const run = async (operation, body) => {
    if (readOnly || running.current) return
    const controller = new AbortController()
    running.current = controller
    setPending(true)
    setProblem(null)
    try {
      await call(`workspace-forge-worktree-${operation}`, { sessionId, ...body }, controller.signal)
      if (!controller.signal.aborted && operation === 'request') onSaved()
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error)
    } finally {
      running.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return { pending, problem, setProblem, run }
}

function WorktreeActions({ state, sessionId, readOnly, formOpen, setFormOpen, mutation }) {
  const createButton = useRef(null)
  const { checkout, worktree } = state
  if (checkout?.state === 'pending') return h(Message, null, t('Inspecting the current folder…'))
  if (checkout?.state === 'failed') return h(Message, { error: true }, hostText(checkout.message))
  if (checkout?.state === 'none') return h(Message, null, t('The current folder is outside a Git checkout.'))
  if (!worktree) return null
  const { pending, problem, setProblem, run } = mutation
  const { creation, waiting, failure, missing, restoration, blocker } = worktree
  const request = worktree.created ? null : worktree.request
  const ready = checkout?.state === 'ready'
  const editable = worktree.editable && blocker == null && ready
  const remoteBase = request?.from?.startsWith('refs/remotes/') === true

  const act = (label, operation, body) => action(label, () => void run(operation, body), { disabled: pending })
  const form = h(WorktreeRequestForm, { sessionId, worktree, busy: pending,
    onCancel: () => {
      setProblem(null)
      setFormOpen(false)
      requestAnimationFrame(() => createButton.current?.focus({ preventScroll: true }))
    }, onRequest: body => void run('request', body) })
  const worktreeOffer = request ? 'Edit worktree request' : 'Use a new worktree'
  return h('div', { className: 'dsb-worktree-detail' },
    request && !creation && !waiting && !formOpen ? h('div', { className: 'dsb-worktree-location' },
      h(StackIcon),
      h('div', null, h('strong', null, request.name || t('Worktree')),
        request.from ? h('code', null, request.from.replace(/^refs\/(?:heads|remotes)\//, '')) : null,
        h('p', { className: 'dsb-worktree-note' }, t('The worktree is created when you send the next message in this session.'))),
      h('span', { className: 'dsb-worktree-badge' }, t('Pending'))) : null,
    creation ? h(Message, null, t('Creating worktree: {branch}', { branch: creation.branch })) : null,
    waiting && !creation ? h(Message, null, t('Waiting for worktree')) : null,
    restoration ? h(Message, null, t('Restoring the worktree…')) : null,
    missing && !restoration ? h(Message, null, t('Worktree folder is missing')) : null,
    failure?.message ? h(Message, { error: true }, hostText(failure.message)) : null,
    problem ? h(Message, { error: true }, hostText(problem.message)) : null,
    worktree.editable && blocker ? h(Message, null, t(WORKTREE_BLOCKERS[blocker] ?? 'This checkout cannot host a new worktree.')) : null,
    !readOnly && !worktree.editable && !worktree.created && ready && !creation && !waiting
      ? h(Message, null, t('Choose a worktree before sending the first message in a new session.')) : null,
    !readOnly && editable && !creation ? (formOpen ? form : h('div', { className: 'dsb-worktree-actions' },
      h('button', { type: 'button', ref: createButton, className: 'bt-soft bt-soft-sm', disabled: pending,
        onClick: () => { setProblem(null); setFormOpen(true) } }, request ? null : h(PlusIcon), t(worktreeOffer)),
      request ? act('Withdraw worktree request', 'cancel') : null,
      waiting === 'creation' ? act('Retry worktree creation', 'retry', { fetch: true }) : null,
      waiting === 'creation' && remoteBase ? act('Retry without fetching', 'retry', { fetch: false }) : null)) : null,
    !readOnly && creation?.held ? act('Stop worktree creation', 'stop') : null,
    !readOnly && missing && !restoration ? h('div', { className: 'dsb-worktree-detail' },
      h(Message, null, t('Restoring a worktree does not recover uncommitted changes.')),
      h('div', { className: 'dsb-worktree-actions' }, act('Restore worktree', 'restore'), act('Continue in original checkout', 'continue'))) : null)
}

export function AgentWorktreePicker({ sessionId, workspaceDir, readOnly, onSaved }) {
  const { state, error, reconnect } = useForgeStatus(sessionId)
  const [formOpen, setFormOpen] = useState(false)
  const closeButton = useRef(null)
  const id = useId()
  const popover = useAnchoredMenu(350, 'left')
  const open = useRef(false)
  open.current = popover.isOpen
  const mutation = useWorktreeWrite(sessionId, readOnly, () => {
    setFormOpen(false)
    if (open.current) {
      popover.close()
      onSaved?.()
    }
  })
  useLayoutEffect(() => {
    if (popover.isOpen) closeButton.current?.focus({ preventScroll: true })
  }, [popover.isOpen])

  const checkout = state?.checkout?.checkout
  const worktree = state?.worktree
  const isWorktree = Boolean(worktree?.created || checkout?.linked)
  const directory = state?.directory || workspaceDir
  const branch = checkout ? checkout.branch ?? t('Detached HEAD') : null
  const name = directory.split(/[\\/]/).filter(Boolean).at(-1) || directory
  const layout = isWorktree ? 'Worktree' : 'Local'
  const mark = isWorktree ? StackIcon : FolderIcon
  const worktreeStatus = worktree?.creation || worktree?.waiting ? 'Waiting for worktree'
    : worktree?.missing ? 'Worktree folder is missing'
      : worktree?.request && !worktree?.created ? 'Worktree pending' : null
  const close = () => {
    popover.close()
    popover.button.current?.focus({ preventScroll: true })
  }
  const toggle = () => {
    if (popover.isOpen) { close(); return }
    if (error?.code === 'bot/forge-off') reconnect()
    if (!mutation.pending) {
      mutation.setProblem(null)
      setFormOpen(false)
    }
    popover.open()
  }
  return h('div', { className: 'dsb-composer-workspace dsb-worktree-picker' },
    h('button', { type: 'button', ref: popover.button, className: 'dsb-worktree-trigger', title: directory,
      'aria-haspopup': 'dialog', 'aria-expanded': popover.isOpen,
      'aria-controls': popover.isOpen ? id : undefined, onClick: toggle },
    h(mark), h('span', null, t(layout), ' · ', name), h(ChevronDownIcon)),
    branch ? h('code', { className: 'dsb-worktree-branch', title: branch }, branch) : null,
    worktreeStatus ? h('span', { className: 'dsb-worktree-badge', role: 'status' }, t(worktreeStatus)) : null,
    h(PopoverMenu, { id, menuRef: popover.menu, place: popover.shownPlace, leaving: popover.leaving, ...dialogSurfaceProps(false),
      className: 'dsb-worktree-popover', label: t('Current working directory') },
    h('div', { className: 'dsb-worktree-detail', inert: popover.leaving || undefined },
      h('header', { className: 'dsb-worktree-head' },
        h('h2', null, t('Current working directory')),
        h('button', { type: 'button', ref: closeButton, className: 'bt-icon-btn', title: t('Close'), 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'dsb-worktree-location' },
        h(mark),
        h('div', null, h('strong', null, t(isWorktree ? 'Worktree' : checkout ? 'Local checkout' : 'Working directory')),
          h('code', { title: directory }, directory)),
        worktree?.missing ? null : h('span', { className: 'dsb-worktree-badge' }, t('In use'))),
      error?.code === 'bot/forge-off' ? h(Message, null, t('Enable Change requests and worktrees in Plugins.'))
        : error ? h('div', { className: 'dsb-worktree-detail' },
          h(Message, { error: true }, hostText(error.message)), action('Retry', reconnect))
          : !state ? h(Message, null, t('Loading…')) : null,
      state && !error ? h(WorktreeActions, { state, sessionId, readOnly, formOpen, setFormOpen, mutation }) : null)))
}
