const microphone = 'microphone'

function isAppUrl(value, origin) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && url.origin === origin && !url.username && !url.password
  } catch { return false }
}

export function installMediaPermissions({ storage, appOrigin, windowContents, systemPreferences, platform, geolocationDisabled, requestCamera }) {
  const mac = platform === 'darwin'
  let pending
  let cameraPending = false

  const trustedFrame = (contents, details) => {
    const origin = appOrigin()
    if (typeof origin !== 'string' || !contents || contents !== windowContents() || contents.isDestroyed()
      || details?.isMainFrame !== true || !isAppUrl(details.requestingUrl, origin)) return null
    const frame = contents.mainFrame
    return frame?.url === details.requestingUrl ? frame : null
  }
  const accessStatus = kind => {
    try { return systemPreferences.getMediaAccessStatus(kind) } catch { return 'unknown' }
  }

  // A one-time grant is valid only for the requesting frame while its panel is visible.
  async function cameraAccess(stillActive) {
    if (!requestCamera || cameraPending) return false
    cameraPending = true
    try {
      const status = mac ? accessStatus('camera') : 'granted'
      if (status !== 'granted' && status !== 'not-determined') return false
      if (await requestCamera() !== true || !stillActive()) return false
      if (status === 'granted') return true
      return await systemPreferences.askForMediaAccess('camera') === true && stillActive()
    } catch { return false }
    finally { cameraPending = false }
  }

  storage.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (permission === 'display-capture') return false
    if (permission !== 'media') {
      // Electron's defaults for the session's other permissions.
      return permission !== 'deprecated-sync-clipboard-read' && !(geolocationDisabled && permission === 'geolocation')
    }
    const origin = appOrigin()
    return Boolean(trustedFrame(contents, details) && details.mediaType === 'audio'
      && isAppUrl(requestingOrigin, origin)
      && (details.securityOrigin === undefined || isAppUrl(details.securityOrigin, origin))
      && (details.embeddingOrigin === undefined || isAppUrl(details.embeddingOrigin, origin))
      && (!mac || accessStatus(microphone) === 'granted'))
  })

  storage.setPermissionRequestHandler((contents, permission, reply, details) => {
    if (permission === 'display-capture') { reply(false); return }
    if (permission !== 'media') { reply(!(geolocationDisabled && permission === 'geolocation')); return }
    const frame = trustedFrame(contents, details)
    const origin = appOrigin()
    if (!frame || !Array.isArray(details.mediaTypes) || details.mediaTypes.length !== 1
      || !isAppUrl(details.securityOrigin, origin)
      || (details.embeddingOrigin !== undefined && !isAppUrl(details.embeddingOrigin, origin))) {
      reply(false)
      return
    }
    const stillActive = () => trustedFrame(contents, details) === frame && appOrigin() === origin
    if (details.mediaTypes[0] === 'video') {
      void cameraAccess(stillActive).then(reply)
      return
    }
    if (details.mediaTypes[0] !== 'audio') { reply(false); return }
    const status = mac ? accessStatus(microphone) : 'granted'
    if (status === 'granted') { reply(true); return }
    if (status !== 'not-determined') { reply(false); return }

    // Device enumeration checks never ask the system. Only a validated capture request may prompt.
    if (!pending) {
      try {
        pending = Promise.resolve(systemPreferences.askForMediaAccess(microphone)).catch(() => false)
          .finally(() => { pending = undefined })
      } catch { reply(false); return }
    }
    void pending.then(granted => {
      reply(granted === true && stillActive())
    })
  })
}
