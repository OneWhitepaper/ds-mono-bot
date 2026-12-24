import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Gateway, type GatewayOptions } from './gateway.ts'
import { DeviceStore } from './store.ts'
import { LINK_PATH } from '../src/frames.ts'
import { serveWeb } from './web.ts'

export { LINK_PATH }

export interface RelayServerOptions extends Omit<GatewayOptions, 'store' | 'serverVersion' | 'allowedHostId'> {
  port?: number
  host?: string
  dataFile?: string
  webDir?: string
}

export interface RelayServer {
  /** The WebSocket address phones and computers connect to. */
  url: string
  close(): Promise<void>
}

const VERSION = 'ds-bot-link/0.1.0'

interface PrivateRelayOptions {
  port: number
  identity: { deviceId: string; publicKey: string }
  accessToken: string
}

export function startPrivateRelayServer({ port, identity, accessToken }: PrivateRelayOptions): Promise<RelayServer> {
  const store = new DeviceStore()
  // Reserve the computer's identity before any forwarded socket can register it.
  store.admit(identity.deviceId, 'host', identity.publicKey, accessToken)
  return listenRelay({ port, host: '127.0.0.1', maxSockets: 64 }, store, identity.deviceId)
}

export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  return listenRelay(options, new DeviceStore(options.dataFile))
}

async function listenRelay(options: RelayServerOptions, store: DeviceStore, allowedHostId?: string): Promise<RelayServer> {
  const { port: listenPort, host, dataFile: _, webDir, ...limits } = options
  const gateway = new Gateway({ ...limits, store, serverVersion: VERSION, allowedHostId })
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
      return
    }
    if (webDir && serveWeb(req, res, webDir)) return
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://local').pathname !== LINK_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    gateway.handleUpgrade(req, socket, head)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(listenPort ?? 0, host ?? '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
  } catch (error) {
    gateway.close()
    throw error
  }
  const { address, port } = server.address() as AddressInfo
  const shown = address.includes(':') ? `[${address}]` : address
  return {
    url: `ws://${shown}:${port}${LINK_PATH}`,
    async close() {
      gateway.close()
      store.flush()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
