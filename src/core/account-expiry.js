/**
 * 到期账号下线（2026-12-07 用户裁定：「到期禁用啊，不要存侥幸」）。
 *
 * ## 这条规则只处理一种账号：**不能续期且已过期**
 *
 * 渠道包的账号池里，`expiresAt` 有两种含义，混着读会两头错：
 *
 * - `refreshable === true`（绝大多数渠道）：过期只是「该刷新了」。选号前会
 *   先刷一次并把新的 `expiresAt` 写回池子（见 `vendor/channel-pack/src/
 *   expiry-sync.ts`）。按过期剔人，会把 codearts / raccoon / accio-cn 这些
 *   **能自愈**的号一起删掉，删掉的还是当下唯一的可用入口。
 * - `refreshable === false`：服务端根本没有续期端点（Loomy 就是），那份
 *   `expiresAt` 是登录那一刻的快照，**之后永远不会变**。过期就是死刑，
 *   唯一出路是重新登录。留它在池里，等于每回合把十几秒押在「万一上游还认」
 *   上 —— 2026-12-07 实测：Loomy 过期 20 天仍在候选里，3 次请求全被拒。
 *
 * 所以判据是两者的**合取**，不是「过期就删」。
 *
 * ## 数据来源与边界
 *
 * 读的是渠道包自己的 `state.json`（只读，不写）。这与 `channel-usage.js`
 * 读 `token-ledger.json` 是同一个口径：插件从不修改 vendor 的状态文件，
 * 只在读取侧补一层视图。
 *
 * 读不到、解析失败、没有该文件 —— 一律返回空集（= 不做任何下线）。宁可
 * 多留一条可能失败的渠道，也不能因为一次读盘失败把选择器清空。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

/** 渠道包的状态文件名（与 `vendor/channel-pack/src/channel-pack-store.ts` 一致）。 */
export const CHANNEL_STATE_FILE = 'state.json'

/**
 * `state.json` 的路径。优先级与台账一致：
 * `DSH_CHANNEL_PACK_STATE_DIR` → `<home>`，再拼 `channel-pack/<file>`。
 *
 * @param {string} home - DSH 家目录（`~/.dsh`）
 */
export function resolveChannelStatePath(home) {
  const override = process.env.DSH_CHANNEL_PACK_STATE_DIR
  const base = typeof override === 'string' && override.trim() !== '' ? override.trim() : home
  return path.join(base, 'channel-pack', CHANNEL_STATE_FILE)
}

/**
 * 读出账号条目。任何异常都收敛成空数组。
 *
 * @param {string | undefined} file
 * @returns {Array<Record<string, unknown>>}
 */
export function readAccountEntries(file) {
  if (typeof file !== 'string' || file === '') return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const accounts = parsed?.accounts
    return Array.isArray(accounts) ? accounts.filter(entry => entry !== null && typeof entry === 'object') : []
  } catch {
    return []
  }
}

/**
 * 单个账号此刻还能不能用。
 *
 * 三条判据按「最便宜的先否决」排：
 * 1. 被用户停用 → 不能用；
 * 2. 读不到 `expiresAt` → 当作「没有过期概念」（zcode 这类设备码账号就没有），
 *    不能用过期去否决它；
 * 3. 能续期 → 过期只是待刷新，仍算可用；不能续期 → 过期即下线。
 *
 * `expiresAt` 用**闭区间**：到期那一刻就算过期。差 1 秒留它一条命，正是
 * 下一回合再撞一次必然失败的那种「侥幸」。
 *
 * @param {Record<string, unknown>} account
 * @param {number} now - 毫秒时间戳
 */
export function isAccountUsable(account, now) {
  if (account.enabled === false) return false
  const expiresAt = account.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return true
  if (account.refreshable === true) return true
  return expiresAt > now
}

/**
 * 哪些 provider 已经「一个能用的账号都不剩」。
 *
 * 只统计**有账号条目**的 provider：一条账号都没有的渠道不在这里处理 ——
 * 合并层另有 `filterRosterByAccount` 按「有没有登录」判它，两者职责不重叠
 * （这里是「有号但号全废了」）。
 *
 * @param {Array<Record<string, unknown>>} accounts
 * @param {number} [now]
 * @returns {Set<string>}
 */
export function providersWithoutUsableAccount(accounts, now = Date.now()) {
  /** @type {Map<string, { total: number, usable: number }>} */
  const tally = new Map()
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (account === null || typeof account !== 'object') continue
    const provider = typeof account.provider === 'string' ? account.provider.trim() : ''
    if (provider === '') continue
    const row = tally.get(provider) ?? { total: 0, usable: 0 }
    row.total += 1
    if (isAccountUsable(account, now)) row.usable += 1
    tally.set(provider, row)
  }
  const dead = new Set()
  for (const [provider, row] of tally) {
    if (row.total > 0 && row.usable === 0) dead.add(provider)
  }
  return dead
}
