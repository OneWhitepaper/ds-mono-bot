import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon } from '../../../ds-bot/src/client/icons.js'
import { maskSecrets } from '../../../ds-bot/src/shared/secret-mask.js'

const FORMS = new Set(['instructions', 'catalog', 'snapshot', 'notice', 'relay', 'recall'])
const PRIVATE_KEY = /(?:api.?key|token|secret|password|authorization|cookie)/i
const cleanText = value => maskSecrets(String(value ?? '').slice(0, 32768))

function safeValue(value, depth = 0, seen = new Set()) {
  if (typeof value === 'string') return cleanText(value)
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return '…'
  seen.add(value)
  const result = Array.isArray(value)
    ? value.slice(0, 80).map(item => safeValue(item, depth + 1, seen))
    : Object.fromEntries(Object.entries(value).slice(0, 80).map(([key, item]) => [key, PRIVATE_KEY.test(key) ? '[redacted]' : safeValue(item, depth + 1, seen)]))
  seen.delete(value)
  return result
}

// The public source form describes semantics. Unknown or malformed producers retain
// their opaque body so new runtime producers stay inspectable without UI assumptions.
export function contextPresentation(source, content) {
  const data = source && typeof source === 'object' && !Array.isArray(source) ? source : {}
  const form = FORMS.has(data.form) ? data.form : 'opaque'
  const body = (Array.isArray(content) ? content : []).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  const sections = form === 'snapshot' && Array.isArray(data.sections)
    ? data.sections.filter(section => section && typeof section.name === 'string' && typeof section.text === 'string').slice(0, 80).map(section => ({ name: cleanText(section.name), text: cleanText(section.text) }))
    : []
  return {
    producer: cleanText(typeof data.kind === 'string' ? data.kind : 'unknown'),
    form,
    summary: form === 'notice' && typeof data.summary === 'string' ? cleanText(data.summary) : '',
    sections,
    source: safeValue(data),
    text: cleanText(body),
  }
}

export function ContextRow({ row, compact = false }) {
  const view = contextPresentation(row.source, row.content)
  const labels = { instructions: 'Instructions', catalog: 'Available capabilities', snapshot: 'Context snapshot', notice: 'Context notice', relay: 'Agent message', recall: 'Recalled context', opaque: 'Context' }
  return h('details', { className: 'dsb-context-row', 'data-context-form': view.form, 'data-context-compact': compact ? '' : undefined },
    h('summary', null,
      compact ? h('span', { className: 'dsb-context-icon', 'aria-hidden': true }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
        h('path', { d: 'M5 3.5h7l3 3V17H5zM12 3.5V7h3M8 10h4M8 13h4' }))) : null,
      h('span', null, t(compact ? view.producer === 'system-prompt' ? 'System prompt' : 'Context injection' : labels[view.form])),
      compact && view.producer !== 'system-prompt' ? h('span', { className: 'dsb-context-sep', 'aria-hidden': true }, '·') : null,
      !compact || view.producer !== 'system-prompt' ? h('code', null, view.producer) : null,
      view.summary ? h('span', { className: 'bt-note' }, view.summary) : null,
      compact ? h('span', { className: 'dsb-context-chevron', 'aria-hidden': true }, h(ChevronRightIcon)) : null),
    view.sections.map((section, index) => h('section', { key: index }, h('strong', null, section.name), h('pre', null, section.text))),
    view.text ? h('pre', null, view.text) : null,
    h('details', null, h('summary', null, t('Source details')), h('pre', null, JSON.stringify(view.source, null, 2))))
}
