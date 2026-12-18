import { openChats, frontTabs, sessionCache, chatsIn, contextFill, pick, render } from './cache.mjs'
import { remoteRows, remembered } from './remote.mjs'

// A tab switch has no event, so this is how long the bar can show the tab before.
const EVERY_MS = 1_000
// When a tick that still runs is given up on; longer than a server may take.
const STUCK_MS = 5_000

let timer = null, ticks = 0

// Each line once, not on every tick.
const logged = new Set()
const log = text => {
  if (!logged.has(text)) console.error(text)
  logged.add(text)
}

export default function activate(orca) {
  const draw = items => Promise.all(Object.entries(items).map(([id, item]) => orca.host.call('statusBar.update', { id, ...item })))
  let since = null
  const tick = async () => {
    const mine = ++ticks
    since = Date.now()
    // A tick that a newer one overtook draws nothing: asking a server takes longer than reading this machine.
    const show = async rows => mine === ticks && draw(render(pick(rows), Date.now()))
    try {
      // Asked every tick, not kept from the event: an Orca older than 1.4.304 may send a restarted worker none, which left the bar empty.
      const focusedId = (await orca.host.call('workspace.readContext'))?.workspaceId
      // Some folder workspaces (`folder:…`) are not in workspace.list; they match by id alone.
      const { workspaces } = await orca.host.call('workspace.list')
      const workspace = focusedId && { ...workspaces.find(w => w.id === focusedId), id: focusedId }
      let front = new Set()
      try { front = frontTabs() } catch (err) { log('Chat in front not known: ' + err.message) }
      let rows = chatsIn(await openChats(), workspace).map(c => {
        const cache = sessionCache(c)
        return { agent: c.agent, front: c.tabs.some(t => front.has(t)), context: contextFill(c.usage, cache), cache }
      })
      // shortcut: a paired server's workspace is not in workspace.list, but some local `folder:…` ones aren't either or have no host there, so without a chat those ask the servers too; skip them when Orca names their host.
      if (!rows.length && focusedId && workspace.hostId !== 'local') {
        // Nothing to draw yet clears the bar: it still shows the chat of the workspace just left.
        await show(remembered(focusedId) ?? [])
        rows = await remoteRows(focusedId).catch(err => {
          // Orca's modules or its server list, never a reply, so no chat text gets into the log.
          log('Paired servers not asked: ' + err.message)
          return []
        })
      }
      await show(rows)
    } catch (err) {
      if (mine !== ticks) return
      const tooltip = String(err?.message ?? err)
      // Only logged, the next tick tries again: an unhandled rejection ends the worker.
      await draw({ context: { visible: false }, cache: { visible: true, text: '○ \u00A0Cache ?', tone: 'accent', tooltip } }).catch(e => log('Status bar not drawn: ' + e.message))
    } finally {
      if (mine === ticks) since = null
    }
  }
  orca.events.on('workspace.changed', tick)
  tick()
  // Waits for a slow server: overtaken every second its answer would never be drawn.
  timer = setInterval(() => since !== null && Date.now() - since < STUCK_MS || tick(), EVERY_MS)
}

export function deactivate() {
  clearInterval(timer)
}
