import { createElement as h, Fragment, useState } from 'react'
import { ChevronRightIcon, DotsIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { FLOW_ID, FLOW_NAME } from './momo-flow.js'
import { FLOW_DESCRIPTION, flowError, flowText } from './momo-flow-copy.js'
import { FlowMark } from './momo-flow-mark.js'
import { DownloadProgress, useComponents } from './component-status.js'
export { FlowMark } from './momo-flow-mark.js'

function FlowManagement({ plugin }) {
  const menu = useAnchoredMenu(192)
  const [confirming, setConfirming] = useState(false)
  const [showConfirm, leaving] = useLinger(confirming, 160)
  const cancel = () => setConfirming(false)
  const running = plugin.enabled && (plugin.state === 'running' || plugin.state === 'starting' || plugin.error === 'view')
  const label = FLOW_NAME + ' · ' + t('More')
  return h(Fragment, null,
    h('button', {
      ref: menu.button, type: 'button', className: 'bt-icon-btn', 'aria-label': label,
      'aria-haspopup': 'menu', 'aria-expanded': menu.isOpen, disabled: plugin.busy,
      onClick: menu.isOpen ? menu.close : menu.open,
    }, h(DotsIcon)),
    h(PopoverMenu, { place: menu.shownPlace, leaving: menu.leaving, menuRef: menu.menu, label },
      running ? h('button', { type: 'button', role: 'menuitem', onClick: () => {
        menu.close()
        void plugin.request('stop')
      } }, t('Stop')) : null,
      plugin.enabled ? h('button', { type: 'button', role: 'menuitem', onClick: () => {
        menu.close()
        void plugin.request('disable')
      } }, t('Disable')) : null,
      plugin.enabled ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      h('button', { type: 'button', role: 'menuitem', className: 'bt-danger', onClick: () => {
        menu.close()
        setConfirming(true)
      } }, flowText('Uninstall'))),
    showConfirm ? h(Dialog, {
      title: flowText('Uninstall MoMo Flow?'), label: flowText('Uninstall MoMo Flow?'),
      onClose: cancel, focusTrap: true, leaving, portal: true, size: 'sm',
      footer: h(Fragment, null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: cancel }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: leaving || plugin.busy,
          onClick: () => { cancel(); void plugin.request('uninstall') } }, flowText('Uninstall'))),
    }, h('p', { className: 'bt-note dsb-flow-confirm' }, flowText('MoMo Flow will stop. Your projects and settings will stay on this device.'))) : null)
}

export function FlowPluginRow({ plugin, readOnly, onOpen }) {
  const { items, command } = useComponents(true)
  const item = items[FLOW_ID]
  const { installed, enabled, busy, state, error, request } = plugin
  const description = [flowText(FLOW_DESCRIPTION), installed ? item?.version : item?.availableVersion,
    !installed && item?.size && (item.size / 1048576).toFixed(1) + ' MiB', installed && !enabled && t('Disabled')].filter(Boolean).join(' · ')
  const install = () => void request(error === 'connection' ? 'status' : 'install')
  return h('div', { 'data-plugin-bundle': FLOW_ID },
    h('div', { className: 'bt-cap-page-item' },
      h('span', { className: 'bt-cap-page-mark', 'aria-hidden': true }, h(FlowMark)),
      h('span', { className: 'bt-cap-page-copy' }, h('strong', null, FLOW_NAME), h('small', { title: description }, description)),
      enabled
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: busy, onClick: onOpen },
          h(ChevronRightIcon), t('Open'))
        : installed ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly,
          onClick: () => void request('enable') }, t('Enable'))
        : item && item.state !== 'idle' ? null
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: install },
          state === 'installing' ? t('Installing…') : error ? t('Retry') : t('Install')),
      installed && !readOnly ? h(FlowManagement, { plugin }) : null),
    h(DownloadProgress, { item, command, readOnly }),
    error && (!item || item.state === 'idle') ? h(StatusAlert, { error: flowError(error) }) : null)
}
