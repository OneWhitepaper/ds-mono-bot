const { ipcRenderer, webFrame } = require('electron')

function savedWorkflowPath() {
  const workflow = window.comfyAPI?.app?.app?.extensionManager?.workflow?.activeWorkflow
  if (workflow?.isTemporary !== false || workflow.isModified !== false) return null
  const path = workflow.path
  if (typeof path !== 'string' || path.length > 1000 || !path.startsWith('workflows/')) return null
  const segments = path.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..'
    || segment.length > 240 || /[\\/:<>|"*?\u0000-\u001f\u007f]|%[0-9a-f]{2}/i.test(segment))) return null
  return /\.json$/i.test(path) && !path.endsWith('/.index.json') ? path : null
}

if (process.isMainFrame) {
  // ComfyUI extensions run in the page. Only a user click can request a host action.
  document.addEventListener('click', async event => {
    if (!event.isTrusted) return
    if (event.target?.closest?.('button[data-momo-editor-account]')) {
      event.stopImmediatePropagation()
      ipcRenderer.send('ds-bot:comfy-editor-open-account')
    } else if (event.target?.closest?.('button[data-momo-editor-agent]')) {
      event.stopImmediatePropagation()
      ipcRenderer.send('ds-bot:comfy-editor-agent')
    } else if (event.target?.closest?.('button[data-momo-editor-handoff]')) {
      event.stopImmediatePropagation()
      const path = await webFrame.executeJavaScript(`(${savedWorkflowPath.toString()})()`).catch(() => null)
      ipcRenderer.send('ds-bot:comfy-editor-handoff', path ?? null)
    }
  }, true)
}
