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

It follows the chat tab in front of the focused workspace, as it changes. When something else is in front (a terminal, say), it shows nothing.

- **Context**: how full the context window is, as a forecast (☀︎ Clear, ☁︎ Cloudy, ☂︎ Showers, ☇︎ Storm, ↯︎ Compact soon). Hover for the token counts. For Antigravity it counts up to 512k, where agy compacts by itself, not the model's 1M window.
- **Cache**: time left before the prompt cache expires. The pie empties as it runs out (◕ ◑ ◔); once cold it reads `❄︎ Cache cold since 18:10` (after a day the date, `since Dec 3`), and the next message re-reads the whole context. Claude only: Gemini's cache has no set lifetime to count down, so an Antigravity chat shows its context alone.

## Install

```sh
orca plugin install jaeyeopme/orca-context-weather
```

Orca prints what the plugin is granted and the `--approve <fingerprint>` to re-run with. On Linux the command is `orca-ide`.

## What it reads

The plugin runs as a trusted worker (its own Node.js process, with your user account's access). It reads no file of Orca's but the one that tells how to reach it, and asks nothing on a timer: Orca sends it what changes.

- From Orca, over the connection its own clients (phone, another desktop) use: which tab is in front in the focused workspace, and the turns of the chat in it, which hold Orca's context report. At the start of a turn it may also ask for that chat's options (the size of its window) and its Claude session id.
- From your paired Orca servers (the ones saved under Settings), the same, when the focused workspace has no tab on this machine and Orca doesn't list it as a local one. A connection closes a minute after the workspace left the view. For those Claude chats the cache is assumed to last 1 hour.
- Claude Code transcripts, `~/.claude/projects/*/<session id>.jsonl`, or the same in the folder of an account Orca manages: the last response's time, token counts and cache TTL.

This uses the client modules shipped inside Orca, not a public API: when Orca changes them, the items disappear and `orca plugin logs jaeyeopme.context-weather` tells why. Nothing is sent anywhere but to your own Orcas.

### The device it adds to your Orca

Orca only sends changes to a paired device, so on its first start the plugin pairs itself with the Orca on this machine, once. You'll see Orca's notice about a new remote access link. What stays:

- Two entries in Orca's list of devices: `Context Weather`, and the `Runtime <date>` it was made from. Like any paired desktop they could do everything in Orca; the plugin only reads. The key is in the plugin's encrypted store, so this needs the OS key store (Keychain, Credential Manager, a Linux keyring).
- While they are there, Orca keeps its port open to your network at every start, also after you removed your other devices.
- Removing the plugin doesn't remove them: `orca pair devices` lists them, `orca pair revoke <id>` removes each.

It only does so when Orca's port is already open to the network, as it is once you have paired a phone or another desktop. Otherwise pairing would open it, so the plugin leaves that to you: chats on this machine then don't show, those on paired servers do.

## Where it works

macOS, Windows and Linux with Orca 1.4.288 or newer. A paired server can be on any of them.

- Run so far: on a Mac (Apple silicon, Orca 1.4.313) with its own chats and those of a Linux and a Windows server. Not tried since it pairs itself: the plugin on Windows or Linux, and older versions of Orca.
- Only chat tabs are shown, not Claude running in a terminal.
- Chats on an SSH host or in WSL run on an Orca server that Orca sets up there, so they should show like those of a paired server; not tried.
- Linux needs a font with the symbols, such as `fonts-dejavu-core`. With the Liberation fonts installed (Ubuntu's default) the cache pies come out small.

## Develop

```sh
orca plugin validate .
orca plugin test .            # or: node --test
# what the bar shows in a workspace, from the real Orca; pairs a device of its own (see the file)
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca scripts/live-check.mjs <workspace id>
orca plugin dev watch .       # load this folder into Orca and stream its logs
```

## License

MIT
