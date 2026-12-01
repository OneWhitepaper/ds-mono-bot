export const MOMO_NAME = 'MoMo bot'
export const MOMO_AGENT_NAME = 'MoMo agent'
export const MOMO_REPO_URL = 'https://github.com/OneWhitepaper/ds-mono-bot'
export const MOMO_ACCENT = '#7162ed'
export const MOMO_MARK_VIEWBOX = '0 0 64 64'
export const MOMO_MARK_PATH = 'M12 46V27C12 15 32 15 32 29V46M32 29C32 15 52 15 52 27V46'
export const MOMO_MARK_STROKE_WIDTH = 9
export const MOMO_MARK_EYES = Object.freeze([
  Object.freeze({ cx: 22, cy: 35, r: 2.5 }),
  Object.freeze({ cx: 42, cy: 35, r: 2.5 }),
])

export function momoAgentName(name) {
  if (typeof name !== 'string' || name.trim() === '' || name === 'DSH Agent') return MOMO_AGENT_NAME
  return name
}
