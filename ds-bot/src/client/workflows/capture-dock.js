import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useLinger } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { ActionCard } from '../ui/card.js'
import { visibleWorkflowSteps, WorkflowEditor } from './editor.js'
import { workflowTarget } from './model.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'
import { beginCaptureSave, endCaptureSave, isCaptureSaving, isSaved, markSaved, restoreCapture, restoredCapture, savedDetails, subscribe } from './state.js'
import { WorkflowUndo } from './undo.js'

export function WorkflowCaptureDock({ sessionId, turn, roster, scope }) {
  const text = useLocalText()
  const source = JSON.stringify([scope, sessionId, turn])
  const target = workflowTarget(roster, sessionId)
  const request = useWorkflowRequest(source, !target.allowed)
  const [restored, setRestored] = useState(() => restoredCapture(source))
  const [preview, setPreview] = useState(() => savedDetails(source)?.preview ?? restored?.preview)
  const [saving, setSaving] = useState(() => isCaptureSaving(source))
  const [saved, setSaved] = useState(() => isSaved(source))
  const [undo, setUndo] = useState(() => savedDetails(source)?.undo ?? null)
  const [notice, setNotice] = useState('')
  const [open, setOpen] = useState(false)
  const [intent, setIntent] = useState(null)
  const [selected, setSelected] = useState(() => savedDetails(source)?.selected ?? restored?.selected ?? null)
  const [shown] = useLinger(open, 260)
  const [noticeText] = useLinger(notice, 170)
  const panelId = useId()
  const titleId = useId()
  const formId = useId()
  const panel = useRef(null)
  const pill = useRef(null)
  const pillContent = useRef(null)
  const focusOnOpen = useRef(false)
  const interacted = useRef(false)
  const lastAction = useRef('preview')
  const countLabel = selected === null ? text(request.busy ? 'Loading…' : 'Review steps') : text(selected === 1 ? '{count} step' : '{count} steps', { count: selected })
  const pillLabel = saving ? text('Saving…') : countLabel
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 2400)
    return () => clearTimeout(timer)
  }, [notice])
  useLayoutEffect(() => {
    const button = pill.current
    const content = pillContent.current
    if (!button || !content || typeof ResizeObserver !== 'function') return
    const resize = () => {
      const style = getComputedStyle(button)
      const edges = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
        .reduce((width, edge) => width + (parseFloat(style[edge]) || 0), 0)
      button.style.setProperty('--capture-pill-width', `${content.getBoundingClientRect().width + edges}px`)
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  const close = (restoreFocus = true) => {
    setOpen(false)
    if (restoreFocus) pill.current?.focus({ preventScroll: true })
  }
  useEscape(close, open, { priority: ESCAPE_PRIORITY.INLINE_ACTION })
  useLayoutEffect(() => {
    if (open && focusOnOpen.current) {
      const target = focusOnOpen.current === 'error' ? panel.current?.querySelector('[role=alert]') : null
      const focusTarget = target ?? panel.current?.querySelector('.bt-q-x')
      focusTarget?.focus({ preventScroll: true })
      target?.scrollIntoView?.({ block: 'nearest' })
    }
    focusOnOpen.current = false
  }, [open])
  useEffect(() => subscribe(event => {
    if (event.sessionId && event.sessionId !== sessionId) return
    const details = savedDetails(source)
    setRestored(restoredCapture(source))
    setSaved(isSaved(source))
    setUndo(details?.undo ?? null)
    setSaving(isCaptureSaving(source))
    if (details) {
      setSelected(details.selected)
      if (details.preview) setPreview(details.preview)
    }
  }), [source, sessionId])
  const inspect = (localOnly = false, restore = null) => {
    lastAction.current = 'preview'
    void request.run('preview', { sessionId, turn, ...(localOnly ? { localOnly: true } : {}) }, value => {
      if (value && (!value.draftId || value.source?.sessionId !== sessionId || value.source.turn !== turn)) {
        throw new Error(text('Request failed'))
      }
      if (value && restore) {
        setPreview({ ...restore.preview, draftId: value.draftId })
      } else {
        if (!isSaved(source)) setSelected(value ? visibleWorkflowSteps(value.workflow.steps).length : null)
        setPreview(value ?? null)
      }
    })
  }
  useEffect(() => {
    if (!target.allowed || isSaved(source) || isCaptureSaving(source)) return
    if (restored) {
      setPreview(restored.preview)
      setSelected(restored.selected)
    }
    inspect(true, restored)
  }, [source, restored])
  useEffect(() => {
    if (!request.error) return
    setIntent(null)
    if (interacted.current && !open) {
      focusOnOpen.current = 'error'
      setOpen(true)
    }
  }, [request.error])
  useEffect(() => {
    if (!intent || request.error || request.busy) return
    if (preview === undefined) { inspect(); return }
    if (!preview) { setIntent(null); return }
    if (!preview.draftId && restored) {
      inspect(true, restored)
      return
    }
    if (preview.decisionStatus === 'pending') {
      inspect()
      return
    }
    if (intent === 'save') {
      setIntent(null)
      panel.current?.querySelector('form')?.requestSubmit()
    } else setIntent(null)
  }, [intent, preview, restored, request.busy, request.error])

  const toggle = event => {
    if (open) { close(event.detail === 0); return }
    interacted.current = true
    focusOnOpen.current = event.detail === 0
    setOpen(true)
    if (saved) return
    if (request.error) inspect(Boolean(restored), restored)
    else if ((!preview || preview.decisionStatus === 'pending') && intent !== 'save') setIntent('open')
  }
  const add = () => {
    interacted.current = true
    if (request.error && lastAction.current === 'save' && preview?.draftId) {
      panel.current?.querySelector('form')?.requestSubmit()
      return
    }
    setIntent('save')
    if (request.error) inspect(Boolean(restored), restored)
  }
  const save = async value => {
    if (saved || !preview?.draftId || !target.allowed || !beginCaptureSave(source, sessionId)) return
    lastAction.current = 'save'
    await request.run('save', { sessionId, draftId: preview.draftId, ...value }, result => {
      setSaved(true)
      setNotice('Workflow saved. You can find it in Workflows.')
      setUndo(result.undo)
      close()
    }, {
      onCommitted: result => {
        const included = new Set(value.workflow.steps.map(step => step.id))
        const skipped = preview.workflow.steps.filter(step => !included.has(step.id)).map(step => step.id)
        markSaved(source, { undo: result.undo, selected, preview, skipped })
      },
      onSettled: () => endCaptureSave(source, sessionId),
    })
  }
  const restore = () => {
    setSaved(false)
    setUndo(null)
    setNotice('Removed from Workflows')
    pill.current?.focus({ preventScroll: true })
  }
  const decisionHint = preview?.decisionStatus === 'detected' ? 'Review the suggested conditions before saving.'
    : preview?.decisionStatus === 'unavailable' ? 'No conditions were suggested. Verify any conditional steps before saving.' : ''
  const loadingMessage = preview === null ? 'No replayable actions in this turn.' : request.busy || preview?.decisionStatus === 'pending' ? 'Loading…' : 'Request failed'
  const renewing = restored && !preview?.draftId
  const showAdd = !saved && preview !== null
  const preparing = !saved && preview && (!preview.draftId || preview.decisionStatus === 'pending')
  if (preview === null && !saved && !shown) return null
  return h('section', { className: 'bt-workflow-capture', 'aria-label': text('Workflows') },
    h('div', {
      className: 'bt-workflow-capture-pop', id: panelId, 'data-open': String(open),
      inert: !open ? true : undefined, 'aria-hidden': !open || undefined,
    }, showCapturePanel()),
    saved ? h('div', { className: 'bt-workflow-capture-saved' },
      h('span', null, h(CaptureCheck), h('span', null, text('Added to Workflows'))),
      h(WorkflowUndo, { sessionId, undo, readOnly: !target.allowed, onUndone: restore, onCommitted: () => restoreCapture(source) })) : null,
    h('div', { className: 'bt-workflow-capture-row' },
      h('button', {
        type: 'button', ref: pill, className: 'bt-pill bt-workflow-capture-pill',
        'aria-controls': panelId, 'aria-expanded': open, 'data-saved': saved || undefined,
        disabled: !target.allowed || saving,
        title: target.reason ? text(target.reason) : undefined, onClick: toggle,
      }, h('span', { className: 'bt-workflow-capture-pill-content', ref: pillContent },
        h('svg', { className: 'bt-workflow-capture-terminal', viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'm4 6 4 4-4 4M10 14h6' })),
        h(CaptureCheck),
        h('span', null, pillLabel))),
      showAdd ? h('button', {
        type: 'button', className: 'bt-q-submit bt-workflow-capture-add', onClick: add,
        disabled: !target.allowed || request.busy || saving || selected === 0,
      }, text(saving ? 'Saving…' : 'Add to Workflows')) : null),
    h(ActionCard, {
      wrap: false, role: 'status', className: 'bt-workflow-capture-notice',
      dataAttrs: { 'data-visible': Boolean(notice) },
    }, noticeText ? [
      h('span', { 'aria-hidden': true, key: 'mark' }, '✓'),
      h('span', { key: 'message' }, text(noticeText)),
    ] : null))

  function showCapturePanel() {
    if (!shown && !preview) return null
    return h(ActionCard, {
      wrap: false, className: 'bt-workflow-capture-card bt-workflow-capture-clip', cardRef: panel, busy: request.busy || saving,
      title: preview?.workflow.summary || text('Preview workflow'), titleId,
      header: h(FragmentHeader, { titleId, title: preview?.workflow.summary || text('Preview workflow'),
        detail: preview ? countLabel + ' · ' + text('From the latest completed reply') : null,
        close, dismissLabel: text('Collapse steps') }),
      dataAttrs: { 'data-workflow-placement': 'capture' },
    },
    request.error ? h('div', { className: 'bt-workflow-capture-message' },
      h('p', { className: 'bt-error', role: 'alert', tabIndex: -1 }, request.error),
      !request.busy ? h('button', {
        type: 'button', className: 'bt-soft bt-soft-sm', disabled: !target.allowed, onClick: () => renewing ? inspect(true, restored) : inspect(),
      }, text(preview ? 'Refresh preview' : 'Retry')) : null) : null,
    preview ? h(WorkflowEditor, {
      key: preview.editorKey ?? preview.draftId, initial: preview.workflow, views: preview.steps ?? preview.draft?.steps,
      capture: true, formId, disabled: !target.allowed || saved, busy: saving, preparing, onSave: save,
      onValidationError: () => { if (!open) { focusOnOpen.current = 'error'; setOpen(true) } },
      onSelectionChange: setSelected, allowSharing: roster.byId?.[sessionId]?.private !== true,
      captureHint: decisionHint ? text(decisionHint) : preview.draft?.outcome,
      saved, initialSkipped: (restored ?? savedDetails(source))?.skipped,
    }) : !request.error ? h('p', { className: 'bt-set-hint bt-workflow-capture-message', role: 'status' }, text(loadingMessage)) : null)
  }
}

function CaptureCheck() {
  return h('svg', { className: 'bt-workflow-capture-check', viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'm4 10 4 4 8-8' }))
}

function FragmentHeader({ titleId, title, detail, close, dismissLabel }) {
  return h('div', { className: 'bt-workflow-capture-header' },
    h('div', { className: 'bt-workflow-capture-handle', 'aria-hidden': true }, h('span'), h('span'), h('span')),
    h('div', { className: 'bt-q-head' },
      h('div', { className: 'bt-q-text' }, h('p', { className: 'bt-q-title', id: titleId }, title), detail ? h('div', { className: 'bt-q-detail' }, detail) : null),
      h('button', { type: 'button', className: 'bt-q-x', 'aria-label': dismissLabel, title: dismissLabel, onClick: () => close() },
        h('svg', { viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true },
          h('path', { d: 'm5 5 10 10M15 5 5 15' })))))
}
