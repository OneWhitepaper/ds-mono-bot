export function applicationMenus({ text, close, reload, quit, platform }) {
  return {
    file: {
      role: 'fileMenu', submenu: [
        { label: text.menuClose, accelerator: 'CommandOrControl+W', click: (_item, window) => close(window) },
        ...(platform === 'darwin' ? [] : [{ type: 'separator' }, { label: text.quit, click: quit }]),
      ],
    },
    edit: { role: 'editMenu' },
    view: {
      role: 'viewMenu', submenu: [
        { label: text.menuReload, accelerator: 'CommandOrControl+R', click: (_item, window) => reload(window) },
        { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    help: { role: 'help', submenu: [{ role: 'about' }] },
  }
}

export function popupApplicationMenu({ Menu, window, menus, id, rect }) {
  if (!Object.hasOwn(menus, id) || !Number.isFinite(rect?.x) || !Number.isFinite(rect?.y)) {
    throw new Error('Invalid application menu.')
  }
  const [width, height] = window.getContentSize()
  const zoom = window.webContents.getZoomFactor()
  const x = Math.max(0, Math.min(width, Math.round(rect.x * zoom)))
  const y = Math.max(0, Math.min(height, Math.round(rect.y * zoom)))
  const menu = Menu.buildFromTemplate([menus[id]]).items[0].submenu
  return new Promise(resolve => { menu.popup({ window, x, y, callback: resolve }) })
}
