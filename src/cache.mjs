// Context and prompt cache of a chat: what Claude Code's transcripts tell of it, and how the status bar shows it.
import { existsSync, openSync, readFileSync, readSync, fstatSync, closeSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Orca's data folder (Electron's userData): Orca names it to its worker since 1.4.280, the rest is the default on each OS.
export const dataDir = (platform = process.platform, env = process.env, home = homedir()) =>
  env.ORCA_USER_DATA_PATH ? env.ORCA_USER_DATA_PATH
  : platform === 'darwin' ? join(home, 'Library/Application Support/orca')
  : platform === 'win32' ? join(env.APPDATA || join(home, 'AppData/Roaming'), 'orca')
  : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
const HOUR = 3600_000
export const AGENTS = ['claude', 'antigravity']
// agy's own compaction limit (max_token_limit in its checkpoint config) for the Gemini 4 models; Orca reports the model's 1M.
// shortcut: one limit for every agy chat, the person's setting when they moved it; read it per chat if agy starts to report it.
const AGY_COMPACTS_AT = 512_000
const TAIL_BYTES = 512 * 1024
// shortcut: gives up past 32MB from the end (shows plain "cache cold"); read the whole file if that turns up.
const MAX_TAIL_BYTES = 32 * 1024 * 1024

// Where Claude Code may keep transcripts: in the profile home Orca gives each managed account, and in ~/.claude.
function homes() {
  const profiles = join(dataDir(), 'claude-profiles')
  return [...(existsSync(profiles) ? readdirSync(profiles).map(p => join(profiles, p, 'home')) : []), join(homedir(), '.claude')]
}

export function findTranscript(id, from = homes()) {
  for (const root of from.flatMap(home => [join(home, 'projects'), join(home, '.claude/projects')])) {
    if (!existsSync(root)) continue
    for (const dir of readdirSync(root)) {
      const f = join(root, dir, id + '.jsonl')
      if (existsSync(f)) return f
    }
  }
  return null
}

// The last `bytes` of the file; whole: nothing is left before them.
function tail(file, bytes) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, bytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return { text: buf.toString('utf8'), whole: len === size }
  } finally { closeSync(fd) }
}

// The main thread's last API response: { lastAt, ttlMs, tokens } (tokens: the context it filled),
// { compacted: true, compactedAt } when a /compact came after it (new context, new cache), null when there is none.
export function cacheOf(text) {
  let last = null, ttlMs = null
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"usage"') && !line.includes('"compact_boundary"')) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (last === null && e.subtype === 'compact_boundary') return { compacted: true, compactedAt: Date.parse(e.timestamp) }
    const usage = e?.message?.usage
    // <synthetic>: not a response of the model but a record Claude Code adds, mostly a tool call made inside a script, or an API error.
    if (e.type !== 'assistant' || e.isSidechain || !usage || e.message.model === '<synthetic>') continue
    if (last === null) {
      const n = k => (typeof usage[k] === 'number' ? usage[k] : 0)
      last = { lastAt: Date.parse(e.timestamp), tokens: n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens') }
    }
    const cc = usage.cache_creation
    if (cc?.ephemeral_1h_input_tokens > 0) ttlMs = HOUR
    else if (cc?.ephemeral_5m_input_tokens > 0) ttlMs = 5 * 60_000
    if (ttlMs) break
  }
  return last === null ? null : { ...last, ttlMs: ttlMs ?? HOUR }
}

// Context fill, { tokens, window }: the transcript's figure when it is newer than Orca's per-turn report
// (so it moves within a long turn), against the turn's window (the compaction window). null when unknown.
export function contextFill(usage, cache) {
  const used = usage?.used, window = usage?.window?.tokens
  // After a /compact only a report taken since then describes the new context.
  const reported = used?.kind === 'report' && used.capturedAt >= (cache?.compactedAt ?? cache?.lastAt ?? 0)
  const tokens = reported ? used.usedTokens : cache?.tokens
  return tokens > 0 && window > 0 ? { tokens, window } : null
}

// file → what it gave at that size and mtime: with nothing new nothing is read (a long tail without a response cost tens of MB each time).
const read = new Map()

// What the transcript of a Claude session tells, as cacheOf gives it.
export function sessionCache(id, from) {
  const file = findTranscript(id, from)
  if (!file) return null
  const { size, mtimeMs } = statSync(file)
  const seen = read.get(file)
  if (seen?.size === size && seen.mtimeMs === mtimeMs) return seen.cache
  // A single tool result or record line can be hundreds of KB, so read further back until something turns up.
  for (let bytes = TAIL_BYTES; ; bytes *= 4) {
    const { text, whole } = tail(file, bytes)
    const cache = cacheOf(text)
    if (cache || whole || bytes >= MAX_TAIL_BYTES) {
      read.set(file, { size, mtimeMs, cache })
      return cache
    }
  }
}

const mins = ms => ms >= 60_000 ? Math.floor(ms / 60_000) + 'm' : Math.max(1, Math.floor(ms / 1000)) + 's'

// Context forecast. U+FE0E asks for the text glyph, not a colour emoji,
// so every symbol sits at the text's size. No colour: Orca tones a whole item and has no colour per band.
const T = '\uFE0E'
// Icon to text: a space plus a no-break space, which HTML doesn't collapse. One space looks cramped.
const GAP = ' \u00A0'
const FORECAST = [
  { upTo: 25, icon: '☀' + T, word: 'Clear' },
  { upTo: 50, icon: '☁' + T, word: 'Cloudy' },
  { upTo: 75, icon: '☂' + T, word: 'Showers' },
  { upTo: 90, icon: '☇' + T, word: 'Storm' },
  { upTo: Infinity, icon: '↯' + T, word: 'Compact soon' },
]
// The cache icon empties as its time runs out: a third of the TTL per step, a snowflake once cold.
const PIES = ['◔', '◑', '◕'], COLD = '❄' + T
const hhmm = ms => new Date(ms).toTimeString().slice(0, 5)
// From a day on the date: the time alone would read as today's.
const past = (ms, now) => now - ms < 24 * HOUR ? hhmm(ms) : new Date(ms).toLocaleDateString('en', { month: 'short', day: 'numeric' })

const short = n => (n >= 999_500 ? `${(n / 1e6).toFixed(1).replace('.0', '')}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

// The status bar items for the focused workspace's chat ({ context, cache } or null) at `now`, by item id.
// Two items, icon and text together: separate items sit ~20px apart in Orca. `agyCompactsAt`: where an Antigravity chat counts up to.
export function render(row, now, agyCompactsAt = AGY_COMPACTS_AT) {
  const hidden = { visible: false }
  if (!row) return { context: hidden, cache: hidden }
  let context = hidden
  if (row.context) {
    const { tokens } = row.context
    const window = row.agent === 'antigravity' ? Math.min(row.context.window, agyCompactsAt) : row.context.window
    const percent = Math.round((tokens / window) * 100)
    const f = FORECAST.find(b => percent < b.upTo)
    context = { visible: true, text: `${f.icon}${GAP}${f.word} ${percent}%`, tone: 'accent', tooltip: `${short(tokens)} / ${short(window)} of context` }
  }
  // Gemini's implicit cache has no set lifetime (seen gone after 10 minutes and alive after 30), so a countdown would be made up.
  if (row.agent === 'antigravity') return { context, cache: hidden }
  const expiresAt = row.cache?.lastAt ? row.cache.lastAt + row.cache.ttlMs : null
  const left = expiresAt === null ? -1 : expiresAt - now
  // Never '': Orca shows the plugin name for an empty tooltip.
  let cacheText, cacheTip = 'No cached prompt'
  if (left > 0) {
    cacheTip = `Expires ${hhmm(expiresAt)}`
    cacheText = `${PIES[Math.min(2, Math.floor((left / row.cache.ttlMs) * 3))]}${GAP}Cache ${mins(left)}`
  } else {
    const coldSince = expiresAt ?? row.cache?.compactedAt ?? null
    cacheText = `${COLD}${GAP}Cache cold` + (coldSince === null ? '' : ` since ${past(coldSince, now)}`)
    if (coldSince !== null) cacheTip = `Expired ${past(coldSince, now)}`
  }
  return { context, cache: { visible: true, text: cacheText, tone: 'accent', tooltip: cacheTip } }
}
