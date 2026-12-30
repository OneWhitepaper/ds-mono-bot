// Technical DSH identifiers stay compatible while MoMo owns its shell and install identity.
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const PRODUCT_NAME = 'MoMo bot'
export const APP_ID = 'io.github.onewhitepaper.momobot'
export const SOURCE_APP_ID = `${APP_ID}.source`
export const APPLE_TEAM_ID = '7H3BA9HTRK'
export const COMPUTER_USE_BUNDLE_ID = 'io.github.onewhitepaper.momocomputeruse'
export const ARTIFACT_PREFIX = 'MoMo-Bot'
export const LEGACY_PRODUCT_NAMES = ['DS Bot', 'DeepSeek Bot']
export const LEGACY_ENGINE = 'deepseek-bot-engine'

/** CLI flags that keep throwaway Electron runs off the macOS login keychain. */
export const mockKeychainArgs = (platform = process.platform) => (platform === 'darwin' ? ['--use-mock-keychain'] : [])

/** Read only the old app's location metadata; its shell, cookies and app identity stay separate. */
export function legacyLocations(appData, { read = readFileSync } = {}) {
  if (typeof appData !== 'string') return undefined
  for (const name of LEGACY_PRODUCT_NAMES) {
    try {
      const saved = JSON.parse(read(join(appData, name, 'locations.json'), 'utf8'))
      if (typeof saved.dataDir !== 'string' || !isAbsolute(saved.dataDir)) continue
      if (saved.workspace !== undefined && (typeof saved.workspace !== 'string' || !isAbsolute(saved.workspace))) continue
      return { dataDir: saved.dataDir, workspace: saved.workspace }
    } catch { /* an absent or invalid old location does not prevent a new MoMo installation */ }
  }
  return undefined
}

/** MoMo never takes over another product's shell directory or keychain identity. */
export function configureIdentity(app, { env = process.env, platform = process.platform, mkdir = mkdirSync } = {}) {
  const explicit = env.DS_BOT_SHELL_DATA
  const userData = explicit || app.getPath('userData')
  mkdir(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
  // Real account acceptance needs native encryption while keeping disposable data folders.
  if (platform === 'darwin' && !app.isPackaged && Boolean(explicit) && env.DS_BOT_NATIVE_KEYCHAIN !== '1') {
    if (!app.commandLine?.hasSwitch?.('use-mock-keychain')) app.commandLine?.appendSwitch('use-mock-keychain')
  }
  if (platform === 'win32') app.setAppUserModelId(app.isPackaged ? APP_ID : SOURCE_APP_ID)
  app.setName(PRODUCT_NAME)
  return { userData, legacy: false }
}
