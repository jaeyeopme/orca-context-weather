import { render, rowInFront } from './cache.mjs'

// A tab switch has no event, so this is how long the bar can show the tab before.
const EVERY_MS = 1_000

let timer = null

// Each line once, not on every tick.
const logged = new Set()
const log = text => {
  if (!logged.has(text)) console.error(text)
  logged.add(text)
}

export default function activate(orca) {
  let workspace = null, focuses = 0, drawn = '', agyCompactsAt
  const draw = async row => {
    const items = render(row, Date.now(), agyCompactsAt), text = JSON.stringify(items)
    if (text === drawn) return
    drawn = text
    try {
      await Promise.all(Object.entries(items).map(([id, item]) => orca.host.call('statusBar.update', { id, ...item })))
    } catch (err) {
      // Only logged, the next tick draws again: an unhandled rejection ends the worker.
      drawn = ''
      log('Status bar not drawn: ' + err.message)
    }
  }
  // The focused workspace's entry in workspace.list, with its id. Some (`folder:…`) are not in there; they match by id alone.
  const focused = async () => {
    const id = (await orca.host.call('workspace.readContext'))?.workspaceId
    return id ? { ...(await orca.host.call('workspace.list')).workspaces.find(w => w.id === id), id } : null
  }
  const tick = async () => {
    const mine = focuses
    let row = null
    try {
      const found = workspace ?? await focused()
      // Another workspace came into focus meanwhile.
      if (mine !== focuses) return
      // A git worktree without its path can't be found in Orca's DB: asked for again, as it may be too new for the list.
      workspace = found?.path || !found?.id.startsWith('identity:') ? found : null
      row = found && rowInFront(found)
    } catch (err) {
      if (mine !== focuses) return
      log('Chat in front not known: ' + err.message)
    }
    await draw(row)
  }
  // A setting, as agy tells nobody where it compacts and Orca passes a worker no variable such as AGY_CLI_AUTO_COMPACT_OVERRIDE.
  const setting = () => orca.settings.get('agyCompactsAt').then(
    at => { agyCompactsAt = at > 0 ? at : undefined; return tick() },
    err => log('Settings not read: ' + err.message))
  orca.settings.onDidChange(setting)
  setting()
  orca.events.on('workspace.changed', () => {
    focuses++
    workspace = null
    return tick()
  })
  // An Orca older than 1.4.304 may send a restarted worker no event.
  tick()
  timer = setInterval(tick, EVERY_MS)
}

export function deactivate() {
  clearInterval(timer)
}
