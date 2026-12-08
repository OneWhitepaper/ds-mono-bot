import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { serviceOf } from './services.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const denied = () => Object.assign(new Error('The saved connection changed. Refresh MoMo account settings before reconnecting.'), { code: 'bot/refused' })
const refOf = provider => `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
const identity = profile => JSON.stringify({ api: profile?.api, baseURL: profile?.baseURL, apiKeyEnv: profile?.apiKeyEnv })
const PROFILE_FIELDS = new Set(['displayName', 'api', 'baseURL', 'apiKeyEnv', 'models', 'retryPolicy', 'compat'])

// Recovery is explicit: a reserved name and loopback address identify a candidate,
// never establish ownership. Its old credential stays in the credential service.
export function accountRepairs(rt, providers) {
  const backups = () => rt.state.momoAccountRouteBackups ?? {}
  const saveBackups = async next => {
    const before = rt.state.momoAccountRouteBackups
    await rt.save({ required: true, stage: () => { rt.state.momoAccountRouteBackups = next; return () => { rt.state.momoAccountRouteBackups = before } }, commit: () => { rt.state.momoAccountRouteBackups = next } })
  }
  const services = () => {
    if (rt.readOnly?.() !== undefined) throw denied()
    const settings = serviceOf(rt.ctx, 'settings'), credentials = serviceOf(rt.ctx, 'credentials')
    if (!settings || !credentials || settings.writable === false) throw denied()
    const section = settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')
    if (!section) throw denied()
    return { settings, credentials, section }
  }
  const secretOf = async (credentials, ref) => {
    const info = await credentials.describe(ref)
    if (info?.source === 'env' || info?.writable === false) throw denied()
    const found = await credentials.resolve(ref)
    return typeof found?.value === 'string' ? found.value : undefined
  }
  const localCandidate = (provider, profile) => {
    if (rt.isMoMoProvider?.(provider) || profile?.displayName !== 'MoMo Cloud' || profile.apiKeyEnv !== refOf(provider)
      || !Object.keys(profile).every(key => PROFILE_FIELDS.has(key)) || providers[profile.api] !== provider) return false
    let url
    try { url = new URL(profile.baseURL) } catch { return false }
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Boolean(url.port) && !url.username && !url.password && !url.search && !url.hash
      && ['/', '/v1', '/v1/'].includes(url.pathname)
  }
  const candidate = async (provider, section, credentials) => {
    if (!Object.values(providers).includes(provider)) return
    const profile = section.user?.providers?.[provider], effective = section.value?.providers?.[provider]
    const saved = backups()[provider]
    if (profile ? !localCandidate(provider, profile) || identity(profile) !== identity(effective) : !saved || effective) return
    const original = profile ?? saved.profile
    if (Object.entries(section.value?.providers ?? {}).some(([id, value]) => id !== provider && value?.apiKeyEnv === refOf(provider))) return
    const secret = await secretOf(credentials, refOf(provider))
    if (!secret) return
    if (saved && (profile && !isDeepStrictEqual(profile, saved.profile) || secret && digest(secret) !== saved.credentialHash)) return
    return { id: provider, name: original.displayName, endpoint: original.baseURL, modelCount: original.models?.length ?? 0 }
  }
  const view = async () => {
    const { section, credentials } = services(), candidates = []
    for (const provider of Object.values(providers)) {
      try { const item = await candidate(provider, section, credentials); if (item) candidates.push(item) } catch { /* An externally supplied credential is not repairable here. */ }
    }
    return { revision: section.revision, candidates, backups: Object.keys(backups()).map(id => ({ id })) }
  }
  const removeMarker = async provider => {
    const before = rt.state.momoAccountRoutes
    const next = { ...before }; delete next[provider]
    await rt.save({ required: true, stage: () => { rt.state.momoAccountRoutes = next; return () => { rt.state.momoAccountRoutes = before } }, commit: () => { rt.state.momoAccountRoutes = next } })
  }
  const repairOne = async (body, expected) => {
    const { settings, credentials, section } = services(), provider = body?.provider
    if (body?.revision !== section.revision || !await candidate(provider, section, credentials)) throw denied()
    let saved = backups()[provider]
    const profile = section.user?.providers?.[provider]
    const secret = await secretOf(credentials, refOf(provider))
    if (!isDeepStrictEqual(profile, expected.profile) || digest(secret) !== expected.credentialHash) throw denied()
    if (!saved) {
      const credentialRef = `${refOf(provider)}_SAVED_${randomUUID().replaceAll('-', '').toUpperCase()}`
      await credentials.set(credentialRef, secret)
      saved = { version: 1, profile, credentialRef, credentialHash: digest(secret) }
      try { await saveBackups({ ...backups(), [provider]: saved }) }
      catch (error) { await credentials.unset(credentialRef).catch(() => {}); throw error }
    }
    const latest = services().section
    const currentSecret = await secretOf(credentials, refOf(provider))
    if (latest.revision !== section.revision || !isDeepStrictEqual(latest.user?.providers?.[provider], profile)
      || (currentSecret && digest(currentSecret)) !== (secret && digest(secret))) throw denied()
    if (profile) await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', provider] }], section.revision)
    const finalSecret = await secretOf(credentials, refOf(provider))
    const after = services().section
    const referenced = Object.values(after.value?.providers ?? {}).some(value => value?.apiKeyEnv === refOf(provider))
    if (after.value?.providers?.[provider] !== undefined || after.user?.providers?.[provider] !== undefined || referenced
      || (finalSecret && digest(finalSecret)) !== (secret && digest(secret))) {
      if (profile && after.user?.providers?.[provider] === undefined && after.value?.providers?.[provider] === undefined) {
        await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', provider], value: profile }], after.revision).catch(() => {})
      }
      throw denied()
    }
    if (secret) await credentials.unset(refOf(provider))
    await removeMarker(provider)
    rt.dropCatalog()
  }
  const repair = async body => {
    const { section, credentials } = services()
    const requested = body?.providers === undefined ? [body?.provider] : body.providers
    if (body?.revision !== section.revision || !Array.isArray(requested) || requested.length === 0
      || requested.length > Object.keys(providers).length || new Set(requested).size !== requested.length
      || body?.providers !== undefined && body?.provider !== undefined) throw denied()
    const snapshots = []
    for (const provider of requested) {
      if (!await candidate(provider, section, credentials)) throw denied()
      const secret = await secretOf(credentials, refOf(provider))
      if (!secret) throw denied()
      snapshots.push({ provider, profile: section.user?.providers?.[provider], credentialHash: digest(secret) })
    }
    if (services().section.revision !== section.revision) throw denied()
    for (const snapshot of snapshots) {
      await repairOne({ provider: snapshot.provider, revision: services().section.revision }, snapshot)
    }
  }
  const restore = async body => {
    const { settings, credentials, section } = services(), provider = body?.provider, saved = backups()[provider]
    if (!saved || body?.revision !== section.revision) throw denied()
    const profile = section.user?.providers?.[provider], marker = rt.state.momoAccountRoutes?.[provider]
    if (Object.entries(section.value?.providers ?? {}).some(([id, value]) => id !== provider && value?.apiKeyEnv === refOf(provider))) throw denied()
    const currentSecret = await secretOf(credentials, refOf(provider)), currentHash = currentSecret && digest(currentSecret)
    const original = isDeepStrictEqual(profile, saved.profile) && currentHash === saved.credentialHash
    const owned = rt.isMoMoProvider?.(provider) && [marker?.credentialHash, marker?.previous?.credentialHash].includes(currentHash)
    const restoring = saved.restoring && isDeepStrictEqual(profile, saved.restoring.profile)
      && [saved.credentialHash, saved.restoring.credentialHash].includes(currentHash)
    if (profile && !original && !owned && !restoring) throw denied()
    if (!profile && currentSecret && currentHash !== saved.credentialHash && !owned) throw denied()
    const secret = await secretOf(credentials, saved.credentialRef)
    if ((!secret || digest(secret) !== saved.credentialHash) && !original) throw denied()
    if (!original) {
      if (!saved.restoring) await saveBackups({ ...backups(), [provider]: { ...saved, restoring: { profile, credentialHash: currentHash } } })
      const finalSecret = await secretOf(credentials, refOf(provider)), latest = services().section
      if (latest.revision !== section.revision || !isDeepStrictEqual(latest.user?.providers?.[provider], profile)
        || (finalSecret && digest(finalSecret)) !== currentHash) throw denied()
      await credentials.set(refOf(provider), secret)
      await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', provider], value: saved.profile }], section.revision)
    }
    await removeMarker(provider)
    const finalSecret = await secretOf(credentials, refOf(provider)), finalBackup = await secretOf(credentials, saved.credentialRef)
    if (!finalSecret || digest(finalSecret) !== saved.credentialHash || finalBackup && digest(finalBackup) !== saved.credentialHash
      || !isDeepStrictEqual(services().section.user?.providers?.[provider], saved.profile)) throw denied()
    if (finalBackup) await credentials.unset(saved.credentialRef)
    const next = { ...backups() }; delete next[provider]; await saveBackups(next)
    rt.dropCatalog()
  }
  return { view, repair, restore }
}
