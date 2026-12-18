// Chats that run on a paired Orca server, asked over Orca's own pairing connection.
// shortcut: uses the client modules inside Orca.app, not a plugin API; when Orca moves them the load throws and the caller shows nothing but a line in the log.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AGENTS, dataDir } from './cache.mjs'

const HOUR = 3600_000
// Without these the server refuses chat methods.
const CAPS = ['agent-session.structured.v1', 'agent-session.structured.claude.v1', 'agent-session.structured.registered-agents.v1']

// Below the worker's STUCK_MS: a tick that waits longer is overtaken and never draws.
const TIMEOUT_MS = 4000
// A connection nobody asked on for this long is closed, so none stays open after the bot is out of view.
const IDLE_MS = 60_000

let orca
function client() {
  if (orca) return orca
  const out = join(process.resourcesPath, 'app.asar.unpacked/out')
  const require = createRequire(join(out, 'shared/remote-runtime/requests/remote-runtime-request-own-socket.js'))
  // The store's default worker thread has no entry file outside Orca's main process.
  const placement = require('../host-store/runtime-environment-store-execution.js')
  if (!placement.environmentStoreRunsInline()) placement.useInlineEnvironmentStoreForCli()
  return (orca = {
    userData: dataDir(),
    listEnvironments: require('../host-store/runtime-environment-store.js').listEnvironments,
    resolve: require(join(out, 'cli/runtime/pairing/runtime-remote-pairing.js')).resolveRemoteConnection,
    handshake: require('../remote-runtime-client-framing.js').createRemoteRuntimeClientHandshake,
    frame: require('../remote-runtime-sealed-frame.js'),
    capabilities: require('../remote-runtime-client-capabilities.js').remoteRuntimeClientCapabilities,
    serialize: require('../remote-runtime-memory-limits.js').serializeRemoteRuntimeRpcRequest,
    token: require('../pairing/paired-runtime-connection.js').pairedRuntimeConnectionToken,
    WebSocket: require('ws'),
  })
}

// A kept connection to one server: hello, E2EE ready, token auth, then any number of calls.
// Orca's own one-shot sender dials and authenticates per call, ~70 ms of each ~90 ms call.
// shortcut: no legacy-framing redial as Orca's sender has, so a server too old for E2EE v2 shows nothing.
function open(c, connection, gone) {
  const hs = c.handshake(connection.hostPublicKeyB64, { probeV2: true })
  const ws = new c.WebSocket(connection.endpoint)
  const waiting = new Map()
  let stage = 'ready', up, idle
  const ready = new Promise((resolve, reject) => (up = { resolve, reject }))
  ready.catch(() => {})
  const end = err => {
    if (stage === 'gone') return
    stage = 'gone'
    clearTimeout(idle)
    clearTimeout(dialing)
    gone()
    ws.terminate()
    up.reject(err)
    for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(err) }
    waiting.clear()
  }
  const dialing = setTimeout(() => end(new Error('server did not answer')), TIMEOUT_MS)
  ws.on('open', () => ws.send(hs.helloText()))
  ws.on('error', end)
  ws.on('close', code => end(new Error(`server closed the connection (${code})`)))
  ws.on('message', async (data, isBinary) => {
    try {
      const frame = c.frame.readSealedFrame(data, isBinary)
      if (stage === 'ready') {
        if (c.frame.acceptSealedReady(hs, frame) !== 'accepted') throw new Error('unexpected handshake reply')
        stage = 'auth'
        return ws.send(await hs.sealAuth(connection.credential, { clientCapabilities: c.capabilities(CAPS) }))
      }
      const opened = c.frame.openSealedText(hs, frame)
      if (opened.kind === 'failed') throw new Error(opened.message)
      if (stage === 'auth') {
        if (hs.classifyAuthReply(opened.text).kind !== 'authenticated') throw new Error('server refused the pairing')
        stage = 'up'
        clearTimeout(dialing)
        return up.resolve()
      }
      const reply = JSON.parse(opened.text)
      // Keepalives and anything unasked have no waiter.
      const w = waiting.get(reply.id)
      if (!w) return
      waiting.delete(reply.id)
      clearTimeout(w.timer)
      reply.ok ? w.resolve(reply.result) : w.reject(new Error(reply.error?.message ?? 'request failed'))
    } catch (err) { end(err) }
  })
  return async (method, params) => {
    await ready
    if (stage === 'gone') throw new Error('connection is gone')
    clearTimeout(idle)
    idle = setTimeout(() => end(new Error('idle')), IDLE_MS)
    return new Promise((resolve, reject) => {
      const requestId = randomUUID()
      const timer = setTimeout(() => end(new Error(method + ' timed out')), TIMEOUT_MS)
      waiting.set(requestId, { resolve, reject, timer })
      ws.send(hs.channel.sealText(c.serialize({ requestId, deviceToken: c.token(connection), method, params })))
    })
  }
}

// environment id → the call function of its open connection.
const links = new Map()
async function link(c, env) {
  if (!links.has(env.id)) {
    const connection = await c.resolve(c.userData, null, env.id)
    if (!links.has(env.id)) {
      const call = open(c, connection, () => links.get(env.id) === call && links.delete(env.id))
      links.set(env.id, call)
    }
  }
  return links.get(env.id)
}

// A chat's row ({ context, cache }, as render takes it) from the tail page of agentSession.history, null when it has no usage yet.
// A turn starts without usage, then has an estimate without the window, and its report only after the end: `before`, the chat's last row, fills in.
// shortcut: the TTL is not in the reply, so 1 h is assumed; wrong for an account on the 5-minute cache.
export function rowOf(page, before = null) {
  const turn = page?.latestTurn, usage = turn?.turn?.contextUsage, used = usage?.used
  if (!used) return turn ? before : null
  const tokens = used.kind === 'report' ? used.usedTokens : used.kind === 'estimate' ? Object.values(used.usage).reduce((a, b) => a + b, 0) : 0
  const window = used.windowTokens ?? usage.window?.tokens ?? before?.context?.window
  // A compaction leaves a status item in its turn: new context, and a cold cache while nothing in the turn came after it.
  const newest = page.items?.findLast(i => i.turnScope?.turnItemId === turn.itemId)
  return {
    context: tokens > 0 && window > 0 ? { tokens, window } : null,
    cache: newest?.body?.presentation === 'compaction' ? { compacted: true, compactedAt: newest.observedAt }
      : !tokens ? null
      // Orca reports the context at the end of a turn without a response too: one that failed, or a command such as /reload-plugins, over at once.
      : turn.turn.outcome === 'failure' || turn.turn.durationMs < 500 ? before?.cache ?? null
      : { lastAt: Math.min(used.capturedAt, turn.turn.completedAt ?? Infinity), ttlMs: HOUR },
  }
}

// workspace id → { rows, stamp } of the last answer.
const last = new Map()
// chat → its last row.
const known = new Map()
// chat → the turn its window was asked for.
const asked = new Map()

// To draw at once while remoteRows asks again.
export const remembered = workspaceId => last.get(workspaceId)?.rows

// What tells that idle chats are as they were, null while any chat is mid-turn, where the fill moves without updatedAt.
export const stampOf = chats => chats.every(a => a.state === 'done') ? chats.map(a => a.orcaSessionId + '@' + a.updatedAt).join() : null

// Rows of the chats open in a workspace on a paired server, [] when no server in reach has it.
export async function remoteRows(workspaceId) {
  const c = client()
  const envs = await c.listEnvironments(c.userData)
  // All at once, the first that has it: a server that is off must not hide or hold up the others.
  return Promise.any(envs.map(env => rowsOn(c, env, workspaceId))).catch(() => {
    last.delete(workspaceId)
    return []
  })
}

async function rowsOn(c, env, workspaceId) {
  const call = await link(c, env)
  const [{ agents }, layout] = await Promise.all([
    call('agent.list', { worktreeId: workspaceId }),
    // The server keeps the tab in front per client, and answers with this machine's. One too old to tell leaves it open.
    call('session.tabs.list', { worktree: workspaceId }).catch(() => null),
  ])
  const inFront = layout?.tabs?.find(t => t.id === layout.activeTabId)?.sessionId
  const marked = rows => rows.map(row => ({ ...row, front: row.id === inFront }))
  const chats = agents.filter(a => a.kind === 'chat' && AGENTS.includes(a.agent) && a.orcaSessionId)
  if (!chats.length) throw new Error('no chat of this workspace here')
  const stamp = stampOf(chats), before = last.get(workspaceId)
  if (stamp && before?.stamp === stamp) return (before.rows = marked(before.rows))
  const pages = await Promise.all(chats.map(async ({ orcaSessionId: sessionId }) => {
    const { page } = await call('agentSession.history', { sessionId, direction: 'tail', limit: 5 })
    const turn = page?.latestTurn, usage = turn?.turn?.contextUsage
    // Mid-turn only the chat's options have the window. They wait behind the chat's other work, so once a turn; `known` keeps it.
    // A server that refuses them leaves the chat's last window.
    if (usage?.used?.kind === 'estimate' && !usage.window && asked.get(sessionId) !== turn.itemId) {
      asked.set(sessionId, turn.itemId)
      usage.window = (await call('agentSession.options', { sessionId }).catch(() => null))?.contextUsage?.current?.window
    }
    return page
  }))
  const rows = pages.map((page, i) => {
    const id = chats[i].orcaSessionId, row = rowOf(page, known.get(id))
    known.set(id, row)
    return row && { ...row, id, agent: chats[i].agent }
  }).filter(Boolean)
  // updatedAt is the end of the last turn, whose report comes ~0.1 s later: without it the next tick asks again.
  // Antigravity never gets one, its estimate is final.
  const reported = pages.every((page, i) => page?.latestTurn?.turn?.contextUsage?.used?.kind === (chats[i].agent === 'antigravity' ? 'estimate' : 'report'))
  last.set(workspaceId, { rows: marked(rows), stamp: reported && stamp })
  return last.get(workspaceId).rows
}
