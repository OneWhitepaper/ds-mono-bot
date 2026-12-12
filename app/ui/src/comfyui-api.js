import { hostText } from '../../../ds-bot/src/client/i18n.js'
import { comfyText as text } from './comfyui-copy.js'

export const comfyErrorText = message => {
  if (!message) return ''
  const translated = text(message)
  return translated === message ? hostText(message) : translated
}

export async function comfyRequest(action, params = {}, signal) {
  let response
  try {
    response = await fetch('api/momo-comfyui', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...params }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(text('Could not reach the ComfyUI plugin.'), { cause: error })
  }
  const reply = await response.json().catch(() => null)
  if (!response.ok || !reply || reply.error) {
    const message = typeof reply?.error === 'string' ? reply.error : reply?.error?.message
    throw new Error(message ? comfyErrorText(message) : text('ComfyUI plugin is unavailable.'))
  }
  return reply.data
}
