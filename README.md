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

The plugin runs as a trusted worker (its own Node.js process, with your user account's access). It reads no file of Orca's but the one that tells how to reach it, and asks nothing on a timer: Orca sends it what changes.

- From Orca, over the connection its own clients (phone, another desktop) use: which tab is in front in the focused workspace, and the turns of the chat in it, which hold Orca's context report. At the start of a turn it may also ask for that chat's options (the size of its window) and its Claude session id.
- From your paired Orca servers (the ones saved under Settings), the same, when this machine's Orca has no tab of the focused workspace or can't be reached, and doesn't list the workspace as a local one. For those Claude chats the cache is assumed to last 1 hour.
- A connection, to this machine's Orca or a server, closes a minute after nothing in view needs it.
- Claude Code transcripts, `~/.claude/projects/*/<session id>.jsonl`, or the same in the folder of an account Orca manages: the last response's time, token counts and cache TTL.

This uses the client modules shipped inside Orca, not a public API: when Orca changes them, the items disappear and `orca plugin logs jaeyeopme.context-weather` tells why. Nothing is sent anywhere but to your own Orcas.

### The device it adds to your Orca

**Installing the plugin opens Orca's port to your network.** Orca only sends changes to a paired device, so on its first start the plugin pairs itself with the Orca on this machine, once, and for that Orca makes its port (6768 unless taken) reachable from other machines on your network, now and at every later start. Only paired devices get in. If you have paired a phone on your network or another desktop, it already was open.

To undo it:

1. Remove the plugin: `orca plugin uninstall jaeyeopme.context-weather`.
2. Remove its two entries, which stay after that: `orca pair devices` lists them, `Context Weather` and the `Runtime <date>` it was made from. `orca pair revoke <id>` with the id of `Runtime <date>` removes both; if `Context Weather` is still listed, revoke it too.
3. Restart Orca. Its port is closed to the network again, unless another device you paired over the network is left.

Good to know:

- Orca shows its notice about a new remote access link when the device is made. Like any paired desktop the device could do everything in Orca; the plugin only reads.
- Its key is in the plugin's encrypted store, so this needs the OS key store (Keychain, Credential Manager, a Linux keyring).
- If you revoke the device but keep the plugin, it doesn't make another: chats on this machine then don't show, those on paired servers do. If a remote access link of yours is still unused, the plugin leaves it alone and pairs once you used or revoked it. If pairing fails after Orca made the link, it tries again only at its next start.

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
