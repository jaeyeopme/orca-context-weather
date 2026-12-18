import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rowOf } from './rpc.mjs'

const page = (used, items = []) => ({ items, latestTurn: { itemId: 't1', turn: { contextUsage: { used, window: { tokens: 400_000 } } } } })

test('rowOf: report, mid-turn estimate, compaction, nothing yet', () => {
  assert.deepEqual(rowOf(page({ kind: 'report', usedTokens: 82_000, windowTokens: 400_000, capturedAt: 1000 })),
    { context: { tokens: 82_000, window: 400_000 }, cache: { lastAt: 1000, ttlMs: 3600_000 } })
  // Orca can take the report long after the turn's last response.
  const late = page({ kind: 'report', usedTokens: 1, windowTokens: 2, capturedAt: 1000 })
  late.latestTurn.turn.completedAt = 900
  assert.equal(rowOf(late).cache.lastAt, 900)
  // A failed turn has a report too. Seen first, nothing tells when the chat last answered.
  const failed = page({ kind: 'report', usedTokens: 1, windowTokens: 2, capturedAt: 1000 })
  failed.latestTurn.turn.outcome = 'failure'
  assert.deepEqual(rowOf(failed), { context: { tokens: 1, window: 2 }, cache: null })
  const usage = { inputTokens: 10, cacheCreationInputTokens: 20, cacheReadInputTokens: 30_000, outputTokens: 40 }
  assert.deepEqual(rowOf(page({ kind: 'estimate', usage, capturedAt: 2000 })).context, { tokens: 30_070, window: 400_000 })
  const status = { observedAt: 3000, body: { presentation: 'compaction' }, turnScope: { kind: 'turn', turnItemId: 't1' } }
  assert.deepEqual(rowOf(page({ kind: 'unknown' }, [status])), { context: null, cache: { compacted: true, compactedAt: 3000 } })
  // The turn's figures from before its compaction are over, as an Antigravity chat has them until it answers again.
  assert.equal(rowOf(page({ kind: 'estimate', usage, capturedAt: 2999 }, [status])).context, null)
  assert.equal(rowOf(page({ kind: 'estimate', usage, capturedAt: 3000 }, [status])).context.tokens, 30_070)
  // A compaction in an earlier turn is over.
  assert.equal(rowOf(page({ kind: 'report', usedTokens: 1, windowTokens: 2, capturedAt: 5 }, [{ ...status, turnScope: { turnItemId: 't0' } }])).cache.lastAt, 5)
  // So is one that its own turn went on after.
  const answer = { body: { kind: 'message', role: 'assistant' }, turnScope: status.turnScope }
  assert.equal(rowOf(page({ kind: 'report', usedTokens: 1, windowTokens: 2, capturedAt: 5 }, [status, answer])).cache.lastAt, 5)
  // After a /clear: the time is that of the /clear, not of a response, and the old cache is gone even if the last turn had failed.
  const cleared = page({ kind: 'unknown', capturedAt: 4000 })
  cleared.latestTurn.turn.outcome = 'failure'
  assert.deepEqual(rowOf(cleared, { cache: { lastAt: 1000, ttlMs: 3600_000 } }), { context: null, cache: null })
  assert.equal(rowOf({ items: [] }), null)
})

test('rowOf: a running turn keeps the last row until it has usage, then the last window', () => {
  const before = { context: { tokens: 82_000, window: 400_000 }, cache: { lastAt: 1000, ttlMs: 3600_000 } }
  const running = contextUsage => ({ items: [], latestTurn: { itemId: 't2', turn: { state: 'running', contextUsage } } })
  assert.equal(rowOf(running(undefined), before), before)
  const estimate = { used: { kind: 'estimate', usage: { inputTokens: 2, cacheReadInputTokens: 90_000 }, capturedAt: 2000 } }
  assert.deepEqual(rowOf(running(estimate), before), { context: { tokens: 90_002, window: 400_000 }, cache: { lastAt: 2000, ttlMs: 3600_000 } })
  assert.equal(rowOf(running(estimate)).context, null)
  // Antigravity's compaction comes before the usage of its turn.
  const compaction = { turnScope: { turnItemId: running().latestTurn.itemId }, observedAt: 3000, body: { presentation: 'compaction' } }
  assert.deepEqual(rowOf({ ...running(undefined), items: [compaction] }, before), { context: null, cache: { compacted: true, compactedAt: 3000 } })
  assert.equal(rowOf({ items: [] }, before), null)
})
