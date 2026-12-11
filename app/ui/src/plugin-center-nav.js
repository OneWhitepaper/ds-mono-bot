import { createElement as h } from 'react'
import { BlocksIcon, FileIcon, ListCheckIcon, PlugIcon, PuzzleIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { workflowText } from '../../../ds-bot/src/client/workflows/copy.js'

const entries = [
  ['plugins', 'Plugins', PuzzleIcon],
  ['skill', 'Skills', FileIcon],
  ['mcp', 'MCP servers', PlugIcon],
  ['pack', 'Packs', BlocksIcon],
  ['workflow', 'Workflows', ListCheckIcon],
]

export function PluginCenterNav({ kind, onSelect, shortcutsRef, compact = false }) {
  return h('div', { className: compact ? 'dsb-plugin-center-nav-inline' : 'dsb-plugin-center-nav-side' },
    compact ? null : h('h2', null, t('Plugin management')),
    h('nav', { 'aria-label': t('Plugin management') }, entries.map(([id, label, Icon]) =>
      h('button', {
        key: id,
        type: 'button',
        className: 'dsb-plugin-center-category',
        'data-plugin-center-kind': id,
        'aria-current': kind === id ? 'page' : undefined,
        onClick: () => onSelect(id),
      }, compact ? null : h(Icon), id === 'workflow' ? workflowText(label) : t(label)))),
    compact ? null : h('div', { ref: shortcutsRef }))
}
