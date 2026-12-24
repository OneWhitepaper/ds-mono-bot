import { createElement as h, useEffect, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import { Switch } from './bot-settings.js'
import { dateLocale, t } from './i18n.js'
import { browserPairingUrl } from './phone-browser.js'
import { Choice } from './ui/controls.js'

const OFF = { server: '', on: false, status: 'off', phones: [], pairing: null }
const DEFAULT_LOCAL_PORT = '8788'
const METHODS = [['relay', 'Relay server'], ['private', 'Private tunnel'], ['tailscale', 'Tailscale Serve'], ['ssh', 'SSH tunnel']]
// The quiet zone around a QR code is part of the code: scanners need it to find the edges.
const QUIET = 4

function statusText(phone) {
  if (phone.error) return t(phone.error)
  if (!phone.on) return t('Off')
  if (phone.status === 'online') {
    if ((phone.phones ?? []).some(entry => entry.connected)) return t('Phone online')
    if (phone.privateTunnel?.active && phone.privateTunnel.mode) return t('Private tunnel ready')
    return phone.privateTunnel?.active ? t('Local relay ready') : t('Ready')
  }
  if (phone.status === 'offline') return t('Cannot reach the Server. Trying again…')
  return t('Connecting…')
}

function managedValues(tunnel) {
  return {
    servePort: String(tunnel?.servePort ?? '7443'),
    target: tunnel?.target ?? '',
    sshPort: String(tunnel?.sshPort ?? '22'),
    identityFile: tunnel?.identityFile ?? '',
    remotePort: String(tunnel?.remotePort ?? '8787'),
  }
}

function serverHost(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return t('Default')
  try { return new URL(raw).host || raw } catch { return raw }
}

function QrCode({ text }) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const size = count + QUIET * 2
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) if (qr.isDark(y, x)) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`
  }
  return h('svg', { className: 'bt-phone-qr', viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': t('Pairing QR code'), shapeRendering: 'crispEdges' },
    h('rect', { width: size, height: size }),
    h('path', { d: path }))
}

function minutesLeft(until) {
  return Math.max(0, Math.ceil((until - Date.now()) / 60_000))
}

// The phone app ships with each MoMo bot release, as the release's Android APK.
const APP_DOWNLOAD = 'https://github.com/OneWhitepaper/ds-mono-bot/releases/latest'

// Settings → Connect → Phone: the MoMo bot phone app reaches this computer through a Relay Server.
export function PhonePage({ roster, actions, Section, Row }) {
  const readOnly = Boolean(roster?.readOnly)
  const phone = roster.phone ?? OFF
  const privateTunnel = phone.privateTunnel
  const activeMode = privateTunnel?.active ? privateTunnel.mode ?? 'private' : 'relay'
  const [mode, setMode] = useState(activeMode)
  const [server, setServer] = useState(phone.server)
  const [tunnelServer, setTunnelServer] = useState(privateTunnel?.server ?? '')
  const [port, setPort] = useState(String(privateTunnel?.port ?? DEFAULT_LOCAL_PORT))
  const [managed, setManaged] = useState(() => managedValues(privateTunnel))
  const [editingServer, setEditingServer] = useState(false)
  const [wantPair, setWantPair] = useState(false)
  const wantPairRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef(null)
  const prevState = useRef({ on: phone.on, status: phone.status, error: phone.error })
  const [, tick] = useState(0)
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  useEffect(() => {
    setCopied(false)
    clearTimeout(copyTimer.current)
    if (!phone.pairing) return undefined
    const timer = setInterval(() => tick(count => count + 1), 15_000)
    return () => clearInterval(timer)
  }, [phone.pairing])
  const run = task => {
    setBusy(true)
    setError(null)
    return Promise.resolve(task)
      .then(() => true, (failure) => { setError(t(failure?.message ?? String(failure))); return false })
      .finally(() => setBusy(false))
  }
  // One-click pairing: turning on phone access from the Pair button starts pairing as soon as online.
  // Only cancel pending intent on fresh transitions (not stale pre-click error/offline state);
  // clear wantPairRef synchronously so React StrictMode double-effects never invoke phonePair twice.
  useEffect(() => {
    const prev = prevState.current
    prevState.current = { on: phone.on, status: phone.status, error: phone.error }
    if (!wantPair || !wantPairRef.current) return
    if (phone.pairing) { wantPairRef.current = false; setWantPair(false); return }
    const newlyFailed = Boolean(phone.error) && phone.error !== prev.error
    const newlyOffline = phone.status === 'offline' && prev.status !== 'offline'
    const turnedOff = !phone.on && prev.on
    if (newlyFailed || newlyOffline || turnedOff) { wantPairRef.current = false; setWantPair(false); return }
    if (phone.on && phone.status === 'online') {
      wantPairRef.current = false
      setWantPair(false)
      void run(actions.phonePair())
    }
  }, [wantPair, phone.on, phone.status, phone.pairing, phone.error])

  const editServer = () => {
    if (readOnly) return
    setMode(activeMode)
    setServer(phone.server)
    setTunnelServer(privateTunnel?.server ?? '')
    setPort(String(privateTunnel?.port ?? DEFAULT_LOCAL_PORT))
    setManaged(managedValues(privateTunnel))
    setEditingServer(!editingServer)
  }
  const tunnelAddressSelected = mode === 'private' || mode === 'ssh'
  const saved = managedValues(privateTunnel)
  const managedFields = mode === 'tailscale' ? ['servePort'] : mode === 'ssh' ? ['target', 'sshPort', 'identityFile', 'remotePort'] : []
  const serverChanged = mode !== activeMode
    || (mode === 'relay' && server.trim() !== phone.server)
    || (tunnelAddressSelected && tunnelServer.trim() !== privateTunnel?.server)
    || (mode === 'private' && port !== String(privateTunnel?.port ?? DEFAULT_LOCAL_PORT))
    || managedFields.some(key => managed[key].trim() !== saved[key])
  const saveServer = () => {
    if (readOnly || busy || !serverChanged) return
    const settings = { privateTunnel: false }
    if (mode === 'relay') settings.server = server
    else if (mode === 'private') settings.privateTunnel = { server: tunnelServer, port }
    else if (mode === 'tailscale') settings.privateTunnel = { mode, servePort: managed.servePort }
    else settings.privateTunnel = { mode, server: tunnelServer, ...Object.fromEntries(managedFields.map(key => [key, managed[key]])) }
    void run(actions.phoneSet(settings)).then((ok) => { if (ok) setEditingServer(false) })
  }
  const saveOnEnter = event => { if (event.key === 'Enter') saveServer() }
  const managedField = (key, label, options = {}) => h(Row, { key, label: t(label), hint: options.hint && t(options.hint) },
    h('input', {
      className: 'bt-input', value: managed[key], 'aria-label': t(label), spellCheck: false,
      ...(options.numeric ? { inputMode: 'numeric', maxLength: 5 } : {}),
      onChange: event => setManaged(value => ({ ...value, [key]: event.target.value })), onKeyDown: saveOnEnter,
    }))
  const startPair = () => {
    if (readOnly || busy) return
    if (phone.on && phone.status === 'online') {
      void run(actions.phonePair())
      return
    }
    wantPairRef.current = true
    setWantPair(true)
    if (!phone.on || (privateTunnel?.active && privateTunnel.mode && phone.status === 'offline')) {
      void run(actions.phoneSet({ on: true })).then((ok) => { if (!ok) { wantPairRef.current = false; setWantPair(false) } })
    }
  }
  const copyBrowserLink = (url) => {
    const task = navigator.clipboard?.writeText(url)
    if (task === undefined) {
      setError(t('Clipboard is not available'))
      return
    }
    void run(task.then(() => {
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 2_000)
    }))
  }
  const online = phone.on && phone.status === 'online'
  let browserUrl = null
  if (phone.pairing?.browserUri) {
    try { browserUrl = browserPairingUrl(phone.server, phone.pairing.browserUri) } catch { /* malformed server URL */ }
  }
  return h('div', { className: 'bt-phone' },
    h(Section, { title: t('Connection') },
      h(Row, { label: t('Phone access'), hint: statusText(phone), className: phone.error || phone.status === 'offline' ? 'bt-phone-warn' : '' },
        h(Switch, {
          on: phone.on,
          label: t('Phone access'),
          disabled: busy || readOnly,
          onChange: (on) => {
            if (readOnly) return
            if (!on) { wantPairRef.current = false; setWantPair(false) }
            void run(actions.phoneSet({ on }))
          },
        })),
      h(Row, {
        label: t(activeMode === 'relay' ? 'Server' : METHODS.find(([id]) => id === activeMode)?.[1] ?? 'Private tunnel'),
        hint: activeMode !== 'tailscale' || privateTunnel?.server ? serverHost(activeMode === 'relay' ? phone.server : privateTunnel?.server) : undefined,
        tour: 'phone-server',
      },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: editServer }, editingServer ? t('Hide') : t('Edit'))),
      editingServer && !readOnly ? [
        h(Row, { key: 'mode', label: t('Connection method') }, h(Choice, {
          label: t('Connection method'), value: mode, options: METHODS, pick: setMode, disabled: busy,
        })),
        mode === 'tailscale' ? managedField('servePort', 'Tailscale HTTPS port', {
          numeric: true, hint: 'Requires Tailscale 1.92 or later, MagicDNS, and HTTPS. The phone must be on the same tailnet.',
        }) : null,
        ...(mode === 'ssh' ? [
          managedField('target', 'SSH host', { hint: 'Enter a host or user@host with a trusted host key and key-based sign-in.' }),
          managedField('sshPort', 'SSH port', { numeric: true }),
          managedField('remotePort', 'Remote loopback port', {
            numeric: true, hint: 'The SSH server must use GatewayPorts no or clientspecified with a loopback bind.',
          }),
          managedField('identityFile', 'SSH identity file (optional)'),
        ] : []),
        tunnelAddressSelected ? h(Row, {
          key: 'tunnel', label: t('Tunnel address'), hint: t(mode === 'ssh'
            ? 'Use the WSS address of a trusted TLS proxy that forwards the remote loopback port.'
            : 'Use Tailscale Serve or a trusted TLS proxy over SSH.'),
        },
          h('input', { className: 'bt-input', value: tunnelServer, placeholder: 'wss://computer.example.ts.net/v1/link', spellCheck: false, 'aria-label': t('Tunnel address'), onChange: event => setTunnelServer(event.target.value), onKeyDown: saveOnEnter })) : null,
        h('div', { key: mode, className: 'bt-set-row bt-phone-server' },
          mode === 'private'
            ? h('label', { className: 'bt-phone-server bt-set-control' }, t('Local port'), h('input', { className: 'bt-input', value: port, inputMode: 'numeric', maxLength: 5, onChange: event => setPort(event.target.value), onKeyDown: saveOnEnter }))
            : mode === 'relay' ? h('input', { className: 'bt-input', value: server, placeholder: 'wss://relay.example.com/v1/link', spellCheck: false, 'aria-label': t('Server'), onChange: event => setServer(event.target.value), onKeyDown: saveOnEnter }) : null,
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !serverChanged, onClick: saveServer }, t('Save'))),
      ] : null),
    error ? h('div', { className: 'bt-connector-error bt-phone-error', role: 'alert' }, error) : null,
    h(Section, { title: t('Pair a phone'), tour: 'phone-pair' }, phone.pairing
      ? h('div', { className: 'bt-phone-pair' },
        h(QrCode, { text: phone.pairing.uri }),
        h('div', { className: 'bt-phone-pair-copy' },
          h('span', null, t('Scan this code with the MoMo bot app on your phone.')),
          h('span', { className: 'bt-set-hint' }, t('The code works once. It stops working in {count} min.', { count: minutesLeft(phone.pairing.expiresAt) })),
          browserUrl !== null
            ? h('div', { className: 'bt-phone-pair-actions' },
              h('a', { className: 'bt-soft bt-soft-sm', href: browserUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open in a browser')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => copyBrowserLink(browserUrl) }, copied ? t('Copied') : t('Copy browser link')))
            : null,
          browserUrl !== null ? h('span', { className: 'bt-set-hint' }, t('The browser runs the page the Server sends. Only use a Server you trust.')) : null,
          h('div', null, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => void run(actions.phonePairCancel()) }, t('Cancel')))))
      : h(Row, { key: 'qr', label: t('Show QR code') },
        wantPair
          ? [
              h('span', { key: 'wait', className: 'bt-set-hint' }, t('Waiting for connection…')),
              h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { wantPairRef.current = false; setWantPair(false) } }, t('Cancel')),
            ]
          : h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || readOnly, onClick: startPair }, online ? t('Show QR code') : t('Turn on & pair'))),
      h(Row, { key: 'app', label: t('Android beta') },
        h('a', { className: 'bt-soft bt-soft-sm', href: APP_DOWNLOAD, target: '_blank', rel: 'noopener noreferrer' }, t('Download')))),
    h(Section, { title: t('Paired devices') }, phone.phones.length === 0
      ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No phones yet')))
      : phone.phones.map(entry => h(Row, {
        key: entry.id,
        label: entry.kind === 'browser' ? t('Web browser') : entry.name || t('Phone'),
        hint: entry.connected ? t('Connected') : t('Paired on {date}', { date: new Date(entry.pairedAt).toLocaleDateString(dateLocale(), { dateStyle: 'medium' }) }),
      }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => { if (!readOnly) void run(actions.phoneRemove(entry.id)) } }, t('Remove'))))))
}
