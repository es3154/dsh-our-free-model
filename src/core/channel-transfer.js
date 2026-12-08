/**
 * 渠道账号迁移：导出 / 导入（2026-12-07 用户需求）。
 *
 * ## 只搬两样东西
 *
 * 账号清单（`state.json` 的 `accounts`）与凭据本体（credentials 服务里的值）。
 * 模型开关、渠道排序、轮询策略、防封参数、自选分组、台账 —— **一律不碰**，
 * 这是用户在方案确认时明确划定的范围。所以本模块不认识 settings、不读
 * `our-free-model/settings.json`，也不写除 `accounts` 之外的任何字段。
 *
 * ## 为什么账号要直接读写 state.json
 *
 * 渠道包没有「批量导入账号」的 RPC：`account.create` 是登录流程的产物，它自己
 * 生成账号、自己拿凭据。迁移要的是「把已有的账号原样放进去」，走登录流程既
 * 拿不到同一个 id、也不该为了迁移去重新登录一遍。
 *
 * 直接写文件是渠道包支持的路径：它的 `AccountPool.ensureLoaded()` 按 mtime
 * 判断外部改动并整份重读（见 `vendor/channel-pack/src/account-pool.ts` 的说明）。
 * 本模块因此只在**保留其余键**的前提下替换 `accounts`，并在写完后由调用方
 * 触发一次目录重建。
 *
 * ## 幂等
 *
 * 以 `account.id` 为准 upsert：包里有、目标机没有 ⇒ 追加；两边都有 ⇒ 覆盖
 * 那 8 个与迁移有关的字段；目标机多出来的 ⇒ 原样保留。同一个包导入两次，
 * 账号数不变。
 */

import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 信封的格式标识：出现在文件里，也用于拒绝不相干的 JSON。 */
export const TRANSFER_FORMAT = 'dsh-our-free-model/channel-credentials'
export const TRANSFER_VERSION = 1

/** PBKDF2 迭代次数。20 万次在现代机器上约 0.2 秒，够挡住离线暴力。 */
export const KDF_ITERATIONS = 200_000
const KDF_DIGEST = 'sha256'
const KEY_BYTES = 32
const SALT_BYTES = 16
const IV_BYTES = 12

/**
 * 迁移相关字段白名单。
 *
 * `dailyUsage` 故意不在其中（用户已停用日限，且跨机计数没有意义）；
 * 但合并时也不会把它删掉 —— 目标机自己的计数照旧留着。
 */
export const TRANSFER_ACCOUNT_FIELDS = Object.freeze([
  'id', 'provider', 'nickname', 'enabled', 'credentialRef', 'refreshable', 'createdAt', 'expiresAt',
])

/** 解密失败的两种原因。调用方据此给出不同的话术。 */
export const TRANSFER_ERROR = Object.freeze({
  BAD_FILE: 'bad-file',
  BAD_PASSPHRASE: 'bad-passphrase',
})

export class TransferError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TransferError'
    this.code = code
  }
}

/**
 * 只留迁移需要的字段。缺失的键直接不出现（`undefined` 不写进 JSON）。
 *
 * @param {Record<string, unknown>} account
 */
export function pickAccountRecord(account) {
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const field of TRANSFER_ACCOUNT_FIELDS) {
    const value = account?.[field]
    if (value === undefined) continue
    out[field] = value
  }
  return out
}

/**
 * 组一份待加密的明文包。
 *
 * @param {{accounts: Array<Record<string, unknown>>, credentials: Record<string, string>, now?: Date}} input
 */
export function buildTransferBundle({ accounts, credentials, now = new Date() }) {
  const list = Array.isArray(accounts) ? accounts : []
  const picked = list
    .map(pickAccountRecord)
    .filter(record => typeof record.id === 'string' && record.id !== '' && typeof record.provider === 'string')
  /** @type {Record<string, string>} */
  const creds = {}
  for (const [ref, value] of Object.entries(credentials ?? {})) {
    if (typeof ref !== 'string' || ref === '') continue
    if (typeof value !== 'string' || value === '') continue
    creds[ref] = value
  }
  return {
    version: TRANSFER_VERSION,
    exportedAt: now.toISOString(),
    accounts: picked,
    credentials: creds,
  }
}

/**
 * 加密成信封。口令为空时直接拒绝 —— 空口令在 PBKDF2 下等价于「没有口令」，
 * 但界面会误以为它受保护。
 *
 * @param {object} plain - {@link buildTransferBundle} 的产物
 * @param {string} passphrase
 */
export function encryptBundle(plain, passphrase) {
  const secret = typeof passphrase === 'string' ? passphrase : ''
  if (secret.length === 0) throw new TransferError(TRANSFER_ERROR.BAD_PASSPHRASE, '口令不能为空')
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)
  const key = pbkdf2Sync(secret, salt, KDF_ITERATIONS, KEY_BYTES, KDF_DIGEST)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain), 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    format: TRANSFER_FORMAT,
    version: TRANSFER_VERSION,
    kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt: salt.toString('base64') },
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

/**
 * 解开信封。
 *
 * ⚠️ 格式不对与口令不对必须分开报：前者是选错文件，后者是打错密码，
 * 提示混在一起用户会反复试密码。
 *
 * ⚠️ 错误消息里绝不带口令，也不带明文片段。
 *
 * @param {unknown} envelope
 * @param {string} passphrase
 */
export function decryptBundle(envelope, passphrase) {
  if (envelope === null || typeof envelope !== 'object') {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '这不是本插件导出的配置文件')
  }
  const box = /** @type {Record<string, any>} */ (envelope)
  if (box.format !== TRANSFER_FORMAT) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '这不是本插件导出的配置文件')
  }
  if (box.version !== TRANSFER_VERSION) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, `不支持的配置版本：${String(box.version)}`)
  }
  for (const field of ['iv', 'tag', 'ciphertext']) {
    if (typeof box[field] !== 'string' || box[field] === '') {
      throw new TransferError(TRANSFER_ERROR.BAD_FILE, '配置文件不完整')
    }
  }
  const saltB64 = box.kdf?.salt
  const iterations = Number(box.kdf?.iterations)
  if (typeof saltB64 !== 'string' || saltB64 === '' || !Number.isFinite(iterations) || iterations <= 0) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '配置文件缺少密钥派生参数')
  }
  const secret = typeof passphrase === 'string' ? passphrase : ''
  if (secret.length === 0) throw new TransferError(TRANSFER_ERROR.BAD_PASSPHRASE, '口令不能为空')

  const key = pbkdf2Sync(secret, Buffer.from(saltB64, 'base64'), iterations, KEY_BYTES, KDF_DIGEST)
  let plaintext
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'))
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(box.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    // GCM 认证失败 = 口令错，或密文被改过。两者对用户是同一种处置：重输或重导。
    throw new TransferError(TRANSFER_ERROR.BAD_PASSPHRASE, '口令不对，或文件已损坏')
  }
  let parsed
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '配置内容无法解析')
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '配置内容缺少账号列表')
  }
  return {
    version: Number(parsed.version) || TRANSFER_VERSION,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : undefined,
    accounts: parsed.accounts.map(pickAccountRecord).filter(record => typeof record.id === 'string' && record.id !== ''),
    credentials: normaliseCredentials(parsed.credentials),
  }
}

/** 凭据表归一化：只留 `ref -> 非空字符串`。 */
function normaliseCredentials(raw) {
  /** @type {Record<string, string>} */
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [ref, value] of Object.entries(raw)) {
    if (typeof ref !== 'string' || ref === '') continue
    if (typeof value !== 'string' || value === '') continue
    out[ref] = value
  }
  return out
}

/**
 * 算出「导入会发生什么」，**不写任何东西**。
 *
 * @param {{bundle: {accounts: Array<Record<string, unknown>>, credentials: Record<string, string>},
 *          currentAccounts: Array<Record<string, unknown>>}} input
 */
export function planTransferImport({ bundle, currentAccounts }) {
  const incoming = Array.isArray(bundle?.accounts) ? bundle.accounts : []
  const current = Array.isArray(currentAccounts) ? currentAccounts : []
  const credentials = normaliseCredentials(bundle?.credentials)

  const byId = new Map()
  for (let index = 0; index < current.length; index += 1) {
    const id = current[index]?.id
    if (typeof id === 'string' && id !== '') byId.set(id, index)
  }

  /** @type {Array<Record<string, unknown>>} 先复制目标机现有账号，保持顺序 */
  const next = current.map(account => ({ ...account }))
  const added = []
  const updated = []
  const missing = []
  const providers = new Set()

  for (const record of incoming) {
    const id = record.id
    const index = byId.get(id)
    if (typeof record.provider === 'string' && record.provider !== '') providers.add(record.provider)
    const ref = typeof record.credentialRef === 'string' ? record.credentialRef : ''
    if (ref === '' || credentials[ref] === undefined) missing.push(id)
    if (index === undefined) {
      next.push({ ...record })
      added.push(id)
    } else {
      // 只覆盖白名单字段：目标机自己的 `dailyUsage`、限流标记等保持不动。
      next[index] = { ...next[index], ...pickAccountRecord(record) }
      updated.push(id)
    }
  }

  return {
    nextAccounts: next,
    accounts: { added, updated },
    credentials: {
      refs: Object.keys(credentials),
      missing,
    },
    providers: [...providers],
  }
}

/**
 * 读 state.json 的完整内容。
 *
 * ## 缺文件必须分两种场合对待（2026-12-08 真实报障）
 *
 * 用户在一台**从没登录过任何渠道**的机器上导入，报
 * 「读不到渠道状态文件（ENOENT …）」。原因是渠道包在没有任何账号时根本不会
 * 创建 `state.json`（`FileStore.load()` 走 `bootstrapFromCredentialRefs()`，
 * 找不到就返回 undefined，不落盘）。而导入恰恰是**给这种机器灌第一批账号**
 * 的操作 —— 把「文件不存在」当成错误拒绝，等于这个功能在全新机器上永远用不了。
 *
 * 所以：
 * - 导出（`allowMissing` 不传）：仍然抛错。导出时「空包」比「报错」更糟，
 *   用户会以为账号导出去了，其实拿到了一个空壳。
 * - 导入（`allowMissing: true`）：返回一份空骨架，后面的合并与写入照常进行。
 *
 * @param {string} file
 * @param {{allowMissing?: boolean}} [options]
 */
export function readChannelState(file, options = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (options.allowMissing === true && error?.code === 'ENOENT') return emptyState()
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, `读不到渠道状态文件（${String(error?.message ?? error)}）`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, `渠道状态文件无法解析（${String(error?.message ?? error)}）`)
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    throw new TransferError(TRANSFER_ERROR.BAD_FILE, '渠道状态文件缺少账号列表')
  }
  return parsed
}

/**
 * 全新机器上的空骨架。
 *
 * 只带 `accounts` 一个键就够：写入时 `writeChannelAccounts` 会在这个骨架上
 * 替换 `accounts` 再落盘，其余键由渠道包下次读取时按缺省值补齐（它的
 * `FileStore.load()` 本来就把缺键当默认：黑名单空表、轮询 `sequential`、
 * 防封走 `DEFAULT_ANTI_BAN`）—— 这正是「新装机器」该有的状态。
 */
function emptyState() {
  return { accounts: [] }
}

/**
 * 只替换 `accounts`，其余键原样写回（黑名单、策略、防封、渠道排序都还在里面）。
 *
 * 先写临时文件再 rename：渠道包随时可能因为一次请求去读这个文件，
 * 半个文件的 JSON 会让它整份回退成空账号表。
 *
 * 目录也在这里补建：全新机器上 `<home>/channel-pack/` 这个目录同样不存在
 * （渠道包直到第一次写账号才建它），不建的话 rename 会以 ENOENT 失败。
 *
 * @param {string} file
 * @param {Array<Record<string, unknown>>} accounts
 */
export function writeChannelAccounts(file, accounts) {
  const state = readChannelState(file, { allowMissing: true })
  state.accounts = accounts
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.transfer.tmp`
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 })
  renameSync(temp, file)
}

/**
 * 常量时间比较两个口令是否一致（界面「输入两遍」的校验在服务端再做一次）。
 * 长度不同直接返回 false，`timingSafeEqual` 对长度敏感。
 */
export function sameSecret(a, b) {
  const left = Buffer.from(typeof a === 'string' ? a : '')
  const right = Buffer.from(typeof b === 'string' ? b : '')
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

/** 导出文件名：`ofm-channels-20261207-1830.ofmkey`。 */
export function transferFileName(now = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `ofm-channels-${stamp}.ofmkey`
}
