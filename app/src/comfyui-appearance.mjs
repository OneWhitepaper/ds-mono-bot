const COLOR = /^(?:#[\da-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch)\([\d\s,.%+/-]+\)|color\((?:srgb|srgb-linear|display-p3) [\d\s,.%+/-]+\))$/iu
const REQUIRED_COLORS = ['main', 'sidebar', 'card', 'ink', 'muted', 'line', 'accent', 'accentInk']
const HEADER_COLORS = ['header', 'headerLine', 'headerHover', 'headerActive']

export function editorAppearance(value) {
  if (value?.scheme !== 'light' && value?.scheme !== 'dark') return null
  const colors = {}
  for (const name of [...REQUIRED_COLORS, ...HEADER_COLORS]) {
    const color = value[name]
    if (color === undefined && HEADER_COLORS.includes(name)) continue
    if (typeof color !== 'string' || color.length > 100 || !COLOR.test(color)) return null
    colors[name] = color
  }
  const { headerRadius } = value
  if (headerRadius !== undefined && (!Number.isFinite(headerRadius) || headerRadius < 0 || headerRadius > 36)) return null
  return { scheme: value.scheme, ...colors, headerRadius }
}

// Runs inside the embedded ComfyUI page. Variable aliases cover the current and
// standalone frontends. Node port colors and semantic warning colors are native.
export function applyEditorAppearance(appearance, origin) {
  if (location.origin !== origin) return
  const { scheme, main, sidebar, card, ink, muted, line, accent, accentInk } = appearance
  const hover = `color-mix(in srgb, ${ink} 8%, ${card})`
  const selected = `color-mix(in srgb, ${ink} 14%, ${card})`
  const primaryHover = `color-mix(in srgb, ${accent} 90%, ${accentInk})`
  const style = document.getElementById('momo-comfyui-appearance') ?? document.createElement('style')
  style.id = 'momo-comfyui-appearance'
  if (!style.isConnected) document.head.append(style)
  const colors = new Map([
    ['background,bg-color,base-background,comfy-menu-bg,interface-panel-surface', main],
    ['secondary,secondary-background', sidebar],
    ['card,popover,comfy-menu-secondary-bg,interface-menu-surface,modal-card-background', card],
    ['foreground,fg-color,base-foreground,fg-color-secondary,input-text', ink],
    ['muted-foreground,descrip-text', muted],
    ['border,border-default,interface-stroke,comfy-input-border', line],
    ['accent,interface-panel-hover-surface,interface-button-hover-surface', hover],
    ['muted,interface-panel-selected-surface', selected],
    ['primary,primary-background,primary-bg,ring,focus-color', accent],
    ['primary-background-hover,primary-hover-bg', primaryHover],
    ['primary-foreground,primary-fg,primary-hover-fg', accentInk],
    ['input,comfy-input-bg,component-node-widget-background', hover],
    ['node,component-node-background', card],
    ['node-foreground,component-node-foreground,node-component-header', ink],
    ['node-header,node-component-header-surface', sidebar],
    ['node-border,component-node-border', line],
    ['momo-header-background', appearance.header ?? sidebar],
    ['momo-header-line', appearance.headerLine ?? line],
    ['momo-header-hover', appearance.headerHover ?? hover],
    ['momo-header-active', appearance.headerActive ?? selected],
    ['momo-header-radius', `${appearance.headerRadius ?? 10}px`],
  ])
  const declarations = [...colors].flatMap(([names, color]) => names.split(',').map(name => `--${name}: ${color} !important;`))
  style.textContent = `
    :root { color-scheme: ${scheme} !important; ${declarations.join(' ')} }
    :is(button, a):is(.bg-primary, .bg-primary-background) { color: ${accentInk} !important; }
  `

  // Set the native canvas palette in memory. The settings API writes to the
  // ComfyUI server, which may also be used by the separate Desktop application.
  const applyCanvas = (remaining) => {
    if (style.dataset.scheme !== scheme) return
    const pinia = document.getElementById('vue-app')?.__vue_app__?.config?.globalProperties?.$pinia
    const settings = pinia?._s?.get('setting')
    const key = 'Comfy.ColorPalette'
    if (settings?.settingsById?.[key] && settings.settingValues) {
      settings.settingValues[key] = scheme
    } else if (remaining > 0) {
      setTimeout(() => applyCanvas(remaining - 1), 100)
    }
  }
  style.dataset.scheme = scheme
  applyCanvas(50)
}
