import { createMoMoAccountRelay } from './momo-account-relay.mjs'

const METHODS = new Set(['status', 'configure', 'sign-in', 'cancel', 'sign-out', 'models', 'usage', 'refresh', 'open', 'route'].map(name => `momo-account:${name}`))
const ERROR_CODES = new Set(['authorization-expired', 'authorization-failed', 'browser-unavailable', 'busy', 'cancelled',
  'device-limit', 'invalid-issuer', 'invalid-request', 'invalid-response', 'needs-sign-in', 'network-error',
  'network-timeout', 'rate-limited', 'secure-storage-unavailable', 'service-unavailable', 'sign-out-required', 'unconfigured'])

export function createMoMoAccountBridge({ getAccount, openExternal, fetch, createRelay = createMoMoAccountRelay }) {
  let accountPromise
  let account
  let relayPromise
  let relay
  let closed = false
  const ensureAccount = () => (accountPromise ??= Promise.resolve().then(getAccount).then(value => { account = value; return value }, error => { accountPromise = undefined; throw error }))
  const ensureRelay = () => (relayPromise ??= ensureAccount().then(value => createRelay({ account: value, fetch,
    onSettled: () => value.refresh() })).then(async value => {
    if (closed) { await value.close(); throw new Error('MoMo account closed.') }
    relay = value; return value
  }, error => { relayPromise = undefined; throw error }))
  const request = async (method, body) => {
    if (closed) throw new Error('MoMo account closed.')
    const current = await ensureAccount()
    switch (method) {
      case 'momo-account:status': {
        if (current.identity?.() && !['authorizing', 'signed-out'].includes(current.status().state)) {
          try { return await current.refresh() } catch { /* Keep offline history and a safe connection status. */ }
        }
        return current.status()
      }
      case 'momo-account:configure': return current.configure(body ?? {})
      case 'momo-account:sign-in': return current.signIn({ openExternal, intent: body?.intent })
      case 'momo-account:cancel': return current.cancel()
      case 'momo-account:sign-out': return current.signOut()
      case 'momo-account:models': return current.listModels()
      case 'momo-account:usage': return current.usage(body)
      case 'momo-account:refresh': return current.refresh()
      case 'momo-account:open': return current.open(body ?? {}, openExternal)
      case 'momo-account:route': return (await ensureRelay()).route()
      default: throw new Error('Unknown MoMo account request.')
    }
  }
  return {
    ensureAccount,
    handle(message, send) {
      if (message?.type !== 'ds-bot:momo-account' || typeof message.id !== 'string' || message.id.length > 100 || !METHODS.has(message.method)) return false
      const reply = value => { try { send(value) } catch {} }
      void request(message.method, message.body).then(result => reply({ type: 'ds-bot:momo-account-response', id: message.id, result }),
        error => reply({ type: 'ds-bot:momo-account-response', id: message.id, error: {
          code: ERROR_CODES.has(error?.code) ? error.code : 'request-failed',
          message: 'MoMo account request could not complete. Check the connection and sign-in status.', state: account?.status().state,
        } }))
      return true
    },
    async close() {
      closed = true
      account?.close()
      if (relay) await relay.close()
      else if (relayPromise) await relayPromise.then(value => value.close(), () => {})
    },
  }
}
