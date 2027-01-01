// On macOS, a packaged app running from a writable .app bundle uses the in-place self-updater
// (downloading from the signed catalog and showing a restart card). A data-move relaunch must
// leave the prepared update uninstalled.
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { desktopEntry, publicConfig, signCatalog } from '../scripts/distribution.mjs'
import { previewServer } from '../scripts/serve-distribution.mjs'
import { catalogPath } from '../src/distribution/catalog.mjs'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'
import { assertMoMoSigningChecks, buildAdHocComputerHelper, fixtureSigningVerifier } from './helpers/mac-signing.mjs'

await installHooks()

test('packaged macOS .app bundle downloads update and prompts to restart in main.mjs', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-main-darwin-self-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const buildBundle = (dir, version) => {
    const appPath = join(dir, 'MoMo bot.app')
    const macosDir = join(appPath, 'Contents', 'MacOS')
    mkdirSync(macosDir, { recursive: true })
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleIdentifier</key><string>io.github.onewhitepaper.momobot</string>',
      '  <key>CFBundleName</key><string>MoMo bot</string>',
      '  <key>CFBundleExecutable</key><string>MoMo bot</string>',
      `  <key>CFBundleShortVersionString</key><string>${version}</string>`,
      `  <key>CFBundleVersion</key><string>${version}</string>`,
      '  <key>CFBundlePackageType</key><string>APPL</string>',
      '</dict></plist>',
    ].join('\n'))
    const exe = join(macosDir, 'MoMo bot')
    writeFileSync(exe, `#!/bin/sh\necho "${version}"\n`)
    chmodSync(exe, 0o755)
    buildAdHocComputerHelper(appPath, version)
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath])
    return { appPath, exe }
  }

  const installDir = join(root, 'Applications')
  const buildDir = join(root, 'build')
  mkdirSync(installDir, { recursive: true })
  mkdirSync(buildDir, { recursive: true })
  const currentVersion = app.getVersion()
  const nextVersion = '9.9.9'
  const currentBundle = buildBundle(installDir, currentVersion)
  const nextBundle = buildBundle(buildDir, nextVersion)

  const assetName = `MoMo-Bot-${nextVersion}-mac-${process.arch}.zip`
  const zipFile = join(root, assetName)
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', nextBundle.appPath, zipFile])
  const entry = await desktopEntry(zipFile, 'darwin', process.arch, nextVersion, {
    build: 1, channel: 'stable', notes: '- Native macOS self-update (#999)', publishedAt: new Date().toISOString(),
  })
  entry.minDesktop = currentVersion
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const site = join(root, 'site')
  const artifact = join(site, entry.path)
  const catalog = join(site, catalogPath)
  mkdirSync(dirname(artifact), { recursive: true })
  mkdirSync(dirname(catalog), { recursive: true })
  renameSync(zipFile, artifact)
  writeFileSync(catalog, JSON.stringify(signCatalog([entry], privateKey)))

  const requests = []
  const server = previewServer(site, path => requests.push(path))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const origin = `http://127.0.0.1:${server.address().port}`

  // Use the preview trust anchor through the packaged app's normal distribution loader.
  const configPath = fileURLToPath(new URL('../ui/dist/distribution.json', import.meta.url))
  const config = JSON.stringify({ ...publicConfig(privateKey, origin), preview: true })
  const readFileSync = fs.readFileSync
  const signingCalls = []
  t.mock.method(fs, 'readFileSync', (path, ...args) => path === configPath ? config : readFileSync(path, ...args))
  t.mock.method(childProcess, 'execFile', fixtureSigningVerifier(childProcess.execFile, signingCalls))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  const origExecPath = process.execPath
  Object.defineProperty(process, 'execPath', { value: currentBundle.exe, configurable: true })
  t.after(() => {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true })
  })

  try {
    await startApp()
    await waitFor(() => window() !== undefined, 'open the window')
    await waitFor(() => state.tray !== undefined, 'build the tray')
    const win = window()
    hostState.release()
    await handOff()

    const winEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
    const readUpdateState = () => state.ipc.get('ds-bot:app-update-state')(winEvent)
    await waitFor(() => {
      const status = readUpdateState()
      assert.notEqual(status?.phase, 'failed', JSON.stringify(status))
      return windowCards(win).length === 1
    }, 'show the restart card')
    const card = windowCards(win)[0]
    assert.match(card.message, /9\.9\.9/u)
    assert.match(card.detail, /Native macOS self-update/u)

    const updateState = readUpdateState()
    assert.equal(updateState.phase, 'downloaded')
    assert.equal(updateState.version, nextVersion)
    assert.equal(updateState.autoInstall, true)
    assert.ok(requests.includes(catalogPath), 'download must come from the signed catalog')
    assert.ok(requests.includes(entry.path), 'the catalog artifact must be downloaded')
    assertMoMoSigningChecks(signingCalls)

    // Choose "Later" (leaving autoInstall=true armed), then perform a data move from Settings.
    // The data-move relaunch must suppress install-on-quit so the detached swap helper never
    // races with Electron's app.relaunch().
    answerCard(1, win)
    const moveDest = join(root, 'moved-data')
    state.openAnswer = { canceled: false, filePaths: [moveDest] }
    const moving = state.ipc.get('ds-bot:move-data')(winEvent)
    await waitFor(() => windowCards(win).length === 2, 'show the move confirmation card')
    answerCard(0, win)
    assert.equal(await moving, true)
    await waitFor(() => state.relaunches.length === 1, 'relaunch after data move')
    await waitFor(() => state.tray?.destroyed === true, 'quit after data move')
    assert.equal(existsSync(join(paths.userData, 'logs', 'mac-updater.log')), false, 'data-move relaunch must not spawn swap helper')
    assert.equal(execFileSync(currentBundle.exe, [], { encoding: 'utf8' }).trim(), currentVersion, 'bundle stays untouched during data-move relaunch')
  } finally {
    if (!state.tray?.destroyed) {
      app.quit()
      await waitFor(() => state.tray?.destroyed === true, 'take the tray away')
    }
  }
})
