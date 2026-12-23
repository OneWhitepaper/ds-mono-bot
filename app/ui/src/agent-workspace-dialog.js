import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'
import { t, hostText } from '../../../ds-bot/src/client/i18n.js'
import { ArrowUpIcon, ChevronRightIcon, CloseIcon, FolderIcon } from '../../../ds-bot/src/client/icons.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { DialogSurface } from '../../../ds-bot/src/client/ui/dialog.js'

export function AgentWorkspaceDialog({ actions, onClose, onAdded, workspace, readOnly = false, leaving = false }) {
  const [path, setPath] = useState('')
  const [directories, setDirectories] = useState(() => workspace?.directories ?? [])
  const [info, setInfo] = useState(null)
  const [listing, setListing] = useState(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const pending = useRef(false)
  const alive = useRef(false)
  const dialog = useRef(null)
  const input = useRef(null)
  const close = () => { if (!pending.current && !leaving) onClose() }
  useEscape(close, !leaving, { priority: 1 })

  useLayoutEffect(() => {
    alive.current = true
    const previous = document.activeElement
    const box = dialog.current
    const keepFocus = event => {
      if (!pending.current && !box?.contains(event.target) && !document.querySelector?.('.dsb-card-layer:not([data-leaving])')) input.current?.focus()
    }
    document.addEventListener('focusin', keepFocus)
    input.current?.focus()
    return () => {
      alive.current = false
      document.removeEventListener('focusin', keepFocus)
      const active = document.activeElement
      if (previous?.isConnected !== false && (!active || active === document.body || box?.contains(active))) previous?.focus?.()
    }
  }, [])
  useEffect(() => {
    let current = true
    void Promise.resolve().then(() => actions.folders()).then(value => {
      if (current) setInfo(value)
    }, error => {
      if (current) { setInfo({ picker: null, folders: [] }); setProblem(hostText(error?.message ?? String(error))) }
    })
    return () => { current = false }
  }, [actions])
  useLayoutEffect(() => {
    if (!busy && !leaving && (!document.activeElement || document.activeElement === document.body)) input.current?.focus()
  }, [busy, leaving, listing])

  const run = async (task) => {
    if (pending.current || readOnly || leaving) return
    pending.current = true
    setBusy(true)
    setProblem('')
    try { await task() }
    catch (error) { if (alive.current) setProblem(hostText(error?.message ?? String(error))) }
    finally {
      pending.current = false
      if (alive.current) setBusy(false)
    }
  }
  const browse = folder => run(async () => {
    const next = await actions.folderList(folder)
    if (alive.current) setListing(next)
  })
  const pick = () => {
    if (info?.picker === 'browse') return browse(path.trim() || undefined)
    if (info?.picker !== 'native') return
    return run(async () => {
      const next = await actions.folderPick()
      if (alive.current && next) setPath(next)
    })
  }
  const addDirectory = () => {
    const folder = path.trim()
    if (!folder) return
    if (directories.includes(folder)) {
      setProblem(t('Choose each workspace folder only once.'))
      return
    }
    setDirectories([...directories, folder])
    setPath('')
    setListing(null)
    setProblem('')
    input.current?.focus()
  }
  const moveUp = index => {
    const next = [...directories]
    const [directory] = next.splice(index, 1)
    next.splice(index - 1, 0, directory)
    setDirectories(next)
    setProblem('')
  }
  const directoriesChanged = workspace && (directories.length !== workspace.directories.length
    || directories.some((directory, index) => directory !== workspace.directories[index]))
  const save = (event) => {
    event.preventDefault()
    const folder = path.trim()
    if (workspace && folder && directories.includes(folder)) {
      setProblem(t('Choose each workspace folder only once.'))
      return
    }
    if (!folder && !directoriesChanged) return
    return run(async () => {
      const result = workspace
        ? await actions.updateAgentWorkspace(workspace.id, folder ? [...directories, folder] : directories, workspace.directories)
        : await actions.addAgentWorkspace(folder)
      if (alive.current && result) onAdded(result)
    })
  }
  const trapKeys = event => {
    if (event.key === 'Enter' && isImeComposing(event)) { event.preventDefault(); return }
    if (event.key !== 'Tab') return
    const controls = [...event.currentTarget.querySelectorAll('button:not(:disabled),input:not(:disabled)')]
    const first = controls[0]
    const last = controls.at(-1)
    if (!first) { event.preventDefault(); return }
    if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
      event.preventDefault(); last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus()
    }
  }
  const disabled = busy || readOnly || leaving
  const parent = listing?.crumbs?.length > 1 ? listing.crumbs.at(-2) : null
  const entries = listing?.entries?.filter(entry => !entry.hidden) ?? []
  const choose = folder => { setPath(folder); setListing(null); setProblem(''); input.current?.focus() }
  const pickerLabel = t(info?.picker === 'browse' ? 'Browse folders…' : 'Choose a folder…')
  const title = t(workspace ? 'Edit workspace folders' : 'Add project workspace')

  return createPortal(h('div', { className: 'bt-palette-layer dsb-workspace-layer', 'data-leaving': leaving || undefined, inert: leaving || undefined },
    h('div', { className: 'bt-backdrop', onMouseDown: close }),
    h(DialogSurface, {
      as: 'form', dialogRef: dialog, className: 'bt-palette dsb-workspace-dialog',
      'aria-label': title, 'aria-busy': busy, tabIndex: -1, onSubmit: save, onKeyDown: trapKeys,
    },
    h('div', { className: 'dsb-workspace-head' },
      h('h2', null, title),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), disabled: busy || leaving, onClick: close }, h(CloseIcon))),
    h('div', { className: 'dsb-workspace-body' },
      workspace ? h('ol', { className: 'dsb-workspace-directories', 'aria-label': t('Workspace folders') },
        directories.map((directory, index) => h('li', { className: 'dsb-workspace-directory-row', key: directory },
          h('div', { className: 'dsb-workspace-folder-copy' },
            index === 0 ? h('span', null, t('Primary folder')) : null,
            h('span', { className: 'dsb-workspace-folder-path' }, directory)),
          h('button', { type: 'button', className: 'bt-icon-btn', disabled: disabled || index === 0,
            'aria-label': t('Move folder up'), title: t('Move folder up'), onClick: () => moveUp(index) }, h(ArrowUpIcon)),
          h('button', { type: 'button', className: 'bt-icon-btn', disabled: disabled || directories.length === 1,
            'aria-label': t('Remove folder'), title: t('Remove folder'), onClick: () => {
              setDirectories(directories.filter(entry => entry !== directory)); setProblem('')
            } }, h(CloseIcon))))) : null,
      h('label', { className: 'dsb-workspace-field' }, t('Folder path'),
        h('div', { className: 'dsb-workspace-path' },
          h('input', { ref: input, className: 'bt-input', value: path, disabled, spellCheck: false, 'aria-label': t('Folder path'), placeholder: t('Full path of a folder'), onChange: event => { setPath(event.target.value); setProblem('') } }),
          h('button', { type: 'button', className: 'bt-soft', disabled: disabled || !info?.picker, 'aria-label': pickerLabel, onClick: pick }, h(FolderIcon), pickerLabel),
          workspace ? h('button', { type: 'button', className: 'bt-soft', disabled: disabled || !path.trim(), onClick: addDirectory }, t('Add folder')) : null)),
      !info ? h('p', { className: 'bt-note', role: 'status' }, t('Loading…')) : null,
      listing ? h('div', { className: 'dsb-workspace-browser' },
        h('div', { className: 'dsb-workspace-here' }, listing.path),
        h('div', { className: 'dsb-workspace-folders', role: 'group', 'aria-label': t('Folders') },
          parent ? h('button', { type: 'button', className: 'dsb-workspace-folder', disabled, onClick: () => browse(parent.path) }, h(FolderIcon), t('Up one level')) : null,
          entries.map(entry => h('button', { key: entry.path, type: 'button', className: 'dsb-workspace-folder', disabled, onClick: () => browse(entry.path) }, h(FolderIcon), h('span', null, entry.name), h(ChevronRightIcon))),
          entries.length === 0 ? h('p', { className: 'bt-note' }, t('No folders inside.')) : null),
        listing.truncated ? h('p', { className: 'bt-note' }, t('Some folders are not shown.')) : null,
        h('button', { type: 'button', className: 'bt-soft', disabled, onClick: () => choose(listing.path) }, t('Use this folder'))) : null,
      !listing && info?.folders?.length ? h('div', { className: 'dsb-workspace-folders', role: 'group', 'aria-label': t('Folders') },
        info.folders.map(folder => h('button', { key: folder.path, type: 'button', className: 'dsb-workspace-folder', disabled, title: folder.path, onClick: () => choose(folder.path) }, h(FolderIcon),
          h('span', { className: 'dsb-workspace-folder-copy' }, h('span', null, folder.title), h('span', { className: 'dsb-workspace-folder-path' }, folder.path))))) : null,
      problem ? h('p', { className: 'bt-error', role: 'alert' }, problem) : null),
    h('div', { className: 'dsb-workspace-foot' },
      h('button', { type: 'button', className: 'bt-soft', disabled: busy || leaving, onClick: close }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send', disabled: disabled || (!path.trim() && !directoriesChanged) },
        workspace ? t('Save') : title)))), document.body)
}
