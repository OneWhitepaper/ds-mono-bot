import { createElement as h, Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { dateLocale } from '../../../ds-bot/src/client/i18n.js'
import { CalendarIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, DownloadIcon, FileIcon, FolderIcon, ImageIcon, PeopleIcon, PlusIcon, RefreshIcon } from '../../../ds-bot/src/client/icons.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { ActionCard } from '../../../ds-bot/src/client/ui/card.js'
import { Choice, EmptyState, SearchInput, SelectMenu, SettingSection, StatusAlert, SwitchRow } from '../../../ds-bot/src/client/ui/controls.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { FilePreview } from './file-preview.js'
import { decodeBase64ToBytes } from './image-cache.js'
import { libraryText } from './library-copy.js'
import { libraryArtifactFilters, libraryArtifactSource, libraryFolderLabel, libraryGrantGroups, libraryPreview, mergeLibraryRows } from './library-page-model.js'
import { ArtifactThumbnail, createArtifactThumbnails } from './library-thumbnail.js'

const TABS = [['artifacts', 'Artifacts'], ['shared', 'Shared resources']]
const ARTIFACT_VIEWS = [['list', 'List'], ['cards', 'Cards']]
const ARTIFACT_VIEW_KEY = 'momo.library.artifact-view'
const GROUP_LABELS = { workspace: 'Agent projects', bot: 'Bots', room: 'Group chats' }
const SOURCE_LABELS = { agent: 'Agent', bot: 'Bot', room: 'Group chat' }
const EMPTY_ROWS = []
const EMPTY_FOLDER_VIEW = { directory: '', query: '', revision: 0 }
const EMPTY_BROWSE = { views: {}, selection: null, lastFolderId: null }
const EMPTY_ARTIFACT_FILTERS = { from: '', until: '', archive: '' }

function artifactRequest(row) {
  if (!row) return undefined
  const { id, source: { sessionId, seq, roomSeq } } = row
  return { id, source: { sessionId, seq, roomSeq } }
}

const rowKey = (row, type) => type === 'shared' ? row.path : JSON.stringify(artifactRequest(row))

function Button({ children, icon, primary = false, className = '', ...props }) {
  return h('button', { type: 'button', className: `${primary ? 'bt-send' : 'bt-soft bt-soft-sm'} ${className}`, ...props },
    icon ? h(icon) : null, children)
}

function useLibraryData(endpoint, input, active, refresh) {
  const [state, setState] = useState(null)
  const key = active && endpoint ? JSON.stringify([endpoint, input, refresh]) : null
  useEffect(() => {
    if (key === null) return undefined
    const controller = new AbortController()
    const [method, params] = JSON.parse(key)
    void call(method, params, controller.signal).then(data => {
      if (!controller.signal.aborted) setState({ key, data, error: '' })
    }).catch(error => {
      if (!controller.signal.aborted) setState({ key, data: null, error: error.message })
    })
    return () => controller.abort()
  }, [key])
  return state?.key === key ? state : { data: null, error: '', waiting: key !== null }
}

function useLibraryRows(endpoint, input, active, refresh, identity) {
  const [state, setState] = useState(null)
  const key = active ? JSON.stringify([endpoint, input, refresh]) : null
  const runRef = useRef(null)
  useEffect(() => {
    if (key === null) return undefined
    const [method, params] = JSON.parse(key)
    let controller = null
    let timer = null
    const load = async (cursor = null) => {
      if (controller) return
      clearTimeout(timer)
      const request = new AbortController()
      controller = request
      if (cursor !== null) setState(previous => previous?.key === key ? { ...previous, pending: true, error: '' } : previous)
      let loading = false
      try {
        const result = await call(method, { ...params, ...(cursor !== null ? { cursor } : {}) }, request.signal)
        if (request.signal.aborted) return
        loading = result?.loading === true
        const next = { key, entries: result?.entries ?? EMPTY_ROWS, nextCursor: result?.nextCursor, loading, incomplete: result?.incomplete === true }
        setState(previous => cursor !== null && previous?.key === key
          ? { ...next, entries: mergeLibraryRows(previous.entries, next.entries, identity) }
          : next)
      } catch (error) {
        if (request.signal.aborted) return
        setState(previous => ({
          ...(cursor !== null && previous?.key === key ? previous : { key, entries: EMPTY_ROWS }),
          error: error.message, pending: false, loading: false,
        }))
      } finally {
        controller = null
        if (loading && !request.signal.aborted) timer = setTimeout(() => { void load() }, 950)
      }
    }
    const start = setTimeout(() => { void load() }, 120)
    runRef.current = load
    return () => {
      clearTimeout(start)
      clearTimeout(timer)
      controller?.abort()
      runRef.current = null
    }
  }, [key, identity])
  const result = state?.key === key ? state : { entries: EMPTY_ROWS, pending: key !== null }
  return {
    ...result,
    loadMore: () => {
      if (result.nextCursor != null && !result.loading) void runRef.current?.(result.nextCursor)
    },
  }
}

function Breadcrumbs({ directory, rootName, navigate }) {
  const parts = directory ? directory.split('/') : []
  return h('nav', { className: 'dsb-library-crumbs', 'aria-label': libraryText('Folder path') },
    [rootName || libraryText('Library folder'), ...parts].map((part, index) => {
      const target = parts.slice(0, index).join('/')
      return h(Fragment, { key: target },
        index > 0 ? h(ChevronRightIcon, { 'aria-hidden': true }) : null,
        index === parts.length ? h('span', { 'aria-current': 'page' }, part)
          : h(Button, { onClick: () => navigate(target) }, part))
    }))
}

function FolderRow({ row, selected, onClick }) {
  const folder = row.kind === 'folder'
  const Icon = folder ? FolderIcon : row.kind === 'image' ? ImageIcon : FileIcon
  const details = [folder || row.path === row.name ? '' : row.path,
    typeof row.size === 'number' ? fileSizeText(row.size) : ''].filter(Boolean)
  return h('li', null, h('button', {
    type: 'button', className: 'dsb-library-row', 'aria-pressed': folder ? undefined : selected,
    onClick, title: row.name,
  }, h(Icon),
  h('span', { className: 'dsb-library-row-text' },
    h('strong', null, row.name),
    details.length ? h('span', null, details.join(' · ')) : null),
  folder ? h(ChevronRightIcon) : null))
}

function ArtifactSource({ source, onOpenSource }) {
  const kind = libraryText(SOURCE_LABELS[source?.kind] ?? 'Conversation')
  const names = libraryArtifactSource(source).join(' · ')
  const content = h(Fragment, null,
    h('span', { className: 'dsb-library-source-kind' }, kind),
    names ? h('span', { className: 'dsb-library-source-name' }, names) : null)
  return source && onOpenSource ? h('button', {
    type: 'button', className: 'dsb-library-artifact-source',
    'aria-label': libraryText('Open source: {name}', { name: names || kind }), title: names || kind,
    onClick: () => onOpenSource(source),
  }, content, h(ChevronRightIcon))
    : h('div', { className: 'dsb-library-artifact-source', title: names || kind }, content)
}

function ArtifactRow({ row, request, thumbnails, cards, selected, select, onOpenSource, formatDate }) {
  const date = new Date(row.at || NaN)
  const content = h(Fragment, null,
    h('button', {
      type: 'button', className: 'dsb-library-artifact-file',
      'aria-pressed': selected, 'aria-label': row.name, onClick: select, title: row.name,
    }, h(ArtifactThumbnail, { row, request, thumbnails }),
    h('strong', null, row.name)),
    h(ArtifactSource, { source: row.source, onOpenSource }),
    h('div', { className: 'dsb-library-artifact-meta' },
      Number.isNaN(date.getTime()) ? null : h('time', { dateTime: date.toISOString() }, formatDate.format(date)),
      row.source?.archived ? h('span', null, libraryText('Archived')) : null,
      row.available === false ? h('span', null, libraryText('File unavailable')) : null))
  return cards ? h(ActionCard, {
    as: 'li', role: 'listitem', wrap: false, className: 'dsb-library-artifact-card',
    dataAttrs: { 'data-selected': selected || undefined },
  }, content) : h('li', { className: 'dsb-library-artifact-row', 'data-selected': selected || undefined }, content)
}

function LibraryRows({ result, type, view, selected, navigate, select, empty, reload, onOpenSource, thumbnails }) {
  const shared = type === 'shared'
  const locale = dateLocale()
  const formatDate = useMemo(() => new Intl.DateTimeFormat(locale, {
    dateStyle: 'short', timeStyle: 'short',
  }), [locale])
  const cards = view === 'cards'
  return h(Fragment, null,
    h(StatusAlert, { error: result.error, notice: result.loading
      ? libraryText('Looking for earlier artifacts…')
      : result.incomplete ? libraryText('Some results could not be loaded.') : '' }),
    result.error || result.incomplete ? h(Button, { onClick: reload }, libraryText('Retry')) : null,
    result.entries.length
      ? h('div', { className: shared ? undefined : 'dsb-library-artifact-results' },
        !shared && !cards ? h('div', { className: 'dsb-library-artifact-head', 'aria-hidden': true },
          h('span', null, libraryText('Artifact name')), h('span', null, libraryText('Source')), h('span', null, libraryText('Date'))) : null,
        h('ul', {
          className: 'dsb-library-rows', 'data-view': shared ? undefined : view,
          'aria-label': libraryText(shared ? 'Files' : 'Artifacts'),
        },
        result.entries.map((row) => {
          const key = rowKey(row, type)
          return shared
            ? h(FolderRow, { key, row, selected: selected === key, onClick: () => row.kind === 'folder' ? navigate(row.path) : select(row) })
            : h(ArtifactRow, { key, row, request: key, thumbnails, cards, selected: selected === key, select: () => select(key), onOpenSource, formatDate })
        })))
      : result.pending ? h(EmptyState, null, h('span', { role: 'status' }, libraryText('Loading…')))
        : result.loading || result.error || result.incomplete ? null : h(EmptyState, null, empty),
    result.nextCursor != null && !result.loading ? h(Button, { onClick: result.loadMore, disabled: result.pending }, libraryText('Load more')) : null)
}

function SharedFolderPanel({ folder, label, view, open, active, refresh, selected, sessionId, busy, onView, onSelect, onManage }) {
  const bodyId = useId()
  const listActive = active && open && folder.available
  const query = view.query.trim()
  const result = useLibraryRows('library-list-files', {
    folderId: folder.id, directory: view.directory, query, ...(sessionId ? { sessionId } : {}),
  }, listActive, [refresh, view.revision], 'path')
  const navigate = directory => onView({ directory, query: '' }, true)
  const reload = () => onView({ revision: view.revision + 1 }, false)
  const refreshLabel = libraryText('Refresh {name}', { name: label })
  const manageLabel = libraryText('Manage library access for {name}', { name: label })
  return h(ActionCard, {
    className: 'dsb-library-folder-panel', wrap: false, ariaLabel: label,
    dataAttrs: { 'data-folder-id': folder.id },
    header: h('div', { className: 'dsb-library-folder-header' },
      h('button', {
        className: 'dsb-library-folder-toggle', type: 'button', 'aria-expanded': open, 'aria-controls': bodyId,
        'aria-label': label, title: folder.path ?? label, onClick: () => onView({ open: !open }, open),
      }, h(ChevronDownIcon, { 'aria-hidden': true }), h(FolderIcon, { 'aria-hidden': true }),
      h('span', { className: 'dsb-library-folder-title' },
        h('strong', null, folder.path ? folder.name : label),
        folder.path ? h('span', null, folder.path) : null,
        !folder.available && !open ? h('span', null, libraryText('This library folder is unavailable.')) : null)),
      onManage ? h(Button, {
        icon: PeopleIcon, disabled: busy, onClick: onManage, 'aria-haspopup': 'dialog',
        'aria-label': manageLabel, title: manageLabel,
      }, h('span', null, libraryText('Manage access'))) : null),
  }, h('div', { id: bodyId, className: 'dsb-library-folder-body', hidden: !open },
    open && (folder.available ? h(Fragment, null,
      view.directory ? h(Breadcrumbs, { directory: view.directory, rootName: folder.name, navigate }) : null,
      h('div', { className: 'dsb-library-tools' },
        h(SearchInput, {
          value: view.query, onChange: query => onView({ query }, true),
          placeholder: libraryText('Search files by name'), label: libraryText('Search files in {name}', { name: label }),
        }),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': refreshLabel, title: refreshLabel, onClick: reload }, h(RefreshIcon))),
      h('div', { className: 'dsb-library-folder-results' },
        h(LibraryRows, {
          result, type: 'shared', selected, select: onSelect, navigate, reload,
          empty: libraryText(query ? 'No matching files' : 'This folder is empty.'),
        }))) : h(EmptyState, null, libraryText('This library folder is unavailable.')))))
}

function ArtifactFiltersDialog({ filters, leaving, onApply, onClose }) {
  const [draft, setDraft] = useState(filters)
  const valid = libraryArtifactFilters(draft) !== null
  const update = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const title = libraryText('Date and archive')
  return h(Dialog, {
    title, label: title, leaving, onClose, as: 'form', size: 'sm', focusTrap: true, portal: true,
    onSubmit: event => { event.preventDefault(); if (valid) onApply(draft) },
    footer: [
      h(Button, { key: 'clear', disabled: !Object.values(draft).some(Boolean), onClick: () => onApply(EMPTY_ARTIFACT_FILTERS) }, libraryText('Clear filters')),
      h(Button, { key: 'apply', type: 'submit', disabled: !valid, primary: true }, libraryText('Apply')),
    ],
  }, h('div', { className: 'dsb-library-dialog-body' },
    h('div', { className: 'dsb-library-date-range' },
      h('label', null, libraryText('From date'), h('input', {
        className: 'bt-input', type: 'date', value: draft.from, max: draft.until || undefined,
        onChange: event => update('from', event.target.value),
      })),
      h('label', null, libraryText('To date'), h('input', {
        className: 'bt-input', type: 'date', value: draft.until, min: draft.from || undefined,
        onChange: event => update('until', event.target.value),
      }))),
    h(Choice, { value: draft.archive, label: libraryText('Archive status'), translate: false,
      options: [['', 'All conversations'], ['active', 'Active'], ['archived', 'Archived']].map(([id, label]) => [id, libraryText(label)]),
      pick: value => update('archive', value) }),
    !valid ? h(StatusAlert, { error: libraryText('The start date must be on or before the end date.') }) : null))
}

function FolderSelect({ folders, folder, onChange, disabled }) {
  const label = libraryText('Choose a library folder')
  return h(SelectMenu, {
    className: 'dsb-library-root-select', label, title: folder?.path ?? folder?.name ?? label,
    value: folder?.id, onChange, disabled, placeholder: label,
    options: folders.map(item => {
      const name = libraryFolderLabel(item, folders)
      return { value: item.id, label: item.available ? name : libraryText('{name} (unavailable)', { name }), title: item.path }
    }),
  })
}

function GrantSettings({ folder, roster, workspaces, busy, error, leaving, onChange, onClose, onClear }) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const members = useRef(null)
  const groups = libraryGrantGroups(workspaces, roster, folder.grants, query, category).filter(group => group.items.length)
  const setFilter = setter => value => { setter(value); if (members.current) members.current.scrollTop = 0 }
  const heading = libraryText('Manage library access')
  return h(Dialog, {
    leaving, title: heading, label: heading, onClose, focusTrap: true, portal: true,
    className: 'dsb-library-access-dialog', size: 'lg', footer: [
      h(Button, { key: 'clear', disabled: busy, onClick: onClear }, libraryText('Remove from library')),
      h(Button, { key: 'done', onClick: onClose, disabled: busy, primary: true }, libraryText('Done')),
    ],
  }, h('div', { className: 'dsb-library-access-bar' },
    h('div', { className: 'dsb-library-access-folder' },
      h(FolderIcon, { 'aria-hidden': true }),
      h('div', null, h('strong', null, folder.name), h('span', { title: folder.path }, folder.path))),
    h('p', { className: 'bt-set-hint' }, libraryText('Allow selected projects, Bots and group chats to read this folder and its subfolders through the library.')),
    h('div', { className: 'dsb-library-tools' },
      h(SearchInput, { value: query, onChange: setFilter(setQuery), placeholder: libraryText('Search projects, Bots or group chats by name') }),
      h(SelectMenu, { label: libraryText('Member type'), value: category, onChange: setFilter(setCategory), variant: 'compact',
        options: Object.entries({ '': 'All members', ...GROUP_LABELS }).map(([value, label]) => ({ value, label: libraryText(label) })) })),
    h(StatusAlert, { error })),
  h('div', { className: 'dsb-library-access-members', ref: members },
    groups.length ? groups.map(({ kind, items }) => h(SettingSection, { key: kind, title: libraryText(GROUP_LABELS[kind]) },
      items.map(item => {
        const on = folder.grants.some(grant => grant.kind === kind && grant.id === item.id)
        return h(SwitchRow, {
          key: item.id, label: item.missing ? libraryText('Unavailable ({id})', { id: item.id }) : item.name || item.id,
          on, disabled: busy || (!on && !folder.available),
          onChange: on => onChange({ kind, id: item.id }, on),
        })
      }))) : h(EmptyState, null, libraryText(query.trim() ? 'No matching members' : 'No items yet'))))
}

function SaveDialog({ artifact, folders, initialFolder, leaving, onClose, onSaved }) {
  const [folderId, setFolderId] = useState(initialFolder)
  const [directory, setDirectory] = useState('')
  const [name, setName] = useState(artifact.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const folder = folders.find(item => item.id === folderId)
  const result = useLibraryRows('library-list-files', { folderId, directory }, Boolean(folder), 0, 'path')
  const subfolders = result.entries.filter(entry => entry.kind === 'folder')
  const save = async event => {
    event?.preventDefault?.()
    if (busy || !folder || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      await call('library-save-artifact', { ...artifactRequest(artifact), folderId, directory, name: name.trim() })
      onSaved(folder, directory)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }
  return h(Dialog, {
    title: libraryText('Save a copy to the library'), leaving, onClose: busy ? null : onClose,
    onSubmit: save, as: 'form', size: 'md', focusTrap: true, portal: true,
    footer: [
      h(Button, { key: 'cancel', disabled: busy, onClick: onClose }, libraryText('Cancel')),
      h(Button, { key: 'save', type: 'submit', disabled: busy || !folder || !name.trim(), primary: true }, libraryText('Save')),
    ],
  }, h('div', { className: 'dsb-library-dialog-body' },
    h(FolderSelect, { folders, folder, disabled: busy, onChange: id => { setFolderId(id); setDirectory(''); setError('') } }),
    directory ? h(Breadcrumbs, { directory, rootName: folder?.name, navigate: busy ? () => {} : setDirectory }) : null,
    h('ul', { className: 'dsb-library-rows' },
      subfolders.map(row => h(FolderRow, { key: row.path, row, onClick: () => { if (!busy) setDirectory(row.path) } }))),
    result.pending ? h(EmptyState, null, libraryText('Loading…')) : null,
    result.nextCursor != null ? h(Button, { onClick: result.loadMore, disabled: result.pending }, libraryText('Load more')) : null,
    h(StatusAlert, { error: error || result.error }),
    h('label', { className: 'dsb-library-save-name' }, h('span', null, libraryText('File name')),
      h('input', { className: 'bt-input', value: name, required: true, disabled: busy,
        onChange: event => setName(event.target.value) }))))
}

function downloadBinary(file) {
  const bytes = decodeBase64ToBytes(file.base64)
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mime || 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

export function LibraryPage({ active, request, readOnly, roster, workspaces, pickFolders, onClose, onOpenSource }) {
  const picker = request?.mode === 'reference'
  const [tab, setTab] = useState('artifacts')
  const [artifactQuery, searchArtifacts] = useState('')
  const [ownerBrowse, setOwnerBrowse] = useState(EMPTY_BROWSE)
  const [pickerBrowse, setPickerBrowse] = useState(null)
  const [kind, setKind] = useState('')
  const [source, setSource] = useState('')
  const [artifactFilters, setArtifactFilters] = useState(EMPTY_ARTIFACT_FILTERS)
  const [artifactView, setArtifactView] = useState(() => {
    try { if (globalThis.localStorage?.getItem(ARTIFACT_VIEW_KEY) === 'cards') return 'cards' } catch { /* storage unavailable */ }
    return 'list'
  })
  const [artifactSelection, setArtifactSelection] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [visibleDialog, dialogLeaving] = useLinger(active ? dialog : null, 160)
  const [infoOverride, setInfoOverride] = useState(null)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const title = useRef(null)
  const previewPanel = useRef(null)
  const choosing = useRef(false)
  const configuring = useRef(false)
  const requestRef = useRef(null)
  requestRef.current = active ? request : null
  const type = picker ? 'shared' : tab
  const thumbnails = useMemo(() => createArtifactThumbnails(), [active, refresh])
  const sessionId = picker ? request.sessionId : undefined
  const scope = sessionId ? { sessionId } : {}
  const scopeReady = !picker || Boolean(sessionId)
  const infoRead = useLibraryData('library-info', scope, active && scopeReady, refresh)
  const folders = (infoRead.data ?? (picker ? null : infoOverride))?.folders ?? EMPTY_ROWS
  const availableFolders = folders.filter(item => item.available)
  const initiallyOpen = availableFolders.slice(0, 2)
  const browse = picker ? (pickerBrowse?.request === request ? pickerBrowse.browse : EMPTY_BROWSE) : ownerBrowse
  const isOpen = folder => browse.views[folder.id]?.open ?? initiallyOpen.includes(folder)
  const updateBrowse = update => {
    if (picker) setPickerBrowse(current => ({ request, browse: update(current?.request === request ? current.browse : EMPTY_BROWSE) }))
    else setOwnerBrowse(update)
  }
  const changeFolderView = (id, update, clearPreview) => {
    updateBrowse(current => ({
      views: { ...current.views, [id]: { ...EMPTY_FOLDER_VIEW, ...current.views[id], ...update } },
      lastFolderId: update.open === false ? current.lastFolderId : id,
      selection: clearPreview && current.selection?.folderId === id ? null : current.selection,
    }))
  }
  const selectShared = (folderId, row) => {
    setError('')
    updateBrowse(current => ({ ...current, lastFolderId: folderId, selection: { folderId, row } }))
  }
  const hasArtifactFilters = Object.values(artifactFilters).some(Boolean)
  const artifacts = useLibraryRows('library-list-artifacts', {
    query: artifactQuery.trim(), source: source || undefined, kind: kind || undefined,
    ...libraryArtifactFilters(artifactFilters),
  }, active && type === 'artifacts', refresh, 'id')
  const folderId = browse.selection?.folderId
  const folder = availableFolders.find(item => item.id === folderId)
  const row = type === 'shared'
    ? folder && isOpen(folder) ? browse.selection.row : undefined
    : artifacts.entries.find(entry => rowKey(entry, 'artifacts') === artifactSelection)
  const previewRefresh = type === 'shared' ? [refresh, browse.views[folderId]?.revision ?? 0] : refresh
  const preview = useLibraryData(type === 'shared' ? 'library-read-file' : 'library-read-artifact',
    type === 'shared' ? { folderId, path: row?.path, bytes: true, preview: true, ...scope } : artifactRequest(row),
    active && scopeReady && Boolean(row) && row.available !== false, previewRefresh)
  const file = useMemo(() => libraryPreview(preview.data), [preview.data])
  const imageReference = preview.data?.kind === 'image' && ['image/jpeg', 'image/png', 'image/webp'].includes(preview.data.mime)
  const imageCapability = useLibraryData('library-reference-capabilities', { sessionId, folderId },
    active && picker && imageReference, refresh)
  const canReference = preview.data?.kind === 'text' || imageReference && imageCapability.data?.image === true
  const referenceHint = imageReference
    ? imageCapability.waiting ? 'Checking image support…'
      : imageCapability.error ? 'Image support could not be verified. Refresh and try again.'
        : imageCapability.data?.group ? (canReference ? 'Only group members with image-capable models will receive this image.'
          : 'No current group member model can receive images from the library.')
          : canReference ? '' : 'The current model cannot receive images from the library.'
    : file && !canReference ? 'This format can be previewed here. Choose a text file or image to reference it.' : ''
  const reload = () => {
    setError('')
    setNotice('')
    setInfoOverride(null)
    setRefresh(value => value + 1)
  }
  const dismissDialog = useCallback(() => setDialog(null), [])
  const chooseArtifactView = next => {
    setArtifactView(next)
    try { globalThis.localStorage?.setItem(ARTIFACT_VIEW_KEY, next) } catch { /* storage unavailable */ }
  }
  useEffect(() => {
    if (active) title.current?.focus({ preventScroll: true })
  }, [active, request?.mode])
  useEffect(() => {
    if (!active || type !== 'shared' || !row?.path) return
    const panel = previewPanel.current
    const viewport = panel?.closest('.dsb-library')?.getBoundingClientRect()
    if (!viewport) return
    const top = panel.getBoundingClientRect().top
    if (top < viewport.top || top >= viewport.bottom - 44) panel.scrollIntoView({ block: 'start' })
  }, [active, type, folderId, row?.path])
  const configure = async (settings) => {
    if (busy || configuring.current || readOnly) return null
    configuring.current = true
    setBusy(true)
    setError('')
    try {
      const next = await call('library-configure', settings)
      setNotice('')
      setInfoOverride(next)
      setRefresh(value => value + 1)
      return next
    } catch (err) {
      setError(err.message)
      return null
    } finally {
      configuring.current = false
      setBusy(false)
    }
  }
  const choose = async () => {
    if (busy || choosing.current || readOnly) return
    choosing.current = true
    try {
      const paths = await pickFolders?.()
      if (!paths?.length) return
      const next = await configure({ paths })
      const added = next?.folders.find(item => item.available && !folders.some(previous => previous.id === item.id))
      if (added) changeFolderView(added.id, { open: true }, false)
    } catch (err) {
      setError(err.message)
    } finally {
      choosing.current = false
    }
  }
  const changeGrant = (target, grant, enabled) => {
    const grants = target.grants.filter(item => item.kind !== grant.kind || item.id !== grant.id)
    if (enabled) grants.push(grant)
    void configure({ folderId: target.id, grants })
  }
  const reference = async () => {
    if (!row || !canReference || busy || typeof request?.onReference !== 'function') return
    setBusy(true)
    setError('')
    try {
      const staged = await call('library-stage-reference', { sessionId, folderId, path: row.path, revision: preview.data.revision })
      if (requestRef.current !== request) return
      const accepted = await request.onReference({ ...staged, folderName: libraryFolderLabel(folder, folders) })
      if (accepted !== false) onClose(request)
      else if (requestRef.current === request) setError(libraryText('This conversation is no longer active.'))
    } catch (err) {
      if (requestRef.current === request) setError(libraryText(err.message))
    } finally {
      setBusy(false)
    }
  }
  const closePreview = () => {
    if (type === 'shared') updateBrowse(current => ({ ...current, selection: null }))
    else setArtifactSelection(null)
  }
  const downloadOriginal = async () => {
    setBusy(true)
    setError('')
    try {
      const raw = type === 'artifacts'
        ? await call('library-read-artifact', { ...artifactRequest(row), preview: false })
        : await call('library-read-file', { folderId, path: row.path, bytes: true, preview: false, revision: preview.data.revision })
      if (raw?.base64) downloadBinary(raw)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    dismissDialog()
    setError('')
    setNotice('')
    onClose(request)
  }
  const saveFolderId = availableFolders.find(item => item.id === ownerBrowse.lastFolderId)?.id ?? availableFolders[0]?.id
  const accessFolder = visibleDialog?.kind === 'access' ? folders.find(item => item.id === visibleDialog.folderId) : undefined
  const closeLabel = libraryText('Close library')
  return h('section', { className: 'dsb-agent-page dsb-library', hidden: !active, 'aria-label': libraryText('Library') },
    h('div', { className: 'dsb-library-inner' },
      h('header', { className: 'dsb-agent-page-title dsb-library-header' },
        h('h1', { ref: title, tabIndex: -1 }, libraryText(picker ? 'Reference from library' : 'Library')),
        h('button', { type: 'button', className: 'bt-icon-btn', title: closeLabel, 'aria-label': closeLabel, onClick: close }, h(CloseIcon))),
      picker && request.label ? h('p', { className: 'bt-set-hint dsb-library-guide' }, libraryText('This reference will be sent to {name}.', { name: request.label })) : null,
      h('div', { className: 'dsb-library-navigation' },
        picker ? null : h(Choice, { label: libraryText('Library'), value: tab, options: TABS.map(([id, label]) => [id, libraryText(label)]),
          pick: setTab, translate: false, className: 'bt-look-seg dsb-library-tabs' }),
        type === 'shared' ? h('div', { className: 'dsb-library-folder-actions' },
          picker ? null : h(Button, { icon: PlusIcon, onClick: () => { void choose() }, disabled: busy || readOnly || infoRead.waiting }, libraryText('Add library folders')),
          folders.length ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': libraryText('Refresh'),
            title: libraryText('Refresh'), disabled: busy, onClick: reload }, h(RefreshIcon)) : null) : null),
      !picker && type === 'shared' ? h('p', { className: 'bt-set-hint dsb-library-guide' },
        libraryText('Authorized conversations can consult these local files through the library. Each conversation uses its own working folder for tasks.')) : null,
      h(StatusAlert, { error: dialog?.kind !== 'access' ? error || (type === 'shared' ? infoRead.error : '') : '', notice }),
      h('div', { className: 'dsb-library-columns', 'data-shared': type === 'shared' ? '' : undefined, 'data-preview': row ? '' : undefined },
        h('div', { className: 'dsb-library-list-zone' },
          type === 'shared' ? (
            folders.length ? h('div', { className: 'dsb-library-folders' },
              folders.map(item => h(SharedFolderPanel, {
                key: item.id, folder: item, label: libraryFolderLabel(item, folders), view: browse.views[item.id] ?? EMPTY_FOLDER_VIEW,
                open: isOpen(item), active: active && scopeReady, refresh, sessionId, busy: busy || readOnly,
                selected: folderId === item.id ? row?.path : undefined,
                onView: (update, clear) => changeFolderView(item.id, update, clear),
                onSelect: next => selectShared(item.id, next),
                onManage: picker ? null : () => {
                  setError(''); setDialog({ kind: 'access', folderId: item.id })
                },
              }))) : infoRead.error ? h(Button, { onClick: reload }, libraryText('Retry'))
                : h(EmptyState, null, libraryText(infoRead.waiting ? 'Loading…' : picker
                  ? 'No shared resources are available to this conversation. Check access permissions in the library.' : 'Add local folders with resources to share.'))
          ) : h(Fragment, null,
            h('div', { className: 'dsb-library-tools' },
              h(SearchInput, { value: artifactQuery, onChange: searchArtifacts, placeholder: libraryText('Search artifacts') }),
              h(SelectMenu, { variant: 'compact', label: libraryText('Artifact type'), value: kind, onChange: setKind,
                options: [['', 'All types'], ['image', 'Images'], ['file', 'Files']].map(([value, label]) => ({ value, label: libraryText(label) })) }),
              h(SelectMenu, { variant: 'compact', label: libraryText('Artifact source'), value: source, onChange: setSource,
                options: [['', 'All sources'], ['agent', 'Agent'], ['bot', 'Bots'], ['room', 'Group chats']].map(([value, label]) => ({ value, label: libraryText(label) })) }),
              h(Button, { icon: CalendarIcon, className: 'dsb-library-filters-button', 'aria-haspopup': 'dialog',
                'data-active': hasArtifactFilters || undefined, onClick: () => setDialog({ kind: 'artifact-filters' }) }, libraryText('Date and archive')),
              h(Choice, { label: libraryText('Artifact view'), value: artifactView,
                options: ARTIFACT_VIEWS.map(([id, label]) => [id, libraryText(label)]),
                pick: chooseArtifactView, translate: false, className: 'bt-look-seg dsb-library-view-choice' }),
              h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': libraryText('Refresh'), title: libraryText('Refresh'), onClick: reload }, h(RefreshIcon))),
            h(LibraryRows, {
              result: artifacts, type, view: artifactView, selected: artifactSelection, select: setArtifactSelection, reload, onOpenSource, thumbnails,
              empty: libraryText(artifactQuery.trim() || kind || source || hasArtifactFilters ? 'No matching artifacts' : 'No delivered files or images yet.'),
            }))),
        row ? h('div', { className: 'dsb-library-preview-zone', ref: previewPanel },
          h('div', { className: 'dsb-library-preview-head' },
            h('strong', { title: row.name }, row.name),
            h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': libraryText('Close preview'), title: libraryText('Close preview'), onClick: closePreview }, h(CloseIcon))),
          type === 'artifacts' ? h('div', { className: 'dsb-library-preview-source' },
            h('span', null, libraryText('Source')), h(ArtifactSource, { source: row.source }))
            : h('div', { className: 'dsb-library-preview-path' },
                h(FolderIcon, { 'aria-hidden': true }),
                h('span', null, [libraryText('Library'), libraryFolderLabel(folder, folders), row.path].join(' / '))),
          h('div', { className: 'dsb-library-preview-body' },
            h(FilePreview, { key: type === 'shared' ? JSON.stringify([folderId, row.path]) : undefined,
              file, loading: preview.waiting, error: row.available === false ? libraryText('File unavailable') : preview.error,
              onRetry: reload })),
          h('div', { className: 'dsb-library-preview-actions' },
            picker ? h(Fragment, null,
              referenceHint ? h('p', { className: 'bt-set-hint', role: 'status' }, libraryText(referenceHint)) : null,
              h(Button, { primary: true, disabled: busy || !canReference, onClick: () => { void reference() } }, libraryText('Add to conversation'))) : null,
            !picker && (preview.data?.convertedFrom || ['spreadsheet', 'office-unavailable'].includes(preview.data?.kind)
              || type === 'shared' && preview.data?.kind === 'pdf')
              ? h(Button, { icon: DownloadIcon, disabled: busy, onClick: () => { void downloadOriginal() } }, libraryText('Download original')) : null,
            !picker && (file?.kind === 'binary' || file?.truncated) && preview.data?.base64
              ? h(Button, { icon: DownloadIcon, onClick: () => downloadBinary(preview.data) }, libraryText('Download')) : null,
            type === 'artifacts' ? h(Fragment, null,
              h(Button, { disabled: !row.source, onClick: () => onOpenSource(row.source) }, libraryText(row.source?.archived && row.source.kind === 'agent' || row.source?.rootSessionId
                || row.source?.kind === 'bot' && row.source.sessionId !== row.source.viewSessionId
                || row.source?.kind === 'room' && !row.source.messageId ? 'Open source event' : 'Go to source')),
              h(Button, { primary: true, disabled: readOnly || !availableFolders.length || !preview.data,
                onClick: () => setDialog({ kind: 'save', artifact: row, folderId: saveFolderId }) },
                libraryText('Save a copy to the library'))) : null)) : null),
      visibleDialog?.kind === 'artifact-filters' ? h(ArtifactFiltersDialog, {
        filters: artifactFilters, leaving: dialogLeaving, onClose: dismissDialog,
        onApply: next => { setArtifactFilters(next); setArtifactSelection(null); dismissDialog() },
      }) : null,
      accessFolder ? h(GrantSettings, {
        key: accessFolder.id, folder: accessFolder, roster, workspaces, busy: busy || readOnly, error, leaving: dialogLeaving,
        onChange: (grant, enabled) => changeGrant(accessFolder, grant, enabled), onClose: dismissDialog,
        onClear: async () => { if (await configure({ folderId: accessFolder.id, remove: true })) dismissDialog() },
      }) : null,
      visibleDialog?.kind === 'save' ? h(SaveDialog, {
        artifact: visibleDialog.artifact, folders: availableFolders, initialFolder: visibleDialog.folderId, leaving: dialogLeaving, onClose: dismissDialog,
        onSaved: (target, directory) => {
          changeFolderView(target.id, { open: true, directory, query: '' }, true)
          dismissDialog(); reload(); setNotice(libraryText('Copy saved to the library.'))
        },
      }) : null))
}
