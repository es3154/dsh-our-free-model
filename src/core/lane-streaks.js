/**
 * 渠道「连续失败」计数的落盘版（2026-12-07 用户裁定后补）。
 *
 * ## 为什么需要独立一份存储
 *
 * 早先这份计数是 `adapter.js` 里的一个模块级 `Map`：插件每次热重载就清零，
 * 而 2026-12-07 一天内重载了三次 —— 一条永久坏掉的渠道只要「攒够 2 次」之前
 * 赶上一次重载，就永远回到队首。计数必须跨进程存活，否则降权只是摆设。
 *
 * ## 为什么带 TTL
 *
 * 计数语义是「**最近**连续失败了几次」。昨天傍晚栽过三次的渠道，今天上午不该
 * 继承那三次的降权：上游很可能早就好了，而我们没有任何证据。所以超过
 * {@link STREAK_TTL_MS} 没有新失败，读数就归零（条目也顺手清掉）。
 *
 * 代价写在明处：一条永久坏的渠道在空闲 30 分钟后会被重新试一次。一次尝试换
 * 「不把一条好渠道永久拉黑」，这个交换是划算的。
 *
 * ## 落盘时机
 *
 * 每次失败都写 —— 但 `JsonStore` 自带 800ms 防抖 + `unref`，连续失败只会合并
 * 成一次写；写入失败也只会警告一次，绝不影响正在进行的请求。
 */

import path from 'node:path'
import { JsonStore } from '../store.js'

/** 超过这个时长没有新失败，计数作废（`0` 次）。 */
export const STREAK_TTL_MS = 30 * 60 * 1000

/**
 * 连续失败到第几次开始降权（让出主用位置）。
 *
 * 一次就够：主备表的意义就是「主不行立刻上备」，不该等攒够次数。
 */
export const STREAK_DEMOTE_AT = 1

/**
 * 连续失败到第几次一律沉底（连换人都不再优先考虑）。
 *
 * 到这一步基本可以断定是账号态问题（登录过期、令牌失效），等用户重登。
 */
export const STREAK_BURY_AT = 4

/** 计数的上限：`STREAK_BURY_AT` 之上再多记没有意义，只留一点余量。 */
const STREAK_MAX = STREAK_BURY_AT + 8

const INITIAL = Object.freeze({ version: 1, lanes: {} })

/**
 * 建一个计数存储。
 *
 * @param {{file?: string, log?: (message: string) => void}} [options]
 *   `file` 省略时退化成纯内存（单测 / 独立包没有数据目录的场景）。
 */
export function createLaneStreakStore(options = {}) {
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : undefined
  const store = file === undefined ? null : new JsonStore(file, structuredClone(INITIAL), { log: options.log })
  /** @type {Map<string, {count: number, at: number}>} */
  const live = new Map()

  // 载入时同样按 TTL 过滤：崩溃前写下的旧条目不该越过一次闲置继续生效。
  if (store !== null) {
    const loaded = store.get()?.lanes
    const now = Date.now()
    if (loaded !== null && typeof loaded === 'object') {
      for (const [key, value] of Object.entries(loaded)) {
        const count = Number(value?.count)
        const at = Number(value?.at)
        if (!Number.isFinite(count) || count <= 0) continue
        if (!Number.isFinite(at) || now - at > STREAK_TTL_MS) continue
        live.set(key, { count: Math.min(Math.trunc(count), STREAK_MAX), at })
      }
    }
  }

  function persist() {
    if (store === null) return
    const lanes = {}
    for (const [key, value] of live) lanes[key] = { count: value.count, at: value.at }
    store.update({ lanes })
  }

  return {
    /**
     * 当前连续失败次数。过期条目读作 0（并顺手删掉）。
     *
     * @param {string} key - `<合并行 id>::<渠道 id>`
     */
    streakOf(key) {
      const entry = live.get(key)
      if (entry === undefined) return 0
      if (Date.now() - entry.at > STREAK_TTL_MS) {
        live.delete(key)
        persist()
        return 0
      }
      return entry.count
    },

    /**
     * 记一次结果。
     *
     * @param {string} key
     * @param {boolean} ok - 成功即清零（它证明自己现在是好的）。
     * @param {{cap?: number}} [limit] - `cap` 给这条记录的空间上限。
     *   「拒绝请求」这类**可能冤枉渠道**的失败用它压在 `STREAK_BURY_AT` 之下：
     *   降一次权可以，但永远不因此把它彻底沉底。
     */
    note(key, ok, limit = {}) {
      if (ok) {
        if (live.delete(key)) persist()
        return
      }
      const now = Date.now()
      const previous = live.get(key)
      const base = previous !== undefined && now - previous.at <= STREAK_TTL_MS ? previous.count : 0
      const cap = Number(limit?.cap)
      const ceiling = Number.isFinite(cap) && cap > 0 ? Math.min(cap, STREAK_MAX) : STREAK_MAX
      live.set(key, { count: Math.min(base + 1, ceiling), at: now })
      persist()
    },

    /** 清掉过期条目（周期任务或测试用）。 */
    prune() {
      const now = Date.now()
      let dropped = false
      for (const [key, value] of live) {
        if (now - value.at > STREAK_TTL_MS) {
          live.delete(key)
          dropped = true
        }
      }
      if (dropped) persist()
    },

    /** 供测试与诊断：当前全部条目（已过期的不返回）。 */
    snapshot() {
      const now = Date.now()
      const rows = {}
      for (const [key, value] of live) {
        if (now - value.at <= STREAK_TTL_MS) rows[key] = value.count
      }
      return rows
    },

    /** 立刻落盘（`dispose` 会自动调用一次）。 */
    flush() {
      store?.flush()
    },

    dispose() {
      store?.dispose()
      live.clear()
    },
  }
}

/** 默认文件位置：插件数据目录下。 */
export function laneStreakPath(dataDir) {
  return path.join(dataDir, 'lane-streaks.json')
}
