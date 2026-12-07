/**
 * Pre-computed allocation.
 *
 * The contract this suite pins:
 *   1. the planner returns primary + backup and keeps a healthy primary stable;
 *   2. the request path only reads the assignment (no per-call ranking);
 *   3. a pre-commit failure promotes the backup immediately;
 *   4. a cold start without an assignment has one emergency fallback and asks
 *      the scheduler to fill the slot.
 */
import assert from 'node:assert/strict'

process.env.OFM_NO_NETWORK = '1'
const { FreeModelAdapter } = await import('../src/adapter.js')
const { createAssignmentStore } = await import('../src/core/allocation.js')

const LANES = [
  { id: 'channel:qoder/glm', provider: 'qoder', model: 'glm' },
  { id: 'channel:trae/glm', provider: 'trae', model: 'glm' },
  { id: 'channel:codearts/glm', provider: 'codearts', model: 'glm' },
]

const health = (freeAccounts, extra = {}) => ({ freeAccounts, limitedAccounts: 0, hasAccount: true, ...extra })

function makeEntry(overrides = {}) {
  return {
    id: 'merged:glm',
    name: 'GLM',
    channel: 'merged',
    merged: LANES,
    stickyTurns: 1,
    laneHealth: {
      'qoder/glm': health(3),
      'trae/glm': health(2),
      'codearts/glm': health(1),
    },
    ...overrides,
  }
}

function makeAdapter(store, extra = {}) {
  const calls = { request: 0 }
  const adapter = new FreeModelAdapter({
    state: () => ({ settings: {}, catalog: [] }),
    warn: () => {},
    log: () => {},
    recordTurn: () => {},
    visionOf: (provider) => provider === 'qoder',
    getAssignment: (key, variant) => store.get(key, variant),
    promoteAssignment: (key, laneId) => {
      calls.request += 1
      return store.promote(key, laneId)
    },
    requestAssignment: () => { calls.request += 1 },
    ...extra,
  })
  return { adapter, calls }
}

function successRun(order) {
  return async function* runChannel(_options, entry) {
    order.push(entry.id)
    yield { type: 'text-delta', text: 'VISIBLE_ANSWER' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return { advance: false, verdict: null, ok: true }
  }
}

function failThenSuccess(order) {
  return async function* runChannel(_options, entry) {
    order.push(entry.id)
    if (order.length === 1) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 quota', code: 'RATE_LIMIT' } } }
      return { advance: true, verdict: { kind: 'rate_limit', scope: 'account', retryable: true, cooldownMs: 60_000 }, ok: false }
    }
    yield { type: 'text-delta', text: 'VISIBLE_ANSWER' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return { advance: false, verdict: null, ok: true }
  }
}

async function collect(iterator) {
  const chunks = []
  for await (const chunk of iterator) chunks.push(chunk)
  return chunks
}

// 1) Stable primary: a healthy primary survives a replan even if another lane
//    advertises more free accounts.
{
  const store = createAssignmentStore()
  const { adapter } = makeAdapter(store)
  const entry = makeEntry()
  const snapshot = { catalog: [entry], settings: {} }
  const first = adapter.planAssignments(snapshot)
  assert.ok(first.has('merged:glm'), 'planner produces a slot')
  store.replace(first, store.revision)
  const before = store.get('merged:glm', 'text')
  assert.ok(before?.primary && before?.backup, 'primary and backup are present')
  assert.notEqual(before.primary.id, before.backup.id, 'backup is a different lane')

  entry.laneHealth['codearts/glm'] = health(9)
  const second = adapter.planAssignments(snapshot)
  store.replace(second, store.revision)
  const after = store.get('merged:glm', 'text')
  assert.equal(after.primary.id, before.primary.id, 'healthy primary is stable across plans')
}

// 2) An unusable primary is replaced.
{
  const store = createAssignmentStore()
  const { adapter } = makeAdapter(store)
  const entry = makeEntry()
  const snapshot = { catalog: [entry], settings: {} }
  const initial = adapter.planAssignments(snapshot)
  store.replace(initial, store.revision)
  const before = store.get('merged:glm', 'text')
  entry.laneHealth[`${before.primary.provider}/glm`] = health(0, { resetAtMs: Date.now() + 60 * 60_000 })
  const next = adapter.planAssignments(snapshot)
  store.replace(next, store.revision)
  const after = store.get('merged:glm', 'text')
  assert.notEqual(after.primary.id, before.primary.id, 'cooling primary is replaced')
  assert.equal(adapter.isLaneUsable(entry, { id: before.primary.id, provider: before.primary.provider, model: before.primary.model }), false)
}

// 3) Promotion removes the failed lane and moves the backup up.
{
  const store = createAssignmentStore()
  const { adapter } = makeAdapter(store)
  const entry = makeEntry()
  store.replace(adapter.planAssignments({ catalog: [entry], settings: {} }), store.revision)
  const before = store.get('merged:glm', 'text')
  const promoted = store.promote('merged:glm', before.primary.id)
  assert.ok(promoted, 'promotion returns the new assignment')
  const after = store.get('merged:glm', 'text')
  assert.equal(after.primary.id, before.backup.id, 'backup becomes primary')
  assert.notEqual(after.primary.id, before.primary.id, 'failed lane is not primary')
}

// 4) Request path reads the assignment; it must not call orderMergedLanes.
{
  const store = createAssignmentStore()
  const { adapter, calls } = makeAdapter(store)
  const entry = makeEntry()
  store.replace(adapter.planAssignments({ catalog: [entry], settings: {} }), store.revision)
  let ranked = 0
  adapter.orderMergedLanes = (...args) => { ranked += 1; return FreeModelAdapter.prototype.orderMergedLanes.apply(adapter, args) }
  const order = []
  adapter.runChannel = successRun(order)
  const chunks = await collect(adapter.runMerged({ messages: [] }, entry, { catalog: [entry], settings: {} }))
  assert.equal(ranked, 0, 'no per-call ranking when an assignment exists')
  assert.equal(calls.request, 0, 'no refill request on a healthy call')
  assert.equal(order.length, 1, 'exactly one primary attempt')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'), 'answer is forwarded')
}

// 5) A pre-commit failure switches to the backup and promotes it for next time.
{
  const store = createAssignmentStore()
  const { adapter, calls } = makeAdapter(store)
  const entry = makeEntry()
  store.replace(adapter.planAssignments({ catalog: [entry], settings: {} }), store.revision)
  const before = store.get('merged:glm', 'text')
  const order = []
  adapter.runChannel = failThenSuccess(order)
  const chunks = await collect(adapter.runMerged({ messages: [] }, entry, { catalog: [entry], settings: {} }))
  assert.equal(order.length, 2, 'primary then backup')
  assert.equal(order[0], before.primary.id, 'primary first')
  assert.equal(order[1], before.backup.id, 'backup second')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'), 'backup answer is forwarded')
  const after = store.get('merged:glm', 'text')
  assert.equal(after.primary.id, before.backup.id, 'backup is promoted after failure')
  assert.ok(calls.request >= 1, 'refill is requested')
}

// 6) Vision slot prefers vision-capable lanes and never shares a backup.
{
  const store = createAssignmentStore()
  const { adapter } = makeAdapter(store)
  const entry = makeEntry()
  store.replace(adapter.planAssignments({ catalog: [entry], settings: {} }), store.revision)
  const vision = store.get('merged:glm', 'vision')
  assert.ok(vision, 'a vision slot exists because qoder is vision-capable')
  assert.equal(vision.primary.provider, 'qoder', 'vision primary is the vision lane')
  assert.ok(vision.backup === null || vision.backup.id !== vision.primary.id, 'backup never duplicates primary')
}

// 7) Cold start: one emergency ranking, and the scheduler is asked to fill.
{
  const store = createAssignmentStore()
  const { adapter, calls } = makeAdapter(store)
  const entry = makeEntry()
  let ranked = 0
  adapter.orderMergedLanes = (...args) => { ranked += 1; return FreeModelAdapter.prototype.orderMergedLanes.apply(adapter, args) }
  const order = []
  adapter.runChannel = successRun(order)
  await collect(adapter.runMerged({ messages: [] }, entry, { catalog: [entry], settings: {} }))
  assert.equal(ranked, 1, 'cold start falls back exactly once')
  assert.ok(calls.request >= 1, 'cold start asks the scheduler for a slot')
}

// 8) Combo uses its prepared assignment too.
{
  const store = createAssignmentStore()
  const { adapter } = makeAdapter(store)
  const a = { id: 'channel:qoder/glm', channel: 'channel:qoder', provider: 'qoder', model: 'glm' }
  const b = { id: 'channel:trae/glm', channel: 'channel:trae', provider: 'trae', model: 'glm' }
  const combo = { id: 'combo:main', name: 'main', channel: 'combo', combo: [a.id, b.id], strategy: 'fallback', stickyLimit: 1 }
  const catalog = [a, b, combo]
  const snapshot = { catalog, settings: {} }
  store.replace(adapter.planAssignments(snapshot), store.revision)
  const slot = store.get('combo:main', 'text')
  assert.ok(slot?.primary, 'combo gets a primary')
  const order = []
  adapter.runChannel = successRun(order)
  await collect(adapter.runCombo({ messages: [] }, combo, snapshot))
  assert.equal(order.length, 1, 'only the prepared primary is dialed')
  assert.equal(order[0], slot.primary.id, 'the prepared combo candidate is used')
}

// 9) Runtime wiring: a catalog refresh produces a background assignment.
{
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-allocation-'))
  const stores = createRuntimeStores({ dataDir, logger: { warn() {} } })
  stores.settings.update({
    enabled: true,
    combos: [],
    allocation: { enabled: true, refreshSeconds: 60, healthRefreshSeconds: 300 },
  })
  const llm = {
    listProviders: () => ['qoder', 'trae'],
    listModels: async () => [{ id: 'glm-5.3', name: 'GLM-5.3' }],
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8192 }),
  }
  const roster = {
    providers: [
      { provider: 'qoder', models: [{ id: 'glm-5.3', name: 'GLM-5.3' }] },
      { provider: 'trae', models: [{ id: 'glm-5.3', name: 'GLM-5.3' }] },
    ],
  }
  const runtime = createModelRuntime({
    ...stores,
    logger: { warn() {}, debug() {} },
    llm,
    packProviders: new Set(['qoder', 'trae']),
    channelPackRoster: async () => roster,
    channelPackProviderClosed: async () => false,
    channelPackLaneHealth: async () => ({ freeAccounts: 2, limitedAccounts: 0, hasAccount: true }),
  })
  await runtime.refreshChannelCatalog()
  await runtime.syncAggregateCatalog()
  await new Promise(resolve => setTimeout(resolve, 900))
  const assignment = runtime.getAssignment('merged:glm-5.3')
  assert.ok(assignment?.primary, 'runtime background pass creates a primary')
  assert.ok(assignment?.backup, 'runtime background pass creates a backup')
  assert.notEqual(assignment.primary.id, assignment.backup.id, 'primary and backup differ')

  // Turning pre-allocation off must clear the store immediately so the adapter
  // falls back to the legacy per-call path.
  stores.settings.update({
    allocation: { ...stores.settings.get().allocation, enabled: false },
  })
  runtime.requestAllocation('disable')
  assert.equal(runtime.getAssignment('merged:glm-5.3'), null, 'disabled mode clears assignments')

  runtime.dispose()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log('allocation-test: ok')
