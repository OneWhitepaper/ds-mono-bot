import { Suspense, createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { SelectMenu, SettingRow } from '../../../ds-bot/src/client/ui/controls.js'
import { readChatImportStream } from '../../../ds-bot/src/shared/chat-import-stream.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'

const ROUTE = 'api/bot/chat-import'
const AccountSettings = createRetryableLazy(createChunkLoader(
  () => import('./engine-settings.js'), /\/engine-settings(?:-[^/?#]+)?\.js(?:$|[?#])/i,
), module => module.AccountSettingsPage)
const ERROR_LABELS = {
  'signed-out': 'Sign in to your DeepSeek account before importing.',
  'no-chat-account': 'This DeepSeek account has no chat history.',
  busy: 'Another chat import is running.',
  'too-large': 'The DeepSeek export exceeds the upload limit.',
  'unreadable-archive': 'This ZIP is not a readable DeepSeek chat export.',
  'missing-manifest': 'This ZIP is not a readable DeepSeek chat export.',
  'missing-index': 'This ZIP is not a readable DeepSeek chat export.',
  'unsupported-version': 'This DeepSeek export version is unsupported.',
  'no-conversations': 'The export contains no conversations.',
  'workspace-not-found': 'This workspace is no longer available.',
  'adoption-failed': 'Imported chats were saved by Harness, but MoMo could not add them to its Agent.',
}

const soft = (label, props = {}) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', ...props }, t(label))

function progressText(progress) {
  if (progress?.type === 'progress') return t('Imported {done} of {total}', progress)
  if (progress?.type === 'export') return t('Waiting for the DeepSeek export…')
  if (progress?.type === 'download') return progress.total
    ? t('Downloading the DeepSeek export… {percent}%', { percent: Math.min(100, Math.round(progress.received * 100 / progress.total)) })
    : t('Downloading the DeepSeek export…')
  return t('Preparing chat import…')
}

export function ChatImportRow({ readOnly, closeSettings, onRestoredSession, onOpenClassicSession }) {
  const [dialog, setDialog] = useState(false)
  return h(SettingRow, { label: t('Import DeepSeek chats') },
    soft('Import', { disabled: readOnly, onClick: () => setDialog(true) }),
    dialog ? h(ChatImportDialog, {
      readOnly, onClose: () => setDialog(false), onRestoredSession,
      onOpenClassicSession: (sessionId) => { onOpenClassicSession?.(sessionId); closeSettings?.() },
    }) : null)
}

function ChatImportDialog({ readOnly, onClose, onRestoredSession, onOpenClassicSession }) {
  const [info, setInfo] = useState(null)
  const [workspaceId, setWorkspace] = useState('')
  const [source, setSource] = useState('archive')
  const [file, setFile] = useState(null)
  const [progress, setProgress] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [signIn, setSignIn] = useState(false)
  const task = useRef(null)
  const close = () => { task.current?.abort(); onClose() }
  const load = async (signal) => {
    const response = await fetch(`${ROUTE}/limits`, { credentials: 'same-origin', signal })
    if (!response.ok) throw new Error('Import unavailable')
    const next = await response.json()
    if (!signal?.aborted) setInfo(next)
    return next
  }
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal).then((next) => {
      if (controller.signal.aborted || !next.available) return
      setWorkspace(next.workspaces.some(workspace => workspace.id === next.workspaceId) ? next.workspaceId : next.workspaces[0]?.id ?? '')
      if (next.signedIn) setSource('account')
    }, () => { if (!controller.signal.aborted) setError('unavailable') })
    return () => { controller.abort(); task.current?.abort() }
  }, [])

  const registerWorkspace = async () => {
    const path = await globalThis.dsBotApp?.pickWorkspaceFolder?.()
    if (!path) return
    const workspace = await call('engine-classic-workspace-add', { path })
    await load()
    setWorkspace(workspace.id)
  }

  const start = async () => {
    if (task.current || readOnly || !workspaceId || (source === 'archive' && !file)) return
    const controller = new AbortController()
    task.current = controller
    setBusy(true)
    setError(null)
    setResult(null)
    setProgress(null)
    try {
      const headers = { 'content-type': source === 'archive' ? 'application/octet-stream' : 'application/json' }
      const body = source === 'archive' ? file : JSON.stringify({
        version: info.version,
        locale: String(navigator.language || 'en-US').slice(0, 64),
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      const response = await fetch(`${ROUTE}/${source}?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST', headers, body, signal: controller.signal, credentials: 'same-origin',
      })
      if (!response.ok || !response.body) {
        setError(response.status === 409 ? 'busy' : response.status === 404 ? 'workspace-not-found' : 'interrupted')
        return
      }
      let final
      await readChatImportStream(response.body, (line) => {
        if (line.type === 'outcome') final = line
        else if (!controller.signal.aborted) setProgress(line)
      })
      if (controller.signal.aborted) return
      if (final?.outcome?.ok) setResult({ ...final.outcome.value, adopted: final.adopted, reusedExportAt: final.outcome.reusedExportAt })
      else setError(final?.outcome?.error?.reason ?? 'interrupted')
    } catch {
      if (!controller.signal.aborted) setError('interrupted')
    } finally {
      task.current = null
      if (!controller.signal.aborted) setBusy(false)
      await onRestoredSession?.()
    }
  }

  const pickFile = (value) => {
    setFile(null)
    if (!value) return
    if (!/\.zip$/iu.test(value.name) && !['application/zip', 'application/x-zip-compressed'].includes(value.type)) setError('unreadable-archive')
    else if (value.size > info.maxUploadBytes) setError('too-large')
    else { setError(null); setFile(value) }
  }
  const available = info?.available && !readOnly
  const first = result?.adopted?.[0]
  if (signIn) return h(Dialog, { title: t('DeepSeek account'), portal: true, focusTrap: true, onClose: close },
    h(Suspense, { fallback: h('p', { role: 'status' }, t('Loading…')) }, h(AccountSettings, { readOnly })),
    soft('Back', { onClick: () => { setSignIn(false); void load().catch(() => setError('unavailable')) } }))
  return h(Dialog, { title: t('Import DeepSeek chats'), portal: true, focusTrap: true, onClose: close, closeOnBackdrop: !busy },
    info === null && !error ? h('p', { role: 'status' }, t('Loading…')) : null,
    info?.available === false ? h('p', { role: 'alert' }, t('Chat import is unavailable.')) : null,
    available && !result ? h('div', null,
      h(SettingRow, { label: t('Source') }, h(SelectMenu, {
        'aria-label': t('Source'), value: source, disabled: busy, onChange: setSource, options: [
          ...(info.account ? [{ value: 'account', label: t('DeepSeek account') }] : []),
          { value: 'archive', label: t('Upload ZIP file') },
        ],
      })),
      source === 'archive' ? h(SettingRow, { label: t('DeepSeek export'), asLabel: true },
        h('input', { type: 'file', accept: '.zip,application/zip', disabled: busy, onChange: event => pickFile(event.target.files?.[0]) }))
        : !info.signedIn ? h(SettingRow, { label: t('Sign in to your DeepSeek account before importing.') },
          soft('Sign in', { onClick: () => setSignIn(true) })) : null,
      h(SettingRow, { label: t('Workspace') }, h(SelectMenu, {
        'aria-label': t('Workspace'), value: workspaceId, disabled: busy, onChange: setWorkspace,
        options: info.workspaces.map(workspace => ({ value: workspace.id, label: workspace.name })),
      }), globalThis.dsBotApp?.pickWorkspaceFolder ? soft('Add workspace', { disabled: busy, onClick: () => { void registerWorkspace().catch(() => setError('workspace-not-found')) } }) : null),
      h('p', { className: 'bt-set-hint' }, t('Imports up to {count} recent chats into MoMo agent. Repeating an import creates copies.', { count: info.maxSessions })),
      busy ? h('p', { role: 'status' }, progressText(progress)) : null,
      busy ? soft('Cancel', { onClick: close }) : soft('Import', {
        disabled: !workspaceId || (source === 'archive' ? !file : !info.signedIn), onClick: () => { void start() },
      })) : null,
    result ? h('div', { role: 'status' },
      h('p', null, t('Imported {count} chats.', { count: result.sessionIds.length })),
      result.skipped?.length || result.omittedByLimit ? h('p', null, t('{skipped} skipped · {omitted} beyond the import limit', { skipped: result.skipped?.length ?? 0, omitted: result.omittedByLimit })) : null,
      result.reusedExportAt ? h('p', null, t('Reused the DeepSeek export from {date}.', { date: new Date(result.reusedExportAt).toLocaleString() })) : null,
      first ? soft('Open imported chat', { onClick: () => { onClose(); onOpenClassicSession?.(first) } }) : null) : null,
    error ? h('p', { className: 'bt-danger', role: 'alert' }, t(ERROR_LABELS[error] ?? 'Could not import DeepSeek chats.')) : null)
}
