import { createElement as h } from 'react'
import { mergeFileSources } from '../shared/file-sources.js'
import { t } from './i18n.js'

export function FileSources({ sources }) {
  if (!sources?.length) return null
  const entries = mergeFileSources(sources)
  if (!entries.length) return null
  return h('div', { className: 'bt-file-sources' },
    h('span', { className: 'bt-file-sources-label' }, t('Sources')),
    h('ul', { className: 'bt-file-sources-list' }, entries.map(source => {
      const library = source.kind === 'library'
      const label = library ? t('Reference library') : t('Working folder')
      const path = library ? [source.folderName, source.path].filter(Boolean).join(' / ') : source.path
      return h('li', { key: JSON.stringify(source), 'data-file-source': source.kind },
        label, path ? ' / ' : null, path ? h('bdi', null, path) : null)
    })))
}
