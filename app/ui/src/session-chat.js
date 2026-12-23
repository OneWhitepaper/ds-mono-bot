// DM current-segment chat over `api/bot/session` (host/session-follow.js) and
// `ds-bot/src/client/session-log.js`: follows DSH frames directly, pages earlier
// messages via `session-page`, bridges earlier segments via `EarlierParts`, and renders
// user messages, settled card replies, Markdown replies, thinking, tool calls
// (via `tool.call.toolview` -> `WidgetCell` for `show_view` / `GenericToolCard`),
// compaction markers, Bot/schedule events, and failed turns (`FailureCell`).
import { createElement as h, Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { BtwTurnTail } from '../../../ds-bot/src/client/btw.js'
import { AgentActivityRow, Bubbles, EarlierParts, NewDivider, PartLine, ThinkingRow, ToolCell, isBotTool, unseenSince } from '../../../ds-bot/src/client/cells.js'
import { ChangesCard } from '../../../ds-bot/src/client/changes-card.js'
import { MarkdownText, fileExtension, fileSizeText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { FileSources } from '../../../ds-bot/src/client/file-sources.js'
import { JsonBlock } from './json-block.js'
import { SaveFileAction } from '../../../ds-bot/src/client/file-save.js'
import { FOLD_HUGE, useFold } from '../../../ds-bot/src/client/fold.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, CopyIcon, DotsIcon, DuplicateIcon, FileIcon, FolderIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { LearningTurnTail } from '../../../ds-bot/src/client/learning-card.js'
import { isWorkflowCaptureTurn } from '../../../ds-bot/src/client/workflows/turn-actions.js'
import { WorkflowTurnTail } from '../../../ds-bot/src/client/workflows/index.js'
import { AgentWorkCard, AgentWorkTurnTail } from '../../../ds-bot/src/client/agent-work.js'
import { BotMark, RoomAvatar } from '../../../ds-bot/src/client/mark.js'
import { noHover } from '../../../ds-bot/src/client/motion.js'
import { botReactionIdentity } from '../../../ds-bot/src/client/reaction-key.js'
import { ReplyGuide } from '../../../ds-bot/src/client/reading.js'
import { ReadAloudButton } from '../../../ds-bot/src/client/read-aloud-button.js'
import { messageAnchor, sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'
import { clockLabel, elapsedLabel, messageClock, normalizeFileLinks } from '../../../ds-bot/src/client/text.js'
import { layoutOf, thinkingShown } from '../../../ds-bot/src/client/themes.js'
import { FailureCell, failureText } from '../../../ds-bot/src/client/turn-error.js'
import { isAuthLikeFailure } from '../../../ds-bot/src/client/diagnostics.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { ViaTag, mentionableBots } from '../../../ds-bot/src/client/user-message.js'
import { AnsweredReply } from '../../../ds-bot/src/client/widget-cell.js'
import { isReferenceRequest } from '../../../ds-bot/src/shared/file-sources.js'
import { isUserPhoto } from '../../../ds-bot/src/shared/generated-image.js'
import { AgentMessageEditor, EditMessageMenu } from './agent-message-editor.js'
import { ComputerToolView, isComputerToolName } from './browser-computer-tool-views.js'
import { ClassicFeedbackActions, ClassicFeedbackDialog, useSessionFeedback } from './classic-feedback.js'
import { DeliveredImage } from './delivered-image.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'
import { GeneratedImageGallery } from './generated-image-gallery.js'
import { resolveSubagentCatalog } from './subagent-job-tool-views.js'
import { getAppLocale } from './locale.js'
import { MarkdownImageSession } from './markdown-image.js'
import { buildSessionRowParts, extractTurnFacts, groupClassicTurnRows, groupGeneratedImageRows } from './session-transcript.js'
import { ContextRow } from './context-row.js'
import { buildAgentTurnSections } from './agent-turn-presentation.js'
import { AgentRunningStatus, AgentTurnView } from './agent-turn-view.js'
import { CHAT_NODE_SLOT, SlotOutlet, slots as defaultSlots, useSlotEntries } from './slots.js'
import { UserMessageText, copyableUserText } from './user-text.js'

const NO_LOCALE = () => {}

// Subscribe to the active interface language so memoized transcript rows receive `lang`
// and re-render on a language switch without pulling React into pure `./locale.js`.
function useUiLanguage() {
  const subscribe = useCallback((notify) => {
    const service = getAppLocale()
    return typeof service?.subscribe === 'function' ? service.subscribe(notify) : NO_LOCALE
  }, [])
  const snapshot = useCallback(() => {
    const svc = getAppLocale()
    const active = svc?.getLocale?.().active ?? 'en'
    const revision = svc?.getSnapshot?.().revision ?? 0
    return `${active}:${revision}`
  }, [])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
import { buildImageUrl, computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes, previewImageCache, readImageSize, rememberImageSize, thumbnailSize } from './image-cache.js'
import { GenericToolCard, ToolCallCard } from './tool-card.js'

export { computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes }

export { sessionAttachmentCounts, sessionPromptIds, useSessionFollow } from './session-follow.js'

const SEPARATOR_GAP_MS = 30 * 60 * 1000
const EMPTY_OBJ = {}
const EMPTY_WORK = { bots: {}, approvals: [] }
const NO_OBJECT_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_HELD_CARDS_HOOK = () => undefined

const imageCache = previewImageCache
const imageInflight = new Map()

export function loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview = true } = {}) {
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const key = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:${preview ? 'p' : 'f'}`
  if (preview && imageCache.has(key)) {
    return Promise.resolve(imageCache.get(key))
  }
  const existing = preview ? imageInflight.get(key) : null
  if (existing) return existing
  const params = {
    sessionId,
    attachmentId,
    preview,
    ...(parent ? { parent } : {}),
    ...(mode ? { mode } : {}),
    ...(Array.isArray(ancestors) && ancestors.length > 0 ? { ancestors } : {}),
  }
  const promise = Promise.resolve(call('image', params))
    .then((res) => {
      if (!res?.mime || !res?.data) return null
      // Full-size images (`preview: false`) use a dedicated blob URL owned and revoked by
      // `ImageLightbox` on close/unmount; compact previews stay in the byte-budgeted LRU cache.
      const built = buildImageUrl(res.mime, res.data, { blob: !preview })
      if (!preview) return built.url
      return imageCache.set(key, built)
    })
    .catch(() => null)
    .finally(() => { if (preview) imageInflight.delete(key) })
  if (preview) imageInflight.set(key, promise)
  return promise
}

function CopyTextButton({ text, className = 'bt-tool' }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void writeClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    })
  }
  return h('button', {
    type: 'button',
    className,
    'aria-label': copied ? t('Copied') : t('Copy'),
    title: copied ? t('Copied') : t('Copy'),
    onClick: copy,
  }, copied ? h(CheckIcon) : h(CopyIcon))
}

function UserImageThumb({ sessionId, parent, mode, ancestors, attachment }) {
  const name = attachment?.name || t('Image')
  const direct = attachment?.previewUrl ?? null
  const attachmentId = attachment?.attachmentId
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const cacheKey = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:p`
  const cached = !direct && sessionId && attachmentId ? imageCache.peek(cacheKey) : null
  const [previewState, setPreviewState] = useState({ key: cacheKey, url: cached, finished: cached !== null })
  const [failedSrc, setFailedSrc] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const src = direct ?? (previewState.key === cacheKey ? previewState.url : cached)

  useEffect(() => {
    if (direct || !sessionId || !attachmentId) return undefined
    let alive = true
    let release = () => {}
    const bind = (url) => {
      release()
      release = imageCache.acquire(cacheKey, url)
      setPreviewState({ key: cacheKey, url, finished: true })
    }
    const hit = imageCache.get(cacheKey)
    if (hit) {
      bind(hit)
      return () => { alive = false; release() }
    }
    void loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: true }).then((url) => {
      if (!alive) return
      if (url) bind(url)
      else setPreviewState({ key: cacheKey, url: null, finished: true })
    })
    return () => { alive = false; release() }
  }, [direct, sessionId, parent, mode, ancestors, attachmentId, cacheKey])

  const sizeKey = attachmentId && sessionId ? `attachment:${cacheKey}` : undefined
  const measuredSize = readImageSize(sizeKey)
  const pending = !src && (previewState.key !== cacheKey || !previewState.finished) && Boolean(attachmentId && sessionId)
  if (!src || src === failedSrc) {
    const placeholder = pending ? thumbnailSize(measuredSize ?? { width: 160, height: 100 }, 240, 220) : undefined
    return h('span', { className: 'bt-ufile', title: name, 'data-bt-img-pending': pending ? '' : undefined,
      style: placeholder ? { width: placeholder.width, minHeight: placeholder.height } : undefined },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, name)))
  }
  const loadFull = !direct && sessionId && attachmentId
    ? () => loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: false })
    : undefined
  const downloadName = defaultImageFilename(src, name, attachment?.name)
  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'dsb-uimg-btn',
      title: name,
      'aria-label': name,
      onClick: () => setZoomed(true),
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setCtxMenu({ x: event.clientX, y: event.clientY })
      },
    }, h('img', { className: 'dsb-uimg', src, alt: name, loading: 'lazy', ...measuredSize,
      'data-bt-img-pending': measuredSize === undefined ? '' : undefined,
      onLoad: (event) => {
        rememberImageSize(sizeKey, event.currentTarget)
        event.currentTarget.removeAttribute('data-bt-img-pending')
      }, onError: () => setFailedSrc(src) })),
    h(ImageContextMenu, { menu: ctxMenu, src, loadFull, filename: downloadName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open: zoomed, src, loadFull, alt: name, downloadName, onClose: () => setZoomed(false) }))
}

export function UserAttachments({ attachments, sessionId, parent, mode, ancestors }) {
  if (!attachments || attachments.length === 0) return null
  return h('div', { className: 'bt-uattach' }, attachments.map((block, index) => {
    const file = block.attachment ?? {}
    if (isUserPhoto(block)) {
      return h(UserImageThumb, { key: file.attachmentId ?? file.previewUrl ?? index, sessionId, parent, mode, ancestors, attachment: file })
    }
    const meta = [fileExtension(file.name)?.toUpperCase().slice(0, 8), fileSizeText(file.bytes)].filter(Boolean).join(' · ')
    const fallbackName = file.name || t('File')
    return h('span', { key: file.attachmentId ?? `${fallbackName}:${index}`, className: 'bt-ufile', title: fallbackName },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(FileIcon)),
      h('span', { className: 'bt-ufile-text' },
        h('span', { className: 'bt-ufile-name' }, fallbackName),
        meta ? h('span', { className: 'bt-ufile-meta' }, meta) : null))
  }))
}

// Message rows are memoized: while a reply streams in, the transcript rebuilds per chunk
// but the rows before it are the very same objects (the committed-row cache in
// session-transcript.js), so a memoized row renders once and the stream never re-renders
// the history behind it. Roster, actions, bot, hooks and thinkingAt keep their object
// identity across stream chunks, which is what the memo relies on.
const UserRow = memo(function UserRow({
  row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, classic = false, onOpenFile, onRevealFolder,
  canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
}) {
  const { shown, folded, control, shownMentionRefs } = useFold(row.text ?? '', { markdown: false, mentionRefs: row.mentionRefs })
  const container = useRef(null)
  const editTrigger = useRef(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [revealedSecrets, setRevealedSecrets] = useState(() => new Set())
  useEffect(() => {
    setRevealedSecrets(prev => (prev.size === 0 ? prev : new Set()))
  }, [row.text])
  useEffect(() => {
    if (!toolsOpen) return undefined
    const onDown = (event) => { if (!container.current?.contains(event.target)) setToolsOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown) }
  }, [toolsOpen])
  const toggleSecret = useCallback((key) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const copyText = useMemo(() => copyableUserText(row.text ?? '', revealedSecrets), [row.text, revealedSecrets])
  const bots = useMemo(
    () => (Array.isArray(mentionBots) ? mentionBots : (Array.isArray(roster?.bots) ? mentionableBots(roster, sessionId) : [])),
    [mentionBots, roster, sessionId],
  )
  const hasAttachments = Array.isArray(row.attachments) && row.attachments.length > 0
  const hasRest = Array.isArray(row.rest) && row.rest.length > 0
  const referenceLabels = Array.isArray(row.referenceLabels) ? row.referenceLabels : []
  if (row.text === '' && !hasAttachments && !hasRest) return null
  const tapTools = (event) => {
    if (!noHover() || (event.target instanceof Element && event.target.closest('a,button,input,textarea,select,pre,code,[role=button],[role=link]'))) return
    setToolsOpen(value => !value)
  }
  const body = h(UserMessageText, {
    text: shown,
    fullText: row.text ?? '',
    time: row.time,
    mentionRefs: shownMentionRefs,
    skillNames: row.skillNames,
    bots,
    revealedSecrets,
    onToggleSecret: toggleSecret,
    onOpenBot: actions?.openSession,
    onOpenPlugin: packageName => actions?.openSettings?.('plugins', `bundle:${packageName}`),
    onOpenSession: actions?.openSession,
    onOpenFile,
    onRevealFolder,
  })
  const restBlocks = hasRest && typeof JsonBlock === 'function'
    ? row.rest.map((block, index) => h(JsonBlock, { key: `rest:${index}`, label: t('Content'), payload: block }))
    : null
  const refLine = referenceLabels.length > 0
    ? h('div', { className: 'bt-urefs' }, t('Referenced {labels}', { labels: referenceLabels.join(t(', ')) }))
    : null
  const hasTime = Number.isFinite(row.time)
  const sentAt = hasTime ? messageClock(row.time) : undefined
  const timeTitle = hasTime ? clockLabel(row.time) : undefined
  const editing = editingMessageSeq === row.seq
  const editable = canEditMessage && editingMessageSeq == null && row.source?.kind === 'user' && !row.via
    && row.source.principal == null && !hasRest && !isReferenceRequest(row.source.rpcId)
    && Number.isSafeInteger(row.seq) && row.seq > 0 && row.text.trim() !== '' && copyText === row.text
    && (revealedSecrets.size === 0 || copyableUserText(row.text) === row.text)
    && (!hasAttachments || row.attachments.every(block => Boolean(block.attachment?.attachmentId)))
  if (classic) {
    return h('div', {
      ref: container,
      className: 'dsb-dsh-user',
      'data-bt-flow-kind': 'user',
      'data-open': toolsOpen || undefined,
      ...messageAnchor(sessionId, row.turn, 'prompt', sessionEventMessageId(row.seq)),
    },
    h('div', { className: 'dsb-dsh-user-stack', 'data-editing': editing || undefined },
      h(UserAttachments, { attachments: row.attachments, sessionId, parent, mode, ancestors }),
      editing ? h(AgentMessageEditor, {
        key: `${sessionId}:${row.seq}`,
        initial: row.text,
        prefs: roster?.prefs,
        blocked: !canEditMessage,
        onSubmit: async edit => {
          await actions.editAgentMessage(sessionId, { seq: row.seq, ...edit })
          onEndMessageEdit(row.seq)
        },
        onCancel: () => {
          onEndMessageEdit(row.seq)
          requestAnimationFrame(() => editTrigger.current?.focus({ preventScroll: true }))
        },
      }) : (row.text !== '' || hasRest) ? h('div', {
        className: 'dsb-dsh-user-bubble',
        title: timeTitle,
        'data-folded': folded || undefined,
        'data-text-interaction-source': row.text !== '' ? '' : undefined,
        onClick: tapTools,
      },
      row.text !== '' ? (control ? h('div', { className: 'bt-fold-body' }, body) : body) : null,
      row.text !== '' ? control : null,
      restBlocks) : null,
      refLine),
    (row.text !== '' || sentAt) ? h('div', { className: 'dsb-dsh-user-actions', 'data-editing': editing || undefined },
      sentAt ? h('span', { className: 'dsb-dsh-msg-time', title: timeTitle }, sentAt) : null,
      row.text !== '' ? h(CopyTextButton, { text: copyText, className: 'dsb-dsh-act-btn' }) : null,
      editable || editing ? h(EditMessageMenu, {
        hidden: editing, trigger: editTrigger, onEdit: () => onBeginMessageEdit(row.seq),
      }) : null) : null)
  }
  return h('div', { ref: container, className: 'bt-umsg', ...messageAnchor(sessionId, row.turn, 'prompt', sessionEventMessageId(row.seq)) },
    h('div', { className: 'bt-ustack' },
      h(UserAttachments, { attachments: row.attachments, sessionId, parent, mode, ancestors }),
      (row.text !== '' || hasRest) ? h('div', { className: 'bt-ubody', title: timeTitle, 'data-folded': folded || undefined, 'data-text-interaction-source': row.text !== '' ? '' : undefined, onClick: tapTools },
        row.text !== '' ? (control ? h('div', { className: 'bt-fold-body' }, body) : body) : null,
        row.text !== '' ? control : null,
        restBlocks) : null,
      refLine,
      (sentAt || row.via) ? h('div', { className: 'bt-utime', title: timeTitle },
        row.via ? h(ViaTag, { via: row.via }) : null,
        sentAt) : null),
    row.text === '' ? null : h('div', { className: 'bt-utools', 'data-open': toolsOpen || undefined }, h(CopyTextButton, { text: copyText })))
})

const CompactionRow = memo(function CompactionRow({ row }) {
  const [open, setOpen] = useState(false)
  const hasSummary = typeof row.summary === 'string' && row.summary !== ''
  const label = Number.isInteger(row.shadowedItemCount) && row.shadowedItemCount > 0
    ? t('{count} earlier messages compacted', { count: row.shadowedItemCount })
    : t('Conversation compacted')
  return h('div', { className: 'dsb-compaction', role: 'separator', 'data-open': open || undefined },
    h('div', { className: 'dsb-compaction-bar' },
      hasSummary
        ? h('button', {
          type: 'button',
          className: 'dsb-compaction-pill',
          'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        },
        h('span', null, label),
        h('span', { className: 'dsb-compaction-chev', 'aria-hidden': true }, h(ChevronRightIcon)))
        : h('span', { className: 'dsb-compaction-pill', 'data-static': '' }, label)),
    open && hasSummary ? h('div', { className: 'dsb-compaction-summary' }, row.summary) : null)
})

function AgentWorkEventRow({ row, sessionId, sender, prefix, roster, actions, useWork, readOnly }) {
  const [open, setOpen] = useState(false)
  const work = useWork(state => state.agentDelegations?.find(item =>
    item.id === row.workId && item.targetBotId === sender.id
    && item.requester?.kind === 'agent' && item.requester.sessionId === sessionId
    && row.agentRequester.sessionId === sessionId && item.requester.agentId === row.agentRequester.agentId))
  const target = roster.byId?.[sender.id]
  const available = work && target && target.private !== true
  return h(Fragment, null,
    h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', title: sender.name, 'aria-expanded': open, onClick: () => setOpen(value => !value) },
        h('span', null, prefix), h(BotMark, { bot: sender, size: 16 }), h('span', { className: 'bt-event-name' }, sender.name))),
    open ? h('div', { className: 'bt-agent-work-tail' }, available
      ? h(AgentWorkCard, { work, sessionId, actions, readOnly: readOnly || Boolean(roster.readOnly), inline: true })
      : h('p', { className: 'bt-agent-work-note', role: 'status' }, t('Agent work is no longer available.'))) : null)
}

const SessionEventRow = memo(function SessionEventRow({ row, selfId, sessionId, roster, actions, useWork, readOnly }) {
  switch (row.eventKind) {
    case 'update': return h('div', { className: 'bt-event' }, t('Profile updated'))
    case 'resume': return h('div', { className: 'bt-event' }, t('Picked up its work after a restart'))
    case 'retry': return h('div', { className: 'bt-event' }, t('Asked to make the tool call it wrote as text'))
    case 'continue': return h('div', { className: 'bt-event' }, t('Went on after the failed turn'))
    case 'schedule': {
      const label = row.text ? t('Scheduled task: {text}', { text: row.text }) : t('Routine started')
      const body = typeof row.fullText === 'string' ? row.fullText.trim() : ''
      if (body === '') return h('div', { className: 'bt-event' }, label)
      return h('details', { className: 'dsb-trigger-row dsb-schedule-trigger', 'data-turn-trigger': 'schedule' },
        h('summary', { className: 'dsb-trigger-head' },
          h('span', { className: 'dsb-trigger-title' }, label),
          Number.isFinite(row.time) ? h('span', { className: 'dsb-trigger-time', title: clockLabel(row.time) }, messageClock(row.time)) : null,
          h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
        h('div', { className: 'dsb-trigger-body' }, body))
    }
    case 'report': {
      const room = roster.roomsById?.[row.roomId]
      return h('div', { className: 'bt-event' },
        h('span', null, t('Replies from')),
        room ? h('button', { type: 'button', onClick: () => actions.openSession(room.id) }, h(RoomAvatar, { room, roster, size: 16 }), room.name) : h('span', null, t('a group chat')))
    }
    case 'request':
    case 'reply':
    case 'stopped':
    case 'cancelled':
    case 'note':
    case 'ask_back':
    case 'answer': {
      const sender = roster.byId?.[row.botId] ?? { id: row.botId, name: row.name ?? t('a Bot'), color: 'gray' }
      const prefix = {
        stopped: t('Stopped by'),
        cancelled: t('Cancelled by'),
        note: t('Note from'),
        ask_back: t('Question from'),
        answer: t('Answer from'),
        reply: t('Reply from'),
      }[row.eventKind] ?? t('Message from')
      if (row.agentRequester?.kind === 'agent' && (row.eventKind === 'reply' || row.eventKind === 'ask_back')) {
        return h(AgentWorkEventRow, {
          key: `${sessionId}:${row.workId}:${row.botId}`,
          row, sessionId, sender, prefix, roster, actions, useWork, readOnly,
        })
      }
      return h('div', { className: 'bt-event' },
        h('button', { type: 'button', className: 'bt-event-whole', title: sender.name, onClick: () => { if (selfId && sender.id) actions.openExchange(selfId, sender.id) } },
          h('span', null, prefix), h(BotMark, { bot: sender, size: 16 }), h('span', { className: 'bt-event-name' }, sender.name)))
    }
    default: return null
  }
})

function triggerTitle(row) {
  switch (row.triggerKind) {
    case 'continue': return t('Continued')
    case 'goal': return t('Goal update')
    case 'github': return t('GitHub event')
    case 'webhook': return t('Webhook event')
    case 'job': return t('Background job update')
    case 'plugin': return t('Plugin trigger')
    case 'team': return t('Team message')
    case 'agent': return t('Agent message')
    case 'subagent': {
      switch (row.stopReason) {
        case 'completed': return t('Subagent completed')
        case 'aborted': return t('Subagent stopped')
        case 'error': return t('Subagent failed')
        case 'max-tokens': return t('Subagent reached output limit')
        case 'refusal': return t('Subagent refused')
        default: return t('Subagent finished')
      }
    }
    default: return t('Triggered turn')
  }
}

const TurnTriggerRow = memo(function TurnTriggerRow({ row }) {
  const title = triggerTitle(row)
  if (row.compact) {
    return h('div', { className: 'dsb-trigger-compact', 'data-turn-trigger': row.triggerKind, role: 'status' }, title)
  }
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  const hasTime = Number.isFinite(row.time)
  return h('details', { className: 'dsb-trigger-row', 'data-turn-trigger': row.triggerKind },
    h('summary', { className: 'dsb-trigger-head' },
      h('span', { className: 'dsb-trigger-title' }, title),
      hasTime ? h('span', { className: 'dsb-trigger-time', title: clockLabel(row.time) }, messageClock(row.time)) : null,
      h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    body !== '' ? h('div', { className: 'dsb-trigger-body' }, body) : null)
})

const ContextInjectionRow = memo(function ContextInjectionRow({ row }) {
  const role = row.producer?.role === 'recall' ? 'recall' : 'inject'
  const label = row.producer?.label || row.source?.kind || ''
  const title = role === 'recall' ? t('Recalled context') : t('Injected context')
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  return h('details', { className: 'dsb-ctx-row', 'data-context-role': role, 'data-context-source': label || undefined },
    h('summary', { className: 'dsb-ctx-head' },
      h('span', { className: 'dsb-ctx-title' }, title),
      label ? h('span', { className: 'dsb-ctx-source' }, label) : null,
      h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    body !== '' ? h('div', { className: 'dsb-ctx-body' }, body) : null)
})

const TurnStatusRow = memo(function TurnStatusRow({ row }) {
  if (row.statusKind === 'max-tokens') {
    return h('div', { className: 'dsb-turn-status is-warn', 'data-turn-status': 'max-tokens', role: 'status' },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Output token limit reached — send "continue" to resume')))
  }
  if (row.statusKind === 'aborted') {
    return h('div', { className: 'dsb-turn-status is-stopped', 'data-turn-status': 'aborted', role: 'status' },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Stopped')))
  }
  return null
})

function retrySeconds(ms) {
  return Math.max(1, Math.ceil(Math.max(0, ms) / 1000))
}

function sanitizedRetryFailure(failure) {
  if (!failure || typeof failure !== 'object') return typeof failure === 'string' ? failure : ''
  if (failure.code === 'AUTH') return t('Authentication failed')
  return failure.message || failure.code || ''
}

const ModelRetryRow = memo(function ModelRetryRow({ row, onInspect }) {
  const current = row.current ?? row.attempts?.[row.attempts.length - 1]
  const delayMs = Number.isFinite(current?.delayMs) ? Math.max(0, current.delayMs) : 0
  const active = current?.retryState === 'scheduled'
  const deadline = useMemo(
    () => (Number.isFinite(current?.nextAt) ? current.nextAt : Date.now() + delayMs),
    [current?.nextAt, delayMs, current?.seq],
  )
  const [remainingSeconds, setRemainingSeconds] = useState(() => retrySeconds(deadline - Date.now()))

  useEffect(() => {
    setRemainingSeconds(retrySeconds(deadline - Date.now()))
    if (!active) return undefined
    const tickCountdown = () => {
      const next = retrySeconds(deadline - Date.now())
      setRemainingSeconds(prev => (prev === next ? prev : next))
      return next
    }
    if (tickCountdown() <= 1) return undefined
    const timer = setInterval(() => {
      if (tickCountdown() <= 1) clearInterval(timer)
    }, 250)
    return () => clearInterval(timer)
  }, [active, deadline])

  if (!current) return null
  const attempt = current.retry ?? 1
  const maxLabel = current.mode === 'normal' && Number.isInteger(current.maxRetries) ? String(current.maxRetries) : '∞'
  const seconds = active ? remainingSeconds : retrySeconds(delayMs)
  const summaryText = active
    ? (Number.isFinite(current.delayMs) || Number.isFinite(current.nextAt)
        ? t('Retrying ({attempt}/{max}) in {seconds}s…', { attempt, max: maxLabel, seconds })
        : t('Retry scheduled'))
    : current.retryState === 'cancelled'
      ? t('Retry cancelled ({attempt}/{max})', { attempt, max: maxLabel })
      : t('Retried ({attempt}/{max}) after {seconds}s', { attempt, max: maxLabel, seconds })
  const failureDetail = sanitizedRetryFailure(current.failure)

  return h('details', {
    className: 'dsb-retry-row',
    'data-active': active ? '' : undefined,
    'data-retry-state': current.retryState,
  },
  h('summary', { className: 'dsb-retry-summary' },
    h('span', { className: 'dsb-retry-dot', 'aria-hidden': true }),
    h('span', { className: 'dsb-retry-text', role: 'status' }, summaryText),
    h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
  h('div', { className: 'dsb-retry-details' },
    h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Delay')),
      h('span', null, `${Math.round(delayMs)} ms`)),
    failureDetail ? h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Reason')),
      h('span', null, failureDetail)) : null,
    onInspect ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onInspect }, t('Inspect')) : null))
})

function SpeakerHead({ bot, time }) {
  return h('div', { className: 'bt-group-name' },
    h('span', { className: 'bt-lead' }, h(BotMark, { bot, size: 22 })), bot.name,
    Number.isFinite(time) ? h('span', { className: 'bt-group-time', title: clockLabel(time) }, messageClock(time)) : null)
}

const INLINE_IMAGE_MIME_RE = /^image\/[a-z\d.+-]+$/i
const MAX_TURN_THINKING_CACHE = 500
const turnThinkingCache = new Map()
const turnThinkingInflight = new Map()

function readCachedTurnThinking(key) {
  if (!turnThinkingCache.has(key)) return undefined
  const value = turnThinkingCache.get(key)
  turnThinkingCache.delete(key)
  turnThinkingCache.set(key, value)
  return value
}

function writeCachedTurnThinking(key, ms) {
  if (turnThinkingCache.has(key)) turnThinkingCache.delete(key)
  turnThinkingCache.set(key, ms)
  if (turnThinkingCache.size > MAX_TURN_THINKING_CACHE) {
    const oldest = turnThinkingCache.keys().next().value
    if (oldest !== undefined) turnThinkingCache.delete(oldest)
  }
}

function fetchTurnThinkingMs(sessionId, turn) {
  const key = `${sessionId}:${turn}`
  const cached = readCachedTurnThinking(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const inflight = turnThinkingInflight.get(key)
  if (inflight) return inflight
  const promise = Promise.resolve(call('thinking', { sessionId, turn }))
    .then((res) => {
      const ms = Number.isFinite(res?.ms) ? res.ms : undefined
      if (ms !== undefined) writeCachedTurnThinking(key, ms)
      return ms
    })
    .catch(() => undefined)
    .finally(() => {
      if (turnThinkingInflight.get(key) === promise) turnThinkingInflight.delete(key)
    })
  turnThinkingInflight.set(key, promise)
  return promise
}

function AssistantImages({ images, sessionId, parent, mode, ancestors }) {
  const files = useMemo(() => {
    if (!Array.isArray(images) || images.length === 0) return []
    const out = []
    for (let index = 0; index < images.length; index += 1) {
      const block = images[index]
      if (block?.attachment) {
        out.push({ key: block.attachment.attachmentId ?? `asst-img:${index}`, file: block.attachment })
      } else if (
        typeof block?.data === 'string'
        && block.data !== ''
        && typeof block?.mediaType === 'string'
        && INLINE_IMAGE_MIME_RE.test(block.mediaType)
      ) {
        const previewUrl = buildImageUrl(block.mediaType, block.data, { blob: false }).url
        out.push({ key: `asst-inline:${index}:${block.name ?? ''}:${block.data.length}`, file: { name: block.name || t('Image'), previewUrl } })
      }
    }
    return out
  }, [images])
  if (files.length === 0) return null
  return h('div', { className: 'dsb-asst-images' }, files.map(({ key, file }) => h(UserImageThumb, {
    key,
    sessionId,
    parent,
    mode,
    ancestors,
    attachment: file,
  })))
}

function ReplyActionsMenu({ actions, sessionId, atSeq }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(224, 'left')
  const [forking, setForking] = useState(false)
  const label = t('Message actions')
  useEffect(() => {
    if (isOpen) menu.current?.querySelector('[role="menuitem"]')?.focus()
  }, [isOpen, menu])
  const fork = async () => {
    if (leaving || forking) return
    close()
    button.current?.focus({ preventScroll: true })
    setForking(true)
    try {
      await actions.forkSession(sessionId, { atSeq, settledAtReply: true })
    } catch (error) {
      actions.reportError?.(error, 'session-fork')
    } finally {
      setForking(false)
    }
  }
  return h(Fragment, null,
    h('button', {
      ref: button,
      type: 'button',
      className: 'dsb-dsh-act-btn',
      title: label,
      'aria-label': label,
      'aria-haspopup': 'menu',
      'aria-expanded': isOpen,
      'aria-disabled': forking || undefined,
      onClick: () => { if (!forking) (isOpen ? close : open)() },
    }, h(DotsIcon)),
    h(PopoverMenu, { menuRef: menu, place: shownPlace, leaving, label },
      h('button', { type: 'button', role: 'menuitem', onClick: fork },
        h(DuplicateIcon), h('span', { className: 'bt-menu-label' }, t('Branch into a new conversation')))))
}

const AssistantRow = memo(function AssistantRow({
  row, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic = false, readOnly = false,
  groupPart = 'full', showReplyActions, canChangeMessageHistory,
  onOpenFile, onRevealFolder, fileMentions,
  isTurnFinalAssistant = true,
  feedbackAvailable = false, feedbackItem = null, feedbackPending = false, feedbackConfirmed = false, onSelectFeedback, onRetractFeedback,
}) {
  const showThinking = thinkingShown(roster.prefs)
  const selfId = bot?.id ?? sessionId
  const flat = layoutOf(roster.prefs) === 'flat'
  const reactionId = useMemo(
    () => (row.streaming ? null : botReactionIdentity({
      partSessionId: sessionId,
      sessionId,
      roster,
      seq: row.seq,
      turn: row.turn,
      step: row.step,
      time: row.time,
    })),
    [row.streaming, sessionId, roster, row.seq, row.turn, row.step, row.time],
  )
  const msgKey = reactionId?.key
  const legacyMsgKeys = reactionId?.legacy
  const classicBodyRef = useRef(null)

  const hasThinking = groupPart !== 'reply' && showThinking && row.reasoning !== ''
  const hasActivity = groupPart !== 'reply' && showThinking && row.activity.length > 0
  const hasTexts = groupPart !== 'reasoning' && row.texts.length > 0
  const hasImages = groupPart !== 'reasoning' && Array.isArray(row.images) && row.images.length > 0
  // Only the primary (final) reasoning row in a multi-step turn displays the cumulative turn total;
  // earlier steps show their own step duration so a 2-step turn does not repeat the same total twice.
  const showCumulativeTurnMs = row.isPrimaryTurnThinking !== false
  // When a multi-step turn was sliced by window pagination (`turnHasStart === false`),
  // fetch the host's exact cumulative turn thinking duration via a shared per-turn LRU cache + inflight dedup.
  const needHostThinkingMs = hasThinking && !row.thinkingLive && !classic && showCumulativeTurnMs && row.turnHasStart === false && Number.isInteger(row.turn) && Boolean(sessionId)
  const thinkingKey = needHostThinkingMs ? `${sessionId}:${row.turn}` : ''
  const [fetchedTurnMs, setFetchedTurnMs] = useState(() => (thinkingKey ? readCachedTurnThinking(thinkingKey) : undefined))
  useEffect(() => {
    if (!needHostThinkingMs) { setFetchedTurnMs(undefined); return undefined }
    const cached = readCachedTurnThinking(thinkingKey)
    if (cached !== undefined) { setFetchedTurnMs(cached); return undefined }
    let alive = true
    void fetchTurnThinkingMs(sessionId, row.turn).then((ms) => {
      if (alive && ms !== undefined) setFetchedTurnMs(ms)
    })
    return () => { alive = false }
  }, [needHostThinkingMs, thinkingKey, sessionId, row.turn])
  if (!hasThinking && !hasActivity && !hasTexts && !hasImages) return null
  const rawLiveAt = row.thinkingLive ? thinkingAt?.[row.attemptId ?? 'live'] : undefined
  const liveAt = typeof rawLiveAt === 'number' ? rawLiveAt - (row.priorReasoningMs ?? 0) : undefined
  const settledThinkingMs = showCumulativeTurnMs ? (fetchedTurnMs ?? row.turnReasoningMs ?? row.reasoningMs) : row.reasoningMs
  const imageNodes = hasImages ? h(AssistantImages, { images: row.images, sessionId, parent, mode, ancestors }) : null
  const fileSources = (hasTexts || hasImages) && row.fileSources?.length
    ? h(FileSources, { sources: row.fileSources }) : null
  const activityViewKey = `act:${sessionId}:${row.turn ?? row.seq ?? row.attemptId ?? 'live'}`
  if (classic) {
    const combinedText = row.texts.join('\n\n')
    const mdLabels = { code: { copyLabel: t('Copy'), copiedLabel: t('Copied') } }
    const hasTime = Number.isFinite(row.time)
    const showActions = showReplyActions && !row.streaming
    const showFeedback = isTurnFinalAssistant && !row.streaming && feedbackAvailable && typeof row.messageId === 'string' && row.messageId !== ''
    return h(Fragment, null,
      hasActivity ? h(AgentActivityRow, { lines: row.activity, viewKey: activityViewKey }) : null,
      hasThinking ? h(ThinkingRow, {
        text: row.reasoning,
        live: row.thinkingLive,
        viewKey: `${sessionId}:${row.turn ?? 't'}:${row.step ?? row.seq ?? row.attemptId ?? 'live'}`,
        textInteractionSource: !row.streaming,
        ...(row.thinkingLive ? { at: liveAt } : { ms: settledThinkingMs }),
      }) : null,
      (hasTexts || hasImages) ? h('div', {
        className: 'dsb-dsh-asst',
        'data-bt-flow-kind': 'assistant',
        'data-streaming': row.streaming ? '' : undefined,
        ...messageAnchor(sessionId, row.turn, 'response', sessionEventMessageId(row.seq)),
      },
      h('div', {
        ref: classicBodyRef,
        className: 'dsb-dsh-asst-body',
        'data-text-interaction-source': !row.streaming && hasTexts ? '' : undefined,
      },
      h(MarkdownImageSession.Provider, { value: sessionId },
        row.texts.map((text, index) => h(MarkdownText, {
          key: index,
          text: normalizeFileLinks(text),
          labels: mdLabels,
          streaming: row.streaming && index === row.texts.length - 1,
          onOpenFile,
          onRevealFolder,
          fileMentions,
        }))),
      imageNodes),
      fileSources,
      hasTexts ? h(ReplyGuide, { box: classicBodyRef, active: showActions }) : null,
      showActions ? h('div', { className: 'dsb-dsh-asst-actions' },
        hasTexts ? h(CopyTextButton, { text: combinedText, className: 'dsb-dsh-act-btn' }) : null,
        hasTexts ? h(ReadAloudButton, { text: combinedText, prefs: roster.prefs, actions, sessionId, className: 'dsb-dsh-act-btn' }) : null,
        showFeedback ? h(ClassicFeedbackActions, {
          messageId: row.messageId,
          item: feedbackItem,
          pending: feedbackPending,
          confirmed: feedbackConfirmed,
          readOnly: Boolean(readOnly || roster?.readOnly),
          onSelect: onSelectFeedback,
          onRetract: onRetractFeedback,
        }) : null,
        canChangeMessageHistory && row.forkAtSeq !== undefined && typeof actions.forkSession === 'function'
          ? h(ReplyActionsMenu, { actions, sessionId, atSeq: row.forkAtSeq }) : null,
        hasTime ? h('span', { className: 'dsb-dsh-msg-time dsb-dsh-asst-time', title: clockLabel(row.time) }, messageClock(row.time)) : null) : null) : null)
  }
  return h(Fragment, null,
    showSpeaker && flat && bot ? h(SpeakerHead, { bot, time: row.time }) : null,
    hasActivity ? h(AgentActivityRow, { lines: row.activity, viewKey: activityViewKey }) : null,
    hasThinking ? h(ThinkingRow, {
      text: row.reasoning,
      live: row.thinkingLive,
      viewKey: `${sessionId}:${row.turn ?? 't'}:${row.step ?? row.seq ?? row.attemptId ?? 'live'}`,
      textInteractionSource: !row.streaming,
      ...(row.thinkingLive ? { at: liveAt } : { ms: settledThinkingMs }),
    }) : null,
    hasTexts ? h(MarkdownImageSession.Provider, { value: sessionId }, h(Bubbles, {
      texts: row.texts,
      roster,
      selfId,
      actions,
      streaming: row.streaming,
      sessionId,
      turn: row.turn,
      messageId: sessionEventMessageId(row.seq),
      msgKey,
      legacyMsgKeys,
      mentions: fileMentions,
      useUi,
      lang,
      fold: FOLD_HUGE,
      time: flat || row.streaming || hasImages ? undefined : row.time,
      mentionTime: row.time,
      mentionRefsByText: row.mentionRefsByText,
      textInteractionSource: !row.streaming,
    })) : null,
    imageNodes ? h('div', { className: 'bt-astack dsb-asst-img-stack' },
      imageNodes,
      !flat && !row.streaming && Number.isFinite(row.time)
        ? h('div', { className: 'bt-utime', title: clockLabel(row.time) }, messageClock(row.time))
        : null) : null,
    fileSources)
})

const TurnErrorRow = memo(function TurnErrorRow({ row, bot, sessionId, useRoster, useTurnClock, actions }) {
  if (typeof useRoster === 'function' && typeof useTurnClock === 'function') {
    return h(FailureCell, {
      node: { data: { ...row.error, turn: row.turn, seq: row.seq } },
      sessionId,
      useRoster,
      useTurnClock,
      actions,
    })
  }
  const code = row.error?.code ?? ''
  const text = failureText(code, { name: bot?.name ?? t('This Bot'), provider: t('The model service'), status: row.error?.status })
  const title = isAuthLikeFailure(code, row.error?.status) ? code : (row.error?.message || code || undefined)
  return h('div', { className: 'bt-fail', 'data-settled': '', role: 'status', title },
    h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-dot', 'aria-hidden': true }), h('span', { className: 'bt-fail-text' }, text)),
    typeof actions?.openSessionTrace === 'function' ? h('div', { className: 'bt-fail-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSessionTrace(sessionId, { turn: row.turn, seq: row.seq }) }, t('Inspect'))) : null)
})


// Returns true if the tool call tree (root or any nested PTC sub-call) contains a
// Bot-level tool rendered by MoMo bot's `ToolCell`.
function hasBotToolInTree(block) {
  if (!block || typeof isBotTool !== 'function') return false
  const seen = new Set()
  const stack = [block]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || seen.has(cur)) continue
    seen.add(cur)
    const name = cur.name || cur.call?.name || ''
    if (name !== '' && isBotTool(name)) return true
    if (Array.isArray(cur.subCalls)) {
      for (const child of cur.subCalls) stack.push(child)
    }
  }
  return false
}

// A tool row, memoized like the message rows: the fallback closures exist only when the
// row itself renders, so a committed tool card renders once per roster or language change
// and never per stream chunk. `lang` rides along because the cards carry translated copy.
const SessionToolRow = memo(function SessionToolRow({
  row, classic = false, cwd, sessionId, bot, roster, actions, registry,
  loadImage, feed, readOnly, compactTools, subagentCatalog, onOpenSubagent,
  useRoster, useUi, useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
}) {
  const toolHooks = useMemo(
    () => ({ useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer }),
    [useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer],
  )
  // Bot DM mode delegates the full call tree (including PTC sub-calls) to MoMo bot's
  // `ToolCell`, matching plugin mode: only Bot-level cards/events draw while non-Bot
  // and MCP tools stay quiet in the transcript and report running phrases via live notes.
  if (!classic) {
    const callId = row.block?.callId || row.callId || ''
    return h('div', {
      className: 'dsb-tool-wrap',
      'data-bt-anchor-key': callId ? `call:${callId}` : undefined,
      'data-bt-call-id': callId || undefined,
    }, h(ToolCell, {
      node: {
        key: callId || row.key,
        data: { root: row.block },
        location: { turn: { turn: row.turn } },
      },
      sessionId,
      useRoster,
      useUi,
      useWork,
      useHeldCards,
      useBrowserHolds,
      useBrowserTabs,
      useBrowserPages,
      useComputer,
      actions,
    }))
  }

  const renderToolFallback = (ownerProps) => {
    if (isComputerToolName(ownerProps.toolName)) {
      return h(ComputerToolView, ownerProps)
    }
    if (typeof isBotTool === 'function' && isBotTool(ownerProps.toolName)) {
      if (ownerProps.toolName === 'show_view' && ownerProps.phase === 'preparing') {
        return h(GenericToolCard, ownerProps)
      }
      return h(ToolCell, {
        node: {
          key: ownerProps.callId || row.key,
          data: { root: { ...ownerProps.block, subCalls: [] } },
          location: { turn: { turn: row.turn } },
        },
        sessionId,
        useRoster,
        useUi,
        useWork,
        useHeldCards,
        useBrowserHolds,
        useBrowserTabs,
        useBrowserPages,
        useComputer,
        actions,
      })
    }
    return h(GenericToolCard, ownerProps)
  }

  return h(ToolCallCard, {
    entry: row,
    compactTools,
    cwd,
    openFile: actions?.openFile,
    loadImage,
    sessionId,
    botId: bot?.id,
    roster,
    actions,
    feed,
    readOnly,
    hooks: toolHooks,
    subagentCatalog,
    onOpenSubagent,
    registry,
    fallback: renderToolFallback,
  })
})

/**
 * Renders the projected DM session transcript (earlier segments via EarlierParts,
 * time separators, user messages, settled card replies, thinking, Markdown replies,
 * tool call cards via `tool.call.toolview` / MoMo bot `ToolCell` / `GenericToolCard`,
 * compaction checkpoints, Bot/schedule events, and failed turns).
 */
const COLLAPSED_DELIVERABLES = 4

const OpenExternalDeliverableIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

const DeliverablesRow = memo(function DeliverablesRow({ row, sessionId, cwd, onOpenFile, onRevealFolder, actions }) {
  const [expanded, setExpanded] = useState(false)
  const files = Array.isArray(row.files) ? row.files : []
  if (files.length === 0) return null
  const collapsible = files.length > COLLAPSED_DELIVERABLES
  const visibleFiles = collapsible && !expanded ? files.slice(0, COLLAPSED_DELIVERABLES) : files

  const openExternal = (filePath) => {
    if (!sessionId || !filePath) return
    void call('workspace-open', {
      sessionId,
      path: filePath,
      action: 'open',
      ...(cwd ? { expectedRoot: cwd } : {}),
    }).catch(() => { actions?.notice?.(t('Could not open this file')) })
  }

  const revealInFolder = (filePath) => {
    if (!filePath) return
    if (sessionId) {
      void call('workspace-open', {
        sessionId,
        path: filePath,
        action: 'reveal',
        ...(cwd ? { expectedRoot: cwd } : {}),
      }).catch(() => {
        if (typeof onRevealFolder === 'function') onRevealFolder(filePath)
        else actions?.notice?.(t('Could not reveal this file'))
      })
      return
    }
    onRevealFolder?.(filePath)
  }

  return h('div', {
    className: 'dsb-deliverables', role: 'region', 'aria-label': t('Delivered files'),
    ...messageAnchor(sessionId, row.turn, 'response', sessionEventMessageId(row.seq)),
  },
    visibleFiles.map((file, index) => {
      const fileIndex = Number.isInteger(file.index) ? file.index : index
      const name = String(file.path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || file.path
      const actionUrl = sessionId && Number.isInteger(row.seq)
        ? `present://file?sessionId=${encodeURIComponent(sessionId)}&seq=${row.seq}&index=${fileIndex}`
        : ''
      const key = `${sessionId}:${row.seq}:${fileIndex}:${file.path}`
      const card = h('div', { key, className: 'dsb-deliverable' },
        h('span', { className: 'dsb-deliverable-icon', 'aria-hidden': true }, h(FileIcon)),
        h('span', { className: 'dsb-deliverable-text' },
          typeof onOpenFile === 'function'
            ? h('button', {
              type: 'button',
              className: 'dsb-deliverable-link',
              title: file.path,
              onClick: () => onOpenFile(file.path),
            }, name)
            : h('span', { className: 'dsb-deliverable-name', title: file.path }, name),
          file.description ? h('span', { className: 'dsb-deliverable-desc' }, file.description) : null),
        h('div', { className: 'dsb-deliverable-actions' },
          (sessionId || typeof onRevealFolder === 'function') ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-deliverable-act',
            'data-deliverable-action': 'reveal',
            'aria-label': t('Reveal in folder'),
            title: t('Reveal in folder'),
            onClick: () => revealInFolder(file.path),
          }, h(FolderIcon)) : null,
          sessionId ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-deliverable-act',
            'data-deliverable-action': 'open-external',
            'aria-label': t('Open externally'),
            title: t('Open externally'),
            onClick: () => openExternal(file.path),
          }, h(OpenExternalDeliverableIcon)) : null,
          actionUrl ? h(SaveFileAction, { actionUrl }) : null))
      return actionUrl && /\.(?:png|jpe?g|gif|webp)$/i.test(name)
        ? h(DeliveredImage, { key, card, actionUrl, name, description: file.description })
        : card
    }),
    collapsible ? h('button', {
      type: 'button',
      className: 'dsb-deliverables-toggle',
      'aria-expanded': expanded,
      onClick: () => setExpanded(value => !value),
    },
    h('span', null, expanded ? t('Show fewer files') : t('Show all {count} files', { count: files.length })),
    expanded ? h(ChevronUpIcon) : h(ChevronDownIcon)) : null)
})

function turnFactsSignature(facts) {
  if (!facts?.turns && !Array.isArray(facts?.userMessages)) return ''
  const parts = [`open:${facts.openTurn ?? ''}`]
  if (facts.workflowCaptureTurn !== undefined) parts.push('capture:' + facts.workflowCaptureTurn)
  if (facts.workflowActivity) parts.push(`workflow:${facts.workflowActivity.turn}:${facts.workflowActivity.key}`)
  for (const entry of facts.turns?.values() ?? []) {
    const replyLen = facts.closingReplies?.get(entry.turn)?.length ?? 0
    parts.push(`${entry.turn}:${entry.status}:${entry.start?.seq ?? ''}:${entry.start?.time ?? ''}:${entry.end?.seq ?? ''}:${entry.end?.time ?? ''}:${replyLen}`)
  }
  const users = Array.isArray(facts.userMessages) ? facts.userMessages : []
  if (users.length > 0) {
    const lastUser = users[users.length - 1]
    parts.push(`users:${users.length}:${lastUser?.seq ?? ''}:${lastUser?.time ?? ''}`)
  }
  return parts.join('|')
}

const SessionChangesRow = memo(function SessionChangesRow({ row, sessionId, actions }) {
  const [changes, setChanges] = useState(null)
  useEffect(() => {
    if (!sessionId || !Number.isInteger(row.seq)) return undefined
    let alive = true
    void call('workspace-changes', { sessionId, seq: row.seq })
      .then((res) => {
        if (!alive || !Array.isArray(res?.files) || res.files.length === 0) return
        setChanges({
          sessionId,
          seq: row.seq,
          turn: res.turn,
          total: res.total,
          added: res.added,
          deleted: res.deleted,
          files: res.files.map((file, idx) => ({
            index: Number.isInteger(file.index) ? file.index : idx,
            path: file.display ?? file.path,
            rawPath: file.path,
            added: file.added,
            deleted: file.deleted,
            ...(file.binary === true ? { binary: true } : {}),
            ...(file.oversized === true ? { oversized: true } : {}),
          })),
        })
      })
      .catch(() => { /* stale or disposed session summary stays hidden */ })
    return () => { alive = false }
  }, [sessionId, row.seq])
  return changes ? h(ChangesCard, { changes, actions }) : null
})

const TurnTailRow = memo(function TurnTailRow({ row, sessionId, useRoster, useWork, actions }) {
  const hasFacts = typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  return h(Fragment, null,
    hasFacts ? h(BtwTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }) : null,
    hasFacts ? h(LearningTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }) : null,
    h(AgentWorkTurnTail, { turn: row.turnInfo, sessionId, useRoster, useWork, actions }),
    h(WorkflowTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }))
})

export const TurnProcessBar = memo(function TurnProcessBar({ group, children }) {
  const autoOpen = Boolean(group.running || group.errored)
  const [override, setOverride] = useState(null)
  const open = override !== null ? override : autoOpen
  const toggle = () => setOverride(prev => !(prev !== null ? prev : autoOpen))
  const duration = Number.isFinite(group.durationMs) && group.durationMs >= 1000
    ? elapsedLabel(group.durationMs)
    : ''
  const primaryLabel = group.running
    ? t('Working…')
    : (group.toolCount > 0 && group.toolCount === group.stepCount
      ? (group.toolCount === 1 ? t('1 tool call') : t('{count} tool calls', { count: group.toolCount }))
      : (group.stepCount === 1 ? t('1 step') : t('{count} steps', { count: group.stepCount })))
  const showToolBadge = group.toolCount > 0 && (group.running || group.toolCount !== group.stepCount)

  return h('div', {
    className: 'dsb-turn-proc',
    'data-turn-process': String(group.turn),
    'data-open': open ? '' : undefined,
    'data-running': group.running ? '' : undefined,
    'data-errored': group.errored ? '' : undefined,
  },
  h('button', {
    type: 'button',
    className: 'dsb-turn-proc-head',
    'aria-expanded': open,
    onClick: toggle,
  },
  h('span', { className: 'dsb-turn-proc-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
  group.running ? h('span', { className: 'dsb-turn-proc-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-turn-proc-label' }, primaryLabel),
  showToolBadge ? h('span', { className: 'dsb-tool-pill' },
    group.toolCount === 1 ? t('1 tool') : t('{count} tools', { count: group.toolCount })) : null,
  group.errored ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('Stopped')) : null,
  duration ? h('span', { className: 'dsb-turn-proc-time' }, duration) : null),
  open ? h('div', { className: 'dsb-turn-proc-body' }, children) : null)
})


const EMPTY_SPEAKERS = new Set()

function wrapEarlierBotReply(reply, sessionId, key) {
  return h(MarkdownImageSession.Provider, { value: sessionId, key }, reply)
}

function renderTranscriptRows({
  rows, initialSpeakers = EMPTY_SPEAKERS, initialPrevTime = undefined, canLoadEarlierParts, firstUnreadKey = null, finalAssistantKeyByTurn = null,
  groupPart = 'full', compactContext = false, customAssistant = false, agentCommands = false, canChangeMessageHistory = false,
  canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
  sessionId, bot, roster, mentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock,
  thinkingAt, registry, lang,
  resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
  resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
  selfId, cwd, showThinking,
  openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId = null,
  onSelectFeedback, onRetractFeedback, renderEarlierUserText, renderEarlierUserAttachments, renderEarlierDeliverables,
  parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent, onUseImage,
}) {
  const seenTurnSpeaker = new Set(initialSpeakers)
  let prevTime = initialPrevTime

  return rows.flatMap((row) => {
    if (row.kind === 'part-start') {
      prevTime = undefined
      return [canLoadEarlierParts
        ? h(EarlierParts, {
          key: row.key,
          sessionId,
          roster,
          actions,
          openFile: openSessionFile,
          useUi: resolvedUseUi,
          renderUserAttachments: renderEarlierUserAttachments,
          renderUserText: renderEarlierUserText,
          renderDeliverables: renderEarlierDeliverables,
          wrapBotReply: wrapEarlierBotReply,
        })
        : h(PartLine, { key: row.key, time: row.time })]
    }

    // A Bot condenses its conversation quietly; compaction checkpoints & system context injections belong to Classic mode.
    if (row.kind === 'compaction' && !classic) return []
    if (row.kind === 'context' && !classic) return []

    // Bot DM mode hides settled non-Bot/MCP tools completely and keeps running ones silent
    // (mounted only so `ToolCell` can report live activity phrases via `useLiveNote`).
    let silentTool = false
    if (row.kind === 'tool' && !classic) {
      if (!hasBotToolInTree(row.block)) {
        if (row.block?.kind === 'tool-result') return []
        silentTool = true
      }
    }

    // Track whether a flat-layout turn still needs its opening Bot avatar+name line.
    let showSpeaker = false
    if (row.kind === 'assistant') {
      const visible = (groupPart !== 'reasoning' && (row.texts.length > 0 || (row.images?.length ?? 0) > 0))
        || (groupPart !== 'reply' && showThinking && (row.activity.length > 0 || row.reasoning !== ''))
      if (!visible && !customAssistant) return []
      const turnKey = row.turn ?? row.key
      if (!seenTurnSpeaker.has(turnKey)) {
        seenTurnSpeaker.add(turnKey)
        showSpeaker = true
      }
    }

    const pause = !classic && !silentTool && Number.isFinite(row.time) && (prevTime === undefined || row.time - prevTime >= SEPARATOR_GAP_MS)
    if (!silentTool && Number.isFinite(row.time)) prevTime = row.time

    const renderDefault = () => {
      switch (row.kind) {
        case 'user': return h(UserRow, {
          row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, lang, classic,
          onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder,
          canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
        })
        case 'answer': return h(AnsweredReply, { node: { data: row.data } })
        case 'assistant': {
          const feedbackEnabled = Boolean(classic && !readOnly && !parent)
          const isTurnFinalAssistant = !classic || finalAssistantKeyByTurn === null || !Number.isInteger(row.turn)
            || finalAssistantKeyByTurn.get(row.turn) === row.key
          return h(AssistantRow, {
            row, groupPart, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic, readOnly,
            showReplyActions: !agentCommands || row.isClosingReply === true,
            canChangeMessageHistory,
            onOpenFile: openSessionFile,
            onRevealFolder: revealSessionFolder,
            fileMentions: turnFileMentions.get(row.turn ?? 'none'),
            isTurnFinalAssistant,
            feedbackAvailable: feedbackEnabled && feedback.available,
            feedbackItem: feedbackEnabled && row.messageId ? (feedback.items.get(row.messageId) ?? null) : null,
            feedbackPending: feedbackEnabled && row.messageId ? feedback.pendingIds.has(row.messageId) : false,
            feedbackConfirmed: feedbackEnabled && row.messageId ? confirmedFeedbackId === row.messageId : false,
            onSelectFeedback,
            onRetractFeedback,
          })
        }
        case 'tool': return h(SessionToolRow, {
          row, classic, bot, cwd, sessionId, roster: safeRoster, actions: toolActions, registry, lang,
          loadImage, feed, readOnly, compactTools: agentCommands, subagentCatalog, onOpenSubagent,
          useRoster: resolvedUseRoster, useUi: resolvedUseUi, useWork: resolvedUseWork,
          useHeldCards: resolvedUseHeldCards, useBrowserHolds: resolvedUseBrowserHolds,
          useBrowserTabs: resolvedUseBrowserTabs, useBrowserPages: resolvedUseBrowserPages,
          useComputer: resolvedUseComputer,
        })
        case 'compaction': return h(CompactionRow, { row, lang })
        case 'native-command': return h('div', { className: 'dsb-native-command' }, h('code', { className: 'dsb-cmenu-code' }, `/${row.name}`), h('pre', { className: 'dsb-approval-code' }, row.text))
        case 'event': return h(SessionEventRow, { row, selfId, sessionId, roster, actions, useWork: resolvedUseWork, readOnly, lang })
        case 'generated-image': {
          const rows = row.galleryRows ?? [row]
          const ids = [...new Set(rows.flatMap(item => [item.block?.seq, item.seq]).map(sessionEventMessageId).filter(Boolean))]
          return h('div', messageAnchor(sessionId, row.turn, 'response', ids[0], ids),
            h(GeneratedImageGallery, {
              key: sessionId,
              rows,
              actionProps: { sessionId, parent, mode, ancestors, botId: bot?.id, onUseImage: readOnly ? undefined : onUseImage, loadAttachment: loadAttachmentImage },
            }))
        }
        case 'turn-trigger': return h(TurnTriggerRow, { row, lang })
        case 'context': return agentCommands ? h(ContextRow, { row, compact: compactContext }) : h(ContextInjectionRow, { row, lang })
        case 'turn-status': return h(TurnStatusRow, { row, lang })
        case 'model-retry': return h(ModelRetryRow, {
          row, lang,
          onInspect: typeof actions?.openSessionTrace === 'function' ? () => actions.openSessionTrace(sessionId, { turn: row.turn, seq: row.seq }) : undefined,
        })
        case 'deliverables': return h(DeliverablesRow, { row, sessionId, cwd, onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder, actions, lang })
        case 'changes': return h(SessionChangesRow, { row, sessionId, actions, lang })
        case 'turn-error': return h(TurnErrorRow, { row, bot, sessionId, useRoster, useTurnClock, actions, lang })
        case 'turn-tail': return h(TurnTailRow, { row, sessionId, useRoster: resolvedUseRoster, useWork: resolvedUseWork, actions, lang })
        default: return null
      }
    }

    // The assistant slot still owns each reply once; its reasoning uses our default
    // process view so an extension that replaces the reply is never duplicated.
    if (groupPart === 'reasoning') return [h(Fragment, { key: `${row.key}:reasoning` }, renderDefault())]
    const node = h(SlotOutlet, {
      key: row.key,
      registry,
      name: CHAT_NODE_SLOT,
      slotKey: row.kind,
      resetKey: row.key,
      props: { row, sessionId, bot, roster, actions, useUi, groupPart },
      fallback: renderDefault,
    })

    const showNew = firstUnreadKey !== null && row.key === firstUnreadKey
    if (!pause && !showNew) return [node]
    const out = []
    if (showNew) out.push(h(NewDivider, { key: `${row.key}:new` }))
    if (pause) out.push(h('div', { key: `${row.key}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(row.time)))
    out.push(node)
    return out
  })
}

function renderAgentTranscriptRows(props) {
  const elements = new Map()
  for (const row of props.rows) {
    const modes = row.kind === 'assistant' && !props.customAssistant ? ['reasoning', 'reply'] : ['full']
    for (const groupPart of modes) {
      const nodes = renderTranscriptRows({ ...props, rows: [row], groupPart, compactContext: true })
      if (nodes.length > 0) elements.set(groupPart === 'full' ? row.key : `${row.key}:${groupPart}`, nodes)
    }
  }
  return elements
}

// Advances the tail-reply watermark for a DM session. Prepended historical pages
// (`loadEarlier`), gap-fill backfills (`fillGap`), resync/reconnect snapshots, and
// full reloads (`historyReloaded` / rewound cursor) advance or reset the watermark
// with 0 new arrivals; only newly appended live tail assistant replies increment the pill.
export function advanceReplyWatermark(state, sessionId, ready, rows, options = {}) {
  if (!sessionId || !ready) return { next: state, added: 0 }
  const cursor = Number.isFinite(options?.cursor) ? options.cursor : -1
  const floorSeq = Number.isFinite(options?.floorSeq) ? options.floorSeq : -1
  const reloadEpoch = Number.isFinite(options?.reloadEpoch) ? options.reloadEpoch : 0
  const sameSession = state?.sessionId === sessionId
  const current = sameSession
    ? state
    : { sessionId, maxSeq: null, reloadEpoch }
  let highestRowSeq = 0
  for (const row of rows) {
    if (row.kind === 'assistant' && (row.texts.length > 0 || (row.images?.length ?? 0) > 0) && Number.isFinite(row.seq) && row.seq > highestRowSeq) {
      highestRowSeq = row.seq
    }
  }
  const rewound = current.maxSeq !== null && cursor >= 0 && cursor < current.maxSeq
  const reloaded = sameSession && reloadEpoch !== (current.reloadEpoch ?? 0)
  if (current.maxSeq === null || ((rewound || reloaded) && floorSeq < 0)) {
    const baseline = Math.max(0, highestRowSeq, cursor, floorSeq)
    return { next: { sessionId, maxSeq: baseline, reloadEpoch }, added: 0 }
  }
  let maxSeq = (rewound || reloaded) ? Math.max(0, floorSeq) : Math.max(current.maxSeq, floorSeq)
  let added = 0
  for (const row of rows) {
    if (row.kind === 'assistant' && (row.texts.length > 0 || (row.images?.length ?? 0) > 0) && Number.isFinite(row.seq) && row.seq > maxSeq) {
      added += 1
      maxSeq = row.seq
    }
  }
  if (cursor > maxSeq) maxSeq = cursor
  if (maxSeq === current.maxSeq && reloadEpoch === (current.reloadEpoch ?? 0)) {
    return { next: current, added }
  }
  return { next: { sessionId, maxSeq, reloadEpoch }, added }
}

function renderClassicGroupedRows(props) {
  const segments = groupClassicTurnRows(props.rows)
  return segments.flatMap((seg) => {
    if (seg.kind === 'turn-process') {
      const inner = renderTranscriptRows({ ...props, rows: seg.rows })
      return [h(TurnProcessBar, { key: seg.key, group: seg }, inner)]
    }
    return renderTranscriptRows({ ...props, rows: [seg.row] })
  })
}

function splitClassicTrailingOpenTurn(committed, live) {
  if (!Array.isArray(live) || live.length === 0) return { settled: committed, trailing: [] }
  const liveTurn = live.find(row => Number.isInteger(row?.turn))?.turn
  if (!Number.isInteger(liveTurn)) return { settled: committed, trailing: [] }
  let splitAt = committed.length
  for (let i = committed.length - 1; i >= 0; i -= 1) {
    const row = committed[i]
    if (row?.turn === liveTurn && row.kind !== 'user') splitAt = i
    else if (Number.isInteger(row?.turn) && row.turn !== liveTurn) break
    else if (row?.kind === 'user' || row?.kind === 'turn-tail') break
  }
  if (splitAt === committed.length) return { settled: committed, trailing: [] }
  return { settled: committed.slice(0, splitAt), trailing: committed.slice(splitAt) }
}

const TAIL_MOUNT_SIZE = 16
const TAIL_HYDRATE_BATCH = 16
const TAIL_MOUNT_THRESHOLD = 24

function isVisibleSessionRow(row, { classic, showThinking }) {
  if (!row || row.kind === 'part-start' || row.kind === 'turn-tail') return false
  if (!classic && (row.kind === 'compaction' || row.kind === 'context')) return false
  if (!classic && row.kind === 'tool' && !hasBotToolInTree(row.block)) return false
  if (row.kind === 'assistant') {
    return row.texts.length > 0
      || (row.images?.length ?? 0) > 0
      || (showThinking && (row.activity.length > 0 || row.reasoning !== ''))
  }
  return true
}

export function SessionTranscript({
  log, sessionId, parent, mode, ancestors, bot, roster, actions, classic = false, agentCommands = false, feed, readOnly = false, onOpenSubagent, onUseImage,
  running = false, connectionPaused = false, waiting = false, historyEditBlocked = false,
  useUi, useRoster, useWork, useTurnClock, useHeldCards,
  useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
  thinkingAt, hasMore = false, quietSeq = -1, reloadEpoch = 0, forceFullMount = false, onDeferState, onTailHydrated, registry = defaultSlots,
}) {
  // The memoized rows read `t()` at render time, so the language travels as a prop:
  // a switch re-renders them in the new language, and a stream chunk never changes it.
  const lang = useUiLanguage()
  const nodeSlots = useSlotEntries(registry, CHAT_NODE_SLOT)
  const customAssistant = agentCommands && nodeSlots.some(entry => entry.key === 'assistant')
  const rowParts = useMemo(() => groupGeneratedImageRows(buildSessionRowParts(log, { roster, sessionId, classic: classic && !agentCommands, agentCommands })), [log, roster, sessionId, classic, agentCommands])
  // Idle-chunked tail-first mount for long transcripts: paint the visible tail immediately
  // on frame 0 and hydrate earlier offscreen rows in small idle batches (or immediately on
  // scroll-up / message-jump) so boot and rapid chat switching never block on offscreen Markdown.
  const [tailWindow, setTailWindow] = useState({ sessionId: null, count: TAIL_MOUNT_SIZE })
  const totalCommitted = rowParts.committed.length
  const rawMountedCount = tailWindow.sessionId === sessionId ? tailWindow.count : TAIL_MOUNT_SIZE
  const hydrated = forceFullMount || rawMountedCount === Infinity || (totalCommitted > 0 && totalCommitted <= TAIL_MOUNT_THRESHOLD)
  const mountedCount = hydrated ? Infinity : rawMountedCount
  const deferHead = !hydrated
    && totalCommitted > TAIL_MOUNT_THRESHOLD
    && mountedCount < totalCommitted
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  useLayoutEffect(() => {
    if (typeof onTailHydrated === 'function') onTailHydrated()
  }, [mountedCount, deferHead, onTailHydrated])
  useEffect(() => {
    if (hydrated && rawMountedCount !== Infinity) {
      setTailWindow({ sessionId, count: Infinity })
      return undefined
    }
    if (!deferHead) return undefined
    let cancelled = false
    let idleId = null
    let timerId = null
    const step = () => {
      if (cancelled) return
      startTransition(() => {
        setTailWindow((prev) => {
          const base = prev.sessionId === sessionId ? prev.count : TAIL_MOUNT_SIZE
          const next = base + TAIL_HYDRATE_BATCH
          return { sessionId, count: next >= totalCommitted ? Infinity : next }
        })
      })
    }
    // Wait one short beat past the first two paint frames so initial open & rapid switching
    // finish cleanly before background idle hydration starts filling above-the-fold history.
    timerId = setTimeout(() => {
      timerId = null
      if (cancelled) return
      if (typeof requestIdleCallback === 'function') {
        idleId = requestIdleCallback(step, { timeout: 600 })
      } else {
        step()
      }
    }, 60)
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
    }
  }, [deferHead, hydrated, rawMountedCount, sessionId, mountedCount, totalCommitted])
  const { visibleCommitted, sliceSpeakers, slicePrevTime } = useMemo(() => {
    if (!deferHead) return { visibleCommitted: rowParts.committed, sliceSpeakers: EMPTY_SPEAKERS, slicePrevTime: undefined }
    const start = Math.max(0, rowParts.committed.length - mountedCount)
    const speakers = new Set()
    let prevTime
    const showThink = thinkingShown(roster?.prefs)
    for (let i = 0; i < start; i += 1) {
      const row = rowParts.committed[i]
      if (row.kind === 'part-start') {
        prevTime = undefined
        continue
      }
      if ((row.kind === 'compaction' || row.kind === 'context') && !classic) continue
      let silentTool = false
      if (row.kind === 'tool' && !classic) {
        if (!hasBotToolInTree(row.block)) {
          if (row.block?.kind === 'tool-result') continue
          silentTool = true
        }
      }
      if (row.kind === 'assistant') {
        const visible = row.texts.length > 0 || (row.images?.length ?? 0) > 0 || (showThink && (row.activity.length > 0 || row.reasoning !== ''))
        if (!visible) continue
        speakers.add(row.turn ?? row.key)
      }
      if (!silentTool && Number.isFinite(row.time)) prevTime = row.time
    }
    return {
      visibleCommitted: rowParts.committed.slice(start),
      sliceSpeakers: speakers,
      slicePrevTime: prevTime,
    }
  }, [deferHead, rowParts.committed, mountedCount, roster?.prefs, classic])
  const subagentProjection = log?.projections?.values?.subagentCatalog
  const subagentCatalog = useMemo(
    () => resolveSubagentCatalog({
      events: log?.events,
      projections: subagentProjection === undefined ? null : { values: { subagentCatalog: subagentProjection } },
    }),
    [log?.events, subagentProjection],
  )
  const loadImage = useCallback(
    (attachmentId, options) => loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: options?.preview ?? true }),
    [sessionId, parent, mode, ancestors],
  )
  const turnFacts = useMemo(() => {
    const facts = extractTurnFacts(log?.events, { roster, sessionId })
    const lastTail = rowParts.live.findLast(row => row.kind === 'turn-tail')
      ?? rowParts.committed.findLast(row => row.kind === 'turn-tail')
    return isWorkflowCaptureTurn(lastTail?.turnInfo) ? { ...facts, workflowCaptureTurn: lastTail.turn } : facts
  }, [log?.events, roster, sessionId, rowParts.live, rowParts.committed])
  const turnSig = useMemo(() => turnFactsSignature(turnFacts), [turnFacts])
  const turnFactsRef = useRef(turnFacts)
  turnFactsRef.current = turnFacts
  const safeRoster = useMemo(() => ({
    bots: [], rooms: [], byId: {}, roomsById: {}, exchangeTurns: {}, ...roster,
  }), [roster])
  const fallbackUseRoster = useCallback(selector => selector(safeRoster), [safeRoster])
  const resolvedUseRoster = typeof useRoster === 'function' ? useRoster : fallbackUseRoster
  const resolvedUseUi = typeof useUi === 'function' ? useUi : NO_OBJECT_HOOK
  const resolvedUseWork = typeof useWork === 'function' ? useWork : NO_WORK_HOOK
  const resolvedUseHeldCards = typeof useHeldCards === 'function' ? useHeldCards : NO_HELD_CARDS_HOOK
  const resolvedUseBrowserHolds = typeof useBrowserHolds === 'function' ? useBrowserHolds : NO_OBJECT_HOOK
  const resolvedUseBrowserTabs = typeof useBrowserTabs === 'function' ? useBrowserTabs : NO_OBJECT_HOOK
  const resolvedUseBrowserPages = typeof useBrowserPages === 'function' ? useBrowserPages : NO_OBJECT_HOOK
  const resolvedUseComputer = typeof useComputer === 'function' ? useComputer : NO_OBJECT_HOOK
  // Turn boundaries and workflow tool progress update the docks; ordinary stream
  // chunks do not fan out re-renders across every turn tail.
  useEffect(() => {
    if (typeof actions?.noteTurnFacts !== 'function' || !sessionId) return undefined
    actions.noteTurnFacts(sessionId, turnFactsRef.current)
    return undefined
  }, [turnSig, sessionId, actions])
  useEffect(() => () => {
    if (typeof actions?.noteTurnFacts === 'function' && sessionId) actions.noteTurnFacts(sessionId, null)
  }, [sessionId, actions])
  // Sync turn start/end timestamps straight from `log.events` so `FailureCell` settles as
  // soon as a Retry turn starts, even before the new turn emits any assistant text. A
  // stream chunk replaces neither the events array nor any committed row (the cache in
  // session-transcript.js), and writing rows carry no time, so when the events array is
  // the same one the effect already noted there is nothing new to note and it skips.
  const notedEventsRef = useRef(null)
  useEffect(() => {
    if (typeof actions?.noteTurnTime !== 'function') return
    const prev = notedEventsRef.current
    if (log?.events !== undefined
      && prev !== null
      && prev.events === log.events
      && prev.sessionId === sessionId
      && prev.noteTurnTime === actions.noteTurnTime) return
    notedEventsRef.current = { events: log?.events ?? null, sessionId, noteTurnTime: actions.noteTurnTime }
    for (const event of Array.isArray(log?.events) ? log.events : []) {
      const turn = event?.data?.turn
      if (!Number.isInteger(turn) || !Number.isFinite(event.time)) continue
      if (event.type === 'turn/start') actions.noteTurnTime(sessionId, turn, 'first', event.time)
      else if (event.type === 'turn/end') actions.noteTurnTime(sessionId, turn, 'end', event.time)
    }
    for (const row of rowParts.committed) {
      if (Number.isInteger(row.turn) && Number.isFinite(row.time)) {
        actions.noteTurnTime(sessionId, row.turn, 'first', row.time)
      }
    }
  }, [log?.events, rowParts.committed, sessionId, actions])

  const selfId = bot?.id ?? sessionId
  const cwd = log?.header?.cwd
  const showThinking = thinkingShown(roster.prefs)
  const canLoadEarlierParts = typeof actions?.earlier === 'function'
  const hasPartStart = useMemo(() => rowParts.committed.some(row => row.kind === 'part-start'), [rowParts.committed])
  const openSessionFile = useMemo(() => (typeof actions?.openFile === 'function'
    ? target => actions.openFile(typeof target === 'string'
      ? { path: target, sessionId }
      : { ...target, sessionId: target?.sessionId ?? sessionId })
    : undefined), [actions, sessionId])
  const revealSessionFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(typeof target === 'string'
      ? { path: target, sessionId }
      : { ...target, sessionId: target?.sessionId ?? sessionId })
    : openSessionFile
      ? target => openSessionFile(typeof target === 'string' ? { path: target, isDir: true } : { ...target, isDir: true })
      : undefined), [actions, sessionId, openSessionFile])

  // Build per-turn delivered file maps from committed `log.events` (not `rows`) so stream
  // chunks keep identical Map references and never invalidate memoized committed rows.
  const turnFileMentions = useMemo(() => {
    const byTurn = new Map()
    for (const item of Array.isArray(log?.events) ? log.events : []) {
      if (item?.type !== 'deliverables/presented' || !Array.isArray(item.data?.files)) continue
      const key = item.data?.turn ?? 'none'
      let map = byTurn.get(key)
      if (!map) { map = new Map(); byTurn.set(key, map) }
      for (const file of item.data.files) {
        if (!file?.path) continue
        const entry = { path: file.path, display: file.path }
        map.set(file.path, entry)
        const base = String(file.path).split(/[\\/]/).filter(Boolean).at(-1)
        if (base && !map.has(base)) map.set(base, entry)
      }
    }
    return byTurn
  }, [log?.events])

  // Classic Agent reply feedback (strictly top-level Classic sessions; read-only child subagent views never show rating controls).
  const feedbackEnabled = Boolean(classic && !readOnly && !parent)
  const feedback = useSessionFeedback(sessionId, feedbackEnabled)
  const { retract: retractFeedback, submit: submitFeedback } = feedback
  const [feedbackDraft, setFeedbackDraft] = useState(null)
  const [feedbackError, setFeedbackError] = useState('')
  const [confirmedFeedbackId, setConfirmedFeedbackId] = useState(null)
  const confirmTimerRef = useRef(0)
  useEffect(() => {
    setFeedbackDraft(null)
    setFeedbackError('')
    setConfirmedFeedbackId(null)
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = 0
    }
  }, [sessionId, feedbackEnabled])
  useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
  }, [])
  const handleSelectFeedback = useCallback((messageId, rating) => {
    setFeedbackError('')
    setFeedbackDraft({ messageId, rating })
  }, [])
  const handleRetractFeedback = useCallback(async (messageId) => {
    const res = await retractFeedback(messageId)
    if (res?.ok) setConfirmedFeedbackId(prev => (prev === messageId ? null : prev))
    else if (res?.message) actions?.notice?.(res.message)
  }, [retractFeedback, actions])
  const handleSubmitFeedback = useCallback(async ({ messageId, rating, category, note }) => {
    setFeedbackError('')
    const res = await submitFeedback(messageId, { rating, category, note })
    if (res?.ok) {
      setFeedbackDraft(null)
      setConfirmedFeedbackId(messageId)
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = 0
        setConfirmedFeedbackId(prev => (prev === messageId ? null : prev))
      }, 2500)
    } else if (res?.message) {
      setFeedbackError(res.message)
    }
  }, [submitFeedback])

  const earlierMentionBots = useMemo(
    () => (Array.isArray(roster?.bots) ? mentionableBots(roster, sessionId) : []),
    [roster, sessionId],
  )
  const renderEarlierUserText = useCallback(({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => h(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: earlierMentionBots,
    revealedSecrets,
    onToggleSecret,
    onOpenBot: actions?.openSession,
    onOpenPlugin: packageName => actions?.openSettings?.('plugins', `bundle:${packageName}`),
    onOpenFile: openSessionFile,
    onRevealFolder: revealSessionFolder,
  }), [earlierMentionBots, actions, openSessionFile, revealSessionFolder])
  const renderEarlierDeliverables = useCallback(row => h(DeliverablesRow, {
    row,
    sessionId: row.sessionId,
    onOpenFile: openSessionFile && (path => openSessionFile({ path, sessionId: row.sessionId })),
    lang,
  }), [openSessionFile, lang])

  const renderEarlierUserAttachments = useCallback((row) => {
    const blocks = [
      ...(Array.isArray(row?.imageRefs) ? row.imageRefs.map(ref => ({ type: 'image', attachment: ref })) : []),
      ...(Array.isArray(row?.fileRefs) ? row.fileRefs.map(ref => ({ type: 'file', attachment: ref })) : []),
    ]
    if (blocks.length === 0) return null
    return h(UserAttachments, { attachments: blocks, sessionId: row?.sessionId ?? sessionId })
  }, [sessionId])

  // `bot.parts` holds only earlier segments (host/channel.js), not current `bot.sessionId`.
  // Wait until the opening snapshot lands (`log.header !== null`) before mounting EarlierParts
  // so we never issue wasted RPCs while loading or duplicate a snapshot's `part-start`.
  const showTopEarlierParts = !deferHead && log?.header !== null && !hasMore && !hasPartStart && canLoadEarlierParts && (bot?.parts?.length ?? 0) > 0
  const visibleRowCount = useMemo(() => {
    let count = 0
    for (const row of rowParts.committed) {
      if (isVisibleSessionRow(row, { classic, showThinking })) count += 1
    }
    for (const row of rowParts.live) {
      if (isVisibleSessionRow(row, { classic, showThinking })) count += 1
    }
    return count
  }, [rowParts.committed, rowParts.live, classic, showThinking])
  if (typeof onDeferState === 'function') onDeferState(deferHead, mountedCount, visibleRowCount, showTopEarlierParts || hasPartStart)
  const committedSpeakers = useMemo(() => {
    const speakers = new Set()
    for (const row of rowParts.committed) {
      if (row.kind !== 'assistant') continue
      if (row.texts.length === 0 && (row.images?.length ?? 0) === 0 && !(showThinking && (row.activity.length > 0 || row.reasoning !== ''))) continue
      speakers.add(row.turn ?? row.key)
    }
    return speakers
  }, [rowParts.committed, showThinking])
  const finalAssistantKeyByTurn = useMemo(() => {
    if (!classic) return null
    const map = new Map()
    for (const row of rowParts.committed) {
      if (row.kind !== 'assistant' || !Number.isInteger(row.turn) || row.streaming) continue
      if (row.texts.length === 0 && (row.images?.length ?? 0) === 0) continue
      if (typeof row.messageId === 'string' && row.messageId !== '') {
        map.set(row.turn, row.key)
      }
    }
    return map
  }, [classic, rowParts.committed])
  const toolActions = useMemo(() => {
    const rawShot = typeof actions?.computerShot === 'function' ? actions.computerShot : null
    // Prefer durable session attachment reads so persisted `cua` screenshots survive restart,
    // falling back to the host's in-memory `computer-shot` buffer for live captures.
    const computerShot = async (id) => {
      try {
        const dataUrl = await loadImage(id)
        if (dataUrl) return { dataUrl }
      } catch { /* fall through to live computer-shot buffer */ }
      if (rawShot) {
        try {
          const live = await rawShot(id)
          if (live?.dataUrl) return live
        } catch { /* unavailable */ }
      }
      return null
    }
    return {
      ...actions,
      ...(typeof actions?.noteLive === 'function' ? {} : { noteLive() {} }),
      computerShot,
    }
  }, [actions, loadImage])
  const visit = resolvedUseUi(state => state?.visits?.[sessionId])
  const firstUnreadKey = useMemo(() => {
    if (classic || typeof visit?.seen !== 'number') return null
    for (const list of [rowParts.committed, rowParts.live]) {
      for (const row of list) {
        if (row.kind === 'part-start' || row.kind === 'compaction' || row.kind === 'turn-tail' || row.kind === 'context') continue
        if (row.kind === 'tool' && !hasBotToolInTree(row.block)) continue
        if (row.kind === 'assistant' && row.texts.length === 0 && (row.images?.length ?? 0) === 0 && !(showThinking && (row.activity.length > 0 || row.reasoning !== ''))) continue
        if (unseenSince(visit, row.time) || row.galleryRows?.some(image => unseenSince(visit, image.time))) return row.key
      }
    }
    return null
  }, [classic, visit, rowParts.committed, rowParts.live, showThinking])
  useEffect(() => {
    if (classic || !sessionId || typeof actions?.noteTurnTime !== 'function') return
    for (const row of rowParts.committed) {
      if (row.kind === 'part-start' || row.kind === 'compaction' || row.kind === 'turn-tail') continue
      if (Number.isFinite(row.time)) actions.noteTurnTime(sessionId, row.turn ?? row.key, 'first', row.time)
    }
  }, [classic, sessionId, rowParts.committed, actions])
  const tailReplyRef = useRef({ sessionId: null, maxSeq: null, reloadEpoch: 0 })
  useEffect(() => {
    if (classic || !sessionId || typeof actions?.noteReplyArrival !== 'function') return
    const { next, added } = advanceReplyWatermark(tailReplyRef.current, sessionId, log?.header !== null, rowParts.committed, {
      cursor: log?.cursor,
      floorSeq: quietSeq,
      reloadEpoch,
    })
    tailReplyRef.current = next
    if (added > 0) actions.noteReplyArrival(sessionId, added)
  }, [classic, sessionId, log?.header, log?.cursor, quietSeq, reloadEpoch, rowParts.committed, actions])

  const canChangeMessageHistory = Boolean(classic && agentCommands && sessionId && !readOnly && !roster?.readOnly
    && !parent && !['side', 'subagent'].includes(log?.header?.origin))
  const canEditMessage = canChangeMessageHistory && !historyEditBlocked && !running && !log?.writing && !connectionPaused
    && !waiting && turnFacts.openTurn == null && typeof actions?.editAgentMessage === 'function'
    && actions.canEditAgentMessage?.(sessionId) !== false
  const [messageEdit, setMessageEdit] = useState(null)
  const editingMessageSeq = messageEdit?.sessionId === sessionId ? messageEdit.seq : undefined
  const onBeginMessageEdit = useCallback(seq => setMessageEdit({ sessionId, seq }), [sessionId])
  const onEndMessageEdit = useCallback(seq => {
    setMessageEdit(current => current?.sessionId === sessionId && current.seq === seq ? null : current)
  }, [sessionId])
  useEffect(() => { setMessageEdit(current => current?.sessionId === sessionId ? current : null) }, [sessionId])
  const rowProps = useMemo(() => ({
    canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
    canLoadEarlierParts, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, mentionBots: earlierMentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock,
    registry, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId,
    onSelectFeedback: handleSelectFeedback, onRetractFeedback: handleRetractFeedback, renderEarlierUserText, renderEarlierUserAttachments, renderEarlierDeliverables,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent, onUseImage, customAssistant, agentCommands, canChangeMessageHistory,
  }), [
    agentCommands, customAssistant, canLoadEarlierParts, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, earlierMentionBots, actions, toolActions, classic,
    useUi, useRoster, useTurnClock, registry, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId,
    handleSelectFeedback, handleRetractFeedback, renderEarlierUserText, renderEarlierUserAttachments, renderEarlierDeliverables,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent, onUseImage, canChangeMessageHistory,
    canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
  ])

  const classicSplit = useMemo(
    () => (classic && !agentCommands ? splitClassicTrailingOpenTurn(visibleCommitted, rowParts.live) : null),
    [classic, agentCommands, visibleCommitted, rowParts.live],
  )
  const committedTargetRows = classicSplit?.settled ?? visibleCommitted

  // Committed and live rows must be siblings in one keyed list: a live tool call that
  // commits keeps the same component instance instead of unmounting into another subtree.
  // The committed elements are memoized without `thinkingAt`, so stream chunks and
  // reasoning clocks never repaint finished history.
  const committedElements = useMemo(() => {
    if (agentCommands) return renderAgentTranscriptRows({ ...rowProps, rows: rowParts.committed })
    const renderRows = classic ? renderClassicGroupedRows : renderTranscriptRows
    return renderRows({
      ...rowProps,
      rows: committedTargetRows,
      initialSpeakers: sliceSpeakers,
      initialPrevTime: slicePrevTime,
    })
  }, [agentCommands, classic, rowProps, rowParts.committed, committedTargetRows, sliceSpeakers, slicePrevTime])
  const liveRows = classicSplit?.trailing.length ? [...classicSplit.trailing, ...rowParts.live] : rowParts.live
  const renderLiveRows = agentCommands ? renderAgentTranscriptRows : classic ? renderClassicGroupedRows : renderTranscriptRows
  const liveElements = liveRows.length === 0 ? [] : renderLiveRows({
    ...rowProps,
    thinkingAt,
    rows: liveRows,
    initialSpeakers: committedSpeakers,
  })
  const agentSections = useMemo(() => agentCommands ? buildAgentTurnSections({
    committed: rowParts.committed, live: rowParts.live, events: log?.events, sessionId, running, customAssistant,
  }) : [], [agentCommands, rowParts, log?.events, sessionId, running, customAssistant])
  const agentElements = agentCommands ? new Map([...committedElements, ...liveElements]) : null
  const projected = agentCommands ? agentSections.map(section => section.kind === 'turn'
    ? h(AgentTurnView, { key: section.key, section, elements: agentElements, lang })
    : h(Fragment, { key: section.key }, agentElements.get(section.key))) : [...committedElements, ...liveElements]
  const openStart = turnFacts.turns.get(turnFacts.openTurn)?.start?.time

  const feedbackDialog = feedbackEnabled ? h(ClassicFeedbackDialog, {
    key: 'classic-feedback-dialog',
    draft: feedbackDraft,
    current: feedbackDraft ? (feedback.items.get(feedbackDraft.messageId) ?? null) : null,
    pending: feedbackDraft ? feedback.pendingIds.has(feedbackDraft.messageId) : false,
    error: feedbackError,
    onClose: () => { setFeedbackDraft(null); setFeedbackError('') },
    onSubmit: handleSubmitFeedback,
  }) : null

  return [
    ...(showTopEarlierParts ? [h(EarlierParts, {
      key: `earlier-parts:${sessionId}`,
      sessionId,
      roster,
      actions,
      openFile: openSessionFile,
      useUi: resolvedUseUi,
      renderUserAttachments: renderEarlierUserAttachments,
      renderUserText: renderEarlierUserText,
      renderDeliverables: renderEarlierDeliverables,
      wrapBotReply: wrapEarlierBotReply,
    })] : []),
    ...projected,
    ...(agentCommands && running ? [h(AgentRunningStatus, { key: `running:${sessionId}`, startTime: openStart, paused: connectionPaused, waiting })] : []),
    ...(feedbackDialog ? [feedbackDialog] : []),
  ]
}
