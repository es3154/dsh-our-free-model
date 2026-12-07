/**
 * 失败记账（2026-12-07「健康度检查有漏洞」）。
 *
 * 钉死三件事：
 *   1. 不换人的失败（advance=false）也要记账，否则沉底机制永远没有输入；
 *   2. 三类例外不记：用户取消、上下文超窗、以及「请求级 4xx 只降权不判死」；
 *   3. 主用只要记过一次失败，下一次规划就该让位给备选。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.OFM_NO_NETWORK = '1'
const { FreeModelAdapter } = await import('../src/adapter.js')
const { createAssignmentStore } = await import('../src/core/allocation.js')
const { createLaneStreakStore, STREAK_TTL_MS, laneStreakPath } = await import('../src/core/lane-streaks.js')

const LANES = [
  { id: 'channel:a/m', provider: 'a', model: 'm' },
  { id: 'channel:b/m', provider: 'b', model: 'm' },
  { id: 'channel:c/m', provider: 'c', model: 'm' },
]

const ENTRY = {
  id: 'merged:m',
  name: 'm',
  channel: 'merged',
  merged: LANES,
  stickyTurns: 1,
  laneHealth: {
    'a/m': { freeAccounts: 1, limitedAccounts: 0, hasAccount: true },
    'b/m': { freeAccounts: 1, limitedAccounts: 0, hasAccount: true },
    'c/m': { freeAccounts: 1, limitedAccounts: 0, hasAccount: true },
  },
}

function makeAdapter(extra = {}) {
  return new FreeModelAdapter({
    state: () => ({ settings: {}, catalog: [] }),
    warn: () => {},
    log: () => {},
    recordTurn: () => {},
    // 每个用例一份干净的计数（生产路径注入的是落盘版，测试注入内存版）。
    laneStreaks: createLaneStreakStore(),
    ...extra,
  })
}

/** 每条道都返回同一个结果（模拟「这家一直拒」）。 */
function always(result) {
  return async function* runChannel(_options, entry) {
    yield* []
    return { ...result, id: entry.id }
  }
}

async function drain(iterator) {
  for await (const _ of iterator) { /* 丢掉 */ }
}

const key = laneId => `merged:m::${laneId}`
const verdict = (overrides) => ({
  kind: 'invalid_request', scope: 'request', retryable: false, cooldownMs: 0, ...overrides,
})

// 1) 请求级 4xx：不换人，但**要记账**（这正是原来的漏洞）。
{
  const adapter = makeAdapter()
  adapter.runChannel = always({ advance: false, verdict: verdict(), ok: false, failure: { message: 'nope' } })
  await drain(adapter.runMerged({ messages: [] }, ENTRY, { catalog: [ENTRY], settings: {} }))
  assert.equal(adapter.streakOf(key('channel:a/m')), 1, 'a request-level refusal still counts as a failure')
}

// 2) 请求级失败只降权、不判死：反复拒绝也不会走到沉底线。
{
  const adapter = makeAdapter()
  for (let round = 0; round < 10; round += 1) {
    adapter.noteLaneRefusal('merged:m', 'channel:a/m', verdict())
  }
  const streak = adapter.streakOf(key('channel:a/m'))
  assert.ok(streak >= 1, 'the lane is demoted after a refusal')
  assert.ok(streak < 4, `a request-level refusal must never bury a lane (got ${streak})`)
  assert.equal(adapter.isLaneUsable(ENTRY, LANES[0]), true, 'the lane stays usable — demoted, not removed')
}

// 3) 上下文超窗：是请求的错，不记。
{
  const adapter = makeAdapter()
  adapter.runChannel = always({
    advance: false, verdict: verdict({ kind: 'context_window', scope: 'request' }), ok: false,
  })
  await drain(adapter.runMerged({ messages: [] }, ENTRY, { catalog: [ENTRY], settings: {} }))
  assert.equal(adapter.streakOf(key('channel:a/m')), 0, 'a context-window overflow is not the lane fault')
}

// 4) 用户取消：不记。
{
  const adapter = makeAdapter()
  const controller = new AbortController()
  controller.abort()
  adapter.runChannel = always({
    advance: false, verdict: verdict({ kind: 'aborted', scope: 'request' }), ok: false,
  })
  await drain(adapter.runMerged({ messages: [] }, ENTRY, { catalog: [ENTRY], settings: {}, signal: controller.signal }))
  assert.equal(adapter.streakOf(key('channel:a/m')), 0, 'an aborted turn is not the lane fault')
}

// 5) 渠道级失败照常累计，满 4 次即沉底（这类失败换一家确实能成）。
{
  const adapter = makeAdapter()
  for (let round = 0; round < 4; round += 1) {
    adapter.noteLaneRefusal('merged:m', 'channel:a/m', verdict({ kind: 'auth', scope: 'account' }))
  }
  assert.equal(adapter.streakOf(key('channel:a/m')), 4, 'account-scoped failures accumulate without a cap')
  assert.equal(adapter.isLaneUsable(ENTRY, LANES[0]), false, 'four in a row buries the lane')
}

// 6) 主用记过一次失败，下一次规划就让位给备选。
{
  const store = createAssignmentStore()
  const adapter = makeAdapter({ getAssignment: (id, variant) => store.get(id, variant) })
  const snapshot = { catalog: [ENTRY], settings: {} }
  store.replace(adapter.planAssignments(snapshot), store.revision)
  const first = store.get('merged:m', 'text')
  assert.ok(first?.primary, 'a slot exists')
  const failedId = first.primary.id

  adapter.noteOutcome(key(failedId), false)
  store.replace(adapter.planAssignments(snapshot), store.revision)
  const after = store.get('merged:m', 'text')
  assert.notEqual(after.primary.id, failedId, 'a lane that already failed yields the primary seat')
  assert.ok(
    [after.backup?.id, ...(after.alternates ?? []).map(lane => lane.id)].includes(failedId),
    'the demoted lane stays in the slot — demoted, not dropped',
  )
}

// 7) 成功一次即清零：它证明自己现在是好的。
{
  const adapter = makeAdapter()
  adapter.noteOutcome(key('channel:a/m'), false)
  adapter.noteOutcome(key('channel:a/m'), false)
  assert.equal(adapter.streakOf(key('channel:a/m')), 2)
  adapter.noteOutcome(key('channel:a/m'), true)
  assert.equal(adapter.streakOf(key('channel:a/m')), 0, 'a success clears the streak')
}

// 8) 落盘：换个实例仍读得到（热重载不再清零）。
{
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ofm-streaks-'))
  try {
    const file = laneStreakPath(dataDir)
    const first = createLaneStreakStore({ file })
    first.note(key('channel:a/m'), false)
    first.note(key('channel:a/m'), false)
    first.flush()
    first.dispose()

    const second = createLaneStreakStore({ file })
    assert.equal(second.streakOf(key('channel:a/m')), 2, 'the count survives a reload')
    second.dispose()

    // TTL：超过窗口没有新失败，读数归零。
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    stored.lanes[key('channel:a/m')] = { count: 3, at: Date.now() - STREAK_TTL_MS - 1000 }
    writeFileSync(file, JSON.stringify(stored))
    const third = createLaneStreakStore({ file })
    assert.equal(third.streakOf(key('channel:a/m')), 0, 'a stale count expires instead of haunting the lane')
    third.dispose()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// 9) 上限：带 cap 的记录涨不过 cap。
{
  const store = createLaneStreakStore()
  for (let index = 0; index < 10; index += 1) store.note(key('channel:a/m'), false, { cap: 3 })
  assert.equal(store.streakOf(key('channel:a/m')), 3, 'the cap holds no matter how often it fails')
  store.dispose()
}

console.log('lane-refusal-test: ok')
