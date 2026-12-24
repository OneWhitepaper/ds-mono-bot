import { createElement as h, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { chatOfSession } from '../../../ds-bot/src/client/draft-keep.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { activeAgentExecution, currentConversationPart, conversationFor } from '../../../ds-bot/src/client/sources.js'
import { momoAgentName } from '../../../ds-bot/src/shared/brand.js'
import { annotatedMessage, TextSelectionAction } from '../../../ds-bot/src/client/text-annotation.js'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { Transcript, adaptRoomItem, adaptRoomItems, mergeIncrementalItems, mergeLatestPage } from './chat-transcript.js'
import {
  ComposerArea,
  bytesToBase64,
  clearFailedSends,
  extractDroppedFiles,
  pruneFailedSends,
  stageAttachmentItems,
  withdrawQueuedText,
} from './composer-area.js'
import { formatClassicFileMention } from './composer-menus.js'
import { revokeUrl } from './failed-send-bar.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { queueRowText } from './queue-dock.js'
import { sessionAttachmentCounts, sessionPromptIds } from './session-chat.js'
import { createClassicSessionData } from './classic-session-data.js'
import { ClassicStatsFooter } from './classic-session-ui.js'
import { consumeActiveWorkspaceDrag, matchesWorkspaceDragDrop, peekActiveWorkspaceDrag } from './workspace-drag.js'

const EMPTY_OBJ = {}
const EMPTY_LIST = Object.freeze([])
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)

export {
  ComposerArea,
  Transcript,
  adaptRoomItem,
  adaptRoomItems,
  bytesToBase64,
  clearFailedSends,
  mergeIncrementalItems,
  mergeLatestPage,
  pruneFailedSends,
}

let pendingSendSeq = 0

const WORKSPACE_FILE_MIME = 'application/x-dsb-workspace-file'

function dragTypesOf(dataTransfer) {
  const types = dataTransfer?.types
  if (!types) return []
  return typeof types.includes === 'function' ? types : Array.from(types)
}

function hasWorkspaceFileDrag(dataTransfer) {
  return dragTypesOf(dataTransfer).includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function hasFileDrag(dataTransfer) {
  const types = dragTypesOf(dataTransfer)
  return types.includes('Files') || types.includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function parseWorkspaceFilePayload(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.path === 'string' && parsed.path.trim() !== '') {
        return { path: parsed.path.trim(), kind: parsed.kind === 'directory' || parsed.kind === 'dir' ? 'directory' : 'file' }
      }
    } catch { /* fall through to plain string */ }
  }
  const isDir = text.endsWith('/') && text !== '/'
  return { path: text, kind: isDir ? 'directory' : 'file' }
}

function revokeEntryUrls(entry) {
  if (entry?.settled !== true || entry.revoked === true) return
  entry.revoked = true
  for (const url of entry.previewUrls ?? []) revokeUrl(url)
}

const SELECTION_SESSION_STATE = Object.freeze({ removed: false, subagent: null })
const useSelectionSession = selector => selector(SELECTION_SESSION_STATE)
const selectionHostT = key => (key === 'quote.add' ? t('Quote') : t(key))

function selectionElementOf(node) {
  if (!node) return null
  if (node.nodeType === 1) return node
  if (node.parentElement) return node.parentElement
  return node.parentNode?.nodeType === 1 ? node.parentNode : null
}

function isMacPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

async function copySelectedText(text) {
  if (!text) return false
  try {
    const ok = await writeClipboard(text)
    if (ok !== false) return true
  } catch { /* fall through to navigator.clipboard */ }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* ignore */ }
  return false
}

export const TextSelectionOverlay = memo(function TextSelectionOverlay({ sessionId, containerRef, insertQuoteRef, canQuote = true, actions, useRoster }) {
  const [selection, setSelection] = useState(null)
  const [box, setBox] = useState(null)
  const hostRef = useRef(null)
  const seqRef = useRef(0)
  const interactingRef = useRef(false)

  const dismiss = useCallback(() => {
    interactingRef.current = false
    setSelection(null)
    setBox(null)
  }, [])

  const clearSelection = useCallback(() => {
    try { window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
  }, [])

  const readText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw.trim()
    return selection?.text ?? null
  }, [selection])

  const readCopyText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw
    return selection?.rawText ?? selection?.text ?? null
  }, [selection])

  const inputActions = useMemo(() => {
    const insertQuote = (raw, annotation) => insertQuoteRef?.current?.(raw, annotation) === true
    return { insertQuote, insertAnnotation: insertQuote }
  }, [insertQuoteRef])

  const place = useCallback((rect) => {
    if (!rect || typeof window === 'undefined') return null
    const pad = 12
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    const measuredW = hostRef.current?.offsetWidth || 210
    const measuredH = hostRef.current?.offsetHeight || 36
    const centerX = rect.left + rect.width / 2
    const left = Math.max(pad, Math.min(vw - measuredW - pad, Math.round(centerX - measuredW / 2)))
    const preferTop = Math.round(rect.top - measuredH - 8)
    const top = preferTop >= pad ? preferTop : Math.max(pad, Math.min(vh - measuredH - pad, Math.round(rect.bottom + 8)))
    return { left, top }
  }, [])

  const hasSelection = selection !== null

  useEffect(() => {
    interactingRef.current = false
    dismiss()
  }, [sessionId, dismiss])

  const readContainerSelection = useCallback(() => {
    const container = containerRef.current
    const sel = window.getSelection?.()
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const rawText = sel.toString()
    const text = rawText.trim()
    if (text === '') return null
    const range = sel.getRangeAt(0)
    const anchorEl = selectionElementOf(range.startContainer)
    const focusEl = selectionElementOf(range.endContainer)
    if (!anchorEl || !focusEl || !container.contains(anchorEl) || !container.contains(focusEl)) return null
    if (anchorEl.closest?.('input, textarea, [contenteditable="true"]') || focusEl.closest?.('input, textarea, [contenteditable="true"]')) return null
    const rect = range.getBoundingClientRect()
    if (!rect || (rect.width === 0 && rect.height === 0)) return null
    const quotable = Boolean(anchorEl.closest?.('[data-text-interaction-source]') && focusEl.closest?.('[data-text-interaction-source]'))
    return {
      text,
      rawText,
      quotable,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
    }
  }, [containerRef])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const capture = (event) => {
      if (event?.type === 'mouseup' && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform()))) return
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      const found = readContainerSelection()
      if (!found) {
        dismiss()
        return
      }
      setSelection((prev) => {
        if (event?.type !== 'mouseup'
          && prev
          && prev.text === found.text
          && prev.rawText === found.rawText
          && prev.quotable === found.quotable
          && Math.abs(prev.rect.top - found.rect.top) < 2
          && Math.abs(prev.rect.left - found.rect.left) < 2) {
          return prev
        }
        seqRef.current += 1
        return { key: seqRef.current, text: found.text, rawText: found.rawText, rect: found.rect, quotable: found.quotable }
      })
    }
    // Never preventDefault on contextmenu so the OS/browser native right-click menu
    // opens with full system actions (Look Up, Copy, Speech, Services, etc.). Hide
    // the floating pill bar so it does not overlap the native menu.
    const onContextMenu = (event) => {
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    document.addEventListener('mouseup', capture)
    document.addEventListener('keyup', capture)
    document.addEventListener('contextmenu', onContextMenu)
    return () => {
      document.removeEventListener('mouseup', capture)
      document.removeEventListener('keyup', capture)
      document.removeEventListener('contextmenu', onContextMenu)
    }
  }, [containerRef, dismiss, readContainerSelection])

  useEffect(() => {
    if (!hasSelection || typeof document === 'undefined' || typeof window === 'undefined') {
      interactingRef.current = false
      return undefined
    }
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const onPointerDown = (event) => {
      if (isInHost(event.target)) {
        interactingRef.current = true
        return
      }
      // Keep selection intact on right-click so the native OS context menu receives it.
      if (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform())) return
      interactingRef.current = false
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    const onFocusIn = (event) => {
      if (isInHost(event.target)) interactingRef.current = true
    }
    const onSelectionChange = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.toString().trim() === '') dismiss()
    }
    const onScroll = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      dismiss()
    }
    const scroller = containerRef.current
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      scroller?.removeEventListener('scroll', onScroll)
    }
  }, [hasSelection, containerRef, dismiss])

  useLayoutEffect(() => {
    if (!selection) { setBox(null); return undefined }
    const reposition = () => setBox(place(selection.rect))
    reposition()
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [selection, place])

  if (!selection || typeof document === 'undefined' || !document.body) return null
  const style = box ? { left: `${box.left}px`, top: `${box.top}px` } : { left: `${Math.max(12, Math.round(selection.rect.left))}px`, top: `${Math.max(12, Math.round(selection.rect.top - 44))}px`, visibility: 'hidden' }
  return createPortal(
    h('div', { ref: hostRef, className: 'dsb-selection-host', style },
      h(TextSelectionAction, {
        key: selection.key,
        sessionId,
        dismiss,
        readText,
        readCopyText,
        clearSelection,
        inputActions,
        useSession: useSelectionSession,
        useRoster,
        actions,
        t: selectionHostT,
        onCopy: copySelectedText,
        canQuote: Boolean(canQuote && selection.quotable !== false),
      })),
    document.body,
  )
})

// One conversation in the main view, split into `Transcript` (subscribes to the live
// streaming session log) and `ComposerArea` (composer, docks, and queue, isolated from
// streaming frames so streaming tokens never re-render the input or docks).
const useNoSessions = select => select(null)

export function Chat({ sessionId, team, registry, classic = false, agentIdOverride, agentConversationId, historicalAgentVersion = false, onViewingSubagentChange, sharedClassicData, onWorkspaceDraftChange, agentWorkInSummary, onOpenLibrary }) {
  const { actions, hooks, chat: feed } = team
  const bot = hooks.useRoster(value => value.byId[sessionId])
  const room = hooks.useRoster(value => value.roomsById[sessionId])
  const isRoom = room !== undefined
  // Always follow the Bot's current segment (parts may roll over mid-conversation).
  const conversation = hooks.useRoster(value => conversationFor(value, sessionId))
  const activeSessionId = hooks.useRoster(value => isRoom ? sessionId : currentConversationPart(value, sessionId))
  const agentId = hooks.useRoster(value => (!isRoom && !bot ? (agentIdOverride ?? value.agentOf?.[activeSessionId] ?? value.agentOf?.[sessionId]) : undefined))
  const readOnly = hooks.useRoster(value => Boolean(value.readOnly) || historicalAgentVersion || conversation?.archived === true)
  const isAgent = agentId !== undefined
  const isClassic = Boolean(classic || isAgent)
  const classicSessionId = isAgent ? activeSessionId : null
  const classicData = useMemo(() => classicSessionId ? (sharedClassicData?.sessionId === classicSessionId ? sharedClassicData : createClassicSessionData(classicSessionId)) : null, [classicSessionId, sharedClassicData])
  const useSessions = hooks.useSessions ?? useNoSessions
  const workDir = useSessions(value => classicSessionId ? value?.byId?.[agentConversationId ?? classicSessionId]?.cwd : undefined)
  const requestedSubagent = hooks.useUi(state => !readOnly && !agentIdOverride && classicSessionId
    && state?.agentSubagentConversation?.sessionId === classicSessionId ? state.agentSubagentConversation : null)
  const agentName = hooks.useRoster(value => value.agentsById?.[agentId]?.name)
  const name = bot?.name ?? room?.name ?? (isClassic ? momoAgentName(agentName) : '')

  const [pending, setPending] = useState([])
  const [dragging, setDragging] = useState(false)
  const [draggingWorkspaceFile, setDraggingWorkspaceFile] = useState(false)
  const [subagentStack, setSubagentStack] = useState([])
  const [dmWriting, setDmWriting] = useState(false)
  const [retryableFailure, setRetryableFailure] = useState(null)
  const sendGen = useRef(0)
  const librarySendRetry = useRef(null)
  const dragDepth = useRef(0)
  const addFilesRef = useRef(undefined)
  const withdrawRef = useRef(undefined)
  const insertQuoteRef = useRef(undefined)
  const insertTextRef = useRef(undefined)
  const runningRef = useRef(false)
  const transcriptRef = useRef(null)
  const pendingRef = useRef(undefined)
  pendingRef.current = pending
  const isRoomRef = useRef(isRoom)
  isRoomRef.current = isRoom
  const chatRef = useRef(null)
  const [composerRootEl, setComposerRootEl] = useState(null)
  const scroller = useRef(null)
  const seenPromptIdsRef = useRef(new Set())

  useEffect(() => {
    sendGen.current += 1
    setSubagentStack([])
    setDmWriting(false)
    setRetryableFailure(null)
    seenPromptIdsRef.current = new Set()
    setPending((list) => {
      for (const entry of list) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return []
    })
  }, [activeSessionId])

  useEffect(() => () => {
    for (const entry of pendingRef.current ?? []) {
      entry.removed = true
      revokeEntryUrls(entry)
    }
  }, [])

  const onWritingChange = useCallback((next) => {
    const flag = Boolean(next)
    setDmWriting(prev => (prev === flag ? prev : flag))
  }, [])

  const clearPendingUsers = useCallback((freshUsers, initial) => {
    // An inbox acknowledgment and the later journal event may refer to the same prompt.
    const seen = seenPromptIdsRef.current
    const unseen = freshUsers.filter(({ promptIds = [] }) => {
      const repeated = promptIds.some(id => seen.has(id))
      for (const id of promptIds) seen.add(id)
      return !repeated
    })
    if (unseen.length === 0) return
    setPending((list) => {
      if (list.length === 0) return list
      const next = list.slice()
      const removed = []
      for (const item of unseen) {
        const itemImages = item.images ?? item.imageRefs?.length ?? 0
        const itemFiles = item.fileCount ?? item.fileRefs?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
        const at = next.findIndex(entry => entry.text === item.text
          && entry.imageCount === itemImages
          && entry.fileCount === itemFiles
          && (!initial || !Number.isFinite(item.time) || item.time >= entry.time - 2000))
        if (at >= 0) removed.push(...next.splice(at, 1))
      }
      for (const entry of removed) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return next.length === list.length ? list : next
    })
  }, [])

  const onSessionUser = useCallback((text, time, initial, summary) => {
    clearPendingUsers([{
      text,
      time,
      images: summary?.images ?? 0,
      fileCount: summary?.files ?? 0,
      promptIds: summary?.promptIds,
    }], initial)
  }, [clearPendingUsers])

  const viewingSubagent = !isRoom && subagentStack.length > 0 ? subagentStack.at(-1) : null
  const subagentContinuable = Boolean(viewingSubagent && viewingSubagent.mode === 'continuable')
  const subagentReadOnly = Boolean(viewingSubagent && !subagentContinuable)
  useEffect(() => {
    onViewingSubagentChange?.(Boolean(viewingSubagent))
    return () => { onViewingSubagentChange?.(false) }
  }, [Boolean(viewingSubagent), onViewingSubagentChange])
  const viewedSessionId = viewingSubagent ? viewingSubagent.sessionId : activeSessionId
  const composerSessionId = subagentContinuable ? viewedSessionId : activeSessionId
  const subagentAncestors = useMemo(() => {
    if (!viewingSubagent || subagentStack.length <= 1 || !activeSessionId) return undefined
    return [
      { sessionId: activeSessionId },
      ...subagentStack.slice(0, -1).map(item => ({ sessionId: item.sessionId, ...(item.mode ? { mode: item.mode } : {}) })),
    ]
  }, [viewingSubagent, subagentStack, activeSessionId])
  const openSubagent = useCallback((entry) => {
    if (!entry?.sessionId || !entry?.parentSessionId) return
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => (prev.at(-1)?.sessionId === entry.sessionId ? prev : [...prev, entry]))
  }, [])
  useEffect(() => {
    if (viewedSessionId === activeSessionId) return
    sendGen.current += 1
    setDmWriting(false)
    seenPromptIdsRef.current = new Set()
    setPending((list) => {
      for (const entry of list) {
        entry.removed = true
        revokeEntryUrls(entry)
      }
      return []
    })
  }, [viewedSessionId, activeSessionId])
  const popSubagent = useCallback(() => {
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => prev.slice(0, -1))
  }, [])
  const selectSubagentDepth = useCallback((depth) => {
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(prev => prev.slice(0, Math.max(0, depth)))
  }, [])
  useLayoutEffect(() => {
    if (!requestedSubagent) return
    transcriptRef.current?.resetFollow?.()
    setSubagentStack(requestedSubagent.path)
    actions.finishAgentSubagentConversation?.(requestedSubagent)
  }, [actions, requestedSubagent])

  useEffect(() => {
    const root = composerRootEl
    const chatEl = chatRef.current
    if (!root || !chatEl) return undefined
    let lastPx = 0
    const applyPx = (raw) => {
      const hPx = Math.round(raw)
      if (hPx > 0 && hPx !== lastPx) {
        lastPx = hPx
        const next = `${hPx}px`
        if (chatEl.style.getPropertyValue('--bt-composer-h') !== next) {
          chatEl.style.setProperty('--bt-composer-h', next)
        }
      }
    }
    applyPx(root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries?.[0]
        const boxH = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height
        applyPx(boxH ?? root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
      })
      observer.observe(root)
      return () => observer.disconnect()
    }
    return undefined
  }, [composerRootEl])

  // Shown at once: the message can arrive on the follow/feed before the request returns.
  const send = useCallback(async (text, items = [], options = {}) => {
    transcriptRef.current?.followBottom?.()
    const myGen = sendGen.current
    const sendMode = options?.mode === 'steer' ? 'steer' : (options?.mode === 'queue' ? 'queue' : undefined)
    const pendingAttachments = items.map(item => (item.isImage && item.previewUrl
      ? { type: 'image', attachment: { name: item.name, previewUrl: item.previewUrl } }
      : { type: 'file', attachment: { name: item.name, bytes: item.size } }))
    // Text references render a chip while sending but enter DSH as context, not as a native file.
    const imageCount = items.filter(item => item.isImage).length
    const fileCount = items.filter(item => !item.isImage && !item.libraryReference).length
    const entry = {
      requestId: `pending-${++pendingSendSeq}`,
      queued: runningRef.current && !isRoomRef.current && sendMode !== 'steer',
      kind: 'user',
      text,
      attachments: pendingAttachments,
      imageCount,
      fileCount,
      previewUrls: items.map(item => item.previewUrl).filter(Boolean),
      settled: false,
      removed: false,
      revoked: false,
      time: Date.now(),
    }
    setPending(list => [...list, entry])
    const targetId = composerSessionId
    const libraryReferences = items.flatMap(({ libraryReference }) => {
      if (!libraryReference) return []
      const { folderId, path, revision } = libraryReference
      return [{ folderId, path, revision }]
    })
    const signature = libraryReferences.length ? JSON.stringify([targetId, text, libraryReferences, items.filter(item => !item.libraryReference).map(item => item.id)]) : null
    const referenceRequest = signature
      ? librarySendRetry.current?.signature === signature ? librarySendRetry.current : { signature, id: globalThis.crypto.randomUUID() }
      : null
    const cancelSent = actions.noteSent(targetId, { requestId: entry.requestId, text: entry.text, time: entry.time })
    let lastHadPreStaged = false
    const dispatchSend = async (forceReupload) => {
      const { images: imageIds, files: fileIds, hadPreStaged } = await stageAttachmentItems(items, actions, {
        forceReupload,
        pendingUploads: options?.pendingUploads,
        limits: options?.limits,
        sessionId: targetId,
      })
      if (options?.validateTarget && !options.validateTarget()) throw new Error('Conversation changed')
      if (!forceReupload) lastHadPreStaged = hadPreStaged
      const sendOpts = {
        ...(imageIds.length > 0 ? { images: imageIds } : {}),
        ...(fileIds.length > 0 ? { files: fileIds } : {}),
        ...(sendMode === 'steer' ? { mode: 'steer' } : {}),
        ...(referenceRequest ? { libraryReferences, requestId: referenceRequest.id } : {}),
        ...(agentConversationId && !viewingSubagent ? { expectedExecutionId: targetId } : {}),
      }
      if (Object.keys(sendOpts).length > 0) {
        await actions.send(agentConversationId && !viewingSubagent ? agentConversationId : targetId, text, sendOpts)
      } else {
        await actions.send(targetId, text)
      }
    }
    try {
      try {
        await dispatchSend(false)
      } catch (firstError) {
        if (firstError?.code === 'bot/stale' && lastHadPreStaged) {
          await dispatchSend(true)
        } else {
          throw firstError
        }
      }
      // Ownership of previewUrls transfers here: if pending already cleared (e.g. fast SSE or
      // rollover before React committed a re-render), revoke immediately via `entry.removed`.
      entry.settled = true
      if (referenceRequest && librarySendRetry.current?.id === referenceRequest.id) librarySendRetry.current = null
      if (entry.removed) revokeEntryUrls(entry)
    } catch (error) {
      if (referenceRequest) librarySendRetry.current = referenceRequest
      if (typeof cancelSent === 'function') cancelSent()
      if (sendGen.current === myGen) {
        entry.removed = true
        setPending(list => list.filter(item => item !== entry))
      }
      throw error
    }
  }, [composerSessionId, agentConversationId, viewingSubagent, actions])

  const roomId = room?.id
  const botId = bot?.id
  const onStop = useMemo(() => {
    if (readOnly) return undefined
    if (subagentContinuable && viewedSessionId) {
      if (typeof actions.stopSubagent === 'function') {
        return () => actions.stopSubagent(viewedSessionId, viewingSubagent.parentSessionId)
      }
      if (agentId && typeof actions.stopAgent === 'function') {
        return () => actions.stopAgent(agentId, viewedSessionId)
      }
      return undefined
    }
    if (isRoom) {
      return typeof actions.stopRoomWork === 'function' && roomId ? () => actions.stopRoomWork(roomId) : undefined
    }
    if (botId && typeof actions.stopChat === 'function') return () => actions.stopChat(botId, activeSessionId)
    if (agentId && typeof actions.stopAgent === 'function') return () => actions.stopAgent(agentId, activeSessionId)
    return undefined
  }, [readOnly, subagentContinuable, viewedSessionId, viewingSubagent?.parentSessionId, isRoom, roomId, botId, agentId, activeSessionId, actions])

  // Only lock the composer while waiting for an initial model assignment (no model set yet).
  // Once a Bot has a model (even if kickoff was held after a blocking failure), keep input editable.
  const waitingForModel = !subagentContinuable && bot?.waiting === true && !bot?.model && (!conversation || conversation.isMain)
  const locked = waitingForModel || readOnly
  const workspaceDraftSession = !locked && !viewingSubagent && (bot || conversation || isAgent || isRoom)
    && !actions.agentSideOwner?.(activeSessionId) ? activeSessionId : null
  const imageDraftSession = !isRoom && !bot?.model?.startsWith('local-') ? workspaceDraftSession : null
  const imageDraftSessionRef = useRef(null)
  imageDraftSessionRef.current = imageDraftSession
  const workspaceDraftSessionRef = useRef(null)
  workspaceDraftSessionRef.current = workspaceDraftSession
  const addImageReference = useCallback((sourceSessionId, file) => {
    if (imageDraftSessionRef.current !== sourceSessionId) return false
    return addFilesRef.current?.([file], { focusComposer: true }) === true
  }, [])
  const isCurrentWorkspaceDraft = useCallback((sourceSessionId) => {
    if (workspaceDraftSessionRef.current !== sourceSessionId) return false
    const shown = team.snapshots?.shown?.()
    if (shown !== undefined && shown !== (agentConversationId ?? sessionId)) return false
    const roster = team.snapshots?.roster?.()
    if (!roster) return true
    if (roster.readOnly) return false
    if (agentConversationId && activeAgentExecution(roster, agentConversationId) !== sessionId) return false
    return isRoom || currentConversationPart(roster, sessionId) === sourceSessionId
  }, [team, agentConversationId, sessionId, isRoom])
  const addPreviewQuote = useCallback((sourceSessionId, passage, source) => {
    if (!isCurrentWorkspaceDraft(sourceSessionId)) return false
    return insertQuoteRef.current?.(passage, source) === true
  }, [isCurrentWorkspaceDraft])
  const sendPreviewQuote = useCallback(async (sourceSessionId, passage, source) => {
    const validateTarget = () => isCurrentWorkspaceDraft(sourceSessionId)
    if (!validateTarget()) return false
    await send(annotatedMessage(passage, source), [], { validateTarget })
    return true
  }, [isCurrentWorkspaceDraft, send])
  useLayoutEffect(() => {
    if (!workspaceDraftSession || !onWorkspaceDraftChange) return undefined
    workspaceDraftSessionRef.current = workspaceDraftSession
    onWorkspaceDraftChange({
      chatSessionId: sessionId,
      sessionId: workspaceDraftSession,
      botId,
      addImage: imageDraftSession ? addImageReference : null,
      addQuote: addPreviewQuote,
      sendQuote: sendPreviewQuote,
    })
    return () => {
      workspaceDraftSessionRef.current = null
      onWorkspaceDraftChange(null)
    }
  }, [onWorkspaceDraftChange, sessionId, workspaceDraftSession, imageDraftSession, botId, addImageReference, addPreviewQuote, sendPreviewQuote])
  const useSessionQueues = hooks.useSessionQueues ?? NO_OBJ_HOOK

  // Once an optimistic message lands in the live Queue Dock, drop its pending bubble.
  const queuedRows = useSessionQueues(map => map?.[composerSessionId] ?? EMPTY_LIST)
  useEffect(() => {
    if (!Array.isArray(queuedRows) || queuedRows.length === 0) return
    const queuedUsers = queuedRows.map((row) => {
      const blocks = Array.isArray(row?.content) ? row.content : []
      const { images, files } = sessionAttachmentCounts(blocks)
      return { text: queueRowText(blocks), images, fileCount: files, promptIds: sessionPromptIds(row) }
    })
    clearPendingUsers(queuedUsers, false)
  }, [queuedRows, clearPendingUsers])

  const onDragEnter = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
    setDraggingWorkspaceFile(hasWorkspaceFileDrag(event.dataTransfer))
  }
  const onDragOver = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (event) => {
    if (dragDepth.current === 0) return
    event.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) {
      setDragging(false)
      setDraggingWorkspaceFile(false)
    }
  }
  const onDrop = (event) => {
    dragDepth.current = 0
    setDragging(false)
    setDraggingWorkspaceFile(false)
    if (locked) return
    const wsRaw = typeof event.dataTransfer?.getData === 'function'
      ? event.dataTransfer.getData(WORKSPACE_FILE_MIME)
      : ''
    const internalWsDrag = consumeActiveWorkspaceDrag()
    if (wsRaw) {
      event.preventDefault()
      const wsPayload = parseWorkspaceFilePayload(wsRaw)
      if (wsPayload) {
        const mention = formatClassicFileMention(wsPayload, false, { closeDirectory: true })
        if (mention && typeof insertTextRef.current === 'function') {
          insertTextRef.current(mention.endsWith(' ') ? mention : `${mention} `)
        } else if (typeof actions.mentionWorkspaceFile === 'function') {
          actions.mentionWorkspaceFile(activeSessionId, wsPayload.path)
        } else if (mention) {
          feed?.emit?.('insert-file-mention', { sessionId: activeSessionId, path: wsPayload.path, text: mention.endsWith(' ') ? mention : `${mention} ` })
        }
      }
      return
    }
    const { files, skippedDirs } = extractDroppedFiles(event.dataTransfer)
    if (matchesWorkspaceDragDrop(internalWsDrag, files, skippedDirs)) {
      event.preventDefault()
      const wsPayload = { path: internalWsDrag.path, kind: internalWsDrag.kind === 'dir' ? 'directory' : 'file' }
      const mention = formatClassicFileMention(wsPayload, false, { closeDirectory: true })
      if (mention && typeof insertTextRef.current === 'function') {
        insertTextRef.current(mention.endsWith(' ') ? mention : `${mention} `)
      } else if (typeof actions.mentionWorkspaceFile === 'function') {
        actions.mentionWorkspaceFile(activeSessionId, wsPayload.path)
      } else if (mention) {
        feed?.emit?.('insert-file-mention', { sessionId: activeSessionId, path: wsPayload.path, text: mention.endsWith(' ') ? mention : `${mention} ` })
      }
      return
    }
    if (files.length === 0 && skippedDirs === 0) return
    event.preventDefault()
    addFilesRef.current?.(files, skippedDirs > 0 ? { skippedDirs } : null)
  }

  const onContinueFailure = useMemo(() => {
    if (readOnly || isRoom) return null
    if (botId && typeof actions.resume === 'function') return () => actions.resume(botId)
    if (isAgent) return failure => send(failure?.interrupted
      ? t('Continue from where you stopped. Check any unfinished tool work before repeating it.')
      : t('Continue'))
    return null
  }, [readOnly, isRoom, botId, isAgent, actions, send])

  const activeChatId = hooks.useRoster(r => chatOfSession(r, composerSessionId)?.id ?? null)
  const activeChatKey = activeChatId ?? composerSessionId
  const onWithdraw = useCallback(
    text => withdrawQueuedText({ chatId: activeChatId, chatKey: activeChatKey, sessionId: composerSessionId, text }),
    [activeChatId, activeChatKey, composerSessionId],
  )
  const transcriptPending = useMemo(() => pending.filter(entry => !entry.queued), [pending])
  const pendingQueue = useMemo(
    () => pending.filter(entry => entry.queued).map(entry => ({
      requestId: entry.requestId,
      text: entry.text,
      attachments: (entry.attachments ?? []).map(att => (att.type === 'image'
        ? { type: 'image', value: { previewUrl: att.attachment?.previewUrl, name: att.attachment?.name } }
        : { type: 'file', value: { name: att.attachment?.name, bytes: att.attachment?.bytes } })),
    })),
    [pending],
  )

  const transcript = h(ChatErrorBoundary, { name: 'transcript', resetKey: viewedSessionId ?? activeSessionId, variant: 'pane', actions },
    h(Transcript, {
      sessionId,
      activeSessionId,
      viewedSessionId,
      viewingSubagent,
      subagentStack,
      subagentAncestors,
      bot,
      room,
      isRoom,
      isAgent,
      isClassic,
      classicData,
      name,
      readOnly,
      historyEditBlocked: historicalAgentVersion || pending.some(entry => !entry.removed) || queuedRows.length > 0,
      pending,
      transcriptPending,
      scrollerRef: scroller,
      transcriptRef,
      onClearPendingUsers: clearPendingUsers,
      onSessionUser,
      onWritingChange,
      onRetryableFailureChange: setRetryableFailure,
      onOpenSubagent: openSubagent,
      onUseImage: imageDraftSession ? addImageReference : undefined,
      onPopSubagent: popSubagent,
      onSelectSubagentDepth: selectSubagentDepth,
      actions,
      hooks,
      feed,
      registry,
    }))
  const composer = historicalAgentVersion ? null : h(ChatErrorBoundary, { name: 'composer', resetKey: composerSessionId, variant: 'compact', actions },
    h(ComposerArea, {
      activeSessionId,
      viewedSessionId,
      botId,
      isRoom,
      isClassic,
      showAgentWorkHistory: !agentWorkInSummary,
      agentConversationId,
      name,
      locked,
      waitingForModel,
      readOnly,
      viewingSubagent,
      workspaceDir: viewingSubagent ? undefined : workDir,
      dmWriting,
      pendingQueue,
      composerRootRef: setComposerRootEl,
      addFilesRef,
      withdrawRef,
      insertQuoteRef,
      insertTextRef,
      retryableFailure,
      onContinueFailure,
      onOpenLibrary,
      runningRef,
      onSend: send,
      onStop,
      onWithdraw,
      popSubagent,
      actions,
      hooks,
      feed,
    }))
  return h('div', {
    ref: chatRef,
    className: isClassic ? 'dsb-chat dsb-classic-chat' : 'dsb-chat',
    'data-classic': isClassic ? '' : undefined,
    'data-bt-room': isRoom ? '' : undefined,
    'data-dragging': dragging || undefined,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
  },
  dragging ? h('div', { className: 'dsb-dropzone', 'aria-hidden': true },
    h('div', { className: 'dsb-dropzone-card' }, draggingWorkspaceFile ? t('Drop to reference file') : t('Drop files to attach'))) : null,
  transcript,
  composer,
  classicData && !viewingSubagent ? h(ClassicStatsFooter, { data: classicData }) : null,
  h(TextSelectionOverlay, {
    sessionId: composerSessionId,
    containerRef: scroller,
    insertQuoteRef,
    canQuote: !subagentReadOnly && !readOnly && !locked,
    actions,
    useRoster: hooks.useRoster,
  }))
}
