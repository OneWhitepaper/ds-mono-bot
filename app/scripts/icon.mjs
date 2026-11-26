// Renders the original MoMo mark into desktop and mobile assets. Writes assets/icon.svg,
// assets/icon.png (1024 px), assets/icon.ico (Windows, 16 to 256 px) and the tray marks:
// assets/tray.ico (Windows), assets/tray.png (Linux), assets/trayTemplate.png with its
// @2x (macOS), and the per-size PNGs in assets/icons/, which electron-builder installs
// into hicolor/<size>x<size>/apps/ for the Linux menu and taskbar.
// Usage: npm run icon. It runs itself again inside Electron, which turns the SVG into PNGs.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MOMO_ACCENT, MOMO_MARK_PATH, MOMO_MARK_EYES, MOMO_MARK_STROKE_WIDTH } from '../../ds-bot/src/shared/brand.js'
import { mockKeychainArgs } from '../src/legacy.mjs'

const here = fileURLToPath(import.meta.url)
const assets = join(dirname(here), '..', 'assets')
const ICO_SIZES = [16, 20, 24, 32, 36, 40, 48, 64, 72, 96, 128, 256]
// The Linux hicolor set: 1024x1024 is not a registered hicolor directory, so a single large
// PNG installs as an unresolvable icon. electron-builder copies these into hicolor/<size>x<size>/apps/.
const HICOLOR_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512]
// The tray icon is small: the sizes a notification area shows, and one plain png for Linux.
const TRAY_ICO_SIZES = [16, 20, 24, 32]
const TRAY_PNG_SIZE = 24
// macOS draws a template image itself, in the colour of the menu bar: a black mark with the
// shape of the MoMo mark.
const TRAY_TEMPLATE_SIZES = [16, 32]
const WHALE_INK = MOMO_ACCENT

// A superellipse close to the system's rounded-square app tile.
function tile(size, inset) {
  const radius = (size - 2 * inset) / 2
  const center = size / 2
  const points = []
  for (let i = 0; i < 128; i += 1) {
    const angle = (i / 128) * Math.PI * 2
    const at = value => Math.sign(value) * Math.abs(value) ** 0.4
    points.push(`${(center + radius * at(Math.cos(angle))).toFixed(2)} ${(center + radius * at(Math.sin(angle))).toFixed(2)}`)
  }
  return `M${points.join('L')}Z`
}

function mark(ink) {
  return `<g fill="${ink}"><path d="${MOMO_MARK_PATH}" fill="none" stroke="${ink}" stroke-width="${MOMO_MARK_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>${MOMO_MARK_EYES.map(({cx,cy,r}) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`).join('')}</g>`
}

function iconSvg(plate, size = 1024) {
  const inset = (size * (1 - plate)) / 2
  const scale = (size - 2 * inset) * 0.86 / 64
  const offset = (size - 64 * scale) / 2
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><defs><linearGradient id="plate" x2="0" y2="1"><stop stop-color="#ffffff"/><stop offset="1" stop-color="#f0eefc"/></linearGradient></defs><path d="${tile(size,inset)}" fill="url(#plate)"/><g transform="translate(${offset} ${offset}) scale(${scale})">${mark(MOMO_ACCENT)}</g></svg>\n`
}

function traySvg(size, ink) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">${mark(ink)}</svg>\n`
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

// Inside Electron: a page draws each SVG on a canvas of its exact size, so every size is
// drawn from the vectors rather than scaled down from a large bitmap.
async function renderInElectron(jobs) {
  const { BrowserWindow } = await import('electron')
  const page = new BrowserWindow({ show: false })
  await page.loadURL('data:text/html,<!doctype html><title>icon</title>')
  const draw = async (list) => Promise.all(list.map(async ({ svg, size }) => {
    const image = new Image()
    image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    canvas.getContext('2d').drawImage(image, 0, 0, size, size)
    return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
  }))
  const pngs = await page.webContents.executeJavaScript(`(${draw.toString()})(${JSON.stringify(jobs)})`)
  page.destroy()
  return pngs.map(data => Buffer.from(data, 'base64'))
}

if (process.versions.electron) {
  const hicolor = HICOLOR_SIZES.map(size => ({ svg: iconSvg(0.92, size), size }))
  const jobs = [
    { svg: iconSvg(0.805), size: 1024 },
    ...ICO_SIZES.map(size => ({ svg: iconSvg(0.92, size), size })),
    ...TRAY_ICO_SIZES.map(size => ({ svg: traySvg(size, WHALE_INK), size })),
    { svg: traySvg(TRAY_PNG_SIZE, WHALE_INK), size: TRAY_PNG_SIZE },
    ...TRAY_TEMPLATE_SIZES.map(size => ({ svg: traySvg(size, '#000000'), size })),
    ...hicolor,
    { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 64 64"><rect width="64" height="64" fill="#f4f2fc"/>${mark(MOMO_ACCENT)}</svg>`, size: 1024 },
    { svg: traySvg(1024, MOMO_ACCENT), size: 1024 },
    { svg: traySvg(1024, '#000000'), size: 1024 },
    { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#f4f2fc"/></svg>', size: 1024 },
  ]
  // Not awaited at the top: Electron is ready only after the main module has run.
  const { app } = await import('electron')
  if (process.platform === 'darwin' && !app.commandLine.hasSwitch('use-mock-keychain')) {
    app.commandLine.appendSwitch('use-mock-keychain')
  }
  app.whenReady().then(() => renderInElectron(jobs)).then(([large, ...all]) => {
    const [mobileIcon, mobileMark, monochrome, mobileBackground] = all.slice(-4)
    const rest = all.slice(0, -4)
    const small = rest.slice(0, ICO_SIZES.length)
    const hicolorPngs = rest.slice(-HICOLOR_SIZES.length)
    const tray = rest.slice(ICO_SIZES.length, rest.length - HICOLOR_SIZES.length)
    writeFileSync(join(assets, 'icon.png'), large)
    writeFileSync(join(assets, 'icon.ico'), icoFile(ICO_SIZES.map((size, index) => ({ size, png: small[index] }))))
    writeFileSync(join(assets, 'tray.ico'), icoFile(TRAY_ICO_SIZES.map((size, index) => ({ size, png: tray[index] }))))
    writeFileSync(join(assets, 'tray.png'), tray[TRAY_ICO_SIZES.length])
    writeFileSync(join(assets, 'trayTemplate.png'), tray[TRAY_ICO_SIZES.length + 1])
    writeFileSync(join(assets, 'trayTemplate@2x.png'), tray[TRAY_ICO_SIZES.length + 2])
    mkdirSync(join(assets, 'icons'), { recursive: true })
    for (const [index, size] of HICOLOR_SIZES.entries()) {
      writeFileSync(join(assets, 'icons', `${size}x${size}.png`), hicolorPngs[index])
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
  writeFileSync(join(assets, 'icon.svg'), iconSvg(0.805))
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
  console.log('icon: wrote assets/icon.svg, assets/icon.png, assets/icon.ico, the tray marks and the per-size icons in assets/icons/')
}
