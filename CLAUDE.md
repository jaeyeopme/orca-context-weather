# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Orca plugin (`local.context-weather`): shows the focused workspace's Claude or Antigravity chat in the status bar as
`☀ Clear 21%  ◕ Cache 59m`.

## How it fits together
No build step and no dependencies: plain ESM run by Orca as a trusted worker (`orca-plugin.json` → `src/worker.mjs`).
- `src/worker.mjs` only wires things: on `workspace.changed` it calls `watch(workspaceId)` for the focused workspace, which hands it a row whenever that changes; `render(row)` → one `statusBar.update` per item. Its only timer redraws the time left and reads nothing.
- `src/rpc.mjs` follows the chat in front, on this machine's Orca and on paired servers alike: `open` (one WebSocket per Orca, with calls and subscriptions) → `followFront` (`session.tabs.subscribe`) → `followChat` (`agentSession.subscribe`) → `rowIn` → the pure `rowOf(page)`, the row `render` takes.
- `src/pairing.mjs` makes and keeps the device the plugin signs in with on this machine.
- `src/cache.mjs` holds the logic of the bar and the transcripts. `render(row, now)` and `cacheOf(text)` are pure, so they are tested without Orca; `findTranscript(id, from)` takes folders so tests point it at temp files.
- `src/worker.test.mjs` runs the whole worker against the fake Orcas in `src/fixtures.mjs` (real transcripts, fake host and Orcas) and checks the bar's text. The fake has no encryption and its replies are copies: after an Orca update look at a real chat and a real server too.
- The keys `render` returns are the `statusBarItems` ids in `orca-plugin.json`; change them together.

## Where the data comes from
- No Orca database and no polling, both turned down by the owner (2026-12): everything of Orca's comes from its runtime RPC, by subscription. If that fails the items hide and the cause is logged once; don't add a fallback that polls.
- Orca's local socket (the one the `orca` CLI uses) refuses subscriptions: only `browser.screencast` streams there (`runtime-rpc-request-admission.ts`, read in 1.4.313). Its WebSocket streams, for paired devices. So the plugin pairs itself: `pairing.createOffer` over the local socket, sign in with that token, `pairing.registerDeviceKey` with the name `Context Weather`, from then on with the key (in `secrets`). The token's row `Runtime <date>` has to stay: without it the key's row doesn't count as paired.
  - `createOffer` opens Orca's port to the network when it isn't, and a device seen once keeps it open at every start. The owner chose this for every machine (2026-12-19), so the README says it first, with how to undo it. Orca binds its WebSocket anew for it (`widenWebSocketBind`): clients are cut off, and the port moves when another process has it, so `endpointOf` reads the metadata again after the offer and at every connection.
  - A device the user revoked is not replaced; only the refusal `device_revoked` means that (`registry_unavailable` and the rest are tried again). One unused link of the user's is not touched (`createOffer` would hand it out again).
  - A failure before `createOffer` is tried again like a lost connection; one after it stays until the next start, as every offer leaves a notice. Such an error has the cause `given up`, which ends `follow`.
- The modules are Orca's own client ones, from `process.resourcesPath + /app.asar.unpacked/out`. Never log a reply: it holds chat text. Don't use the `orca` CLI for this (130 MB per call).
- Tab in front: `session.tabs.subscribe`'s `activeTabId`. Orca keeps it per client, and one that never picked a tab gets that of the window: never call `session.tabs.activate`.
- Turns: a frame of `agentSession.subscribe` has a `page` (snapshot, reset) or a `batch`; `latestTurn` has the context report at the end of a turn, an estimate while it runs, and `contextUsage` beside a batch is a newer estimate (null takes it back). An estimate has no window: the chat's last one counts, else its options (`contextUsage.current`), asked once a turn. `agentSession.history` is asked once a turn for the Claude session id, which names the transcript and isn't in the frames.
- Connections: Orca pings every 15 s; after 45 s without, or when a subscription ends, the connection is dropped and tried again 10 s later while the workspace is in view. It closes 60 s after the last subscription. All saved servers are followed at once and the first that has the workspace's tabs wins, so one that is off doesn't hide the rest; it is not tried again once another has them.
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
- Claude chats on a paired server (bots): their transcripts can't be read, so the cache counts from the report's `capturedAt` (or the turn's `completedAt` when that is earlier) with 1 h assumed; a turn with `outcome` `failure`, or under 0.5 s as a command that asks the model nothing, keeps the chat's last cache. A `compaction` status item makes it cold only while it is the last of its turn.
- SSH hosts, WSL and recipe VMs (read in Orca 1.4.302's code, not run): Orca opens no chat tab on them directly, it sets up its own server there, which is then a saved environment like a paired one.
- Oldest Orca, `engines.orca`: 1.4.288, the first with `pairing.listDevices` and `pairing.revokeDevice` (read in its source, not run).
- Focused workspace: `workspace.readContext`, asked at the start and on `workspace.changed` (an Orca older than 1.4.304 may send a restarted worker none).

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
- Tests: `node --test` (Node 24 refuses a folder argument); one test: `node --test --test-name-pattern='rowOf'`
- Real data on this machine: `ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca scripts/live-check.mjs <workspace id>...`
- Install: `orca plugin install <this folder> --json` (adds `--approve <fingerprint>` when the access or items change)
- Look at it: `orca plugin shot local.context-weather --status-bar --out /tmp/x.png`; logs: `orca plugin logs local.context-weather`
