import { createElement as h, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon } from '../../../ds-bot/src/client/icons.js'
import { SearchInput } from '../../../ds-bot/src/client/ui/controls.js'

const ROLES = { system: 'System', context: 'Context', user: 'User', assistant: 'Assistant', tool: 'Tool', model: 'Model', error: 'Error' }
const LANES = [['input', 'Input'], ['model', 'Model'], ['tool', 'Tool']]
const FOLDS = [['turn', 'Turns'], ['call', 'Call groups'], ['subcall', 'Subcalls']]
const CONTENT_ROLES = new Set(['context', 'user', 'assistant'])
const STATUSES = { running: 'Running', error: 'Error', stopped: 'Stopped' }
const domId = (id, part, key) => `${id}-${part}-${key}`
const recordedTime = ({ start, end }) => Number.isFinite(start) ? start : end
const durationOf = ({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : null
const durationLabel = value => value < 1000 ? t('{value} ms', { value: Math.round(value) }) : t('{value} s', { value: Math.round(value / 100) / 10 })
const percent = value => `${value * 100}%`
const unit = value => Math.max(0, Math.min(1, value))

function rowTitle(row) {
  return row.name || (row.label ? t(row.label) : null)
}

function visibleTitle(row) {
  return !row.name && row.preview && CONTENT_ROLES.has(row.role) && row.label !== 'Tools updated' ? null : rowTitle(row)
}

function groupRows(rows) {
  const groups = [], used = new Set(), paths = new Map()
  for (const row of rows) {
    let group = groups.at(-1)
    const turn = row.turn ?? null
    if (!group || group.turn !== turn) {
      const key = `turn:${turn}`
      group = { turn, key: turn === null || used.has(key) ? `${key}:${row.id}` : key, rows: [], parts: [] }
      used.add(key)
      groups.push(group)
    }
    group.rows.push(row)
    const path = [['turn', group.key]]
    paths.set(row.id, path)
    if (row.lane !== 'tool') {
      group.parts.push({ row })
      continue
    }
    let calls = group.parts.at(-1)
    if (!calls?.parts) {
      calls = { key: `calls:${row.id}`, parts: [], count: 0 }
      group.parts.push(calls)
    }
    path.push(['call', calls.key])
    if (!row.parentId) {
      calls.parts.push({ row })
      calls.count += 1
      continue
    }
    let subcalls = calls.parts.at(-1)
    if (subcalls?.parentId !== row.parentId) {
      subcalls = { key: `subcalls:${row.id}`, parentId: row.parentId, rows: [] }
      calls.parts.push(subcalls)
    }
    subcalls.rows.push(row)
    path.push(['subcall', subcalls.key])
  }
  return { groups, paths }
}

function overviewLayout(rows, duration) {
  let min = Infinity, max = -Infinity
  if (duration) for (const row of rows) {
    const time = recordedTime(row)
    if (!Number.isFinite(time)) continue
    min = Math.min(min, time)
    max = Math.max(max, time + (durationOf(row) ?? 0))
  }
  const timed = Number.isFinite(min)
  const length = timed ? Math.max(max - min, 1) : 1
  const positions = rows.map((row, index) => {
    const slot = (index + .5) / rows.length
    const start = timed ? recordedTime(row) : index
    const elapsed = timed ? durationOf(row) : null
    const plotted = Number.isFinite(start)
    return { row, slot, start, end: plotted ? start + (elapsed ?? 0) : start,
      left: timed && plotted ? (start - min) / length : slot, width: elapsed === null ? null : elapsed / length }
  })
  return { positions, timed, min, length }
}

function inRange(position, range) {
  return !range || position.start <= range[1] && position.end >= range[0]
}

function focusRow(rows, target) {
  const exact = Number.isSafeInteger(target?.seq) && rows.find(row => row.seqs.includes(target.seq))
  if (exact) return exact
  if (!Number.isSafeInteger(target?.turn)) return null
  const turn = rows.filter(row => row.turn === target.turn)
  return turn.findLast(row => row.role === 'error') ?? turn.at(-1) ?? null
}

function TrajectoryOverview({ id, layout, matches, selected, range, setRange, reveal }) {
  const { positions, timed, min, length } = layout
  const [zoom, setZoom] = useState(1)
  const [active, setActive] = useState(null)
  const [draft, setDraft] = useState(null)
  const scroll = useRef(null), drag = useRef(null), zoomAnchor = useRef(null), resetZoom = useRef(null)
  const byLane = useMemo(() => LANES.map(([lane]) => positions.filter(position => position.row.lane === lane)), [positions])
  const ordered = useMemo(() => timed ? positions.toSorted((a, b) => a.left - b.left) : positions, [positions, timed])
  const tabId = positions.some(({ row }) => row.id === active) ? active
    : positions.some(({ row }) => row.id === selected) ? selected : positions[0]?.row.id
  const focusedRange = draft ?? range
  const included = !timed && focusedRange ? positions.filter(position => inRange(position, focusedRange)) : null
  const bounds = timed && focusedRange ? focusedRange.map(value => unit((value - min) / length))
    : included?.length ? [included[0].slot - .5 / positions.length, included.at(-1).slot + .5 / positions.length] : null

  const changeZoom = next => {
    if (next === zoom) return
    const node = scroll.current
    zoomAnchor.current = (node.scrollLeft + node.clientWidth / 2) / node.scrollWidth
    setZoom(next)
  }
  useLayoutEffect(() => {
    if (zoomAnchor.current === null) return
    const node = scroll.current
    node.scrollLeft = node.scrollWidth * zoomAnchor.current - node.clientWidth / 2
    zoomAnchor.current = null
  }, [zoom])

  const pointAt = event => {
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = unit((event.clientX - rect.left) / Math.max(1, rect.width))
    return timed ? min + ratio * length : positions[Math.min(positions.length - 1, Math.floor(ratio * positions.length))]?.start
  }
  const interval = (a, b) => [Math.min(a, b), Math.max(a, b)]
  const clearDrag = () => { drag.current = null; setDraft(null) }
  const clearRange = () => {
    resetZoom.current?.focus({ preventScroll: true })
    setRange(null)
  }
  const navigate = (event, position, laneIndex) => {
    const key = event.key
    const index = ordered.indexOf(position)
    let next
    if (key === 'Home' || key === 'End') next = key === 'Home' ? ordered[0] : ordered.at(-1)
    else if (key === 'ArrowLeft' || key === 'ArrowRight') next = ordered[index + (key === 'ArrowLeft' ? -1 : 1)]
    else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const advance = key === 'ArrowUp' ? -1 : 1
      for (let lane = laneIndex + advance; byLane[lane] && !next; lane += advance) {
        next = byLane[lane].reduce((nearest, candidate) => !nearest || Math.abs(candidate.left - position.left) < Math.abs(nearest.left - position.left) ? candidate : nearest, null)
      }
    } else return
    event.preventDefault()
    if (!next) return
    if (event.shiftKey && Number.isFinite(position.start) && Number.isFinite(next.start)) {
      const start = range ? (position.start === range[0] ? range[1] : range[0]) : position.start
      setRange(interval(start, next.start))
    }
    event.currentTarget.ownerDocument.getElementById(domId(id, 'marker', next.row.id))?.focus()
  }

  return h('div', { className: 'dsb-trajectory-overview', role: 'group', 'aria-label': t('Trajectory overview'),
    onKeyDown: event => { if (event.key === 'Escape' && range) {
      event.preventDefault()
      event.stopPropagation()
      if (event.target.hasAttribute('data-clear-range')) clearRange()
      else setRange(null)
    } },
  },
  h('div', { className: 'dsb-trajectory-overview-labels', 'aria-hidden': true }, LANES.map(([lane, label]) => h('span', { key: lane }, t(label)))),
  h('div', { ref: scroll, className: 'dsb-trajectory-overview-scroll' },
    h('div', {
      className: 'dsb-trajectory-plot', style: { width: percent(zoom) },
      onPointerDown: event => {
        if (event.button !== 0 || event.pointerType === 'touch') return
        drag.current = { id: event.pointerId, x: event.clientX, start: pointAt(event), moved: false }
      },
      onPointerMove: event => {
        const action = drag.current
        if (action?.id !== event.pointerId || !Number.isFinite(action.start)) return
        if (!action.moved) {
          if (Math.abs(event.clientX - action.x) < 5) return
          action.moved = true
          event.currentTarget.setPointerCapture(event.pointerId)
        }
        setDraft(interval(action.start, pointAt(event)))
      },
      onPointerUp: event => {
        const action = drag.current
        if (action?.id !== event.pointerId) return
        if (action.moved) setRange(interval(action.start, pointAt(event)))
        clearDrag()
      },
      onPointerLeave: () => { if (!drag.current?.moved) clearDrag() },
      onPointerCancel: clearDrag,
      onLostPointerCapture: clearDrag,
    },
    bounds ? h('div', { className: 'dsb-trajectory-range', 'aria-hidden': true,
      style: { left: percent(bounds[0]), width: percent(bounds[1] - bounds[0]) } }) : null,
    LANES.map(([lane, label], laneIndex) => h('div', { key: lane, className: 'dsb-trajectory-lane',
      'data-trajectory-lane': lane, role: 'group', 'aria-label': t(label),
    }, byLane[laneIndex].map(position => {
      const { row, left, width } = position
      const elapsed = durationOf(row)
      const title = [t(ROLES[row.role]), visibleTitle(row), row.preview?.slice(0, 120), row.turn == null ? null : t('Turn {turn}', { turn: row.turn }),
        row.step == null ? null : t('Step {step}', { step: row.step }), elapsed === null ? null : durationLabel(elapsed)].filter(Boolean).join(' · ')
      return h('button', {
        key: row.id, id: domId(id, 'marker', row.id), type: 'button', className: 'dsb-trajectory-marker',
        'data-trajectory-span': row.seq, 'data-role': row.role, 'data-duration': width === null ? undefined : '',
        'data-order': timed ? undefined : '',
        'data-selected': selected === row.id ? '' : undefined, 'data-dim': matches && !matches.has(row.id) ? '' : undefined,
        title, 'aria-label': title, tabIndex: tabId === row.id ? 0 : -1,
        style: { left: percent(left), width: width !== null ? percent(width)
          : timed ? undefined : `max(2px, calc(${percent(1 / positions.length)} - 3px))` },
        onFocus: () => setActive(row.id), onClick: () => reveal(row.id, matches && !matches.has(row.id)),
        onKeyDown: event => navigate(event, position, laneIndex),
      })
    }))))),
  h('div', { className: 'dsb-trajectory-zoom' },
    range ? h('button', { type: 'button', 'data-clear-range': '', onClick: clearRange }, t('Clear range')) : null,
    h('button', { type: 'button', title: t('Zoom out'), 'aria-label': t('Zoom out'), 'aria-disabled': zoom === 1,
      onClick: () => changeZoom(Math.max(1, zoom / 2)) }, '−'),
    h('button', { ref: resetZoom, type: 'button', title: t('Reset zoom'), 'aria-label': t('Reset zoom'),
      'aria-description': percent(zoom), 'aria-disabled': zoom === 1,
      onClick: () => changeZoom(1) }, percent(zoom)),
    h('button', { type: 'button', title: t('Zoom in'), 'aria-label': t('Zoom in'), 'aria-disabled': zoom === 8,
      onClick: () => changeZoom(Math.min(8, zoom * 2)) }, '+')))
}

function FoldHeading({ id, label, count, preview, open, toggle, nested = false }) {
  return h('button', { id, type: 'button', 'aria-expanded': open, onClick: toggle,
    className: `dsb-trajectory-fold dsb-trajectory-anchor${nested ? ' dsb-trajectory-fold-nested' : ''}`,
  }, h(ChevronRightIcon), h('span', null, label),
  !open && preview ? h('span', { className: 'dsb-trajectory-fold-preview' }, preview) : null,
  count ? h('span', { className: 'dsb-trajectory-count' }, count) : null)
}

const detailText = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2)

function detailBlocks(blocks) {
  return blocks.map((block, i) => h('pre', { key: i },
    typeof block?.text === 'string' && (block.type === 'text' || block.type === 'reasoning') ? block.text : detailText(block)))
}

function TrajectoryDetail({ detail }) {
  if (typeof detail !== 'object') return h('pre', null, detailText(detail))
  const { content, summary, arguments: args, result, ...metadata } = detail
  const blocks = Array.isArray(content) ? content : summary
  const hasBlocks = Array.isArray(blocks) && blocks.length > 0
  if (!hasBlocks && args === undefined && !result) return h('pre', null, detailText(detail))
  const { content: resultBlocks, ...resultMetadata } = result ?? {}
  if (resultBlocks !== undefined && !Array.isArray(resultBlocks)) resultMetadata.content = resultBlocks
  if (content !== undefined && blocks !== content) metadata.content = content
  if (summary !== undefined && blocks !== summary) metadata.summary = summary
  if (Object.keys(resultMetadata).length) metadata.result = resultMetadata
  return h('div', { className: 'dsb-trajectory-detail-parts' },
    hasBlocks ? detailBlocks(blocks) : null,
    args !== undefined ? h('section', null, h('h4', null, t('Arguments')), h('pre', null, detailText(args))) : null,
    Array.isArray(resultBlocks) && resultBlocks.length ? h('section', null, h('h4', null, t('Result')), detailBlocks(resultBlocks)) : null,
    Object.keys(metadata).length ? h('details', null,
      h('summary', null, t('More details')), h('pre', null, detailText(metadata))) : null)
}

function TrajectoryRow({ id, row, selected, open, toggle, renderModelInput }) {
  const role = t(ROLES[row.role]), title = visibleTitle(row)
  const preview = row.role === 'system' || row.preview === title ? null : row.preview
  const detail = row.detail ?? preview
  const expandable = Boolean(detail || (row.request && renderModelInput))
  const elapsed = durationOf(row)
  const status = STATUSES[row.status]
  const args = row.role === 'tool' && row.detail?.arguments !== undefined ? JSON.stringify(row.detail.arguments) : null
  const shortArgs = args?.length > 96 ? `${args.slice(0, 95)}…` : args
  const caption = shortArgs && row.detail.result ? [shortArgs, preview].filter(Boolean).join(' → ') : preview
  return h('li', {
    id, className: 'dsb-trajectory-row dsb-trajectory-anchor', 'data-trajectory-role': row.role,
    'data-trajectory-seq': row.seq, 'data-status': row.status, 'data-selected': selected ? '' : undefined,
    'data-subcall': row.parentId ? '' : undefined,
  },
  h(expandable ? 'button' : 'div', {
    className: 'dsb-trajectory-row-head', ...(expandable ? { type: 'button', 'aria-expanded': open, onClick: toggle } : { tabIndex: -1 }),
  },
  h('span', { className: 'dsb-trajectory-row-disclosure' }, expandable ? h(ChevronRightIcon) : null),
  h('span', { className: 'dsb-trajectory-role' }, role),
  h('span', { className: 'dsb-trajectory-copy' }, title ? h('strong', null, title) : null, caption ? h('span', null, caption) : null),
  h('span', { className: 'dsb-trajectory-meta' }, row.step == null ? null : h('span', null, t('Step {step}', { step: row.step })),
    status ? h('span', { className: 'dsb-trajectory-status' }, t(status)) : null,
    elapsed === null ? null : h('span', null, durationLabel(elapsed)))),
  expandable && open ? h('div', { className: 'dsb-trajectory-detail' },
    row.detailOmitted ? h('p', { className: 'dsb-trajectory-notice', role: 'status' }, t('Some event details were omitted because of size limits.')) : null,
    detail ? h(TrajectoryDetail, { detail }) : null,
    row.request && renderModelInput ? renderModelInput(row.request) : null) : null)
}

export function ClassicTrajectory({ rows, state, renderModelInput, target }) {
  const id = useId()
  const [query, setQuery] = useState('')
  const [range, setRange] = useState(null)
  const [duration, setDuration] = useState(false)
  const [opened, setOpened] = useState(() => new Set())
  const [folds, setFolds] = useState(() => ({ turn: { open: true }, call: { open: true }, subcall: { open: false } }))
  const [selection, setSelection] = useState(null)
  const viewport = useRef(null), following = useRef(true), anchor = useRef(null), previous = useRef({})
  const { groups, paths } = useMemo(() => groupRows(rows), [rows])
  const layout = useMemo(() => overviewLayout(rows, duration), [rows, duration])
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const matches = range || terms.length ? new Set(layout.positions.filter(position => {
    const { row } = position
    if (!inRange(position, range)) return false
    const text = [row.searchText, t(ROLES[row.role]), rowTitle(row), row.preview,
      row.turn == null ? null : t('Turn {turn}', { turn: row.turn }),
      row.step == null ? null : t('Step {step}', { step: row.step })].filter(Boolean).join(' ').toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  }).map(({ row }) => row.id)) : null
  const firstId = rows[0]?.id, lastId = rows.at(-1)?.id
  const selected = selection?.id
  const focusedId = useMemo(() => focusRow(rows, target)?.id ?? null, [rows, target?.seq, target?.turn])
  const { loading, failed, terminalError, historyReloaded, hasMore, paging, pageFailed, reconnecting, loadEarlier, retry } = state
  const failure = terminalError?.code === 'bot/stream-overflow' ? 'Live updates paused: message too large'
    : terminalError ? 'Session unavailable' : failed ? 'Couldn’t load this conversation' : null

  const captureAnchor = () => {
    const node = viewport.current
    if (!node?.getBoundingClientRect) return
    const top = node.getBoundingClientRect().top
    const first = Array.from(node.querySelectorAll('.dsb-trajectory-anchor')).find(item => item.getBoundingClientRect().bottom > top)
    anchor.current = { firstId, id: first?.id, offset: first ? first.getBoundingClientRect().top - top : 0,
      height: node.scrollHeight, scrollTop: node.scrollTop }
  }
  const page = () => {
    if (!loading && !paging && (hasMore || pageFailed)) {
      captureAnchor()
      if (!layout.timed && range) setRange(null)
      loadEarlier()
    }
  }
  useLayoutEffect(() => {
    const node = viewport.current, old = previous.current, saved = anchor.current
    if (!node) return
    if (selection && old.selection !== selection) {
      anchor.current = null
      if (selection.id) {
        const row = node.ownerDocument.getElementById(domId(id, 'row', selection.id))
        const head = row?.firstElementChild
        if (head) {
          const view = node.getBoundingClientRect(), item = head.getBoundingClientRect()
          node.scrollTop += item.top - view.top - (view.height - item.height) / 2
          head.focus({ preventScroll: true })
        }
        following.current = false
      } else {
        following.current = true
        node.scrollTop = node.scrollHeight
      }
    } else if (saved && saved.firstId !== firstId) {
      const row = saved.id && node.ownerDocument.getElementById(saved.id)
      node.scrollTop = row ? saved.scrollTop + row.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.offset
        : saved.scrollTop + node.scrollHeight - saved.height
      anchor.current = null
    } else if (lastId !== old.lastId && following.current && !matches) {
      node.scrollTop = node.scrollHeight
    }
    if (pageFailed || (!paging && !hasMore)) anchor.current = null
    previous.current = { selection, lastId }
  })

  const changeQuery = value => {
    const active = viewport.current?.ownerDocument?.activeElement
    if (!value && active?.classList.contains('bt-ui-search-clear')) active.parentElement.querySelector('input')?.focus({ preventScroll: true })
    setQuery(value)
  }
  const setFold = (kind, key) => setFolds(current => {
    const fold = current[kind]
    return { ...current, [kind]: key ? { ...fold, [key]: !(fold[key] ?? fold.open) } : { open: !fold.open } }
  })
  const reveal = (rowId, excluded) => {
    if (excluded) { setQuery(''); setRange(null) }
    setFolds(current => {
      const next = { ...current }
      for (const [kind, key] of paths.get(rowId) ?? []) next[kind] = { ...next[kind], [key]: true }
      return next
    })
    setSelection({ id: rowId })
  }
  useLayoutEffect(() => {
    if (!target) return
    setQuery(''); setRange(null)
    if (focusedId) {
      reveal(focusedId, false)
      setOpened(current => new Set([...current, focusedId]))
    } else setSelection({ id: null })
  }, [focusedId, target?.nonce])
  const renderRow = row => h(TrajectoryRow, {
    key: row.id, id: domId(id, 'row', row.id), row, selected: row.id === selected,
    open: opened.has(row.id), renderModelInput,
    toggle: () => setOpened(current => {
      const next = new Set(current)
      if (!next.delete(row.id)) next.add(row.id)
      return next
    }),
  })
  const foldPreview = rows => [...new Set(rows.map(row => row?.name).filter(Boolean))].join(', ')
  const renderFold = (kind, key, label, count, content, preview) => {
    const visible = folds[kind][key] ?? folds[kind].open
    return h('li', { key, className: 'dsb-trajectory-fold-item' },
      h(FoldHeading, { id: domId(id, 'fold', key), label, count, preview, open: visible, toggle: () => setFold(kind, key), nested: kind === 'subcall' }),
      visible ? h('ul', null, content()) : null)
  }
  const renderPart = part => {
    if (part.row) return renderRow(part.row)
    if (part.parts) {
      const count = part.count || part.parts.length
      return renderFold('call', part.key, t(count === 1 ? '{count} call' : '{count} calls', { count }), null,
        () => part.parts.map(renderPart), foldPreview(part.parts.map(item => item.row)))
    }
    const count = part.rows.length
    return renderFold('subcall', part.key, t(count === 1 ? '{count} subcall' : '{count} subcalls', { count }), null,
      () => part.rows.map(renderRow), foldPreview(part.rows))
  }
  const renderGroup = group => {
    const label = group.turn === null ? t('Between turns') : t('Turn {turn}', { turn: group.turn })
    const visible = matches ? group.rows.filter(row => matches.has(row.id)) : group.rows
    if (!visible.length) return null
    const count = t(visible.length === 1 ? '{count} event' : '{count} events', { count: visible.length })
    return matches ? h('li', { key: group.key },
      h('div', { className: 'dsb-trajectory-fold' }, h('span', null, label), h('span', { className: 'dsb-trajectory-count' }, count)),
      h('ul', null, visible.map(renderRow)))
      : renderFold('turn', group.key, label, count, () => group.parts.map(renderPart))
  }

  return h('div', { className: 'dsb-trajectory' },
    h('div', { className: 'dsb-trajectory-controls', role: 'group', 'aria-label': t('Trajectory controls') },
      h('button', { type: 'button', 'aria-pressed': duration, onClick: () => { setRange(null); setDuration(!duration) } }, t('Show duration')),
      FOLDS.map(([kind, label]) => h('button', { key: kind, type: 'button', 'aria-pressed': folds[kind].open,
        'aria-disabled': Boolean(matches), onClick: () => { if (!matches) setFold(kind) } }, t(label))),
      h(SearchInput, { value: query, onChange: changeQuery, placeholder: t('Search trajectory') })),
    rows.length ? h(TrajectoryOverview, { id, layout, matches, selected, range, setRange, reveal }) : null,
    h('div', { className: 'dsb-trajectory-paging' },
      h('button', { type: 'button', 'aria-disabled': loading || paging || (!hasMore && !pageFailed), onClick: page },
        paging ? t('Loading…') : pageFailed ? t('Retry') : t('Load earlier events')),
      pageFailed ? h('span', { role: 'alert' }, t('Couldn’t load earlier events.')) : null,
      reconnecting && !failure ? h('span', { role: 'status' }, t('Reconnecting…')) : null,
      h('button', { type: 'button', 'aria-disabled': !rows.length, onClick: () => {
        if (!rows.length) return
        setQuery(''); setRange(null); setSelection({ id: null })
      } }, t('Latest'))),
    failure ? h('div', { className: 'dsb-trajectory-message', role: 'alert' }, h('span', null, t(failure)), ' ',
      h('button', { type: 'button', onClick: () => { viewport.current.focus({ preventScroll: true }); retry() } }, t('Retry'))) : null,
    historyReloaded ? h('div', { className: 'dsb-trajectory-history', role: 'status' }, t('Conversation history was reloaded')) : null,
    h('div', { ref: viewport, className: 'dsb-trajectory-ledger', role: 'region', 'aria-label': t('Trajectory'), tabIndex: 0,
      onScroll: event => {
        const node = event.currentTarget
        following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24
        if (anchor.current && paging) captureAnchor()
      },
    },
    loading && !rows.length ? h('div', { className: 'dsb-trajectory-message', role: 'status' }, t('Loading…')) : null,
    !loading && !failure && !rows.length ? h('div', { className: 'dsb-trajectory-message' }, t('No trajectory events yet.')) : null,
    matches?.size === 0 && rows.length ? h('div', { className: 'dsb-trajectory-message', role: 'status' }, t('No matching events')) : null,
    h('ul', { className: 'dsb-trajectory-turns' }, groups.map(renderGroup))))
}
