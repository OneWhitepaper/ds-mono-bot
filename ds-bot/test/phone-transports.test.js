import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { managePhoneTunnel, managedTunnelSettings } from '../src/host/phone-transports.js'

const STATUS = {
  Version: '1.92.1-t123-g456',
  BackendState: 'Running',
  Self: { DNSName: 'momo.example.ts.net.' },
  CertDomains: [null, 'momo.example.ts.net'],
}
const HOST = 'momo.example.ts.net:7443'
const TARGET = 'http://127.0.0.1:32000'
const serve = { mode: 'tailscale', servePort: 7443 }

function subprocess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null, kills: [],
    kill(signal = 'SIGTERM') {
      child.kills.push(signal)
      child.signalCode = signal
      child.emit('exit')
    },
    output(channel, content) { queueMicrotask(() => child[channel].emit('data', content)) },
  })
  return child
}

test('managed settings constrain forwards and reject command arguments', () => {
  assert.deepEqual(managedTunnelSettings({ mode: 'tailscale' }), serve)
  for (const servePort of [443, 8443, 10000, 65536, '1; reset']) {
    assert.throws(() => managedTunnelSettings({ mode: 'tailscale', servePort }))
  }
  for (const target of ['-oProxyCommand=x', 'user@host@host', 'u@bad host', 'host\n', 'host;cmd', 'u@']) {
    assert.throws(() => managedTunnelSettings({ mode: 'ssh', target }), /SSH host/)
  }
  assert.throws(() => managedTunnelSettings({ mode: 'ssh', target: 'host', identityFile: 'relative/key' }), /identity file/)
  assert.deepEqual(managedTunnelSettings({ mode: 'ssh', target: 'momo@[::1]' }), {
    mode: 'ssh', target: 'momo@::1', sshPort: 22, identityFile: '', remotePort: 8787,
  })
})

test('Tailscale refuses occupied ports, malformed Serve status and old daemons before launch', async () => {
  for (const [status, config, message] of [
    [STATUS, { Foreground: { existing: { TCP: { 7443: { HTTPS: true } } } } }, /already in use/],
    [STATUS, { Foreground: { existing: null } }, /verify Tailscale Serve routes/],
    [{ ...STATUS, Version: '1.90.2' }, null, /1\.92 or later/],
  ]) {
    const states = []
    let spawned = false
    await managePhoneTunnel(serve, 32000, {
      signal: new AbortController().signal,
      onState: value => states.push(value),
      execFileFn: async (_file, args) => ({ stdout: JSON.stringify(args[0] === 'status' ? status : config) }),
      spawnFn: () => { spawned = true; throw new Error('Unexpected spawn') },
    })
    assert.equal(spawned, false)
    assert.deepEqual(states.map(state => state.status), ['connecting', 'offline'])
    assert.match(states[1].error, message)
  }
})

test('Tailscale checks the private foreground route and exits only its own child', async () => {
  for (const valid of [true, false]) {
    const controller = new AbortController()
    const child = subprocess()
    const states = []
    const commands = []
    let probes = 0
    let spawned = 0
    await managePhoneTunnel(serve, 32000, {
      signal: controller.signal,
      onState: state => {
        states.push(state)
        if (state.status === 'online') controller.abort()
      },
      execFileFn: async (_file, args) => {
        commands.push(args)
        if (args[0] === 'status' && ++probes === 1) throw new Error('broken CLI in PATH')
        if (args[0] === 'status') return { stdout: JSON.stringify(STATUS) }
        const route = { Handlers: { '/': { Proxy: TARGET } } }
        const config = spawned === 0 ? null : { Foreground: { child: { Web: { [HOST]: route },
          ...(valid ? {} : { AllowFunnel: { [HOST]: true } }),
        } } }
        return { stdout: JSON.stringify(config) }
      },
      spawnFn: (_file, args, options) => {
        spawned += 1
        commands.push(args)
        assert.equal(options.shell, false)
        child.output('stdout', `https://${HOST}/\n`)
        return child
      },
    })
    assert.equal(probes, 2)
    assert.deepEqual(commands, [
      ['status', '--json'], ['status', '--json'], ['serve', 'status', '--json'],
      ['serve', '--bg=false', '--https=7443', '--set-path=/', TARGET], ['serve', 'status', '--json'],
    ])
    assert.deepEqual(states, [
      { status: 'connecting' },
      valid ? { status: 'online', server: `wss://${HOST}/v1/link` }
        : { status: 'offline', error: 'Could not verify the private Tailscale Serve route' },
    ])
    assert.deepEqual(child.kills, ['SIGTERM'])
  }
})

test('SSH retries a lost child, then aborts an owned child during startup', async () => {
  const controller = new AbortController()
  const identityFile = resolve('path with spaces', 'key')
  const server = 'wss://momo.example.net/v1/link'
  const settings = { ...managedTunnelSettings({ mode: 'ssh', target: 'user@host', sshPort: 2222, identityFile }), server }
  const children = []
  const states = []
  const waits = []
  await managePhoneTunnel(settings, 32000, {
    signal: controller.signal,
    onState: state => {
      states.push(state)
      if (state.status === 'online') queueMicrotask(() => children[0].emit('exit'))
    },
    spawnFn: (file, args, options) => {
      assert.equal(file, 'ssh')
      assert.equal(options.shell, false)
      assert.deepEqual(args.slice(0, 7), ['-F', 'none', '-N', '-T', '-v', '-p', '2222'])
      for (const flag of ['BatchMode=yes', 'ExitOnForwardFailure=yes', 'StrictHostKeyChecking=yes']) assert.ok(args.includes(flag))
      assert.deepEqual(args.slice(-6), ['-i', identityFile, '-R', '127.0.0.1:8787:127.0.0.1:32000', '--', 'user@host'])
      const child = subprocess()
      children.push(child)
      if (children.length === 1) child.output('stderr', 'debug1: remote forward success for: listen 127.0.0.1:8787\n')
      else queueMicrotask(() => controller.abort())
      return child
    },
    wait: async ms => { waits.push(ms) },
  })
  assert.deepEqual(states.map(state => state.status), ['connecting', 'online', 'offline', 'connecting'])
  assert.equal(states[1].server, server)
  assert.deepEqual(waits, [2_000])
  assert.deepEqual(children.map(child => child.kills), [[], ['SIGTERM']])
})

test('SSH refuses a forward whose bind the server overrides', async () => {
  const states = []
  const child = subprocess()
  await managePhoneTunnel({ ...managedTunnelSettings({ mode: 'ssh', target: 'host' }), server: 'wss://momo.example.net/v1/link' }, 32000, {
    signal: new AbortController().signal,
    onState: state => states.push(state),
    spawnFn: () => {
      child.output('stderr', 'debug1: Remote: Forwarding listen address "127.0.0.1" overridden by server GatewayPorts\n'
        + 'debug1: remote forward success for: listen 127.0.0.1:8787\n')
      return child
    },
    wait: () => assert.fail('An unsafe server configuration cannot be retried'),
  })
  assert.deepEqual(states.map(state => state.status), ['connecting', 'offline'])
  assert.match(states[1].error, /GatewayPorts/)
  assert.deepEqual(child.kills, ['SIGTERM'])
})
