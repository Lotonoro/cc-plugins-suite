import { describe, expect, test } from 'claude-code/testing'
import type { PauseRecord } from './history'
import { learnedOf, looCosts, pauseCost, pausesCost, priceable, ttlAdviceOf, walkForwardPausesCost, type Pricing, type TtlRates } from './learn'
import { bestSetupOf, compareOnOff, type Inputs } from './advice'
import { PRICES, TTL_MS } from './prices'

const S = 1000
const DAY = 86400 * S
const LEAD = 15 * S
const OPUS = PRICES['claude-opus-5-5']!
const CONTEXT = 100000
const READ = OPUS.read * CONTEXT
const P: Pricing = { ttlMs: TTL_MS['5m'], leadMs: LEAD, ratio: (OPUS.write5m - OPUS.read) / OPUS.read }
const BE = 24
const OFF = { on: false, pinned: null }
const ON = { on: true, pinned: null }
const rounded = (usd: number) => Math.round(usd * 1e6) / 1e6

// Dates and hours match in UTC. Daily separation ensures earlier pauses have actually completed.
const START = Date.UTC(2026, 11, 1, 10)
const record = (sec: number, day: number, grownTokens = 0): PauseRecord => ({
  startMs: START + day * DAY, pausedMs: sec * S, hour: 10,
  weekday: (day + 2) % 7, ratio: 24, ttlMs: TTL_MS['5m'],
  contextTokens: CONTEXT, grownTokens,
})
const sequence = (grownTokens = 0): PauseRecord[] => [120, 120, 330, 7200, 7200].map((s, i) => record(s, i, grownTokens))

// An intentionally simple reference oracle, not a proposed hot-path implementation.
// Learn from completed prior records, including legacy unpriceable records. A record that
// started earlier but ended after this pause started was not yet available for learning.
// The prior history is chosen anew for each target; learnedOf still performs its own LOO
// rule selection on that prior history, with the production fallback and tie handling.
const priorTo = (history: readonly PauseRecord[], target: PauseRecord) =>
  history.filter((r) => r.startMs < target.startMs && r.startMs + r.pausedMs <= target.startMs)
const chronologicalCount = (history: readonly PauseRecord[], target: PauseRecord, maxCount = BE) =>
  learnedOf(priorTo(history, target), target.hour, maxCount, P)?.count ?? maxCount
const chronologicalCost = (
  targets: readonly PauseRecord[], history: readonly PauseRecord[],
  keepalive = ON as { on: boolean; pinned: number | null }, leadMs = LEAD, cap: number | null = null, ttl: '5m' | '1h' = '5m', rates: TtlRates = OPUS,
) => targets.filter(priceable).reduce((sum, r) => sum + pausesCost([r], priorTo(history, r), ttl, rates, leadMs, cap, keepalive)!, 0)
const cost = (targets: readonly PauseRecord[], history: readonly PauseRecord[], keepalive = ON as { on: boolean; pinned: number | null }, leadMs = LEAD, cap: number | null = null, ttl: '5m' | '1h' = '5m') =>
  pausesCost(targets, history, ttl, OPUS, leadMs, cap, keepalive)!
const replay = (targets: readonly PauseRecord[], history: readonly PauseRecord[], keepalive = ON as { on: boolean; pinned: number | null }, leadMs = LEAD, cap: number | null = null, ttl: '5m' | '1h' = '5m', rates: TtlRates = OPUS) =>
  walkForwardPausesCost(targets.filter(priceable), history, ttl, rates, leadMs, cap, keepalive)!
const inputs = (history: readonly PauseRecord[], session: readonly PauseRecord[] = []): Inputs => ({
  history, session, rates: OPUS, cap: null, leadMs: LEAD, pinned: null,
  current: { ttl: '5m', keepalive: false }, fresh: { on: false, leadMs: LEAD, pinned: null },
})
const RUN = { leadMs: LEAD, pinned: null }

describe('retrospective pricing versus chronological evidence', () => {
  test('five daily pauses: full-history fit costs 51 reads, off 72, a replay of the learner costs 97', () => {
    const h = sequence()
    expect(looCosts(h, BE, P)).toEqual({ 'break-even': 97, all: 74, hour: 74 })
    expect(learnedOf(h, 10, BE, P)).toMatchObject({ count: 1, rule: 'all', within: 3, of: 5, coverMs: 585 * S })
    expect(h.map((r) => chronologicalCount(h, r))).toEqual([24, 24, 24, 24, 24])
    expect(h.map((r) => pauseCost(chronologicalCount(h, r), r.pausedMs, P))).toEqual([0, 0, 1, 48, 48])
    expect([cost(h, h, OFF), cost(h, h), chronologicalCost(h, h), replay(h, h)].map((usd) => Math.round(usd / READ))).toEqual([72, 51, 97, 97])
  })

  test('auto comparison must not recommend learned keepalive on when chronological evidence favors off', () => {
    const h = sequence(100000)
    const c = compareOnOff(inputs(h), '5m', RUN)
    expect(c).toMatchObject({ kind: 'priced', favours: 'off', of: 5, source: 'recent' })
    if (c.kind !== 'priced') throw new Error('expected priced comparison')
    // Include turn writes ($2.50 total) to exercise the real advice thresholds.
    expect([rounded(c.offUsd), rounded(c.onUsd), rounded(chronologicalCost(h, h))]).toEqual([3.94, 4.44, 4.44])
    expect(compareOnOff(inputs(h, h), '5m', RUN)).toEqual({ ...c, source: 'session' })
  })

  test('best-setup advice must use the same chronological pricing as auto', () => {
    const h = sequence(100000)
    expect(bestSetupOf(inputs(h))).toMatchObject({ kind: 'best', setup: { ttl: '5m', keepalive: false }, near: null })
    expect(bestSetupOf({ ...inputs(h), current: { ttl: '5m', keepalive: true } })).toMatchObject({ kind: 'change', to: { ttl: '5m', keepalive: false } })
  })

  test('TTL advice must use chronological evidence when the current setup has a learned count', () => {
    const h = sequence()
    const fresh = { on: false, leadMs: LEAD, pinned: null }
    const advice = ttlAdviceOf(h, OPUS, LEAD, null, '5m', ON, fresh)!
    expect(advice).toMatchObject({ better: '1h', of: 5 })
    expect(rounded(advice.savedUsd)).toBe(0.38)
    // On at 5m costs $1.02 in sample, $1.94 in replay. Off at 1h costs $1.56.
    expect(rounded(cost(h, h, OFF, LEAD, null, '1h'))).toBe(1.56)
    expect(rounded(chronologicalCost(h, h) - chronologicalCost(h, h, OFF, LEAD, null, '1h'))).toBe(0.38)
  })

  test('walk-forward excludes future and overlapping pauses, even when their starts are earlier or the input is unsorted', () => {
    const first = record(7200, 0)
    const overlap = { ...record(7200, 1), startMs: START + DAY - S }
    const target = record(330, 1)
    const future = record(7200, 2)
    const h = [future, overlap, target, first]
    expect(priorTo(h, target)).toEqual([first])
    expect(chronologicalCount(h, target)).toBe(BE)
    expect(rounded(replay([target], h))).toBe(0.02)
    expect(replay([target], h)).toBe(replay([target], [...h].reverse()))
    // Once the overlap has returned it can genuinely teach the learner to send nothing.
    const later = record(330, 3)
    expect(chronologicalCount([first, overlap], later)).toBe(0)
    expect(rounded(replay([later], [first, overlap]))).toBe(0.48)
    expect(replay([later], h)).toBe(chronologicalCost([later], h))
  })

  test('legacy pauses can train counts but cannot contribute to the dollar total', () => {
    const legacy = (r: PauseRecord): PauseRecord => {
      const { contextTokens, grownTokens, ...old } = r
      return old
    }
    const h = [legacy(record(7200, 0)), legacy(record(7200, 1)), record(330, 2)]
    const target = h[2]!
    expect(chronologicalCount(h, target)).toBe(0)
    expect(rounded(replay(h, h))).toBe(0.48)
    expect(rounded(replay([target], [target]))).toBe(0.02)
  })

  test('off, pinned counts (even above cap), and a lead at the TTL do not learn from history', () => {
    const h = sequence(100000)
    for (const [keepalive, lead, cap, ttl] of [
      [OFF, LEAD, null, '5m'],
      [{ on: true, pinned: 3 }, LEAD, 1, '5m'],
      [ON, TTL_MS['5m'], null, '5m'],
      [ON, TTL_MS['1h'], null, '1h'],
      [{ on: true, pinned: 2 }, LEAD, 1, '1h'],
    ] as const) {
      expect(rounded(replay(h, h, keepalive, lead, cap, ttl))).toBe(rounded(cost(h, h, keepalive, lead, cap, ttl)))
    }
    expect(rounded(replay(h, h, { on: true, pinned: 3 }, LEAD, 1))).toBe(3.6)
  })

  test('different TTLs and caps are evaluated at their own pricing', () => {
    const h = sequence()
    expect(rounded(replay(h, h, ON, LEAD, null, '1h'))).toBe(0.08)
    expect(rounded(replay(h, h, ON, LEAD, 0))).toBe(1.44)
    expect(rounded(replay(h, h, ON, LEAD, 1))).toBe(1.02)
  })
})

describe('walkForwardPausesCost: the memoised timeline matches the live learner at each historical cutoff', () => {
  test('a pause ending at the target start counts, but zero-length pauses at that same start do not', () => {
    const target = record(330, 2)
    const first = record(7200, 0)
    const ending = { ...record(7200, 1), startMs: target.startMs - 7200 * S }
    const zero = { ...record(0, 2), hour: 11 }
    const overlapping = { ...record(7200, 1), startMs: target.startMs - 7199 * S }
    const h = [zero, overlapping, target, ending, first]
    expect(priorTo(h, target)).toEqual([ending, first])
    expect(rounded(replay([target], h))).toBe(0.48)
    expect(replay([target], h)).toBe(chronologicalCost([target], h))
    expect(replay([target], [zero, first, overlapping])).toBe(chronologicalCost([target], [first]))
  })

  test('hour-specific rules and unknown hours use the same counts as a fresh learnedOf for each cutoff', () => {
    const h = [
      ...Array.from({ length: 12 }, (_, i) => record(3 * 3600, i)),
      ...Array.from({ length: 12 }, (_, i) => ({ ...record(1800, i + 12), hour: 9 })),
    ]
    expect(learnedOf(h, 10, BE, P)).toMatchObject({ rule: 'hour', count: 0 })
    expect(learnedOf(h, 9, BE, P)).toBeNull()
    const targets = [...h, ...[10, 9, 8].map((hour) => ({ ...record(1800, 25), hour }))]
    for (const r of targets) expect(rounded(replay([r], h))).toBe(rounded(chronologicalCost([r], h)))
    expect(rounded(replay(targets, h))).toBe(rounded(chronologicalCost(targets, h)))
  })

  test('varied lengths, hours, weights, overlaps, ties, fractional prices, caps and leads match the straightforward replay', () => {
    // Deterministic, unsorted history: every third record starts near another's end, some have no price metadata.
    const lengths = [0, 120, 285, 290, 300, 330, 580, 585, 900, 1800, 3585, 3599, 3600, 3601, 7200, 10800]
    const history = Array.from({ length: 90 }, (_, i) => {
      const { contextTokens, grownTokens, ...r } = record(lengths[(i * 7) % lengths.length]!, 0, i * 1000)
      const timed = { ...r, startMs: START + Math.floor(i / 3) * 3600 * S + (i % 3) * S, hour: (i * 7) % 24 }
      return i % 11 === 0 ? timed : { ...timed, contextTokens: CONTEXT + i * 3000, grownTokens }
    }).reverse()
    const targets = [...history.filter(priceable), { ...record(330, 3), hour: 23 }]
    const fractional = { read: 2e-7, write5m: 2.37e-6, write1h: 3.52e-6 }
    for (const rates of [OPUS, fractional]) for (const ttl of ['5m', '1h'] as const) {
      for (const lead of [LEAD, TTL_MS[ttl] - 5 * S]) for (const cap of [null, 0, 3]) {
        for (const r of targets) {
          expect(Math.abs(replay([r], history, ON, lead, cap, ttl, rates) - chronologicalCost([r], history, ON, lead, cap, ttl, rates))).toBeLessThan(1e-9)
        }
        expect(Math.abs(replay(targets, history, ON, lead, cap, ttl, rates) - chronologicalCost(targets, history, ON, lead, cap, ttl, rates))).toBeLessThan(1e-8)
      }
    }
  })

  test('at the full history bound, recent and full evaluation share a timeline; new history or pricing learns afresh', () => {
    const h = Array.from({ length: 2000 }, (_, i) => record(7200, i))
    let reads = 0
    const history = new Proxy(h, { get: (t, k, r) => (reads++, Reflect.get(t, k, r)) })
    expect(rounded(replay(h.slice(-50), history))).toBe(24)
    const first = reads
    expect(first).toBeGreaterThan(0)
    // First two pauses pay break-even pings and rewrite, the rest only rewrite.
    expect(rounded(replay(h, history))).toBe(960.96)
    expect(reads).toBe(first)
    expect(rounded(replay(h, history, ON, LEAD, null, '1h'))).toBe(80)
    expect(reads).toBeGreaterThan(first)
    const next = [...h, record(7200, 2000)]
    expect(rounded(replay(next.slice(-50), next))).toBe(24)
    // Repricing a prior subset against an independent history must not pick up memoized counts.
    expect(rounded(replay([record(330, 2)], h.slice(0, 1)))).toBe(0.02)
    expect(rounded(replay([record(330, 2)], h.slice(0, 2)))).toBe(0.48)
  })
})
