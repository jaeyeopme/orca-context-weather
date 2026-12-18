// What the status bar would show for each open chat on this machine, from Orca's real DB.
// Run: node scripts/live-check.mjs
import { openChats, sessionCache, contextFill, render } from '../src/cache.mjs'

for (const chat of await openChats()) {
  const cache = sessionCache(chat)
  console.log(chat.title, '→', Object.values(render({ agent: chat.agent, context: contextFill(chat.usage, cache), cache }, Date.now()))
    .filter(i => i.visible).map(i => i.text).join(' '))
}
