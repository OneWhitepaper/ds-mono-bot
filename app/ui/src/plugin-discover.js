import { createElement as h, Fragment, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { gitMarketIndexSource, isGitMarketIndexSourceAddress } from '@deepseek-ai/dsh-plugin-market-index/source'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { PlusIcon, PuzzleIcon } from '../../../ds-bot/src/client/icons.js'
import { ESCAPE_PRIORITY } from '../../../ds-bot/src/client/overlay-hooks.js'
import { SelectMenu } from '../../../ds-bot/src/client/select-menu.js'
import { SearchInput } from '../../../ds-bot/src/client/ui/controls.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'

const readIndexes = () => call('engine-plugin-market-list')
const button = (label, props = {}, Icon) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', ...props }, Icon ? h(Icon) : null, t(label))
const message = error => hostText(error?.message ?? String(error))

function sourceField(label, placeholder, value, change, disabled) {
  return h('label', { className: 'dsb-market-source-field' }, t(label),
    h('input', { type: 'text', className: 'bt-input', maxLength: 2048, value, disabled, autoComplete: 'off', spellCheck: false,
      'aria-label': t(label), placeholder, onChange: event => change(event.target.value) }))
}

function MarketPlugin({ plugin, url, readOnly, busy, run, localize }) {
  const [selected, setSelected] = useState('')
  const [armed, setArmed] = useState(false)
  const installed = plugin.installation.status !== 'not-installed'
  const supported = item => item.compatibility.compatible && (!installed || item.update)
  const version = plugin.versions.find(item => item.version === selected)
    ?? plugin.versions.find(item => item.version === plugin.defaultVersion && supported(item))
    ?? plugin.versions.find(supported) ?? plugin.versions[0]
  if (!version) return null
  return h('div', { className: 'dsb-market-row', 'data-market-plugin': plugin.name },
    h('div', { className: 'dsb-plug-icon', 'aria-hidden': true }, h(PuzzleIcon)),
    h('div', { className: 'dsb-plug-copy' },
      h('strong', null, localize(plugin.title) || plugin.name),
      h('span', { className: 'dsb-plug-desc' }, [plugin.name, plugin.author].filter(Boolean).join(' · ')),
      plugin.description ? h('p', { className: 'dsb-plug-desc' }, localize(plugin.description)) : null,
      installed ? h('span', { className: 'dsb-plug-desc' }, t('Installed version: {version}', { version: plugin.installation.installedVersion ?? '—' })) : null,
      armed ? h('p', { className: 'dsb-plug-desc' }, t('Only install plugins from sources you trust. Plugins can run code on this computer.')) : null),
    h('div', { className: 'dsb-agent-page-actions' },
      h(SelectMenu, {
        'aria-label': t('Plugin version'), value: version.version, disabled: busy || armed,
        options: plugin.versions.map(item => ({ value: item.version,
          label: item.compatibility.compatible ? item.version : t('{version} (incompatible)', { version: item.version }),
        })),
        onChange: value => { setSelected(value); setArmed(false) },
      }),
      armed ? button(installed ? 'Confirm update' : 'Confirm install', {
        disabled: busy || readOnly || !supported(version),
        onClick: () => { setArmed(false); void run({ url, name: plugin.name, version: version.version, confirmed: true }) },
      }) : button(installed ? 'Update' : 'Install', { disabled: busy || readOnly || !supported(version), onClick: () => setArmed(true) }),
      armed ? button('Cancel', { onClick: () => setArmed(false) }) : null))
}

// The file format and install routing belong to Harness. The renderer handles only display and user selections.
export function PluginDiscover({ readOnly, refresh, localize, canEnable, enable, onInstalled, center = false, toolbarTarget }) {
  const [source, setSource] = useState(null)
  const [url, setUrl] = useState('')
  const [address, setAddress] = useState('')
  const [indexPath, setIndexPath] = useState('')
  const [gitRef, setGitRef] = useState('')
  const [query, setQuery] = useState('')
  const [terms, setTerms] = useState('')
  const [more, setMore] = useState(null)
  const [page, setPage] = useState(null)
  const [entries, setEntries] = useState([])
  const [working, setWorking] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const [searchError, setSearchError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  const [armedIndex, setArmedIndex] = useState('')
  const [pendingBuilds, setPendingBuilds] = useState(null)
  const [addOpen, setAddOpen] = useState(false)

  useEffect(() => {
    let ignore = false
    void readIndexes().then(result => { if (!ignore) setSource(result) }, failure => { if (!ignore) setError(message(failure)) })
    return () => { ignore = true }
  }, [refresh, reload])
  const indexes = source?.indexes ?? []
  const gitSource = isGitMarketIndexSourceAddress(address)
  const indexUrl = indexes.some(index => index.url === url) ? url : indexes[0]?.url ?? ''
  const pagination = more?.url === indexUrl && more.terms === terms && more.refresh === refresh && more.reload === reload ? more : null

  useEffect(() => {
    if (!center) return undefined
    const timer = setTimeout(() => { setTerms(query.trim()); setMore(null) }, 250)
    return () => clearTimeout(timer)
  }, [center, query])

  useEffect(() => {
    if (!source?.available || !indexUrl) { setEntries([]); setPage(null); setSearching(false); setSearchError(''); return undefined }
    const controller = new AbortController()
    if (!pagination) { setEntries([]); setPage(null) }
    setSearchError('')
    setSearching(true)
    void call('engine-plugin-market-search', {
      url: indexUrl, text: terms, offset: pagination?.offset ?? 0, fetchedAt: pagination?.fetchedAt,
      refresh: refresh > 0 && pagination === null,
    }, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (pagination && result.fetchedAt !== pagination.fetchedAt) { setMore(null); return }
      setPage(result)
      setEntries(previous => pagination ? [...previous, ...result.entries] : result.entries)
    }, failure => {
      if (!controller.signal.aborted) setSearchError(message(failure))
    }).finally(() => { if (!controller.signal.aborted) setSearching(false) })
    return () => controller.abort()
  }, [source?.available, indexUrl, terms, pagination, refresh, reload])

  async function save(next, added = false) {
    if (working || readOnly) return
    setWorking(true); setError(''); setNotice(''); setPendingBuilds(null)
    try {
      const result = await call('engine-plugin-market-set-indexes', { urls: next, expected: indexes.map(index => index.url) })
      setSource(result); setArmedIndex(''); setMore(null)
      if (added) {
        setAddress(''); setIndexPath(''); setGitRef('')
        setUrl(result.indexes.at(-1)?.url ?? '')
        setAddOpen(false)
      }
    } catch (failure) {
      setError(message(failure))
      if (failure?.code === 'bot/stale') setReload(value => value + 1)
    } finally { setWorking(false) }
  }

  function addIndex(event) {
    event.preventDefault()
    let next = address.trim()
    if (!next || working || readOnly) return
    if (gitSource) {
      try { next = gitMarketIndexSource(next, indexPath.trim(), gitRef.trim()) }
      catch { setError(t('Check the Git repository address, index file path, and branch or commit.')); return }
    }
    if (indexes.some(index => index.url === next)) { setError(t('This index is already added.')); return }
    void save([...indexes.map(index => index.url), next], true)
  }

  async function run(request) {
    if (working || readOnly) return
    setWorking(true); setError(''); setNotice(''); setPendingBuilds(null)
    try {
      const res = await call('engine-plugin-market-install', request)
      if (res.application === 'applied') setNotice(t('Plugin change applied.'))
      else if (res.application === 'restart-required') setNotice(t('Restart required for this plugin change to take effect.'))
      else if (res.pendingBuilds?.length && res.buildApproval) {
        setPendingBuilds({ request: { ...request, buildApproval: res.buildApproval }, packages: res.pendingBuilds })
      } else setError(message(res.error?.diagnostic ?? res.error?.code ?? t('Could not install this plugin.')))
      setReload(value => value + 1)
      onInstalled?.()
    } catch (failure) { setError(message(failure)) }
    finally { setWorking(false) }
  }

  const addForm = readOnly ? null : h('form', { className: 'dsb-market-source-form', onSubmit: addIndex },
    sourceField('Plugin index URL', 'https://example.com/index.json', address, setAddress, working),
    gitSource ? h('div', { className: 'dsb-market-source-options' },
      sourceField('Index file in the repository (optional)', 'index.json', indexPath, setIndexPath, working),
      sourceField('Git branch or commit (optional)', t('Repository default branch'), gitRef, setGitRef, working)) : null,
    h('div', null, button('Add index', { type: 'submit', disabled: working || !address.trim() }, PlusIcon)))
  const toolbar = center && toolbarTarget && source?.available ? createPortal(h(Fragment, null,
    indexUrl ? h(SearchInput, { value: query, onChange: value => setQuery(value.slice(0, 240)), placeholder: t('Search plugins'), className: 'dsb-plugin-center-search' }) : null,
    !readOnly ? button('Add index', { className: 'bt-soft bt-soft-sm bt-with-icon dsb-plugin-center-add-index', disabled: working,
      onClick: () => { setError(''); setAddOpen(true) } }, PlusIcon) : null), toolbarTarget) : null
  const addDialog = center && addOpen ? h(Dialog, {
    title: t('Add index'), label: t('Add index'), size: 'sm', portal: true, focusTrap: true,
    escapePriority: ESCAPE_PRIORITY.MODAL_CHILD, closeOnBackdrop: !working, onClose: () => { if (!working) setAddOpen(false) },
  }, error ? h('p', { className: 'dsb-engine-error', role: 'alert' }, error) : null, addForm) : null
  return h('div', { className: 'dsb-plugin-discover', 'data-plugin-discover': '' },
    toolbar,
    addDialog,
    error && !addOpen ? h('p', { className: 'dsb-engine-error', role: 'alert' }, error) : null,
    notice ? h('p', { className: 'dsb-engine-notice', role: 'status' }, notice) : null,
    pendingBuilds && pendingBuilds.request.url === indexUrl && !readOnly ? h('section', { className: 'dsb-market-section' },
      h('p', { role: 'status' }, t('Installing {name} requires these packages to run install scripts: {packages}.', {
        name: pendingBuilds.request.name, packages: pendingBuilds.packages.join(', '),
      })),
      h('div', { className: 'dsb-agent-page-actions' },
        button('Allow scripts and install', { disabled: working, onClick: () => { void run(pendingBuilds.request) } }),
        button('Cancel', { onClick: () => setPendingBuilds(null) }))) : null,
    source === null ? (!error ? h('p', { role: 'status' }, t('Loading…')) : null)
      : !source.available ? h('section', { className: 'dsb-market-section' },
        h('p', null, t('Enable Custom plugin indexes to browse and install plugins from sources you add.')),
        canEnable ? button('Enable Custom plugin indexes', { disabled: working || readOnly, onClick: async () => {
          setWorking(true); setError('')
          try { await enable(); setReload(value => value + 1) } catch (failure) { setError(message(failure)) }
          finally { setWorking(false) }
        } }) : null)
        : h('section', { className: 'dsb-market-section' },
          h('h2', null, t('Custom plugin indexes')),
          center ? null : h('p', null, t('Add a JSON index URL or a Git repository to browse its plugins.')),
          center ? null : addForm,
          indexes.length === 0 ? h('p', { className: 'dsb-engine-empty' }, t('No plugin indexes have been added.'))
            : h('div', { className: 'dsb-market-controls' },
              h(SelectMenu, { 'aria-label': t('Plugin index'), value: indexUrl, disabled: working,
                options: indexes.map(index => ({ value: index.url, label: (page?.url === index.url && localize(page.title)) || localize(index.title) || index.url })),
                onChange: next => { setUrl(next); setMore(null); setArmedIndex(''); setPendingBuilds(null) },
              }),
              !readOnly ? (armedIndex === indexUrl ? h('div', { className: 'dsb-agent-page-actions' },
                button('Confirm removal', { disabled: working, onClick: () => void save(indexes.map(index => index.url).filter(value => value !== armedIndex)) }),
                button('Cancel', { onClick: () => setArmedIndex('') }))
                : button('Remove index', { disabled: working, onClick: () => setArmedIndex(indexUrl) })) : null,
              center ? null : h('form', { className: 'dsb-market-search-form', onSubmit: event => { event.preventDefault(); setTerms(query.trim()); setMore(null) } },
                h('input', { type: 'search', className: 'bt-input', value: query, maxLength: 240, 'aria-label': t('Search plugins'),
                  placeholder: t('Search plugins'), onChange: event => setQuery(event.target.value) }), button('Search', { type: 'submit' }))),
          searchError ? h('p', { className: 'dsb-engine-error', role: 'alert' }, searchError) : null,
          entries.map(plugin => h(MarketPlugin, { key: `${indexUrl}:${plugin.name}`, plugin, url: indexUrl, readOnly, busy: working || searching, run, localize })),
          searching ? h('p', { role: 'status' }, t('Loading…')) : null,
          indexUrl && page && !searching && !searchError && entries.length === 0 ? h('p', { className: 'dsb-engine-empty' }, t('No plugins found.')) : null,
          page?.nextOffset != null ? button('Load more', { disabled: working || searching,
            onClick: () => setMore({ url: indexUrl, terms, refresh, reload, offset: page.nextOffset, fetchedAt: page.fetchedAt }) }) : null))
}
