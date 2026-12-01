// Writes the generated blocks of the start page in src/start from the plugin's client modules
// in ../ds-bot (read only, as scripts/icon.mjs does):
// - start.css, between /* tokens */ markers: the desktop MoMo theme's light and dark colors.
// - start.css, between /* springs */ markers: motion.js's springs as linear() curves.
// - ../page-card.css, between the same two markers: fallback colors for pages without a team
//   theme, and springs for every card. The team window's cards inherit its saved appearance.
// - start.html and local WebP layers: the same complete cat used in the desktop interface.
// Usage: node scripts/start-assets.mjs [--check]   (--check exits 1 when a block is stale and
// writes nothing)
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { themeCss } from '../../ds-bot/src/client/themes.js'
import { MOMO_CAT } from '../../ds-bot/src/client/momo-cat.js'
import { MOMO_CAT_ART } from '../../ds-bot/src/client/momo-cat-art.js'
import { MOMO_DESKTOP_THEME, MOMO_SECONDARY_INK } from '../src/desktop-theme.mjs'

const client = new URL('../../ds-bot/src/client/', import.meta.url)
const page = new URL('../src/start/', import.meta.url)

const THEME_TOKENS = ['--bt-main', '--bt-card', '--bt-ink', '--bt-ink-2', '--bt-line', '--bt-line-2', '--bt-hover', '--bt-accent', '--bt-accent-ink']
// The status colors are the same in both modes; the plugin's base sheet defines them.
const BASE_TOKENS = ['--bt-green', '--bt-danger']
const SPRINGS = ['shape', 'tap', 'pop', 'stretch', 'list']
// The layer of the team window's card (preload.cjs).
const CARD_SCOPE = '.dsb-card-layer'
const CARD_FALLBACK_SCOPE = `body:not([data-bt-theme]) ${CARD_SCOPE}`
const catImages = [
  ['momo-cat-body.webp', MOMO_CAT_ART.body],
  ['momo-cat-tail.webp', MOMO_CAT_ART.tail.image],
  ...MOMO_CAT_ART.eyes.map((eye, index) => [`momo-cat-eye-${index}.webp`, eye.image]),
]

function mascot() {
  let artwork = MOMO_CAT.artwork.replaceAll('%MASK%', 'momo-start-')
  for (const [name, source] of catImages) artwork = artwork.replaceAll(source, name)
  return [
    '<!-- Generated from the shared MoMo cat by scripts/start-assets.mjs; do not edit. -->',
    `<svg class="momo-start-cat" viewBox="0 0 100 100" width="112" height="112" aria-hidden="true">${artwork}</svg>`,
  ]
}

function mascotMotion() {
  const css = readFileSync(new URL('styles.js', client), 'utf8')
  return [
    '/* Generated from ds-bot/src/client/styles.js by scripts/start-assets.mjs; do not edit. */',
    ...['bt-tail-sway', 'bt-blink-idle'].map(name => {
      const line = css.split(/\r?\n/u).find(value => value.startsWith(`@keyframes ${name}{`))
      if (!line) throw new Error(`styles.js no longer defines ${name}`)
      return line
    }),
  ]
}

const rules = css => [...css.matchAll(/\{([^}]*)\}/gu)].map(([, body]) => new Map(body.split(';').filter(Boolean).map(item => item.split(/:(.*)/su).slice(0, 2))))
// The start page carries no skin variables, so a surface color that the app writes as
// `var(--bt-skin-main, #fcfcfc)` is copied at its theme fallback here.
const themeFallback = value => {
  const wrapped = /^var\(\s*--[\w-]+\s*,\s*([\s\S]+)\)$/u.exec(value)
  return wrapped === null ? value : wrapped[1].trim()
}
function pick(vars, names, from) {
  return names.map((name) => {
    if (!vars.has(name)) throw new Error(`${from} no longer sets ${name}`)
    return `${name}:${themeFallback(vars.get(name))}`
  }).join(';')
}

function tokens(scope = ':root') {
  const [light, dark] = rules(themeCss(MOMO_DESKTOP_THEME))
  for (const mode of [light, dark]) mode.set('--bt-ink-2', MOMO_SECONDARY_INK)
  const base = readFileSync(new URL('styles.js', client), 'utf8').match(/^body\{(--bt-[^}]*)\}$/mu)
  if (!base) throw new Error('styles.js: the base body rule was not found')
  const { light: { accent: ink }, dark: { accent: inkDark } } = MOMO_DESKTOP_THEME
  return [
    '/* Generated from src/desktop-theme.mjs and the plugin theme helpers by scripts/start-assets.mjs; do not edit. */',
    `${scope}{color-scheme:light dark;${pick(light, THEME_TOKENS, 'themeCss')};--bt-ink-deepseek:${ink};${pick(rules(`{${base[1]}}`)[0], BASE_TOKENS, 'styles.js')}}`,
    `@media (prefers-color-scheme:dark){${scope}{${pick(dark, THEME_TOKENS, 'themeCss')};--bt-ink-deepseek:${inkDark}}}`,
  ]
}

// motion.js imports React for its hooks; its springs are plain arithmetic, so the module runs
// here with the React names stubbed out and its own modules imported from their files.
async function motion() {
  const source = readFileSync(new URL('motion.js', client), 'utf8')
  const imports = source.match(/^import .*$/gmu) ?? []
  const react = imports.map(line => line.match(/^import \{([^}]*)\} from 'react'\r?$/u)).filter(Boolean)
  const others = imports.filter(line => !/from 'react'\r?$/u.test(line))
  if (react.length !== 1 || !others.every(line => / from '\.\/[\w-]+\.js'\r?$/u.test(line))) {
    throw new Error('motion.js: expected one import from react and the rest from ./ modules')
  }
  let code = source.replace(react[0][0], `const {${react[0][1].replaceAll(' as ', ': ')}} = {}`)
  for (const line of others) code = code.replace(line, line.replace(/'\.\/([\w-]+\.js)'/u, (_, file) => `'${new URL(file, client).href}'`))
  return import(`data:text/javascript,${encodeURIComponent(code)}`)
}

async function springs(scope = ':root') {
  const curves = await motion()
  return [
    '/* Generated from ds-bot/src/client/motion.js by scripts/start-assets.mjs; do not edit. */',
    `${scope} {`,
    ...SPRINGS.flatMap((name) => {
      const curve = curves[`SPRING_${name.toUpperCase()}`]
      if (!curve) throw new Error(`motion.js no longer exports SPRING_${name.toUpperCase()}`)
      return [`  --spring-${name}: ${curve.easing};`, `  --spring-${name}-ms: ${curve.duration}ms;`]
    }),
    '}',
  ]
}

// Replaces what lies between the two markers; a block of lines takes the file's own line ends,
// which git may have turned into CRLF on checkout.
function between(text, open, close, block) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const body = Array.isArray(block) ? `${eol}${block.join(eol)}${eol}` : block
  const a = text.indexOf(open)
  const b = text.indexOf(close, a + open.length)
  if (a < 0 || b < 0) throw new Error(`markers ${open} ${close} not found`)
  return `${text.slice(0, a + open.length)}${body}${text.slice(b)}`
}

const files = {
  'start.html': async html => between(html, '<!-- mascot -->', '<!-- /mascot -->', mascot()),
  'start.css': async css => between(between(between(css, '/* tokens */', '/* /tokens */', tokens()), '/* springs */', '/* /springs */', await springs()), '/* mascot motion */', '/* /mascot motion */', mascotMotion()),
  '../page-card.css': async css => between(between(css, '/* tokens */', '/* /tokens */', tokens(CARD_FALLBACK_SCOPE)), '/* springs */', '/* /springs */', await springs(CARD_SCOPE)),
}
const check = process.argv.includes('--check')
const stale = []
for (const [name, generate] of Object.entries(files)) {
  const file = new URL(name, page)
  const text = readFileSync(file, 'utf8')
  const next = await generate(text)
  if (next === text) continue
  stale.push(name)
  if (!check) writeFileSync(file, next)
}
for (const [name, source] of catImages) {
  const file = new URL(name, page)
  const encoded = /^data:image\/webp;base64,([A-Za-z0-9+/=]+)$/u.exec(source)
  if (!encoded) throw new Error(`MoMo cat layer ${name} is not a WebP image`)
  const image = Buffer.from(encoded[1], 'base64')
  if (existsSync(file) && image.equals(readFileSync(file))) continue
  stale.push(name)
  if (!check) writeFileSync(file, image)
}
if (check && stale.length) {
  console.error(`start page: stale generated blocks in ${stale.join(', ')}; run node scripts/start-assets.mjs`)
  process.exit(1)
}
console.log(check ? 'start page: generated blocks are current' : stale.length ? `start page: wrote ${stale.join(', ')}` : 'start page: nothing to write')
