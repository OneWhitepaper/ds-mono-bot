// This function is serialized and evaluated inside the registered ComfyUI page.
export async function comfyCanvas(origin, operation, payload) {
  if (location.origin !== origin) return { error: 'unavailable' }
  if (!['read', 'apply', 'overview'].includes(operation)) return { error: 'invalid' }
  const applying = operation === 'apply'
  const maxNodes = 120
  const maxChanges = 12
  const sensitive = /(?:\b(?:https?|ftp|file|data):|(?:^|[\s"'`(])(?:[A-Za-z]:[\\/]|~?[\\/][A-Za-z0-9._-])|[\p{L}\p{N}_.-]+[\\/][\p{L}\p{N}_.-]+|\b(?:api[_ -]?key|secret|password|access[_ -]?token|authorization)\s*[:=]|-----BEGIN |\bBearer\s+\S|\b(?:sk-|gh[pousr]_|xox[baprs]-)\S|[A-Z\d_+/=-]{36,})/iu
  const safeText = value => typeof value === 'string' && value.length <= 2000
    && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value) && !sensitive.test(value)
  const safeLabel = (value, fallback = '') => safeText(value) && value.trim() ? value.trim().slice(0, 120) : fallback
  const sensitiveWidget = /(?:^|[_ -])(?:file|image|video|audio|model|checkpoint|ckpt|vae|lora|controlnet|filename|folder|directory|upload|path|url|host|server|token|secret|password|credential|api|key)(?:$|[_ -])/iu
  const key = /^[\p{L}\p{N}_ .():+-]{1,120}$/u
  const idKey = /^[a-z\d_-]{1,96}$/i
  // Custom widgets and model/file selectors can have setters with effects beyond one value.
  const inputs = new Map([
    ['CLIPTextEncode', { text: 'string' }],
    ['CLIPTextEncodeSDXL', { text_g: 'string', text_l: 'string', width: 'integer', height: 'integer',
      crop_w: 'integer', crop_h: 'integer', target_width: 'integer', target_height: 'integer' }],
    ['CLIPTextEncodeSDXLRefiner', { text: 'string', ascore: 'number', width: 'integer', height: 'integer' }],
    ['EmptyLatentImage', { width: 'integer', height: 'integer', batch_size: 'integer' }],
    ['EmptySD3LatentImage', { width: 'integer', height: 'integer', batch_size: 'integer' }],
    ['KSampler', { seed: 'integer', steps: 'integer', cfg: 'number', denoise: 'number' }],
    ['KSamplerAdvanced', { noise_seed: 'integer', steps: 'integer', cfg: 'number',
      start_at_step: 'integer', end_at_step: 'integer' }],
    ['BasicScheduler', { steps: 'integer', denoise: 'number' }],
    ['RandomNoise', { noise_seed: 'integer' }],
    ['CFGGuider', { cfg: 'number' }],
    ['DualCFGGuider', { cfg_conds: 'number', cfg_cond2_negative: 'number' }],
    ['LoraLoader', { strength_model: 'number', strength_clip: 'number' }],
    ['LoraLoaderModelOnly', { strength_model: 'number' }],
    ['ImageScale', { width: 'integer', height: 'integer' }],
    ['ImageScaleBy', { scale_by: 'number' }],
    ['ConditioningSetArea', { width: 'integer', height: 'integer', x: 'integer', y: 'integer', strength: 'number' }],
    ['ConditioningSetMask', { strength: 'number' }],
    ['ControlNetApplyAdvanced', { strength: 'number', start_percent: 'number', end_percent: 'number' }],
    ['ImageBatchRepeatInterleaving', { repeats: 'integer' }],
    ['ImageBlend', { blend_factor: 'number' }],
  ])
  const ecommerceInputs = {
    garment_details: 'string', prompt: 'string', variation: 'integer',
    resolution: 'choice', repair_policy: 'choice', composition_policy: 'choice',
  }

  function context() {
    const app = window.comfyAPI?.app?.app ?? window.app
    const workflow = app?.extensionManager?.workflow?.activeWorkflow
    const graph = app?.rootGraph ?? app?.graph
    if (!workflow || !graph || workflow.graph && workflow.graph !== graph) return { error: 'unavailable' }
    if (operation === 'overview') return { workflow, graph }
    if (!Array.isArray(graph.nodes ?? graph._nodes) || typeof graph.serialize !== 'function') return { error: 'unsupported' }
    if (app.canvas?.graph && app.canvas.graph !== graph) return { error: 'unsupported' }
    return { app, workflow, graph, tracker: workflow.changeTracker }
  }

  function tokenFor(value) {
    const identities = Symbol.for('momo.comfyui.canvas.identities')
    if (!window[identities]) window[identities] = new WeakMap()
    const ids = window[identities]
    let id = ids.get(value)
    if (!id) {
      id = crypto.randomUUID()
      ids.set(value, id)
    }
    return id
  }

  function visibleWidgets(node, type) {
    const definition = node.constructor?.nodeData
    const ecommerce = definition?.python_module === 'custom_nodes.comfyui_apimax_ecommerce' && type.startsWith('APIMAX')
    const coreInput = !ecommerce && definition?.isCoreNode === true
    const rule = ecommerce ? ecommerceInputs : inputs.get(type)
    if (definition?.api_node || !Array.isArray(node.widgets) || (!ecommerce && definition?.isCoreNode === false)
      || (!rule && !coreInput)) return []
    return node.widgets.flatMap(widget => {
      const name = widget?.name
      if (typeof name !== 'string' || sensitiveWidget.test(name) || (!Object.hasOwn(rule ?? {}, name) && !coreInput)
        || typeof widget.setValue !== 'function' || widget.hidden || widget.disabled
        || widget.computedDisabled || widget.options?.readOnly || widget.options?.readonly
        || widget.options?.property || widget.serialize === false
        || node.widgets.filter(item => item?.name === name).length !== 1
        || node.inputs?.some?.(input => (input.name === name || input.widget?.name === name) && input.link != null)) return []
      const declaredKind = rule?.[name]
      const value = widget.value
      const min = widget.options?.min
      const max = widget.options?.max
      const step = widget.options?.step2
      const kind = declaredKind ?? (['number', 'slider', 'knob'].includes(widget.type)
        ? /^(?:seed|steps|width|height|batch_size|crop_[wh]|target_[wh]|start_at_step|end_at_step|repeats)$/u.test(name) ? 'integer' : 'number'
        : widget.type === 'toggle' ? 'boolean'
          : ['text', 'string', 'customtext'].includes(widget.type) ? 'string'
            : null)
      if (!kind) return []
      let choices
      if (kind === 'choice') {
        const values = widget.options?.values
        if (widget.type !== 'combo' || widget.options?.multiselect || !Array.isArray(values)
          || values.length > 128 || !values.includes(value)
          || !values.every(option => safeText(option) && option.length > 0 && option.length <= 160)) return []
        choices = [...new Set(values)]
      } else if (kind === 'string') {
        const nativeTextarea = widget.type === 'customtext' && widget.element?.tagName === 'TEXTAREA'
          && (!widget.options?.vueNodeRenderer || widget.options.vueNodeRenderer === 'native')
        if ((!nativeTextarea && widget.type !== 'text' && widget.type !== 'string') || !safeText(value)) return []
      } else if (kind === 'boolean') {
        if (widget.type !== 'toggle' || typeof value !== 'boolean') return []
      } else if (!['number', 'slider', 'knob'].includes(widget.type) || !Number.isFinite(value)) return []
      const label = ecommerce && safeLabel(widget.label)
      const meta = {
        name, type: typeof value, value,
        ...(label && label !== name ? { label } : {}),
        ...(choices ? { choices } : {}),
        ...(kind === 'integer' ? { integer: true } : {}),
        ...(Number.isFinite(min) ? { min } : {}),
        ...(Number.isFinite(max) ? { max } : {}),
        ...(Number.isFinite(step) && step > 0 ? { step } : {}),
      }
      return [{ widget, kind, meta }]
    }).slice(0, 12)
  }

  function snapshot(graph) {
    const known = new Set()
    const rows = []
    for (const node of graph.nodes ?? graph._nodes) {
      const id = String(node?.id ?? '')
      const type = node?.type
      if (!idKey.test(id) || known.has(id) || typeof type !== 'string' || !key.test(type) || sensitive.test(type)) continue
      known.add(id)
      const widgets = visibleWidgets(node, type)
      rows.push({ id, type, title: safeLabel(node.title, type), node, widgets })
      if (rows.length >= maxNodes) break
    }
    return rows
  }

  function graphContent(graph) {
    const serialized = graph.serialize()
    if (!serialized || typeof serialized !== 'object') return null
    const extra = { ...serialized.extra }
    delete extra.ds
    const content = JSON.stringify({ ...serialized, extra })
    return content.length <= 8 * 1024 * 1024 ? content : null
  }

  function canWriteWidget({ kind, meta }, value) {
    if (kind === 'choice') return meta.choices.includes(value)
    if (kind === 'string') return safeText(value)
    if (kind === 'boolean') return typeof value === 'boolean'
    if (!Number.isFinite(value)) return false
    if (kind === 'integer' && !Number.isSafeInteger(value)) return false
    if (value < meta.min || value > meta.max) return false
    if (Number.isFinite(meta.step) && meta.step > 0) {
      const base = Number.isFinite(meta.min) ? meta.min : 0
      const steps = (value - base) / meta.step
      if (Math.abs(steps - Math.round(steps)) > 1e-8) return false
    }
    return true
  }

  function autoQueueActive(app) {
    const mode = app.extensionManager?.queueSettings?.mode
    return mode === 'change' || Boolean(app.ui?.autoQueueEnabled && app.ui?.autoQueueMode === 'change')
  }

  try {
    const current = context()
    if (current.error) return current
    const { app, workflow, graph, tracker } = current
    if (operation === 'overview') {
      const path = workflow.isTemporary !== true && typeof workflow.path === 'string' && workflow.path.length <= 1000
        ? workflow.path : null
      const name = workflow.filename || workflow.name || path?.split('/').at(-1)
      return {
        name: safeLabel(name).replace(/\.json$/iu, ''), path,
        modified: workflow.isModified === true, temporary: workflow.isTemporary === true,
        nodeCount: (graph.nodes ?? graph._nodes)?.length,
      }
    }
    const tabId = tokenFor(workflow)
    const identity = [tabId, tokenFor(graph), tracker ? tokenFor(tracker) : ''].join(':')
    const rows = snapshot(graph)
    const nodes = rows.map(({ node: _node, widgets, ...node }) => ({ ...node, widgets: widgets.map(({ meta }) => meta) }))
    const content = graphContent(graph)
    if (content === null) return { error: 'unsupported' }
    const data = new TextEncoder().encode(JSON.stringify([identity, nodes, content]))
    const hash = await crypto.subtle.digest('SHA-256', data)
    const revision = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
    const latest = context()
    if (latest.workflow !== workflow || latest.graph !== graph || latest.tracker !== tracker
      || graphContent(graph) !== content) return { error: 'stale' }
    if (!applying) return { name: safeLabel(workflow.filename ?? workflow.name), tabId, revision, nodes }

    if (payload?.revision !== revision) return { error: 'stale' }
    if (autoQueueActive(app)) return { error: 'autoQueue' }
    if (typeof tracker?.beforeChange !== 'function' || typeof tracker.afterChange !== 'function'
      || typeof tracker.captureCanvasState !== 'function' || tracker.preview || tracker.isLoadingGraph
      || tracker.changeCount > 0 || tracker._restoringState) return { error: 'unsupported' }
    if (!Array.isArray(payload.changes) || payload.changes.length === 0 || payload.changes.length > maxChanges) return { error: 'invalid' }
    const edits = new Map()
    const latestRows = snapshot(graph)
    for (const change of payload.changes) {
      if (typeof change?.nodeId !== 'string' || typeof change.widget !== 'string') return { error: 'invalid' }
      const item = latestRows.find(node => node.id === change.nodeId)?.widgets.find(({ meta }) => meta.name === change.widget)
      if (!item || !canWriteWidget(item, change.value) || edits.has(item.widget)) return { error: 'invalid' }
      const original = rows.find(node => node.id === change.nodeId)?.widgets.find(({ meta }) => meta.name === change.widget)
      const prior = item.meta.value
      if (item.widget !== original?.widget || prior !== original.meta.value) return { error: 'stale' }
      edits.set(item.widget, { prior, value: change.value })
    }
    for (const [widget, { prior, value }] of edits) if (prior === value) edits.delete(widget)
    if (!edits.size) return { applied: 0 }

    function restore() {
      for (const [widget, { prior }] of [...edits].reverse()) {
        try {
          if (widget.value !== prior) {
            widget.setValue(prior, { node: widget.node, canvas: app.canvas })
          }
        } catch { /* Keep restoring the other widgets. */ }
      }
    }

    tracker.captureCanvasState()
    const before = tracker.activeState
    tracker.beforeChange()
    let applied = false
    try {
      for (const [widget, { value }] of edits) {
        widget.setValue(value, { node: widget.node, canvas: app.canvas })
        if (widget.value !== value) throw new Error('Widget rejected the change.')
      }
      applied = true
    } catch {
      restore()
    }
    try {
      tracker.afterChange()
      if (applied && tracker.activeState === before) {
        restore()
        applied = false
      }
    } catch {
      restore()
      applied = false
    }
    graph.setDirtyCanvas?.(true, true)
    return applied ? { applied: edits.size } : { error: 'unsupported' }
  } catch {
    return { error: 'unsupported' }
  }
}
