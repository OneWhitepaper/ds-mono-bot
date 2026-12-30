import { createElement as h, useState } from 'react'
import { t, language } from '../../../ds-bot/src/client/i18n.js'
import { SidebarIcon } from '../../../ds-bot/src/client/icons.js'

const menuNames = {
  en: ['File', 'Edit', 'View', 'Help'],
  zh: ['文件', '编辑', '视图', '帮助'],
  'zh-TW': ['檔案', '編輯', '檢視', '說明'],
  ja: ['ファイル', '編集', '表示', 'ヘルプ'],
  ko: ['파일', '편집', '보기', '도움말'],
  es: ['Archivo', 'Editar', 'Ver', 'Ayuda'],
  fr: ['Fichier', 'Édition', 'Affichage', 'Aide'],
  de: ['Datei', 'Bearbeiten', 'Ansicht', 'Hilfe'],
}
const menuIds = ['file', 'edit', 'view', 'help']

export function DesktopTitlebar({ sidebarOpen, sidebarDisabled, onToggleSidebar, onError, children }) {
  const [active, setActive] = useState(null)
  const names = menuNames[language()] ?? menuNames.en
  const sidebarLabel = t(sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar')
  const openMenu = async (id, button) => {
    const rect = button.getBoundingClientRect()
    setActive(id)
    try {
      await globalThis.dsBotApp.applicationMenu(id, { x: rect.left, y: rect.bottom })
    } catch (error) {
      onError?.(error, 'application-menu')
    } finally {
      setActive(null)
    }
  }
  return h('header', { className: 'dsb-titlebar' },
    h('button', {
      type: 'button', className: 'bt-icon-btn dsb-titlebar-sidebar', title: sidebarLabel,
      'aria-label': sidebarLabel, 'aria-expanded': sidebarOpen, disabled: sidebarDisabled,
      onClick: onToggleSidebar,
    }, h(SidebarIcon)),
    children,
    h('nav', { className: 'dsb-titlebar-menus', role: 'menubar', 'aria-label': names.join(', ') },
      menuIds.map((id, index) => h('button', {
        key: id, type: 'button', role: 'menuitem', className: 'dsb-titlebar-menu',
        'aria-haspopup': 'menu', 'aria-expanded': active === id,
        onMouseDown: event => event.preventDefault(),
        onClick: event => { void openMenu(id, event.currentTarget) },
        onKeyDown: event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            void openMenu(id, event.currentTarget)
          } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault()
            const next = (index + (event.key === 'ArrowRight' ? 1 : menuIds.length - 1)) % menuIds.length
            event.currentTarget.parentElement.children[next].focus()
          }
        },
      }, names[index]))))
}
