// The worker as Orca runs it, against a fake Orca: files and SQLite are real, the host is not.
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settled } from 'node:timers/promises'
import { makeDb, putInFront, record, report, tempDir, used } from './fixtures.mjs'

const dir = tempDir()
// Before the worker loads, as it works out Orca's folder once. HOME and USERPROFILE keep it off the real ~/.claude.
process.env.ORCA_USER_DATA_PATH = process.env.HOME = process.env.USERPROFILE = dir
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
    ('s2', 'n2', ${record('answered', { workspaceId: 'p::' + two.path })}), ('s3', 'n3', ${record('compacted', { workspaceId: 'p::' + two.path })}),
    ('s4', 'n4', ${record('agy', { provider: 'antigravity', workspaceId: 'folder:agy' })});
  insert into agent_session_tabs values ('t1', 's1', 0), ('t2', 's2', 1), ('t3', 's3', 2), ('t4', 's4', 3);
  insert into journal_chat_state values ('s1', 'e'), ('s4', 'e');
  insert into journal_items values ('s1', 'e', 1, 1, 0, 1, 0, ${report(40_000, ago(30), 1_000_000)}),
    ('s1', 'e', 2, 2, 0, 1, 0, ${used({ kind: 'estimate', usage: {}, capturedAt: ago(10) })}),
    ('s4', 'e', 1, 1, 0, 1, 0, ${used({ kind: 'estimate', usage: { inputTokens: 300_000 }, capturedAt: ago(10) }, 1_000_000)});`)
putInFront(dir, ['t1'])
const transcript = (id, ...lines) => writeFileSync(join(dir, '.claude/projects/-p', id + '.jsonl'), lines.map(l => JSON.stringify(l) + '\n').join(''))
const answer = (at, tokens) => ({ type: 'assistant', timestamp: new Date(at), message: { usage: { input_tokens: tokens, cache_creation: { ephemeral_1h_input_tokens: 1 } } } })
mkdirSync(join(dir, '.claude/projects/-p'), { recursive: true })
transcript('n1', answer(ago(10), 84_000))
transcript('n2', answer(ago(10), 1000))
transcript('n3', answer(ago(20), 1000), { type: 'system', subtype: 'compact_boundary', timestamp: new Date(ago(5)) })

// Starts the worker at t0 with a workspace in focus. look() focuses another and returns what the bar shows then,
// wait() lets time pass; `asked` is every host method called, `orca` what the host has.
function start(t, focused) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: t0 })
  const items = {}, asked = [], settings = { agyCompactsAt: 512_000 }, orca = { workspaces: [one, two] }
  let changed, set
  activate({
    events: { on: (_, f) => (changed = f) },
    settings: { get: async key => settings[key], onDidChange: f => (set = f) },
    host: { call: async (method, item) => {
      asked.push(method)
      if (orca.refuses) throw new Error(orca.refuses)
      if (method === 'workspace.readContext') return { workspaceId: focused.id }
      if (method === 'workspace.list') return { workspaces: orca.workspaces }
      items[item.id] = item
    } },
  })
  t.after(deactivate)
  const shown = async () => {
    await settled()
    return ['context', 'cache'].map(id => items[id]).filter(i => i?.visible).map(i => i.text.replace(/[\uFE0E\u00A0]/g, '')).join(' ')
  }
  const look = workspace => { focused = workspace; changed(); return shown() }
  const wait = ms => { t.mock.timers.tick(ms); return shown() }
  // The person changes a setting of the plugin.
  const setting = (key, value) => { settings[key] = value; set({ key }); return shown() }
  return { look, shown, wait, setting, asked, orca }
}

test('a chat shows without any event, and counts down without asking Orca anything but to draw', async t => {
  const { shown, wait, asked } = start(t, one)
  assert.equal(await shown(), '☀ Clear 21% ◕ Cache 50m')
  asked.length = 0
  assert.equal(await wait(5 * 60_000), '☀ Clear 21% ◕ Cache 45m')
  assert.deepEqual([...new Set(asked)], ['statusBar.update'])
})

test('the chat in front shows, also when another one was used later, and a tab switch within a second', async t => {
  putInFront(dir, ['t1', 't2'], 't3')
  t.after(() => putInFront(dir, ['t1']))
  const { look, wait } = start(t, one)
  assert.equal(await look(two), '◕ Cache 50m')
  putInFront(dir, ['t1', 't3'], 't2')
  assert.equal(await wait(1000), '❄ Cache cold since ' + hhmm(ago(5)))
  // A terminal, or a chat of another agent.
  putInFront(dir, ['t1', 'terminal'])
  assert.equal(await wait(1000), '')
})

test('a workspace on a server, one without a chat, or none in focus shows nothing', async t => {
  const { look, orca } = start(t, one)
  // A server may have the same folder, or even the same id.
  orca.workspaces = [one, { ...one, id: 'identity:there', hostId: 'runtime:r' }, { id: 'p::' + one.path, path: one.path, hostId: 'ssh:h' }]
  for (const id of ['identity:there', 'p::' + one.path, 'identity:unlisted', 'p::/empty', undefined]) {
    assert.equal(await look(one), '☀ Clear 21% ◕ Cache 50m')
    assert.equal(await look({ id }), '', id)
  }
})

test('a git worktree too new for the list shows once it is in there', async t => {
  const { shown, wait, orca } = start(t, one)
  orca.workspaces = []
  assert.equal(await shown(), '')
  orca.workspaces = [one]
  assert.equal(await wait(1000), '☀ Clear 21% ◕ Cache 49m')
})

test('the limit an Antigravity chat counts up to is the one set, at once', async t => {
  putInFront(dir, ['t4'])
  t.after(() => putInFront(dir, ['t1']))
  const { look, setting } = start(t, one)
  assert.equal(await look({ id: 'folder:agy' }), '☂ Showers 59%')
  assert.equal(await setting('agyCompactsAt', 750_000), '☁ Cloudy 40%')
})

for (const [name, path] of [['chats', 'agent-session-domain.db'], ['layout', 'orca-profile-index.json'], ['tabs', 'profiles/p/profile-state.db']])
  test(`without Orca's ${name} nothing shows until it is back, and why is logged once`, async t => {
    const logged = t.mock.method(console, 'error', () => {}), at = join(dir, path)
    const { shown, wait } = start(t, one)
    assert.equal(await shown(), '☀ Clear 21% ◕ Cache 50m')
    renameSync(at, at + '.away')
    assert.equal(await wait(1000), '')
    assert.equal(await wait(1000), '')
    renameSync(at + '.away', at)
    assert.equal(await wait(1000), '☀ Clear 21% ◕ Cache 49m')
    assert.ok(logged.mock.callCount() <= 1)
  })

test('the worker lives on when Orca refuses every call, and logs why once', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { shown, wait, orca } = start(t, one)
  orca.refuses = 'no consent'
  await shown()
  await wait(1000)
  assert.deepEqual(logged.mock.calls.map(c => c.arguments[0]).sort(), ['Chat in front not known: no consent', 'Status bar not drawn: no consent'])
  delete orca.refuses
  assert.equal(await wait(1000), '☀ Clear 21% ◕ Cache 49m')
})

test('a workspace that is named late does not replace the one focused since', async t => {
  t.after(deactivate)
  const asked = [], drawn = []
  let changed
  activate({
    events: { on: (_, f) => (changed = f) },
    settings: { get: async () => 512_000, onDidChange() {} },
    host: { call: async (method, item) =>
      method === 'workspace.readContext' ? new Promise((resolve, reject) => asked.push({ resolve, reject }))
      : method === 'workspace.list' ? { workspaces: [one, two] }
      : drawn.push(item.visible) },
  })
  await settled()
  const late = asked.splice(0)
  changed()
  late[0].resolve({ workspaceId: one.id })
  late[1].reject(new Error('late'))
  await settled()
  assert.deepEqual(drawn, [])
  asked[0].resolve({ workspaceId: one.id })
  await settled()
  assert.deepEqual(drawn, [true, true])
})
