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

It follows the focused workspace and the chat tab in front there, within about 5 seconds. When it can't tell which tab that is (a terminal is in front, or the workspace is on a paired server), a Claude chat goes before an Antigravity one, then the latest.

- **Context**: how full the context window is, as a forecast (☀︎ Clear, ☁︎ Cloudy, ☂︎ Showers, ☇︎ Storm, ↯︎ Compact soon). Hover for the token counts. For Antigravity it counts up to 512k, where agy compacts by itself, not the model's 1M window.
- **Cache**: time left before the prompt cache expires. The pie empties as it runs out (◕ ◑ ◔); once cold it reads `❄︎ Cache cold since 18:10` (after a day the date, `since Dec 3`), and the next message re-reads the whole context. Claude only: Gemini's cache has no set lifetime to count down, so an Antigravity chat shows its context alone.

## Install

```sh
orca plugin install jaeyeopme/orca-context-weather
```

Orca prints what the plugin is granted and the `--approve <fingerprint>` to re-run with. On Linux the command is `orca-ide`.

## What it reads

The plugin runs as a trusted worker (its own Node.js process, with your user account's access). It only reads:

- Orca's session database, `agent-session-domain.db` in Orca's data folder (`~/Library/Application Support/orca` on macOS, `%APPDATA%\orca` on Windows, `~/.config/orca` on Linux), read-only with Node's built-in SQLite: which chats are open and Orca's last context report. This is not a public API and can break when Orca changes its schema.
- The window layout Orca saves, `orca-profile-index.json` and the profile's `profile-state.db` in the same folder, read-only: which chat tab is in front. Not a public API either; without it the latest chat shows.
- Claude Code transcripts, `~/.claude/projects/*/<session id>.jsonl`, or the same in the folder of an account Orca manages: the last response's time, token counts and cache TTL.

When the focused workspace has no chat on this machine and Orca doesn't list it as a local one, it also asks your paired Orca servers (the ones saved under Settings) for that workspace's chats, over Orca's own pairing connection: one connection per server kept open while such a workspace is in view, and a read request every 5 s on it for the chat list, plus one per chat for the tail of Orca's journal when one of them is mid-turn, has changed or has no context report yet, and one per answer for the chat's options, which hold the size of its window. This uses the client modules shipped inside Orca and your saved pairing, which the `workspace:read` grant does not mention; it is not a public API either, and when it breaks only the server chats disappear (`orca plugin logs jaeyeopme.context-weather` tells when the modules could not be loaded). For those Claude chats the cache is assumed to last 1 hour.

Nothing is written, and nothing is sent anywhere but those requests to your own servers.

## Where it works

macOS, Windows and Linux with Orca 1.4.262 or newer. A paired server can be on any of them and needs 1.4.262 too.

- Run so far: ARM machines only (Apple silicon, Windows 11, Ubuntu 24.04) with Orca 1.4.304, on the Mac also 1.4.262 and 1.4.302. On Linux, and with 1.4.262, without a real Claude chat yet. Not tried: Orca on an x64 machine, where only the tests have run.
- Only chat tabs are shown, not Claude running in a terminal.
- Chats on an SSH host or in WSL run on an Orca server that Orca sets up there, so they should show like those of a paired server; not tried.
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
