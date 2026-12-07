/**
 * Pre-computed channel assignments.
 *
 * The request path must not sort lanes or advance rotation on every model call.
 * This module owns the two pieces that make that possible:
 *
 * - `createAssignmentStore()` — an in-memory map of logical model id to a
 *   primary/backup pair (plus alternates for emergencies). It is replaced
 *   atomically by the background planner and promoted in place when a call
 *   actually observes a failure.
 * - `createAllocationScheduler()` — a background, `unref`'d timer/event loop
 *   that refreshes lane health and rebuilds the map. It never runs on the
 *   request path and never awaits a request.
 *
 * The planner itself lives in `FreeModelAdapter.planAssignments()` because it
 * needs the adapter's cooldown/streak state; this module only schedules it and
 * stores the result.
 *
 * @module src/core/allocation
 */

/** Build the model → assignment map. */
export function createAssignmentStore() {
  /** @type {Map<string, object>} */
  let slots = new Map()
  let revision = 0

  /**
   * Read one variant. A vision request with no vision slot falls back to the
   * text slot: the request path must always have something to dial.
   */
  function get(key, variant = 'text') {
    const assignment = slots.get(key)
    if (assignment === undefined) return null
    if (variant === 'vision') return assignment.vision ?? assignment.text ?? null
    return assignment.text ?? null
  }

  /**
   * Replace the whole map only if no promotion happened while the planner was
   * running. A stale plan must never overwrite a failure promotion.
   */
  function replace(plans, baseRevision) {
    if (baseRevision !== undefined && baseRevision !== revision) return false
    const next = new Map()
    for (const [key, assignment] of plans) {
      if (assignment === null || assignment === undefined) continue
      if ((assignment.text ?? null) === null && (assignment.vision ?? null) === null) continue
      next.set(key, {
        ...assignment,
        revision: 1,
        computedAt: assignment.computedAt ?? Date.now(),
      })
    }
    slots = next
    revision += 1
    return true
  }

  /**
   * Remove one failed lane from every variant of one assignment.
   *
   * The lane may be the primary (normal failure) or the backup (backup also
   * failed). Alternates shift up so the next call already has a fresh backup;
   * the scheduler is asked to refill it from current health.
   */
  function promote(key, laneId, reason = 'failure') {
    const current = slots.get(key)
    if (current === undefined) return null
    const next = {
      ...current,
      revision: (current.revision ?? 1) + 1,
      computedAt: Date.now(),
      reason,
    }
    let changed = false
    for (const variant of ['text', 'vision']) {
      const slot = current[variant]
      if (slot === null || slot === undefined) {
        next[variant] = null
        continue
      }
      const all = [slot.primary, slot.backup, ...(Array.isArray(slot.alternates) ? slot.alternates : [])]
        .filter(lane => lane !== null && lane !== undefined)
      const kept = all.filter(lane => lane.id !== laneId)
      if (kept.length === all.length) {
        next[variant] = slot
        continue
      }
      changed = true
      next[variant] = kept.length === 0
        ? null
        : {
          primary: kept[0],
          backup: kept[1] ?? null,
          alternates: kept.slice(2),
        }
    }
    if (!changed) return null
    slots.set(key, next)
    revision += 1
    return next
  }

  function invalidate(key) {
    if (!slots.has(key)) return false
    slots.delete(key)
    revision += 1
    return true
  }

  function snapshot() {
    return [...slots.entries()].map(([key, assignment]) => ({ key, ...assignment }))
  }

  return {
    get,
    replace,
    promote,
    invalidate,
    snapshot,
    get size() { return slots.size },
    get revision() { return revision },
  }
}

/**
 * Background planner loop.
 *
 * Two cadences, on purpose:
 *
 * - the **fast** tick (`refreshSeconds`) only watches whether the primaries are
 *   still usable. It never replans and never logs unless something changed, so
 *   it costs microseconds even at a 10-second period.
 * - the **replan** (`replanSeconds`) actually rebuilds the slots. It also runs
 *   immediately on any real signal: a catalog/channel change, a settings save,
 *   a promotion, or the fast tick noticing a dead primary.
 *
 * `refreshHealth` is the only expensive step and keeps its own, slower period.
 */
export function createAllocationScheduler({
  adapter,
  store,
  getState,
  settings,
  logger = console,
  refreshHealth,
}) {
  let timer = null
  let running = false
  let pending = false
  let disposed = false
  let lastHealthAt = 0
  let lastPlanAt = 0
  let announced = false
  /** Last inputs a full replan was based on; a change here forces one. */
  let lastCatalog = null
  let lastRevision = -1

  const config = () => settings.get()?.allocation ?? {}
  const enabled = () => config().enabled !== false
  const numberOr = (value, fallback, floor, ceil) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback
    return Math.min(Math.max(Math.floor(parsed), floor), ceil)
  }
  const periodMs = () => numberOr(config().refreshSeconds, 60, 10, 3600) * 1000
  const replanPeriodMs = () => numberOr(config().replanSeconds, 300, 30, 86400) * 1000
  const healthPeriodMs = () => numberOr(config().healthRefreshSeconds, 300, 30, 86400) * 1000

  function arm(delay) {
    if (disposed) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(tick, Math.max(0, delay))
    timer.unref?.()
  }

  /** Did the planner's inputs change since the last rebuild? */
  function inputsChanged(state) {
    if (state?.catalog !== lastCatalog) return true
    if (store.revision !== lastRevision) return true
    return false
  }

  /**
   * Cheap pass: are the current primaries still worth dialing?
   *
   * Returns `null` when everything is fine, or a short reason string. No
   * allocation, no sort, no logging — just map lookups.
   */
  function watchPrimaries(state) {
    if (typeof adapter.isLaneUsable !== 'function') return null
    const byId = new Map()
    for (const entry of Array.isArray(state?.catalog) ? state.catalog : []) byId.set(entry.id, entry)
    for (const plan of store.snapshot()) {
      const entry = byId.get(plan.key)
      if (entry === undefined) return `${plan.key} left the catalog`
      for (const variant of ['text', 'vision']) {
        const slot = plan[variant]
        if (slot === null || slot === undefined || slot.primary === null || slot.primary === undefined) continue
        if (!adapter.isLaneUsable(entry, slot.primary)) {
          return `${plan.key} primary ${slot.primary.id} is no longer usable`
        }
      }
    }
    return null
  }

  /** How many slots actually changed between two stores. */
  function changedSlots(before, plans) {
    let changed = 0
    for (const [key, next] of plans) {
      const prev = before.get(key)
      if (prev === undefined) { changed += 1; continue }
      for (const variant of ['text', 'vision']) {
        const a = prev[variant]
        const b = next[variant]
        const aId = a?.primary?.id ?? null
        const bId = b?.primary?.id ?? null
        const aBackup = a?.backup?.id ?? null
        const bBackup = b?.backup?.id ?? null
        if (aId !== bId || aBackup !== bBackup) { changed += 1; break }
      }
    }
    return changed
  }

  async function runOnce(reason) {
    if (disposed) return
    if (!enabled()) {
      // Turning pre-allocation off must also drop stale slots; otherwise the
      // adapter would keep using them even though the user asked for the old
      // per-call behavior.
      store.replace(new Map())
      return
    }
    if (running) {
      pending = true
      return
    }
    running = true
    const started = Date.now()
    try {
      if (typeof refreshHealth === 'function' && Date.now() - lastHealthAt >= healthPeriodMs()) {
        try {
          await refreshHealth()
        } catch (error) {
          // A failed health refresh must not clear the existing assignments:
          // the plan below still runs against the last known snapshot.
          logger.warn?.(`our-free-model: allocation health refresh failed (${String(error?.message ?? error)})`)
        } finally {
          // Back off even after a failure; otherwise a broken pack makes every
          // fast pass repeat the same expensive scan.
          lastHealthAt = Date.now()
        }
      }
      if (disposed) return
      const state = getState()
      const now = Date.now()
      /**
       * A timer tick is only a full replan when it is due or its inputs moved.
       * Everything else is the cheap primary watch — and when that is clean we
       * return without touching the store or the log.
       */
      if (reason === 'timer' && !inputsChanged(state) && now - lastPlanAt < replanPeriodMs()) {
        const problem = watchPrimaries(state)
        if (problem === null) return
        logger.warn?.(`our-free-model: ${problem}; replanning`)
      }
      const baseRevision = store.revision
      const before = new Map(store.snapshot().map(row => [row.key, row]))
      const plans = adapter.planAssignments(state)
      if (plans === null || plans === undefined) return
      if (plans.size === 0 && store.size > 0) {
        // A transient roster/catalog failure must not wipe every slot: the
        // adapter would fall back to per-call ranking for all models. Keep the
        // last known assignments until a non-empty plan or an explicit disable.
        logger.warn?.('our-free-model: allocation produced no slots; keeping the previous assignments')
        return
      }
      const changed = changedSlots(before, plans)
      if (!store.replace(plans, baseRevision)) {
        // A promotion happened while planning; rerun against the new state.
        pending = true
        return
      }
      lastCatalog = state?.catalog ?? null
      lastRevision = store.revision
      lastPlanAt = Date.now()
      const summary = `${plans.size} slots in ${Date.now() - started}ms`
      if (!announced && plans.size > 0) {
        announced = true
        // One visible line proves the background allocator is alive after a
        // reload; per-pass detail stays at debug level.
        logger.warn?.(`our-free-model: pre-allocation active — ${summary}`)
      }
      // Only a real change is worth a line: a no-op rebuild is the normal case.
      if (changed > 0) {
        logger.warn?.(`our-free-model: allocation changed ${changed} slot(s) (${reason}) — ${summary}`)
      } else {
        logger.debug?.(`our-free-model: allocation unchanged (${reason}) — ${summary}`)
      }
    } catch (error) {
      logger.warn?.(`our-free-model: allocation refresh failed (${reason}) (${String(error?.message ?? error)})`)
    } finally {
      running = false
      if (pending && !disposed) {
        pending = false
        arm(0)
      }
    }
  }

  async function tick() {
    timer = null
    await runOnce('timer')
    arm(periodMs())
  }

  function request(reason = 'event', delay = 300) {
    if (disposed) return
    if (!enabled()) {
      // Settings were switched off: drop the pre-computed slots immediately so
      // the adapter falls back to the legacy per-call path on the next request.
      store.replace(new Map())
      return
    }
    pending = true
    arm(delay)
  }

  function requestRefill(key, delay = 500) {
    if (disposed || !enabled()) return
    logger.debug?.(`our-free-model: allocation refill requested for ${key}`)
    request('refill', delay)
  }

  function start() {
    if (disposed) return
    arm(1000)
  }

  function stop() {
    disposed = true
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  return { start, stop, request, requestRefill, runOnce }
}
