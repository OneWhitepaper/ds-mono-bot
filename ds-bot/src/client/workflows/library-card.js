import { createElement as h, useEffect } from 'react'
import { ActionCard } from '../ui/card.js'
import { PopoverMenu, useAnchoredMenu } from '../ui/popover.js'
import { CodeIcon, DotsIcon, FileIcon, GlobeIcon, MonitorIcon, PlayIcon, StackIcon, TerminalIcon } from '../icons.js'
import { useLocalText } from './copy.js'
import { visibleWorkflowSteps } from './editor.js'
import { hostText } from '../i18n.js'

const STEP_ICONS = { shell: TerminalIcon, app: MonitorIcon, browser: GlobeIcon, file: FileIcon, computer: MonitorIcon }

export function WorkflowLibraryCard({ item, target, selected, starting, detailId, onSelect }) {
  const text = useLocalText()
  const menu = useAnchoredMenu(200)
  const script = item.workflow?.kind === 'script'
  const steps = visibleWorkflowSteps(item.workflow?.steps ?? [])
  const icons = script ? [CodeIcon] : steps.slice(0, 3).map(step => STEP_ICONS[step.kind] ?? StackIcon)
  const active = item.status === 'active'
  const canEdit = target.allowed && item.editable !== false
  const canRun = target.allowed && item.runnable !== false
  const runReason = !target.allowed ? text(target.reason) : item.runnableReason ? hostText(item.runnableReason) : text('This workflow cannot run in the selected conversation.')
  const moreLabel = text('More actions')
  const select = action => {
    menu.close()
    onSelect(item.id, action)
  }
  useEffect(() => {
    if (menu.isOpen) menu.menu.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [menu.isOpen, menu.menu])
  const menuItem = (action, label, danger) => h('button', {
    key: action, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
    disabled: menu.leaving, onClick: () => select(action),
  }, text(label))

  const more = h('button', {
    ref: menu.button, type: 'button', className: 'bt-round bt-workflow-tile-more', 'aria-label': moreLabel, title: moreLabel,
    'aria-haspopup': 'menu', 'aria-expanded': menu.isOpen, onClick: menu.isOpen ? menu.close : menu.open,
  }, h(DotsIcon))
  const popover = h(PopoverMenu, { menuRef: menu.menu, place: menu.shownPlace, leaving: menu.leaving, label: item.title, className: 'bt-workflow-tile-menu' },
    menuItem('details', 'View details'),
    canEdit && active ? [menuItem('edit', 'Edit workflow'), menuItem('rename', 'Rename'), menuItem('delete', 'Delete workflow', true)] : null,
    canEdit && !active ? menuItem('restore', 'Restore workflow') : null)
  const meta = script ? text('Script workflow') : text(steps.length === 1 ? '{count} step' : '{count} steps', { count: steps.length })
  return h(ActionCard, { as: 'li', role: 'listitem', wrap: false, className: 'bt-workflow-tile', dataAttrs: { 'data-selected': selected || undefined } },
    h('div', { className: 'bt-workflow-tile-icons', 'aria-hidden': true },
      icons.map((Icon, index) => h('span', { key: index }, h(Icon)))),
    h('div', { className: 'bt-workflow-tile-main' },
      h('button', {
        type: 'button', className: 'bt-workflow-tile-title', title: item.title, 'data-workflow-id': item.id,
        'aria-expanded': selected, 'aria-controls': selected ? detailId : undefined, onClick: () => select(selected ? null : 'details'),
      }, item.title),
      h('p', { className: 'bt-workflow-tile-meta' }, meta),
      active ? h('button', {
        type: 'button', className: 'bt-soft bt-soft-sm bt-workflow-tile-run', disabled: !canRun || starting,
        title: canRun ? undefined : runReason, onClick: () => select('run'),
      }, h(PlayIcon), h('span', null, text('Run'))) : null),
    more, popover)
}
