import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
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

export function ContextRow({ row }) {
  const view = contextPresentation(row.source, row.content)
  const labels = { instructions: 'Instructions', catalog: 'Available capabilities', snapshot: 'Context snapshot', notice: 'Context notice', relay: 'Agent message', recall: 'Recalled context', opaque: 'Context' }
  return h('details', { className: 'dsb-context-row', 'data-context-form': view.form },
    h('summary', null,
      h('span', null, t(labels[view.form])),
      h('code', null, view.producer),
      view.summary ? h('span', { className: 'bt-note' }, view.summary) : null),
    view.sections.map((section, index) => h('section', { key: index }, h('strong', null, section.name), h('pre', null, section.text))),
    view.text ? h('pre', null, view.text) : null,
    h('details', null, h('summary', null, t('Source details')), h('pre', null, JSON.stringify(view.source, null, 2))))
}
