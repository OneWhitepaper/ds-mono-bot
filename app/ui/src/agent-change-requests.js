import { createElement as h, useEffect, useId, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon, FileIcon, FolderIcon, PlusIcon } from '../../../ds-bot/src/client/icons.js'
import { Segmented, SelectMenu } from '../../../ds-bot/src/client/ui/controls.js'
import {
  forgeDetailsVersion, forgeLineLocation, forgeLineRange, FORGE_DRAFT_LIMIT,
  numberForgeHunk, safeForgeLink,
} from './agent-change-requests-api.js'
import { writeClipboard } from './primitives.js'
import { refreshForge, useForgeStatus } from './agent-forge-state.js'

export { FORGE_BUNDLE } from './agent-change-requests-api.js'

const SCOPES = [
  ['uncommitted', 'Uncommitted changes'], ['unstaged', 'Unstaged changes'],
  ['staged', 'Staged changes'], ['branch', 'Changes since base'],
]
const STATUS = {
  open: 'Open change request', merged: 'Merged', closed: 'Closed', draft: 'Draft', pending: 'Pending',
  success: 'Passed', failure: 'Failed', neutral: 'Neutral', skipped: 'Skipped', cancelled: 'Cancelled',
  approved: 'Approved', 'changes-requested': 'Changes requested', 'review-required': 'Review required',
}
const DIFF_CHUNK = 200
const status = value => t(Object.hasOwn(STATUS, value) ? STATUS[value] : 'Unknown')
function action(label, onClick, { disabled = false, icon, ariaLabel } = {}) {
  return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-label': ariaLabel, onClick, disabled }, icon, t(label))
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
  if (operation && request?.detailKey === detailKey && request.value !== undefined) {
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

function Suggestion({ file, range, onAddToDraft, onCancel, pending }) {
  const [suggestion, setSuggestion] = useState('')
  const editor = useRef(null)
  useEffect(() => { editor.current?.focus() }, [])
  return h('form', {
    className: 'dsb-forge-suggestion', onSubmit: event => {
      event.preventDefault()
      if (pending || !suggestion.trim()) return
      const path = range.side === 'old' ? file.previousPath ?? file.path : file.path
      if (onAddToDraft({ path, anchor: range, comments: [{ body: suggestion }] }) !== false) onCancel(false)
    },
    onKeyDown: event => {
      if (event.key === 'Escape') { event.stopPropagation(); onCancel() }
    },
  },
  h('label', { className: 'dsb-forge-field' },
    t('Suggestion for the agent'), ' · ', forgeLineLocation(range, t),
    h('textarea', { ref: editor, className: 'bt-input bt-input-area', rows: 2, value: suggestion,
      maxLength: FORGE_DRAFT_LIMIT, onChange: event => setSuggestion(event.target.value) })),
  h('div', { className: 'dsb-forge-controls' }, action('Cancel', () => onCancel()),
    h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: pending || !suggestion.trim() }, t('Add suggestion to draft'))))
}

function ForgeLineNumber({ line, side, hunk, range, selection, onSelect }) {
  if (line === null || !onSelect) {
    return h('span', { className: 'dsb-forge-line-num', 'aria-hidden': line === null || undefined }, line)
  }
  const at = { hunk, side, line }
  const marked = range?.side === side && selection.first.hunk === hunk && line >= range.startLine && line <= range.endLine
  const choose = event => onSelect(at, event.shiftKey, event.currentTarget)
  return h('button', {
    type: 'button', className: 'dsb-forge-line-num', 'aria-pressed': Boolean(marked),
    'aria-label': t('Select line {line}', { line: forgeLineLocation({ side, startLine: line }, t) }),
    onClick: choose,
    onKeyDown: event => {
      if (event.shiftKey && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); choose(event) }
    },
  }, h('span', null, line), h(PlusIcon))
}

function DiffLines({ file, onAddToDraft, draftPending }) {
  const [limit, setLimit] = useState(DIFF_CHUNK)
  const [selection, setSelection] = useState(null)
  const lineTrigger = useRef(null)
  if (file.binary) return h(Message, null, t('Binary file cannot be previewed as text'))
  if (file.oversized) return h(Message, null, t('File is too large for diff preview'))
  if (!file.hunks?.length) return h(Message, null, t('No line differences'))

  const range = selection && forgeLineRange(selection.first, selection.last)
  const choose = onAddToDraft ? (at, extend, target) => {
    lineTrigger.current = target
    setSelection(current => ({
      first: extend && current && forgeLineRange(current.first, at) ? current.first : at,
      last: at,
    }))
  } : null
  const clear = (focusLine = true) => {
    setSelection(null)
    if (focusLine) lineTrigger.current?.focus()
  }
  let remaining = limit
  const blocks = []
  for (const [i, hunk] of file.hunks.entries()) {
    if (remaining <= 0) break
    const lines = numberForgeHunk(hunk, remaining)
    remaining -= lines.length
    const rows = lines.map(({ text, old, next }, index) => {
      const showEditor = range && selection.first.hunk === i && (range.side === 'old' ? old : next) === range.endLine
      const kind = text[0] === '+' ? 'is-add' : text[0] === '-' ? 'is-del' : ''
      return h('div', { key: index },
        h('div', { className: ['dsb-forge-code-row dsb-chg-row', kind].filter(Boolean).join(' ') },
          h(ForgeLineNumber, { line: old, side: 'old', hunk: i, range, selection, onSelect: choose }),
          h(ForgeLineNumber, { line: next, side: 'next', hunk: i, range, selection, onSelect: choose }),
          h('span', { className: 'dsb-forge-code-text' }, text)),
        showEditor && choose ? h(Suggestion, { file, range, onAddToDraft, onCancel: clear, pending: draftPending }) : null)
    })
    blocks.push(h('div', { key: i },
      h('div', { className: 'dsb-chg-hunk-hdr' }, `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`),
      h('div', { className: 'dsb-forge-code' }, rows)))
  }
  const more = file.hunks.reduce((count, hunk) => count + hunk.lines.length, 0) > limit
  return h('div', { className: 'dsb-forge-code-block' }, blocks,
    more ? action('Show more lines', () => setLimit(value => value + DIFF_CHUNK)) : null)
}

function DiffFile({ file, expanded, onToggle, onAddToDraft, onWrite, pending }) {
  const id = useId()
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const directory = file.path.slice(0, file.path.length - name.length)
  const stage = onWrite?.kind === 'stage'
  return h('section', { className: 'dsb-forge-file' },
    h('div', { className: 'dsb-forge-file-head' },
      h('button', {
        type: 'button', className: 'dsb-forge-file-toggle', title: file.path, 'aria-expanded': expanded,
        'aria-controls': id, onClick: onToggle,
      }, h(ChevronRightIcon), h(FileIcon),
      h('code', null, directory ? h('span', null, directory) : null, name), h(DiffStats, { files: [file] })),
      onWrite ? action(stage ? 'Stage' : 'Unstage', () => onWrite.run([file]), {
        disabled: pending, ariaLabel: t(stage ? 'Stage {path}' : 'Unstage {path}', { path: file.path }),
      }) : null),
    h('div', { id, hidden: !expanded, className: 'dsb-forge-file-content' },
      expanded ? [
        file.previousPath ? h('p', { key: 'rename', className: 'dsb-forge-note dsb-forge-file-note' },
          t('Renamed from {path}', { path: file.previousPath })) : null,
        h(DiffLines, { key: `${file.path}:${file.digest ?? ''}`, file, onAddToDraft, draftPending: pending }),
      ] : null))
}

function DiffStats({ files }) {
  const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deleted = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  return h('span', { className: 'dsb-forge-delta' },
    h('span', { className: 'dsb-chg-plus' }, `+${added}`), h('span', { className: 'dsb-chg-minus' }, `−${deleted}`))
}

function Diff({ result, onAddToDraft, onWrite, pending }) {
  const [folds, setFolds] = useState(null)
  const files = result.files ?? []
  const expanded = file => folds ? folds.has(file.path) : file === files[0]
  const anyExpanded = files.some(expanded)
  const toggle = (path, next) => setFolds(current => {
    const update = new Set(current ?? files.slice(0, 1).map(file => file.path))
    if (next) update.add(path)
    else update.delete(path)
    return update
  })
  return h('div', { className: 'dsb-forge-diff' },
    result.base ? h('p', { className: 'dsb-forge-note' }, t('Compared with {base}', { base: result.base })) : null,
    result.localAhead > 0 ? h('p', { className: 'dsb-forge-note' }, t('Local commits ahead: {count}', { count: result.localAhead })) : null,
    result.omitted > 0 ? h('p', { className: 'dsb-forge-note' }, t('Untracked files omitted: {count}', { count: result.omitted })) : null,
    files.length ? h('div', { className: 'dsb-forge-diff-bar' },
      h('div', { className: 'dsb-forge-controls dsb-forge-note' },
        t(files.length === 1 ? '{count} file changed' : '{count} files changed', { count: files.length }), h(DiffStats, { files }),
        anyExpanded && onAddToDraft ? h('span', {
          title: t('Select a line number. Hold Shift to extend the selection on the same side of one change block.'),
        }, t('Select a line to add a suggestion')) : null),
      h('div', { className: 'dsb-forge-controls' },
        files.length > 1 && onWrite ? action(onWrite.kind === 'stage' ? 'Stage all files' : 'Unstage all files',
          () => onWrite.run(files), { disabled: pending }) : null,
        files.length > 1 ? action(anyExpanded ? 'Collapse all' : 'Expand all',
          () => setFolds(new Set(anyExpanded ? [] : files.map(file => file.path)))) : null))
      : h(Message, null, t('No changed files')),
    files.map(file => h(DiffFile, {
      key: file.path, file, expanded: expanded(file), onToggle: () => toggle(file.path, !expanded(file)),
      onAddToDraft, onWrite, pending,
    })))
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

const choice = (value, label, disabled) => ({ value, label, disabled })
const branchChoices = branches => branches.map(branch => choice(branch.ref, branch.name))
const readBranches = request => [...(request?.value?.local ?? []), ...(request?.value?.remote ?? [])]
const commitChoices = commits => commits.map(commit => choice(commit.sha, `${commit.sha.slice(0, 8)} · ${commit.title}`))

function ForgeChoice({ label, ...props }) {
  const id = useId()
  return h('div', { className: 'dsb-forge-field' },
    h('label', { htmlFor: id }, t(label)), h(SelectMenu, { ...props, id, label: t(label), followScroll: true }))
}

function BranchComparison({ commitOptions, bases, base, commitFrom, commitTo, setBase, setCommitFrom, setCommitTo, resetRange }) {
  const commits = commitOptions?.value?.commits ?? []
  const fromIndex = Math.max(0, commits.findIndex(commit => commit.sha === commitFrom))
  return h('div', { className: 'dsb-forge-compare' },
    h(ForgeChoice, { label: 'Comparison base', value: base,
      options: [choice('', bases?.value?.automatic?.name ?? t('Automatic fork point')), ...branchChoices(readBranches(bases))],
      onChange: chosen => { setBase(chosen); resetRange() } }),
    commits.length ? h(ForgeChoice, { label: 'First commit', value: commitFrom,
      options: [choice('', t('All commits and working changes')), ...commitChoices(commits)],
      onChange: chosen => { setCommitFrom(chosen); setCommitTo(chosen) } }) : null,
    commitFrom && commits.length ? h(ForgeChoice, { label: 'Last commit', value: commitTo,
      options: commitChoices(commits.slice(fromIndex)), onChange: setCommitTo }) : null,
    bases?.error ? h(Message, { error: true }, hostText(bases.error.message)) : null,
    commitOptions?.error ? h(Message, { error: true }, hostText(commitOptions.error.message)) : null,
    commitOptions?.value?.truncated ? h(Message, null, t('Only the most recent commits are listed.')) : null)
}

function CheckoutState({ checkout, directory, onShowRequests }) {
  return h('section', { className: 'dsb-forge-section' },
    directory ? h('p', { className: 'dsb-forge-path', title: directory }, h(FolderIcon), directory) : null,
    checkout?.state === 'failed' ? h(Message, { error: true }, hostText(checkout.message))
      : h(Message, null, t(checkout?.state === 'none' ? 'The current folder is outside a Git checkout.' : 'Inspecting the current folder…')),
    checkout?.state === 'none' && onShowRequests ? action('Change requests', onShowRequests) : null)
}

function useForgeWrite({ sessionId, directory, kind, onComplete }) {
  const [writing, setWriting] = useState(false)
  const [problem, setProblem] = useState(null)
  const running = useRef(null)
  useEffect(() => () => running.current?.abort(), [])
  const run = async files => {
    if (!kind || running.current) return
    const controller = new AbortController()
    running.current = controller
    setWriting(true)
    setProblem(null)
    try {
      const write = kind === 'stage'
        ? { kind, files: files.map(file => ({ path: file.path, digest: file.digest })) }
        : { kind, paths: [...new Set(files.flatMap(file => [file.previousPath, file.path]).filter(Boolean))] }
      await call('workspace-forge-local-write', { sessionId, directory, write }, controller.signal)
      if (!controller.signal.aborted) onComplete()
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error)
    } finally {
      running.current = null
      if (!controller.signal.aborted) setWriting(false)
    }
  }
  return { writing, problem, clearProblem: () => setProblem(null), run: files => void run(files) }
}

export function AgentLocalCheckout({ state, sessionId, revision, readOnly, onAddToDraft, onShowRequests }) {
  const [scope, setScope] = useState('unstaged')
  const [head, setHead] = useState('')
  const [base, setBase] = useState('')
  const [commitFrom, setCommitFrom] = useState('')
  const [commitTo, setCommitTo] = useState('')
  const [retry, setRetry] = useState(0)
  const { checkout, worktree } = state
  const ready = checkout?.state === 'ready'
  const inspection = checkout?.checkout
  const localRevision = JSON.stringify([revision, retry, inspection?.commit, state.local])
  const headOptions = useForgeLocalRead(ready ? 'local-bases' : null, sessionId, {}, localRevision)
  const baseOptions = useForgeLocalRead(ready && scope === 'branch' && head ? 'local-bases' : null, sessionId, { head }, localRevision)
  const commitOptions = useForgeLocalRead(ready && scope === 'branch' ? 'local-commits' : null, sessionId,
    { head: head || null, base: base || null }, localRevision)
  const branches = readBranches(headOptions)
  const selectedHead = branches.find(branch => branch.ref === head)
  const range = useMemo(() => commitFrom && commitTo ? { from: commitFrom, to: commitTo } : null, [commitFrom, commitTo])
  const comparison = useMemo(() => scope === 'branch'
    ? { kind: scope, ...(head ? { head } : {}), base: base || null, commits: range }
    : { kind: scope, ...(head ? { head } : {}) }, [scope, head, base, range])
  const request = useForgeRead(ready ? 'local-diff' : null, sessionId, null, null, comparison, localRevision, null)
  const writeKind = !readOnly && !head && (scope === 'unstaged' || scope === 'staged')
    ? scope === 'unstaged' ? 'stage' : 'unstage' : null
  const retryRead = () => setRetry(value => value + 1)
  const write = useForgeWrite({ sessionId, directory: state.directory, kind: writeKind, onComplete: retryRead })
  const resetRange = () => { setCommitFrom(''); setCommitTo('') }

  if (!ready) return h(CheckoutState, { checkout, directory: state.directory, onShowRequests })
  const selectSource = chosen => {
    setHead(chosen)
    setBase('')
    resetRange()
    write.clearProblem()
    if (chosen && !branches.find(branch => branch.ref === chosen)?.worktree) setScope('branch')
  }
  const selectScope = chosen => {
    setScope(chosen)
    resetRange()
    write.clearProblem()
  }
  const describe = result => onAddToDraft && (detail => onAddToDraft({ ...detail, sessionId,
    checkout: head
      ? { ...inspection, branch: selectedHead?.name ?? head, commit: range?.to ?? commitOptions?.value?.headSha ?? null,
        root: result.worktree ?? inspection?.root }
      : inspection,
    scope: t(SCOPES.find(([id]) => id === scope)[1]), base: result.base,
  }))
  const contextLabel = head ? 'Read only' : inspection?.linked || worktree?.created ? 'Linked worktree' : 'Current checkout'
  return h('div', { className: 'dsb-forge-local' },
    h('div', { className: 'dsb-forge-toolbar' },
      h('div', { className: 'dsb-forge-row' },
        h(SelectMenu, { label: t('Local comparison'), variant: 'compact', value: scope, disabled: write.writing,
          options: SCOPES.map(([value, label]) => choice(value, t(label), Boolean(head && !selectedHead?.worktree && value !== 'branch'))),
          onChange: selectScope }),
        h(SelectMenu, { label: t('Read branch or worktree'), variant: 'compact', value: head, disabled: write.writing,
          options: [choice('', t('Current checkout')), ...branches.map(branch => choice(branch.ref,
            branch.worktree ? `${branch.name} · ${t('Linked worktree')}` : branch.name))], onChange: selectSource })),
      h('p', { className: 'dsb-forge-context', title: inspection?.root ?? state.directory }, h(FolderIcon), t(contextLabel),
        h('span', { 'aria-hidden': true }, ' · '),
        h('code', null, selectedHead?.name ?? (head || inspection?.branch || t('Detached HEAD'))))),
    h('section', { className: 'dsb-forge-section dsb-forge-local-content' },
      headOptions?.error ? h(Message, { error: true }, hostText(headOptions.error.message)) : null,
      head ? h(Message, null, selectedHead?.worktree ? t('Reading another worktree. Staging remains available in its own session.')
        : t('Reading branch commits without switching the current checkout.')) : null,
      scope === 'branch' ? h(BranchComparison, {
        commitOptions, bases: head ? baseOptions : headOptions, base, commitFrom, commitTo,
        setBase, setCommitFrom, setCommitTo, resetRange,
      }) : null,
      write.problem ? h('div', { className: 'dsb-forge-detail' }, h(Message, { error: true }, hostText(write.problem.message)),
        action('Refresh changes', () => { write.clearProblem(); retryRead() }, { disabled: write.writing })) : null,
      h(ReadResult, { request, onRetry: retryRead }, result => h(Diff, { key: `${scope}:${head}:${base}:${commitFrom}:${commitTo}`, result,
        onWrite: writeKind ? { kind: writeKind, run: write.run } : undefined,
        pending: write.writing || Boolean(write.problem || request.refreshing || request.error),
        onAddToDraft: describe(result),
      }))))
}

function RequestOverview({ entry, sessionId, revision, actions, onAddToDraft, active }) {
  const [checksRetry, retryChecks] = useState(0)
  const [reviewRetry, retryReview] = useState(0)
  const { headSha } = entry.snapshot
  const checks = useForgeRead(active ? 'checks' : null, sessionId, entry.url, headSha, null,
    revision + checksRetry, forgeDetailsVersion('checks', entry))
  const review = useForgeRead(active ? 'review' : null, sessionId, entry.url, headSha, null,
    revision + reviewRetry, forgeDetailsVersion('review', entry))
  return h('div', { className: 'dsb-forge-request-overview' },
    h('section', { className: 'dsb-forge-detail' }, h('h3', null, t('Checks')),
      h(ReadResult, { request: checks, onRetry: () => retryChecks(value => value + 1) }, result => h(Checks, { result }))),
    h('section', { className: 'dsb-forge-detail' }, h('h3', null, t('Review comments')),
      h(ReadResult, { request: review, onRetry: () => retryReview(value => value + 1) },
        result => h(Review, { result, actions, onAddToDraft }))))
}

function ChangeRequestDetails({ sessionId, entry, revision, actions, onAddToDraft, active, onUntrack, pending }) {
  const [view, setView] = useState('overview')
  const [retry, setRetry] = useState(0)
  const snapshot = entry.snapshot
  const url = entry.url
  const headSha = snapshot?.headSha
  const request = useForgeRead(headSha && active && view === 'diff' ? 'diff' : null,
    sessionId, url, headSha, null, revision + retry, null)
  const failed = entry.update?.failure
  const draftCallback = onAddToDraft ? detail => onAddToDraft({ sessionId, url, headSha, ...detail }) : undefined
  const views = [['overview', 'Overview'], ['diff', 'File changes']]
  return h('div', { className: 'dsb-forge-request-detail' },
    h('div', { className: 'dsb-forge-row' },
      external(url, t('Open on code host')),
      onUntrack ? action('Stop tracking', () => onUntrack(url), { disabled: pending }) : null),
    snapshot ? h('p', { className: 'dsb-forge-path' }, `${snapshot.headBranch} → ${snapshot.baseBranch}`,
      ' · ', `+${snapshot.additions} −${snapshot.deletions}`) : null,
    snapshot?.checksRollup && snapshot.checksRollup !== 'none'
      ? h('p', { className: 'dsb-forge-note' }, t('Checks: {status}', { status: status(snapshot.checksRollup) })) : null,
    snapshot?.reviewDecision && snapshot.reviewDecision !== 'none'
      ? h('p', { className: 'dsb-forge-note' }, t('Review: {status}', { status: status(snapshot.reviewDecision) })) : null,
    failed ? h(Message, { error: true }, hostText(failed.message))
      : !headSha ? h(Message, null, t(entry.ref === null ? 'This change request host is unsupported.' : 'Waiting for the host to report status…')) : null,
    headSha ? h(Segmented, { label: t('Change request details'), value: view }, views.map(([id, label]) => h('button', {
      key: id, type: 'button', 'aria-pressed': view === id, onClick: () => setView(id),
    }, t(label)))) : null,
    headSha && (view === 'overview'
      ? h(RequestOverview, { entry, sessionId, revision, actions, onAddToDraft: draftCallback, active })
      : h(ReadResult, { request, onRetry: () => setRetry(value => value + 1) },
        result => h(Diff, { result, onAddToDraft: draftCallback }))))
}

function RequestHostStatus({ readiness }) {
  if (readiness?.state !== 'unauthenticated' && readiness?.state !== 'unavailable') return null
  return h('div', { className: 'dsb-forge-detail' },
    h(Message, null, t(readiness.state === 'unauthenticated' ? 'Sign in to your code host to read checks and reviews.' : 'The code host is unavailable.')),
    readiness.signIn?.command ? h('code', { className: 'dsb-forge-path' }, readiness.signIn.command) : null,
    readiness.message ? h(Message, null, hostText(readiness.message)) : null)
}

function TrackRequestForm({ onSubmit, onCancel, pending }) {
  const [url, setUrl] = useState('')
  const input = useRef(null)
  useEffect(() => { input.current?.focus() }, [])
  return h('form', { className: 'dsb-forge-track', onSubmit: event => { event.preventDefault(); onSubmit(url.trim()) } },
    h('label', { className: 'dsb-forge-field' }, t('Change request URL'),
      h('input', { ref: input, type: 'url', className: 'bt-input', maxLength: 4096, required: true, value: url,
        disabled: pending, onChange: event => setUrl(event.target.value) })),
    h('div', { className: 'dsb-forge-controls' },
      action('Cancel', onCancel, { disabled: pending }),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: pending || !url.trim() }, t('Track change request'))))
}

function RequestRow({ entry, selected, onSelect }) {
  const snapshot = entry.snapshot
  return h('button', {
    type: 'button', className: 'dsb-forge-request-row', onClick: onSelect, 'aria-expanded': selected,
  },
  h(FileIcon),
  h('span', { className: 'dsb-forge-request-name' },
    h('strong', null, snapshot?.title ?? entry.url),
    snapshot ? h('small', null, entry.url) : null),
  snapshot ? h('span', { className: 'dsb-forge-status', 'data-status': snapshot.state },
    status(snapshot.draft ? 'draft' : snapshot.state)) : null,
  h(ChevronRightIcon))
}

function useRequestTracking(sessionId, readOnly) {
  const [selected, setSelected] = useState(null)
  const [tracking, setTracking] = useState(false)
  const [problem, setProblem] = useState(null)
  const [pending, setPending] = useState(false)
  const running = useRef(null)
  useEffect(() => () => running.current?.abort(), [])
  const showForm = visible => { setTracking(visible); setProblem(null) }
  const send = async (operation, requestUrl) => {
    if (readOnly || running.current) return
    const url = safeForgeLink(requestUrl)
    if (url === null) { setProblem(new Error(t('A change request URL is required.'))); return }
    const controller = new AbortController()
    running.current = controller
    setProblem(null)
    setPending(true)
    try {
      await call(`workspace-forge-${operation}`, { sessionId, url }, controller.signal)
      if (!controller.signal.aborted) {
        setSelected(operation === 'track' ? url : null)
        setTracking(false)
      }
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error)
    } finally {
      running.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return { selected, setSelected, tracking, showForm, problem, pending, send }
}

function ChangeRequests({ state, sessionId, revision, actions, onAddToDraft, readOnly, active }) {
  const entries = state.changeRequests ?? []
  const { selected, setSelected, tracking, showForm, problem, pending, send } = useRequestTracking(sessionId, readOnly)
  const { readiness, repository } = state
  const probePending = repository && readiness === null
  return h('section', { className: 'dsb-forge-section dsb-forge-requests' },
    h('div', { className: 'dsb-forge-row' },
      h('h3', null, t('Linked change requests')),
      !readOnly && !tracking ? action('Track a change request', () => showForm(true), { disabled: pending, icon: h(PlusIcon) }) : null),
    repository ? h('p', { className: 'dsb-forge-path' }, `${repository.host}/${repository.owner}/${repository.name}`) : null,
    h(RequestHostStatus, { readiness }),
    tracking && !readOnly ? h(TrackRequestForm, { onSubmit: url => void send('track', url), onCancel: () => showForm(false), pending }) : null,
    problem ? h(Message, { error: true }, hostText(problem.message)) : null,
    entries.length ? h('div', { className: 'dsb-forge-request-list' }, entries.map(entry => {
      const expanded = selected === entry.url
      return h('section', { className: 'dsb-forge-request', key: entry.url },
        h(RequestRow, { entry, selected: expanded, onSelect: () => setSelected(expanded ? null : entry.url) }),
        expanded ? h(ChangeRequestDetails, {
          key: entry.snapshot?.headSha ?? '', entry, sessionId, revision, actions, onAddToDraft, active, pending,
          onUntrack: readOnly ? null : url => void send('untrack', url),
        }) : null)
    })) : !tracking ? h(Message, null,
      t(probePending ? 'Checking access to the code host…' : 'No change requests are linked to this session.')) : null)
}

function Panel({ sessionId, actions, onOpenPlugins, onAddToDraft, readOnly }) {
  const { state, error, reconnect } = useForgeStatus(sessionId)
  const [revision, setRevision] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState(null)
  const [draftAdded, setDraftAdded] = useState(0)
  const [showRequests, setShowRequests] = useState(false)
  const refreshSignal = useRef(null)
  const content = useRef(null)
  const saveDraft = readOnly || !onAddToDraft ? undefined : detail => {
    if (onAddToDraft(detail) === false) return false
    setDraftAdded(count => count + 1)
    return true
  }

  useEffect(() => () => refreshSignal.current?.abort(), [])
  useEffect(() => {
    if (!draftAdded) return undefined
    const hide = setTimeout(() => setDraftAdded(0), 2400)
    return () => clearTimeout(hide)
  }, [draftAdded])
  const problem = error ?? refreshError
  const refresh = async () => {
    setRefreshError(null)
    if (problem || !state) { reconnect(); return }
    if (refreshSignal.current !== null) return
    const controller = new AbortController()
    refreshSignal.current = controller
    setRefreshing(true)
    try {
      await refreshForge(sessionId, controller.signal)
      if (!controller.signal.aborted) setRevision(value => value + 1)
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure?.code === 'bot/forge-off') setRefreshError(failure)
        else actions?.notice?.(hostText(failure.message))
      }
    } finally {
      refreshSignal.current = null
      if (!controller.signal.aborted) setRefreshing(false)
    }
  }
  const navigate = requests => {
    setShowRequests(requests)
    if (content.current) content.current.scrollTop = 0
  }
  const count = state?.changeRequests?.length ?? 0
  const working = state && !problem
  return h('section', { className: 'dsb-forge', 'aria-label': t('Change requests and worktrees') },
    h('header', { className: 'dsb-forge-header' },
      h('h2', null, t(showRequests ? 'Change requests' : 'Review changes')),
      working ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => navigate(!showRequests) },
        showRequests ? t('Back to local changes') : t('Change requests'),
        count > 0 && !showRequests ? h('span', null, count) : null) : null,
      action('Refresh', () => void refresh(), { disabled: refreshing })),
    h('div', { ref: content, className: 'dsb-forge-content' },
      problem?.code === 'bot/forge-off' ? h('div', { className: 'dsb-forge-section' },
        h(Message, null, t('Enable Change requests and worktrees in Plugins.')),
        onOpenPlugins ? action('Open Plugins', onOpenPlugins) : null)
        : problem ? h('div', { className: 'dsb-forge-section' }, h(Message, { error: true }, hostText(problem.message)),
          action('Retry', () => void refresh())) : null,
      !state && !problem ? h('div', { className: 'dsb-forge-section' }, h(Message, null, t('Loading…'))) : null,
      working ? h('div', { hidden: showRequests },
        h(AgentLocalCheckout, { key: state.directory ?? '', state, sessionId, revision, readOnly, onAddToDraft: saveDraft,
          onShowRequests: () => navigate(true) })) : null,
      working ? h('div', { hidden: !showRequests },
        h(ChangeRequests, { state, sessionId, revision, actions, readOnly, onAddToDraft: saveDraft, active: showRequests })) : null),
    h('p', { className: 'dsb-forge-note dsb-forge-draft-status', role: 'status' },
      draftAdded ? h('span', { key: draftAdded }, t('Added to draft')) : null))
}

export function AgentChangeRequestsPanel({ sessionId, visible = true, ...props }) {
  return visible && sessionId ? h(Panel, { key: sessionId, sessionId, ...props }) : null
}
