// What the status bar shows in the given workspaces, from the real Orca and its paired servers. Their ids: `orca agent list --json` (worktreeId).
// Needs the modules inside Orca: ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca scripts/live-check.mjs <workspace id>...
// Makes itself a "Context Weather" device in Orca, its key kept in ~/.context-weather-live-check.json, which only you can read; `orca pair devices` and `orca pair revoke <id>` remove the device, then delete the file.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { render } from '../src/cache.mjs'
import { watch } from '../src/rpc.mjs'

const FILE = join(homedir(), '.context-weather-live-check.json')
const secrets = {
  get: async () => existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : null,
  set: async value => writeFileSync(FILE, JSON.stringify(value), { mode: 0o600 }),
}

for (const id of process.argv.slice(2)) {
  let row = null
  const stop = watch(id, { secrets, mayBeElsewhere: async () => true, show: next => (row = next), log: console.error })
  await new Promise(resolve => setTimeout(resolve, 3000))
  stop()
  console.log(id, '→', Object.values(render(row, Date.now())).filter(i => i.visible).map(i => i.text).join(' ') || '(nothing)')
}
process.exit()
