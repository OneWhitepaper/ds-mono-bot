// Builds desktop icons from the supplied cat artwork and mobile icons from the shared mark.
// Usage: npm run icon. It runs itself again inside Electron to render the PNGs.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MOMO_ACCENT, MOMO_MARK_PATH, MOMO_MARK_EYES, MOMO_MARK_STROKE_WIDTH } from '../../ds-bot/src/shared/brand.js'
import { mockKeychainArgs } from '../src/legacy.mjs'

const here = fileURLToPath(import.meta.url)
const assets = join(dirname(here), '..', 'assets')
const catSource = join(dirname(here), 'assets', 'momo-cat-source.png')
const uiCat = join(dirname(here), '..', 'src', 'start', 'momo-cat-ui.png')
const ICO_SIZES = [16, 20, 24, 32, 36, 40, 48, 64, 72, 96, 128, 256]
// The Linux hicolor set: 1024x1024 is not a registered hicolor directory, so a single large
// PNG installs as an unresolvable icon. electron-builder copies these into hicolor/<size>x<size>/apps/.
const HICOLOR_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512]
// The tray icon is small: the sizes a notification area shows, and one plain png for Linux.
const TRAY_ICO_SIZES = [16, 20, 24, 32]
const TRAY_PNG_SIZE = 24
const TRAY_TEMPLATE_SIZES = [16, 32]
const CAT_UI_SIZE = 256
const PLATFORM_CROP = [57, 60, 1140, 1140]
const UI_CROP = [88, 94, 1074, 1074]
const CAT_SIZES = [...new Set([...ICO_SIZES, ...HICOLOR_SIZES, ...TRAY_ICO_SIZES, TRAY_PNG_SIZE])]
// Preserve the supplied padding for the Dock; trim it for the menu tiles and UI.
const CAT_JOBS = [
  { key: 'dock', size: 1024 },
  { key: 'ui', size: CAT_UI_SIZE, crop: UI_CROP },
  ...CAT_SIZES.map(size => ({ key: size, size, crop: PLATFORM_CROP })),
]

function mark(ink) {
  return `<g fill="${ink}"><path d="${MOMO_MARK_PATH}" fill="none" stroke="${ink}" stroke-width="${MOMO_MARK_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>${MOMO_MARK_EYES.map(({cx,cy,r}) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`).join('')}</g>`
}

// macOS tints the opacity mask to match its menu bar. Ears, eyes and smile stay readable at 16px.
function trayTemplateSvg(size) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><path fill-rule="evenodd" d="M7 34V14Q7 7 13 10L24 20Q32 17 40 20L51 10Q57 7 57 14V34C57 48 47 55 32 55S7 48 7 34Z M17 35a3.8 4.5 0 1 0 7.6 0a3.8 4.5 0 1 0-7.6 0Z M39.4 35a3.8 4.5 0 1 0 7.6 0a3.8 4.5 0 1 0-7.6 0Z M27 39a2 2 0 0 0-2.4 3.2Q32 49 39.4 42.2A2 2 0 1 0 37 39Q32 44 27 39Z"/></svg>`
}

function mobileSvg(body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 64 64">${body}</svg>`
}

// PNG entries in an .ico file, which Windows reads since Vista.
function icoFile(images) {
  const head = Buffer.alloc(6 + 16 * images.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = head.length
  images.forEach(({ size, png }, index) => {
    const at = 6 + 16 * index
    head.writeUInt8(size >= 256 ? 0 : size, at)
    head.writeUInt8(size >= 256 ? 0 : size, at + 1)
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(png.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += png.length
  })
  return Buffer.concat([head, ...images.map(image => image.png)])
}

async function renderInElectron() {
  const { BrowserWindow } = await import('electron')
  const page = new BrowserWindow({ show: false })
  const catPng = readFileSync(catSource).toString('base64')
  const mobileBackground = '<rect width="64" height="64" fill="#f4f2fc"/>'
  const svgSources = [
    ...TRAY_TEMPLATE_SIZES.map(size => trayTemplateSvg(size)),
    mobileSvg(mobileBackground + mark(MOMO_ACCENT)),
    mobileSvg(mark(MOMO_ACCENT)),
    mobileSvg(mark('#000000')),
    // Keep the mobile background's exact SVG dimensions from the original generator.
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#f4f2fc"/></svg>',
  ]
  const draw = async (source, jobs, svgs) => {
    const load = async (url) => {
      const image = new Image()
      image.src = url
      await image.decode()
      return image
    }
    const render = (image, size, crop = [0, 0, image.width, image.height]) => {
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const context = canvas.getContext('2d')
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, ...crop, 0, 0, size, size)
      return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
    }
    const sourceCat = await load(`data:image/png;base64,${source}`)
    const raster = jobs.map(({ size, crop }) => render(sourceCat, size, crop))
    const vector = await Promise.all(svgs.map(async (svg) => {
      const image = await load(`data:image/svg+xml,${encodeURIComponent(svg)}`)
      return render(image, image.width)
    }))
    return [raster, vector]
  }
  try {
    await page.loadURL('data:text/html,<!doctype html><title>icon</title>')
    const [raster, vector] = await page.webContents.executeJavaScript(`(${draw.toString()})(${JSON.stringify(catPng)},${JSON.stringify(CAT_JOBS)},${JSON.stringify(svgSources)})`)
    const cat = new Map(CAT_JOBS.map(({ key }, index) => [key, Buffer.from(raster[index], 'base64')]))
    return { cat, vectors: vector.map(data => Buffer.from(data, 'base64')) }
  } finally {
    page.destroy()
  }
}

if (process.versions.electron) {
  // Not awaited at the top: Electron is ready only after the main module has run.
  const { app } = await import('electron')
  if (process.platform === 'darwin' && !app.commandLine.hasSwitch('use-mock-keychain')) {
    app.commandLine.appendSwitch('use-mock-keychain')
  }
  app.whenReady().then(renderInElectron).then(({ cat, vectors }) => {
    const [trayTemplate, trayTemplateRetina, mobileIcon, mobileMark, monochrome, mobileBackground] = vectors
    const ico = sizes => icoFile(sizes.map(size => ({ size, png: cat.get(size) })))
    writeFileSync(join(assets, 'icon.png'), cat.get('dock'))
    writeFileSync(join(assets, 'icon.ico'), ico(ICO_SIZES))
    writeFileSync(uiCat, cat.get('ui'))
    writeFileSync(join(assets, 'tray.ico'), ico(TRAY_ICO_SIZES))
    writeFileSync(join(assets, 'tray.png'), cat.get(TRAY_PNG_SIZE))
    writeFileSync(join(assets, 'trayTemplate.png'), trayTemplate)
    writeFileSync(join(assets, 'trayTemplate@2x.png'), trayTemplateRetina)
    mkdirSync(join(assets, 'icons'), { recursive: true })
    for (const size of HICOLOR_SIZES) {
      writeFileSync(join(assets, 'icons', `${size}x${size}.png`), cat.get(size))
    }
    const mobile = join(assets, '..', '..', 'mobile', 'assets')
    mkdirSync(mobile, { recursive: true })
    for (const name of ['icon.png', 'favicon.png']) writeFileSync(join(mobile, name), mobileIcon)
    for (const name of ['splash-icon.png', 'android-icon-foreground.png']) writeFileSync(join(mobile, name), mobileMark)
    writeFileSync(join(mobile, 'android-icon-monochrome.png'), monochrome)
    writeFileSync(join(mobile, 'android-icon-background.png'), mobileBackground)
    const eyePaths = MOMO_MARK_EYES.map(({cx,cy,r}) => `M${cx},${cy-r}a${r},${r} 0,1,0 0,${r*2}a${r},${r} 0,1,0 0,${-r*2}`).join(' ')
    writeFileSync(join(mobile, '..', 'plugins', 'android-native', 'ic_dsbot_notification.xml'), `<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="24dp" android:height="24dp" android:viewportWidth="64" android:viewportHeight="64"><path android:pathData="${MOMO_MARK_PATH}" android:fillColor="#00000000" android:strokeColor="#FFFFFFFF" android:strokeWidth="${MOMO_MARK_STROKE_WIDTH}" android:strokeLineCap="round" android:strokeLineJoin="round"/><path android:pathData="${eyePaths}" android:fillColor="#FFFFFFFF"/></vector>\n`)

    app.exit(0)
  }).catch((error) => {
    console.error(error)
    app.exit(1)
  })
} else {
  mkdirSync(assets, { recursive: true })
  // A terminal inside an Electron-based editor may set ELECTRON_RUN_AS_NODE, which would keep Electron plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
  const electron = createRequire(import.meta.url)('electron')
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-icon-'))
  let status
  try {
    status = spawnSync(electron, [here, ...mockKeychainArgs(), `--user-data-dir=${work}`], { stdio: 'inherit', env }).status
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  }
  if (status !== 0) process.exit(status ?? 1)
  console.log('icon: wrote the desktop app, UI, menu and tray icons, and the mobile marks')
}
