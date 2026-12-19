// What the status bar would show for each open chat on this machine, from Orca's real databases; > marks those in front in their workspace.
// Run: node scripts/live-check.mjs
import { frontTabs, openChats, render, rowOf } from '../src/cache.mjs'

const front = frontTabs()
for (const chat of openChats()) {
  console.log(chat.tabs.some(t => front.has(t)) ? '>' : ' ', chat.agent, chat.title, '→', Object.values(render(rowOf(chat), Date.now()))
    .filter(i => i.visible).map(i => i.text).join(' ') || '(nothing)')
}
