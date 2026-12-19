// Run: node --test
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheOf, chatsIn, contextFill, dataDir, findTranscript, openChats, render, rowOf, sessionCache } from './cache.mjs'
import { makeDb, record, report, tempDir, used } from './fixtures.mjs'

const HOUR = 3600_000
const t0 = Date.parse('2026-12-09T10:00:00Z')
const line = (o) => JSON.stringify(o)
const usage = (timestamp, u, extra = {}) => line({ type: 'assistant', timestamp, ...extra, message: { usage: u } })
// The visible items' text, left to right, as the status bar shows them.
const plain = (items) => Object.values(items).filter(i => i.visible).map(i => i.text.replace(/[\uFE0E\u00A0]/g, '')).join(' ')
const ago = (min) => ({ lastAt: t0 - min * 60_000, ttlMs: HOUR })
const fill = (percent) => ({ tokens: percent * 4000, window: 400_000 })

test('cacheOf: last main-thread response, TTL from the last cache write', () => {
  const text = [
    usage('2026-12-09T09:00:00Z', { cache_creation: { ephemeral_5m_input_tokens: 10 } }),
    usage('2026-12-09T09:50:00Z', { cache_creation: { ephemeral_1h_input_tokens: 10 } }),
    usage('2026-12-09T09:58:00Z', { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 5, output_tokens: 4 }),
    usage('2026-12-09T09:59:00Z', { input_tokens: 99 }, { isSidechain: true }),
  ].join('\n')
  assert.deepEqual(cacheOf(text), { lastAt: Date.parse('2026-12-09T09:58:00Z'), tokens: 30, ttlMs: HOUR })
})

test('cacheOf: records Claude Code adds itself are not responses', () => {
  const added = line({ type: 'assistant', timestamp: '2026-12-09T09:59:00Z', message: { model: '<synthetic>', usage: { input_tokens: 0 } } })
  assert.equal(cacheOf(usage('2026-12-09T08:00:00Z', { input_tokens: 5 }) + '\n' + added).lastAt, Date.parse('2026-12-09T08:00:00Z'))
  assert.equal(cacheOf(added), null)
})

test('cacheOf: 5-minute cache, no write seen defaults to 1h, nothing is null', () => {
  assert.equal(cacheOf(usage('2026-12-09T09:00:00Z', { cache_creation: { ephemeral_5m_input_tokens: 1 } })).ttlMs, 5 * 60_000)
  assert.equal(cacheOf(usage('2026-12-09T09:00:00Z', { cache_read_input_tokens: 1 })).ttlMs, HOUR)
  assert.equal(cacheOf('not json\n'), null)
})

test('cacheOf: a /compact after the last response drops fill and cache', () => {
  const at = Date.parse('2026-12-09T09:58:30Z')
  const text = usage('2026-12-09T09:58:00Z', { input_tokens: 1 }) + '\n' + line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-09T09:58:30Z' })
  const compacted = cacheOf(text)
  assert.deepEqual(compacted, { compacted: true, compactedAt: at })
  const reported = capturedAt => ({ used: { kind: 'report', usedTokens: 1, capturedAt }, window: { tokens: 2 } })
  assert.equal(contextFill(reported(at - 1), compacted), null)
  // Orca's report from after the compaction is the new context.
  assert.deepEqual(contextFill(reported(at + 1), compacted), { tokens: 1, window: 2 })
  assert.equal(plain(render({ context: null, cache: compacted }, t0)), '❄ Cache cold since ' + new Date(at).toTimeString().slice(0, 5))
  // A response that only names the record is no /compact.
  assert.equal(cacheOf(line({ type: 'assistant', timestamp: '2026-12-09T09:59:00Z', message: { content: [{ input: { pattern: 'compact_boundary' } }], usage: { input_tokens: 7 } } })).tokens, 7)
  // A response after the /compact is the new context.
  assert.equal(cacheOf(text + '\n' + usage('2026-12-09T09:59:00Z', { input_tokens: 7 })).tokens, 7)
})

test('contextFill: the transcript wins when newer than the report, or while there is none', () => {
  const usage = { used: { kind: 'report', usedTokens: 100_000, capturedAt: Date.parse('2026-12-09T09:50:00Z') }, window: { tokens: 400_000 } }
  assert.deepEqual(contextFill(usage, { lastAt: Date.parse('2026-12-09T09:58:00Z'), tokens: 200_000 }), { tokens: 200_000, window: 400_000 })
  assert.deepEqual(contextFill(usage, { lastAt: Date.parse('2026-12-09T09:40:00Z'), tokens: 200_000 }), { tokens: 100_000, window: 400_000 })
  assert.deepEqual(contextFill({ used: { kind: 'estimate', usage: {}, capturedAt: 9 }, window: { tokens: 10 } }, { lastAt: 8, tokens: 5 }), { tokens: 5, window: 10 })
  // No transcript found: the report alone.
  assert.deepEqual(contextFill(usage, null), { tokens: 100_000, window: 400_000 })
  assert.equal(contextFill(null, { lastAt: 1, tokens: 5 }), null)
})

test('render: an Antigravity chat counts up to 512k, or the limit given, and has no cache item', () => {
  const agy = { agent: 'antigravity', context: { tokens: 300_000, window: 1_000_000 }, cache: ago(1) }
  assert.equal(plain(render(agy, t0)), '☂ Showers 59%')
  assert.equal(plain(render(agy, t0, 750_000)), '☁ Cloudy 40%')
  // Never past the window Orca reports.
  assert.equal(plain(render(agy, t0, 2_000_000)), '☁ Cloudy 30%')
  // A Claude chat has its own window.
  assert.equal(render({ context: fill(37), cache: ago(10) }, t0, 100_000).context.tooltip, '148k / 400k of context')
})

test('rowOf: a Claude chat without a readable transcript is taken for one on the 1-hour cache, a new one for cold', () => {
  const home = tempDir(), usage = { used: { kind: 'report', usedTokens: 100_000, capturedAt: t0 - 10 * 60_000 }, window: { tokens: 400_000 } }
  // Found, but can't be read.
  mkdirSync(join(home, 'projects/-p/folder.jsonl'), { recursive: true })
  for (const id of [null, 'nope-' + Date.now(), 'folder']) assert.equal(plain(render(rowOf({ agent: 'claude', id, home, usage }), t0)), '☁ Cloudy 25% ◕ Cache 50m')
  assert.equal(plain(render(rowOf({ agent: 'claude', id: null, home, usage: null }), t0)), '❄ Cache cold')
})

test('render: weather and countdown in two items, sizes in the tooltip', () => {
  assert.ok(Object.values(render(null, t0)).every(i => i.visible === false))
  const warm = render({ context: fill(37), cache: ago(10) }, t0)
  assert.equal(plain(warm), '☁ Cloudy 37% ◕ Cache 50m')
  assert.equal(warm.context.tooltip, '148k / 400k of context')
  assert.match(warm.cache.tooltip, /^Expires \d\d:\d\d$/)
  assert.deepEqual(Object.keys(warm), ['context', 'cache'])
  assert.ok(Object.values(warm).every(i => i.tone === 'accent'))
  assert.equal(plain(render({ context: fill(95), cache: ago(10) }, t0)), '↯ Compact soon 95% ◕ Cache 50m')
  assert.equal(plain(render({ cache: ago(30) }, t0)), '◑ Cache 30m')
  assert.equal(plain(render({ cache: ago(55) }, t0)), '◔ Cache 5m')
  const cold = render({ context: fill(10), cache: ago(120) }, t0)
  assert.match(plain(cold), /^☀ Clear 10% ❄ Cache cold since \d\d:\d\d$/)
  assert.match(cold.cache.tooltip, /^Expired \d\d:\d\d$/)
  // From a day on the date: the time alone would read as today's.
  assert.match(plain(render({ cache: ago(25 * 60 - 1) }, t0)), /^❄ Cache cold since \d\d:\d\d$/)
  const old = render({ cache: ago(25 * 60) }, t0)
  assert.match(plain(old), /^❄ Cache cold since Dec \d$/)
  assert.match(old.cache.tooltip, /^Expired Dec \d$/)
  assert.equal(plain(render({ cache: null }, t0)), '❄ Cache cold')
  assert.equal(render({ cache: null }, t0).cache.tooltip, 'No cached prompt')
  // Orca cuts status bar text at 64 characters.
  assert.ok(Object.values(render({ context: fill(95), cache: ago(120) }, t0)).every(i => !i.text || i.text.length <= 64))
})

test('render: where each forecast starts, and the last minute in seconds', () => {
  const at = (percent) => plain({ context: render({ context: fill(percent) }, t0).context })
  assert.deepEqual([24, 25, 49, 50, 74, 75, 89, 90, 100].map(at), ['☀ Clear 24%', '☁ Cloudy 25%', '☁ Cloudy 49%', '☂ Showers 50%', '☂ Showers 74%',
    '☇ Storm 75%', '☇ Storm 89%', '↯ Compact soon 90%', '↯ Compact soon 100%'])
  assert.equal(render({ context: { tokens: 500, window: 1_000_000 } }, t0).context.tooltip, '500 / 1M of context')
  assert.equal(plain(render({ cache: ago(59.5) }, t0)), '◔ Cache 30s')
  assert.match(plain(render({ cache: ago(60) }, t0)), /^❄ Cache cold since/)
})

test('chatsIn: the exact workspace id, for a git worktree the same folder but not a named workspace in it', () => {
  const chats = [
    { title: 'ws', workspaceId: 'p1::/w' },
    { title: 'obs', workspaceId: 'p2::/o' },
    { title: 'bike', workspaceId: 'p2::/o::workspace:x' },
    { title: 'folder', workspaceId: 'folder:f1' },
    { title: 'win', workspaceId: 'p3::C:\\Users\\a\\repo' },
  ]
  const titles = (ws) => chatsIn(chats, ws).map((c) => c.title)
  assert.deepEqual(titles({ id: 'p2::/o::workspace:x', path: '/o' }), ['bike'])
  assert.deepEqual(titles({ id: 'p2::/o', path: '/o' }), ['obs'])
  assert.deepEqual(titles({ id: 'identity:wt2:local:z', path: '/w' }), ['ws'])
  assert.deepEqual(titles({ id: 'identity:wt2:local:x', path: '/o' }), ['obs'])
  assert.deepEqual(titles({ id: 'identity:wt2:local:y', path: 'C:\\Users\\a\\repo' }), ['win'])
  assert.deepEqual(titles({ id: 'identity:wt2:local:z', path: '/w', hostId: 'local' }), ['ws'])
  assert.deepEqual(titles({ id: 'identity:wt2:h:z', path: '/w', hostId: 'ssh:h' }), [])
  assert.deepEqual(titles({ id: 'p1::/w', path: '/w', hostId: 'runtime:r' }), [])
  // Without a chat of its own a named workspace must not show the one of the folder it is in.
  assert.deepEqual(titles({ id: 'p1::/w::workspace:y', path: '/w', hostId: 'local' }), [])
  assert.deepEqual(titles({ id: 'folder:f1', path: undefined }), ['folder'])
  assert.deepEqual(titles({ id: 'identity:unlisted', path: undefined }), [])
  assert.deepEqual(titles(undefined), [])
})

test('an Antigravity chat: context from Orca\'s estimate, none from before a compaction, no cache item', () => {
  const db = join(tempDir(), 'orca.db'), agy = { provider: 'antigravity' }
  const estimate = inputTokens => used({ kind: 'estimate', usage: { inputTokens, outputTokens: 0 }, capturedAt: t0 }, 1_000_000)
  const compaction = "'" + JSON.stringify({ body: { kind: 'status', presentation: 'compaction' } }) + "'"
  makeDb(db, `
    insert into agent_session_records values ('s1', 'n1', ${record('open', agy)}), ('s2', 'n2', ${record('compacted', agy)}), ('s3', 'n3', ${record('claude')});
    insert into agent_session_tabs values ('t1', 's1', 0), ('t2', 's2', 1), ('t3', 's3', 2);
    insert into journal_chat_state values ('s1', 'e'), ('s2', 'e'), ('s3', 'e');
    insert into journal_items values
      ('s1', 'e', 1, 1, 0, 0, 0, ${compaction}), ('s1', 'e', 2, 2, 0, 1, 0, ${estimate(300_000)}),
      ('s2', 'e', 1, 1, 0, 1, 0, ${estimate(300_000)}), ('s2', 'e', 2, 2, 0, 0, 0, ${compaction}),
      ('s3', 'e', 1, 1, 0, 1, 0, ${estimate(300_000)}), ('s3', 'e', 2, 2, 0, 0, 0, ${compaction});`)
  const chats = openChats(db)
  const shown = chat => plain(render(rowOf(chat), t0))
  assert.deepEqual(chats.slice(0, 2).map(shown), ['☂ Showers 59%', ''])
  assert.equal(sessionCache(chats[0]).lastAt, t0)
  // Claude's compaction is told by its transcript, which keeps the window.
  assert.equal(chats[2].usage.window.tokens, 1_000_000)
})

test('sessionCache: finds the last response behind a line longer than the first read', () => {
  const home = tempDir()
  mkdirSync(join(home, 'projects', '-p'), { recursive: true })
  const big = line({ type: 'data-flow-records', blob: 'x'.repeat(2 * 1024 * 1024) })
  writeFileSync(join(home, 'projects', '-p', 'big.jsonl'), usage('2026-12-09T09:58:00Z', { input_tokens: 5 }) + '\n' + big + '\n')
  assert.equal(sessionCache({ id: 'big', home })?.tokens, 5)
})

test('sessionCache: a transcript is read again only when its size or time changed', () => {
  const home = tempDir()
  mkdirSync(join(home, 'projects/p'), { recursive: true })
  const file = join(home, 'projects/p/grow.jsonl')
  const line = tokens => JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { usage: { input_tokens: tokens } } }) + '\n'
  const after = (text, time) => {
    writeFileSync(file, text)
    utimesSync(file, time, time)
    return sessionCache({ id: 'grow', home })?.tokens
  }
  assert.equal(after(line(5), 1000), 5)
  assert.equal(after(line(6), 1000), 5)
  assert.equal(after(line(6), 2000), 6)
  assert.equal(after(line(6) + line(7), 2000), 7)
})

test('dataDir: Orca\'s folder on each OS', () => {
  assert.equal(dataDir('darwin', {}, '/Users/a'), join('/Users/a', 'Library/Application Support/orca'))
  assert.equal(dataDir('win32', { APPDATA: join('C:', 'Users', 'a', 'AppData', 'Roaming') }, 'x'), join('C:', 'Users', 'a', 'AppData', 'Roaming', 'orca'))
  assert.equal(dataDir('win32', {}, 'x'), join('x', 'AppData', 'Roaming', 'orca'))
  assert.equal(dataDir('linux', {}, '/home/a'), join('/home/a/.config/orca'))
  assert.equal(dataDir('darwin', { ORCA_USER_DATA_PATH: '/elsewhere' }, '/Users/a'), '/elsewhere')
  assert.equal(dataDir('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/a'), join('/cfg/orca'))
})

test('findTranscript: under the account home, in any project folder', () => {
  const home = tempDir()
  mkdirSync(join(home, 'projects', '-some-project'), { recursive: true })
  writeFileSync(join(home, 'projects', '-some-project', 'abc.jsonl'), '')
  assert.equal(findTranscript({ id: 'abc', home }), join(home, 'projects', '-some-project', 'abc.jsonl'))
  mkdirSync(join(home, '.claude/projects/-p'), { recursive: true })
  writeFileSync(join(home, '.claude/projects/-p/def.jsonl'), '')
  assert.equal(findTranscript({ id: 'def', home }), join(home, '.claude/projects/-p/def.jsonl'))
  assert.equal(findTranscript({ id: 'nope-' + Date.now(), home }), null)
})

test("openChats: open Claude tabs only, with the newest turn that has a window, none from before a /clear", () => {
  const db = join(tempDir(), 'orca.db')
  makeDb(db, `
    insert into agent_session_records values ('s1', 'n1', ${record('kept')}), ('s2', 'n2', ${record('codex', { provider: 'codex' })}),
      ('s3', 'n3', ${record('closed')}), ('s4', 'n4', ${record('cleared')}),
      ('s5', null, ${record('not started')});
    insert into agent_session_tabs values ('t1', 's1', 0), ('t2', 's2', 1), ('t4', 's4', 2), ('t5', 's5', 3);
    insert into journal_chat_state values ('s1', 'e2'), ('s4', 'e1');
    insert into journal_items values
      ('s1', 'e1', 9, 9, 0, 1, 0, ${report(999, 9)}),
      ('s1', 'e2', 1, 1, 0, 1, 0, ${report(100, 1)}),
      ('s1', 'e2', 2, 2, 0, 1, 0, ${report(200, 2)}),
      ('s1', 'e2', 3, 3, 1, 1, 0, ${report(300, 3)}),
      ('s1', 'e2', 4, 4, 0, 0, 0, ${report(400, 4)}),
      ('s1', 'e2', 6, 6, 1, 0, 1, '{}'),
      ('s4', 'e1', 1, 1, 0, 1, 0, ${report(500, 1)}),
      ('s4', 'e1', 2, 2, 0, 0, 1, '{}');`)
  const chats = openChats(db)
  assert.deepEqual(chats.map((c) => [c.title, c.id, c.usage?.used.usedTokens ?? null]), [['kept', 'n1', 200], ['cleared', 'n4', null], ['not started', null, null]])
  assert.equal(chats[0].usage.window.tokens, 400_000)
  assert.equal(chats[0].workspaceId, 'p::/w')
})
