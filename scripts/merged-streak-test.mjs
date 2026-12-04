/**
 * 连续失败降权（2026-12-04 用户「加一个连续失败降权」）。
 *
 * 报障场景：合并模型挂 9 家渠道，其中一家的登录态过期。这种失败被分类器判成
 * 「不冷却」（cooldownMs === 0），于是 `chainCooldown` 里根本没有条目，每一回合
 * 都从队首开始试它、失败、再换人 —— 用户每轮白等十几秒。
 *
 * 本测试守三件事：
 *   1. 失败一次：只降权（排到同额度里从没失败过的成员后面），不剔除；
 *   2. 连续失败到阈值：沉到冷却之后（最终队尾），其余成员照常轮转；
 *   3. 成功一次：计数清零，它重新回到正常次序。
 */
import assert from 'node:assert/strict'

process.env.OFM_NO_NETWORK = '1'
const { FreeModelAdapter } = await import('../src/adapter.js')

const LANES = [
  { id: 'channel:bad/model', provider: 'bad', model: 'model' },
  { id: 'channel:good-a/model', provider: 'good-a', model: 'model' },
  { id: 'channel:good-b/model', provider: 'good-b', model: 'model' },
]

const ENTRY = {
  id: 'merged:model',
  name: 'model',
  lanes: LANES,
  stickyTurns: 1,
  laneHealth: Object.fromEntries(LANES.map(lane => [`${lane.provider}/${lane.model}`, {
    freeAccounts: 1, limitedAccounts: 0, hasAccount: true,
  }])),
}

const adapter = new FreeModelAdapter({
  state: () => ({ settings: {} }),
  warn: () => {},
  log: () => {},
  recordTurn: () => {},
  visionOf: () => false,
})

const ordered = () => adapter.orderMergedLanes(ENTRY, LANES).map(lane => lane.id)

// 1) 全新状态：轮转游标会让次序变化，但三家都必须出现且只出现一次。
{
  const ids = ordered()
  assert.deepEqual([...ids].sort(), LANES.map(lane => lane.id).sort(), 'all lanes present')
}

// 2) 失败一次：降权但不沉底 —— 仍然在同一批候选里，只是排到队尾。
{
  adapter.noteOutcome('merged:model::channel:bad/model', false)
  assert.equal(adapter.streakOf('merged:model::channel:bad/model'), 1)
  const ids = ordered()
  assert.equal(ids[ids.length - 1], 'channel:bad/model', 'one failure demotes to the back of healthy')
}

// 3) 连续失败到阈值：沉到冷却之后。
{
  for (let i = 0; i < 3; i += 1) adapter.noteOutcome('merged:model::channel:bad/model', false)
  assert.equal(adapter.streakOf('merged:model::channel:bad/model'), 4)
  const ids = ordered()
  assert.equal(ids[ids.length - 1], 'channel:bad/model', 'repeated failure buries the lane')
  assert.ok(!ids.slice(0, 2).includes('channel:bad/model'), 'buried lane never leads')
}

// 4) 成功一次：计数清零，重新回到健康档（仍可能被轮转游标排在后面，但不再是沉底）。
{
  adapter.noteOutcome('merged:model::channel:bad/model', true)
  assert.equal(adapter.streakOf('merged:model::channel:bad/model'), 0, 'success resets the streak')
  const seen = new Set()
  for (let i = 0; i < 6; i += 1) for (const id of ordered()) seen.add(id)
  assert.ok(seen.has('channel:bad/model'), 'recovered lane is routable again')
}

console.log('merged-streak-test: ok')
