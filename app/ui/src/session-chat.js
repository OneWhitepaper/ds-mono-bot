// DM current-segment chat over `api/bot/session` (host/session-follow.js) and
// `ds-bot/src/client/session-log.js`: follows DSH frames directly, pages earlier
// messages via `session-page`, bridges earlier segments via `EarlierParts`, and renders
// user messages, settled card replies, Markdown replies, thinking, tool calls
// (via `tool.call.toolview` -> `WidgetCell` for `show_view` / `GenericToolCard`),
// compaction markers, Bot/schedule events, and failed turns (`FailureCell`).
import { createElement as h, Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { matchCallApprovals } from '../../../ds-bot/src/client/approval-match.js'
import { BtwTurnTail } from '../../../ds-bot/src/client/btw.js'
import { AgentActivityRow, Bubbles, EarlierParts, NewDivider, PartLine, ReadAloudButton, ThinkingRow, ToolCell, isBotTool, unseenSince } from '../../../ds-bot/src/client/cells.js'
import { FileSources } from '../../../ds-bot/src/client/file-sources.js'
import { isWorkflowCaptureTurn } from '../../../ds-bot/src/client/workflows/turn-actions.js'
import { WorkflowTurnTail } from '../../../ds-bot/src/client/workflows/index.js'
import { AgentWorkTurnTail } from '../../../ds-bot/src/client/agent-work.js'
import { MarkdownText, fileExtension, fileSizeText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { JsonBlock } from './json-block.js'
import { EMPTY_WORK, NO_OBJ_HOOK, NO_WORK_HOOK } from './empty-hooks.js'
import { FOLD_HUGE, useFold } from '../../../ds-bot/src/client/fold.js'
import { CheckIcon, CopyIcon, DotsIcon, DuplicateIcon, FileIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { LearningTurnTail } from '../../../ds-bot/src/client/learning-card.js'
import { useFailedAnswersVersion } from '../../../ds-bot/src/client/learning-state.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { noHover, noteScrollTop } from '../../../ds-bot/src/client/motion.js'
import { botReactionIdentity } from '../../../ds-bot/src/client/reaction-key.js'
import { ReplyGuide } from '../../../ds-bot/src/client/reading.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { isReferenceRequest } from '../../../ds-bot/src/shared/file-sources.js'
import { isUserPhoto } from '../../../ds-bot/src/shared/generated-image.js'
import { AgentMessageEditor, EditMessageMenu } from './agent-message-editor.js'
import { GeneratedImageGallery } from './generated-image-gallery.js'
import { ContextRow } from './context-row.js'
import { buildAgentTurnSections } from './agent-turn-presentation.js'
import { AgentRunningStatus, AgentTurnView } from './agent-turn-view.js'
import { messageAnchor, sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'
import { clockLabel, messageClock, contentText, normalizeFileLinks, toolArgs, toolName } from '../../../ds-bot/src/client/text.js'
import { layoutOf, thinkingShown } from '../../../ds-bot/src/client/themes.js'
import { SendState, ViaTag, mentionableBots, userMessageBody } from '../../../ds-bot/src/client/user-message.js'
import { AnsweredReply } from '../../../ds-bot/src/client/widget-cell.js'
export { EMPTY_AUTO_FILL_PAGE_SIZE, reasoningStartFrom, sessionAttachmentCounts, sessionPromptIds, useSessionFollow } from './session-follow.js'
import { ComputerToolView, isComputerToolName } from './browser-computer-tool-views.js'
import { ClassicFeedbackActions, ClassicFeedbackDialog, useSessionFeedback } from './classic-feedback.js'
import { AssistantImages, UserImageThumb } from './delivered-image.js'
import { WorkerTurnTail } from './lazy-client/worker-lazy.js'
import { resolveSubagentCatalog } from './subagent-job-tool-views.js'
import { getAppLocale } from './locale.js'
import { MarkdownImageSession } from './markdown-image.js'
import { ClassicGroupedRows, CompactionRow, ContextInjectionRow, DeliverablesRow, ModelRetryRow, SessionChangesRow, SessionEventGroupRow, SessionEventRow, TurnErrorRow, TurnProcessBar, TurnStatusRow, TurnTriggerRow } from './session-rare-rows.js'
import { buildSessionRowParts, compactSessionRows, extractTurnFacts, groupGeneratedImageRows, pendingSendRow, visibleTurnTailSet } from './session-transcript.js'
import { CHAT_NODE_SLOT, SlotErrorBoundary, SlotOutlet, slots as defaultSlots, useSlotEntries } from './slots.js'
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
import { buildImageUrl, computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes, previewImageCache, sentPreviews } from './image-cache.js'
import { ClassicToolRow } from './tool-card.js'

export { TurnProcessBar, computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes }

const SEPARATOR_GAP_MS = 30 * 60 * 1000
const NO_HELD_CARDS_HOOK = () => undefined

// Per-session bounded LRU cache of measured committed row heights keyed by stable `row.key`,
// paired with the container width at measurement time so long (>250 events), streaming, cold,
// and incrementally updated sessions restore accurately without width-change pollution.
const MAX_ROW_HEIGHT_SESSIONS = 100
const MAX_ROW_HEIGHT_ENTRIES = 500
const sessionRowHeights = new Map()
const rowHeightsKey = (sessionId, modeKey = '') => `${sessionId}\u0000${modeKey}`

function readCachedRowHeights(sessionId, width, modeKey = '') {
  if (!sessionId || !(width > 0)) return null
  const key = rowHeightsKey(sessionId, modeKey)
  const entry = sessionRowHeights.get(key)
  if (!entry || Math.abs(entry.width - width) > 1 || entry.modeKey !== modeKey) return null
  sessionRowHeights.delete(key)
  sessionRowHeights.set(key, entry)
  return new Map(entry.map)
}

function writeCachedRowHeights(sessionId, width, measuredMap, modeKey = '') {
  if (!sessionId || !(width > 0) || !measuredMap) return
  const sessionKey = rowHeightsKey(sessionId, modeKey)
  let entry = sessionRowHeights.get(sessionKey)
  if (!entry || Math.abs(entry.width - width) > 1 || entry.modeKey !== modeKey) {
    entry = { width, modeKey, map: new Map() }
  } else {
    entry.width = width
    sessionRowHeights.delete(sessionKey)
  }
  for (const [key, height] of measuredMap) {
    if (entry.map.has(key)) entry.map.delete(key)
    entry.map.set(key, height)
  }
  while (entry.map.size > MAX_ROW_HEIGHT_ENTRIES) {
    const oldest = entry.map.keys().next().value
    if (oldest === undefined) break
    entry.map.delete(oldest)
  }
  sessionRowHeights.set(sessionKey, entry)
  while (sessionRowHeights.size > MAX_ROW_HEIGHT_SESSIONS) {
    const oldest = sessionRowHeights.keys().next().value
    if (oldest === undefined) break
    sessionRowHeights.delete(oldest)
  }
}

function deleteCachedRowHeights(sessionId, keys) {
  if (!sessionId || !Array.isArray(keys) || keys.length === 0) return
  const prefix = `${sessionId}\u0000`
  for (const [sessionKey, entry] of sessionRowHeights) {
    if (!sessionKey.startsWith(prefix)) continue
    for (const key of keys) entry.map.delete(key)
  }
}


const imageCache = previewImageCache
const imageInflight = new Map()

export function loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview = true, fresh = false } = {}) {
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const key = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:${preview ? 'p' : 'f'}`
  if (preview && !fresh && imageCache.has(key)) {
    return Promise.resolve(imageCache.get(key))
  }
  const existing = preview && !fresh ? imageInflight.get(key) : null
  if (existing && imageCache.getInvalidatedGen(key) <= existing.reqGen) return existing.promise
  const params = {
    sessionId,
    attachmentId,
    preview,
    ...(parent ? { parent } : {}),
    ...(mode ? { mode } : {}),
    ...(Array.isArray(ancestors) && ancestors.length > 0 ? { ancestors } : {}),
  }
  const unpin = preview ? imageCache.pinKey(key) : null
  const reqGen = preview ? imageCache.getGen(key) : 0
  let rawCall
  try {
    rawCall = Promise.resolve(call('image', params))
  } catch (error) {
    rawCall = Promise.reject(error)
  }
  const promise = rawCall
    .then((res) => {
      if (!res?.mime || !res?.data) return null
      // Full-size images (`preview: false`) use a dedicated blob URL owned and revoked by
      // `ImageLightbox` on close/unmount; compact previews stay in the byte-budgeted LRU cache.
      const built = buildImageUrl(res.mime, res.data, { blob: !preview })
      if (!preview) return built.url
      if (imageCache.getInvalidatedGen(key) > reqGen) return null
      if (imageInflight.get(key)?.promise !== promise) return imageCache.peek(key) ?? built.url
      return imageCache.set(key, built)
    })
    .catch(() => null)
    .finally(() => {
      unpin?.()
      if (preview && imageInflight.get(key)?.promise === promise) imageInflight.delete(key)
    })
  if (preview) imageInflight.set(key, { promise, reqGen })
  return promise
}

const fnOr = (fn, fallback) => (typeof fn === 'function' ? fn : fallback)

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

export function UserAttachments({ attachments, sessionId, parent, mode, ancestors, sending, sentKey }) {
  if (!attachments || attachments.length === 0) return null
  let images = 0
  return h('div', { className: 'bt-uattach' }, sending ? h(SendState, { state: sending }) : null, attachments.map((block, index) => {
    const file = block.attachment ?? {}
    if (isUserPhoto(block)) {
      // Counted among the images only: the host may put files after them.
      const place = images++
      const previewKey = sentKey && `${sentKey}:${place}`
      // Noted here: the thumbnail's own chunk may load only after the message has landed.
      if (previewKey && file.previewUrl && !sentPreviews.has(previewKey)) sentPreviews.set(previewKey, { url: file.previewUrl })
      return h(UserImageThumb, { key: `image:${place}`, sentKey: previewKey, sessionId, parent, mode, ancestors, attachment: file, loadImage: loadAttachmentImage })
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

const EMPTY_SENDS = Object.freeze([])

// Message rows are memoized: while a reply streams in, the transcript rebuilds per chunk
// but the rows before it are the very same objects (the committed-row cache in
// session-transcript.js), so a memoized row renders once and the stream never re-renders
// the history behind it. Roster, actions, bot, hooks and thinkingAt keep their object
// identity across stream chunks, which is what the memo relies on.
const UserRow = memo(function UserRow({
  row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, classic = false, rowKey, onOpenFile, onRevealFolder,
  canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
}) {
  const { shown, folded, control, shownMentionRefs } = useFold(row.text ?? '', { markdown: false, mentionRefs: row.mentionRefs, compactQuotes: 'column0' })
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
    time: row.time ?? row.queuedAt,
    mentionRefs: shownMentionRefs,
    skillNames: row.skillNames,
    bots,
    revealedSecrets,
    onToggleSecret: toggleSecret,
    onOpenBot: actions?.openSession,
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
  const pendingSteering = row.pendingSteering === true
  const pendingClaimed = row.pendingClaimed === true
  const steering = pendingSteering || (pendingClaimed && row.claimedFrom === 'next-step')
  const landed = !pendingSteering && !pendingClaimed
  const tooltipTime = [row.time, row.queuedAt].find(Number.isFinite)
  const timeTitle = tooltipTime !== undefined ? clockLabel(tooltipTime) : undefined
  const unreadLabel = pendingSteering ? t('Not read yet') : undefined
  const pendingAttrs = {
    'data-steering': steering ? '' : undefined,
    'data-pending-steering': pendingSteering ? '' : undefined,
    'data-pending-claimed': pendingClaimed ? '' : undefined,
    'data-sending': row.sending,
  }
  const attachNode = h(UserAttachments, { attachments: row.attachments, sessionId, parent, mode, ancestors, sending: row.text === '' ? row.sending : undefined, sentKey: row.domKey })
  const sendState = row.sending ? h(SendState, { state: row.sending }) : null
  const bubbleNode = (row.text !== '' || hasRest) ? h('div', {
    className: classic ? 'dsb-dsh-user-bubble' : 'bt-ubody',
    'data-folded': folded || undefined,
    'data-text-interaction-source': row.text !== '' ? '' : undefined,
    onClick: tapTools,
  },
  row.text !== '' ? (control ? h('div', { className: 'bt-fold-body' }, body) : body) : null,
  classic && row.text !== '' ? control : null,
  restBlocks) : null
  const anchor = landed ? messageAnchor(sessionId, row.turn, 'prompt', sessionEventMessageId(row.seq)) : {}
  const sentAt = Number.isFinite(row.time) ? messageClock(row.time) : undefined
  const editing = editingMessageSeq !== undefined && editingMessageSeq === row.seq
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
      ...pendingAttrs,
      ...anchor,
    },
    h('div', { className: 'dsb-dsh-user-stack', title: timeTitle, 'data-editing': editing || undefined },
      attachNode,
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
      }) : bubbleNode && h('div', { className: 'bt-ubody-line' }, bubbleNode, sendState),
      refLine,
      pendingSteering ? h('div', {
        className: 'dsb-pending-meta dsb-steer-unread',
        'data-pending-steering-label': '',
        title: timeTitle,
      }, unreadLabel) : null),
    (row.text !== '' || sentAt) ? h('div', { className: 'dsb-dsh-user-actions', 'data-editing': editing || undefined },
      sentAt ? h('span', { className: 'dsb-dsh-msg-time', title: timeTitle }, sentAt) : null,
      row.text !== '' ? h(CopyTextButton, { text: copyText, className: 'dsb-dsh-act-btn' }) : null,
      editable || editing ? h(EditMessageMenu, {
        hidden: editing, trigger: editTrigger, onEdit: () => onBeginMessageEdit(row.seq),
      }) : null) : null)
  }
  const tools = row.text === '' ? null : sendState ?? h('div', { className: 'bt-utools', 'data-open': toolsOpen || undefined }, h(CopyTextButton, { text: copyText }))
  const bubbleLine = userMessageBody(bubbleNode, tools)
  return h('div', {
    ref: container,
    className: 'bt-umsg',
    'data-bt-row-key': (landed && rowKey) || undefined,
    'data-bt-row-session': (landed && rowKey && sessionId) || undefined,
    ...pendingAttrs,
    ...anchor,
  },
  h('div', { className: 'bt-ustack', title: timeTitle },
    attachNode,
    row.text !== '' && control ? h('div', { className: 'bt-uhost' }, bubbleLine, control) : bubbleLine,
    refLine,
    (unreadLabel || row.via) ? h('div', {
      className: 'bt-utime',
      title: timeTitle,
      'data-pending-steering-label': pendingSteering ? '' : undefined,
    },
    row.via ? h(ViaTag, { via: row.via }) : null,
    unreadLabel) : null))
})

function SpeakerHead({ bot, time }) {
  return h('div', { className: 'bt-group-name', title: Number.isFinite(time) ? clockLabel(time) : undefined },
    h('span', { className: 'bt-lead' }, h(BotMark, { bot, size: 22 })), bot.name)
}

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
  row, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic = false, readOnly = false, rowKey,
  groupPart = 'full', showReplyActions, canChangeMessageHistory,
  onOpenFile, onRevealFolder, fileMentions,
  isTurnFinalAssistant = true, inProcess = false,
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
  const classicMdLabels = useMemo(
    () => ({ code: { copyLabel: t('Copy'), copiedLabel: t('Copied') } }),
    [lang],
  )
  if (!hasThinking && !hasActivity && !hasTexts && !hasImages) return null
  const rawLiveAt = row.thinkingLive ? thinkingAt?.[row.attemptId ?? 'live'] : undefined
  const liveAt = typeof rawLiveAt === 'number' ? rawLiveAt - (row.priorReasoningMs ?? 0) : undefined
  const settledThinkingMs = showCumulativeTurnMs ? (fetchedTurnMs ?? row.turnReasoningMs ?? row.reasoningMs) : row.reasoningMs
  const imageNodes = hasImages ? h(AssistantImages, { images: row.images, sessionId, parent, mode, ancestors, loadImage: loadAttachmentImage }) : null
  const fileSources = (hasTexts || hasImages) && row.fileSources?.length
    ? h(FileSources, { sources: row.fileSources }) : null
  const activityViewKey = `act:${sessionId}:${row.turn ?? row.seq ?? row.attemptId ?? 'live'}`
  if (classic) {
    const combinedText = row.texts.join('\n\n')
    const hasTime = Number.isFinite(row.time)
    const showFeedback = !inProcess && isTurnFinalAssistant && !row.streaming && feedbackAvailable && typeof row.messageId === 'string' && row.messageId !== ''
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
        'data-in-process': inProcess ? '' : undefined,
        'data-streaming': row.streaming ? '' : undefined,
        ...messageAnchor(sessionId, row.turn, 'response', sessionEventMessageId(row.seq)),
      },
      h('div', {
        ref: classicBodyRef,
        className: 'dsb-dsh-asst-body',
        title: hasTime ? clockLabel(row.time) : undefined,
        'data-text-interaction-source': !row.streaming && hasTexts ? '' : undefined,
      },
      h(MarkdownImageSession.Provider, { value: sessionId },
        row.texts.map((text, index) => h(MarkdownText, {
          key: index,
          text: normalizeFileLinks(text),
          labels: classicMdLabels,
          streaming: row.streaming && index === row.texts.length - 1,
          onOpenFile,
          onRevealFolder,
          fileMentions,
          ...(typeof actions?.browserOpenUrl === 'function' && selfId ? { onOpenPreview: url => actions.browserOpenUrl(selfId, url) } : {}),
        }))),
      imageNodes),
      fileSources,
      showReplyActions && !inProcess && hasTexts ? h(ReplyGuide, { box: classicBodyRef, active: !row.streaming }) : null,
      showReplyActions && !inProcess && !row.streaming && (hasTexts || showFeedback) ? h('div', { className: 'dsb-dsh-asst-actions' },
        hasTexts ? h(CopyTextButton, { text: combinedText, className: 'dsb-dsh-act-btn' }) : null,
        hasTexts ? h(ReadAloudButton, {
          readKey: `classic:${sessionId}:${row.messageId ?? row.seq ?? row.attemptId ?? row.turn ?? 'row'}:${row.step ?? ''}`,
          text: combinedText, roster, actions, className: 'dsb-dsh-act-btn bt-read-aloud', stopOnUnmount: true,
        }) : null,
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
        Number.isFinite(row.time) ? h('span', { className: 'dsb-dsh-msg-time dsb-dsh-asst-time', title: clockLabel(row.time) }, messageClock(row.time)) : null) : null) : null)
  }
  const rowAttr = rowKey ? { 'data-bt-row-key': rowKey, ...(sessionId ? { 'data-bt-row-session': sessionId } : {}) } : null
  const firstAttr = !hasTexts ? rowAttr : null
  return h(Fragment, null,
    showSpeaker && flat && bot ? h(SpeakerHead, { bot, time: row.time }) : null,
    hasActivity ? h(AgentActivityRow, { lines: row.activity, viewKey: activityViewKey, dataAttrs: firstAttr }) : null,
    hasThinking ? h(ThinkingRow, {
      text: row.reasoning,
      live: row.thinkingLive,
      viewKey: `${sessionId}:${row.turn ?? 't'}:${row.step ?? row.seq ?? row.attemptId ?? 'live'}`,
      textInteractionSource: !row.streaming,
      dataAttrs: !hasActivity ? firstAttr : null,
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
      tooltipTime: !row.streaming && Number.isFinite(row.time) ? row.time : undefined,
      mentionTime: row.time,
      mentionRefsByText: row.mentionRefsByText,
      textInteractionSource: !row.streaming,
    })) : null,
    imageNodes ? h('div', {
      className: 'bt-astack dsb-asst-img-stack',
      ...(!hasActivity && !hasThinking ? firstAttr : null),
      title: !row.streaming && Number.isFinite(row.time) ? clockLabel(row.time) : undefined,
    }, imageNodes) : null,
    fileSources)
})

// Bot-level tools whose `ToolCell` draws `CellEmpty` until their `tool-result` settles.
const SETTLED_ONLY_BOT_TOOLS = new Set('create_bot update_bot create_group update_group delete_group post_to_group ask_user_question read_group_chat bot_remember remember bot_forget forget'.split(' '))

// Returns true if the tool call tree (root or any nested PTC sub-call) contains a
// Bot-level tool rendered by MoMo bot's `ToolCell`.
const walkCallTree = (root) => {
  if (!root || typeof root !== 'object') return []
  const out = []
  const seen = new Set()
  const stack = Array.isArray(root.computerGroup) ? [...root.computerGroup].reverse() : [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object' || seen.has(cur.callId ?? cur)) continue
    seen.add(cur.callId ?? cur)
    out.push(cur)
    if (Array.isArray(cur.subCalls)) for (let i = cur.subCalls.length - 1; i >= 0; i -= 1) stack.push(cur.subCalls[i])
  }
  return out
}
// 0 = no Bot tool, 1 = computer-use calls only, 2 = includes another Bot-drawn tool.
function classifyToolTree(block) {
  if (!block || typeof isBotTool !== 'function') return 0
  let kind = 0
  for (const cur of walkCallTree(block)) {
    const name = toolName(cur)
    if (name !== '' && isBotTool(name)) {
      if (name === 'cua' || name === 'cua_run_code' || name.startsWith('cua_driver_native__')) kind = 1
      else return 2
    }
  }
  return kind
}
const MEMORY_SAVED_RE = /^(Saved to|Updated in|Removed from) /
const MEMORY_ALREADY_RE = /^Already in /
const MEMORY_TEAM_RE = /^(team|团队|共享)$/i

function findRosterBot(roster, ref) {
  if (!ref || !roster) return undefined
  if (roster.byId?.[ref]) return roster.byId[ref]
  const low = String(ref).toLowerCase()
  return Array.isArray(roster.bots)
    ? roster.bots.find(entry => typeof entry?.name === 'string' && entry.name.toLowerCase() === low)
    : undefined
}

// Mirrors `ToolCell/renderCall` & `MemoryEvent` visibility for settled-only Bot tools so
// rows that render `CellEmpty` stay 0px and excluded from `visibleRowCount`.
function isSettledToolVisible(cur, name, ctx) {
  if (cur.kind !== 'tool-result') return false
  const roster = ctx?.roster ?? null
  const sessionId = ctx?.sessionId ?? ''
  const arg = key => toolArgs(cur).text(key)
  const self = roster?.byId?.[sessionId]
  switch (name) {
    case 'create_bot':
      return !roster || findRosterBot(roster, arg('name')) !== undefined
    case 'update_bot': {
      const result = contentText(cur.content)
      if (cur.isError || !result.startsWith('Updated ')) return true
      if (!roster) return true
      return Boolean(findRosterBot(roster, arg('name')) ?? findRosterBot(roster, arg('bot')) ?? (arg('bot') ? undefined : self))
    }
    case 'read_group_chat': {
      const rooms = roster?.rooms ?? ctx?.rooms ?? null
      if (!Array.isArray(rooms)) return true
      const group = arg('group')
      return typeof group === 'string' && rooms.some(r => r?.name === group)
    }
    case 'ask_user_question': {
      let parsed = null
      try { parsed = JSON.parse(contentText(cur.content)) } catch { parsed = null }
      const answer = Array.isArray(parsed?.answers) ? parsed.answers[0] : undefined
      return Boolean(answer && typeof answer === 'object')
    }
    case 'bot_remember':
    case 'remember':
    case 'bot_forget':
    case 'forget': {
      if (cur.isError) return true
      const result = contentText(cur.content)
      if (MEMORY_ALREADY_RE.test(result) || !MEMORY_SAVED_RE.test(result) || !roster) return true
      const named = String(arg('scope') ?? '').trim()
      const team = MEMORY_TEAM_RE.test(named)
      const other = team || named === '' ? undefined : findRosterBot(roster, named)
      return Boolean((other && other.id !== self?.id) ? other : self)
    }
    default:
      return true
  }
}

// When `visibleOnly` is true, excludes settled-only tools while running and any settled
// tool call whose `ToolCell/renderCall` branch produces `CellEmpty`.
function hasBotToolInTree(block, visibleOnly = false, ctx = null) {
  if (!visibleOnly) return classifyToolTree(block) > 0
  if (!block || typeof isBotTool !== 'function') return false
  for (const cur of walkCallTree(block)) {
    const name = toolName(cur)
    if (name !== '' && isBotTool(name)) {
      if (!SETTLED_ONLY_BOT_TOOLS.has(name)) return true
      if (isSettledToolVisible(cur, name, ctx)) return true
    }
  }
  return false
}

function coalesceBotComputerRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return rows
  let out = null, grp = null, silent = []
  const flush = (at) => {
    if (!grp) return
    if (grp.length > 1) {
      out ??= rows.slice(0, at - grp.length - silent.length)
      const [first] = grp
      out.push({ ...first, block: { callId: first.block?.callId, turn: first.turn, kind: grp.every(r => r.block?.kind === 'tool-result') ? 'tool-result' : undefined, computerGroup: grp.map(r => r.block) } })
    } else if (out) out.push(grp[0])
    if (out && silent.length) out.push(...silent)
    grp = null; silent = []
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const tree = row?.kind === 'tool' ? classifyToolTree(row.block) : -1
    if (tree === 1) {
      if (grp && row.turn === grp[0].turn) { grp.push(row); continue }
      flush(i); grp = [row]; continue
    }
    if (grp && tree === 0 && row.turn === grp[0].turn && row.block?.kind === 'tool-result') { silent.push(row); continue }
    flush(i)
    if (out) out.push(row)
  }
  flush(rows.length)
  return out ?? rows
}

// A tool row, memoized like the message rows: the fallback closures exist only when the
// row itself renders, so a committed tool card renders once per roster or language change
// and never per stream chunk. `lang` rides along because the cards carry translated copy.
const SessionToolRow = memo(function SessionToolRow(props) {
  const {
    row, classic = false, sessionId, actions, rowKey,
    useRoster, useUi, useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
  } = props
  // Bot DM mode delegates the full call tree (including PTC sub-calls) to MoMo bot's
  // `ToolCell`, matching plugin mode: only Bot-level cards/events draw while non-Bot
  // and MCP tools stay quiet in the transcript and report running phrases via live notes.
  if (!classic) {
    const callId = row.block?.callId || row.callId || ''
    return h('div', {
      className: 'dsb-tool-wrap',
      'data-bt-slot': '',
      'data-bt-row-key': rowKey || undefined,
      'data-bt-row-session': rowKey && sessionId ? sessionId : undefined,
      'data-bt-anchor-key': callId ? row.key : undefined,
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

  return h(ClassicToolRow, { ...props, ToolCell, isBotTool, ComputerToolView, isComputerToolName })
})

/**
 * Renders the projected DM session transcript (earlier segments via EarlierParts,
 * time separators, user messages, settled card replies, thinking, Markdown replies,
 * tool call cards via `tool.call.toolview` / MoMo bot `ToolCell` / `GenericToolCard`,
 * compaction checkpoints, Bot/schedule events, and failed turns).
 */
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

export const baseTurnTailKey = key => (
  typeof key === 'string' && key.startsWith('turn-tail:')
    ? key.replace(/:(?:btw|learning|worker)$/, '')
    : key
)

export function rowSessionOf(el, includeDescendant = false) {
  if (!el) return undefined
  const own = el.getAttribute?.('data-bt-row-session')
  if (own) return own
  const earlierBoundary = el.closest?.('.bt-earlier') ?? null
  const rowAncestor = el.closest?.('[data-bt-row-session]')
  if (rowAncestor && (!earlierBoundary || earlierBoundary.contains?.(rowAncestor))) {
    const fromRowAncestor = rowAncestor.getAttribute?.('data-bt-row-session')
    if (fromRowAncestor) return fromRowAncestor
  }
  return includeDescendant
    ? (el.querySelector?.('[data-bt-row-session]')?.getAttribute?.('data-bt-row-session') || undefined)
    : undefined
}

const TurnTailRow = memo(function TurnTailRow({ row, sessionId, useRoster, useWork, actions, rowKey, turnFacts }) {
  if (typeof actions?.turnFacts !== 'function' || typeof actions?.watchTurns !== 'function') return null
  return h(Fragment, null,
    h(BtwTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions, rowKey: rowKey ? `${rowKey}:btw` : undefined, facts: turnFacts }),
    h(WorkerTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions, rowKey: rowKey ? `${rowKey}:worker` : undefined }),
    h(LearningTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions, rowKey: rowKey ? `${rowKey}:learning` : undefined, facts: turnFacts }),
    h(AgentWorkTurnTail, { turn: row.turnInfo, sessionId, useRoster, useWork, actions }),
    h(WorkflowTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }))
})

const EMPTY_SPEAKERS = new Set()

function wrapEarlierBotReply(reply, sessionId, key) {
  return h(MarkdownImageSession.Provider, { value: sessionId, key }, reply)
}

function FastSlotFallback({ render }) {
  return render()
}

function renderTranscriptRows(props) {
  const {
  groupPart = 'full', compactContext = false, customAssistant = false, agentCommands = false, canChangeMessageHistory = false,
  canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
    rows, initialSpeakers = EMPTY_SPEAKERS, initialPrevTime = undefined, initialPrevWasUser = false, wrapVirtualRow = null, omitRowKey = false, skipLeadingPartStartKey = null, inlineEarlierRowKey = undefined, canLoadEarlierParts, firstUnreadKey = null, finalAssistantKeyByTurn = null, inProcess = false, timeSeparators = true,
    onUseImage,
    sessionId, bot, roster, mentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, thinkingAt, registry, hasChatNodeSlot = true, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, turnFacts, feedback, confirmedFeedbackId = null,
    onSelectFeedback, onRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  } = props
  const seenTurnSpeaker = new Set(initialSpeakers)
  let prevTime = initialPrevTime
  let prevWasUser = initialPrevWasUser
  let usedStableEarlierKey = false

  return rows.flatMap((row) => {
    const afterUser = prevWasUser
    const wrap = (children, outerKey = row.key, isAfterUser = afterUser) => wrapVirtualRow
      ? [h('div', {
        key: outerKey,
        className: 'dsb-vrow',
        'data-bt-vrow': wrapVirtualRow === 'committed' ? row.key : undefined,
        'data-bt-row-session': wrapVirtualRow === 'committed' && sessionId ? sessionId : undefined,
        'data-vkind': row.kind === 'user' ? 'u' : (row.kind === 'part-start' ? 'earlier' : undefined),
        'data-after-u': isAfterUser ? '' : undefined,
      }, ...children)]
      : children

    if (row.kind === 'part-start') {
      prevTime = undefined
      prevWasUser = false
      if (skipLeadingPartStartKey !== null && row.key === skipLeadingPartStartKey) {
        usedStableEarlierKey = true
        return []
      }
      const renderInlineEarlier = canLoadEarlierParts && (
        inlineEarlierRowKey !== undefined
          ? row.key === inlineEarlierRowKey
          : !usedStableEarlierKey
      )
      if (renderInlineEarlier) {
        usedStableEarlierKey = true
        const earlierKey = `earlier-parts:${bot?.id ?? sessionId}`
        return wrap([h(EarlierParts, { key: earlierKey, ...earlierPartsProps })], earlierKey, false)
      }
      return wrap([h(PartLine, { key: row.key, time: row.time })], row.key, false)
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

    const pause = timeSeparators && !silentTool && Number.isFinite(row.time) && (prevTime === undefined || row.time - prevTime >= SEPARATOR_GAP_MS)
    const rowEndTime = Number.isFinite(row.endTime) ? row.endTime : row.time
    if (!silentTool && Number.isFinite(rowEndTime)) prevTime = rowEndTime
    if (!silentTool) prevWasUser = row.kind === 'user'

    const rowKey = !classic && !inProcess && !omitRowKey ? row.key : undefined
    const renderDefault = () => {
      switch (row.kind) {
        case 'user': return h(UserRow, {
          row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, lang, classic, rowKey,
          onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder,
          canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
        })
        case 'answer': return h(AnsweredReply, { node: { data: row.data } })
        case 'assistant': {
          const feedbackEnabled = Boolean(classic && !readOnly && !parent)
          const isTurnFinalAssistant = !inProcess && (!classic || finalAssistantKeyByTurn === null || !Number.isInteger(row.turn)
            || finalAssistantKeyByTurn.get(row.turn) === row.key)
          return h(AssistantRow, {
            row, groupPart, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic, readOnly, rowKey,
            showReplyActions: !agentCommands || row.isClosingReply === true,
            canChangeMessageHistory,
            onOpenFile: openSessionFile,
            onRevealFolder: revealSessionFolder,
            fileMentions: turnFileMentions.get(row.turn ?? 'none'),
            isTurnFinalAssistant,
            inProcess,
            feedbackAvailable: feedbackEnabled && feedback.available,
            feedbackItem: feedbackEnabled && row.messageId ? (feedback.items.get(row.messageId) ?? null) : null,
            feedbackPending: feedbackEnabled && row.messageId ? feedback.pendingIds.has(row.messageId) : false,
            feedbackConfirmed: feedbackEnabled && row.messageId ? confirmedFeedbackId === row.messageId : false,
            onSelectFeedback,
            onRetractFeedback,
          })
        }
        case 'tool': return h(SessionToolRow, {
          row, classic, bot, cwd, sessionId, roster: safeRoster, actions: toolActions, registry, lang, rowKey,
          compactTools: agentCommands,
          loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
          useRoster: resolvedUseRoster, useUi: resolvedUseUi, useWork: resolvedUseWork,
          useHeldCards: resolvedUseHeldCards, useBrowserHolds: resolvedUseBrowserHolds,
          useBrowserTabs: resolvedUseBrowserTabs, useBrowserPages: resolvedUseBrowserPages,
          useComputer: resolvedUseComputer,
        })
        case 'compaction': return h(CompactionRow, { row, sessionId, lang, rowKey })
        case 'native-command': return h('div', { className: 'dsb-native-command' }, h('code', { className: 'dsb-cmenu-code' }, `/${row.name}`), h('pre', { className: 'dsb-approval-code' }, row.text))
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
        case 'event-group': {
          const items = Array.isArray(row.items) ? row.items : []
          const inner = renderTranscriptRows({
            ...props,
            rows: items,
            initialSpeakers: seenTurnSpeaker,
            initialPrevTime: Number.isFinite(row.time) ? row.time : prevTime,
            initialPrevWasUser: false,
            wrapVirtualRow: null,
            omitRowKey: true,
            firstUnreadKey: null,
          })
          return h(SessionEventGroupRow, { groupKey: `${sessionId}:${row.key}`, rowKey, items, roster: safeRoster, sessionId, actions: toolActions, align: 'start', lang }, inner)
        }
        case 'event': return h(SessionEventRow, { row, selfId, sessionId, roster, actions, useWork: resolvedUseWork, readOnly, lang, classic, rowKey })
        case 'turn-trigger': return h(TurnTriggerRow, { row, sessionId, lang, rowKey })
        case 'context': return agentCommands ? h(ContextRow, { row, compact: compactContext }) : h(ContextInjectionRow, { row, sessionId, lang, rowKey })
        case 'turn-status': return h(TurnStatusRow, { row, sessionId, lang, rowKey })
        case 'model-retry': return h(ModelRetryRow, { row, sessionId, actions, lang, rowKey })
        case 'deliverables': return h(DeliverablesRow, { row, sessionId, cwd, onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder, actions, lang, rowKey })
        case 'changes': return h(SessionChangesRow, {
          row,
          sessionId,
          actions,
          rowKey,
          showGroupTime: !classic && layoutOf(roster?.prefs) !== 'flat' && row.attachedToAssistant === true && Number.isFinite(row.groupTime),
          lang,
        })
        case 'turn-error': return h(TurnErrorRow, { row, bot, sessionId, useRoster, useTurnClock, actions, lang, rowKey })
        case 'turn-tail': return h(TurnTailRow, { row, sessionId, useRoster: resolvedUseRoster, useWork: resolvedUseWork, actions, lang, rowKey, turnFacts })
        default: return null
      }
    }

    // The assistant slot still owns each reply once; its reasoning uses our default
    // process view so an extension that replaces the reply is never duplicated.
    if (groupPart === 'reasoning') return [h(Fragment, { key: `${row.key}:reasoning` }, renderDefault())]
    const rk = row.domKey ?? row.key
    const node = hasChatNodeSlot
      ? h(SlotOutlet, {
        key: rk,
        registry,
        name: CHAT_NODE_SLOT,
        slotKey: row.kind,
        resetKey: rk,
        props: { row, sessionId, bot, roster, actions, useUi, groupPart, usePresentation: () => 'comfortable' },
        fallback: renderDefault,
      })
      : h(SlotErrorBoundary, {
        key: rk,
        slotName: `${CHAT_NODE_SLOT}:${row.kind}`,
        resetKey: rk,
      }, h(FastSlotFallback, { render: renderDefault }))

    const showNew = firstUnreadKey !== null && (row.key === firstUnreadKey || row.unreadHere === true)
    if (!pause && !showNew) return wrap([node])
    const out = []
    if (showNew) out.push(h(NewDivider, { key: `${rk}:new` }))
    if (pause) out.push(h('div', { key: `${rk}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(row.time)))
    out.push(node)
    return wrap(out)
  })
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

function scanRowMeta(rows, end, classic, showThinking) {
  const speakers = new Set()
  let prevTime
  let prevWasUser = false
  for (let i = 0; i < end; i += 1) {
    const row = rows[i]
    if (row.kind === 'part-start') { prevTime = undefined; prevWasUser = false; continue }
    // Match classicRowMeta: SessionChangesRow hides async-empty changes rows, so they
    // must not advance the classic timeline across a sliced/hydrated boundary.
    if (classic && row.kind === 'changes') continue
    if ((row.kind === 'compaction' || row.kind === 'context') && !classic) continue
    let silent = false
    if (row.kind === 'tool' && !classic && !hasBotToolInTree(row.block)) {
      if (row.block?.kind === 'tool-result') continue
      silent = true
    }
    if (row.kind === 'assistant') {
      if (row.texts.length === 0 && (row.images?.length ?? 0) === 0 && !(showThinking && (row.activity.length > 0 || row.reasoning !== ''))) continue
      speakers.add(row.turn ?? row.key)
    }
    const rowEndTime = Number.isFinite(row.endTime) ? row.endTime : row.time
    if (!silent && Number.isFinite(rowEndTime)) prevTime = rowEndTime
    if (!silent) prevWasUser = row.kind === 'user'
  }
  return { speakers, prevTime, prevWasUser }
}

const TAIL_MOUNT_SIZE = 16
const TAIL_HYDRATE_BATCH = 16
const TAIL_MOUNT_THRESHOLD = 24
const VIRTUAL_THRESHOLD = 48
const VIRTUAL_OVERSCAN_PX = 1600
const VIRTUAL_MIN_ROWS = 20
const VIRTUAL_ROW_GAP_PX = 6
const VIRTUAL_SYNC_TOP_TOL_PX = 16
const VIRTUAL_SYNC_SIZE_TOL_PX = 16

const IMAGE_FILE_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i
const MD_IMAGE_RE = /!\[[^\]]*\]\(/g

function countLines(text) {
  let n = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) n += 1
  }
  return n
}

function hasPendingToolApproval(row, ctx) {
  const approvals = ctx?.approvals
  if (!Array.isArray(approvals) || approvals.length === 0) return false
  const botId = ctx?.roster?.byId?.[ctx.sessionId]?.id
  if (!botId) return false
  for (const call of walkCallTree(row.block)) {
    if (call?.kind === 'tool-result' || call?.phase === 'result' || !call?.callId) continue
    if (matchCallApprovals(approvals, { sessionId: ctx.sessionId, botId, callId: call.callId, turn: row.turn }).length > 0) {
      return true
    }
  }
  return false
}

function isDynamicallySelfMeasuringRow(row, ctx) {
  if (!row || ctx?.classic) return false
  if (row.kind === 'tool') {
    if (row.block?.kind === 'tool-result') return false
    return Array.isArray(ctx?.approvals) ? hasPendingToolApproval(row, ctx) : true
  }
  return false
}

function estimateCommittedRowHeight(row, { classic, showThinking, roster, sessionId, rooms, visibleTurnTails = null, approvals }) {
  if (!row) return 0
  if ((row.kind === 'compaction' || row.kind === 'context') && !classic) return 0
  if (row.kind === 'tool' && !classic && !hasBotToolInTree(row.block, true, { roster, sessionId, rooms })) {
    return hasPendingToolApproval(row, { roster, sessionId, approvals }) ? 120 + VIRTUAL_ROW_GAP_PX : 0
  }
  let base = 0
  switch (row.kind) {
    case 'user': {
      const text = typeof row.text === 'string' ? row.text : ''
      const len = text.length
      const extraLines = len > 0 ? countLines(text) - 1 : 0
      const imgCount = (Array.isArray(row.imageRefs) ? row.imageRefs.length : 0)
        + (Array.isArray(row.attachments) ? row.attachments.filter(a => a?.type === 'image').length : 0)
      base = 74 + Math.min(1200, Math.max(extraLines * 22, Math.ceil(len * 0.28))) + imgCount * 220
      break
    }
    case 'assistant': {
      const texts = Array.isArray(row.texts) ? row.texts : []
      const imgCount = Array.isArray(row.images) ? row.images.length : 0
      const hasThink = showThinking && ((row.activity?.length ?? 0) > 0 || Boolean(row.reasoning))
      if (texts.length === 0 && imgCount === 0 && !hasThink) return 0
      let chars = 0
      let extraLines = 0
      let mdImgs = 0
      for (const part of texts) {
        if (typeof part !== 'string' || part === '') continue
        chars += part.length
        extraLines += countLines(part) - 1
        const matches = part.match(MD_IMAGE_RE)
        if (matches) mdImgs += matches.length
      }
      const textH = chars > 0 ? Math.min(6000, Math.max(extraLines * 22, Math.ceil(chars * 0.34))) : 0
      base = 64 + textH + imgCount * 320 + mdImgs * 360 + (hasThink ? 40 : 0)
      break
    }
    case 'tool': base = 64; break
    case 'changes': base = 78; break
    case 'deliverables': {
      const files = Array.isArray(row.files) ? row.files : []
      let imgFiles = 0
      for (const f of files) {
        if (IMAGE_FILE_RE.test(f?.name || f?.path || '')) imgFiles += 1
      }
      base = 72 + imgFiles * 320
      break
    }
    case 'event-group': base = 34; break
    case 'event': base = 40; break
    case 'part-start': base = 44; break
    // Empty on most turns (`BtwTurnTail` / `LearningTurnTail` return null); turns with
    // visible BTW/Learning cards estimate non-zero before mount and self-measure on mount.
    case 'turn-tail': {
      const hasCards = visibleTurnTails === 'all'
        || (visibleTurnTails !== null && Number.isInteger(row.turn) && visibleTurnTails.has(row.turn))
      if (!hasCards) return 0
      base = 120
      break
    }
    default: base = 54; break
  }
  // Match `measureMountedSlice`, which stores `hPx + VIRTUAL_ROW_GAP_PX` for non-zero rows.
  return base > 0 ? base + VIRTUAL_ROW_GAP_PX : 0
}

export function resolveVirtualRowHeight(row, real, ctx) {
  const est = estimateCommittedRowHeight(row, ctx)
  if (est === 0) {
    return isDynamicallySelfMeasuringRow(row, ctx) && real !== undefined ? real : 0
  }
  // An expected-visible `turn-tail` or non-Bot tool with a pending inline approval must never
  // collapse to a stale `0px` cache entry or a transient pre-effect / Suspense `0px` measurement.
  if (row?.kind === 'turn-tail' || (row?.kind === 'tool' && !ctx?.classic && hasPendingToolApproval(row, ctx))) {
    return real !== undefined && real > 0 ? real : est
  }
  return real !== undefined ? real : est
}

function findOffsetIndex(offsets, target, upper = false) {
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (upper ? offsets[mid] <= target : offsets[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Upper bound: first index whose offset strictly exceeds `target`, so a run of
// zero-height rows sitting right at `target` never cuts off the visible row after them.
export const findOffsetEndIndex = (offsets, target) => findOffsetIndex(offsets, target, true)

// Finds the leading `part-start` row in Bot DM committed rows (skipping leading
// hidden `compaction`/`context` rows that render nothing in `!classic` mode).
export function findLeadingPartStartIndex(rows, classic = false) {
  if (classic || !Array.isArray(rows)) return -1
  for (let i = 0; i < rows.length; i += 1) {
    const kind = rows[i]?.kind
    if (kind === 'compaction' || kind === 'context') continue
    return kind === 'part-start' ? i : -1
  }
  return -1
}

// Measures where offset 0 of the virtualized rows actually starts in scroller document
// coordinates, accounting for any non-virtual prefix siblings (e.g. `EarlierParts`).
export function computeVirtualOriginTop(scroller, flow) {
  if (!scroller || !flow) return 0
  if (typeof scroller.getBoundingClientRect !== 'function') return flow.offsetTop || 0
  const sr = scroller.getBoundingClientRect()
  const scrollTop = scroller.scrollTop || 0
  let prefixBottom = null
  for (let el = flow.firstElementChild; el; el = el.nextElementSibling) {
    if (el.getAttribute?.('data-bt-vspacer') === 'top') {
      const r = el.getBoundingClientRect()
      return Math.max(0, scrollTop + (r.top - sr.top))
    }
    if (el.hasAttribute?.('data-bt-vrow')) {
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
      const r = el.getBoundingClientRect()
      if (r.height > 0 || r.width > 0) return Math.max(0, scrollTop + (r.top - sr.top))
      continue
    }
    if (el.classList?.contains('dsb-vspacer') || el.classList?.contains('dsb-vrow')) break
    if (!el.classList?.contains('bt-earlier') && !el.hasAttribute?.('data-bt-history-reloaded') && !el.classList?.contains('bt-time-sep')) break
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
    const r = el.getBoundingClientRect()
    if (r.height > 0 || r.width > 0) prefixBottom = r.bottom
  }
  if (prefixBottom !== null) return Math.max(0, scrollTop + (prefixBottom - sr.top) + VIRTUAL_ROW_GAP_PX)
  if (typeof flow.getBoundingClientRect === 'function') {
    const fr = flow.getBoundingClientRect()
    if (fr.height > 0 || fr.width > 0 || fr.top !== 0) {
      return Math.max(0, scrollTop + (fr.top - sr.top))
    }
  }
  return flow.offsetTop || 0
}
export const computeVirtualListTop = computeVirtualOriginTop

function sameMentionBotList(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (!x || !y || x.id !== y.id || x.name !== y.name || x.sessionId !== y.sessionId
      || x.createdAt !== y.createdAt || x.mentionNames !== y.mentionNames
      || x.avatar?.shape !== y.avatar?.shape || x.avatar?.color !== y.avatar?.color || x.avatar?.image !== y.avatar?.image) {
      return false
    }
  }
  return true
}

const ATOMIC_ANCHOR_TAGS = new Set(['P', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BUTTON', 'IMG'])

function pickInnerAnchor(row, scrollerTop, scrollerBottom) {
  let container = row
  let best = null
  for (let depth = 0; depth < 8; depth += 1) {
    let first = null
    for (let el = container.firstElementChild; el; el = el.nextElementSibling) {
      if (typeof el.getBoundingClientRect !== 'function') continue
      if (el.getAttribute?.('aria-hidden') === 'true') continue
      const cls = typeof el.className === 'string' ? el.className : ''
      if (cls.includes('bt-utools') || cls.includes('dsb-dsh-user-actions') || cls.includes('dsb-dsh-asst-actions')) continue
      const r = el.getBoundingClientRect()
      if (r.height <= 0 || r.bottom <= scrollerTop || r.top >= scrollerBottom) continue
      first = { el, rect: r }
      break
    }
    if (!first) break
    best = first
    // Stop once we reach a block starting inside the viewport or an atomic leaf block
    // (paragraph/pending image wrapper) crossing the top edge, so images expanding below
    // the reading point inside the same block never push the reading point off-screen.
    if (first.rect.top >= scrollerTop - 1) return first
    const tag = typeof first.el.tagName === 'string' ? first.el.tagName.toUpperCase() : ''
    if (ATOMIC_ANCHOR_TAGS.has(tag) || first.el.hasAttribute?.('data-bt-img-pending')) return first
    container = first.el
  }
  return best
}

function anchorIdentityOf(el) {
  if (!el) return {}
  const rowKey = el.getAttribute?.('data-bt-vrow') || el.getAttribute?.('data-bt-row-key') || undefined
  const rowSession = rowSessionOf(el)
  const msgEl = el.hasAttribute?.('data-bt-message-id') ? el : el.querySelector?.('[data-bt-message-id]')
  const msgKey = msgEl?.getAttribute?.('data-bt-message-id') || undefined
  const msgSession = msgEl?.getAttribute?.('data-bt-message-session') || undefined
  return {
    ...(rowKey ? { rowKey } : {}),
    ...(rowSession ? { rowSession } : {}),
    ...(msgKey ? { msgKey } : {}),
    ...(msgSession ? { msgSession } : {}),
  }
}

function findMatchingAnchorNode(root, attr, value, sessionAttr = null, sessionValue = null) {
  if (!root || !value || typeof root.querySelectorAll !== 'function') return null
  const list = root.querySelectorAll(`[${attr}]`)
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i]
    if (!el.isConnected) continue
    if (el.getAttribute?.(attr) !== value) continue
    if (sessionAttr && sessionValue && el.getAttribute?.(sessionAttr) !== sessionValue) continue
    if (typeof el.getBoundingClientRect !== 'function' || el.getBoundingClientRect().height > 0) return el
  }
  return null
}

function resolveAnchorTarget(anchor, scroller) {
  if (!anchor) return null
  if (anchor.el?.isConnected) {
    return { el: anchor.el, docTop: anchor.docTop, viewportTop: anchor.viewportTop }
  }
  if (anchor.rowEl?.isConnected) {
    return { el: anchor.rowEl, docTop: anchor.rowDocTop, viewportTop: anchor.rowViewportTop }
  }
  if (!scroller) return null
  const root = scroller.querySelector?.('[data-bt-flow]') ?? scroller
  const rowDocTop = Number.isFinite(anchor.rowDocTop) ? anchor.rowDocTop : anchor.docTop
  const rowViewportTop = Number.isFinite(anchor.rowViewportTop) ? anchor.rowViewportTop : anchor.viewportTop
  let el = null
  if (anchor.anchoredToMsg && anchor.msgKey) {
    el = findMatchingAnchorNode(root, 'data-bt-message-id', anchor.msgKey, 'data-bt-message-session', anchor.msgSession)
  }
  if (!el && anchor.anchoredToRowKey && anchor.rowKey) {
    el = findMatchingAnchorNode(root, 'data-bt-row-key', anchor.rowKey, 'data-bt-row-session', anchor.rowSession)
  }
  if (!el && anchor.rowKey) {
    const baseKey = baseTurnTailKey(anchor.rowKey)
    el = baseKey !== anchor.rowKey
      ? (findMatchingAnchorNode(root, 'data-bt-row-key', anchor.rowKey, 'data-bt-row-session', anchor.rowSession)
        ?? findMatchingAnchorNode(root, 'data-bt-vrow', baseKey, 'data-bt-row-session', anchor.rowSession))
      : (findMatchingAnchorNode(root, 'data-bt-vrow', baseKey, 'data-bt-row-session', anchor.rowSession)
        ?? findMatchingAnchorNode(root, 'data-bt-row-key', anchor.rowKey, 'data-bt-row-session', anchor.rowSession))
  }
  let usedMsgFallback = false
  if (!el && anchor.msgKey) {
    el = findMatchingAnchorNode(root, 'data-bt-message-id', anchor.msgKey, 'data-bt-message-session', anchor.msgSession)
    usedMsgFallback = Boolean(el)
  }
  if (!el) return null
  if (usedMsgFallback && Number.isFinite(anchor.msgViewportTop)) {
    return {
      el,
      docTop: Number.isFinite(anchor.msgDocTop) ? anchor.msgDocTop : rowDocTop,
      viewportTop: anchor.msgViewportTop,
    }
  }
  return { el, docTop: rowDocTop, viewportTop: rowViewportTop }
}

function findCommittedIndexByAnchor(rows, anchor, sessionId) {
  if (!anchor || !Array.isArray(rows)) return -1
  if (anchor.rowKey && (!anchor.rowSession || anchor.rowSession === sessionId)) {
    const baseKey = baseTurnTailKey(anchor.rowKey)
    const idx = rows.findIndex(row => row.key === anchor.rowKey || row.key === baseKey)
    if (idx >= 0) return idx
  }
  if (anchor.msgKey && (!anchor.msgSession || anchor.msgSession === sessionId)) {
    return rows.findIndex(row => (
      sessionEventMessageId(row.seq) === anchor.msgKey
      || (Array.isArray(row.seqs) && row.seqs.some(s => sessionEventMessageId(s) === anchor.msgKey))
      || row.key === anchor.msgKey
    ))
  }
  return -1
}

export function captureViewportAnchor(scroller, flow) {
  if (!scroller || !flow) return null
  const scrollerRect = scroller.getBoundingClientRect()
  const scrollerTop = scrollerRect.top
  const scrollerBottom = scrollerRect.bottom
  const scrollTop = scroller.scrollTop
  for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
    if (!child.hasAttribute('data-bt-vrow') && !child.classList?.contains('dsb-vrow') && !child.classList?.contains('bt-earlier')) continue
    const rect = child.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > scrollerTop && rect.top < scrollerBottom) {
      const rowViewportTop = rect.top - scrollerTop
      // When a tall virtual row (e.g. multiple images or a long reply) starts above the
      // viewport top, anchor to the first visible block inside it so intra-row image loads
      // above the viewport compensate scrollTop instead of shifting visible content down.
      const inner = rect.top < scrollerTop - 1 ? pickInnerAnchor(child, scrollerTop, scrollerBottom) : null
      const el = inner ? inner.el : child
      const viewportTop = inner ? (inner.rect.top - scrollerTop) : rowViewportTop
      const msgEl = child.hasAttribute?.('data-bt-message-id') ? child : child.querySelector?.('[data-bt-message-id]')
      let msgViewportTop
      let msgDocTop
      if (msgEl && msgEl !== child && typeof msgEl.getBoundingClientRect === 'function') {
        const msgRect = msgEl.getBoundingClientRect()
        if (msgRect.height > 0) {
          msgViewportTop = msgRect.top - scrollerTop
          msgDocTop = scrollTop + msgViewportTop
        }
      }
      return {
        el,
        docTop: scrollTop + viewportTop,
        viewportTop,
        scrollTop,
        scrollHeight: scroller.scrollHeight || 0,
        ...anchorIdentityOf(child),
        ...(Number.isFinite(msgViewportTop) ? { msgViewportTop, msgDocTop } : {}),
        ...(inner ? { rowEl: child, rowDocTop: scrollTop + rowViewportTop, rowViewportTop } : {}),
      }
    }
  }
  // When transitioning from non-virtualized (<=VIRTUAL_THRESHOLD or forceFullMount) to virtualized,
  // rows do not yet carry `data-bt-vrow`; fall back to visible `[data-bt-row-key]` / `[data-bt-message-id]`
  // elements so the initial `topSpacer` insertion stays anchored even after React remounts every row wrapper.
  if (typeof flow.querySelectorAll === 'function' && !flow.querySelector?.('[data-bt-vrow], .dsb-vrow')) {
    for (const el of flow.querySelectorAll('[data-bt-row-key], [data-bt-message-id]')) {
      if (el.parentElement?.closest?.('[data-bt-row-key]')) continue
      const rect = el.getBoundingClientRect()
      if (rect.height > 0 && rect.bottom > scrollerTop && rect.top < scrollerBottom) {
        const viewportTop = rect.top - scrollerTop
        const identity = anchorIdentityOf(el)
        const anchoredToMsg = Boolean(el.hasAttribute?.('data-bt-message-id') && identity.msgKey)
        const anchoredToRowKey = !anchoredToMsg && Boolean(el.hasAttribute?.('data-bt-row-key') && identity.rowKey)
        return {
          el,
          docTop: scrollTop + viewportTop,
          viewportTop,
          scrollTop,
          scrollHeight: scroller.scrollHeight || 0,
          ...identity,
          ...(anchoredToMsg ? { anchoredToMsg: true } : {}),
          ...(anchoredToRowKey ? { anchoredToRowKey: true } : {}),
        }
      }
    }
  }
  return null
}

// Computes the remaining scrollTop adjustment needed to hold `anchor` visually steady.
// Combining `docDrift` (invariant under pure user scrolling) with `visualDrift` (zero when
// native Scroll Anchoring, `EarlierParts`, or browser clamping already shifted `scrollTop`)
// guarantees zero double-compensation and zero interference with manual scrolling.
export function computeAnchorDrift(anchor, scroller) {
  if (!anchor || !scroller) return 0
  const useEl = resolveAnchorTarget(anchor, scroller)
  if (!useEl) return 0
  const scrollerTop = scroller.getBoundingClientRect().top
  const curViewportTop = useEl.el.getBoundingClientRect().top - scrollerTop
  const docDrift = (scroller.scrollTop + curViewportTop) - useEl.docTop
  if (Math.abs(docDrift) <= 0.5) return 0
  if (Number.isFinite(useEl.viewportTop)) {
    const visualDrift = curViewportTop - useEl.viewportTop
    if (Math.abs(visualDrift) <= 0.5 || Math.sign(visualDrift) !== Math.sign(docDrift)) return 0
    return Math.sign(docDrift) * Math.min(Math.abs(docDrift), Math.abs(visualDrift))
  }
  return docDrift
}

function isVisibleSessionRow(row, { classic, showThinking, roster, sessionId, rooms }) {
  if (!row || row.kind === 'part-start' || row.kind === 'turn-tail') return false
  if (!classic && (row.kind === 'compaction' || row.kind === 'context')) return false
  if (!classic && row.kind === 'tool' && !hasBotToolInTree(row.block, true, { roster, sessionId, rooms })) return false
  if (row.kind === 'assistant') {
    return row.texts.length > 0
      || (row.images?.length ?? 0) > 0
      || (showThinking && (row.activity.length > 0 || row.reasoning !== ''))
  }
  return true
}

function countVisibleRows(rows, ctx) {
  let count = 0
  for (const row of rows) if (isVisibleSessionRow(row, ctx)) count += 1
  return count
}

// AgentTurnView folds consecutive tool calls and progress notes into one work log.
// Counting every child would stop history auto-fill before older replies reach the viewport.
function countVisibleAgentRows(sections, ctx) {
  let count = 0
  for (const section of sections) {
    let inProcess = false
    for (const item of section.kind === 'turn' ? section.items : [section]) {
      if (!isVisibleSessionRow(item.row, ctx)) continue
      if (!item.process || !inProcess) count += 1
      inProcess = item.process
    }
  }
  return count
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

export function SessionTranscript({
  log, sessionId, parent, mode, ancestors, bot, roster, actions, classic = false, agentCommands = false, feed, readOnly = false, onOpenSubagent, onUseImage,
  running = false, connectionPaused = false, waiting = false, historyEditBlocked = false,
  useUi, useRoster, useWork, useTurnClock, useHeldCards,
  useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
  thinkingAt, hasMore = false, quietSeq = -1, reloadEpoch = 0, forceFullMount = false, forceEarlierParts = false,
  scrollerRef, following = true, initialScrollTop, followRef, beforeBreakFollowRef, reconcileAnchorRef,
  onDeferState, onTailHydrated, onProgrammaticScroll, registry = defaultSlots, resolveAnchorRef = null,
  earlierRestoreRef = null, onEarlierState = null, pendingSends = EMPTY_SENDS, reconnecting = false,
}) {
  // The memoized rows read `t()` at render time, so the language travels as a prop:
  // a switch re-renders them in the new language, and a stream chunk never changes it.
  const lang = useUiLanguage()
  const failedLearningVersion = useFailedAnswersVersion()
  const nodeSlots = useSlotEntries(registry, CHAT_NODE_SLOT)
  const customAssistant = agentCommands && nodeSlots.some(entry => entry.key === 'assistant')
  const hasChatNodeSlot = nodeSlots.length > 0
  const rawRows = useMemo(() => buildSessionRowParts(log, { roster, sessionId, classic: classic && !agentCommands, agentCommands }), [log, roster, sessionId, classic, agentCommands])
  const rowParts = useMemo(() => {
    const parts = { ...rawRows, ...groupGeneratedImageRows(rawRows) }
    if (classic) return parts
    const committed = coalesceBotComputerRows(parts.committed)
    const live = coalesceBotComputerRows(parts.live)
    return committed === parts.committed && live === parts.live ? parts : { ...parts, committed, live }
  }, [rawRows, classic])
  const turnFacts = useMemo(() => {
    const facts = extractTurnFacts(log?.events, { roster, sessionId, classic })
    const lastTail = rowParts.live.findLast(row => row.kind === 'turn-tail')
      ?? rowParts.committed.findLast(row => row.kind === 'turn-tail')
    return isWorkflowCaptureTurn(lastTail?.turnInfo) ? { ...facts, workflowCaptureTurn: lastTail.turn } : facts
  }, [log?.events, roster, sessionId, classic, rowParts.live, rowParts.committed])
  const turnSig = useMemo(() => turnFactsSignature(turnFacts), [turnFacts])
  const turnFactsRef = useRef(turnFacts)
  turnFactsRef.current = turnFacts
  const stableTurnFacts = useMemo(() => turnFactsRef.current, [turnSig, sessionId])
  // Sync turn facts (`{ turns, openTurn }`) during layout before paint so `BtwTurnTail` /
  // `LearningTurnTail` read fresh turn boundaries without racing `measureMountedSlice()`,
  // keyed on `turnSig` so non-turn streaming chunks never fan out re-renders.
  useLayoutEffect(() => {
    if (typeof actions?.noteTurnFacts !== 'function' || !sessionId) return undefined
    actions.noteTurnFacts(sessionId, turnFactsRef.current)
    return undefined
  }, [turnSig, sessionId, actions])
  useLayoutEffect(() => () => {
    if (typeof actions?.noteTurnFacts === 'function' && sessionId) actions.noteTurnFacts(sessionId, null)
  }, [sessionId, actions])
  const showThinking = thinkingShown(roster?.prefs)
  const resolvedUseUi = fnOr(useUi, NO_OBJ_HOOK)
  const resolvedUseWork = fnOr(useWork, NO_WORK_HOOK)
  const hasWorkHook = typeof useWork === 'function'
  const sessionApprovalsJson = resolvedUseWork((work) => {
    if (classic || !hasWorkHook) return ''
    const list = work?.approvals
    const botId = roster?.byId?.[sessionId]?.id
    if (!Array.isArray(list) || list.length === 0 || !sessionId || !botId) return ''
    const matched = []
    for (const entry of list) {
      if (!entry || entry.answerable === false || entry.roomId || entry.taskId) continue
      if (entry.sessionId !== sessionId || entry.botId !== botId || !entry.callId) continue
      matched.push({
        callId: entry.callId,
        sessionId: entry.sessionId,
        botId: entry.botId,
        ...(typeof entry.callTurn === 'number' ? { callTurn: entry.callTurn } : {}),
      })
    }
    return matched.length > 0 ? JSON.stringify(matched) : ''
  })
  const sessionApprovals = useMemo(
    () => (hasWorkHook ? (sessionApprovalsJson ? JSON.parse(sessionApprovalsJson) : EMPTY_WORK.approvals) : undefined),
    [hasWorkHook, sessionApprovalsJson],
  )
  const visit = resolvedUseUi(state => state?.visits?.[sessionId])
  const firstUnreadIn = (rows) => {
    for (const row of rows) {
      if (row.kind === 'part-start' || row.kind === 'compaction' || row.kind === 'turn-tail' || row.kind === 'context') continue
      if (!isVisibleSessionRow(row, { classic: false, showThinking, roster, sessionId, rooms: roster?.rooms })) continue
      if (unseenSince(visit, row.time) || row.galleryRows?.some(image => unseenSince(visit, image.time))) return row.key
    }
    return null
  }
  const committedFirstUnreadKey = useMemo(
    () => (classic || typeof visit?.seen !== 'number' ? null : firstUnreadIn(rowParts.committed)),
    [classic, visit?.seen, visit?.entered, rowParts.committed, showThinking, roster, sessionId],
  )
  const firstUnreadKey = useMemo(
    () => (committedFirstUnreadKey !== null || classic || typeof visit?.seen !== 'number'
      ? committedFirstUnreadKey
      : firstUnreadIn(rowParts.live)),
    [committedFirstUnreadKey, classic, visit?.seen, visit?.entered, rowParts.live, showThinking, roster, sessionId],
  )
  const displayCommitted = useMemo(
    () => agentCommands ? rowParts.committed : compactSessionRows(rowParts.committed, {
      classic,
      roster,
      sessionId,
      showThinking,
      firstUnreadKey,
      separatorGapMs: SEPARATOR_GAP_MS,
      turns: turnFacts.turns,
    }),
    [agentCommands, rowParts.committed, classic, roster, sessionId, showThinking, firstUnreadKey, turnFacts.turns, failedLearningVersion],
  )
  const totalCommitted = displayCommitted.length

  // True bidirectional windowed virtualization for long Bot transcripts (#3002):
  // measures real rendered DOM heights (via commit + ResizeObserver) into `measuredHeightsRef`,
  // anchors scroll position to the first visible DOM element before/after window slides, and
  // keeps only rows near the viewport (plus generous overscan) mounted in the DOM.
  const emptyShift = (sid = null) => ({ sessionId: sid, deltaPx: 0, applied: false })
  const emptyPrevTop = () => ({ sessionId: null, start: 0, topPx: 0, firstKey: null, earliestSeq: null, markers: [] })
  const rowModeKey = `${classic ? 1 : 0}:${showThinking ? 1 : 0}`
  const measuredHeightsRef = useRef({ sessionId: null, width: 0, modeKey: '', map: new Map(), needsHydrate: true })
  const pendingShrinkKeysRef = useRef(new Set())
  const heightsDirtyRef = useRef(false)
  const anchorRef = useRef(null)
  const prevHeadRef = useRef({ sessionId: null, firstKey: null, len: 0 })
  const earlierPartsMountedRef = useRef(null)
  const pendingPrependShiftRef = useRef(emptyShift())
  const lastObservedWidthRef = useRef(0)
  const hiddenWhileMountedRef = useRef(false)
  const lastVisibleTopRef = useRef({ sessionId: null, top: 0 })
  const restorePendingRef = useRef(false)
  const skipNextAnchorCaptureRef = useRef(false)
  const mountedSessionRef = useRef(null)
  const sessionVisitRef = useRef(0)
  if (measuredHeightsRef.current.sessionId !== sessionId) {
    measuredHeightsRef.current = { sessionId, width: 0, modeKey: rowModeKey, map: new Map(), needsHydrate: true }
    pendingShrinkKeysRef.current = new Set()
    heightsDirtyRef.current = false
    anchorRef.current = null
    prevHeadRef.current = { sessionId, firstKey: null, len: 0 }
    earlierPartsMountedRef.current = null
    pendingPrependShiftRef.current = emptyShift(sessionId)
    lastObservedWidthRef.current = 0
    hiddenWhileMountedRef.current = false
    lastVisibleTopRef.current = { sessionId, top: 0 }
    restorePendingRef.current = false
    skipNextAnchorCaptureRef.current = false
    mountedSessionRef.current = null
    sessionVisitRef.current += 1
  } else if (measuredHeightsRef.current.modeKey !== rowModeKey) {
    // Only assistant rows change height with `showThinking`; keep every other measured
    // row so toggling it does not bounce the whole virtual window.
    const keep = measuredHeightsRef.current.map
    for (const row of [...rowParts.committed, ...rowParts.live]) {
      if (row.kind === 'assistant' && (row.reasoning !== '' || (row.activity?.length ?? 0) > 0)) keep.delete(row.key)
    }
    measuredHeightsRef.current.modeKey = rowModeKey
    pendingShrinkKeysRef.current = new Set()
    heightsDirtyRef.current = true
  }
  const sessionVisit = sessionVisitRef.current
  const [heightTick, setHeightTick] = useState(0)
  const [viewportMetrics, setViewportMetrics] = useState({ sessionId: null, visit: -1, scrollTop: 0, height: 0, flowTop: 0, scrollTopSynced: false })
  const syncViewportMetrics = (nextTop, nextHeight, nextFlowTop, nextSynced, force, topTol, sizeTol) => {
    setViewportMetrics(prev => (
      prev.visit === sessionVisitRef.current
        && !force
        && prev.scrollTopSynced === nextSynced
        // Use the live unfollowed flag (`nextSynced = !followingNow`) rather than the render-closure
        // `following` prop so an unfollow transition before React re-renders never drops scrollTop.
        && (!nextSynced || Math.abs(prev.scrollTop - nextTop) < topTol)
        && Math.abs(prev.height - nextHeight) < sizeTol
        && Math.abs(prev.flowTop - nextFlowTop) < sizeTol
        ? prev
        : { sessionId, visit: sessionVisitRef.current, scrollTop: nextTop, height: nextHeight, flowTop: nextFlowTop, scrollTopSynced: nextSynced }
    ))
  }
  const activeMetrics = viewportMetrics.visit === sessionVisit
    ? viewportMetrics
    : { sessionId, visit: sessionVisit, scrollTop: 0, height: 0, flowTop: 0, scrollTopSynced: false }
  const activeMetricsRef = useRef(activeMetrics)
  activeMetricsRef.current = activeMetrics
  const canVirtualize = !classic
    && !forceFullMount
    && totalCommitted > VIRTUAL_THRESHOLD
    && Boolean(scrollerRef)
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true

  // Only delay the initial mount. A transcript crossing the threshold later
  // must keep its existing contents while the window is being measured.
  const preparing = canVirtualize && !activeMetrics.height
    && mountedSessionRef.current !== sessionId && typeof onDeferState === 'function'
  const [classicGroupingSettled, setClassicGroupingSettled] = useState(() => ClassicGroupedRows.isReady?.() ?? true)
  const classicDeferring = classic && !agentCommands && !classicGroupingSettled && !(ClassicGroupedRows.isReady?.() ?? true)
  const initialScrollTopRef = useRef(initialScrollTop)
  initialScrollTopRef.current = initialScrollTop
  const initVirtualWindow = useCallback((node) => {
    const height = node?.clientHeight || 0
    const flow = node?.querySelector?.('[data-bt-flow]')
    const width = (flow?.clientWidth || node?.clientWidth) || 0
    if (!height || !width) return false
    const cached = readCachedRowHeights(sessionId, width, rowModeKey)
    if (cached) {
      measuredHeightsRef.current = { sessionId, width, modeKey: rowModeKey, map: cached, needsHydrate: false }
    } else if (width > 0) {
      measuredHeightsRef.current.width = width
      measuredHeightsRef.current.modeKey = rowModeKey
      measuredHeightsRef.current.needsHydrate = false
    }
    const flowTop = flow ? computeVirtualOriginTop(node, flow) : 0
    const scrollTop = Number.isFinite(initialScrollTopRef.current)
      ? initialScrollTopRef.current
      : (node.scrollTop || 0)
    lastVisibleTopRef.current = { sessionId, top: scrollTop }
    setViewportMetrics({ sessionId, visit: sessionVisitRef.current, scrollTop, height, flowTop, scrollTopSynced: Number.isFinite(initialScrollTopRef.current) })
    return true
  }, [sessionId, rowModeKey])
  useLayoutEffect(() => {
    if (!preparing) return
    const node = scrollerRef?.current
    if (!node) return
    initVirtualWindow(node)
  }, [preparing, scrollerRef, initVirtualWindow])
  const onDeferStateRef = useRef(onDeferState)
  onDeferStateRef.current = onDeferState
  const deferStateRef = useRef(null)
  const lastReportedDeferRef = useRef(null)
  const flushDeferState = useCallback(() => {
    const next = deferStateRef.current
    if (!next) return
    const prev = lastReportedDeferRef.current
    if (prev && prev[0] === next[0] && prev[1] === next[1] && prev[2] === next[2] && prev[3] === next[3] && prev[4] === next[4]) {
      return
    }
    lastReportedDeferRef.current = next
    onDeferStateRef.current?.(next[0], next[1], next[2], next[3], next[4])
  }, [])
  useLayoutEffect(() => () => {
    lastReportedDeferRef.current = null
    onDeferStateRef.current?.(false, 0, 0, false, false)
  }, [])

  const measureFlowRowsRef = useRef(null)
  const scheduleSyncRef = useRef(null)
  const onProgrammaticScrollRef = useRef(onProgrammaticScroll)
  onProgrammaticScrollRef.current = onProgrammaticScroll
  const wasFollowingRef = useRef(following)
  const followingRef = useRef(following)
  followingRef.current = following
  const isLiveFollowingRef = useRef(false)
  isLiveFollowingRef.current = following && rowParts.live.length > 0
  const applyScrollDrift = useCallback((scroller, drift) => {
    const beforeTop = scroller.scrollTop
    scroller.scrollTop = beforeTop + drift
    const applied = scroller.scrollTop - beforeTop
    if (applied !== 0) {
      noteScrollTop(scroller)
      onProgrammaticScrollRef.current?.(applied)
    }
  }, [])
  const isFollowingTail = (scroller) => (followRef
    ? followRef.current === true
    : (followingRef.current || scroller?.getAttribute?.('data-bt-following-tail') === 'true'))
  useEffect(() => {
    if (!canVirtualize) return undefined
    const scroller = scrollerRef?.current
    if (!scroller) return undefined
    const flow = scroller.querySelector('[data-bt-flow]')
    let rafId = 0
    const isHidden = () => scroller.clientHeight === 0 || scroller.clientWidth === 0
    if (lastVisibleTopRef.current.sessionId !== sessionId) {
      lastVisibleTopRef.current = {
        sessionId,
        top: activeMetrics.height > 0 ? activeMetrics.scrollTop : (isHidden() ? 0 : (scroller.scrollTop || 0)),
      }
    }
    if (isHidden()) hiddenWhileMountedRef.current = true
    const anchorAlive = (a) => Boolean(resolveAnchorTarget(a, scroller))
    const reconcileAnchorDrift = () => {
      if (isHidden() || hiddenWhileMountedRef.current) return false
      const atEnd = Math.max(0, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop <= 1
      if (!isFollowingTail(scroller) && anchorAlive(anchorRef.current)) {
        const drift = computeAnchorDrift(anchorRef.current, scroller)
        if (Math.abs(drift) > 0.5 && (!atEnd || drift < -0.5)) {
          applyScrollDrift(scroller, drift)
          anchorRef.current = captureViewportAnchor(scroller, flow)
          return true
        }
        const curScrollHeight = scroller.scrollHeight || 0
        if (Number.isFinite(anchorRef.current.scrollHeight) && Math.abs(curScrollHeight - anchorRef.current.scrollHeight) > 1) {
          anchorRef.current = captureViewportAnchor(scroller, flow)
        }
      }
      return false
    }
    const sync = () => {
      if (isHidden()) {
        hiddenWhileMountedRef.current = true
        rafId = 0
        return
      }
      if (preparing) {
        rafId = 0
        initVirtualWindow(scroller)
        return
      }
      const wasHidden = hiddenWhileMountedRef.current
      hiddenWhileMountedRef.current = false
      const reconciled = wasHidden ? false : reconcileAnchorDrift()
      const savedTop = lastVisibleTopRef.current.sessionId === sessionId ? lastVisibleTopRef.current.top : 0
      if (wasHidden && !reconciled && !isFollowingTail(scroller) && (scroller.scrollTop || 0) === 0 && savedTop > 0) {
        const maxScroll = Math.max(0, (scroller.scrollHeight || 0) - (scroller.clientHeight || 0))
        const target = Math.min(savedTop, maxScroll)
        if (target > 0.5) applyScrollDrift(scroller, target)
      }
      // Re-measure rows whose shrink was deferred while `[data-bt-img-pending]` was mounted
      // before clearing `rafId`, so `measureMountedSlice()` does not enqueue a redundant rAF.
      if (pendingShrinkKeysRef.current.size > 0) measureFlowRowsRef.current?.()
      rafId = 0
      const nextHeight = scroller.clientHeight || 0
      const nextWidth = (flow?.clientWidth || scroller.clientWidth) || 0
      if (nextWidth > 0 && measuredHeightsRef.current.needsHydrate) {
        if (measuredHeightsRef.current.map.size === 0) {
          const cachedHeights = readCachedRowHeights(sessionId, nextWidth, rowModeKey)
          if (cachedHeights) {
            measuredHeightsRef.current = { sessionId, width: nextWidth, modeKey: rowModeKey, map: cachedHeights, needsHydrate: false }
            heightsDirtyRef.current = true
          } else {
            measuredHeightsRef.current.width = nextWidth
            measuredHeightsRef.current.modeKey = rowModeKey
            measuredHeightsRef.current.needsHydrate = false
          }
        } else {
          measuredHeightsRef.current.needsHydrate = false
        }
      }
      const nextTop = scroller.scrollTop || 0
      const nextFlowTop = flow ? computeVirtualOriginTop(scroller, flow) : 0
      const followingNow = isFollowingTail(scroller)
      const nextSynced = !followingNow
      const bumpHeights = heightsDirtyRef.current
      heightsDirtyRef.current = false
      const holdPendingRestoreTop = restorePendingRef.current && !followingNow && nextTop === 0 && (activeMetricsRef.current.scrollTop > 0 || lastVisibleTopRef.current.top > 0)
      if (!holdPendingRestoreTop) lastVisibleTopRef.current = { sessionId, top: nextTop }
      const hadPrependShift = pendingPrependShiftRef.current.sessionId === sessionId
        && pendingPrependShiftRef.current.deltaPx !== 0
      if (hadPrependShift) pendingPrependShiftRef.current = emptyShift(sessionId)
      if (!followingNow && !holdPendingRestoreTop) anchorRef.current = captureViewportAnchor(scroller, flow)
      if (!holdPendingRestoreTop) {
        syncViewportMetrics(nextTop, nextHeight, nextFlowTop, nextSynced, hadPrependShift, VIRTUAL_SYNC_TOP_TOL_PX, VIRTUAL_SYNC_SIZE_TOL_PX)
      }
      if (bumpHeights) setHeightTick(tick => tick + 1)
    }
    const schedule = () => {
      if (rafId !== 0) return
      rafId = requestAnimationFrame(sync)
    }
    scheduleSyncRef.current = schedule
    const onFlowResize = () => {
      if (isHidden()) {
        hiddenWhileMountedRef.current = true
        return
      }
      const nextWidth = (flow ? flow.clientWidth : scroller.clientWidth) || 0
      const widthChanged = nextWidth > 0 && lastObservedWidthRef.current > 0 && Math.abs(nextWidth - lastObservedWidthRef.current) > 1
      if (nextWidth > 0) lastObservedWidthRef.current = nextWidth
      if (widthChanged) {
        measuredHeightsRef.current.map.clear()
        pendingShrinkKeysRef.current.clear()
        heightsDirtyRef.current = true
      }
      if (!hiddenWhileMountedRef.current) reconcileAnchorDrift()
      if (!isLiveFollowingRef.current || widthChanged) measureFlowRowsRef.current?.()
      schedule()
    }
    const onMediaSettled = (event) => {
      if (event?.target?.tagName === 'IMG') {
        measureFlowRowsRef.current?.()
        schedule()
      }
    }
    const onScrollerScroll = () => {
      if (isHidden()) {
        hiddenWhileMountedRef.current = true
        return
      }
      lastVisibleTopRef.current = { sessionId, top: scroller.scrollTop || 0 }
      // Only read layout when an anchor is active; refreshing immediately (before rAF) ensures
      // a pre-rAF ResizeObserver expansion on a newly revealed row anchors to that row instead of
      // compensating it offscreen.
      const anchor = anchorRef.current
      if (anchorAlive(anchor)) {
        const curScrollHeight = scroller.scrollHeight || 0
        const curTop = scroller.scrollTop || 0
        const curEnd = Math.max(0, curScrollHeight - (scroller.clientHeight || 0))
        if (isFollowingTail(scroller) && curEnd - curTop <= 1 && curTop > anchor.scrollTop + 0.5) {
          anchorRef.current = null
        } else if (!Number.isFinite(anchor.scrollHeight) || Math.abs(curScrollHeight - anchor.scrollHeight) <= 1) {
          if (Math.abs(curTop - anchor.scrollTop) > 0.5) {
            const next = captureViewportAnchor(scroller, flow)
            if (next) {
              anchorRef.current = next
            } else {
              anchor.scrollTop = curTop
              anchor.viewportTop = anchor.docTop - curTop
              if (Number.isFinite(anchor.rowDocTop)) anchor.rowViewportTop = anchor.rowDocTop - curTop
            }
          }
        } else if (Math.abs(computeAnchorDrift(anchor, scroller)) <= 0.5) {
          anchorRef.current = captureViewportAnchor(scroller, flow)
        }
      }
      schedule()
    }
    const captureBreakAnchor = () => {
      anchorRef.current = captureViewportAnchor(scroller, flow)
    }
    if (beforeBreakFollowRef) beforeBreakFollowRef.current = captureBreakAnchor
    if (reconcileAnchorRef) reconcileAnchorRef.current = reconcileAnchorDrift
    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || document.hidden) return
      // Hold the slot while `sync` measures: with `rafId` at 0 a deferred image shrink would
      // queue a frame whose handle `sync` then overwrites, leaving it running after cleanup.
      if (rafId !== 0) cancelAnimationFrame(rafId)
      rafId = -1
      sync()
    }
    if (!preparing) sync()
    scroller.addEventListener('scroll', onScrollerScroll, { passive: true })
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (flow) {
      flow.addEventListener('load', onMediaSettled, { capture: true, passive: true })
      flow.addEventListener('error', onMediaSettled, { capture: true, passive: true })
    }
    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(onFlowResize)
      ro.observe(scroller)
      if (flow) ro.observe(flow)
    }
    return () => {
      if (scheduleSyncRef.current === schedule) scheduleSyncRef.current = null
      if (beforeBreakFollowRef?.current === captureBreakAnchor) beforeBreakFollowRef.current = null
      if (reconcileAnchorRef?.current === reconcileAnchorDrift) reconcileAnchorRef.current = null
      scroller.removeEventListener('scroll', onScrollerScroll)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (flow) {
        flow.removeEventListener('load', onMediaSettled, { capture: true })
        flow.removeEventListener('error', onMediaSettled, { capture: true })
      }
      ro?.disconnect()
      if (rafId !== 0) cancelAnimationFrame(rafId)
    }
  }, [canVirtualize, scrollerRef, sessionId, rowModeKey, following, preparing, initVirtualWindow, followRef, beforeBreakFollowRef, reconcileAnchorRef, applyScrollDrift])

  // Keep a live viewport anchor while virtualization is temporarily inactive (e.g. `forceFullMount`
  // during `messageJump`/`jumpPinned`, or `<= VIRTUAL_THRESHOLD` before crossing 48 rows) so
  // `virtualActive: false -> true` always holds the reader's exact reading row across DOM remount.
  useEffect(() => {
    if (canVirtualize || classic) return undefined
    const scroller = scrollerRef?.current
    if (!scroller) return undefined
    const flow = scroller.querySelector?.('[data-bt-flow]')
    if (!flow) return undefined
    const capture = () => {
      if (scroller.clientHeight === 0 || scroller.clientWidth === 0) return
      if (isFollowingTail(scroller)) {
        anchorRef.current = null
        return
      }
      anchorRef.current = captureViewportAnchor(scroller, flow)
    }
    capture()
    scroller.addEventListener('scroll', capture, { passive: true })
    return () => { scroller.removeEventListener('scroll', capture) }
  }, [canVirtualize, classic, scrollerRef, sessionId, forceFullMount, following, followRef])

  const virtualActive = canVirtualize && activeMetrics.height > 0
  const wasVirtualActiveRef = useRef(virtualActive)
  const prevTopRef = useRef(emptyPrevTop())
  const canLoadEarlierParts = typeof actions?.earlier === 'function'
  const leadingPartStartIndex = useMemo(
    () => findLeadingPartStartIndex(rowParts.committed, classic),
    [rowParts.committed, classic],
  )
  // Hoist a leading Bot DM `part-start` row into the persistent top `EarlierParts` slot
  // regardless of `virtualActive`, so toggling virtualization (e.g. crossing 48 rows or
  // `messageJump` toggling `forceFullMount`) never unmounts loaded earlier pages.
  const hoistLeadingPartStart = !classic
    && log?.header !== null
    && !hasMore
    && canLoadEarlierParts
    && leadingPartStartIndex >= 0
  const skipLeadingPartStartKey = hoistLeadingPartStart ? rowParts.committed[leadingPartStartIndex].key : null
  useLayoutEffect(() => {
    const scroller = scrollerRef?.current
    if (!scroller || !virtualActive) return undefined
    scroller.setAttribute('data-bt-virtual', '')
    return () => { scroller.removeAttribute('data-bt-virtual') }
  }, [scrollerRef, virtualActive])
  const hasTurnTailCards = typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  const visibleTurnTails = useMemo(
    () => (virtualActive && hasTurnTailCards ? visibleTurnTailSet(displayCommitted, roster, sessionId, turnFacts.turns) : null),
    [virtualActive, hasTurnTailCards, displayCommitted, roster, sessionId, turnFacts.turns, failedLearningVersion],
  )
  const visibleTurnTailsRef = useRef(visibleTurnTails)
  visibleTurnTailsRef.current = visibleTurnTails
  const earliestSeq = Number.isFinite(log?.events?.[0]?.seq) ? log.events[0].seq : null
  const virtualLayout = useMemo(() => {
    if (!virtualActive) return null
    const rows = displayCommitted
    const n = rows.length
    const measured = measuredHeightsRef.current.map
    const rowHeightCtx = { classic, showThinking, roster, sessionId, rooms: roster?.rooms, visibleTurnTails, approvals: sessionApprovals }
    const offsets = new Float64Array(n + 1)
    const staleHeightCandidates = []
    const pendingApprovalToolKeys = new Set()
    let acc = 0
    for (let i = 0; i < n; i += 1) {
      offsets[i] = acc
      if (skipLeadingPartStartKey !== null && rows[i].key === skipLeadingPartStartKey) continue
      const real = measured.get(rows[i].key)
      if (rows[i].kind === 'tool' && !classic && hasPendingToolApproval(rows[i], rowHeightCtx)) {
        pendingApprovalToolKeys.add(rows[i].key)
      }
      // Structurally hidden rows, dismissed off-screen `turn-tail` rows, and off-screen
      // non-Bot tool rows whose inline approval resolved collapse to 0; newly visible
      // `turn-tail` rows ignore stale `real === 0` via `resolveVirtualRowHeight`, and
      // stale cache entries for unmounted rows are pruned in `useLayoutEffect` so this
      // `useMemo` stays pure and never fights `measureMountedSlice()` on mounted rows.
      const resolvedH = resolveVirtualRowHeight(rows[i], real, rowHeightCtx)
      if (real !== undefined) {
        if ((rows[i].kind === 'turn-tail' || (rows[i].kind === 'tool' && !classic))
          && ((resolvedH === 0 && real > 0) || (resolvedH > 0 && real === 0))) {
          staleHeightCandidates.push({ index: i, key: rows[i].key })
        }
      }
      acc += resolvedH
    }
    offsets[n] = acc
    const firstKey = n > 0 ? rows[0].key : null
    const enteringVirtual = !wasVirtualActiveRef.current
    const prevFirstKey = !enteringVirtual && prevTopRef.current.sessionId === sessionId
      ? prevTopRef.current.firstKey
      : null
    const prevEarliestSeq = !enteringVirtual && prevTopRef.current.sessionId === sessionId
      ? prevTopRef.current.earliestSeq
      : null
    const headPrepended = earliestSeq !== null && prevEarliestSeq !== null && earliestSeq < prevEarliestSeq
    let livePrependDelta = 0
    if (!following && prevFirstKey !== null && prevFirstKey !== firstKey) {
      let matched = false
      for (let i = 1; i < n; i += 1) {
        if (rows[i].key === prevFirstKey) {
          livePrependDelta = offsets[i]
          matched = true
          break
        }
      }
      // If the old first row was absorbed into a merged leading `event-group`, `computerGroup`,
      // or repeated `turn-error` during a confirmed `loadEarlier` head prepend (`earliestSeq`
      // strictly decreased in the same session), locate the earliest surviving marker row
      // from the previous commit and shift by its offset delta so the reading anchor stays mounted.
      if (!matched && headPrepended && Array.isArray(prevTopRef.current.markers) && prevTopRef.current.markers.length > 0) {
        const rowOffsetByKey = new Map()
        for (let i = 0; i < n; i += 1) rowOffsetByKey.set(rows[i].key, offsets[i])
        for (const marker of prevTopRef.current.markers) {
          const nextOffset = rowOffsetByKey.get(marker.key)
          if (nextOffset !== undefined) {
            livePrependDelta = Math.max(0, nextOffset - marker.offset)
            break
          }
        }
      }
    }
    const vh = activeMetrics.height
    // Count visible (non-zero-height) rows for the minimum window floor so long runs of
    // silent tool calls never collapse the mounted tail to a couple of visible messages.
    let maxStart = 0
    let tailVisible = 0
    for (let i = n - 1; i >= 0; i -= 1) {
      if (offsets[i + 1] > offsets[i]) {
        tailVisible += 1
        if (tailVisible >= VIRTUAL_MIN_ROWS) { maxStart = i; break }
      }
    }
    const maxTop = Math.max(0, acc - vh - VIRTUAL_OVERSCAN_PX)
    let start = 0
    let end = n
    if (following) {
      start = Math.max(0, Math.min(maxStart, findOffsetIndex(offsets, maxTop) - 1))
      end = n
    } else {
      // On the first render after breaking follow (`true -> false`), when re-entering virtual mode
      // on an already-mounted session (e.g. `forceFullMount` ending after `messageJump`), when
      // `measuredHeightsRef` was mutated before `sync()`, or while `viewportMetrics` has not yet
      // synced an unfollowed snapshot (note: `initVirtualWindow` sets `scrollTopSynced: true` when
      // restoring a cached `initialScrollTop`, so we do not overwrite it with `scroller.scrollTop = 0`
      // on frame 1), read live scrollTop and virtual origin together so `relScroll` and `offsets` share one frame.
      const reenteringVirtual = enteringVirtual && mountedSessionRef.current === sessionId
      const needsLiveMetrics = wasFollowingRef.current || heightsDirtyRef.current || !activeMetrics.scrollTopSynced || reenteringVirtual
      const scroller = scrollerRef?.current
      const liveFlow = needsLiveMetrics && scroller ? scroller.querySelector?.('[data-bt-flow]') : null
      const holdPendingRestoreTop = restorePendingRef.current
        && (scroller?.scrollTop ?? 0) === 0
        && activeMetrics.scrollTop > 0
      const effectiveTop = needsLiveMetrics && !holdPendingRestoreTop
        ? (scroller?.scrollTop ?? Math.max(0, acc - vh))
        : activeMetrics.scrollTop
      const effectiveFlowTop = liveFlow ? computeVirtualOriginTop(scroller, liveFlow) : activeMetrics.flowTop
      const storedPrepend = !enteringVirtual && pendingPrependShiftRef.current.sessionId === sessionId
        ? pendingPrependShiftRef.current
        : null
      const storedDelta = storedPrepend && (!needsLiveMetrics || !storedPrepend.applied)
        ? storedPrepend.deltaPx
        : 0
      const prependShift = enteringVirtual ? 0 : (storedDelta + livePrependDelta)
      let relScroll = Math.max(0, effectiveTop - effectiveFlowTop) + prependShift
      // When transitioning `virtualActive: false -> true` on an already-mounted session, center
      // the opening virtual slice around the captured anchor row's virtual offset so it is
      // guaranteed to mount in the DOM even if unmeasured estimates differ wildly from real heights.
      if (reenteringVirtual && anchorRef.current) {
        const anchorIdx = findCommittedIndexByAnchor(rows, anchorRef.current, sessionId)
        if (anchorIdx >= 0) {
          const rowSpan = Math.max(0, offsets[anchorIdx + 1] - offsets[anchorIdx])
          const rawVp = Number.isFinite(anchorRef.current.rowViewportTop)
            ? anchorRef.current.rowViewportTop
            : (Number.isFinite(anchorRef.current.viewportTop) ? anchorRef.current.viewportTop : 0)
          // Clamp negative intra-row viewportTop to the current (possibly estimated) row span so an
          // unmeasured tall row stays inside the opening virtual slice across false -> true.
          const anchorVp = rawVp < 0 ? Math.max(-Math.max(0, rowSpan - 1), rawVp) : rawVp
          relScroll = Math.max(0, offsets[anchorIdx] - anchorVp)
        }
      }
      const top = Math.min(maxTop, Math.max(0, relScroll - VIRTUAL_OVERSCAN_PX))
      const bottom = relScroll + vh + VIRTUAL_OVERSCAN_PX
      start = Math.max(0, Math.min(maxStart, findOffsetIndex(offsets, top) - 1))
      let minEnd = start
      let sliceVisible = 0
      for (let i = start; i < n; i += 1) {
        minEnd = i + 1
        if (offsets[i + 1] > offsets[i]) {
          sliceVisible += 1
          if (sliceVisible >= VIRTUAL_MIN_ROWS) break
        }
      }
      end = Math.min(n, Math.max(minEnd, findOffsetEndIndex(offsets, bottom) + 1))
      if (forceEarlierParts) {
        const partStartIdx = rows.findIndex(row => row.kind === 'part-start')
        if (partStartIdx >= 0 && (start > partStartIdx || end <= partStartIdx)) {
          start = partStartIdx
          let partEnd = start
          let partVisible = 0
          for (let i = start; i < n; i += 1) {
            partEnd = i + 1
            if (offsets[i + 1] > offsets[i]) {
              partVisible += 1
              if (partVisible >= VIRTUAL_MIN_ROWS) break
            }
          }
          end = Math.min(n, partEnd)
        }
      }
    }
    // Sample surviving visible row keys (leading head, mounted slice, and current reading anchor)
    // so a subsequent `loadEarlier` prepend still computes its exact offset delta even if
    // `firstKey` merges into a leading `event-group`, `computerGroup`, or repeated `turn-error`.
    const markers = []
    const seenMarkers = new Set()
    const pushMarker = (idx) => {
      if (idx < 0 || idx >= n) return
      const key = rows[idx].key
      if (!key || seenMarkers.has(key)) return
      seenMarkers.add(key)
      markers.push({ key, offset: offsets[idx] })
    }
    for (let i = 0; i < n && markers.length < 6; i += 1) {
      if (offsets[i + 1] > offsets[i]) pushMarker(i)
    }
    if (anchorRef.current) pushMarker(findCommittedIndexByAnchor(rows, anchorRef.current, sessionId))
    for (let i = start; i < end; i += 1) {
      if (offsets[i + 1] > offsets[i]) { pushMarker(i); break }
    }
    for (let i = Math.floor((start + end) / 2); i < end; i += 1) {
      if (offsets[i + 1] > offsets[i]) { pushMarker(i); break }
    }
    const staleHeightKeys = []
    for (const entry of staleHeightCandidates) {
      if (entry.index < start || entry.index >= end) staleHeightKeys.push(entry.key)
    }
    return {
      start,
      end,
      topPx: offsets[start],
      bottomPx: Math.max(0, acc - offsets[end]),
      totalPx: acc,
      firstKey,
      earliestSeq,
      markers,
      staleHeightKeys,
      pendingApprovalToolKeys,
      livePrependDelta,
      offsets,
    }
  }, [sessionId, virtualActive, displayCommitted, earliestSeq, skipLeadingPartStartKey, classic, showThinking, roster, visibleTurnTails, sessionApprovals, activeMetrics.height, activeMetrics.scrollTop, activeMetrics.flowTop, activeMetrics.scrollTopSynced, following, heightTick, forceEarlierParts])
  const pendingApprovalToolKeysRef = useRef(null)
  pendingApprovalToolKeysRef.current = virtualLayout?.pendingApprovalToolKeys ?? null
  // Resolve a persisted scroll anchor to a scrollTop inside the current virtual row
  // list. The anchor row may be in `displayCommitted` while far outside the mounted
  // window, so callers cannot rely on finding it in the DOM until we position there.
  const resolveRestoreAnchor = useCallback((anchor) => {
    if (!anchor || !virtualActive || !virtualLayout?.offsets) return null
    let index = -1
    if (anchor.kind === 'vrow') {
      const expectedSession = anchor.rowSession || anchor.msgSession
      if (expectedSession && expectedSession !== sessionId) return null
      const baseKey = baseTurnTailKey(anchor.key)
      index = displayCommitted.findIndex(row => row.key === anchor.key || row.key === baseKey)
    } else if (anchor.kind === 'msg') {
      if (anchor.session && anchor.session !== sessionId) return null
      index = displayCommitted.findIndex(row => (
        sessionEventMessageId(row.seq) === anchor.key
        || (Array.isArray(row.seqs) && row.seqs.some(s => sessionEventMessageId(s) === anchor.key))
        || row.key === anchor.key
      ))
    }
    if (index < 0) return null
    // Zero-height rows (e.g. thinking-only rows hidden when showThinking toggles off) are skipped
    // by `findAnchorElement`, so signal collapsed instead of paging or stalling on `positionAttempts`.
    if (!(virtualLayout.offsets[index + 1] > virtualLayout.offsets[index])) return { found: false, collapsed: true }
    const scroller = scrollerRef?.current
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!scroller || !flow) return null
    const rowSpan = Math.max(0, virtualLayout.offsets[index + 1] - virtualLayout.offsets[index])
    const offset = Number.isFinite(anchor.offset) ? anchor.offset : 0
    // Clamp negative intra-row offset to the current (possibly estimated) row span so an
    // unmeasured tall row always mounts inside the virtual window before exact DOM positioning.
    const seekOffset = offset < 0 ? Math.max(-Math.max(0, rowSpan - 1), offset) : offset
    return { found: true, top: computeVirtualOriginTop(scroller, flow) + virtualLayout.offsets[index] - seekOffset }
  }, [displayCommitted, virtualActive, virtualLayout, scrollerRef, sessionId])
  resolveRestoreAnchor.clearRestorePending = () => {
    restorePendingRef.current = false
  }
  resolveRestoreAnchor.syncViewport = () => {
    restorePendingRef.current = false
    if (!virtualActive) return false
    const scroller = scrollerRef?.current
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!scroller || !flow || scroller.clientHeight === 0 || scroller.clientWidth === 0) return false
    const curTop = scroller.scrollTop || 0
    const curHeight = scroller.clientHeight || 0
    const curOrigin = computeVirtualOriginTop(scroller, flow)
    const nextSynced = !isFollowingTail(scroller)
    const prev = activeMetricsRef.current
    const willUpdate = prev.visit !== sessionVisitRef.current
      || prev.scrollTopSynced !== nextSynced
      || (nextSynced && Math.abs(prev.scrollTop - curTop) >= 1)
      || Math.abs(prev.height - curHeight) >= 1
      || Math.abs(prev.flowTop - curOrigin) >= 1
    if (willUpdate) {
      skipNextAnchorCaptureRef.current = true
      anchorRef.current = null
    }
    lastVisibleTopRef.current = { sessionId, top: curTop }
    syncViewportMetrics(
      curTop,
      curHeight,
      curOrigin,
      nextSynced,
      false,
      1,
      1,
    )
    return willUpdate
  }
  if (resolveAnchorRef) resolveAnchorRef.current = resolveRestoreAnchor

  // Idle-chunked tail-first mount fallback for short/classic/non-virtualized transcripts.
  const [tailWindow, setTailWindow] = useState({ sessionId: null, count: TAIL_MOUNT_SIZE })
  const rawMountedCount = tailWindow.sessionId === sessionId ? tailWindow.count : TAIL_MOUNT_SIZE
  const hydrated = virtualActive || forceFullMount || !following || rawMountedCount === Infinity || (totalCommitted > 0 && totalCommitted <= TAIL_MOUNT_THRESHOLD)
  const mountedCount = hydrated ? Infinity : rawMountedCount
  const deferHead = !virtualActive
    && !hydrated
    && totalCommitted > TAIL_MOUNT_THRESHOLD
    && mountedCount < totalCommitted
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  const measureMountedSlice = useCallback(() => {
    if (!virtualActive) {
      pendingShrinkKeysRef.current.clear()
      return
    }
    const scroller = scrollerRef?.current
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!flow) {
      pendingShrinkKeysRef.current.clear()
      return
    }
    if (scroller.clientWidth === 0 || scroller.clientHeight === 0) return
    const width = (flow.clientWidth || scroller.clientWidth) || 0
    const bucket = measuredHeightsRef.current
    const map = bucket.map
    const nextPending = new Set()
    let changed = false
    let widthChanged = false
    if (width > 0) {
      if (bucket.width > 0 && Math.abs(bucket.width - width) > 1) {
        map.clear()
        widthChanged = true
        changed = true
      }
      bucket.width = width
    }
    const vTails = visibleTurnTailsRef.current
    const vPendingTools = pendingApprovalToolKeysRef.current
    for (let el = flow.firstElementChild; el; el = el.nextElementSibling) {
      const key = el.getAttribute('data-bt-vrow')
      if (!key) continue
      const hPx = el.getBoundingClientRect().height
      const nextH = hPx > 0 ? hPx + VIRTUAL_ROW_GAP_PX : 0
      // Do not cache a transient 0px measurement for a `turn-tail` that is expected visible
      // (e.g. while `LearningTurnTail` suspends on its lazy chunk or before turnFacts render)
      // or for a mounted non-Bot `tool` row with an active pending approval.
      if (nextH === 0 && vTails !== null && key.startsWith('turn-tail:')) {
        const turnNum = Number(key.slice(10))
        if (vTails === 'all' || (Number.isInteger(turnNum) && vTails.has(turnNum))) continue
      }
      if (nextH === 0 && vPendingTools !== null && vPendingTools.has(key)) continue
      const prevH = map.get(key)
      // Do not overwrite a previously measured full height with a smaller loading-placeholder
      // height while async images inside this remounted row are still loading; retain only
      // currently mounted deferred keys so unmounted rows never leak into `sync()`.
      if (prevH !== undefined && nextH < prevH && (
        el.querySelector?.('[data-bt-img-pending]') !== null
        || el.querySelector?.('.bt-earlier[aria-busy="true"]') !== null
      )) {
        nextPending.add(key)
        continue
      }
      if (prevH === undefined || Math.abs(prevH - nextH) > 2) {
        if (map.has(key)) map.delete(key)
        map.set(key, nextH)
        changed = true
      }
    }
    pendingShrinkKeysRef.current = nextPending
    while (map.size > MAX_ROW_HEIGHT_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
    if (width > 0 && (changed || widthChanged || !sessionRowHeights.has(rowHeightsKey(sessionId, rowModeKey)))) {
      writeCachedRowHeights(sessionId, width, map, rowModeKey)
    }
    if (changed) {
      heightsDirtyRef.current = true
      scheduleSyncRef.current?.()
    }
  }, [virtualActive, scrollerRef, sessionId, rowModeKey])
  measureFlowRowsRef.current = measureMountedSlice
  useLayoutEffect(() => {
    const syncMetricsNow = !preparing && ((wasFollowingRef.current && !following) || (!wasVirtualActiveRef.current && virtualActive))
    // A restored slice starts at the saved offset, not a scroll-away from the tail.
    wasFollowingRef.current = !preparing && following
    wasVirtualActiveRef.current = virtualActive
    if (!preparing && totalCommitted > 0) mountedSessionRef.current = sessionId
    // Sync `dmVisibleRef` / `deferHeadRef` before `onTailHydrated` runs so empty-transcript
    // auto-fill and scroll restore always read the committed frame's visibility and defer state.
    flushDeferState()
    // Run `onTailHydrated` first so cached scroll restore or `dmChat.loadEarlier` (`keep.current`)
    // runs before we decide whether to apply anchor drift or capture a fresh post-commit anchor.
    const hydratedResult = !preparing && !classicDeferring && typeof onTailHydrated === 'function'
      ? onTailHydrated(virtualActive)
      : false
    const skipPreSyncAnchor = skipNextAnchorCaptureRef.current
    skipNextAnchorCaptureRef.current = false
    const keepRestored = Boolean(hydratedResult)
    const restorePending = hydratedResult === 'pending'
    restorePendingRef.current = restorePending
    if (virtualActive) {
      const scroller = scrollerRef?.current
      const flow = scroller?.querySelector?.('[data-bt-flow]')
      const prevTop = prevTopRef.current
      const topChanged = prevTop.sessionId === sessionId
        && (prevTop.start !== virtualLayout.start
          || prevTop.firstKey !== virtualLayout.firstKey
          || Math.abs(prevTop.topPx - virtualLayout.topPx) > 0.5)
      const followingNow = isFollowingTail(scroller)
      if (followingNow) {
        pendingPrependShiftRef.current = emptyShift(sessionId)
      } else if (virtualLayout.livePrependDelta > 0 && prevTop.firstKey !== virtualLayout.firstKey) {
        const prevShift = pendingPrependShiftRef.current.sessionId === sessionId
          ? pendingPrependShiftRef.current.deltaPx
          : 0
        pendingPrependShiftRef.current = {
          sessionId,
          deltaPx: prevShift + virtualLayout.livePrependDelta,
          applied: false,
        }
      }
      const scrollTopBefore = scroller ? scroller.scrollTop : 0
      const atEnd = !topChanged && scroller
        && Math.max(0, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop <= 1
      const hidden = Boolean(scroller && (scroller.clientHeight === 0 || scroller.clientWidth === 0))
      const hasAnchor = Boolean(resolveAnchorTarget(anchorRef.current, scroller))
      let anchored = keepRestored
      if (!hidden && !keepRestored && !followingNow && scroller) {
        if (hasAnchor) {
          const drift = computeAnchorDrift(anchorRef.current, scroller)
          if (Math.abs(drift) > 0.5 && (!atEnd || drift < -0.5)) {
            applyScrollDrift(scroller, drift)
            anchored = true
          } else if (virtualLayout.livePrependDelta === 0) {
            anchored = true
          }
        } else if (virtualLayout.livePrependDelta > 0) {
          // If the anchored leading row itself merged into a prepended group/coalesced row,
          // preserve the reader's position at the prepend boundary instead of jumping to top.
          applyScrollDrift(scroller, virtualLayout.livePrependDelta)
          anchored = true
        }
      }
      let syncedPrependMetrics = false
      if (virtualLayout.livePrependDelta > 0 && scroller) {
        if (hidden) {
          setHeightTick(tick => tick + 1)
        } else {
          const curTop = scroller.scrollTop || 0
          const curH = scroller.clientHeight || 0
          const curFlowTop = flow ? computeVirtualOriginTop(scroller, flow) : 0
          // Always re-render once after prevHeadRef updates so livePrependDelta clears back to 0
          // even when anchor restore keeps scrollTop within 1px of viewportMetrics.scrollTop.
          setViewportMetrics({ sessionId, visit: sessionVisitRef.current, scrollTop: curTop, height: curH, flowTop: curFlowTop, scrollTopSynced: !followingNow })
          syncedPrependMetrics = true
        }
      }
      prevTopRef.current = {
        sessionId,
        start: virtualLayout.start,
        topPx: virtualLayout.topPx,
        firstKey: virtualLayout.firstKey,
        earliestSeq: virtualLayout.earliestSeq,
        markers: virtualLayout.markers,
      }
      if (virtualLayout.staleHeightKeys.length > 0) {
        const bucket = measuredHeightsRef.current
        let pruned = false
        for (const key of virtualLayout.staleHeightKeys) {
          if (bucket.map.delete(key)) pruned = true
        }
        deleteCachedRowHeights(sessionId, virtualLayout.staleHeightKeys)
        if (pruned && bucket.width > 0) {
          writeCachedRowHeights(sessionId, bucket.width, bucket.map, rowModeKey)
        }
      }
      measureMountedSlice()
      if (
        pendingPrependShiftRef.current.sessionId === sessionId
        && pendingPrependShiftRef.current.deltaPx !== 0
      ) {
        if (syncedPrependMetrics) {
          // `setViewportMetrics` already synced the post-prepend `curTop`, so clear
          // `pendingPrependShiftRef` immediately even if anchor drift was <= 0.5px (`anchored === false`).
          pendingPrependShiftRef.current = emptyShift(sessionId)
        } else if (anchored || (scroller && Math.abs(scroller.scrollTop - scrollTopBefore) > 0.5)) {
          pendingPrependShiftRef.current = { ...pendingPrependShiftRef.current, applied: true }
        }
      }
      if (!hidden) {
        if (!followingNow && scroller && flow) {
          const curTop = scroller.scrollTop || 0
          const curHeight = scroller.clientHeight || 0
          const curOrigin = computeVirtualOriginTop(scroller, flow)
          anchorRef.current = skipPreSyncAnchor && Math.abs(curTop - activeMetrics.scrollTop) >= 1
            ? null
            : captureViewportAnchor(scroller, flow)
          const hasPrependShift = pendingPrependShiftRef.current.sessionId === sessionId
            && pendingPrependShiftRef.current.deltaPx !== 0
          const metricsDrifted = !activeMetrics.scrollTopSynced
            || Math.abs(curTop - activeMetrics.scrollTop) >= VIRTUAL_SYNC_TOP_TOL_PX
            || Math.abs(curHeight - activeMetrics.height) >= VIRTUAL_SYNC_SIZE_TOL_PX
            || Math.abs(curOrigin - activeMetrics.flowTop) >= VIRTUAL_SYNC_SIZE_TOL_PX
          if (hasPrependShift) {
            scheduleSyncRef.current?.()
          } else if ((syncMetricsNow || metricsDrifted) && !(restorePending && curTop === 0 && activeMetrics.scrollTop > 0)) {
            // Sync immediately on commit instead of waiting for a background-throttled rAF.
            // Use post-drift `curTop` and only suppress `curTop === 0` while restore is still pending
            // (not when restore resolved to target `0` with `!moved`).
            const topTol = syncMetricsNow ? 1 : VIRTUAL_SYNC_TOP_TOL_PX
            const sizeTol = syncMetricsNow ? 1 : VIRTUAL_SYNC_SIZE_TOL_PX
            syncViewportMetrics(curTop, curHeight, curOrigin, true, false, topTol, sizeTol)
          }
        } else {
          anchorRef.current = null
          if (syncMetricsNow && scroller) {
            syncViewportMetrics(scroller.scrollTop || 0, scroller.clientHeight || 0, computeVirtualOriginTop(scroller, flow), !followingNow, false, 1, 1)
          }
        }
      }
    } else {
      prevTopRef.current = emptyPrevTop()
      pendingPrependShiftRef.current = emptyShift()
      const scroller = scrollerRef?.current
      const flow = scroller?.querySelector?.('[data-bt-flow]')
      const hidden = Boolean(scroller && (scroller.clientHeight === 0 || scroller.clientWidth === 0))
      if (!classic && !preparing && !hidden && scroller && flow && !isFollowingTail(scroller)) {
        anchorRef.current = captureViewportAnchor(scroller, flow)
      } else {
        anchorRef.current = null
      }
    }
    prevHeadRef.current = { sessionId, firstKey: displayCommitted[0]?.key ?? null, len: totalCommitted }
  }, [mountedCount, deferHead, onTailHydrated, preparing, classicDeferring, virtualActive, following, followRef, scrollerRef, sessionId, displayCommitted, totalCommitted, virtualLayout?.start, virtualLayout?.end, virtualLayout?.topPx, virtualLayout?.firstKey, virtualLayout?.livePrependDelta, activeMetrics.scrollTop, activeMetrics.height, activeMetrics.flowTop, activeMetrics.scrollTopSynced, measureMountedSlice, applyScrollDrift, flushDeferState])
  useEffect(() => {
    if (hydrated && rawMountedCount !== Infinity) {
      setTailWindow({ sessionId, count: Infinity })
      return undefined
    }
    if (!deferHead || preparing) return undefined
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
  }, [deferHead, preparing, hydrated, rawMountedCount, sessionId, mountedCount, totalCommitted])
  const { visibleCommitted, sliceSpeakers, slicePrevTime, slicePrevWasUser } = useMemo(() => {
    const start = virtualActive
      ? virtualLayout.start
      : (deferHead ? Math.max(0, displayCommitted.length - mountedCount) : 0)
    const end = virtualActive ? virtualLayout.end : displayCommitted.length
    if (start === 0 && end === displayCommitted.length) {
      return { visibleCommitted: displayCommitted, sliceSpeakers: EMPTY_SPEAKERS, slicePrevTime: undefined, slicePrevWasUser: false }
    }
    const { speakers, prevTime, prevWasUser } = scanRowMeta(displayCommitted, start, classic, showThinking)
    return {
      visibleCommitted: displayCommitted.slice(start, end),
      sliceSpeakers: speakers,
      slicePrevTime: prevTime,
      slicePrevWasUser: prevWasUser,
    }
  }, [virtualActive, virtualLayout?.start, virtualLayout?.end, deferHead, displayCommitted, mountedCount, showThinking, classic])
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
  const safeRoster = useMemo(() => ({
    bots: [], rooms: [], byId: {}, roomsById: {}, exchangeTurns: {}, ...roster,
  }), [roster])
  const fallbackUseRoster = useCallback(selector => selector(safeRoster), [safeRoster])
  const resolvedUseRoster = fnOr(useRoster, fallbackUseRoster)
  const resolvedUseHeldCards = fnOr(useHeldCards, NO_HELD_CARDS_HOOK)
  const resolvedUseBrowserHolds = fnOr(useBrowserHolds, NO_OBJ_HOOK)
  const resolvedUseBrowserTabs = fnOr(useBrowserTabs, NO_OBJ_HOOK)
  const resolvedUseBrowserPages = fnOr(useBrowserPages, NO_OBJ_HOOK)
  const resolvedUseComputer = fnOr(useComputer, NO_OBJ_HOOK)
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
  const firstPartStartRow = useMemo(() => rowParts.committed.find(row => row.kind === 'part-start') ?? null, [rowParts.committed])
  const hasPartStart = firstPartStartRow !== null
  // Pin inline `EarlierParts` to the first `part-start` row across the full committed log
  // so sliding the virtual window never migrates `EarlierParts` between multiple handoff rows.
  const inlineEarlierRowKey = !hoistLeadingPartStart && canLoadEarlierParts
    ? (firstPartStartRow?.key ?? null)
    : null
  const scopeTarget = (target, extra) => (typeof target === 'string'
    ? { path: target, sessionId, ...extra }
    : { ...target, sessionId: target?.sessionId ?? sessionId, ...extra })
  const openSessionFile = useMemo(
    () => (typeof actions?.openFile === 'function' ? target => actions.openFile(scopeTarget(target)) : undefined),
    [actions, sessionId],
  )
  const revealSessionFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(scopeTarget(target))
    : openSessionFile ? target => openSessionFile(scopeTarget(target, { isDir: true })) : undefined), [actions, sessionId, openSessionFile])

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

  const stableMentionBotsRef = useRef([])
  const earlierMentionBots = useMemo(() => {
    const next = Array.isArray(roster?.bots) ? mentionableBots(roster, sessionId) : []
    if (sameMentionBotList(stableMentionBotsRef.current, next)) return stableMentionBotsRef.current
    stableMentionBotsRef.current = next
    return next
  }, [roster, sessionId])
  const renderEarlierUserText = useCallback(({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => h(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: earlierMentionBots,
    revealedSecrets,
    onToggleSecret,
    onOpenBot: actions?.openSession,
    onOpenFile: openSessionFile,
    onRevealFolder: revealSessionFolder,
  }), [earlierMentionBots, actions, openSessionFile, revealSessionFolder])
  const renderEarlierDeliverables = useCallback(row => h(DeliverablesRow, {
    row,
    sessionId: row.sessionId,
    rowKey: row.key ?? (Number.isFinite(row.seq) ? `deliverables:${row.seq}` : undefined),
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
  // Once mounted for this session, keep EarlierParts mounted so scrolling back down does not discard it.
  // When virtualizing a session whose opening committed row is `part-start`, hoist it into this
  // same persistent top slot so sliding `virtualLayout.start > 0` never unmounts loaded pages.
  const agentSections = useMemo(() => agentCommands ? buildAgentTurnSections({
    committed: rowParts.committed, live: rowParts.live, events: log?.events, sessionId, running, customAssistant,
  }) : [], [agentCommands, rowParts, log?.events, sessionId, running, customAssistant])
  const visibleRowCount = useMemo(() => {
    const ctx = { classic, showThinking, roster, sessionId, rooms: roster?.rooms }
    if (agentCommands) return countVisibleAgentRows(agentSections, ctx) + countVisibleRows(rowParts.pendingInbox, ctx)
    // Classic folds a turn's steps into one bar once its lazy chunk is in; until then the
    // fallback renders every row, so counting rows one by one matches what is on screen.
    const grouped = classic
      ? ClassicGroupedRows.countVisible?.(displayCommitted, rowParts.live, row => isVisibleSessionRow(row, ctx)) ?? null
      : null
    return (grouped ?? countVisibleRows(displayCommitted, ctx) + countVisibleRows(rowParts.live, ctx))
      + countVisibleRows(rowParts.pendingInbox, ctx)
  }, [displayCommitted, rowParts.live, rowParts.pendingInbox, agentCommands, agentSections, classic, classicGroupingSettled, showThinking, roster, sessionId])
  const canShowTopEarlier = log?.header !== null && !hasMore && canLoadEarlierParts
    && (hoistLeadingPartStart || (!hasPartStart && (bot?.parts?.length ?? 0) > 0))
  const atVirtualStart = !canVirtualize || (virtualActive && virtualLayout.start === 0) || forceEarlierParts || visibleRowCount === 0
  if (!preparing && !deferHead && atVirtualStart && canShowTopEarlier) {
    earlierPartsMountedRef.current = sessionId
  }
  const showTopEarlierParts = !preparing && !deferHead
    && (atVirtualStart || earlierPartsMountedRef.current === sessionId)
    && canShowTopEarlier
  const deferMountedCount = virtualActive ? (virtualLayout.end - virtualLayout.start) : mountedCount
  const deferHasEarlierBridge = showTopEarlierParts || (!hasMore && inlineEarlierRowKey !== null)
  deferStateRef.current = [deferHead, deferMountedCount, visibleRowCount, deferHasEarlierBridge, preparing || classicDeferring]
  useLayoutEffect(() => {
    flushDeferState()
  }, [deferHead, deferMountedCount, visibleRowCount, deferHasEarlierBridge, preparing, classicDeferring, flushDeferState])
  const { speakers: committedSpeakers, prevTime: committedLastTime, prevWasUser: committedLastWasUser } = useMemo(
    () => scanRowMeta(displayCommitted, displayCommitted.length, classic, showThinking),
    [displayCommitted, classic, showThinking],
  )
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

  const handleEarlierState = useCallback((state) => {
    measureFlowRowsRef.current?.()
    onEarlierState?.(state)
  }, [onEarlierState])
  const earlierPartsProps = useMemo(() => ({
    sessionId,
    roster,
    actions,
    openFile: openSessionFile,
    useUi: resolvedUseUi,
    renderUserAttachments: renderEarlierUserAttachments,
    renderUserText: renderEarlierUserText,
    renderDeliverables: renderEarlierDeliverables,
    wrapBotReply: wrapEarlierBotReply,
    restoreRef: earlierRestoreRef,
    onRestoreState: handleEarlierState,
    onProgrammaticScroll,
  }), [sessionId, roster, actions, openSessionFile, resolvedUseUi, renderEarlierUserAttachments, renderEarlierUserText, renderEarlierDeliverables, earlierRestoreRef, handleEarlierState, onProgrammaticScroll])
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
  const baseRowProps = useMemo(() => ({
    canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
    agentCommands, customAssistant, canChangeMessageHistory, onUseImage,
    canLoadEarlierParts, inlineEarlierRowKey, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, mentionBots: earlierMentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, registry, hasChatNodeSlot, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, turnFacts: stableTurnFacts, feedback, confirmedFeedbackId,
    onSelectFeedback: handleSelectFeedback, onRetractFeedback: handleRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  }), [
    canEditMessage, editingMessageSeq, onBeginMessageEdit, onEndMessageEdit,
    agentCommands, customAssistant, canChangeMessageHistory, onUseImage,
    canLoadEarlierParts, inlineEarlierRowKey, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, earlierMentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, registry, hasChatNodeSlot, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, stableTurnFacts, feedback, confirmedFeedbackId,
    handleSelectFeedback, handleRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  ])
  const rowProps = { ...baseRowProps, thinkingAt }

  // Committed and live rows must be siblings in one keyed list: a live tool call that
  // commits keeps the same component instance instead of unmounting into another subtree.
  // The committed elements are memoized without `thinkingAt`, so stream chunks and
  // reasoning clocks never repaint finished history.
  const committedElements = useMemo(() => (classic ? [] : renderTranscriptRows({
    ...baseRowProps,
    thinkingAt: undefined,
    rows: visibleCommitted,
    initialSpeakers: sliceSpeakers,
    initialPrevTime: slicePrevTime,
    initialPrevWasUser: slicePrevWasUser,
    wrapVirtualRow: virtualActive ? 'committed' : null,
    skipLeadingPartStartKey,
  })), [classic, baseRowProps, virtualActive, skipLeadingPartStartKey, visibleCommitted, sliceSpeakers, slicePrevTime, slicePrevWasUser])
  const liveElements = agentCommands ? [] : classic
    ? [h(ClassicGroupedRows, {
      key: '__classic_rows',
      // Classic rows render eagerly until turn grouping arrives (or after it fails).
      fallback: () => renderTranscriptRows({
        ...rowProps,
        rows: [...visibleCommitted, ...rowParts.live],
        initialSpeakers: sliceSpeakers,
        initialPrevTime: slicePrevTime,
        initialPrevWasUser: slicePrevWasUser,
      }),
      onGroupingReady: setClassicGroupingSettled,
      visibleCommitted,
      live: rowParts.live,
      baseRowProps,
      rowProps,
      sliceSpeakers,
      slicePrevTime,
      slicePrevWasUser,
      committedSpeakers,
      renderRows: renderTranscriptRows,
    })]
    : (rowParts.live.length === 0
      ? []
      : renderTranscriptRows({
        ...rowProps,
        rows: rowParts.live,
        initialSpeakers: committedSpeakers,
        initialPrevWasUser: committedLastWasUser,
        wrapVirtualRow: virtualActive ? 'live' : null,
      }))
  const topSpacerPx = virtualActive && virtualLayout.start > 0
    ? Math.max(0, Math.round(virtualLayout.topPx) - VIRTUAL_ROW_GAP_PX)
    : 0
  const topSpacer = topSpacerPx > 0
    ? [h('div', {
      key: '__vtop',
      className: 'dsb-vspacer',
      'data-bt-vspacer': 'top',
      'aria-hidden': true,
      style: { height: `${topSpacerPx}px`, flexShrink: 0, overflowAnchor: 'none' },
    })]
    : []
  const bottomSpacerPx = virtualActive && virtualLayout.end < totalCommitted
    ? Math.max(0, Math.round(virtualLayout.bottomPx) - VIRTUAL_ROW_GAP_PX)
    : 0
  const bottomSpacer = bottomSpacerPx > 0
    ? [h('div', {
      key: '__vbot',
      className: 'dsb-vspacer',
      'data-bt-vspacer': 'bottom',
      'aria-hidden': true,
      style: { height: `${bottomSpacerPx}px`, flexShrink: 0, overflowAnchor: 'none' },
    })]
    : []
  // Memoized independently of `rowParts.live` and `thinkingAt` so streaming chunks never
  // repaint pending steered or claimed user rows sitting below the active reply.
  // Sent messages the log does not show (yet, or for a moment while the chat moves to a new
  // part) take the same rows, so nothing shifts when the real one arrives.
  const pendingRows = useMemo(() => {
    if (pendingSends.length === 0) return rowParts.pendingInbox
    const shown = new Set()
    for (const row of [...rowParts.committed, ...rowParts.pendingInbox]) if (row.kind === 'user' && row.domKey) shown.add(row.domKey)
    const sends = pendingSends.map(entry => pendingSendRow(entry, reconnecting)).filter(row => !shown.has(row.domKey))
    return sends.length === 0 ? rowParts.pendingInbox : [...rowParts.pendingInbox, ...sends]
  }, [rowParts.committed, rowParts.pendingInbox, pendingSends, reconnecting])
  const pendingInboxElements = useMemo(() => (pendingRows.length === 0
    ? []
    : renderTranscriptRows({
      ...baseRowProps,
      thinkingAt: undefined,
      rows: pendingRows,
      omitRowKey: true,
      initialPrevTime: committedLastTime,
    })), [baseRowProps, pendingRows, committedLastTime])
  const agentElements = agentCommands ? renderAgentTranscriptRows({ ...rowProps, rows: [...rowParts.committed, ...rowParts.live] }) : null
  const projected = agentCommands ? agentSections.map(section => section.kind === 'turn'
    ? h(AgentTurnView, { key: section.key, section, elements: agentElements, lang })
    : h(Fragment, { key: section.key }, agentElements.get(section.key))) : [...topSpacer, ...committedElements, ...bottomSpacer, ...liveElements]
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

  if (preparing) return null
  return [
    ...(showTopEarlierParts ? [h(EarlierParts, { key: `earlier-parts:${bot?.id ?? sessionId}`, ...earlierPartsProps })] : []),
    ...projected,
    ...pendingInboxElements,
    ...(agentCommands && running ? [h(AgentRunningStatus, { key: `running:${sessionId}`, startTime: openStart, paused: connectionPaused, waiting })] : []),
    ...(feedbackDialog ? [feedbackDialog] : []),
  ]
}
