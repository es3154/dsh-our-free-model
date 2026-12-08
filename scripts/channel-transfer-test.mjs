/**
 * 渠道账号迁移（导出 / 导入）。
 *
 * 钉死四件事：
 *   1. 加解密可往返，信封里不出现任何明文；
 *   2. 口令错、文件错分开报，且错误消息里没有口令；
 *   3. 合并只碰白名单字段 —— 目标机自己的 `dailyUsage` 与多余账号必须保留；
 *   4. 同一个包导入两次，账号数不变（幂等）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.OFM_NO_NETWORK = '1'
const {
  TRANSFER_ERROR, TRANSFER_FORMAT, TransferError, buildTransferBundle, decryptBundle, encryptBundle,
  pickAccountRecord, planTransferImport, readChannelState, sameSecret, transferFileName, writeChannelAccounts,
} = await import('../src/core/channel-transfer.js')

const PASSPHRASE = 'correct horse battery staple'

const SOURCE_ACCOUNTS = [
  {
    id: 'trae-13e48e5d', provider: 'trae', nickname: '一号', enabled: true,
    credentialRef: 'TRAE_ACCOUNT_9A4EC8C2', refreshable: true, createdAt: 1, expiresAt: 2,
    dailyUsage: { date: '2026-12-07', count: 19 },
  },
  {
    id: 'buddy-956407dc', provider: 'buddy', nickname: '二号', enabled: true,
    credentialRef: 'BUDDY_ACCOUNT_31F4EA2F', refreshable: true, createdAt: 3, expiresAt: 4,
  },
]
const SOURCE_CREDENTIALS = {
  TRAE_ACCOUNT_9A4EC8C2: '{"access_token":"trae-secret-token"}',
  BUDDY_ACCOUNT_31F4EA2F: '{"access_token":"buddy-secret-token"}',
}

// 1) 加解密往返；信封里不能出现明文（口令、token、昵称都不行）。
{
  const bundle = buildTransferBundle({ accounts: SOURCE_ACCOUNTS, credentials: SOURCE_CREDENTIALS })
  const envelope = encryptBundle(bundle, PASSPHRASE)
  const text = JSON.stringify(envelope)
  for (const forbidden of ['trae-secret-token', 'buddy-secret-token', '一号', 'TRAE_ACCOUNT_9A4EC8C2']) {
    assert.ok(!text.includes(forbidden), `信封里不该出现明文：${forbidden}`)
  }
  assert.equal(envelope.format, TRANSFER_FORMAT)
  assert.equal(envelope.kdf.iterations, 200_000)

  const back = decryptBundle(envelope, PASSPHRASE)
  assert.equal(back.accounts.length, 2)
  assert.equal(back.accounts[0].id, 'trae-13e48e5d')
  assert.equal(back.credentials.TRAE_ACCOUNT_9A4EC8C2, SOURCE_CREDENTIALS.TRAE_ACCOUNT_9A4EC8C2)
  // `dailyUsage` 不属于迁移字段：导出时就该被摘掉。
  assert.equal(back.accounts[0].dailyUsage, undefined, 'dailyUsage 不进包')
}

// 2) 口令错：明确报口令问题，且消息里没有口令。
{
  const envelope = encryptBundle(buildTransferBundle({
    accounts: SOURCE_ACCOUNTS, credentials: SOURCE_CREDENTIALS,
  }), PASSPHRASE)
  assert.throws(() => decryptBundle(envelope, 'wrong-passphrase'), (error) => {
    assert.ok(error instanceof TransferError)
    assert.equal(error.code, TRANSFER_ERROR.BAD_PASSPHRASE)
    assert.ok(!error.message.includes('wrong-passphrase'))
    assert.ok(!error.message.includes(PASSPHRASE))
    return true
  })
}

// 3) 不是本插件的文件：报「格式不对」，与口令错区分开。
{
  assert.throws(() => decryptBundle({ hello: 'world' }, PASSPHRASE), error => error.code === TRANSFER_ERROR.BAD_FILE)
  assert.throws(() => decryptBundle('not-an-object', PASSPHRASE), error => error.code === TRANSFER_ERROR.BAD_FILE)
  assert.throws(() => decryptBundle(undefined, PASSPHRASE), error => error.code === TRANSFER_ERROR.BAD_FILE)
}

// 4) 空口令直接拒绝（空口令在 PBKDF2 下等于没加密）。
{
  assert.throws(() => encryptBundle({ accounts: [] }, ''), error => error.code === TRANSFER_ERROR.BAD_PASSPHRASE)
  const envelope = encryptBundle({ accounts: [] }, 'x')
  assert.throws(() => decryptBundle(envelope, ''), error => error.code === TRANSFER_ERROR.BAD_PASSPHRASE)
}

// 5) 合并：新增 / 更新 / 保留他机账号 / 目标机 dailyUsage 不被覆盖。
{
  const bundle = buildTransferBundle({ accounts: SOURCE_ACCOUNTS, credentials: SOURCE_CREDENTIALS })
  const currentAccounts = [
    // 目标机已有其一，且带了本地计数与限流标记
    {
      id: 'trae-13e48e5d', provider: 'trae', nickname: '旧名', enabled: false,
      credentialRef: 'TRAE_ACCOUNT_OLD', refreshable: false, createdAt: 9, expiresAt: 9,
      dailyUsage: { date: '2026-12-07', count: 5 }, modelRateLimits: { 'glm-5.3': 123 },
    },
    // 目标机独有的账号，包里有没它 —— 必须原样保留
    { id: 'loomy-7169c801', provider: 'loomy', nickname: '本机号', enabled: true, credentialRef: 'LOOMY_ACCOUNT_2726904E' },
  ]
  const plan = planTransferImport({ bundle, currentAccounts })

  assert.deepEqual(plan.accounts.added, ['buddy-956407dc'])
  assert.deepEqual(plan.accounts.updated, ['trae-13e48e5d'])
  assert.equal(plan.nextAccounts.length, 3, '两条原有 + 一条新增，一个都不能少')

  const merged = plan.nextAccounts.find(account => account.id === 'trae-13e48e5d')
  assert.equal(merged.nickname, '一号', '白名单字段被更新')
  assert.equal(merged.enabled, true)
  assert.equal(merged.credentialRef, 'TRAE_ACCOUNT_9A4EC8C2')
  assert.deepEqual(merged.dailyUsage, { date: '2026-12-07', count: 5 }, '本机计数必须保留')
  assert.deepEqual(merged.modelRateLimits, { 'glm-5.3': 123 }, '本机限流标记必须保留')

  const kept = plan.nextAccounts.find(account => account.id === 'loomy-7169c801')
  assert.equal(kept.nickname, '本机号', '目标机独有的账号不被删也不被改')

  assert.deepEqual(plan.providers.sort(), ['buddy', 'trae'])
  assert.deepEqual(plan.credentials.refs.sort(), ['BUDDY_ACCOUNT_31F4EA2F', 'TRAE_ACCOUNT_9A4EC8C2'])
  assert.deepEqual(plan.credentials.missing, [])
}

// 6) 凭据缺失：账号仍要进包（让用户知道有这个人），但列为 missing。
{
  const bundle = buildTransferBundle({
    accounts: SOURCE_ACCOUNTS,
    credentials: { TRAE_ACCOUNT_9A4EC8C2: 'only-one' },
  })
  const plan = planTransferImport({ bundle, currentAccounts: [] })
  assert.deepEqual(plan.credentials.missing, ['buddy-956407dc'])
  assert.equal(plan.nextAccounts.length, 2, '缺凭据的账号也要导入，标记成待登录')
}

// 7) 幂等：同一个包导入两次，账号数不变。
{
  const bundle = buildTransferBundle({ accounts: SOURCE_ACCOUNTS, credentials: SOURCE_CREDENTIALS })
  const first = planTransferImport({ bundle, currentAccounts: [] })
  const second = planTransferImport({ bundle, currentAccounts: first.nextAccounts })
  assert.equal(second.nextAccounts.length, first.nextAccounts.length)
  assert.deepEqual(second.accounts.added, [])
  assert.equal(second.accounts.updated.length, 2)
}

// 8) state.json 读写：只替换 accounts，其余键原样保留，并原子落盘。
{
  const dir = mkdtempSync(path.join(tmpdir(), 'ofm-transfer-'))
  try {
    const file = path.join(dir, 'state.json')
    writeFileSync(file, JSON.stringify({
      accounts: [{ id: 'a', provider: 'trae' }],
      disabledModels: { trae: { 'glm-5.3': true } },
      providerOrder: ['trae'],
      accountStrategy: { '*': 'round-robin' },
      accountStickyLimit: { '*': 100 },
      antiBan: { '*': { dailyLimit: 0 } },
      loomyPermanentLocked: false,
    }))
    const before = readChannelState(file)
    writeChannelAccounts(file, [{ id: 'a', provider: 'trae' }, { id: 'b', provider: 'buddy' }])

    const after = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(after.accounts.length, 2)
    assert.deepEqual(after.disabledModels, before.disabledModels, '黑名单不能丢')
    assert.deepEqual(after.providerOrder, before.providerOrder, '渠道排序不能丢')
    assert.deepEqual(after.accountStrategy, before.accountStrategy, '轮询策略不能丢')
    assert.deepEqual(after.accountStickyLimit, before.accountStickyLimit, '轮询次数不能丢')
    assert.deepEqual(after.antiBan, before.antiBan, '防封参数不能丢')

    // 读一个不存在的文件：抛 TransferError，不是 TypeError。
    assert.throws(() => readChannelState(path.join(dir, 'nope.json')), error => error instanceof TransferError)

    /**
     * 但导入路径必须放行缺文件（2026-12-08 真实报障：全新机器上导入报
     * 「读不到渠道状态文件」）。渠道包在没有任何账号时**不会**创建 state.json，
     * 而导入正是给这种机器灌第一批账号的操作。
     */
    const missing = path.join(dir, 'nope.json')
    assert.deepEqual(readChannelState(missing, { allowMissing: true }), { accounts: [] },
      'allowMissing returns an empty skeleton instead of throwing')

    // 全新目录整条链路：目录不存在 → 建目录 → 落盘。
    const fresh = path.join(dir, 'never-created', 'channel-pack', 'state.json')
    writeChannelAccounts(fresh, [{ id: 'first', provider: 'trae' }])
    const created = JSON.parse(readFileSync(fresh, 'utf8'))
    assert.deepEqual(created.accounts, [{ id: 'first', provider: 'trae' }],
      'a brand-new machine gets its first accounts written')
    assert.equal(existsSync(path.dirname(fresh)), true, 'the channel-pack directory is created too')
    // 内容坏掉同样要抛，而不是返回空账号表。
    writeFileSync(file, '{ broken')
    assert.throws(() => readChannelState(file), error => error instanceof TransferError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 9) 小工具：口令比较与文件名。
{
  assert.equal(sameSecret('abc', 'abc'), true)
  assert.equal(sameSecret('abc', 'abd'), false)
  assert.equal(sameSecret('abc', 'abcd'), false)
  assert.equal(sameSecret('', ''), false)
  assert.match(transferFileName(new Date('2026-12-07T10:30:00Z')), /^ofm-channels-\d{8}-\d{4}\.ofmkey$/)
}

// 10) 字段白名单：`pickAccountRecord` 不认识的键一律不出现。
{
  const picked = pickAccountRecord({ id: 'x', provider: 'trae', unknownField: 1, dailyUsage: {} })
  assert.deepEqual(Object.keys(picked).sort(), ['id', 'provider'])
}

console.log('channel-transfer-test: ok')
