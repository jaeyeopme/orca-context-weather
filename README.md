# Context Weather

**A glance, not a dashboard.**

![Context Weather: a glance, not a dashboard. The five forecasts: Clear under 25%, Cloudy from 25%, Showers from 50%, Storm from 75%, Compact soon from 90%. Below, the status bar text: Showers 62%, Cache 28m](docs/cover.png)

Context Weather answers two questions about the Claude or Antigravity (agy) chat you're in: how full is the context, and is the prompt cache still warm? It does that with two small items in [Orca](https://github.com/stablyai/orca)'s status bar. No panel, no charts, no cost reports, nothing to configure.

I made it because I wanted to know when to compact, not study my token usage.

| When | Status bar |
|---|---|
| Plenty of room, cache fresh | <img src="docs/clear.png" height="28" alt="Clear 21%, Cache 59m"> |
| Filling up, cache half gone | <img src="docs/showers.png" height="28" alt="Showers 62%, Cache 28m"> |
| Nearly full, cache expired | <img src="docs/cold.png" height="28" alt="Compact soon 93%, Cache cold since 18:10"> |

It follows the chat tab in front of the focused workspace, within about two seconds. When something else is in front (a terminal, say), it shows nothing. Only chats on this machine are shown, [not those on a paired Orca server](#where-it-works).

- **Context**: how full the context window is, as a forecast (☀︎ Clear, ☁︎ Cloudy, ☂︎ Showers, ☇︎ Storm, ↯︎ Compact soon). Hover for the token counts.
- **Cache**: time left before the prompt cache expires. The pie empties as it runs out (◕ ◑ ◔); once cold it reads `❄︎ Cache cold since 18:10` (after a day the date, `since Dec 3`), and the next message re-reads the whole context. Claude only: Gemini's cache has no set lifetime to count down, so an Antigravity chat shows its context alone.

### Antigravity: why the number differs from Orca's

For an Antigravity chat the plugin shows a higher percentage than Orca's own context ring, on purpose. 300k tokens read `☂︎ Showers 59%` here and 29% in Orca.

- Orca shows what agy reports: the model's whole window, 1M for Gemini 4.
- agy compacts by itself long before that, at 512k. The plugin counts up to there, as that is when the chat loses its context.

agy tells nobody where it compacts. If you moved it with `AGY_CLI_AUTO_COMPACT_OVERRIDE` (agy follows it in Orca since 1.6.0), put the same number of tokens in the plugin's setting **Antigravity compacts at**, under the plugin in Orca's Settings. The plugin can't read the variable itself: Orca starts plugins without your shell's variables.

## Install

```sh
orca plugin install jaeyeopme/orca-context-weather
```

Orca prints what the plugin is granted and the `--approve <fingerprint>` to re-run with. On Linux the command is `orca-ide`.

## What it reads

The plugin runs as a trusted worker (its own Node.js process, with your user account's access). It only reads local files, once a second. It writes nothing, opens no network connection, and doesn't touch Orca's pairing, its saved servers or any credentials.

- Orca's session database, `agent-session-domain.db` in Orca's data folder (`~/Library/Application Support/orca` on macOS, `%APPDATA%\orca` on Windows, `~/.config/orca` on Linux), opened read-only with Node's built-in SQLite. From it: which chats are open, their agent, name, workspace, account folder and session id, and the token counts Orca last recorded for each.
- The tab layout Orca saves, in the same folder: the active profile's id in `orca-profile-index.json`, and which tab is in front in `profiles/<id>/profile-state.db`, also opened read-only.
- Claude Code transcripts, `~/.claude/projects/*/<session id>.jsonl`, or the same in the folder of an account Orca manages: the last response's time, token counts and cache TTL. A chat without a transcript is assumed to have the 1-hour cache.
- From Orca's plugin API: the focused workspace, the list of workspaces, and the plugin's own setting.

**Neither database is a public API.** Orca can change its schema in any version. The items then disappear, and `orca plugin logs jaeyeopme.context-weather` tells why.

### Upgrading from 0.10.0

0.10.0 paired itself with the Orca on your machine, which also opened Orca's port to your network. 0.11.0 does neither, but a plugin update can't take back what is already there:

1. Update the plugin first.
2. Run `orca pair devices`. It lists two leftover entries, `Context Weather` and the `Runtime <date>` it was made from.
3. Run `orca pair revoke <id>` with the id of `Runtime <date>`, which removes both. If `Context Weather` is still listed, revoke it too. Other `Runtime <date>` entries can be devices you paired yourself: the plugin's is the one from when 0.10.0 first ran.
4. Restart Orca. Only then is its port closed to the network again, unless another device you paired over the network is left.

## Where it works

macOS, Windows and Linux with Orca 1.4.288 or newer.

- Run so far: on a Mac (Apple silicon, Orca 1.4.314). Not tried in this version: Windows, Linux, and older versions of Orca.
- Only chat tabs are shown, not Claude running in a terminal.
- Chats on a paired Orca server are not shown, nor those on an SSH host or in WSL, which run on an Orca server that Orca sets up there. Orca has no public API for them yet ([stablyai/orca#37615](https://github.com/stablyai/orca/issues/37615)).
- Linux needs a font with the symbols, such as `fonts-dejavu-core`. With the Liberation fonts installed (Ubuntu's default) the cache pies come out small.

## Develop

```sh
orca plugin validate .
orca plugin test .            # or: node --test
node scripts/live-check.mjs   # what the bar would show for each open chat on this machine
orca plugin dev watch .       # load this folder into Orca and stream its logs
```

## License

MIT
