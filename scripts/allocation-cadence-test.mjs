/**
 * Scheduler cadence: fast watch vs. full replan.
 *
 * Pins the behaviour that makes a short period safe:
 *   1. a fast tick with unchanged inputs and usable primaries does nothing at
 *      all (no plan, no store replace, no log);
 *   2. a dead primary triggers an immediate replan;
 *   3. catalog/revision changes trigger a replan even inside the replan period;
 *   4. a replan that changes nothing logs no warning line.
 */
import assert from 'node:assert/strict'

process.env.OFM_NO_NETWORK = '1'
const { createAssignmentStore, createAllocationScheduler } = await import('../src/core/allocation.js')

const LANES = [
  { id: 'channel:a/m', provider: 'a', model: 'm' },
  { id: 'channel:b/m', provider: 'b', model: 'm' },
]

function makeAdapter() {
  let plans = 0
  let usable = true
  return {
    plans: () => plans,
    setUsable: value => { usable = value },
    isLaneUsable: () => usable,
    planAssignments(state) {
      plans += 1
      const lane = state.catalog.find(entry => entry.id === 'merged:m')
      if (lane === undefined) return new Map()
      return new Map([['merged:m', {
        key: 'merged:m',
        kind: 'merged',
        text: { primary: LANES[0], backup: LANES[1], alternates: [] },
        vision: null,
        computedAt: Date.now(),
        reason: 'plan',
      }]])
    },
  }
}

function makeSettings(overrides = {}) {
  const value = {
    allocation: {
      enabled: true,
      refreshSeconds: 60,
      replanSeconds: 300,
      healthRefreshSeconds: 300,
      stablePrimary: true,
      rotateOnRefresh: false,
      emergencyFallback: true,
      ...overrides,
    },
  }
  return { get: () => value, value }
}

const entry = {
  id: 'merged:m',
  name: 'm',
  channel: 'merged',
  merged: [
    { provider: 'a', model: 'm' },
    { provider: 'b', model: 'm' },
  ],
  laneHealth: {},
  stickyTurns: 1,
}

const warnings = []
const logger = { warn: message => warnings.push(message), debug: () => {} }

// 1) Unchanged inputs + healthy primaries: the fast tick does not replan.
{
  const store = createAssignmentStore()
  const adapter = makeAdapter()
  const settings = makeSettings()
  let catalog = [entry]
  const scheduler = createAllocationScheduler({
    adapter,
    store,
    getState: () => ({ catalog, settings: settings.get() }),
    settings,
    logger,
  })

  await scheduler.runOnce('startup')
  const afterStartup = adapter.plans()
  assert.equal(store.size, 1, 'startup creates a slot')

  await scheduler.runOnce('timer')
  assert.equal(adapter.plans(), afterStartup, 'a timer tick with unchanged inputs and a healthy primary does not replan')
  assert.equal(store.size, 1, 'the slot survives')
  scheduler.stop()
}

// 2) A dead primary forces a replan even on a fast tick.
{
  const store = createAssignmentStore()
  const adapter = makeAdapter()
  const settings = makeSettings()
  const catalog = [entry]
  const scheduler = createAllocationScheduler({
    adapter,
    store,
    getState: () => ({ catalog, settings: settings.get() }),
    settings,
    logger,
  })
  await scheduler.runOnce('startup')
  const before = adapter.plans()
  adapter.setUsable(false)
  warnings.length = 0
  await scheduler.runOnce('timer')
  assert.ok(adapter.plans() > before, 'a dead primary triggers a replan')
  assert.ok(warnings.some(line => line.includes('primary') && line.includes('no longer usable')), 'the reason is logged')
  scheduler.stop()
}

// 3) A new catalog reference forces a replan inside the replan period.
{
  const store = createAssignmentStore()
  const adapter = makeAdapter()
  const settings = makeSettings()
  let catalog = [entry]
  const scheduler = createAllocationScheduler({
    adapter,
    store,
    getState: () => ({ catalog, settings: settings.get() }),
    settings,
    logger,
  })
  await scheduler.runOnce('startup')
  const before = adapter.plans()
  catalog = [{ ...entry }]
  await scheduler.runOnce('timer')
  assert.ok(adapter.plans() > before, 'a new catalog reference forces a replan')
  scheduler.stop()
}

// 4) A replan that changes nothing logs no warning.
{
  const store = createAssignmentStore()
  const adapter = makeAdapter()
  const settings = makeSettings()
  let catalog = [entry]
  const scheduler = createAllocationScheduler({
    adapter,
    store,
    getState: () => ({ catalog, settings: settings.get() }),
    settings,
    logger,
  })
  await scheduler.runOnce('startup')
  warnings.length = 0
  catalog = [{ ...entry }]
  await scheduler.runOnce('timer')
  assert.ok(!warnings.some(line => line.includes('allocation changed')), 'no change means no warning line')
  scheduler.stop()
}

console.log('allocation-cadence-test: ok')
