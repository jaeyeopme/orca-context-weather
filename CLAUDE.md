# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Orca plugin (`local.context-weather`): shows the focused workspace's Claude or Antigravity chat in the status bar as
`☀ Clear 21%  ◕ Cache 59m`.

## How it fits together
No build step and no dependencies: plain ESM run by Orca as a trusted worker (`orca-plugin.json` → `src/worker.mjs`).
- `src/worker.mjs` only wires things: every second (a tick still running is waited for, up to 5 s) and on `workspace.changed` it runs
  `openChats` → `chatsIn` (focused workspace) → `sessionCache` + `contextFill` per chat → `pick` → `render` → one `statusBar.update` per item.
- `src/remote.mjs` is the fallback when the focused workspace has no local chat and `workspace.list` doesn't have it as `local`: `remoteRows(workspaceId)` asks the paired servers, the pure `rowOf(page)` turns a reply into the row `render` takes.
- `src/cache.mjs` holds all the logic. `render(row, now)` and `cacheOf(text)` are pure, so they are tested without Orca; the I/O functions take a path (`openChats(db)`, `findTranscript({ id, home })`) so tests point them at temp files.
- `src/worker.test.mjs` runs the whole worker against the fake Orca in `src/fixtures.mjs` (real files and SQLite, fake host and servers) and checks the bar's text. The fake has no encryption and its schema and replies are copies: after an Orca update look at a real chat and a real server too.
- The keys `render` returns are the `statusBarItems` ids in `orca-plugin.json`; change them together.

## Where the data comes from
- Open chats and Orca's per-turn context report: Orca's internal DB `agent-session-domain.db` in Orca's data folder (`dataDir`: `ORCA_USER_DATA_PATH`, which Orca sets for its worker since 1.4.280, else macOS `~/Library/Application Support/orca`, Windows `%APPDATA%\orca`, Linux `~/.config/orca`; all profiles share it; seen working on all three)
  (`agent_session_records`, `agent_session_tabs`, `journal_items`, `journal_chat_state`), read with `node:sqlite` (read-only, opened and closed per tick; a `sqlite3` process per tick cost 9.8 ms CPU).
  Not a public API; the query is in `src/cache.mjs`. A turn gets its report at the end, but a window that changed (another model, a restarted chat) while it runs, so the window is that of the newest turn that has one, as Orca reads it too.
- Cache countdown: Claude Code transcripts `~/.claude/projects/*/<session id>.jsonl` (last main-thread usage but not the `<synthetic>` records Claude Code adds itself, mostly tool calls made inside a script, TTL from `cache_creation.ephemeral_1h/5m`, `compact_boundary`). A transcript is read again only when its size or mtime changed.
  Managed accounts keep their home under Orca's claude-profiles, but transcripts can be in ~/.claude, so both are searched.
- Antigravity (agy) chats: Orca's report alone, always `estimate` (within about 2% of agy's own count in the 8 chats measured 2026-12-18), also after the turn. A compaction is a `status` item in the journal.
  No cache item: agy uses Gemini's implicit cache, which has no set lifetime (looked up 2026-12-18):
  - Google's caching guide: best effort, up to 24 h in memory, for Gemini 4 since 2026-12-04 also up to 12 h on SSD, evicted earlier by load and routing. Google staff on the forum (thread 207624): no TTL setting. Measurements from before 2026-12-04 (a cliff at ~5 min) are outdated.
  - This Mac's agy chats, 2026-12-14 to 18, hits after a pause: 5-10 min 13 of 14, 10-20 min 4 of 5, 20-60 min 2 of 5, 8 h 0 of 1.
  - From 2027-01-12 the Gemini API keeps a Gemini 4 cache at least 5 min. If agy turns out to follow, a 5 min countdown becomes possible; the docs speak of the API only.
  The fill counts against 512k, not the 1M window Orca reports: `max_token_limit` in agy's checkpoint config, also in each Gemini 4 call it records. Others saw agy compact at 511-570k (google-antigravity/antigravity-cli#1812); if agy or Orca starts to report a smaller window, that one counts.
- Chats on a paired server (bots): no plugin API reaches them, so `src/remote.mjs` loads Orca's own client modules from `process.resourcesPath + /app.asar.unpacked/out` and calls `agent.list`, `session.tabs.list` (the tab in front), `agentSession.history` (tail) and once a turn `agentSession.options` on each saved environment. It keeps one WebSocket per server (hello, E2EE ready, token auth, then calls; closed after 60 s unused): a refresh is ~40 ms, against ~90 ms per call with Orca's one-shot sender (`sendRemoteRuntimeRequestOnSocket`), which dials every time. The worker first draws the rows it last had for the workspace (`remembered`), and `agentSession.history` is skipped while every chat is `done` with the same `updatedAt` (`stampOf`) and had its report: `updatedAt` is the end of the turn, the report comes ~0.1 s after it. All saved servers are asked at once and the first that has the workspace's chats wins, so one that is off doesn't hide the rest. The reply has Orca's context report and its `capturedAt` (the cache start, or the turn's `completedAt` when that is earlier; a turn with `outcome` `failure`, or under 0.5 s as a command that asks the model nothing, keeps the chat's last cache), a `compaction` status item (cold only while it is the last of its turn), but no TTL. A running turn has no usage for its first seconds, where `rowOf` keeps the chat's last row, then an estimate without the window, which only the chat's options have (`contextUsage.current`). Never log a reply: it holds chat text. Don't use the `orca` CLI for this (130 MB per call).
- SSH hosts, WSL and recipe VMs (read in Orca 1.4.302's code, not run): Orca opens no chat tab on them directly, it sets up its own server there, which is then a saved environment like a paired one.
- Oldest Orca, `engines.orca`: 1.4.262. The DB came with 1.4.261, the `agent.list` a server has to answer with 1.4.262; both seen working on 1.4.262, with made-up chats.
- Focused workspace: `workspace.readContext`, asked every tick (`workspace.changed` only triggers a tick; an Orca older than 1.4.304 may send a restarted worker none).
- Chat in front: no plugin API tells it (typings of 1.4.313 looked through), so `frontTabs` reads `activeTabId` of the `tabGroups` parts of `workspaceSession` in `profiles/<active>/profile-state.db`, saved as the tab changes (seen 2026-12-19); the older copy in `profile_state_documents` is stale. In a split workspace the group in `activeGroupIdByWorktree` counts. A paired server is asked with `session.tabs.list`: it keeps the tab in front per client and answers with this machine's (its tab ids can be other than `agent-session:<id>`, so go by the tab's `sessionId`). `pick` falls back to Claude before Antigravity, then the latest: in 0.9.0 an agy chat used later hid the Claude chat in view, cache and all.

## Status bar constraints
Decided 2026-12-09, after trying icon-only items with tones:
- Two items, `context` and `cache`, each icon + text. Orca puts ~20px between any two items, so an icon in its own item drifts away from its text.
- Every item has tone `accent`, always: neutral plugin items are muted grey, accent is the bright text Orca's own usage items have. No state colours: Orca tones a whole item and only has neutral | accent | success | warning | danger, which can't give each band its own colour (the sun came out green). State is carried by the glyph and the words.
- Context icons are text glyphs with U+FE0E (☀ ☁ ☂ ☇ ↯), one per band of `FORECAST`. The cache icon is a pie that empties with the time left (◕ ◑ ◔, a third of the TTL each) and ❄ once cold; the ⏲ it replaced rendered too faint. Colour emoji were rejected; Orca's built-in icon set has only `cloud` of the weather ones.
- Bar text is short (`☀ Clear 21%`); the sizes (`83k / 400k of context`) are the context item's tooltip. The cache item's tooltip is the expiry time (`Expires 02:45`, `Expired 23:30`, after a day `Expired Dec 3`, `No cached prompt`), never `''`: Orca shows the plugin name for an empty one and the hover popup can't be turned off.
- Item text max 64 chars.

## Release
People get the newest version tag, not `main`: both `orca plugin install jaeyeopme/orca-context-weather` and Orca's plugin directory (orca.dev/plugins), which lists public repos with the topic `orca-plugin`.
- Raise `version` in `orca-plugin.json`, commit, tag that commit `vX.Y.Z`, push both. The directory has it within about an hour.
- A version stays as it was first listed and a moved tag is refused: publish the next version instead. Why an update is held: `status.json` in `stablyai/orca-community-plugins`.
- The directory's page shows `docs/cover.png` and `docs/icon.png` of the listed version, so a new picture needs a new version too. Both use the bar's real glyphs, the cover also its words and limits, on purpose: no drawn art. Its layout (dark, name left, what you see right) is that of most covers there; redo it when `FORECAST` changes.
- Installed that way the plugin is `jaeyeopme.context-weather`, from this folder `local.context-weather`.

## Commands
- Tests: `node --test` (Node 24 refuses a folder argument); one test: `node --test --test-name-pattern='chatsIn'`
- Real data on this machine: `node scripts/live-check.mjs`
- Install: `orca plugin install <this folder> --json` (adds `--approve <fingerprint>` when the access or items change)
- Look at it: `orca plugin shot local.context-weather --status-bar --out /tmp/x.png`; logs: `orca plugin logs local.context-weather`
