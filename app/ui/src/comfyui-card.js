import { createElement as h, Fragment } from 'react'
import { ChevronRightIcon } from '../../../ds-bot/src/client/icons.js'
import { StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyText as text } from './comfyui-copy.js'

export const COMFYUI_PLUGIN_ID = 'momo-comfyui-local'
export const COMFYUI_DESCRIPTION = 'Local image generation and ComfyUI workflows.'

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

export function ComfyPluginRow({ plugin, installed, readOnly, onOpen }) {
  const { data, failure, busy, error, request, refresh } = plugin
  const enabled = data?.enabled === true
  return h(Fragment, null,
    h('div', { className: 'bt-cap-page-item dsb-comfy-plugin-row', 'data-plugin-bundle': COMFYUI_PLUGIN_ID },
      h('span', { className: 'bt-cap-page-mark', 'aria-hidden': true }, h(ComfyMark)),
      h('span', { className: 'bt-cap-page-copy' }, h('strong', null, 'ComfyUI'), h('small', null, text(COMFYUI_DESCRIPTION))),
      failure && !data ? h(ComfyButton, { label: 'Retry', onClick: () => void refresh() })
        : enabled ? h(ComfyButton, { label: 'Open', icon: h(ChevronRightIcon), onClick: onOpen })
          : h(ComfyButton, { label: busy === 'enable' ? 'Installing' : 'Install', disabled: busy || readOnly || !data,
            onClick: () => void request('enable', {}, onOpen),
          })),
    !installed ? h(StatusAlert, { error: error || (!data ? failure : '') }) : null)
}
