/**
 * 渠道账号导入导出的**路由层**（2026-12-07）。
 *
 * 纯函数逻辑在 `channel-transfer-test.mjs` 里已钉死；这里测真实 HTTP 处理器
 * 的三条路由，重点是不变量：
 *
 *   1. 导出：两次口令不一致 → 400，且**不产生文件**；
 *   2. 预览：不写任何东西（指纹不变）；
 *   3. 导入：必须 `confirm: true` 才落盘，缺了 → 400 且文件不动；
 *   4. 一轮完整往返：导出的包导回同一份 state.json，账号数不变；
 *   5. 口令错 → 403，文件不动；
 *   6. 没有凭据服务时导出标注 `credentialsAvailable: false`，不静默生成空壳。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

process.env.OFM_NO_NETWORK = '1'
const { createApiRoutes } = await import('../index.js')

const PASSPHRASE = 'transfer-test-passphrase'

function request(handler, routePath, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  req.url = `/api/our-free-model${routePath}`
  req.headers = { host: '127.0.0.1:18900', origin: 'http://127.0.0.1:18900', 'content-type': 'application/json' }
  req.socket = { remoteAddress: '127.0.0.1' }
  let status, result
  return handler(req, {
    writeHead: value => { status = value },
    end: value => { result = value === undefined ? undefined : JSON.parse(value) },
  }).then(() => ({ status, result }))
}

const dir = mkdtempSync(path.join(tmpdir(), 'ofm-transfer-api-'))
const statePath = path.join(dir, 'state.json')

/** 初始 state：两个账号，外加一堆「不许动」的旁支字段。 */
function seed() {
  writeFileSync(statePath, JSON.stringify({
    accounts: [
      {
        id: 'trae-1', provider: 'trae', nickname: '一号', enabled: true,
        credentialRef: 'TRAE_A', refreshable: true, createdAt: 1, expiresAt: 2,
        dailyUsage: { date: '2026-12-07', count: 7 },
      },
      { id: 'buddy-1', provider: 'buddy', nickname: '二号', enabled: true, credentialRef: 'BUDDY_A' },
    ],
    disabledModels: { trae: { 'glm-5.3': true } },
    providerOrder: ['trae', 'buddy'],
    accountStrategy: { '*': 'round-robin' },
    accountStickyLimit: { '*': 100 },
    antiBan: { '*': { dailyLimit: 0 } },
    loomyPermanentLocked: false,
  }, null, 2))
}
seed()
const fingerprint = () => readFileSync(statePath, 'utf8')

/** 假的凭据服务：内存 map。 */
function makeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    resolve: async ref => (store.has(ref) ? { value: store.get(ref) } : undefined),
    set: async (ref, value) => { store.set(ref, value) },
  }
}

let refreshes = 0
function makeHandler(credentials) {
  return createApiRoutes({
    channelTransfer: {
      statePath,
      credentials: () => credentials,
      refresh: async () => { refreshes += 1 },
    },
    logger: { warn() {} },
  })
}

// ── 1. 导出：口令不一致 → 400，且没有文件产生 ────────────────────────────────
{
  const credentials = makeCredentials({ TRAE_A: 'trae-token', BUDDY_A: 'buddy-token' })
  const handler = makeHandler(credentials)
  const { status, result } = await request(handler, '/channel-export', {
    passphrase: PASSPHRASE, confirmPassphrase: 'something-else',
  })
  assert.equal(status, 400)
  assert.equal(result.file, undefined, '口令不一致时不该产出文件')

  const empty = await request(handler, '/channel-export', { passphrase: '' })
  assert.equal(empty.status, 400, '空口令直接拒绝')
}

// ── 2. 导出成功：包里有账号与凭据，且不含明文 ────────────────────────────────
let exportedFile
{
  const credentials = makeCredentials({ TRAE_A: 'trae-token', BUDDY_A: 'buddy-token' })
  const handler = makeHandler(credentials)
  const { status, result } = await request(handler, '/channel-export', {
    passphrase: PASSPHRASE, confirmPassphrase: PASSPHRASE,
  })
  assert.equal(status, 200)
  assert.equal(result.accounts, 2)
  assert.equal(result.credentials, 2)
  assert.equal(result.credentialsAvailable, true)
  assert.match(result.filename, /^ofm-channels-\d{8}-\d{4}\.ofmkey$/)
  for (const plain of ['trae-token', 'buddy-token', '一号']) {
    assert.ok(!result.file.includes(plain), `导出文件里不该出现明文：${plain}`)
  }
  exportedFile = result.file
}

// ── 3. 预览：只算不写 ────────────────────────────────────────────────────────
{
  const before = fingerprint()
  const credentials = makeCredentials()
  const handler = makeHandler(credentials)
  const { status, result } = await request(handler, '/channel-import/preview', {
    envelope: exportedFile, passphrase: PASSPHRASE,
  })
  assert.equal(status, 200)
  assert.equal(result.preview.accounts.added, 0, '同一个 state 里两个账号都已存在')
  assert.equal(result.preview.accounts.updated, 2)
  assert.equal(fingerprint(), before, '预览不许改文件')
  assert.equal(credentials.store.size, 0, '预览不许写凭据')
  assert.equal(refreshes, 0, '预览不许触发目录重建')
}

// ── 4. 导入缺 confirm → 400，文件不动 ────────────────────────────────────────
{
  const before = fingerprint()
  const handler = makeHandler(makeCredentials())
  const { status } = await request(handler, '/channel-import', {
    envelope: exportedFile, passphrase: PASSPHRASE,
  })
  assert.equal(status, 400)
  assert.equal(fingerprint(), before, '没有确认就不许写')

  const wrong = await request(handler, '/channel-import', {
    envelope: exportedFile, passphrase: 'wrong-passphrase', confirm: true,
  })
  assert.equal(wrong.status, 403, '口令错是 403，与「文件不对」区分开')
  assert.equal(fingerprint(), before, '口令错时文件不动')
}

// ── 5. 真导入：账号与凭据都写入，旁支字段一个不丢 ────────────────────────────
{
  const credentials = makeCredentials()
  const handler = makeHandler(credentials)
  const { status, result } = await request(handler, '/channel-import', {
    envelope: exportedFile, passphrase: PASSPHRASE, confirm: true,
  })
  assert.equal(status, 200)
  assert.equal(result.applied, true)
  assert.equal(result.credentials.written, 2)
  assert.equal(result.credentials.failed, 0)
  assert.equal(refreshes, 1, '导入成功后要触发一次目录重建')

  const after = JSON.parse(fingerprint())
  assert.equal(after.accounts.length, 2, '账号数不变（幂等）')
  assert.equal(credentials.store.get('TRAE_A'), 'trae-token')
  assert.equal(credentials.store.get('BUDDY_A'), 'buddy-token')
  // 「只搬账号」的硬约束：其余设置一律不动。
  assert.deepEqual(after.disabledModels, { trae: { 'glm-5.3': true } })
  assert.deepEqual(after.providerOrder, ['trae', 'buddy'])
  assert.deepEqual(after.accountStrategy, { '*': 'round-robin' })
  assert.deepEqual(after.accountStickyLimit, { '*': 100 })
  assert.deepEqual(after.antiBan, { '*': { dailyLimit: 0 } })
  // 本机 dailyUsage 不许被包里的空值覆盖。
  assert.deepEqual(after.accounts.find(a => a.id === 'trae-1').dailyUsage, { date: '2026-12-07', count: 7 })
}

// ── 6. 新账号：目标机没有的会被追加，多余的不删 ──────────────────────────────
{
  writeFileSync(statePath, JSON.stringify({ accounts: [{ id: 'old-only', provider: 'zcode' }], disabledModels: {} }))
  const handler = makeHandler(makeCredentials())
  const { status, result } = await request(handler, '/channel-import', {
    envelope: exportedFile, passphrase: PASSPHRASE, confirm: true,
  })
  assert.equal(status, 200)
  assert.equal(result.accounts.added, 2)
  const after = JSON.parse(fingerprint())
  assert.equal(after.accounts.length, 3, '本机独有的账号必须保留')
  assert.ok(after.accounts.some(a => a.id === 'old-only'))
}

// ── 7. 没有凭据服务：导出标注不可用，不是静默空壳 ────────────────────────────
{
  seed()
  const handler = makeHandler(null)
  const { status, result } = await request(handler, '/channel-export', {
    passphrase: PASSPHRASE, confirmPassphrase: PASSPHRASE,
  })
  assert.equal(status, 200)
  assert.equal(result.credentialsAvailable, false, '没有凭据服务要明说')
  assert.equal(result.credentials, 0)
  assert.equal(result.missing, 2, '账号数照样报出来，让用户知道缺几条')

  /**
   * 预览也要说清「本机没凭据服务」：否则用户以为导入完就登好了，
   * 回头发现每个号都要重登。这个字段是界面那句话的唯一依据。
   */
  const preview = await request(handler, '/channel-import/preview', {
    envelope: result.file, passphrase: PASSPHRASE,
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.result.preview.credentials.serviceAvailable, false,
    'preview must report that credentials cannot be written here')
}

// ── 8. 不是本插件的文件 → 400（而不是 403 口令错） ───────────────────────────
{
  const handler = makeHandler(makeCredentials())
  const { status } = await request(handler, '/channel-import/preview', {
    envelope: JSON.stringify({ hello: 'world' }), passphrase: PASSPHRASE,
  })
  assert.equal(status, 400)
}

// ── 9. 全新机器：state.json 从不存在（真实报障场景） ────────────────────────
{
  /**
   * 用户的原话：「读不到渠道状态文件（ENOENT …）导入到我的另一台电脑提示」。
   *
   * 那台机器从没登录过任何渠道，渠道包不会创建 state.json；导入正是给它
   * 灌第一批账号的操作。这条用例走完整 HTTP 往返：先导出（用已有文件），
   * 再把同一个包装进空目录。
   */
  const freshHome = mkdtempSync(path.join(tmpdir(), 'ofm-fresh-'))
  const freshState = path.join(freshHome, 'channel-pack', 'state.json')
  try {
    // 导出侧仍用旧的种子文件（导出不允许缺文件）。
    seed()
    const creds = makeCredentials({ TRAE_A: 'trae-token', BUDDY_A: 'buddy-token' })
    const exporter = makeHandler(creds)
    const exported = await request(exporter, '/channel-export', {
      passphrase: PASSPHRASE, confirmPassphrase: PASSPHRASE,
    })
    assert.equal(exported.status, 200)

    // 目标机：文件与目录都不存在。
    assert.equal(existsSync(freshState), false, 'sanity: the target machine has no state.json')
    const importer = createApiRoutes({
      channelTransfer: {
        statePath: freshState,
        credentials: () => creds,
        refresh: async () => {},
      },
      logger: { warn() {} },
    })

    const preview = await request(importer, '/channel-import/preview', {
      envelope: exported.result.file, passphrase: PASSPHRASE,
    })
    assert.equal(preview.status, 200, 'preview must work on a machine with no state.json')
    assert.equal(preview.result.preview.accounts.added, 2, 'both accounts are new here')

    const applied = await request(importer, '/channel-import', {
      envelope: exported.result.file, passphrase: PASSPHRASE, confirm: true,
    })
    assert.equal(applied.status, 200, 'import must work on a machine with no state.json')
    assert.equal(applied.result.applied, true)
    assert.equal(applied.result.accounts.added, 2)
    assert.equal(applied.result.credentials.written, 2)

    const written = JSON.parse(readFileSync(freshState, 'utf8'))
    assert.equal(written.accounts.length, 2, 'the first accounts land on the new machine')
    assert.deepEqual(written.accounts.map(a => a.id).sort(), ['buddy-1', 'trae-1'])

    // 导出侧仍然拒绝缺文件：空包比报错更糟。
    const emptyHome = path.join(freshHome, 'empty')
    const strict = createApiRoutes({
      channelTransfer: {
        statePath: path.join(emptyHome, 'channel-pack', 'state.json'),
        credentials: () => creds,
        refresh: async () => {},
      },
      logger: { warn() {} },
    })
    const refused = await request(strict, '/channel-export', {
      passphrase: PASSPHRASE, confirmPassphrase: PASSPHRASE,
    })
    assert.equal(refused.status, 500, 'export still refuses an empty channel state')
  } finally {
    rmSync(freshHome, { recursive: true, force: true })
  }
}

rmSync(dir, { recursive: true, force: true })
console.log('channel-transfer-api-test: ok')
