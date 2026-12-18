// Stand-ins for Orca that the tests share: its session DB, and the client modules that reach a paired server.
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// A folder that is gone when the test process ends.
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'context-weather-'))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// JSON columns as SQL literals.
const q = o => "'" + JSON.stringify(o).replaceAll("'", "''") + "'"
export const record = (title, { provider = 'claude', home = '/h', workspaceId = 'p::/w' } = {}) =>
  q({ provider, conversationName: title, accountHome: { path: home }, location: { workspaceId } })
export const used = (u, tokens = 400_000) => q({ body: { contextUsage: { used: u, window: { tokens } } } })
export const report = (usedTokens, capturedAt, windowTokens = 400_000) => used({ kind: 'report', usedTokens, windowTokens, capturedAt }, windowTokens)

// The columns openChats reads, filled by `inserts`.
export function makeDb(file, inserts) {
  const conn = new DatabaseSync(file)
  conn.exec(`
    create table agent_session_records (session_id text, adopted_native_id text, record_json text);
    create table agent_session_tabs (tab_id text, session_id text, position int);
    create table journal_chat_state (session_id text, epoch text);
    create table journal_items (session_id text, epoch text, ordinal int, sequence int, hidden int, context_window int, context_clear int, payload_json text,
      kind text generated always as (json_extract(payload_json, '$.body.kind')) virtual);
    ${inserts}`)
  conn.close()
}

// Orca's profile with `tabs` in front, each in a workspace of its own whose other pane has `beside` in front. Called again it replaces them.
export function putInFront(dir, tabs = [], beside = 'none') {
  mkdirSync(join(dir, 'profiles/p'), { recursive: true })
  writeFileSync(join(dir, 'orca-profile-index.json'), '{"activeProfileId":"p"}')
  const conn = new DatabaseSync(join(dir, 'profiles/p/profile-state.db'))
  conn.exec(`
    create table if not exists profile_state_document_parts (domain text, part_key text, payload text);
    delete from profile_state_document_parts;
    ${tabs.map(id => `insert into profile_state_document_parts values ('workspaceSession', ${q(['tabGroups', 'w-' + id])}, ${q([{ id: 'g0', worktreeId: 'w-' + id, activeTabId: beside }, { id: 'g', worktreeId: 'w-' + id, activeTabId: id }])}),
      ('workspaceSession', ${q(['activeGroupIdByWorktree', 'w-' + id])}, '"g"');`).join('')}`)
  conn.close()
}

const MODULES = [
  'shared/remote-runtime/host-store/runtime-environment-store-execution.js', 'shared/remote-runtime/host-store/runtime-environment-store.js',
  'shared/remote-runtime/remote-runtime-client-framing.js', 'shared/remote-runtime/remote-runtime-sealed-frame.js',
  'shared/remote-runtime/remote-runtime-client-capabilities.js', 'shared/remote-runtime/remote-runtime-memory-limits.js',
  'shared/remote-runtime/pairing/paired-runtime-connection.js',
  'cli/runtime/pairing/runtime-remote-pairing.js',
]

// Puts the client modules under `resources` and returns the saved servers, to fill per test:
// { id, state: 'on' | 'off' | 'silent' | 'drops' (closes after a reply), agents: agent.list's reply, pages: session id → history page,
//   front: the session id of the tab in front, without it the server doesn't know session.tabs.list, windows: session id → the window its options name, without it the server refuses them as an older one might }.
// Nothing is encrypted, so Orca's real handshake is not covered: look at a real server for that.
export function fakeServers(resources) {
  const servers = []
  class WebSocket extends EventEmitter {
    constructor(id) {
      super()
      this.server = servers.find(s => s.id === id)
      this.server.socket = this
      this.server.asked ??= []
      if (this.server.state === 'off') this.later('error', new Error('ECONNREFUSED'))
      if (this.server.state === 'on' || this.server.state === 'drops') this.later('open')
    }
    later(...event) { queueMicrotask(() => this.closed || this.emit(...event)) }
    send(text) {
      if (text === 'hello') return this.later('message', 'ready')
      if (text === 'auth') return this.later('message', 'authenticated')
      const { requestId, method, params } = JSON.parse(text), { agents, pages, windows, front, asked } = this.server
      asked.push(method)
      const result = method === 'agent.list' ? { agents: agents.filter(a => a.worktreeId === params.worktreeId) }
        : method === 'session.tabs.list' ? front && { activeTabId: 'tab', tabs: [{ id: 'other', sessionId: 'x' }, { id: 'tab', sessionId: front }] }
        : method === 'agentSession.history' ? { page: pages[params.sessionId] }
        : windows && { contextUsage: { current: { window: { tokens: windows[params.sessionId] } } } }
      this.later('message', JSON.stringify({ id: requestId, ok: !!result, result }))
      if (this.server.state === 'drops') this.later('close', 1006)
    }
    terminate() { this.closed = true }
  }
  globalThis.fakeOrca = {
    WebSocket,
    environmentStoreRunsInline: () => true,
    listEnvironments: async dataDir => (dataDir === process.env.ORCA_USER_DATA_PATH ? servers : []).map(({ id }) => ({ id })),
    resolveRemoteConnection: async (_, __, id) => ({ endpoint: id }),
    createRemoteRuntimeClientHandshake: () => ({
      helloText: () => 'hello', sealAuth: async () => 'auth', classifyAuthReply: kind => ({ kind }), channel: { sealText: text => text },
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
  return servers
}
