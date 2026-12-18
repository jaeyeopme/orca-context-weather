// The chat in front, as Orca's own clients follow it: subscribed to on this machine's Orca and on paired servers alike, over the pairing connection.
// shortcut: uses the client modules inside Orca.app, not a plugin API; when Orca moves them the load throws and the caller shows nothing but a line in the log.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import timers from 'node:timers/promises'
import { AGENTS, contextFill, dataDir, sessionCache } from './cache.mjs'
import { hereConnection } from './pairing.mjs'

const HOUR = 3600_000
// Without these the server refuses chat methods.
const CAPS = ['agent-session.structured.v1', 'agent-session.structured.claude.v1', 'agent-session.structured.registered-agents.v1']

const TIMEOUT_MS = 4000
// A connection without a subscription for this long is closed, so none stays open after the bot is out of view.
const IDLE_MS = 60_000
// Orca pings every 15 s: without one for this long the connection is dead, as after sleep.
const SILENT_MS = 45_000
// How long after a lost connection the next try is.
const RETRY_MS = 10_000

// Why a request was refused, by its code alone: a message could quote the chat.
const refusal = (method, error) => new Error(`${method}: ${error?.code ?? 'failed'}`, { cause: error?.code })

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
    readOffer: require('../pairing/pairing.js').decodePairingOffer,
    proof: require('../pairing/device-key-proof.js').encodeDeviceProofMessage,
    readMetadata: require(join(out, 'cli/runtime/profile/metadata.js')).readMetadata,
    sendRequest: require(join(out, 'cli/runtime/connection/transport.js')).sendRequest,
  })
}

// A kept connection to one Orca: hello, E2EE ready, auth, then any number of calls and subscriptions.
// shortcut: no legacy-framing redial as Orca's sender has, so a server too old for E2EE v2 shows nothing.
function open(c, connection, gone = () => {}) {
  const hs = c.handshake(connection.hostPublicKeyB64, { probeV2: true })
  const ws = new c.WebSocket(connection.endpoint)
  // request id → the call that waits for its reply; subscription id → { method, onFrame, onRefused }.
  const waiting = new Map(), streams = new Map()
  let stage = 'ready', up, idle, silent, lost
  const ready = new Promise((resolve, reject) => (up = { resolve, reject }))
  const closed = new Promise(resolve => (lost = resolve))
  ready.catch(() => {})
  const end = err => {
    if (stage === 'gone') return
    stage = 'gone'
    for (const t of [idle, silent, dialing]) clearTimeout(t)
    gone()
    ws.terminate()
    up.reject(err)
    for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(err) }
    waiting.clear()
    streams.clear()
    lost(err)
  }
  const alive = () => {
    clearTimeout(silent)
    if (stage !== 'gone') silent = setTimeout(() => end(new Error('connection went silent')), SILENT_MS)
  }
  const rest = () => {
    clearTimeout(idle)
    if (!streams.size && stage !== 'gone') idle = setTimeout(() => end(new Error('idle')), IDLE_MS)
  }
  const dialing = setTimeout(() => end(new Error('Orca did not answer')), TIMEOUT_MS)
  // Nothing awaits a send, and an error that is not caught ends the worker.
  ws.on('open', () => { try { ws.send(hs.helloText()) } catch (err) { end(err) } })
  ws.on('ping', alive)
  ws.on('error', end)
  ws.on('close', code => end(new Error(`Orca closed the connection (${code})`)))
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
        const auth = hs.classifyAuthReply(opened.text)
        // Only this code says that the device is gone; others, such as registry_unavailable, can pass.
        if (auth.errorCode === 'device_revoked' && connection.refused) throw connection.refused()
        if (auth.kind !== 'authenticated') throw new Error(`Orca refused the pairing (${auth.errorCode ?? auth.kind})`)
        stage = 'up'
        clearTimeout(dialing)
        alive()
        rest()
        return up.resolve()
      }
      alive()
      let reply
      // The parser's own error quotes the text, which can be the chat's.
      try { reply = JSON.parse(opened.text) } catch { throw new Error('a reply was not JSON') }
      const stream = streams.get(reply.id)
      if (stream) {
        if (!reply.ok) { streams.delete(reply.id); rest(); return stream.onRefused(refusal(stream.method, reply.error)) }
        // Orca ended it, as it does when it drops a frame: a new connection subscribes anew.
        if (reply.result?.type === 'end') throw new Error(stream.method + ' ended')
        return stream.onFrame(reply.result)
      }
      // Keepalives and anything unasked have no waiter.
      const w = waiting.get(reply.id)
      if (!w) return
      waiting.delete(reply.id)
      clearTimeout(w.timer)
      reply.ok ? w.resolve(reply.result) : w.reject(refusal(w.method, reply.error))
    } catch (err) { end(err) }
  })
  const send = (requestId, method, params) => {
    try { ws.send(hs.channel.sealText(c.serialize({ requestId, deviceToken: c.token(connection), method, params }))) } catch (err) { end(err) }
  }
  const call = async (method, params) => {
    await ready
    if (stage === 'gone') throw new Error('connection is gone')
    return new Promise((resolve, reject) => {
      const requestId = randomUUID()
      // Only this call: agentSession.options can wait behind the chat's work, and a dead connection misses its pings.
      const timer = setTimeout(() => { waiting.delete(requestId); reject(new Error(method + ' timed out')) }, TIMEOUT_MS)
      waiting.set(requestId, { method, resolve, reject, timer })
      send(requestId, method, params)
    })
  }
  return {
    ready, closed, call,
    close: () => end(new Error('closed')),
    fail: end,
    transcript: () => hs.transcriptHashB64(),
    // Every frame of `<what>.subscribe` goes to onFrame, until the returned function is called or the connection ends.
    subscribe(what, params, onFrame, onRefused = end) {
      const id = randomUUID(), method = what + '.subscribe'
      streams.set(id, { method, onFrame, onRefused })
      rest()
      ready.then(() => streams.has(id) && send(id, method, params)).catch(() => {})
      return () => {
        if (!streams.delete(id)) return
        rest()
        if (stage === 'up') call(what + '.unsubscribe', { ...params, subscriptionId: id }).catch(() => {})
      }
    },
  }
}

// host id → its open connection: 'here', or a saved environment's id.
const links = new Map()
async function link(c, id, resolve) {
  if (!links.has(id)) {
    const opening = resolve().then(connection => open(c, connection, () => links.get(id) === opening && links.delete(id)))
    links.set(id, opening)
    opening.catch(() => links.delete(id))
  }
  return links.get(id)
}

// A chat's row ({ context, cache }, as render takes it) from the tail page of agentSession.history, null when it has no usage yet.
// A turn starts without usage, then has an estimate without the window, and its report only after the end: `before`, the chat's last row, fills in.
// shortcut: the TTL is not in the reply, so 1 h is assumed; wrong for an account on the 5-minute cache.
export function rowOf(page, before = null) {
  const turn = page?.latestTurn, usage = turn?.turn?.contextUsage, used = usage?.used
  // A compaction leaves a status item in its turn: new context, and a cold cache while nothing in the turn came after it. Its usage can come later.
  const newest = turn && page.items?.findLast(i => i.turnScope?.turnItemId === turn.itemId)
  const compactedAt = newest?.body?.presentation === 'compaction' ? newest.observedAt : null
  if (!used) return compactedAt !== null ? { context: null, cache: { compacted: true, compactedAt } } : turn ? before : null
  const tokens = used.kind === 'report' ? used.usedTokens : used.kind === 'estimate' ? Object.values(used.usage).reduce((a, b) => a + b, 0) : 0
  const window = used.windowTokens ?? usage.window?.tokens ?? before?.context?.window
  return {
    // Figures from before the compaction are those of the old context.
    context: tokens > 0 && window > 0 && !(used.capturedAt < compactedAt) ? { tokens, window } : null,
    cache: compactedAt !== null ? { compacted: true, compactedAt }
      : !tokens ? null
      // Orca reports the context at the end of a turn without a response too: one that failed, or a command such as /reload-plugins, over at once.
      : turn.turn.outcome === 'failure' || turn.turn.durationMs < 500 ? before?.cache ?? null
      : { lastAt: Math.min(used.capturedAt, turn.turn.completedAt ?? Infinity), ttlMs: HOUR },
  }
}

// chat → what it last gave: { row, window, asked: the turn its options were asked for, native: the agent's own session id in that turn }.
const known = new Map()

// The row of a chat from its page, null when it has no usage yet.
async function rowIn(call, { sessionId, agent }, page, here) {
  const before = known.get(sessionId) ?? {}
  const turn = page.latestTurn
  let usage = page.live ? { ...turn?.turn?.contextUsage, ...page.live } : turn?.turn?.contextUsage, { asked, native } = before
  // Mid-turn only the chat's options have the window, and the figures of a chat first seen before its turn has any.
  // They wait behind the chat's other work, so once a turn; a server that refuses them leaves the chat's last window.
  const unsure = usage ? usage.used?.kind === 'estimate' && !usage.window : turn?.turn?.state === 'running' && !before.row
  const current = unsure && asked !== turn.itemId ? (await call('agentSession.options', { sessionId }).catch(() => null))?.contextUsage?.current : null
  if (current) usage = { used: usage?.used ?? current.used, window: current.window }
  const window = usage?.used?.windowTokens ?? usage?.window?.tokens ?? before.window
  if (usage && window) usage = { window: { tokens: window }, ...usage }
  let row = rowOf(turn ? { ...page, latestTurn: { ...turn, turn: { ...turn.turn, contextUsage: usage } } } : page, before.row)
  if (here && agent === 'claude') {
    // A /clear gives the chat another Claude session, so its id is asked for once a turn.
    // A new chat has none until Claude has started: asked for again at its next frame.
    if (!native?.id || native.turn !== turn?.itemId) native = { turn: turn?.itemId, id: (await call('agentSession.history', { sessionId, direction: 'tail', limit: 1 }).catch(() => null))?.providerSession?.id }
    // The transcript has the TTL, and moves within a long turn.
    let cache = null
    // Without the id or the file (one can go while it is read) the row is Orca's report alone, until the next frame.
    try { if (native.id) cache = sessionCache(native.id) } catch {}
    row = cache ? { context: contextFill({ used: usage?.used, window: { tokens: window } }, cache), cache } : row ?? { context: null, cache: null }
  }
  row &&= { ...row, agent }
  known.set(sessionId, { row, window, asked: unsure ? turn.itemId : asked, native })
  return row
}

// Follows a chat: `tell` gets its row whenever that may have changed. Returns what stops it.
function followChat(link, tab, here, tell) {
  // Of the chat only what rowOf reads is kept, no text. `live`: what a running turn has used so far.
  let items = new Map(), latestTurn = null, live = null, busy = false, again = false, stopped = false
  const read = async () => {
    if (busy) return (again = true)
    busy = true
    do {
      again = false
      const row = await rowIn(link.call, tab, { items: [...items.values()], latestTurn, live }, here)
      if (!stopped) tell(row)
    } while (again && !stopped)
    busy = false
  }
  const stop = link.subscribe('agentSession', { sessionId: tab.sessionId }, frame => {
    if (frame.page) { items = new Map(); latestTurn = live = null }
    const { latestTurn: turn } = frame.page ?? frame
    const size = items.size
    for (const { itemId, turnScope, observedAt, body } of (frame.page ?? frame.batch)?.items ?? []) items.set(itemId, { turnScope, observedAt, body: { presentation: body?.presentation } })
    // Text that only grows comes many times a second and changes nothing here.
    const changed = frame.page || items.size !== size || frame.contextUsage !== undefined || turn !== undefined && JSON.stringify(turn) !== JSON.stringify(latestTurn)
    if (turn !== undefined) latestTurn = turn
    if (frame.contextUsage !== undefined) live = frame.contextUsage
    // Only the latest turn's items count.
    for (const [id, i] of items) if (latestTurn && i.turnScope?.turnItemId !== latestTurn.itemId) items.delete(id)
    if (changed) read().catch(link.fail)
  })
  return () => { stopped = true; stop() }
}

// Follows the tab in front of a workspace on one Orca until its connection ends or `signal` aborts.
// `tell` gets the row of the chat in front, null when something else is in front, undefined when the workspace has no tabs there.
// Each Orca keeps the tab in front per client: one that never picked a tab gets that of the window, on a server this machine's own.
async function followFront(link, workspaceId, here, signal, tell) {
  if (signal.aborted) return
  // workspace.readContext gives a git worktree's id as a selector (`identity:…`), others bare.
  const worktree = workspaceId.startsWith('identity:') ? workspaceId : 'id:' + workspaceId
  let chat = null, stopChat = () => {}, refuse
  const refused = new Promise(resolve => (refuse = resolve))
  const stop = link.subscribe('session.tabs', { worktree }, ({ tabs, activeTabId }) => {
    if (!tabs) return
    const front = tabs.find(t => t.id === activeTabId)
    const tab = front?.type === 'agent-session' && AGENTS.includes(front.agent) ? front : null
    if (tab && tab.sessionId === chat) return
    stopChat()
    stopChat = () => {}
    chat = tab?.sessionId ?? null
    // Until its first answer, what the chat itself last had, not the row of the one before it.
    tell(tab ? known.get(chat)?.row ?? null : tabs.length ? null : undefined)
    if (tab) stopChat = followChat(link, tab, here, tell)
  }, refuse)
  const leave = () => refuse()
  signal.addEventListener('abort', leave)
  const err = await Promise.race([link.closed, refused])
  signal.removeEventListener('abort', leave)
  stopChat()
  stop()
  if (err) throw err
}

// workspace id → its last row, to draw at once while it is asked for again.
const last = new Map()

// Shows the chat in front in a workspace, as it changes, until the returned function is called: `show` gets its row, or null for none.
// The servers are asked when this machine has no tab of it and `mayBeElsewhere()`. `log` hears why an Orca was not reached.
export function watch(workspaceId, { secrets, mayBeElsewhere, show, log }) {
  const ending = new AbortController(), { signal } = ending
  // host id → its answer.
  const rows = new Map()
  const tell = (id, row) => {
    if (signal.aborted) return
    row === undefined ? rows.delete(id) : rows.set(id, row)
    // This machine first: it is the first to be put in, but may come back later.
    const shown = rows.has('here') ? rows.get('here') : [...rows.values()][0] ?? null
    shown ? last.set(workspaceId, shown) : last.delete(workspaceId)
    show(shown)
  }
  const follow = async (id, name, resolve, onRow = () => {}) => {
    while (!signal.aborted) {
      try {
        const l = await link(client(), id, resolve)
        await followFront(l, workspaceId, id === 'here', signal, row => { tell(id, row); onRow(row) })
      } catch (err) {
        // A workspace that an Orca doesn't know is simply not there.
        const unknown = err.cause === 'selector_not_found'
        if (!unknown) log(`${name} not followed: ${err.message}`)
        tell(id, undefined)
        onRow(undefined)
        // A server is no longer needed once another Orca has the workspace.
        if (unknown || err.cause === 'given up' || id !== 'here' && rows.size) return
        await timers.setTimeout(RETRY_MS, undefined, { signal }).catch(() => {})
      }
    }
  }
  let elsewhere = false
  const servers = async row => {
    if (row !== undefined || elsewhere) return
    elsewhere = true
    try {
      if (!await mayBeElsewhere() || signal.aborted) return
      const c = client()
      for (const env of await c.listEnvironments(c.userData)) follow(env.id, 'A paired server', () => c.resolve(c.userData, null, env.id))
    } catch (err) { log('Paired servers not asked: ' + err.message) }
  }
  show(last.get(workspaceId) ?? null)
  follow('here', "This machine's Orca", () => hereConnection(client(), secrets, open), servers)
  return () => ending.abort()
}

export const closeAll = () => { for (const l of links.values()) l.then(l => l.close(), () => {}) }
