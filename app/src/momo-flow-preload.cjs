const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame) {
  function syncWindow(action) {
    void ipcRenderer.invoke('flow:window-control', action).then(state => {
      if (state) window.dispatchEvent(new CustomEvent('toonflow:window-state', { detail: state }))
    })
  }
  window.addEventListener('resize', () => syncWindow())
  window.addEventListener('focus', () => syncWindow())
  contextBridge.exposeInMainWorld('__electrobunSendToHost', message => {
    if (message?.type === 'windowState') syncWindow()
    if (message?.type === 'windowControl') syncWindow(message.action)
  })
  const originArg = '--momo-flow-origin='
  const origin = process.argv.find(value => value.startsWith(originArg))?.slice(originArg.length)
  if (origin && location.href.split('#')[0] === origin + '/?desktop=1') {
    contextBridge.exposeInMainWorld('momoFlowAccount', {
      get: () => ipcRenderer.invoke('flow:account', 'get'),
      refresh: () => ipcRenderer.invoke('flow:account', 'refresh'),
      open: () => ipcRenderer.invoke('flow:account', 'open'),
      onChange(run) {
        if (typeof run !== 'function') return () => {}
        const handler = (_event, snapshot) => run(snapshot)
        ipcRenderer.on('flow:account-changed', handler)
        return () => ipcRenderer.removeListener('flow:account-changed', handler)
      },
    })
  }
}
