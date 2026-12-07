/**
 * 到期账号下线。
 *
 * 钉死的是**判据的合取**：`refreshable === false` **且** `expiresAt` 已过，
 * 才算「这个号死了」。把它写成「过期就下线」会顺手删掉一批能自愈的渠道
 * （codearts / raccoon / accio-cn 的 `expiresAt` 今天就在过去），删掉的正是
 * 当下唯一能用的入口 —— 这个套件就是为了不让那次误删重演。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.OFM_NO_NETWORK = '1'
const {
  CHANNEL_STATE_FILE, isAccountUsable, providersWithoutUsableAccount, readAccountEntries, resolveChannelStatePath,
} = await import('../src/core/account-expiry.js')

const NOW = Date.UTC(2026, 11, 7, 7, 30) // 2026-12-07 15:30 +08:00
const DAY = 86_400_000
const PAST = NOW - 20 * DAY
const FUTURE = NOW + 10 * DAY

// 1) 不能续期 + 已过期 = 死。这是 Loomy 的形态，也是本套件存在的理由。
assert.equal(isAccountUsable({ enabled: true, refreshable: false, expiresAt: PAST }, NOW), false,
  'a non-refreshable credential past its expiry is not usable')

// 2) 能续期 + 已过期 = 仍可用（选号前会刷新并回写 expiresAt）。
assert.equal(isAccountUsable({ enabled: true, refreshable: true, expiresAt: PAST }, NOW), true,
  'a refreshable credential past its expiry is still usable — it gets refreshed before use')

// 3) 到期那一刻就算过期（闭区间）：不留「差一秒」的侥幸。
assert.equal(isAccountUsable({ enabled: true, refreshable: false, expiresAt: NOW }, NOW), false,
  'expiry is inclusive — the exact instant already counts as expired')
assert.equal(isAccountUsable({ enabled: true, refreshable: false, expiresAt: NOW + 1 }, NOW), true,
  'one millisecond before expiry is still usable')

// 4) 没有 expiresAt（zcode 那种设备码账号）：没有过期概念，不能用过期否决它。
assert.equal(isAccountUsable({ enabled: true, refreshable: false }, NOW), true,
  'a credential with no expiry has no expiry to be past')

// 5) 用户停用优先于一切。
assert.equal(isAccountUsable({ enabled: false, refreshable: false, expiresAt: PAST }, NOW), false,
  'a disabled account is unusable regardless of expiry')
assert.equal(isAccountUsable({ enabled: false, refreshable: true, expiresAt: FUTURE }, NOW), false,
  'a disabled account is unusable even when its credential is fine')

// 6) 一家渠道只要还剩一个能用的号，就整家保留。
{
  const dead = providersWithoutUsableAccount([
    { provider: 'loomy', enabled: true, refreshable: false, expiresAt: PAST },
    { provider: 'loomy', enabled: true, refreshable: false },            // 没过期概念 ⇒ 可用
    { provider: 'trae', enabled: true, refreshable: true, expiresAt: PAST },
  ], NOW)
  assert.deepEqual([...dead], [], 'one usable account keeps the whole provider alive')
}

// 7) 一家渠道的号全死 ⇒ 下线；别的渠道不受牵连。
{
  const dead = providersWithoutUsableAccount([
    { provider: 'loomy', enabled: true, refreshable: false, expiresAt: PAST },
    { provider: 'trae', enabled: true, refreshable: true, expiresAt: PAST },
    { provider: 'buddy', enabled: true, refreshable: true, expiresAt: FUTURE },
    { provider: 'raccoon', enabled: false, refreshable: true, expiresAt: FUTURE },
  ], NOW)
  assert.deepEqual([...dead].sort(), ['loomy', 'raccoon'],
    'providers whose every account is dead go offline; refreshable and healthy ones stay')
}

// 8) 一条账号都没有的 provider 不在本模块的处理范围（合并层另有 filterRosterByAccount）。
assert.deepEqual([...providersWithoutUsableAccount([], NOW)], [], 'a provider with no entries is not ours to drop')
assert.deepEqual([...providersWithoutUsableAccount([{ provider: '' }], NOW)], [], 'a blank provider is ignored')
assert.deepEqual([...providersWithoutUsableAccount([null, 42, 'x'], NOW)], [], 'junk entries are skipped')

// 9) 读盘：路径优先级、缺文件、坏文件都必须收敛成「不下线」。
{
  const home = mkdtempSync(path.join(tmpdir(), 'ofm-expiry-'))
  try {
    const file = resolveChannelStatePath(home)
    assert.equal(path.basename(file), CHANNEL_STATE_FILE)
    assert.equal(path.dirname(path.dirname(file)), home, 'state.json lives under <home>/channel-pack')

    assert.deepEqual(readAccountEntries(file), [], 'a missing file reads as no accounts')
    assert.deepEqual([...providersWithoutUsableAccount(readAccountEntries(file), NOW)], [],
      'a missing file drops nothing')

    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{not json')
    assert.deepEqual(readAccountEntries(file), [], 'a corrupt file reads as no accounts')

    writeFileSync(file, JSON.stringify({ accounts: [{ provider: 'loomy', enabled: true, refreshable: false, expiresAt: PAST }] }))
    assert.deepEqual([...providersWithoutUsableAccount(readAccountEntries(file), NOW)], ['loomy'],
      'the file is read from the pack state directory')

    // 环境变量优先于 home（与台账同一口径）。
    const override = mkdtempSync(path.join(tmpdir(), 'ofm-expiry-override-'))
    try {
      process.env.DSH_CHANNEL_PACK_STATE_DIR = override
      assert.equal(resolveChannelStatePath(home), path.join(override, 'channel-pack', CHANNEL_STATE_FILE),
        'DSH_CHANNEL_PACK_STATE_DIR wins over <home>')
    } finally {
      delete process.env.DSH_CHANNEL_PACK_STATE_DIR
      rmSync(override, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

console.log('account-expiry-test: ok')
