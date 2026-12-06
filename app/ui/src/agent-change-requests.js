import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon, DiffIcon } from '../../../ds-bot/src/client/icons.js'
import { NativeSelect } from '../../../ds-bot/src/client/ui/controls.js'
import {
  followAgentChangeRequests, forgeDetailsVersion, forgeLineLocation, forgeLineRange, FORGE_DRAFT_LIMIT,
  numberForgeHunk, safeForgeLink,
} from './agent-change-requests-api.js'
import { writeClipboard } from './primitives.js'

export { FORGE_BUNDLE } from './agent-change-requests-api.js'

const SCOPES = [
  ['uncommitted', 'Uncommitted changes'], ['unstaged', 'Unstaged changes'],
  ['staged', 'Staged changes'], ['branch', 'Changes since base'],
]
const VIEWS = [['checks', 'Checks'], ['review', 'Review comments'], ['diff', 'Code differences']]
const STATUS = {
  open: 'Open change request', merged: 'Merged', closed: 'Closed', draft: 'Draft', pending: 'Pending',
  success: 'Passed', failure: 'Failed', neutral: 'Neutral', skipped: 'Skipped', cancelled: 'Cancelled',
  approved: 'Approved', 'changes-requested': 'Changes requested', 'review-required': 'Review required',
}
const DIFF_CHUNK = 200
const closedError = () => new Error(t('The change request connection closed.'))
const status = value => t(Object.hasOwn(STATUS, value) ? STATUS[value] : 'Unknown')
const WORKTREE_BLOCKERS = {
  'not-git': 'Choose a Git workspace before creating a worktree.',
  'outside-writable-root': 'This session cannot write the repository or its Git folder.',
  'read-only': 'This session is read-only.',
}

function action(label, onClick, { disabled = false } = {}) {
  return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick, disabled }, t(label))
}

function external(url, title) {
  const href = safeForgeLink(url)
  return href === null ? title : h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, title)
}

function Message({ children, error = false }) {
  return h('p', { className: error ? 'dsb-forge-error' : 'dsb-forge-note', role: error ? 'alert' : 'status' }, children)
}

function useForgeRead(operation, sessionId, url, headSha, scope, revision, version) {
  const detailKey = JSON.stringify([operation, sessionId, url, headSha, scope])
  const readKey = JSON.stringify([detailKey, revision, version])
  const [request, setRequest] = useState(null)
  const completedReview = useRef(null)
  useEffect(() => {
    if (!operation) return undefined
    const controller = new AbortController()
    const fresh = operation === 'review' && (revision > 0 || (completedReview.current !== null && completedReview.current !== version))
    void call(`workspace-forge-${operation}`, { sessionId, url, headSha, scope, ...(fresh ? { fresh } : {}) }, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        if (operation === 'review') completedReview.current = version
        setRequest({ detailKey, readKey, value })
      })
      .catch(error => {
        if (!controller.signal.aborted) setRequest(current => ({ detailKey, readKey, error,
          value: current?.detailKey === detailKey ? current.value : undefined }))
      })
    return () => controller.abort()
  }, [detailKey, readKey, operation, sessionId, url, headSha, scope, revision, version])
  if (request?.readKey === readKey) return request
  if ((operation === 'checks' || operation === 'review') && request?.detailKey === detailKey && request.value !== undefined) {
    return { value: request.value, refreshing: true }
  }
  return null
}

function useForgeLocalRead(operation, sessionId, selection, revision) {
  const key = JSON.stringify([operation, sessionId, selection, revision])
  const [request, setRequest] = useState(null)
  useEffect(() => {
    if (!operation) return undefined
    const controller = new AbortController()
    const [, id, body] = JSON.parse(key)
    void call(`workspace-forge-${operation}`, { sessionId: id, ...body }, controller.signal).then(
      value => { if (!controller.signal.aborted) setRequest({ key, value }) },
      error => { if (!controller.signal.aborted) setRequest({ key, error }) },
    )
    return () => controller.abort()
  }, [operation, key])
  return request?.key === key ? request : null
}

function DiffLines({ file, onAddToDraft }) {
  const [limit, setLimit] = useState(DIFF_CHUNK)
  const [selection, setSelection] = useState(null)
  const [suggestion, setSuggestion] = useState('')
  const editor = useRef(null)
  const selectionOpen = selection !== null
  useEffect(() => { if (selectionOpen) editor.current?.focus() }, [selectionOpen])
  if (file.binary) return h(Message, null, t('Binary file cannot be previewed as text'))
  if (file.oversized) return h(Message, null, t('File is too large for diff preview'))
  if (!file.hunks?.length) return h(Message, null, t('No line differences'))

  const range = selection && forgeLineRange(selection.first, selection.last)
  const clear = () => { setSelection(null); setSuggestion('') }
  const lineCell = (side, line, hunk) => {
    if (line === null) return h('span', { className: 'dsb-forge-line-num', 'aria-hidden': true })
    if (!onAddToDraft) return h('span', { className: 'dsb-forge-line-num' }, line)
    const at = { hunk, side, line }
    const marked = range?.side === side && selection.first.hunk === hunk && line >= range.startLine && line <= range.endLine
    const choose = (extend) => setSelection(current => {
      const extended = extend && current && forgeLineRange(current.first, at)
      return { first: extended ? current.first : at, last: at }
    })
    return h('button', { type: 'button', className: 'dsb-forge-line-num', 'aria-pressed': Boolean(marked),
      'aria-label': t('Select line {line}', { line: forgeLineLocation({ side, startLine: line }, t) }),
      onClick: event => choose(event.shiftKey),
      onKeyDown: event => {
        if (event.shiftKey && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); choose(true) }
      },
    }, line)
  }
  let remaining = limit
  const blocks = []
  for (const [i, hunk] of file.hunks.entries()) {
    if (remaining <= 0) break
    const lines = numberForgeHunk(hunk, remaining)
    remaining -= lines.length
    const rows = lines.map(({ text, old, next }, index) => h('div', { key: index,
      className: `dsb-forge-code-row dsb-chg-row${text.startsWith('+') ? ' is-add' : text.startsWith('-') ? ' is-del' : ''}`,
    }, lineCell('old', old, i), lineCell('next', next, i), h('span', { className: 'dsb-forge-code-text' }, text)))
    blocks.push(h('div', { key: i },
      h('div', { className: 'dsb-chg-hunk-hdr' }, `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`),
      h('div', { className: 'dsb-forge-code' }, rows)))
  }
  const more = file.hunks.reduce((count, hunk) => count + hunk.lines.length, 0) > limit
  return h('div', { className: 'dsb-forge-detail' },
    onAddToDraft ? h('p', { className: 'dsb-forge-note' }, t('Select a line number. Hold Shift to extend the selection on the same side of one change block.')) : null,
    h('div', { className: 'dsb-forge-code-block' }, blocks,
      more ? action('Show more lines', () => setLimit(value => value + DIFF_CHUNK)) : null),
    range && onAddToDraft ? h('form', { className: 'dsb-forge-detail dsb-forge-suggestion', onSubmit: event => {
      event.preventDefault()
      if (!suggestion.trim()) return
      if (onAddToDraft({ path: range.side === 'old' ? (file.previousPath ?? file.path) : file.path,
        anchor: range, comments: [{ body: suggestion }] }) === false) return
      clear()
    } },
    h('p', { className: 'dsb-forge-note' }, t('Selected lines: {lines}', { lines: forgeLineLocation(range, t) })),
    h('label', { className: 'dsb-forge-field' }, t('Suggestion for the agent'),
      h('textarea', { ref: editor, className: 'bt-input', rows: 3, value: suggestion, maxLength: FORGE_DRAFT_LIMIT,
        onChange: event => setSuggestion(event.target.value) })),
    h('div', { className: 'dsb-forge-controls' }, action('Cancel', clear),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !suggestion.trim() }, t('Add suggestion to draft')))) : null)
}

function Diff({ result, onAddToDraft, onWrite, writePending }) {
  const [path, setPath] = useState(null)
  const files = result.files ?? []
  const selected = files.find(file => file.path === path) ?? files[0]
  return h('div', { className: 'dsb-forge-detail' },
    result.base ? h('p', { className: 'dsb-forge-note' }, t('Compared with {base}', { base: result.base })) : null,
    result.localAhead > 0 ? h('p', { className: 'dsb-forge-note' }, t('Local commits ahead: {count}', { count: result.localAhead })) : null,
    result.omitted > 0 ? h('p', { className: 'dsb-forge-note' }, t('Untracked files omitted: {count}', { count: result.omitted })) : null,
    selected ? h('label', { className: 'dsb-forge-field' }, t('Changed files'),
      h(NativeSelect, { className: 'bt-select', value: selected.path, onChange: event => setPath(event.target.value) },
        files.map(file => h('option', { key: file.path, value: file.path }, `${file.path} (+${file.additions} −${file.deletions})`))))
      : h(Message, null, t('No changed files')),
    selected?.previousPath ? h('p', { className: 'dsb-forge-note' }, t('Renamed from {path}', { path: selected.previousPath })) : null,
    selected && onWrite ? h('div', { className: 'dsb-forge-controls' },
      action(onWrite.kind === 'stage' ? 'Stage selected file' : 'Unstage selected file', () => onWrite.run([selected]), { disabled: writePending }),
      files.length > 1 ? action(onWrite.kind === 'stage' ? 'Stage all files' : 'Unstage all files', () => onWrite.run(files), { disabled: writePending }) : null) : null,
    selected ? h(DiffLines, { key: `${selected.path}:${selected.digest ?? ''}`, file: selected, onAddToDraft }) : null)
}

function Checks({ result }) {
  const checks = result.checks ?? []
  return h('div', { className: 'dsb-forge-detail' },
    checks.length > 0 ? h('ul', { className: 'dsb-forge-list' }, checks.map((check, index) => h('li', { key: index },
      h('span', null, external(check.url, check.name), check.workflow ? h('small', null, check.workflow) : null),
      h('span', { className: 'dsb-forge-status', 'data-status': check.state }, status(check.state)))))
      : h(Message, null, t('No checks reported')),
    result.checksTruncated ? h(Message, null, t('The host reported more checks.')) : null)
}

function ReviewComment({ comment, onAddToDraft, actions, context }) {
  const copy = async () => {
    if (await writeClipboard(comment.body)) actions?.notice?.(t('Copied'))
  }
  return h('div', { className: 'dsb-forge-comment' },
    h('div', { className: 'dsb-forge-row' },
      h('strong', null, external(comment.url, comment.author?.login ?? t('Unknown author'))),
      comment.pending ? h('span', { className: 'dsb-forge-status' }, t('Draft')) : null),
    h('div', { className: 'dsb-forge-comment-body', dir: 'auto' }, comment.body),
    comment.body ? h('div', { className: 'dsb-forge-controls' },
      action('Copy review comment', () => void copy()),
      onAddToDraft ? action('Add comment to draft', () => onAddToDraft({ ...context, comments: [comment] })) : null) : null)
}

function Review({ result, onAddToDraft, actions }) {
  const threads = result.threads ?? []
  return h('div', { className: 'dsb-forge-detail' },
    threads.length ? threads.map(thread => {
      const location = thread.current ?? thread.original
      const anchor = location ? { ...location, side: thread.side === 'L' ? 'old' : thread.side === 'R' ? 'next' : null } : null
      const range = forgeLineLocation(anchor, t)
      const context = { path: thread.path, anchor }
      const comments = thread.comments ?? []
      return h('details', { className: 'dsb-forge-thread', key: thread.id },
        h('summary', { title: thread.path },
          h('span', null, thread.path, range ? `:${range}` : ''), thread.resolved ? h('small', null, t('Resolved')) : null),
        comments.map(comment => h(ReviewComment, { key: comment.id, comment, context, actions, onAddToDraft })),
        onAddToDraft && comments.filter(comment => comment.body?.trim()).length > 1
          ? h('div', { className: 'dsb-forge-comment dsb-forge-controls' },
            action('Add discussion to draft', () => onAddToDraft({ ...context, comments }))) : null)
    }) : h(Message, null, t('No review comments')),
    result.truncated ? h(Message, null, t('The host reported more review threads.')) : null)
}

function ReadResult({ request, onRetry, children }) {
  if (request === null) return h(Message, null, t('Loading…'))
  return [request.value !== undefined ? h('div', { className: 'dsb-forge-detail', key: 'value' }, children(request.value)) : null,
    request.refreshing ? h(Message, { key: 'refreshing' }, t('Refreshing…')) : null,
    request.error ? h('div', { className: 'dsb-forge-detail', key: 'error' },
      h(Message, { error: true }, hostText(request.error.message)), action('Retry', onRetry)) : null]
}

function WorktreeRequestForm({ sessionId, worktree, onCancel, onRequest, busy }) {
  const saved = worktree.request
  const [search, setSearch] = useState('')
  const [from, setFrom] = useState(saved?.from ?? '')
  const [name, setName] = useState(saved?.name ?? '')
  const [branches, setBranches] = useState(null)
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
  return h('form', { className: 'dsb-forge-detail', onSubmit: event => {
    event.preventDefault()
    if (!busy) onRequest({ from: from || null, name: name.trim() || null })
  } },
  h(Message, null, t('The worktree is created when you send the next message in this session.')),
  h('label', { className: 'dsb-forge-field' }, t('Search branches'),
    h('input', { className: 'bt-input', type: 'search', maxLength: 256, value: search, disabled: busy, onChange: event => setSearch(event.target.value) })),
  h('label', { className: 'dsb-forge-field' }, t('Base branch'),
    h(NativeSelect, { className: 'bt-select', value: from, disabled: busy, onChange: event => setFrom(event.target.value) },
      h('option', { value: '' }, t('Current checkout (HEAD)')),
      [...refs].map(([ref, label]) => h('option', { key: ref, value: ref }, label)))),
  result?.error ? h(Message, { error: true }, hostText(result.error.message))
    : !result ? h(Message, null, t('Loading branches…')) : null,
  h('label', { className: 'dsb-forge-field' }, t('New branch name (optional)'),
    h('input', { className: 'bt-input', value: name, maxLength: 255, disabled: busy,
      placeholder: worktree.namePrefix ? `${worktree.namePrefix}…` : undefined, onChange: event => setName(event.target.value) })),
  h('div', { className: 'dsb-forge-controls' },
    action('Cancel', onCancel, { disabled: busy }),
    h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy }, t(saved ? 'Save worktree request' : 'Use a new worktree'))))
}

function WorktreeActions({ state, sessionId, readOnly }) {
  const [formOpen, setFormOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState(null)
  const running = useRef(null)
  useEffect(() => () => running.current?.abort(), [])
  const worktree = state.worktree
  if (!worktree) return null
  const { creation, waiting, failure, missing, restoration } = worktree
  const request = worktree.created ? null : worktree.request
  const editable = worktree.editable && worktree.blocker == null && state.checkout?.state === 'ready'
  const remoteBase = request?.from?.startsWith('refs/remotes/') === true
  const run = async (operation, body) => {
    if (readOnly || running.current) return
    const controller = new AbortController()
    running.current = controller
    setPending(true)
    setProblem(null)
    try {
      await call(`workspace-forge-worktree-${operation}`, { sessionId, ...body }, controller.signal)
      if (!controller.signal.aborted && operation === 'request') setFormOpen(false)
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error)
    } finally {
      running.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }
  const act = (label, operation, body) => action(label, () => void run(operation, body), { disabled: pending })
  const open = () => { setProblem(null); setFormOpen(true) }
  const form = h(WorktreeRequestForm, { sessionId, worktree, busy: pending,
    onCancel: () => { setProblem(null); setFormOpen(false) }, onRequest: body => void run('request', body) })
  return h('div', { className: 'dsb-forge-detail' },
    request && !creation && !waiting ? h(Message, null, t('A new worktree will be created when this session starts.')) : null,
    request?.name && !creation ? h('p', { className: 'dsb-forge-path' }, request.name) : null,
    creation ? h(Message, null, t('Creating worktree: {branch}', { branch: creation.branch })) : null,
    restoration ? h(Message, null, t('Restoring the worktree…')) : null,
    failure?.message ? h(Message, { error: true }, hostText(failure.message)) : null,
    problem ? h(Message, { error: true }, hostText(problem.message)) : null,
    worktree.editable && worktree.blocker ? h(Message, null, t(WORKTREE_BLOCKERS[worktree.blocker] ?? 'This checkout cannot host a new worktree.')) : null,
    readOnly ? null : h('div', { className: 'dsb-forge-detail' },
      editable && !creation ? (formOpen ? form : h('div', { className: 'dsb-forge-controls' },
        action(request ? 'Edit worktree request' : 'Create worktree', open, { disabled: pending }),
        request ? act('Withdraw worktree request', 'cancel') : null,
        waiting === 'creation' ? act('Retry worktree creation', 'retry', { fetch: true }) : null,
        waiting === 'creation' && remoteBase ? act('Retry without fetching', 'retry', { fetch: false }) : null)) : null,
      creation?.held ? act('Stop worktree creation', 'stop') : null,
      missing && !restoration ? h('div', { className: 'dsb-forge-detail' },
        h(Message, null, t('Restoring a worktree does not recover uncommitted changes.')),
        h('div', { className: 'dsb-forge-controls' }, act('Restore worktree', 'restore'), act('Continue in original checkout', 'continue'))) : null))
}

export function AgentLocalCheckout({ state, sessionId, revision, readOnly, onAddToDraft }) {
  const [scope, setScope] = useState(null)
  const [head, setHead] = useState('')
  const [base, setBase] = useState('')
  const [commitFrom, setCommitFrom] = useState('')
  const [commitTo, setCommitTo] = useState('')
  const [retry, setRetry] = useState(0)
  const [writing, setWriting] = useState(false)
  const [writeProblem, setWriteProblem] = useState(null)
  const writeSignal = useRef(null)
  useEffect(() => () => writeSignal.current?.abort(), [])
  const { checkout, worktree } = state
  const ready = checkout?.state === 'ready'
  const localRevision = JSON.stringify([revision, retry, checkout?.checkout?.commit, state.local])
  const headOptions = useForgeLocalRead(ready ? 'local-bases' : null, sessionId, {}, localRevision)
  const baseOptions = useForgeLocalRead(ready && scope === 'branch' && head ? 'local-bases' : null, sessionId, { head }, localRevision)
  const commitOptions = useForgeLocalRead(ready && scope === 'branch' ? 'local-commits' : null, sessionId, { head: head || null, base: base || null }, localRevision)
  const branches = [...(headOptions?.value?.local ?? []), ...(headOptions?.value?.remote ?? [])]
  const selectedHead = branches.find(branch => branch.ref === head)
  const bases = head ? baseOptions : headOptions
  const baseBranches = [...(bases?.value?.local ?? []), ...(bases?.value?.remote ?? [])]
  const commits = commitOptions?.value?.commits ?? []
  const range = useMemo(() => commitFrom && commitTo ? { from: commitFrom, to: commitTo } : null, [commitFrom, commitTo])
  const comparison = useMemo(() => scope === 'branch'
    ? { kind: scope, ...(head ? { head } : {}), base: base || null, commits: range }
    : { kind: scope, ...(head ? { head } : {}) }, [scope, head, base, range])
  const operation = checkout?.state === 'ready' && scope ? 'local-diff' : null
  const request = useForgeRead(operation, sessionId, null, null, comparison, localRevision, null)
  const inspection = checkout?.checkout
  const created = worktree?.created
  const worktreeKind = worktree?.missing ? 'Worktree folder is missing'
    : worktree?.waiting || worktree?.creation ? 'Waiting for worktree'
      : inspection?.linked || created ? 'Linked worktree' : null
  const path = inspection?.root ?? state.directory
  const resetRange = () => { setCommitFrom(''); setCommitTo('') }
  const writeKind = !readOnly && !head && (scope === 'unstaged' || scope === 'staged') ? scope === 'unstaged' ? 'stage' : 'unstage' : null
  const write = async files => {
    if (!writeKind || writeSignal.current) return
    const controller = new AbortController()
    writeSignal.current = controller
    setWriting(true)
    setWriteProblem(null)
    try {
      const selection = writeKind === 'stage'
        ? { kind: 'stage', files: files.map(file => ({ path: file.path, digest: file.digest })) }
        : { kind: 'unstage', paths: [...new Set(files.flatMap(file => [file.previousPath, file.path]).filter(Boolean))] }
      await call('workspace-forge-local-write', { sessionId, directory: state.directory, write: selection }, controller.signal)
      if (!controller.signal.aborted) setRetry(value => value + 1)
    } catch (error) {
      if (!controller.signal.aborted) setWriteProblem(error)
    } finally {
      writeSignal.current = null
      if (!controller.signal.aborted) setWriting(false)
    }
  }
  return h('section', { className: 'dsb-forge-section' },
    h('h3', null, t('Local checkout')),
    path ? h('p', { className: 'dsb-forge-path', title: path }, path) : null,
    checkout?.state === 'pending' ? h(Message, null, t('Inspecting the current folder…')) : null,
    checkout?.state === 'none' ? h(Message, null, t('The current folder is outside a Git checkout.')) : null,
    checkout?.state === 'failed' ? h(Message, { error: true }, hostText(checkout.message)) : null,
    inspection ? h('p', { className: 'dsb-forge-branch' }, inspection.branch ?? t('Detached HEAD'),
      inspection.commit ? h('code', null, inspection.commit) : null) : null,
    worktreeKind ? h(Message, null, t(worktreeKind)) : null,
    created?.path && created.path !== path ? h('p', { className: 'dsb-forge-path', title: created.path }, created.path) : null,
    h(WorktreeActions, { state, sessionId, readOnly }),
    checkout?.state === 'ready' ? h('div', { className: 'dsb-forge-detail' },
      h('label', { className: 'dsb-forge-field' }, t('Read branch or worktree'),
        h(NativeSelect, { className: 'bt-select', value: head, disabled: writing, onChange: event => {
          const chosen = event.target.value
          setHead(chosen); setBase(''); resetRange(); setWriteProblem(null)
          if (chosen && !branches.find(branch => branch.ref === chosen)?.worktree) setScope('branch')
        } }, h('option', { value: '' }, t('Current checkout')),
        branches.map(branch => h('option', { key: branch.ref, value: branch.ref }, `${branch.name}${branch.worktree ? ` · ${t('Linked worktree')}` : ''}`)))),
      headOptions?.error ? h(Message, { error: true }, hostText(headOptions.error.message)) : null,
      head ? h(Message, null, selectedHead?.worktree ? t('Reading another worktree. Staging remains available in its own session.') : t('Reading branch commits without switching the current checkout.')) : null,
      h('label', { className: 'dsb-forge-field' }, t('Local comparison'),
        h(NativeSelect, { className: 'bt-select', value: scope ?? '', disabled: writing, onChange: event => { setScope(event.target.value || null); resetRange(); setWriteProblem(null) } },
          h('option', { value: '' }, t('Choose a local comparison.')),
          SCOPES.map(([value, label]) => h('option', { key: value, value, disabled: Boolean(head && !selectedHead?.worktree && value !== 'branch') }, t(label))))),
      scope === 'branch' ? h('div', { className: 'dsb-forge-detail' },
        h('label', { className: 'dsb-forge-field' }, t('Comparison base'),
          h(NativeSelect, { className: 'bt-select', value: base, disabled: writing, onChange: event => { setBase(event.target.value); resetRange() } },
            h('option', { value: '' }, bases?.value?.automatic?.name ?? t('Automatic fork point')),
            baseBranches.map(branch => h('option', { key: branch.ref, value: branch.ref }, branch.name)))),
        bases?.error ? h(Message, { error: true }, hostText(bases.error.message)) : null,
        commitOptions?.error ? h(Message, { error: true }, hostText(commitOptions.error.message)) : null,
        commits.length ? h('div', { className: 'dsb-forge-detail' },
          h('label', { className: 'dsb-forge-field' }, t('First commit'),
            h(NativeSelect, { className: 'bt-select', value: commitFrom, disabled: writing, onChange: event => {
              const chosen = event.target.value
              setCommitFrom(chosen); setCommitTo(chosen)
            } }, h('option', { value: '' }, t('All commits and working changes')),
            commits.map(commit => h('option', { key: commit.sha, value: commit.sha }, `${commit.sha.slice(0, 8)} · ${commit.title}`)))),
          commitFrom ? h('label', { className: 'dsb-forge-field' }, t('Last commit'),
            h(NativeSelect, { className: 'bt-select', value: commitTo, disabled: writing, onChange: event => setCommitTo(event.target.value) },
              commits.slice(Math.max(0, commits.findIndex(commit => commit.sha === commitFrom))).map(commit => h('option', { key: commit.sha, value: commit.sha }, `${commit.sha.slice(0, 8)} · ${commit.title}`)))) : null,
          commitOptions?.value?.truncated ? h(Message, null, t('Only the most recent commits are listed.')) : null) : null) : null,
      writeProblem ? h('div', { className: 'dsb-forge-detail' }, h(Message, { error: true }, hostText(writeProblem.message)),
        action('Refresh changes', () => { setWriteProblem(null); setRetry(value => value + 1) }, { disabled: writing })) : null,
      operation ? h(ReadResult, { request, onRetry: () => setRetry(value => value + 1) }, result => h(Diff, { key: scope, result,
        onWrite: writeKind ? { kind: writeKind, run: files => void write(files) } : undefined, writePending: writing,
        onAddToDraft: onAddToDraft ? detail => onAddToDraft({ ...detail, sessionId, checkout: head
          ? { ...inspection, branch: selectedHead?.name ?? head, commit: range?.to ?? commitOptions?.value?.headSha ?? null, root: result.worktree ?? inspection?.root }
          : inspection,
          scope: t(SCOPES.find(([id]) => id === scope)[1]), base: result.base }) : undefined,
      })) : null) : null)
}

function ChangeRequestDetails({ sessionId, entry, revision, actions, onAddToDraft }) {
  const [view, setView] = useState(null)
  const [retry, setRetry] = useState(0)
  const snapshot = entry.snapshot
  const url = entry.url
  const headSha = snapshot?.headSha
  const request = useForgeRead(headSha ? view : null, sessionId, url, headSha, null, revision + retry, forgeDetailsVersion(view, entry))
  const failed = entry.update?.failure
  const draftCallback = onAddToDraft ? detail => onAddToDraft({ sessionId, url, headSha, ...detail }) : undefined
  return h('div', { className: 'dsb-forge-detail' },
    h('div', { className: 'dsb-forge-row' },
      h('strong', { className: 'dsb-forge-title' }, external(url, snapshot?.title ?? url)),
      snapshot ? h('span', { className: 'dsb-forge-status', 'data-status': snapshot.state }, status(snapshot.draft ? 'draft' : snapshot.state)) : null),
    snapshot ? h('p', { className: 'dsb-forge-note' }, `${snapshot.headBranch} → ${snapshot.baseBranch}`, ' · ', `+${snapshot.additions} −${snapshot.deletions}`) : null,
    snapshot?.checksRollup && snapshot.checksRollup !== 'none'
      ? h('p', { className: 'dsb-forge-note' }, t('Checks: {status}', { status: status(snapshot.checksRollup) })) : null,
    snapshot?.reviewDecision && snapshot.reviewDecision !== 'none'
      ? h('p', { className: 'dsb-forge-note' }, t('Review: {status}', { status: status(snapshot.reviewDecision) })) : null,
    failed ? h(Message, { error: true }, hostText(failed.message))
      : !headSha ? h(Message, null, t(entry.ref === null ? 'This change request host is unsupported.' : 'Waiting for the host to report status…')) : null,
    headSha ? h('div', { className: 'dsb-forge-controls' }, VIEWS.map(([id, label]) => h('button', {
      key: id, type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': view === id,
      onClick: () => setView(value => value === id ? null : id),
    }, t(label)))) : null,
    headSha && view ? h(ReadResult, { request, onRetry: () => setRetry(value => value + 1) }, result => (
      view === 'checks' ? h(Checks, { result }) : view === 'review'
        ? h(Review, { result, actions, onAddToDraft: draftCallback }) : h(Diff, { result, onAddToDraft: draftCallback }))) : null)
}

function ChangeRequests({ state, sessionId, revision, actions, onAddToDraft, readOnly }) {
  const entries = state.changeRequests ?? []
  const [selected, setSelected] = useState(null)
  const [tracking, setTracking] = useState(false)
  const [url, setUrl] = useState('')
  const [problem, setProblem] = useState(null)
  const [pending, setPending] = useState(false)
  const running = useRef(null)
  useEffect(() => () => running.current?.abort(), [])
  const entry = entries.find(current => current.url === selected) ?? entries[0]
  const { readiness, repository } = state
  const probePending = repository && readiness === null
  const send = async (operation, requestUrl) => {
    if (readOnly || running.current) return
    if (safeForgeLink(requestUrl) === null) { setProblem(new Error(t('A change request URL is required.'))); return }
    const controller = new AbortController()
    running.current = controller
    setProblem(null)
    setPending(true)
    try {
      await call(`workspace-forge-${operation}`, { sessionId, url: requestUrl }, controller.signal)
      if (controller.signal.aborted) return
      if (operation === 'track') { setSelected(requestUrl); setTracking(false); setUrl('') }
      else setSelected(null)
    } catch (error) { if (!controller.signal.aborted) setProblem(error) }
    finally {
      running.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return h('section', { className: 'dsb-forge-section' },
    h('h3', null, t('Change requests')),
    repository ? h('p', { className: 'dsb-forge-path' }, `${repository.host}/${repository.owner}/${repository.name}`) : null,
    readiness?.state === 'unauthenticated' || readiness?.state === 'unavailable' ? h('div', { className: 'dsb-forge-detail' },
      h(Message, null, t(readiness.state === 'unauthenticated' ? 'Sign in to your code host to read checks and reviews.' : 'The code host is unavailable.')),
      readiness.signIn?.command ? h('code', { className: 'dsb-forge-path' }, readiness.signIn.command) : null,
      readiness.message ? h(Message, null, hostText(readiness.message)) : null) : null,
    entries.length > 1 ? h('label', { className: 'dsb-forge-field' }, t('Choose a change request'),
      h(NativeSelect, { className: 'bt-select', value: entry?.url, onChange: event => setSelected(event.target.value) },
        entries.map(row => h('option', { key: row.url, value: row.url }, row.snapshot?.title ?? row.url)))) : null,
    entry ? h(ChangeRequestDetails, { key: `${entry.url}:${entry.snapshot?.headSha ?? ''}`, entry, sessionId, revision, actions, onAddToDraft })
      : h(Message, null, t(probePending ? 'Checking access to the code host…' : 'No change requests are linked to this session.')),
    problem ? h(Message, { error: true }, hostText(problem.message)) : null,
    readOnly ? null : tracking ? h('form', { className: 'dsb-forge-detail', onSubmit: event => { event.preventDefault(); void send('track', url.trim()) } },
      h('label', { className: 'dsb-forge-field' }, t('Change request URL'),
        h('input', { type: 'url', className: 'bt-input', maxLength: 4096, required: true, value: url,
          disabled: pending, onChange: event => setUrl(event.target.value) })),
      h('div', { className: 'dsb-forge-controls' },
        action('Cancel', () => { setTracking(false); setProblem(null) }, { disabled: pending }),
        h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: pending || !url.trim() }, t('Track change request'))))
      : h('div', { className: 'dsb-forge-controls' },
        action('Track a change request', () => { setTracking(true); setProblem(null) }, { disabled: pending }),
        entry ? action('Stop tracking', () => void send('untrack', entry.url), { disabled: pending }) : null))
}

function Panel({ sessionId, actions, onOpenPlugins, onClose, onAddToDraft, readOnly }) {
  const [state, setState] = useState(null)
  const [problem, setProblem] = useState(null)
  const [reconnect, setReconnect] = useState(0)
  const [revision, setRevision] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [draftAdded, setDraftAdded] = useState(0)
  const refreshSignal = useRef(null)
  const saveDraft = readOnly || !onAddToDraft ? undefined : detail => {
    if (onAddToDraft(detail) === false) return false
    setDraftAdded(value => value + 1)
    return true
  }
  useEffect(() => {
    if (draftAdded === 0) return undefined
    const hide = setTimeout(() => setDraftAdded(0), 3500)
    return () => clearTimeout(hide)
  }, [draftAdded])
  useEffect(() => {
    const controller = new AbortController()
    setState(null)
    setProblem(null)
    void followAgentChangeRequests(sessionId, controller.signal, frame => {
      if (!controller.signal.aborted) setState(frame)
    }).then(() => { if (!controller.signal.aborted) setProblem(closedError()) })
      .catch(error => { if (!controller.signal.aborted) setProblem(error) })
    return () => {
      controller.abort()
      refreshSignal.current?.abort()
    }
  }, [sessionId, reconnect])

  const refresh = async () => {
    if (problem || !state) { setReconnect(value => value + 1); return }
    if (refreshSignal.current !== null) return
    const controller = new AbortController()
    refreshSignal.current = controller
    setRefreshing(true)
    try {
      await call('workspace-forge-refresh', { sessionId }, controller.signal)
      if (!controller.signal.aborted) setRevision(value => value + 1)
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error?.code === 'bot/forge-off') setProblem(error)
        else actions?.notice?.(hostText(error.message))
      }
    } finally {
      refreshSignal.current = null
      if (!controller.signal.aborted) setRefreshing(false)
    }
  }

  return h('section', { className: 'dsb-forge', 'aria-label': t('Change requests and worktrees') },
    h('header', { className: 'dsb-forge-header' }, h(DiffIcon), h('h2', null, t('Change requests and worktrees')),
      action('Refresh', () => void refresh(), { disabled: refreshing }),
      onClose ? h('button', { className: 'bt-icon-btn', type: 'button', 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon)) : null),
    h('div', { className: 'dsb-forge-draft-status', role: 'status' }, draftAdded ? h('span', { key: draftAdded }, t('Added to draft')) : null),
    h('div', { className: 'dsb-forge-content' },
      problem?.code === 'bot/forge-off' ? h('div', { className: 'dsb-forge-section' },
        h(Message, null, t('Enable Change requests and worktrees in Plugins.')),
        onOpenPlugins ? action('Open Plugins', onOpenPlugins) : null)
        : problem ? h('div', { className: 'dsb-forge-section' }, h(Message, { error: true }, hostText(problem.message)), action('Retry', () => setReconnect(value => value + 1))) : null,
      !state && !problem ? h('div', { className: 'dsb-forge-section' }, h(Message, null, t('Loading…'))) : null,
      state && !problem ? h(AgentLocalCheckout, { key: state.directory ?? '', state, sessionId, revision, readOnly, onAddToDraft: saveDraft }) : null,
      state && !problem ? h(ChangeRequests, { state, sessionId, revision, actions, readOnly, onAddToDraft: saveDraft }) : null))
}

export function AgentChangeRequestsPanel({ sessionId, visible = true, ...props }) {
  return visible && sessionId ? h(Panel, { key: sessionId, sessionId, ...props }) : null
}
