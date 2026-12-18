// Run: node --test
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheOf, contextFill, dataDir, findTranscript, render, sessionCache } from './cache.mjs'
import { tempDir } from './fixtures.mjs'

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

test('sessionCache: finds the last response behind a line longer than the first read', () => {
  const home = tempDir()
  mkdirSync(join(home, 'projects', '-p'), { recursive: true })
  const big = line({ type: 'data-flow-records', blob: 'x'.repeat(2 * 1024 * 1024) })
  writeFileSync(join(home, 'projects', '-p', 'big.jsonl'), usage('2026-12-09T09:58:00Z', { input_tokens: 5 }) + '\n' + big + '\n')
  assert.equal(sessionCache('big', [home])?.tokens, 5)
})

test('sessionCache: a transcript is read again only when its size or time changed', () => {
  const home = tempDir()
  mkdirSync(join(home, 'projects/p'), { recursive: true })
  const file = join(home, 'projects/p/grow.jsonl')
  const line = tokens => JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { usage: { input_tokens: tokens } } }) + '\n'
  const after = (text, time) => {
    writeFileSync(file, text)
    utimesSync(file, time, time)
    return sessionCache('grow', [home])?.tokens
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
  assert.equal(findTranscript('abc', [home]), join(home, 'projects', '-some-project', 'abc.jsonl'))
  mkdirSync(join(home, '.claude/projects/-p'), { recursive: true })
  writeFileSync(join(home, '.claude/projects/-p/def.jsonl'), '')
  assert.equal(findTranscript('def', [home]), join(home, '.claude/projects/-p/def.jsonl'))
  assert.equal(findTranscript('nope', [home]), null)
})
