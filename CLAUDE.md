# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Orca plugin (`local.context-weather`): shows the focused workspace's Claude or Antigravity chat in the status bar as
`☀ Clear 21%  ◕ Cache 59m`.

## How it fits together
No build step and no dependencies: plain ESM run by Orca as a trusted worker (`orca-plugin.json` → `src/worker.mjs`).
- `src/worker.mjs` only wires things: every second and on `workspace.changed` it runs `rowInFront(workspace)` → `render(row)` → one `statusBar.update` per item, when the items changed.
- `src/cache.mjs` holds all the logic: `frontTabs` + `openChats` → `chatsIn` (focused workspace) → `rowOf` (`sessionCache` + `contextFill`) → `render`. `render(row, now)` and `cacheOf(text)` are pure, so they are tested without Orca; the I/O functions take a path (`openChats(db)`, `findTranscript({ id, home })`) so tests point them at temp files.
- `src/worker.test.mjs` runs the whole worker (real files and SQLite from `src/fixtures.mjs`, fake host) and checks the bar's text. The fake's schema is a copy: after an Orca update look at a real chat too.
- The keys `render` returns are the `statusBarItems` ids in `orca-plugin.json`; change them together.

## Where the data comes from
- Strictly local and read-only (owner's decision 2026-12-19, after Orca's plugin directory held 0.10.0: jaeyeopme/orca-context-weather#1). Never again: pairing, Orca's private RPC or sockets, its internal modules, its saved servers or credentials. Chats on paired servers show nothing, not a guess, until Orca has a public host API for them (stablyai/orca#37615).
- Open chats and Orca's per-turn context report: `agent-session-domain.db` in Orca's data folder (`dataDir`; all profiles share it): `agent_session_records`, `agent_session_tabs`, `journal_items`, `journal_chat_state`, read with `node:sqlite`, read-only, opened and closed per tick. Not a public API. A turn gets its report at the end, but a window that changed while it runs, so the window is that of the newest turn that has one, as Orca reads it too.
- Chat in front: no plugin API tells it, so `frontTabs` reads `activeTabId` of the `tabGroups` parts of `workspaceSession` in `profiles/<active>/profile-state.db`; the copy in `profile_state_documents` is stale. In a split workspace the group in `activeGroupIdByWorktree` counts. Servers' layouts are in another domain, `workspaceSessionsByHostId`, left unread. If the layout can't be read the items hide and the cause is logged once; don't fall back to the latest chat.
- Cost and delay (2026-12-19, Orca 1.4.314): a tab switch shows after 1.2 to 2.2 s, median 1.7 (45 switches), of which Orca takes 1.17 s to save the layout, so polling faster gains little. The worker takes 0.5 to 0.7% of a core.
- Cache countdown: Claude Code transcripts `~/.claude/projects/*/<session id>.jsonl` (last main-thread usage but not the `<synthetic>` records Claude Code adds itself, mostly tool calls made inside a script, TTL from `cache_creation.ephemeral_1h/5m`, `compact_boundary`). A transcript is read again only when its size or mtime changed.
  Managed accounts keep their home under Orca's claude-profiles, but transcripts can be in ~/.claude, so both are searched.
- Antigravity (agy) chats: Orca's report alone, always `estimate` (within about 2% of agy's own count in the 8 chats measured 2026-12-18), also after the turn. A compaction is a `status` item in the journal.
  No cache item: agy uses Gemini's implicit cache, which has no set lifetime (looked up 2026-12-18):
  - Google's caching guide: best effort, up to 24 h in memory, for Gemini 4 since 2026-12-04 also up to 12 h on SSD, evicted earlier by load and routing. Google staff on the forum (thread 207624): no TTL setting. Measurements from before 2026-12-04 (a cliff at ~5 min) are outdated.
  - This Mac's agy chats, 2026-12-14 to 18, hits after a pause: 5-10 min 13 of 14, 10-20 min 4 of 5, 20-60 min 2 of 5, 8 h 0 of 1.
  - From 2027-01-12 the Gemini API keeps a Gemini 4 cache at least 5 min. If agy turns out to follow, a 5 min countdown becomes possible; the docs speak of the API only.
  The fill counts against 512k, not the 1M window Orca reports: `max_token_limit` in agy's checkpoint config, also in each Gemini 4 call it records. Others saw agy compact at 511-570k (google-antigravity/antigravity-cli#1812); if agy or Orca starts to report a smaller window, that one counts.
  Orca's 1M is agy's own `usage_update.size`, stored as it comes (`acp-context-usage.ts`, 1.4.313); ACP has no field for where an agent compacts. The owner asked why the two differ (2026-12-19), so the README has a section on it.
  The limit is the setting `agyCompactsAt` (default 512000), for people who moved it with `AGY_CLI_AUTO_COMPACT_OVERRIDE`. Not read from the variable: Orca starts a worker with a short allowlist of variables (`plugin-worker-env.ts`), while agy gets the login shell's. Not read from agy's conversation database either: its format is agy's own. From #1812, not run here: `agy acp` follows the variable since 1.6.0 and stops at 75% of the window (786,432) whatever it says.
- A Claude chat without a readable transcript counts from the report's `capturedAt` with 1 h assumed.
- SSH hosts, WSL and recipe VMs (read in Orca 1.4.302's code, not run): Orca sets up its own server there, so their chats are a server's.
- Oldest Orca, `engines.orca`: 1.4.288 (its source has the layout parts `frontTabs` reads; not run).
- Focused workspace: `workspace.readContext`, asked at the start and on `workspace.changed` (an Orca older than 1.4.304 may send a restarted worker none), and every tick until it is found in `workspace.list`: Orca's DB names a git worktree by its path.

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
