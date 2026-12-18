import { render } from './cache.mjs'
import { closeAll, watch } from './rpc.mjs'

// Only redraws the time left; it reads nothing.
const CLOCK_MS = 1_000
const SECRET = 'device'

let stop = () => {}

// Each line once, not on every try.
const logged = new Set()
const log = text => {
  if (!logged.has(text)) console.error(text)
  logged.add(text)
}

export default function activate(orca) {
  let row = null, drawn = '', focused, reads = 0, unwatch = () => {}, agyCompactsAt
  const draw = () => {
    const items = render(row, Date.now(), agyCompactsAt), text = JSON.stringify(items)
    if (text === drawn) return
    drawn = text
    Promise.all(Object.entries(items).map(([id, item]) => orca.host.call('statusBar.update', { id, ...item })))
      // Only logged, the next change draws again: an unhandled rejection ends the worker.
      .catch(err => { drawn = ''; log('Status bar not drawn: ' + err.message) })
  }
  const show = next => { row = next; draw() }
  const secrets = {
    get: async () => JSON.parse((await orca.host.call('secrets.get', { key: SECRET })).value ?? 'null'),
    set: value => orca.host.call('secrets.set', { key: SECRET, value: JSON.stringify(value) }),
  }
  const focus = async () => {
    const mine = ++reads
    try {
      const id = (await orca.host.call('workspace.readContext'))?.workspaceId
      // The event also comes when a terminal opens or closes.
      if (mine !== reads || id === focused) return
      focused = id
      unwatch()
      unwatch = () => {}
      if (!id) return show(null)
      unwatch = watch(id, {
        secrets, show, log,
        // shortcut: a paired server's workspace is not in workspace.list, but some local `folder:…` ones aren't either or have no host there, so without a tab those ask the servers too; skip them when Orca names their host.
        mayBeElsewhere: async () => (await orca.host.call('workspace.list')).workspaces.find(w => w.id === id)?.hostId !== 'local',
      })
    } catch (err) {
      if (mine !== reads) return
      log('Workspace in focus not known: ' + err.message)
      focused = undefined
      unwatch()
      show(null)
    }
  }
  // A setting, as agy tells nobody where it compacts and Orca passes a worker no variable such as AGY_CLI_AUTO_COMPACT_OVERRIDE.
  const setting = () => orca.settings.get('agyCompactsAt').then(
    at => { agyCompactsAt = at > 0 ? at : undefined; draw() },
    err => log('Settings not read: ' + err.message))
  orca.settings.onDidChange(setting)
  setting()
  orca.events.on('workspace.changed', focus)
  // An Orca older than 1.4.304 may send a restarted worker no event.
  focus()
  const clock = setInterval(draw, CLOCK_MS)
  stop = () => { clearInterval(clock); unwatch(); closeAll() }
}

export function deactivate() {
  stop()
}
