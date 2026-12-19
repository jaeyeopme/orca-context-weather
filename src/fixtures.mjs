// Stand-ins for Orca's databases that the tests share.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
