// Context and prompt cache of open Orca chats, read from Orca's session DB and, for Claude, Claude Code's transcripts.
import { existsSync, openSync, readFileSync, readSync, fstatSync, closeSync, readdirSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Orca's data folder (Electron's userData): Orca names it to its worker since 1.4.280, the rest is the default on each OS.
export const dataDir = (platform = process.platform, env = process.env, home = homedir()) =>
  env.ORCA_USER_DATA_PATH ? env.ORCA_USER_DATA_PATH
  : platform === 'darwin' ? join(home, 'Library/Application Support/orca')
  : platform === 'win32' ? join(env.APPDATA || join(home, 'AppData/Roaming'), 'orca')
  : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
const HOUR = 3600_000
const AGENTS = ['claude', 'antigravity']
// agy's own compaction limit (max_token_limit in its checkpoint config) for the Gemini 4 models; Orca reports the model's 1M.
// shortcut: one limit for every agy chat, the person's setting when they moved it; read it per chat if agy starts to report it.
const AGY_COMPACTS_AT = 512_000
const TAIL_BYTES = 512 * 1024
// shortcut: gives up past 32MB from the end (shows plain "cache cold"); read the whole file if that turns up.
const MAX_TAIL_BYTES = 32 * 1024 * 1024

// shortcut: reads Orca's internal DB (open tabs → the agent's session id); breaks if Orca changes its schema.
const QUERY = `select r.adopted_native_id as id,
  (select json_group_array(t.tab_id) from agent_session_tabs t where t.session_id = r.session_id) as tabs,
  json_extract(r.record_json, '$.provider') as agent,
  json_extract(r.record_json, '$.conversationName') as title,
  json_extract(r.record_json, '$.accountHome.path') as home,
  json_extract(r.record_json, '$.location.workspaceId') as workspaceId,
  -- The context of the newest turn with a window (a running one can still lack it), none from before a /clear,
  -- nor from before an Antigravity compaction, which no transcript tells of.
  (select json_extract(i.payload_json, '$.body.contextUsage')
     from journal_items i join journal_chat_state c on c.session_id = i.session_id and c.epoch = i.epoch
     where i.session_id = r.session_id and i.hidden = 0 and i.context_window = 1
       and i.sequence > max(
         coalesce((select max(x.sequence) from journal_items x
           where x.session_id = i.session_id and x.epoch = i.epoch and x.hidden = 0 and x.context_clear = 1), -1),
         -- A query of its own: joined to the one above by OR neither uses an index, 13 ms instead of 0.2.
         case json_extract(r.record_json, '$.provider') when 'antigravity' then coalesce((select max(x.sequence) from journal_items x
           where x.session_id = i.session_id and x.epoch = i.epoch and x.hidden = 0 and x.kind = 'status'
             and json_extract(x.payload_json, '$.body.presentation') = 'compaction'), -1) else -1 end)
     order by i.ordinal desc limit 1) as usage
from agent_session_records r where r.session_id in (select session_id from agent_session_tabs)`

// Opened and closed per call: no handle stays on Orca's DB, and it is still ~2 ms against ~9 ms for a sqlite3 process.
export function openChats(db = join(dataDir(), 'agent-session-domain.db')) {
  const conn = new DatabaseSync(db, { readOnly: true })
  try {
    return conn.prepare(QUERY).all().filter(r => AGENTS.includes(r.agent)).map(r => ({ ...r, tabs: JSON.parse(r.tabs), usage: JSON.parse(r.usage) }))
  } finally { conn.close() }
}

// Ids of the tabs in front on this machine, one per workspace: of a split one that of the pane in use.
// shortcut: no plugin API tells this, so it reads the layout Orca saves in the profile's DB; throws when Orca moves it or is too old to have it.
export function frontTabs(dir = dataDir()) {
  let activeProfileId
  // The parser's message quotes the file, which holds the person's account.
  try { ({ activeProfileId } = JSON.parse(readFileSync(join(dir, 'orca-profile-index.json'), 'utf8'))) } catch { throw new Error('orca-profile-index.json not readable') }
  const conn = new DatabaseSync(join(dir, 'profiles', activeProfileId, 'profile-state.db'), { readOnly: true })
  try {
    return new Set(conn.prepare(`select json_extract(g.value, '$.activeTabId') as tab from profile_state_document_parts p, json_each(p.payload) g
      where p.domain = 'workspaceSession' and p.part_key like '["tabGroups",%'
        and json_extract(g.value, '$.id') = coalesce((select json_extract(a.payload, '$') from profile_state_document_parts a
          where a.domain = p.domain and a.part_key = json_array('activeGroupIdByWorktree', json_extract(g.value, '$.worktreeId'))), json_extract(g.value, '$.id'))`).all().map(r => r.tab))
  } finally { conn.close() }
}

// Managed accounts keep the profile home in Orca, but transcripts may sit in ~/.claude too.
export function findTranscript({ id, home }) {
  const roots = [home && join(home, 'projects'), home && join(home, '.claude/projects'), join(homedir(), '.claude/projects')]
  for (const root of roots) {
    if (!root || !existsSync(root)) continue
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

// file → what it gave at that size and mtime: a tick with nothing new reads nothing (a long tail without a response cost tens of MB per tick).
const read = new Map()

// A chat's cache and the context it filled, as cacheOf gives them.
export function sessionCache(chat) {
  // Antigravity: Orca's report is the only source, always an estimate.
  if (chat.agent === 'antigravity') {
    const used = chat.usage?.used
    return used ? { lastAt: used.capturedAt, tokens: Object.values(used.usage ?? {}).reduce((a, b) => a + b, 0) } : null
  }
  // A new chat has no session id until Claude has started.
  const file = chat.id && findTranscript(chat)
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

// Chats of the focused workspace. `workspace` is its workspace.list entry ({ id, path, hostId }).
// Orca's DB names a workspace `<project>::<path>[::workspace:<id>]`, the host API a git worktree `identity:…`: that one is found by its path.
export function chatsIn(chats, workspace) {
  if (!workspace) return []
  // A workspace on another machine (`ssh:…`, `runtime:…`) has its chats there; Orca leaves hostId null for some local ones.
  if ((workspace.hostId ?? 'local') !== 'local') return []
  const exact = chats.filter(c => c.workspaceId === workspace.id)
  if (exact.length) return exact
  if (!workspace.id.startsWith('identity:') || !workspace.path) return []
  return chats.filter(c => c.workspaceId?.split('::')[1] === workspace.path && !c.workspaceId.includes('::workspace:'))
}

// What render takes of a chat: { agent, context, cache }.
export function rowOf(chat) {
  let cache = null
  // An unreadable transcript (it can go while it is read) counts as none.
  try { cache = sessionCache(chat) } catch {}
  const used = chat.usage?.used
  // shortcut: without a transcript the 1-hour cache is assumed, from Orca's report on; wrong for an account on the 5-minute one.
  if (!cache && chat.agent === 'claude' && used?.kind === 'report') cache = { lastAt: used.capturedAt, ttlMs: HOUR }
  return { agent: chat.agent, context: contextFill(chat.usage, cache), cache }
}

// The row of the chat in front in a workspace, null when something else is.
export function rowInFront(workspace) {
  const front = frontTabs()
  const chat = chatsIn(openChats(), workspace).find(c => c.tabs.some(t => front.has(t)))
  return chat ? rowOf(chat) : null
}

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
