// Stand-ins for Orca that the tests share: the client modules that reach this machine's Orca and the paired servers.
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// A folder that is gone when the test process ends.
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'context-weather-'))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const MODULES = [
  'shared/remote-runtime/host-store/runtime-environment-store-execution.js', 'shared/remote-runtime/host-store/runtime-environment-store.js',
  'shared/remote-runtime/remote-runtime-client-framing.js', 'shared/remote-runtime/remote-runtime-sealed-frame.js',
  'shared/remote-runtime/remote-runtime-client-capabilities.js', 'shared/remote-runtime/remote-runtime-memory-limits.js',
  'shared/remote-runtime/pairing/paired-runtime-connection.js', 'shared/remote-runtime/pairing/pairing.js', 'shared/remote-runtime/pairing/device-key-proof.js',
  'cli/runtime/pairing/runtime-remote-pairing.js', 'cli/runtime/connection/transport.js', 'cli/runtime/profile/metadata.js',
]

// What an Orca replies. `orca`: { chats: the tabs, each with its `worktree`, front: the session id of the tab in front, else the first,
//   pages: session id → its page, live: session id → contextUsage of a batch, native: session id → the agent's own session id,
//   options: session id → contextUsage.current, without it they are refused as an older one might, fails: the code every call is refused with, refuses: a method that is, breaks: 'hello' or a method whose sending throws }.
// `asked` collects the methods, `subs` the open subscriptions.
function answer(orca, method, params, pushed) {
  const { chats = [], pages = {}, live = {}, native = {}, options, front, fails, refuses } = orca
  const tabs = chats.filter(c => c.worktree === params.worktree)
  const result = fails || refuses === method ? null
    : method === 'session.tabs.subscribe' ? { type: pushed ? 'updated' : 'snapshot', tabs, activeTabId: (tabs.find(t => t.sessionId === front) ?? tabs[0])?.id }
    : method === 'agentSession.subscribe' && pushed ? { type: 'batch', batch: { items: pages[params.sessionId].items }, latestTurn: pages[params.sessionId].latestTurn, contextUsage: live[params.sessionId] }
    : method === 'agentSession.subscribe' ? { type: 'snapshot', page: pages[params.sessionId] }
    : method.endsWith('.unsubscribe') ? { ok: orca.subs.delete(params.subscriptionId) }
    : method === 'pairing.registerDeviceKey' ? { deviceId: 'keyed' }
    : method === 'agentSession.history' ? { page: pages[params.sessionId], providerSession: { id: native[params.sessionId] } }
    : method === 'agentSession.options' && options ? { contextUsage: { current: options[params.sessionId] } }
    : null
  return result ? { ok: true, result } : { ok: false, error: { code: fails ?? 'method_not_found', message: 'SECRET chat text' } }
}

// Puts the client modules under `resources` and returns what they reach, to fill per test: `here`, this machine's Orca (as answer takes it, with the `host` and `port` its WebSocket is bound to),
// `servers`, the saved ones, each the same with { id, state: 'on' | 'off' | 'silent' | 'mute' (sends no pings) | 'refuses' (the pairing, for the reason `why`) },
// and `push(orca)`, which sends every subscription what changed.
// Nothing is encrypted, so Orca's real handshake is not covered: look at a real Orca for that.
export function fakeOrcas(resources) {
  const servers = [], here = { state: 'on', host: '0.0.0.0', port: 1 }
  class WebSocket extends EventEmitter {
    constructor(endpoint) {
      super()
      const orca = this.orca = endpoint === 'ws://127.0.0.1:' + here.port ? here : servers.find(s => s.id === endpoint) ?? { state: 'off' }
      orca.socket = this
      orca.subs = new Map()
      if (orca.state === 'off') this.later('error', new Error('ECONNREFUSED'))
      else if (orca.state !== 'silent') this.later('open')
      if (orca.state === 'on') this.pings = setInterval(() => this.emit('ping'), 15_000)
    }
    later(...event) { queueMicrotask(() => this.closed || this.emit(...event)) }
    send(text) {
      if (this.orca.breaks && text.includes(this.orca.breaks)) throw new Error('not sent')
      if (text === 'hello') return this.later('message', 'ready')
      if (text === 'auth') return this.later('message', this.orca.state === 'refuses' ? this.orca.why : 'authenticated')
      const { requestId: id, method, params } = JSON.parse(text);
      (this.orca.asked ??= []).push(method)
      if (method.endsWith('.subscribe')) this.orca.subs.set(id, { method, params })
      this.later('message', JSON.stringify({ id, ...answer(this.orca, method, params) }))
    }
    terminate() { this.closed = true; clearInterval(this.pings) }
  }
  const push = orca => { for (const [id, { method, params }] of orca.subs) orca.socket.later('message', JSON.stringify({ id, ...answer(orca, method, params, true) })) }
  globalThis.fakeOrca = {
    WebSocket,
    readMetadata: dataDir => dataDir === process.env.ORCA_USER_DATA_PATH && { transports: [{ kind: 'websocket', endpoint: `ws://${here.host}:${here.port}` }] },
    // Making an offer binds the WebSocket anew, open to the network: its clients are cut off, and here the port moves too.
    sendRequest: async (_, method) => {
      if (method === 'pairing.createOffer' && here.host !== '0.0.0.0') {
        Object.assign(here, { host: '0.0.0.0', port: here.port + 1 })
        here.socket?.later('close', 1006)
      }
      return { ok: true, result: method === 'pairing.listDevices' ? { devices: [] } : { available: true, pairingUrl: 'url', deviceId: 'row' } }
    },
    decodePairingOffer: () => ({ deviceToken: 'token', publicKeyB64: 'host' }),
    encodeDeviceProofMessage: (_, hash) => hash,
    environmentStoreRunsInline: () => true,
    listEnvironments: async dataDir => (dataDir === process.env.ORCA_USER_DATA_PATH ? servers : []).map(({ id }) => ({ id })),
    resolveRemoteConnection: async (_, __, id) => ({ endpoint: id }),
    createRemoteRuntimeClientHandshake: () => ({
      helloText: () => 'hello', transcriptHashB64: () => '', sealAuth: async () => 'auth', classifyAuthReply: text => text === 'authenticated' ? { kind: text } : { kind: 'rejected', errorCode: text }, channel: { sealText: text => text },
    }),
    readSealedFrame: data => data,
    acceptSealedReady: (_, frame) => frame === 'ready' && 'accepted',
    openSealedText: (_, text) => ({ kind: 'text', text }),
    remoteRuntimeClientCapabilities: caps => caps,
    serializeRemoteRuntimeRpcRequest: JSON.stringify,
    pairedRuntimeConnectionToken: () => 'token',
  }
  const put = (path, code) => {
    const file = join(resources, 'app.asar.unpacked/out', path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, code)
  }
  for (const path of MODULES) put(path, 'module.exports = globalThis.fakeOrca')
  put('node_modules/ws/index.js', 'module.exports = globalThis.fakeOrca.WebSocket')
  // Read-only on the Node inside Orca.
  Object.defineProperty(process, 'resourcesPath', { value: resources })
  return { here, servers, push }
}
