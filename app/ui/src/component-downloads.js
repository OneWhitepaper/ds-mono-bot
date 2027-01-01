import { createElement as h, Fragment, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { FlowMark } from './momo-flow-mark.js'
import { flowText } from './momo-flow-copy.js'

import { label, bytes, states, names, errorText, DownloadProgress } from './component-progress.js'
import { useComponents } from './component-status.js'
export { downloadsLabel } from './component-progress.js'

function ComponentRow({ item, command, readOnly, failure }) {
  const [confirm, setConfirm] = useState(false)
  const [visible, leaving] = useLinger(confirm, 160)
  const { id, version, availableVersion, available, disk, size, state, canUpdate } = item
  const run = action => command(id, action)
  const button = (action, title) => h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => run(action),
  }, title)
  const details = [version ? label('Installed') + ' ' + version : t('Not installed')]
  if (availableVersion) details.push(label('Latest') + ' ' + availableVersion)
  if (size && (!version || canUpdate)) details.push(bytes(size))
  if (disk) details.push(label('On disk') + ' ' + bytes(disk))
  return h('section', { className: 'dsb-component-row' },
    h('div', { className: 'dsb-component-name' },
      id === 'momo-flow' ? h(FlowMark) : h('img', { src: new URL('./sayhand-icon.png', import.meta.url).href, alt: '' }),
      h('strong', null, names[id])),
    h('div', { className: 'bt-note' }, available ? details.join(' · ') : label('Unsupported platform')),
    h(DownloadProgress, { item, command, readOnly }),
    available && !states[state] && h('div', { className: 'dsb-component-actions' },
      !version && !item.error && button('install', t('Install')),
      canUpdate && button('update', label('Update')),
      version && button('repair', label('Repair')),
      version && button('open', t('Open folder')),
      version && h('button', { type: 'button', disabled: readOnly, className: 'bt-soft bt-soft-sm bt-danger',
        onClick: () => setConfirm(true) }, flowText('Uninstall'))),
    !item.error && (failure === id || item.checkError) && h(StatusAlert, { error: errorText(failure === id ? 'storage' : item.checkError) }),
    visible && h(Dialog, {
      title: label('Uninstall component?'), label: names[id], leaving, portal: true, focusTrap: true, size: 'sm',
      onClose: () => setConfirm(false),
      footer: h(Fragment, null,
        h('button', { type: 'button', className: 'bt-soft', onClick: () => setConfirm(false) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-soft bt-danger', disabled: leaving || readOnly,
          onClick: () => { setConfirm(false); void run('uninstall') } }, flowText('Uninstall'))),
    }, h('p', { className: 'bt-note' }, names[id] + ' · ' + label('Projects and settings will stay on this device.'))))
}

export function DownloadsPage({ readOnly }) {
  const { items, command, checking, failure } = useComponents(true)
  return h('div', { className: 'dsb-components' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: checking,
      onClick: () => command(null, 'check') }, checking ? t('Checking…') : t('Check for updates')),
    failure === 'all' && h(StatusAlert, { error: errorText('network') }),
    ...Object.values(items).map(item => h(ComponentRow, { key: item.id, item, command, readOnly, failure })))
}
