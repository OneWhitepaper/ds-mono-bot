import { createElement as h, Fragment } from 'react'
import { ChevronRightIcon } from '../../../ds-bot/src/client/icons.js'
import { StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyErrorText } from './comfyui-api.js'
import { comfyText as text } from './comfyui-copy.js'
import { comfyEditorInstances, prettyBytes, runtimeActive, runtimeState } from './comfyui-status.js'

export const COMFYUI_PLUGIN_ID = 'momo-comfyui-local'
export const COMFYUI_DESCRIPTION = 'Open the official ComfyUI editor and run workflows on this computer.'

export function ComfyMark({ size = 22 }) {
  const src = new URL('./comfyui-mark.svg?no-inline', import.meta.url).href
  return h('img', { className: 'dsb-comfy-mark', src, alt: '', width: size, height: size })
}

export function ComfyButton({ label, params, icon, primary = false, className = '', ...props }) {
  return h('button', {
    type: 'button',
    className: [primary ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm', icon ? 'bt-with-icon' : '', className].filter(Boolean).join(' '),
    ...props,
  }, icon, text(label, params))
}

export function ComfyPluginRow({ plugin, installed, readOnly, onOpen, onManage }) {
  const { data, failure, busy, error, request, refresh } = plugin
  const managed = data?.runtime?.managed
  const ready = comfyEditorInstances(data).length > 0
  const installing = ['install', 'installManaged', 'installManagedDefault', 'repairManaged'].includes(busy)
    || (runtimeActive.has(managed?.state) && managed.state !== 'starting')
  const resumable = managed?.partialDownload && !runtimeActive.has(managed.state) && !installing && !managed.address
    && (!managed.installed || data.enabled)
  const retryable = ['error', 'cancelled'].includes(managed?.state)
  const progress = (managed?.state === 'downloading' || resumable) && managed.totalBytes > 0
  const downloadLabel = managed?.state === 'downloading' ? 'Downloading' : 'Download progress'
  const openConnection = () => {
    const manage = () => onManage?.({ tab: 'runtime', detect: true })
    if (data?.enabled) manage()
    else void request('enable', {}, manage)
  }
  return h(Fragment, null,
    h('div', { className: 'bt-cap-page-item dsb-comfy-plugin-row', 'data-plugin-bundle': COMFYUI_PLUGIN_ID },
      h('span', { className: 'bt-cap-page-mark', 'aria-hidden': true }, h(ComfyMark)),
      h('span', { className: 'bt-cap-page-copy' }, h('strong', null, 'ComfyUI'), h('small', null, text(COMFYUI_DESCRIPTION)),
        installing || resumable ? h('span', { className: 'dsb-comfy-install-progress', role: 'status' },
          resumable ? runtimeState(retryable ? managed.state : 'paused') : runtimeActive.has(managed?.state) ? runtimeState(managed.state) : text('Installing'),
          progress ? ` · ${prettyBytes(managed.completedBytes ?? 0)} / ${prettyBytes(managed.totalBytes)}` : null,
          progress ? h('progress', { value: managed.completedBytes ?? 0, max: managed.totalBytes, 'aria-label': text(downloadLabel) }) : null) :
          data && managed?.supported === false && !ready ? h('small', null, text('Managed installation is unavailable for this platform.')) : null),
      h('div', { className: 'dsb-comfy-actions' },
        failure && !data ? h(ComfyButton, { label: 'Retry', onClick: () => void refresh() }) : null,
        ready && onOpen ? h(ComfyButton, { label: 'Open editor', icon: h(ChevronRightIcon), onClick: () => onOpen() }) : null,
        data?.enabled && !installing && onManage ? h(ComfyButton, { label: 'Manage', onClick: () => onManage() }) : null,
        !readOnly && (resumable || (!installed && !managed?.installed && !installing && managed?.supported && (!ready || retryable)))
          ? h(ComfyButton, { label: resumable ? 'Continue download' : retryable ? 'Retry download' : 'Install',
            disabled: Boolean(busy), primary: Boolean(resumable || retryable),
            onClick: () => resumable && managed.installed
              ? void request('runtime', { operation: 'repairManaged' }) : void request('install', {}),
          }) : null,
        !installed && !ready && !installing && data && !readOnly && onManage
          ? h(ComfyButton, { label: 'Connect existing ComfyUI', disabled: Boolean(busy), onClick: openConnection }) : null,
        installing && !readOnly ? h(ComfyButton, { label: 'Cancel', onClick: () => void request('runtime', { operation: 'cancel' }) }) : null)),
    h(StatusAlert, { error: error || (!data ? failure : '') || (!installing && !managed?.address ? comfyErrorText(managed?.error) : '') }))
}
