// The worker as Orca runs it, against a fake Orca: files and SQLite are real, the host and the servers are not.
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settled } from 'node:timers/promises'
import { fakeServers, makeDb, putInFront, record, report, tempDir, used } from './fixtures.mjs'

const dir = tempDir()
// Before the worker loads, as it works out Orca's folder once. HOME and USERPROFILE keep it off the real ~/.claude.
process.env.ORCA_USER_DATA_PATH = process.env.HOME = process.env.USERPROFILE = dir
const servers = fakeServers(dir)
const { default: activate, deactivate } = await import('./worker.mjs')

const t0 = Date.parse('2026-12-10T10:00:00Z')
const ago = min => t0 - min * 60_000
const hhmm = ms => new Date(ms).toTimeString().slice(0, 5)

// Two workspaces on this machine: `one` with a chat whose running turn has another window than the last one had,
// `two` with a chat that answered and a later one that was compacted.
const one = { id: 'identity:one', path: join(dir, 'one'), hostId: null }, two = { id: 'identity:two', path: join(dir, 'two'), hostId: 'local' }
const db = join(dir, 'agent-session-domain.db')
makeDb(db, `
  insert into agent_session_records values ('s1', 'n1', ${record('one', { workspaceId: 'p::' + one.path })}),
    ('s2', 'n2', ${record('answered', { workspaceId: 'p::' + two.path })}), ('s3', 'n3', ${record('compacted', { workspaceId: 'p::' + two.path })});
  insert into agent_session_tabs values ('t1', 's1', 0), ('t2', 's2', 1), ('t3', 's3', 2);
  insert into journal_chat_state values ('s1', 'e');
  insert into journal_items values ('s1', 'e', 1, 1, 0, 1, 0, ${report(40_000, ago(30), 1_000_000)}),
    ('s1', 'e', 2, 2, 0, 1, 0, ${used({ kind: 'estimate', usage: {}, capturedAt: ago(10) })});`)
putInFront(dir)
const transcript = (id, ...lines) => writeFileSync(join(dir, '.claude/projects/-p', id + '.jsonl'), lines.map(l => JSON.stringify(l) + '\n').join(''))
const answer = (at, tokens) => ({ type: 'assistant', timestamp: new Date(at), message: { usage: { input_tokens: tokens, cache_creation: { ephemeral_1h_input_tokens: 1 } } } })
mkdirSync(join(dir, '.claude/projects/-p'), { recursive: true })
transcript('n1', answer(ago(10), 84_000))
transcript('n2', answer(ago(10), 1000))
transcript('n3', answer(ago(20), 1000), { type: 'system', subtype: 'compact_boundary', timestamp: new Date(ago(5)) })

// Starts the worker at t0 with a workspace in focus. look() focuses another and returns what the bar shows after that tick;
// `drawn` is every text drawn since.
function start(t, focused) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: t0 })
  const items = {}, drawn = []
  let tick
  activate({
    events: { on: (_, f) => (tick = f) },
    host: { call: async (method, item) => {
      if (method === 'workspace.readContext') return { workspaceId: focused.id }
      if (method === 'workspace.list') return { workspaces: [one, two, focused] }
      items[item.id] = item
      if (item.visible) drawn.push(item.text)
    } },
  })
  t.after(deactivate)
  const shown = () => ['context', 'cache'].map(id => items[id]).filter(i => i?.visible).map(i => i.text.replace(/[\uFE0E\u00A0]/g, '')).join(' ')
  const look = async workspace => {
    focused = workspace
    drawn.length = 0
    await tick()
    return shown()
  }
  return { look, shown, drawn }
}

// A server's chat in `workspace` (agent.list's entry), and its history page with `tokens` used of 400k at `at`.
const chat = (workspace, orcaSessionId, more) => ({ worktreeId: workspace.id, kind: 'chat', agent: 'claude', orcaSessionId, state: 'done', updatedAt: 1, ...more })
const page = (tokens, at) => ({ items: [], latestTurn: { itemId: 't', turn: { state: 'done', contextUsage: { used: { kind: 'report', usedTokens: tokens, windowTokens: 400_000, capturedAt: at } } } } })
const running = (contextUsage, itemId = 't') => ({ items: [], latestTurn: { itemId, turn: { state: 'running', contextUsage } } })
const estimate = tokens => ({ used: { kind: 'estimate', usage: { cacheReadInputTokens: tokens }, capturedAt: ago(0) } })
const serve = (...list) => servers.splice(0, Infinity, ...list.map(s => ({ agents: [], pages: {}, ...s })))

test('a chat on this machine shows without any event, and counts down', async t => {
  const { shown } = start(t, one)
  await settled()
  assert.equal(shown(), '☀ Clear 21% ◕ Cache 50m')
  t.mock.timers.tick(5 * 60_000)
  await settled()
  assert.equal(shown(), '☀ Clear 21% ◕ Cache 45m')
})

test('of two chats the one compacted last shows', async t => {
  assert.equal(await start(t, one).look(two), '❄ Cache cold since ' + hhmm(ago(5)))
})

test('the chat in front shows, also when another one was used later', async t => {
  t.after(() => putInFront(dir))
  const { look } = start(t, one)
  putInFront(dir, ['t1', 't2'], 't3')
  assert.equal(await look(two), '◕ Cache 50m')
  putInFront(dir, ['t1', 't3'], 't2')
  assert.equal(await look(two), '❄ Cache cold since ' + hhmm(ago(5)))
})

test('a tab switch shows within a second', async t => {
  t.after(() => putInFront(dir))
  putInFront(dir, ['t2'])
  const { look, shown } = start(t, one)
  assert.equal(await look(two), '◕ Cache 50m')
  putInFront(dir, ['t3'])
  t.mock.timers.tick(1000)
  await settled()
  assert.equal(shown(), '❄ Cache cold since ' + hhmm(ago(5)))
})

test("a server's chat in front shows, also right after a switch while all are idle", async t => {
  const ws = { id: 'r::front' }, agy = estimate(100_000)
  agy.window = { tokens: 400_000 }
  serve({ id: 'front', state: 'on', front: 'c', agents: [chat(ws, 'c'), chat(ws, 'a', { agent: 'antigravity' })],
    pages: { c: page(40_000, ago(10)), a: { items: [], latestTurn: { itemId: 't', turn: { state: 'completed', contextUsage: agy } } } } })
  const { look } = start(t, one)
  assert.equal(await look(ws), '☀ Clear 10% ◕ Cache 50m')
  servers[0].front = 'a'
  assert.equal(await look(ws), '☁ Cloudy 25%')
  assert.equal(servers[0].asked.filter(m => m === 'agentSession.history').length, 2)
})

test("without Orca's layout the chat used last shows", async t => {
  const index = join(dir, 'orca-profile-index.json')
  renameSync(index, index + '.away')
  t.after(() => renameSync(index + '.away', index))
  t.mock.method(console, 'error', () => {})
  assert.equal(await start(t, one).look(two), '❄ Cache cold since ' + hhmm(ago(5)))
})

test('the same path on another machine does not show the chat of this one', async t => {
  serve()
  assert.equal(await start(t, one).look({ ...one, id: 'identity:there', hostId: 'ssh:h' }), '')
})

test('a workspace of this machine without a chat, or none in focus, shows nothing and asks no server', async t => {
  serve({ id: 'i', state: 'on' })
  const { look } = start(t, one)
  assert.equal(await look({ id: 'p::/empty', path: '/empty', hostId: 'local' }), '')
  assert.equal(await look({}), '')
  assert.equal(servers[0].asked, undefined)
})

test("an unreadable DB shows as 'Cache ?' alone", async t => {
  const { look } = start(t, one)
  await look(one)
  renameSync(db, db + '.away')
  t.after(() => renameSync(db + '.away', db))
  assert.equal(await look(two), '○ Cache ?')
})

test("a server's Claude chat shows beside a new one without usage, while other servers are off or silent", async t => {
  const ws = { id: 'r::others' }
  serve({ id: 'a-off', state: 'off' }, { id: 'a-silent', state: 'silent' }, { id: 'a-empty', state: 'on' }, {
    id: 'a-on', state: 'on',
    agents: [chat(ws, 'x', { agent: 'codex' }), chat(ws, 'y', { kind: 'terminal' }), chat(ws, 'new'), chat(ws, 'c')],
    pages: { x: page(300_000, ago(1)), y: page(300_000, ago(1)), c: page(100_000, ago(10)) },
  })
  assert.equal(await start(t, one).look(ws), '☁ Cloudy 25% ◕ Cache 50m')
})

test("a server's Antigravity chat shows its context alone, and is asked again only after an update", async t => {
  const ws = { id: 'r::agy' }, agent = chat(ws, 'agy', { agent: 'antigravity' }), done = estimate(100_000)
  done.window = { tokens: 400_000 }
  serve({ id: 'agy', state: 'on', agents: [agent], pages: { agy: { items: [], latestTurn: { itemId: 't', turn: { state: 'completed', contextUsage: done } } } } })
  const { look } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25%')
  assert.equal(await look(ws), '☁ Cloudy 25%')
  assert.deepEqual(servers[0].asked, ['agent.list', 'session.tabs.list', 'agentSession.history', 'agent.list', 'session.tabs.list'])
})

test("a server chat keeps its figures when a turn starts, then follows the turn's estimate", async t => {
  const ws = { id: 'r::turn' }, agent = chat(ws, 'turn'), pages = { turn: page(100_000, ago(10)) }
  serve({ id: 'b', state: 'on', agents: [agent], pages })
  const { look } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  agent.state = 'working'
  pages.turn = running()
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  pages.turn = running(estimate(200_000))
  assert.equal(await look(ws), '☂ Showers 50% ◕ Cache 60m')
})

test("a running server chat counts by the window in its options, asked for once a turn", async t => {
  const ws = { id: 'r::window' }, pages = { window: running(estimate(100_000)) }, windows = { window: 400_000 }
  serve({ id: 'k', state: 'on', agents: [chat(ws, 'window', { state: 'working' })], pages, windows })
  const { look } = start(t, one)
  // First seen mid-turn.
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 60m')
  pages.window = running(estimate(200_000))
  assert.equal(await look(ws), '☂ Showers 50% ◕ Cache 60m')
  assert.equal(servers[0].asked.filter(m => m === 'agentSession.options').length, 1)
  // The next turn is on a model with another window.
  windows.window = 1_000_000
  pages.window = running(estimate(200_000), 't2')
  assert.equal(await look(ws), '☀ Clear 20% ◕ Cache 60m')
})

test('a turn without a response, failed or a mere command, does not warm the cache of a server chat', async t => {
  const ws = { id: 'r::unanswered' }, agent = chat(ws, 'unanswered'), pages = { unanswered: page(100_000, ago(180)) }
  serve({ id: 'h', state: 'on', agents: [agent], pages })
  const { look } = start(t, one), cold = '☁ Cloudy 25% ❄ Cache cold since ' + hhmm(ago(120))
  assert.equal(await look(ws), cold)
  const after = turn => {
    agent.updatedAt++
    pages.unanswered = page(100_000, ago(1))
    Object.assign(pages.unanswered.latestTurn.turn, turn)
    return look(ws)
  }
  assert.equal(await after({ outcome: 'failure', durationMs: 5000 }), cold)
  assert.equal(await after({ outcome: 'success', durationMs: 109 }), cold)
  // The shortest answer seen.
  assert.equal(await after({ outcome: 'success', durationMs: 1384 }), '☁ Cloudy 25% ◕ Cache 59m')
})

test('a report that comes just after its turn ended still shows, for a server chat', async t => {
  const ws = { id: 'r::ended' }, agent = chat(ws, 'ended'), pages = { ended: page(100_000, ago(10)) }
  serve({ id: 'j', state: 'on', agents: [agent], pages })
  const { look } = start(t, one)
  await look(ws)
  const ends = (turn, ...items) => {
    agent.updatedAt++
    pages.ended = { items, latestTurn: { itemId: 't', turn: { state: 'completed', ...turn } } }
    return look(ws)
  }
  // updatedAt stays as it is.
  const reports = tokens => {
    pages.ended.latestTurn.turn.contextUsage = page(tokens, ago(1)).latestTurn.turn.contextUsage
    return look(ws)
  }
  assert.equal(await ends({ durationMs: 109 }), '☁ Cloudy 25% ◕ Cache 50m')
  assert.equal(await reports(120_000), '☁ Cloudy 30% ◕ Cache 50m')
  const compaction = { observedAt: ago(1), body: { presentation: 'compaction' }, turnScope: { turnItemId: 't' } }, cold = '❄ Cache cold since ' + hhmm(ago(1))
  assert.equal(await ends({ contextUsage: { used: { kind: 'unknown', capturedAt: ago(1) } } }, compaction), cold)
  assert.equal(await reports(40_000), '☀ Clear 10% ' + cold)
})

test("an idle server chat's history is asked for again only after it changed", async t => {
  const ws = { id: 'r::idle' }, agent = chat(ws, 'idle'), pages = { idle: page(100_000, ago(10)) }
  serve({ id: 'c', state: 'on', agents: [agent], pages })
  const { look } = start(t, one)
  await look(ws)
  await look(ws)
  assert.deepEqual(servers[0].asked, ['agent.list', 'session.tabs.list', 'agentSession.history', 'agent.list', 'session.tabs.list'])
  agent.updatedAt = 2
  pages.idle = page(200_000, ago(0))
  assert.equal(await look(ws), '☂ Showers 50% ◕ Cache 60m')
})

test('a server that goes away takes its chats off the bar until it is back', async t => {
  const ws = { id: 'r::away' }
  serve({ id: 'd', state: 'on', agents: [chat(ws, 'away')], pages: { away: page(100_000, ago(10)) } })
  const { look, drawn } = start(t, one)
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
  servers[0].state = 'off'
  servers[0].socket.emit('close', 1006)
  assert.equal(await look(ws), '')
  // The last figures are drawn while the server is asked, but must not flash again on every tick after it failed.
  assert.equal(drawn.length, 2)
  await look(ws)
  assert.deepEqual(drawn, [])
  servers[0].state = 'on'
  assert.equal(await look(ws), '☁ Cloudy 25% ◕ Cache 50m')
})

test('a server that never answers is given up before the next tick, with the last chat off the bar', async t => {
  serve({ id: 'e', state: 'silent' })
  const { look, shown } = start(t, one)
  assert.equal(await look(one), '☀ Clear 21% ◕ Cache 50m')
  const looking = look({ id: 'r::silent' })
  await settled()
  assert.equal(shown(), '')
  t.mock.timers.tick(4999)
  assert.equal(await looking, '')
  assert.ok(servers[0].socket.closed)
})

test('a server that hangs up between two requests is given up at once', async t => {
  const ws = { id: 'r::drops' }
  serve({ id: 'g', state: 'drops', agents: [chat(ws, 'drops')], pages: { drops: page(100_000, ago(10)) } })
  assert.equal(await start(t, one).look(ws), '')
})

test('the connection to a server closes a minute after its chat left the view', async t => {
  const ws = { id: 'r::left' }
  serve({ id: 'f', state: 'on', agents: [chat(ws, 'left')], pages: { left: page(100_000, ago(10)) } })
  const { look } = start(t, one)
  await look(ws)
  // The minute starts anew with every request.
  t.mock.timers.tick(30_000)
  await look(ws)
  await look(one)
  t.mock.timers.tick(59_000)
  assert.ok(!servers[0].socket.closed)
  t.mock.timers.tick(1000)
  assert.ok(servers[0].socket.closed)
})

test('why the servers cannot be asked is logged once', async t => {
  servers.map = () => { throw new Error('moved') }
  t.after(() => delete servers.map)
  const logged = t.mock.method(console, 'error', () => {})
  const { look } = start(t, one), ws = { id: 'r::moved' }
  assert.equal(await look(ws), '')
  assert.equal(await look(ws), '')
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [['Paired servers not asked: moved']])
})

test('the worker lives on when Orca refuses every call, and logs why once', async t => {
  t.after(deactivate)
  const logged = t.mock.method(console, 'error', () => {})
  let tick
  activate({ events: { on: (_, f) => (tick = f) }, host: { call: async () => { throw new Error('no consent') } } })
  await tick()
  await tick()
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [['Status bar not drawn: no consent']])
})

test('an overtaken tick draws nothing, whether it ends well or fails', async t => {
  t.after(deactivate)
  const asked = [], drawn = []
  let tick
  activate({
    events: { on: (_, f) => (tick = f) },
    host: { call: async (method, item) =>
      method === 'workspace.readContext' ? new Promise((resolve, reject) => asked.push({ resolve, reject }))
      : method === 'workspace.list' ? { workspaces: [] }
      : drawn.push(item) },
  })
  // asked[0] is activate's own tick, left unanswered.
  const well = tick(), fails = tick(), newest = tick()
  asked[3].resolve({})
  await newest
  const before = drawn.length
  assert.ok(before > 0)
  asked[1].resolve({})
  asked[2].reject(new Error('late'))
  await Promise.all([well, fails])
  assert.equal(drawn.length, before)
})
