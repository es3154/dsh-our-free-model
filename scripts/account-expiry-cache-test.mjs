/**
 * 到期渠道下线时，**磁盘缓存不许把它救回来**（2026-12-07 回归）。
 *
 * 缺陷原样：`refreshChannelCatalog` 把死掉的渠道从 `rows` 里摘掉后，顺手也把
 * `providers` 过滤了。而 `mergeChannelCatalogRows` 的规则是「`providers` 里没
 * 出现的渠道 ⇒ 保留磁盘旧行」—— 于是刚摘掉的行被当成「本轮没扫到」，从缓存
 * 原样补回、再写回磁盘。日志里明明打了 `dropped from the model list`，选择器
 * 里那一行却还在，用户照样能选中它去撞墙。
 *
 * 这个套件钉的是「只过滤 rows、不动 providers」这一条。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.OFM_NO_NETWORK = '1'
const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')

const PAST = Date.now() - 20 * 86_400_000

/** 写渠道包的 state.json（本插件只读它）。 */
function writeState(home, accounts) {
  const dir = path.join(home, 'channel-pack')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ accounts }))
}

/** 一个最小可用的宿主 llm 替身：两家渠道，各一个同名模型。 */
function makeLlm(providers) {
  return {
    // ⚠️ `listProviders` 返回的是 `{id}` 对象，不是字符串（`readChannelRosters` 读 `.id`）。
    listProviders: () => providers.map(id => ({ id })),
    listModels: async () => [{ id: 'm', name: 'M' }],
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8192 }),
  }
}

const warnings = []

function makeRuntime(home, providers) {
  const dataDir = path.join(home, 'our-free-model')
  const stores = createRuntimeStores({ dataDir, logger: { warn() {} } })
  stores.settings.update({ enabled: true, combos: [], allocation: { enabled: false } })
  const runtime = createModelRuntime({
    ...stores,
    dataDir,
    logger: { warn: message => warnings.push(message), debug() {} },
    llm: makeLlm(providers),
    packProviders: new Set(providers),
    channelPackRoster: async () => ({
      providers: providers.map(provider => ({ provider, models: [{ id: 'm', name: 'M' }] })),
    }),
    channelPackProviderClosed: async () => false,
    channelPackLaneHealth: async () => ({ freeAccounts: 1, limitedAccounts: 0, hasAccount: true }),
  })
  return { runtime, stores, dataDir }
}

// 1) 缓存里存着该渠道的行，账号随后过期且不可续期 ⇒ 行必须真的消失，且不回潮。
{
  const home = mkdtempSync(path.join(tmpdir(), 'ofm-expiry-cache-'))
  try {
    const providers = ['loomy', 'buddy']
    // 第一轮：账号健康（可续期），行正常进缓存。
    writeState(home, [
      { provider: 'loomy', enabled: true, refreshable: true, expiresAt: PAST },
      { provider: 'buddy', enabled: true, refreshable: true, expiresAt: PAST },
    ])
    const { runtime, stores } = makeRuntime(home, providers)
    await runtime.refreshChannelCatalog()
    const before = (stores.catalogStore.get().channelRows ?? []).map(row => row.provider)
    assert.ok(before.includes('loomy'), 'sanity: the healthy round caches the loomy rows')
    assert.ok(before.includes('buddy'), 'sanity: the healthy round caches the buddy rows')

    // 第二轮：loomy 变成「过期且不能自续期」——正是 Loomy 的真实形态。
    writeState(home, [
      { provider: 'loomy', enabled: true, refreshable: false, expiresAt: PAST },
      { provider: 'buddy', enabled: true, refreshable: true, expiresAt: PAST },
    ])
    warnings.length = 0
    await runtime.refreshChannelCatalog()

    const after = (stores.catalogStore.get().channelRows ?? []).map(row => row.provider)
    assert.ok(!after.includes('loomy'), 'a dead channel must not come back from the disk cache')
    assert.ok(after.includes('buddy'), 'a refreshable channel past its expiry is untouched')

    const live = runtime.catalog.filter(entry => String(entry.id).includes('loomy'))
    assert.equal(live.length, 0, 'the live catalog has no loomy row either')
    assert.ok(
      warnings.some(line => line.includes('loomy') && line.includes('dropped from the model list')),
      'the drop is announced',
    )
    runtime.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// 2) 账号恢复（重新登录）后，行自己回来 —— 下线是读时判断，不是黑名单。
{
  const home = mkdtempSync(path.join(tmpdir(), 'ofm-expiry-return-'))
  try {
    const providers = ['loomy', 'buddy']
    writeState(home, [
      { provider: 'loomy', enabled: true, refreshable: false, expiresAt: PAST },
      { provider: 'buddy', enabled: true, refreshable: true, expiresAt: PAST },
    ])
    const { runtime, stores } = makeRuntime(home, providers)
    await runtime.refreshChannelCatalog()
    assert.ok(
      !(stores.catalogStore.get().channelRows ?? []).some(row => row.provider === 'loomy'),
      'sanity: the dead channel starts out dropped',
    )

    // 重新登录：新的 expiresAt、能续期。
    writeState(home, [
      { provider: 'loomy', enabled: true, refreshable: true, expiresAt: Date.now() + 30 * 86_400_000 },
      { provider: 'buddy', enabled: true, refreshable: true, expiresAt: PAST },
    ])
    await runtime.refreshChannelCatalog()
    const back = (stores.catalogStore.get().channelRows ?? []).filter(row => row.provider === 'loomy')
    assert.ok(back.length > 0, 'logging in again brings the rows back with no manual step')
    runtime.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// 3) 读不到 state.json 时一律不下线（宁可多留，不可误删）。
{
  const home = mkdtempSync(path.join(tmpdir(), 'ofm-expiry-missing-'))
  try {
    const providers = ['loomy', 'buddy']
    const { runtime, stores } = makeRuntime(home, providers)
    await runtime.refreshChannelCatalog()
    const rows = (stores.catalogStore.get().channelRows ?? []).map(row => row.provider)
    assert.ok(rows.includes('loomy'), 'with no state file nothing is dropped')
    assert.ok(rows.includes('buddy'), 'with no state file nothing is dropped')
    runtime.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

console.log('account-expiry-cache-test: ok')
