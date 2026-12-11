import { createElement as h, useEffect, useId } from 'react'
import { BlocksIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ConnectorIcon, FileIcon, MemoryIcon, PlusIcon, PuzzleIcon } from './icons.js'
import { PopoverMenu, useAnchoredMenu } from './ui/popover.js'

const MARKS = { skill: MemoryIcon, mcp: ConnectorIcon, pack: BlocksIcon, plugin: PuzzleIcon }

export function CapabilityPageHeader({ title, description, tools }) {
  return h('header', { className: 'bt-cap-page-head' },
    h('div', null, h('h1', null, title), description ? h('p', null, description) : null),
    tools ? h('div', { className: 'bt-cap-page-tools' }, tools) : null)
}

export function CapabilityAddMenu({ label, options, disabled }) {
  const menu = useAnchoredMenu(180)
  useEffect(() => {
    if (menu.isOpen) menu.menu.current?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [menu.isOpen, menu.menu])
  return h('div', { className: 'bt-cap-page-add-menu' },
    h('button', { type: 'button', ref: menu.button, className: 'bt-soft bt-cap-page-add', disabled,
      'aria-haspopup': 'menu', 'aria-expanded': menu.isOpen, onClick: menu.isOpen ? menu.close : menu.open },
    h(PlusIcon), h('span', null, label), h(ChevronDownIcon)),
    h(PopoverMenu, { menuRef: menu.menu, place: menu.shownPlace, leaving: menu.leaving, label },
      options.map(({ action, label: optionLabel, disabled: unavailable }) => h('button', { key: optionLabel, type: 'button',
        role: 'menuitem', disabled: menu.leaving || unavailable, onClick: () => {
          menu.close()
          menu.button.current?.focus()
          action()
        },
      }, optionLabel))))
}

export function CapabilityPageItem({ item, description, status, checked, onClick }) {
  const statusId = useId()
  return h('button', { type: 'button', className: 'bt-cap-page-item', 'data-capability-id': item.id,
    'aria-label': item.name, 'aria-describedby': status ? statusId : undefined, onClick },
    h('span', { className: 'bt-cap-page-mark' }, h(MARKS[item.kind] ?? FileIcon)),
    h('span', { className: 'bt-cap-page-copy' },
      h('strong', { title: item.name }, item.name),
      description ? h('small', { title: description }, description) : null),
    h('span', { className: 'bt-cap-page-status', title: status || undefined },
      status ? h('span', { id: statusId, className: checked ? 'bt-cap-page-visually-hidden' : undefined }, status) : null,
      checked ? h(CheckIcon) : !status ? h(ChevronRightIcon) : null))
}
