// The learned ping count: the count, from 0 up to the break-even count, that would have cost least over the user's own
// pauses. It is priced the way the marker prices a pause: the pings fired before the return, plus a rewrite if the cache
// lapsed. Costs are in pings, so a rewrite costs `ratio` pings over the read the next prompt makes anyway.
//
// Which pauses to learn from is decided by the history itself, with no threshold: leave-one-out validation prices every
// past pause under the count learned from the others, for three rules (the break-even count, a count learned from every
// pause, and one learned from the pauses that started in the same hour), and the rule that would have cost least is used
// now. With little history neither learned rule can beat break-even, so break-even stands until the history says otherwise.

import type { TtlLabel } from '../types'
import { labelled } from './countdown'
import type { PauseRecord } from './history'
import { TTL_MS } from './prices'
import type { Line } from './sections'
import { refreshIntervalMs, runSpanMs } from './setup'

// The cache's timing and price that a count is learned for: those of the cache the next pause would ping.
export type Pricing = { ttlMs: number; leadMs: number; ratio: number }

// What one pause of `pausedMs` would have cost with a run of `count` pings, in pings.
export const pauseCost = (count: number, pausedMs: number, p: Pricing): number => {
  // Where the run sends none, the count handed in is none, so no ping fires and the pause holds only within the TTL.
  const interval = refreshIntervalMs(p.leadMs, p.ttlMs)
  const fired = interval === null ? 0 : Math.min(count, Math.max(0, Math.ceil(pausedMs / interval) - 1))
  const alive = pausedMs < runSpanMs(p.leadMs, p.ttlMs, count)
  return fired + (alive ? 0 : p.ratio)
}

// The cheapest count, given each count's total; ties go to the higher count, toward break-even.
const cheapest = (totals: readonly number[], without?: readonly number[]): number => {
  let best = totals.length - 1
  let bestCost = totals[best]! - (without?.[best] ?? 0)
  for (let c = totals.length - 2; c >= 0; c--) {
    const cost = totals[c]! - (without?.[c] ?? 0)
    if (cost < bestCost - 1e-9) {
      best = c
      bestCost = cost
    }
  }
  return best
}

const totalsOf = (lengths: readonly number[], maxCount: number, p: Pricing): number[] =>
  Array.from({ length: maxCount + 1 }, (_, c) => lengths.reduce((sum, l) => sum + pauseCost(c, l, p), 0))

export type Rule = 'break-even' | 'all' | 'hour'

// The learned count and its evidence: which pauses it came from, how many of them, and how many ended while the cache it
// keeps alive was still warm. Null when the break-even count stands.
export type Learned = { count: number; rule: Exclude<Rule, 'break-even'>; within: number; of: number; coverMs: number }

// Each rule's leave-one-out cost over the history: every pause priced under the count its rule learns from the others.
// A rule with no other pause to learn from falls back to break-even for that pause.
export const looCosts = (history: readonly PauseRecord[], maxCount: number, p: Pricing): Record<Rule, number> => {
  const cost = history.map((r) => Array.from({ length: maxCount + 1 }, (_, c) => pauseCost(c, r.pausedMs, p)))
  const all = totalsOf(
    history.map((r) => r.pausedMs),
    maxCount,
    p,
  )
  const byHour = new Map<number, { totals: number[]; n: number }>()
  history.forEach((r, i) => {
    const t = byHour.get(r.hour) ?? { totals: Array.from({ length: maxCount + 1 }, () => 0), n: 0 }
    cost[i]!.forEach((v, c) => (t.totals[c]! += v))
    t.n += 1
    byHour.set(r.hour, t)
  })
  const sums: Record<Rule, number> = { 'break-even': 0, all: 0, hour: 0 }
  history.forEach((r, i) => {
    const own = cost[i]!
    sums['break-even'] += own[maxCount]!
    const rest = (totals: readonly number[], others: number) => (others === 0 ? own[maxCount]! : own[cheapest(totals, own)]!)
    sums.all += rest(all, history.length - 1)
    const hour = byHour.get(r.hour)!
    sums.hour += rest(hour.totals, hour.n - 1)
  })
  return sums
}

// A value memoised on a history array and a pricing: a recorded pause makes a new history array, which computes afresh, and an old
// array's values go with it.
type PricingMemo<T> = WeakMap<readonly PauseRecord[], Map<string, T>>
const memoAt = <T>(memo: PricingMemo<T>, history: readonly PauseRecord[], maxCount: number, p: Pricing, make: () => T): T => {
  let pricings = memo.get(history)
  if (pricings === undefined) memo.set(history, (pricings = new Map()))
  const key = [maxCount, p.ttlMs, p.leadMs, p.ratio].join('|')
  let value = pricings.get(key)
  if (value === undefined) pricings.set(key, (value = make()))
  return value
}

// The leave-one-out costs do not depend on the hour, so every hour a history is asked about at a pricing shares them.
const looMemo: PricingMemo<Record<Rule, number>> = new WeakMap()
const looCostsOnce = (history: readonly PauseRecord[], maxCount: number, p: Pricing): Record<Rule, number> =>
  memoAt(looMemo, history, maxCount, p, () => looCosts(history, maxCount, p))

// The rule that would cost least on the pauses it did not see; the live learner and the replay use the same tie handling.
const ruleOf = (loo: Record<Rule, number>): Rule =>
  loo.all < loo['break-even'] - 1e-9 && loo.all <= loo.hour + 1e-9 ? 'all' : loo.hour < loo['break-even'] - 1e-9 ? 'hour' : 'break-even'

// The count to send now, learned for a pause starting at `hour`; null when break-even stands, learned or not. A pause shorter
// than the interval between pings costs nothing at any count, so what a count is learned from is the long pauses: one past
// every count costs break-even's pings and the rewrite too, where no pings would cost the rewrite alone. Ties between rules go to
// break-even first, then to all pauses over the hour's.
export const learnedOf = (history: readonly PauseRecord[], hour: number, maxCount: number, p: Pricing): Learned | null => {
  if (history.length === 0 || refreshIntervalMs(p.leadMs, p.ttlMs) === null) return null
  const loo = looCostsOnce(history, maxCount, p)
  const rule = ruleOf(loo)
  if (rule === 'break-even') return null
  const scope = rule === 'all' ? history : history.filter((r) => r.hour === hour)
  if (scope.length === 0) return null
  const lengths = scope.map((r) => r.pausedMs)
  const count = cheapest(totalsOf(lengths, maxCount, p))
  if (count === maxCount) return null
  const coverMs = runSpanMs(p.leadMs, p.ttlMs, count)
  return { count, rule, within: lengths.filter((l) => l < coverMs).length, of: lengths.length, coverMs }
}

const clock = (ms: number): string => {
  const s = Math.round(ms / 1000)
  const mm = `${Math.floor((s % 3600) / 60)}`.padStart(s >= 3600 ? 2 : 1, '0')
  const ss = `${s % 60}`.padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`
}

// The line on a learned count: the count, the time its refreshes keep the cache warm, and the pauses behind it.
export const learnedLine = (l: Learned, ttlMs: number): Line => {
  const label = l.rule === 'hour' ? 'learned (this hour):' : 'learned:'
  const pauses = `${l.within}/${l.of} pauses within`
  if (l.count === 0) return labelled(label, ` 0 refreshes · ${pauses} ${clock(ttlMs)} TTL`)
  return labelled(label, ` ${l.count === 1 ? '1 refresh' : `${l.count} refreshes`}/pause · covers ${clock(l.coverMs)} · ${pauses}`)
}

// The per-token rates a TTL comparison is priced at: the current model's read and its two write rates.
export type TtlRates = { read: number; write5m: number; write1h: number }

// Counts fitted to the whole history, for a retrospective estimate of the count the cache would send today.
const learnedCounts: PricingMemo<Map<number, number>> = new WeakMap()

// The counts by hour learned from `history` at a pricing, each learned when first asked for, else the break-even `maxCount`.
const learnedCountsAt = (history: readonly PauseRecord[], maxCount: number, p: Pricing): ((r: PauseRecord) => number) => {
  const counts = memoAt(learnedCounts, history, maxCount, p, () => new Map<number, number>())
  return ({ hour }) => {
    let count = counts.get(hour)
    if (count === undefined) counts.set(hour, (count = learnedOf(history, hour, maxCount, p)?.count ?? maxCount))
    return count
  }
}

// Walk-forward learning: replay the same LOO rule selection and count fit from just the pauses known at a target's start.
// Precompute each pause's cost vector once. Pauses with identical vectors give identical held-out counts and scores, so a
// prefix's LOO cost needs one calculation per distinct vector, not one per historical pause. Adding a pause only dirties
// the all-pauses scope and its hour; unaffected hours keep their LOO costs.
type Scope = { totals: number[]; n: number; groups: Map<string, { cost: readonly number[]; n: number }>; loo: number | null }
const emptyScope = (maxCount: number): Scope => ({ totals: Array.from({ length: maxCount + 1 }, () => 0), n: 0, groups: new Map(), loo: null })
const addToScope = (scope: Scope, cost: readonly number[], key: string): void => {
  cost.forEach((v, c) => (scope.totals[c]! += v))
  scope.n++
  const group = scope.groups.get(key)
  if (group === undefined) scope.groups.set(key, { cost, n: 1 })
  else group.n++
  scope.loo = null
}
const scopeLoo = (scope: Scope): number => {
  if (scope.loo !== null) return scope.loo
  if (scope.n <= 1) return (scope.loo = scope.totals.at(-1)!)
  let sum = 0
  for (const { cost, n } of scope.groups.values()) sum += n * cost[cheapest(scope.totals, cost)]!
  return (scope.loo = sum)
}

// A pause enters the training history at its end, but never at its own start (including zero-length pauses). A positive
// pause ending exactly when another starts is available to that other pause. Sort inclusive events before exclusive ones
// at the same time, so every target reads a prefix of this timeline, even with overlapping sessions or unsorted inputs.
type Cut = { at: number; inclusive: boolean }
const cutOf = (r: PauseRecord): Cut => {
  const end = r.startMs + r.pausedMs
  return { at: Math.max(r.startMs, end), inclusive: end > r.startMs }
}
const cutOrder = (a: Cut, b: Cut): number => a.at - b.at || Number(b.inclusive) - Number(a.inclusive)
type Step = Cut & { countAt: (hour: number) => number }
const replayOf = (history: readonly PauseRecord[], maxCount: number, p: Pricing): Step[] => {
  const events = history.map((r) => ({ r, ...cutOf(r) })).sort(cutOrder)
  const all = emptyScope(maxCount)
  const hours = new Map<number, Scope>()
  const steps: Step[] = []
  for (let i = 0; i < events.length;) {
    const cut = events[i]!
    do {
      const { r } = events[i++]!
      const cost = Array.from({ length: maxCount + 1 }, (_, c) => pauseCost(c, r.pausedMs, p))
      const key = cost.join('|')
      addToScope(all, cost, key)
      const hour = hours.get(r.hour) ?? emptyScope(maxCount)
      addToScope(hour, cost, key)
      hours.set(r.hour, hour)
    } while (i < events.length && cutOrder(events[i]!, cut) === 0)
    const loo = { 'break-even': all.totals[maxCount]!, all: scopeLoo(all), hour: 0 }
    for (const scope of hours.values()) loo.hour += scopeLoo(scope)
    const rule = ruleOf(loo)
    if (rule === 'hour') {
      // Snapshot the fitted counts: the next training event changes the scopes, never an earlier prediction.
      const counts = new Map(Array.from(hours, ([hour, scope]) => [hour, cheapest(scope.totals)]))
      steps.push({ at: cut.at, inclusive: cut.inclusive, countAt: (hour) => counts.get(hour) ?? maxCount })
    } else {
      const count = rule === 'all' ? cheapest(all.totals) : maxCount
      steps.push({ at: cut.at, inclusive: cut.inclusive, countAt: () => count })
    }
  }
  return steps
}

// One timeline per immutable history and pricing, shared by TTL advice, the best-setup block and auto, regardless of
// which pauses they price. Binary search also handles a session pause not present in the bounded cross-session history.
const replayMemo: PricingMemo<Step[]> = new WeakMap()
const walkForwardCountsAt: typeof learnedCountsAt = (history, maxCount, p) => {
  const steps = memoAt(replayMemo, history, maxCount, p, () => replayOf(history, maxCount, p))
  return (r) => {
    let lo = 0
    let hi = steps.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      const step = steps[mid]!
      if (step.at < r.startMs || (step.at === r.startMs && step.inclusive)) lo = mid + 1
      else hi = mid
    }
    return steps[lo - 1]?.countAt(r.hour) ?? maxCount
  }
}

// What the pauses would have cost at a TTL, in dollars: each pause's turn writes at that TTL's write rate, then the pause with no pings
// while keepalive is off, or else at its pinned count, or the learned count for that TTL, or break-even. Keepalive on
// with a lead not below the TTL is priced as off: such a run pauses on its lead and sends no refresh (keepalive.ts step). Null where the
// model has no price for that TTL. Only pauses that carry their context and growth can be priced: the caller passes those. The Advice
// section's two blocks and auto share the walk-forward pricing.
const pausesCostWith = (countsAt: typeof learnedCountsAt) => (
  pauses: readonly PauseRecord[],
  history: readonly PauseRecord[],
  ttl: TtlLabel,
  rates: TtlRates,
  leadMs: number,
  cap: number | null,
  keepalive: { on: boolean; pinned: number | null },
): number | null => {
  const write = ttl === '5m' ? rates.write5m : rates.write1h
  const p: Pricing = { ttlMs: TTL_MS[ttl], leadMs, ratio: (write - rates.read) / rates.read }
  if (!(p.ratio > 0)) return null
  const even = Math.max(1, Math.floor(p.ratio + 1e-9))
  const maxCount = cap === null ? even : Math.min(cap, even)
  const pinned = keepalive.pinned
  const countAt: (r: PauseRecord) => number =
    !keepalive.on || refreshIntervalMs(leadMs, p.ttlMs) === null ? () => 0 : pinned !== null ? () => pinned : countsAt(history, maxCount, p)
  return pauses.reduce((sum, r) => sum + r.grownTokens! * write + pauseCost(countAt(r), r.pausedMs, p) * rates.read * r.contextTokens!, 0)
}

// The fitted policy priced over recorded pauses, and the policy replayed as it learned. Only the latter serves action
// recommendations: today's full-history count has seen the pauses it would be evaluated on.
export const pausesCost = pausesCostWith(learnedCountsAt)
export const walkForwardPausesCost = pausesCostWith(walkForwardCountsAt)

// Whether a pause can be priced: it carries its context and the growth its turn wrote.
export const priceable = (r: PauseRecord): boolean => r.contextTokens !== undefined && r.grownTokens !== undefined

// The TTL a switch of TTL moves to.
export const otherTtl = (ttl: TtlLabel): TtlLabel => (ttl === '5m' ? '1h' : '5m')

// Which TTL would have cost less over the recorded pauses, and by how much, in dollars; null while the current one would
// not have cost more. Each pause is priced at both by walkForwardPausesCost, in the mode keepalive is in (a 1 h write costs 8/5 of a 5 m one on
// Opus 5.5). Only pauses that carry their context and growth are priced; earlier completed pauses can train even when unpriceable. The current TTL runs
// in this session's mode at its `leadMs` and pin; a switch to the other needs a new session, so it runs as one starts (`fresh`): keepalive
// on or off as keepalive_default says, or under auto the state auto reaches at that TTL, at the options' lead and pin.
export const ttlAdviceOf = (
  history: readonly PauseRecord[],
  rates: TtlRates,
  leadMs: number,
  cap: number | null,
  current: TtlLabel,
  keepalive: { on: boolean; pinned: number | null },
  fresh: { on: boolean; leadMs: number; pinned: number | null },
): { better: TtlLabel; savedUsd: number; of: number } | null => {
  const priced = history.filter(priceable)
  if (priced.length === 0 || !(rates.read > 0)) return null
  const other = otherTtl(current)
  const now = walkForwardPausesCost(priced, history, current, rates, leadMs, cap, keepalive)
  const then = walkForwardPausesCost(priced, history, other, rates, fresh.leadMs, cap, { on: fresh.on, pinned: fresh.pinned })
  if (now === null || then === null || then >= now - 1e-9) return null
  return { better: other, savedUsd: now - then, of: priced.length }
}

// How to switch to a TTL: the `promptCacheTtl` setting, which the prompt-caching docs rank above ENABLE_PROMPT_CACHING_1H and below
// only FORCE_PROMPT_CACHING_5M and CLAUDE_CODE_PROMPT_CACHE_TTL. The docs don't say a running session picks up a change to it, so a
// switch is priced and worded as a new session. The Advice section's two blocks (advice.ts) and the Settings section's TTL row all say it this way.
export const ttlSwitchOf = (ttl: TtlLabel): string => `set "promptCacheTtl": "${ttl}" in settings.json`
