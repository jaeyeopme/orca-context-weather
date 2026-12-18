// The worker as Orca runs it, against a fake Orca: transcripts are real files, the host, this machine's Orca and the servers are not.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import timers, { setImmediate as settled } from 'node:timers/promises'
import { fakeOrcas, tempDir } from './fixtures.mjs'

const dir = tempDir()
// Before the worker loads, as it works out Orca's folder once. HOME and USERPROFILE keep it off the real ~/.claude.
process.env.ORCA_USER_DATA_PATH = process.env.HOME = process.env.USERPROFILE = dir
const { here, servers, push } = fakeOrcas(dir)
const { default: activate, deactivate } = await import('./worker.mjs')

const t0 = Date.parse('2026-12-10T10:00:00Z')
const ago = min => t0 - min * 60_000
const hhmm = ms => new Date(ms).toTimeString().slice(0, 5)

// What a selector names in Orca: a git worktree's id is one, others get `id:`.
const selector = ({ id }) => id.startsWith('identity:') ? id : 'id:' + id
// The tab of a chat in `workspace`, and its history page with `tokens` used of 400k at `at`.
const chat = (workspace, sessionId, more, status) => ({ worktree: selector(workspace), id: 'agent-session:' + sessionId, type: 'agent-session', agent: 'claude', sessionId, chatStatus: { state: 'done', evidenceObservedAt: 1, ...status }, ...more })
const page = (tokens, at) => ({ items: [], latestTurn: { itemId: 't', turn: { state: 'done', contextUsage: { used: { kind: 'report', usedTokens: tokens, windowTokens: 400_000, capturedAt: at } } } } })
const running = (contextUsage, itemId = 't') => ({ items: [], latestTurn: { itemId, turn: { state: 'running', contextUsage } } })
const estimate = tokens => ({ used: { kind: 'estimate', usage: { cacheReadInputTokens: tokens }, capturedAt: ago(0) } })

// Two workspaces on this machine: `one` with a chat mid-turn, `two` with a chat that answered and one that was compacted later.
const one = { id: 'identity:one', hostId: null }, two = { id: 'p::/two', hostId: 'local' }
Object.assign(here, {
  chats: [chat(one, 's1', {}, { state: 'working' }), chat(two, 's2'), chat(two, 's3')],
  pages: { s1: running({ ...estimate(0), window: { tokens: 400_000 } }), s2: page(1000, ago(30)), s3: running() },
  native: { s1: 'n1', s2: 'n2', s3: 'n3' },
})
const transcript = (id, ...lines) => writeFileSync(join(dir, '.claude/projects/-p', id + '.jsonl'), lines.map(l => JSON.stringify(l) + '\n').join(''))
const answer = (at, tokens, cache_creation = { ephemeral_1h_input_tokens: 1 }) => ({ type: 'assistant', timestamp: new Date(at), message: { usage: { input_tokens: tokens, cache_creation } } })
mkdirSync(join(dir, '.claude/projects/-p'), { recursive: true })
transcript('n1', answer(ago(10), 84_000))
transcript('n2', answer(ago(10), 4000))
transcript('n3', answer(ago(20), 1000), { type: 'system', subtype: 'compact_boundary', timestamp: new Date(ago(5)) })

// Starts the worker at t0 with a workspace in focus, its device already made (`device`, as the secret store has it). look() focuses another and returns what the bar shows then;
// after() sends what changed on an Orca, wait() lets time pass. `drawn` is every text drawn since the last look().
function start(t, focused, device = '{"deviceId":"d"}') {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: t0 })
  const items = {}, drawn = [], settings = { agyCompactsAt: 512_000 }
  let changed, set
  activate({
    events: { on: (_, f) => (changed = f) },
    settings: { get: async key => settings[key], onDidChange: f => (set = f) },
    host: { call: async (method, item) => {
      if (method === 'workspace.readContext') return { workspaceId: focused.id }
      if (method === 'workspace.list') return { workspaces: [one, two, focused] }
      if (method === 'secrets.get') return { value: device }
      if (method === 'secrets.set') return (device = item.value)
      items[item.id] = item
      if (item.visible) drawn.push(item.text)
    } },
  })
  t.after(deactivate)
  const shown = async () => {
    await settled()
    return ['context', 'cache'].map(id => items[id]).filter(i => i?.visible).map(i => i.text.replace(/[\uFE0E\u00A0]/g, '')).join(' ')
  }
  const look = workspace => {
    focused = workspace
    drawn.length = 0
    changed()
    return shown()
  }
  const after = orca => { push(orca); return shown() }
  const wait = ms => { t.mock.timers.tick(ms); return shown() }
  // The person changes a setting of the plugin.
  const setting = (key, value) => { settings[key] = value; set({ key }); return shown() }
  return { look, shown, after, wait, setting, drawn }
}

const serve = (...list) => servers.splice(0, Infinity, ...list)
// The plugin's settings as Orca gives them where a test starts the worker itself.
const unset = { get: async () => 512_000, onDidChange() {} }

test('a chat on this machine shows without any event, and counts down without asking anything', async t => {
  const { shown, wait } = start(t, one)
  assert.equal(await shown(), '☀ Clear 21% ◕ Cache 50m')
  here.asked = []
  assert.equal(await wait(5 * 60_000), '☀ Clear 21% ◕ Cache 45m')
  assert.deepEqual(here.asked, [])
})

test('the chat in front shows, also when another one was used later, and a tab switch at once', async t => {
  t.after(() => delete here.front)
  const { look, after } = start(t, one)
  here.front = 's2'
  assert.equal(await look(two), '☀ Clear 1% ◕ Cache 50m')
  here.front = 's3'
  assert.equal(await after(here), '❄ Cache cold since ' + hhmm(ago(5)))
  // Only the chat in front is followed.
  assert.deepEqual([...here.subs.values()].map(s => s.params.sessionId), [undefined, 's3'])
})

test("a chat of this machine follows its turns, with its transcript's cache lifetime", async t => {
  const ws = { id: 'p::/idle' }
  here.chats.push(chat(ws, 'idle'))
  here.pages.idle = page(100_000, ago(1))
  here.native.idle = 'idle'
  transcript('idle', answer(ago(2), 90_000, { ephemeral_5m_input_tokens: 1 }))
  const { look, after } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◑ Cache 3m')
  here.pages.idle = page(200_000, ago(0))
  assert.equal(await after(here), '☂ Showers 50% ◑ Cache 3m')
})

test('a Claude chat of this machine without a transcript is taken for one on the 1-hour cache, a new one for cold', async t => {
  const ws = { id: 'p::/lost' }, fresh = { id: 'p::/fresh' }
  here.chats.push(chat(ws, 'lost'), chat(fresh, 'fresh'))
  Object.assign(here.pages, { lost: page(100_000, ago(10)), fresh: { items: [], latestTurn: null } })
  const { look } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  assert.equal(await look(fresh), '❄ Cache cold')
})

test('a chat whose Claude session is named only during its first turn has its transcript from then on', async t => {
  const ws = { id: 'p::/unnamed' }
  here.chats.push(chat(ws, 'unnamed'))
  here.pages.unnamed = page(100_000, ago(10))
  // What a search for a session without a name would find.
  transcript('undefined', answer(ago(2), 1000))
  transcript('named', answer(ago(2), 100_000, { ephemeral_5m_input_tokens: 1 }))
  const { look, after } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  here.native.unnamed = 'named'
  here.pages.unnamed = page(100_000, ago(9))
  assert.equal(await after(here), '☁ Cloudy 25% ◑ Cache 3m')
})

test("a chat without its session id or its transcript shows Orca's report, over the same connection", async t => {
  t.after(() => delete here.refuses)
  const ws = { id: 'p::/unread' }
  here.chats.push(chat(ws, 'unread'))
  here.pages.unread = page(100_000, ago(10))
  here.native.unread = 'unread'
  // Found, but can't be read.
  mkdirSync(join(dir, '.claude/projects/-p/unread.jsonl'))
  const { look, after } = start(t, one)
  here.refuses = 'agentSession.history'
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  const { socket } = here
  delete here.refuses
  here.pages.unread = page(200_000, ago(5))
  assert.equal(await after(here), '☂ Showers 50% ◕ Cache 55m')
  assert.equal(here.socket, socket)
  assert.ok(!socket.closed)
})

test('an Antigravity chat of this machine shows its context alone', async t => {
  const ws = { id: 'p::/agy' }
  here.chats.push(chat(ws, 'agy-here', { agent: 'antigravity' }))
  here.pages['agy-here'] = { items: [], latestTurn: { itemId: 't', turn: { state: 'completed', contextUsage: { ...estimate(300_000), window: { tokens: 1_000_000 } } } } }
  assert.equal(await start(t, one).look(ws), '☂ Showers 59%')
})

test('a chat first seen before its turn has usage shows the figures its options have', async t => {
  const ws = { id: 'p::/early' }
  here.chats.push(chat(ws, 'early', {}, { state: 'working' }))
  here.pages.early = running()
  here.options = { early: { used: page(100_000, ago(10)).latestTurn.turn.contextUsage.used, window: { tokens: 400_000 } } }
  t.after(() => delete here.options)
  assert.equal(await start(t, one).look(ws), '☁ Cloudy 25% ◕ Cache 50m')
})

test('nothing shows while a terminal or another agent is in front, beside a Claude chat', async t => {
  const ws = { id: 'p::/mixed' }, terminal = { worktree: selector(ws), id: 'term', type: 'terminal', sessionId: 'term', agent: 'claude' }
  here.chats.push(terminal, chat(ws, 'codex', { agent: 'codex' }), chat(ws, 'beside'))
  here.pages.beside = page(100_000, ago(10))
  t.after(() => delete here.front)
  const { look, after } = start(t, one)
  assert.equal(await look(ws), '')
  here.front = 'codex'
  assert.equal(await after(here), '')
  here.front = 'beside'
  assert.equal(await after(here), '☁ Cloudy 25% ◕ Cache 50m')
  here.front = 'term'
  assert.equal(await after(here), '')
})

test('a workspace of this machine without a tab, or none in focus, shows nothing and asks no server', async t => {
  serve({ id: 'i', state: 'on' })
  const { look } = start(t, one)
  assert.equal(await look({ id: 'p::/empty', hostId: 'local' }), '')
  assert.equal(await look({}), '')
  assert.equal(servers[0].asked, undefined)
})

test('when Orca refuses, nothing shows until it takes it again, and why is logged once without the reply', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  t.after(() => delete here.fails)
  const { shown, wait } = start(t, one)
  assert.equal(await shown(), '☀ Clear 21% ◕ Cache 50m')
  here.fails = 'method_not_found'
  here.socket.emit('close', 1006)
  assert.equal(await shown(), '')
  assert.equal(await wait(10_000), '')
  assert.equal(await wait(10_000), '')
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [
    ["This machine's Orca not followed: Orca closed the connection (1006)"],
    ["This machine's Orca not followed: session.tabs.subscribe: method_not_found"]])
  delete here.fails
  assert.equal(await wait(10_000), '☀ Clear 21% ◕ Cache 49m')
})

test("on an Orca closed to the network the plugin makes its device, and follows the chat through the port's moves", async t => {
  t.mock.method(console, 'error', () => {})
  here.host = '127.0.0.1'
  const { port } = here, { shown, wait } = start(t, one, null)
  assert.equal(await shown(), '☀ Clear 21% ◕ Cache 50m')
  assert.equal(here.port, port + 1)
  // Cut off and bound elsewhere again, as by the user's next pairing.
  here.port++
  here.socket.emit('close', 1006)
  assert.equal(await shown(), '')
  assert.equal(await wait(10_000), '☀ Clear 21% ◕ Cache 49m')
  assert.equal(here.subs.size, 2)
})

test("a workspace this machine's Orca doesn't know is looked for on the servers", async t => {
  const ws = { id: 'identity:there' }
  serve({ id: 'x', state: 'on', chats: [chat(ws, 'there')], pages: { there: page(100_000, ago(10)) } })
  t.after(() => delete here.fails)
  const { look } = start(t, one)
  await settled()
  here.fails = 'selector_not_found'
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
})

test("a server's chat in front shows, also right after a switch, with other servers off or silent", async t => {
  const ws = { id: 'r::front' }, agy = { ...estimate(100_000), window: { tokens: 400_000 } }
  serve({ id: 'a-off', state: 'off' }, { id: 'a-silent', state: 'silent' }, { id: 'a-empty', state: 'on' }, {
    id: 'front', state: 'on', chats: [chat(ws, 'c'), chat(ws, 'a', { agent: 'antigravity' })],
    pages: { c: page(40_000, ago(10)), a: { items: [], latestTurn: { itemId: 't', turn: { state: 'completed', contextUsage: agy } } } } })
  const { look, after, wait } = start(t, one)
  assert.equal(await look(ws), '☀ Clear 10% ◕ Cache 50m')
  servers[3].front = 'a'
  assert.equal(await after(servers[3]), '☁ Cloudy 25%')
  servers[3].front = 'c'
  assert.equal(await after(servers[3]), '☀ Clear 10% ◕ Cache 50m')
  // Found on one, so the one that is off is tried once more at most.
  await wait(10_000)
  const { socket } = servers[0]
  await wait(10_000)
  assert.equal(servers[0].socket, socket)
})

test("a server's Antigravity chat shows its context alone", async t => {
  const ws = { id: 'r::agy' }, done = { ...estimate(100_000), window: { tokens: 400_000 } }
  serve({ id: 'agy', state: 'on', chats: [chat(ws, 'agy', { agent: 'antigravity' })], pages: { agy: { items: [], latestTurn: { itemId: 't', turn: { state: 'completed', contextUsage: done } } } } })
  const { look, setting } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25%')
  // Counted against where the person's agy compacts, at once.
  assert.equal(await setting('agyCompactsAt', 200_000), '☂ Showers 50%')
})

test("a server chat keeps its figures when a turn starts, then follows the turn's estimate, also one sent beside the turn", async t => {
  const ws = { id: 'r::turn' }, pages = { turn: page(100_000, ago(10)) }, live = {}
  serve({ id: 'b', state: 'on', chats: [chat(ws, 'turn')], pages, live })
  const { look, after } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  pages.turn = running()
  assert.equal(await after(servers[0]), '☁ Cloudy 25% ◕ Cache 50m')
  pages.turn = running(estimate(200_000))
  assert.equal(await after(servers[0]), '☂ Showers 50% ◕ Cache 60m')
  live.turn = estimate(240_000)
  assert.equal(await after(servers[0]), '☂ Showers 60% ◕ Cache 60m')
  // Taken back at the end of the turn, whose report counts.
  live.turn = null
  pages.turn = page(100_000, ago(0))
  assert.equal(await after(servers[0]), '☁ Cloudy 25% ◕ Cache 60m')
})

test("a running server chat counts by the window in its options, asked for once a turn", async t => {
  const ws = { id: 'r::window' }, pages = { window: running(estimate(100_000)) }, options = { window: { window: { tokens: 400_000 } } }
  serve({ id: 'k', state: 'on', chats: [chat(ws, 'window', {}, { state: 'working' })], pages, options })
  const { look, after } = start(t, one)
  // First seen mid-turn.
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 60m')
  pages.window = running(estimate(200_000))
  assert.equal(await after(servers[0]), '☂ Showers 50% ◕ Cache 60m')
  assert.equal(servers[0].asked.filter(m => m === 'agentSession.options').length, 1)
  // The next turn is on a model with another window.
  options.window.window.tokens = 1_000_000
  pages.window = running(estimate(200_000), 't2')
  assert.equal(await after(servers[0]), '☀ Clear 20% ◕ Cache 60m')
})

test('a turn without a response, failed or a mere command, does not warm the cache of a server chat', async t => {
  const ws = { id: 'r::unanswered' }, pages = { unanswered: page(100_000, ago(180)) }
  serve({ id: 'h', state: 'on', chats: [chat(ws, 'unanswered')], pages })
  const { look, after } = start(t, one), cold = '☁ Cloudy 25% ❄ Cache cold since ' + hhmm(ago(120))
  assert.equal(await look(ws), cold)
  const ends = turn => {
    pages.unanswered = page(100_000, ago(1))
    Object.assign(pages.unanswered.latestTurn.turn, turn)
    return after(servers[0])
  }
  assert.equal(await ends({ outcome: 'failure', durationMs: 5000 }), cold)
  assert.equal(await ends({ outcome: 'success', durationMs: 109 }), cold)
  // The shortest answer seen.
  assert.equal(await ends({ outcome: 'success', durationMs: 1384 }), '☁ Cloudy 25% ◕ Cache 59m')
})

test('a report that comes just after its turn ended still shows, for a server chat', async t => {
  const ws = { id: 'r::ended' }, pages = { ended: page(100_000, ago(10)) }
  serve({ id: 'j', state: 'on', chats: [chat(ws, 'ended')], pages })
  const { look, after } = start(t, one)
  await look(ws)
  const ends = (turn, ...items) => {
    pages.ended = { items, latestTurn: { itemId: 't', turn: { state: 'completed', ...turn } } }
    return after(servers[0])
  }
  const reports = tokens => {
    pages.ended.latestTurn.turn.contextUsage = page(tokens, ago(1)).latestTurn.turn.contextUsage
    return after(servers[0])
  }
  assert.equal(await ends({ durationMs: 109 }), '☁ Cloudy 25% ◕ Cache 50m')
  assert.equal(await reports(120_000), '☁ Cloudy 30% ◕ Cache 50m')
  const compaction = { observedAt: ago(1), body: { presentation: 'compaction' }, turnScope: { turnItemId: 't' } }, cold = '❄ Cache cold since ' + hhmm(ago(1))
  assert.equal(await ends({ contextUsage: { used: { kind: 'unknown', capturedAt: ago(1) } } }, compaction), cold)
  assert.equal(await reports(40_000), '☀ Clear 10% ' + cold)
})

test('a server that goes away takes its chats off the bar until it is back', async t => {
  t.mock.method(console, 'error', () => {})
  const ws = { id: 'r::away' }
  serve({ id: 'd', state: 'on', chats: [chat(ws, 'away')], pages: { away: page(100_000, ago(10)) } })
  const { look, shown, wait, drawn } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  servers[0].state = 'off'
  servers[0].socket.emit('close', 1006)
  assert.equal(await shown(), '')
  drawn.length = 0
  assert.equal(await wait(10_000), '')
  // No flash of the last figures on a try that fails.
  assert.deepEqual(drawn, [])
  servers[0].state = 'on'
  assert.equal(await wait(10_000), '☁ Cloudy 25% ◕ Cache 49m')
  // Orca ends a subscription it lost a frame of.
  const [id] = servers[0].subs.keys()
  servers[0].socket.emit('message', JSON.stringify({ id, ok: true, result: { type: 'end' } }))
  assert.equal(await shown(), '')
  assert.equal(await wait(10_000), '☁ Cloudy 25% ◕ Cache 49m')
})

test('a server that never answers is given up, with the last chat off the bar', async t => {
  t.mock.method(console, 'error', () => {})
  serve({ id: 'e', state: 'silent' })
  const { look, wait } = start(t, one)
  assert.equal(await look(one), '☀ Clear 21% ◕ Cache 50m')
  assert.equal(await look({ id: 'r::silent' }), '')
  await wait(4000)
  assert.ok(servers[0].socket.closed)
})

test('a connection that died without a word, as in sleep, is noticed by its missing pings', async t => {
  t.mock.method(console, 'error', () => {})
  const ws = { id: 'r::mute' }
  serve({ id: 'g', state: 'mute', chats: [chat(ws, 'mute')], pages: { mute: page(100_000, ago(10)) } })
  const { look, wait } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  servers[0].state = 'off'
  assert.equal(await wait(45_000), '')
  assert.ok(servers[0].socket.closed)
})

test('the connection to a server closes a minute after its chat left the view', async t => {
  const ws = { id: 'r::left' }
  serve({ id: 'f', state: 'on', chats: [chat(ws, 'left')], pages: { left: page(100_000, ago(10)) } })
  const { look, wait } = start(t, one)
  await look(ws)
  await look(one)
  assert.equal(servers[0].subs.size, 0)
  await wait(30_000)
  // Back in view, and out again: the minute starts anew.
  await look(ws)
  await look(one)
  await wait(59_000)
  assert.ok(!servers[0].socket.closed)
  await wait(1000)
  assert.ok(servers[0].socket.closed)
})

test('why the servers cannot be asked is logged once', async t => {
  servers.map = () => { throw new Error('moved') }
  t.after(() => delete servers.map)
  const logged = t.mock.method(console, 'error', () => {})
  const { look } = start(t, one), ws = { id: 'r::moved' }
  assert.equal(await look(ws), '')
  await look(one)
  assert.equal(await look(ws), '')
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [['Paired servers not asked: moved']])
})

test('the worker lives on when Orca refuses every call, and logs why once', async t => {
  t.after(deactivate)
  const logged = t.mock.method(console, 'error', () => {})
  let tick
  const refuse = async () => { throw new Error('no consent') }
  activate({ events: { on: (_, f) => (tick = f) }, settings: { get: refuse, onDidChange() {} }, host: { call: refuse } })
  await tick()
  await tick()
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [['Settings not read: no consent'], ['Workspace in focus not known: no consent'], ['Status bar not drawn: no consent']])
})

test('a workspace that is named late does not replace the one focused since', async t => {
  t.after(deactivate)
  const asked = [], drawn = []
  let changed
  activate({
    events: { on: (_, f) => (changed = f) }, settings: unset,
    host: { call: async (method, item) =>
      method === 'workspace.readContext' ? new Promise((resolve, reject) => asked.push({ resolve, reject }))
      : method === 'workspace.list' ? { workspaces: [] }
      : method === 'secrets.get' ? { value: '{"deviceId":"d"}' }
      : drawn.push(item) },
  })
  // asked[0] is activate's own, left unanswered.
  const well = changed(), fails = changed(), newest = changed()
  asked[3].resolve({ workspaceId: one.id })
  await newest
  await settled()
  const before = drawn.length
  assert.ok(before > 0)
  asked[1].resolve({ workspaceId: two.id })
  asked[2].reject(new Error('late'))
  await Promise.all([well, fails])
  await settled()
  assert.equal(drawn.length, before)
})

test('a request that cannot be sent ends only its connection', async t => {
  t.mock.method(console, 'error', () => {})
  t.after(() => delete here.breaks)
  const { shown, wait } = start(t, one)
  await shown()
  for (const breaks of ['hello', 'session.tabs.subscribe', 'agentSession.subscribe']) {
    here.breaks = breaks
    here.socket.emit('close', 1006)
    await shown()
    assert.equal(await wait(10_000), '', breaks)
    assert.ok(here.socket.closed, breaks)
    delete here.breaks
    assert.match(await wait(10_000), /Clear 21%/, breaks)
  }
})

test('a reply that cannot be read is logged without its text', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { shown } = start(t, one)
  await shown()
  here.socket.emit('message', 'SECRET chat text')
  assert.equal(await shown(), '')
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [["This machine's Orca not followed: a reply was not JSON"]])
})

test('a device that Orca cannot look up just now is tried again', async t => {
  t.mock.method(console, 'error', () => {})
  t.after(() => (here.state = 'on'))
  Object.assign(here, { state: 'refuses', why: 'registry_unavailable' })
  const { shown, wait } = start(t, one)
  assert.equal(await shown(), '')
  here.state = 'on'
  assert.equal(await wait(10_000), '☀ Clear 21% ◕ Cache 49m')
})

test('no timer is left when the worker stops while it waits to try again', async t => {
  t.mock.method(console, 'error', () => {})
  t.after(() => (here.state = 'on'))
  t.after(deactivate)
  here.state = 'off'
  const open = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout').length
  const before = open()
  activate({ events: { on() {} }, settings: unset, host: { call: async method =>
    method === 'workspace.readContext' ? { workspaceId: one.id } : method === 'workspace.list' ? { workspaces: [{ ...one, hostId: 'local' }] } : { value: '{"deviceId":"d"}' } } })
  await settled()
  // The clock and the wait.
  assert.equal(open(), before + 2)
  deactivate()
  await settled()
  assert.equal(open(), before)
})

// The last one: a refused device is not offered again until the next start.
test("a device that was revoked takes this machine's chats off the bar, and no other is made", async t => {
  const logged = t.mock.method(console, 'error', () => {})
  Object.assign(here, { state: 'refuses', why: 'device_revoked' })
  const { shown, wait } = start(t, one), waits = t.mock.method(timers, 'setTimeout')
  assert.equal(await shown(), '')
  const { socket } = here
  assert.equal(await wait(10_000), '')
  assert.equal(here.socket, socket)
  assert.equal(waits.mock.callCount(), 0)
  assert.match(logged.mock.calls.at(-1).arguments[0], /"Context Weather" was revoked/)
})
