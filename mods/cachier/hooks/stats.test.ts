import { describe, expect, test } from 'claude-code/testing'
import type { CacheView, PendingPause, Spend, StatCount, StatsState, TallyState } from '../types'
import { pieces } from './fixture'
import { ZERO_TALLY } from './keepalive'
import { NO_SPEND, PRICES, TOKENS, type Money, type PriceList } from './prices'
import { plainOf } from './sections'
import { foldStatsEvents, INITIAL_STATS, noRefreshesLine, p90Of, pendingFor, rundownSections as rundownRaw, sessionLineOf as sessionLineRaw } from './stats'
import type { History, Response } from './transcript'

const T = Date.parse('2026-10-18T10:00:00.000Z')
const MIN = 60000
const TTL = 300000

// A main-thread response: its input is the fixed 8 the fixture gives every reply; read and write are the cache's.
const resp = (atMs: number, id: string, read: number, write: number, ttlMs: number | null = TTL): Response => ({
  messageId: id,
  timestampMs: atMs,
  input: 8,
  read,
  write,
  write5m: write,
  write1h: 0,
  ttlMs,
  model: null,
  speed: null,
})
const history = (responses: Response[], recount = false) => ({ responses, recount })
const foldStats = (s: StatsState, h: History): StatsState => foldStatsEvents(s, h, {}).state
// Spends as the counts hold them with no price list: tokens read, or written at 5 m, and no dollars.
const r = (read: number): Spend => ({ ...NO_SPEND, read, usd: null, why: 'no price for an unnamed model' })
const w = (write5m: number): Spend => ({ ...NO_SPEND, write5m, usd: null, why: 'no price for an unnamed model' })
const NONE = { count: 0, spend: NO_SPEND }
// The session line and the rundown's sections as the tests below read them: each line's text, a labelled line being its pieces joined. The pieces have their own
// tests at the end.
const sessionLineOf = (...args: Parameters<typeof sessionLineRaw>) => plainOf(sessionLineRaw(...args))
const rundownSections = (...args: Parameters<typeof rundownRaw>) => {
  const { keepalive, advice } = rundownRaw(...args)
  return { keepalive: keepalive.map(plainOf), advice: advice.map(plainOf) }
}
// The rows This session opens with, the last reply and the cache use, each line's text.
const useRows = (...args: Parameters<typeof rundownRaw>) => rundownRaw(...args).use.map(plainOf)
// Whether a section's lines carry a line with this text. The rundown is read by section: the pauses under Keepalive, the misses under Advice.
const carries = (lines: string[], text: string) => lines.some((line) => line.includes(text))
const known = (touchMs: number): CacheView => ({ kind: 'known', touchMs, ttlMs: TTL, ttlLabel: '5m', promptTokens: 1, outputTokens: 0, model: null, speed: null })
// The rundown in tokens; the dollar wording has its own tests.
const tally = (pings: number, tokens: number): TallyState => ({
  pause: { pings, spend: r(tokens) },
  session: { pings, spend: r(tokens) },
  raisedMs: null,
  epoch: 0,
})

describe('misses: a whole-context write after a context the cache no longer reads', () => {
  test('a warm turn that reads most of its context is not a miss', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 100000), resp(T + MIN, 'm2', 99000, 1000)]))
    expect(s.misses.lapse.count + s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a whole-context write after a gap longer than the TTL is a lapse miss, with the write as its tokens', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 50000), resp(T + 6 * MIN, 'm2', 0, 50008)]))
    expect(s.misses.lapse).toEqual({ count: 1, spend: w(50008) })
    expect(s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a whole-context write inside the TTL after a cold mark is a cold miss', () => {
    const s = foldStats({ ...INITIAL_STATS, coldSince: [T + 30000] }, history([resp(T, 'm1', 0, 50000), resp(T + MIN, 'm2', 0, 50008)]))
    expect(s.misses.cold).toEqual({ count: 1, spend: w(50008) })
    expect(s.misses.lapse.count).toBe(0)
  })

  test('a whole-context write inside the TTL with no cold mark is unexplained', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 50000), resp(T + MIN, 'm2', 0, 50008)]))
    expect(s.misses.unexplained).toEqual({ count: 1, spend: w(50008) })
  })

  test('the first response of a transcript is never a miss, whatever it wrote', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 50000)]))
    expect(s.misses.lapse.count + s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a cold mark consumed by a response is not reused for a later miss', () => {
    const s = foldStats({ ...INITIAL_STATS, coldSince: [T + 30000] }, history([resp(T, 'm1', 0, 50000), resp(T + MIN, 'm2', 50000, 100)]))
    expect(s.coldSince).toEqual([])
  })
})

describe('the miss test and the pause test at their boundaries', () => {
  test('a response with no tokens at all is not a miss', () => {
    const empty = { ...resp(T + 6 * MIN, 'm2', 0, 0), input: 0 }
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 50000), empty]))
    expect(s.misses.lapse.count + s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a read above half the previous context is not a miss, even when most of the context is rewritten', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 100000), resp(T + 6 * MIN, 'm2', 60000, 70000)]))
    expect(s.misses.lapse.count + s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a write under half its context is not a miss, even after a gap longer than the TTL', () => {
    const s = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 100000), resp(T + 6 * MIN, 'm2', 40000, 30000)]))
    expect(s.misses.lapse.count + s.misses.cold.count + s.misses.unexplained.count).toBe(0)
  })

  test('a prompt exactly at the cache expiry is not after it: the pings were not needed', () => {
    const p = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + TTL }
    const s = foldStats({ ...INITIAL_STATS, pending: p }, history([resp(T + TTL + 1000, 'm1', 40000, 1000)]))
    expect(s.notNeeded).toEqual({ count: 1, spend: r(1000) })
    expect(s.saved.count).toBe(0)
  })
})

describe('a miss other than a lapse is not the pings running out', () => {
  test('a model switch during a pinged pause is a cold miss even past the TTL, and the pause is not classified', () => {
    const pending = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    const s = foldStats({ ...INITIAL_STATS, pending, coldSince: [T + 399000] }, history([resp(T, 'm0', 0, 50000), resp(T + 401000, 'm1', 0, 50008)]))
    expect(s.misses.cold).toEqual({ count: 1, spend: w(50008) })
    expect(s.ranOut.count).toBe(0)
    expect(s.saved.count).toBe(0)
    expect(s.notNeeded.count).toBe(0)
    expect(s.pending).toBeNull()
  })

  test('an unexplained miss after the pings is not classified either', () => {
    const pending = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + 100000 }
    const s = foldStats({ ...INITIAL_STATS, pending }, history([resp(T, 'm0', 0, 50000), resp(T + 101000, 'm1', 0, 50008)]))
    expect(s.misses.unexplained.count).toBe(1)
    expect(s.ranOut.count).toBe(0)
    expect(s.notNeeded.count).toBe(0)
    expect(s.pending).toBeNull()
  })
})

describe('pauses: a pending record is classified by the first reply after its prompt', () => {
  const pending = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + 400000 }

  test('a prompt after the cache would have expired, answered from the cache, is saved, with the avoided write as the context', () => {
    const s = foldStats({ ...INITIAL_STATS, pending }, history([resp(T + 401000, 'm1', 40000, 1000)]))
    expect(s.saved).toEqual({ count: 1, spend: r(1000), avoided: w(41008) })
    expect(s.pending).toBeNull()
  })

  test('a first response that wrote the cache is wasted and ran out, and the lapse it is also counted as is named as the overlap', () => {
    const s = foldStats({ ...INITIAL_STATS, pending }, history([resp(T, 'm0', 0, 50000), resp(T + 401000, 'm1', 0, 50008)]))
    expect(s.ranOut).toEqual({ count: 1, spend: r(1000) })
    expect(s.overlap).toBe(1)
    expect(s.misses.lapse.count).toBe(1)
    expect(s.pending).toBeNull()
  })

  test('a prompt before the cache would have expired, answered from the cache, is wasted and not needed', () => {
    const s = foldStats({ ...INITIAL_STATS, pending: { ...pending, promptMs: T + 100000 } }, history([resp(T + 101000, 'm1', 40000, 1000)]))
    expect(s.notNeeded).toEqual({ count: 1, spend: r(1000) })
    expect(s.saved.count).toBe(0)
  })

  test('the current pause is never classified: with no response after its prompt, the record waits', () => {
    const s = foldStats({ ...INITIAL_STATS, pending }, history([resp(T, 'm0', 0, 50000)]))
    expect(s.pending).toEqual(pending)
    expect(s.saved.count + s.ranOut.count + s.notNeeded.count).toBe(0)
  })

  test('a pause with no pings leaves no record, and neither does a pause whose view is not known', () => {
    expect(pendingFor({ pings: 0, spend: r(0) }, known(T), T)).toBeNull()
    expect(pendingFor({ pings: 2, spend: r(900) }, { kind: 'unread' }, T)).toBeNull()
    expect(pendingFor({ pings: 2, spend: r(900) }, known(T), T + 1)).toEqual({ spend: r(900), touchMs: T, ttlMs: TTL, promptMs: T + 1 })
  })
})

describe('the fold keeps its counters across reads', () => {
  test('a miss is an event with its time, cause, read, write and gap', () => {
    const { events } = foldStatsEvents(INITIAL_STATS, history([resp(T, 'm1', 0, 50000), resp(T + MIN, 'm2', 0, 50008)]), {})
    expect(events).toEqual([{ atMs: T + MIN, cause: 'unexplained', read: 0, write: 50008, gapMs: MIN }])
  })

  test('a recount counts only the responses it has not counted, and logs none twice', () => {
    const counted = { ...INITIAL_STATS, lastAtMs: T + 6 * MIN, lastTotal: 50008, lastTtlMs: TTL }
    const out = foldStatsEvents(counted, history([resp(T, 'm1', 0, 50000), resp(T + 6 * MIN, 'm2', 0, 50008)], true), {})
    expect(out.events).toEqual([])
    expect(out.state.misses.lapse.count).toBe(0)
  })

  test('an incremental fold adds to the counters and moves the cursor to the newest response', () => {
    const first = foldStats(INITIAL_STATS, history([resp(T, 'm1', 0, 50000)]))
    const next = foldStats(first, history([resp(T + 6 * MIN, 'm2', 0, 50008)]))
    expect(next.misses.lapse.count).toBe(1)
    expect(next.cursor).toBe('m2')
  })

  test('a recount keeps the pause outcomes and the cause of each old miss, and the pending record and cold marks', () => {
    const pending = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    const before: StatsState = {
      ...INITIAL_STATS,
      cursor: 'm2',
      lastAtMs: T + 6 * MIN,
      lastTotal: 50008,
      lastTtlMs: TTL,
      saved: { count: 2, spend: r(5), avoided: w(9) },
      misses: { lapse: NONE, cold: { count: 1, spend: w(50008) }, unexplained: NONE },
      pending,
      coldSince: [T + 1],
    }
    const s = foldStats(before, history([resp(T, 'm1', 0, 50000), resp(T + 6 * MIN, 'm2', 0, 50008)], true))
    expect(s.saved.count).toBe(2)
    expect(s.misses.cold).toEqual({ count: 1, spend: w(50008) })
    expect(s.misses.unexplained.count).toBe(0)
    expect(s.pending).toEqual(pending)
    expect(s.coldSince).toEqual([T + 1])
  })
})

describe('the details pane\'s session line, and the status answer', () => {
  test('with no session refresh the session line is empty', () => {
    expect(sessionLineOf(tally(0, 0), TOKENS)).toBe('')
  })

  test('the session line states this session\'s refreshes and their cost, with no pause, raised lead or history in it', () => {
    const t: TallyState = { pause: { pings: 2, spend: r(30000) }, session: { pings: 3, spend: r(60000) }, raisedMs: 16000, epoch: 0 }
    expect(sessionLineOf(t, TOKENS)).toBe('session: 3 refreshes · ~60k read')
  })

  test('the status answer names what each wasted pause was, with a hint for the larger kind', () => {
    const s: StatsState = { ...INITIAL_STATS, ranOut: { count: 2, spend: r(2000) }, notNeeded: { count: 1, spend: r(1000) } }
    expect(carries(rundownSections(tally(0, 0), s, TOKENS).keepalive, 'most wasted pauses ran out: pauses outlast refreshes')).toBe(true)
    const other: StatsState = { ...INITIAL_STATS, ranOut: { count: 1, spend: r(1000) }, notNeeded: { count: 3, spend: r(3000) } }
    expect(carries(rundownSections(tally(0, 0), other, TOKENS).keepalive, 'most wasted pauses not needed: refreshes fire just before you return')).toBe(true)
  })

  test('the status answer prints no stat that has nothing to report: a session with none has empty sections', () => {
    expect(rundownSections(ZERO_TALLY_TALLY, INITIAL_STATS, TOKENS)).toEqual({ keepalive: [], advice: [] })
    const saved = rundownSections(tally(0, 0), { ...INITIAL_STATS, saved: { count: 1, spend: r(0), avoided: w(0) } }, TOKENS)
    expect(carries([...saved.keepalive, ...saved.advice], 'wasted')).toBe(false)
  })

  test('the Keepalive lines name each kind of wasted pause with its refresh tokens, and the saved write with its avoided tokens', () => {
    const { keepalive } = rundownSections(tally(0, 0), {
      ...INITIAL_STATS,
      saved: { count: 1, spend: r(1000), avoided: w(41008) },
      ranOut: { count: 2, spend: r(2000) },
      notNeeded: { count: 1, spend: r(1000) },
    }, TOKENS)
    expect(carries(keepalive, '1 write avoided ~41k written')).toBe(true)
    expect(carries(keepalive, 'earlier: 2 wasted, ran out · refreshes ~2k read')).toBe(true)
    expect(carries(keepalive, 'earlier: 1 wasted, not needed · refreshes ~1k read')).toBe(true)
  })

  test('in tokens, one avoided write is worth as many refreshes as a write costs reads at the current price; an overlap with a lapse miss is named', () => {
    const s: StatsState = {
      ...INITIAL_STATS,
      saved: { count: 1, spend: r(1000), avoided: w(41008) },
      ranOut: { count: 1, spend: r(1000) },
      overlap: 1,
      misses: { lapse: { count: 1, spend: w(50008) }, cold: { count: 0, spend: w(0) }, unexplained: { count: 0, spend: w(0) } },
    }
    const priced = rundownSections(ZERO_TALLY_TALLY, s, { ...TOKENS, list: OPUS, model: 'claude-opus-5-5' }).keepalive
    expect(carries(priced, '1 write ≈ 25 refreshes')).toBe(true)
    expect(carries(priced, '1 lapse miss = a ran-out pause (one event, in both)')).toBe(true)
    const unpriced = rundownSections(ZERO_TALLY_TALLY, s, TOKENS)
    expect(carries([...unpriced.keepalive, ...unpriced.advice], '≈')).toBe(false)
  })
})

const ZERO_TALLY_TALLY: TallyState = { pause: ZERO_TALLY, session: ZERO_TALLY, raisedMs: null, epoch: 0 }

// Opus 5.5 rates per token: input $4, 5 m write $5, 1 h write $8, read $0.20 per million.
const OPUS = PRICES
const DOLLARS: Money = { unit: 'dollars', list: OPUS, model: 'claude-opus-5-5', speed: 'standard', ttl: '5m' }
const opus = (atMs: number, id: string, read: number, write: number, ttlMs: number | null = TTL): Response => ({ ...resp(atMs, id, read, write, ttlMs), model: 'claude-opus-5-5', speed: 'standard' })

describe('the counts in dollars', () => {
  test('a miss is priced at the model that rewrote the cache, as it is counted, and its tokens stay counted', () => {
    const out = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), opus(T + 6 * MIN, 'm2', 0, 20000)]), OPUS).state
    expect(out.misses.lapse.count).toBe(1)
    expect(out.misses.lapse.spend.write5m).toBe(20000)
    expect(Math.round((out.misses.lapse.spend.usd ?? -1) * 1e9) / 1e9).toBe(0.1)
    expect(carries(rundownSections(ZERO_TALLY_TALLY, out, DOLLARS).advice, 'misses: 1 (lapse 1 $0.10) · $0.10 rewritten')).toBe(true)
    expect(carries(rundownSections(ZERO_TALLY_TALLY, out, TOKENS).advice, 'misses: 1 (lapse 1 ~20k tokens) · ~20k tokens rewritten')).toBe(true)
  })

  test('a miss on a model with no price leaves the dollars unknown, and the line falls back to tokens', () => {
    const fable = (atMs: number, id: string, write: number): Response => ({ ...resp(atMs, id, 0, write), model: 'claude-nonesuch-1', speed: 'standard' })
    const out = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), fable(T + 6 * MIN, 'm2', 20000)]), OPUS).state
    expect(out.misses.lapse.spend).toMatchObject({ write5m: 20000, usd: null, why: 'no price for claude-nonesuch-1' })
    expect(carries(rundownSections(ZERO_TALLY_TALLY, out, DOLLARS).advice, 'misses: 1 (lapse 1 ~20k tokens) · ~20k tokens rewritten')).toBe(true)
  })

  test('a saved pause names what the pings cost, what the avoided write would have cost, and the net', () => {
    const pending = { spend: { ...NO_SPEND, read: 38000, usd: 0.0076 }, touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    const out = foldStatsEvents({ ...INITIAL_STATS, pending }, history([opus(T + 401000, 'm1', 39992, 0)]), OPUS).state
    expect(out.saved.avoided.write5m).toBe(40000)
    expect(carries(rundownSections(ZERO_TALLY_TALLY, out, DOLLARS).keepalive, 'earlier: 1 saved · refreshes $0.008 · 1 write avoided $0.20 · net $0.19 saved')).toBe(true)
  })

  test('a pause at a 1 h TTL is credited with a 1 h write', () => {
    const pending = { spend: r(1000), touchMs: T, ttlMs: 3600000, promptMs: T + 3700000 }
    const out = foldStatsEvents({ ...INITIAL_STATS, pending }, history([opus(T + 3701000, 'm1', 39992, 0, 3600000)]), OPUS).state
    expect(out.saved.avoided).toMatchObject({ write5m: 0, write1h: 40000 })
  })

  test("a saved write is priced at the reply's own model and speed from the list in force, and a fast reply or a model with no price leaves it in tokens, with the reason", () => {
    const pending = { spend: r(1000), touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    const avoided = (reply: Partial<Response>, list: PriceList = OPUS) =>
      foldStatsEvents({ ...INITIAL_STATS, pending }, history([{ ...opus(T + 401000, 'm1', 39992, 0), ...reply }]), list).state.saved.avoided
    // Opus 5.5 writes 40,000 tokens for $0.20 at 5 m, Sonnet 5.5 for $0.10, and a hand rate of $10 per million for $0.40.
    expect(near(avoided({}).usd)).toBe(0.2)
    expect(near(avoided({ model: 'claude-sonnet-5-5' }).usd)).toBe(0.1)
    expect(near(avoided({}, { 'claude-opus-5-5': { ...OPUS['claude-opus-5-5']!, write5m: 10e-6 } }).usd)).toBe(0.4)
    expect(avoided({ speed: 'fast' })).toMatchObject({ write5m: 40000, usd: null, why: 'no price for fast mode' })
    expect(avoided({ model: 'claude-nonesuch-1' })).toMatchObject({ write5m: 40000, usd: null, why: 'no price for claude-nonesuch-1' })
  })

  test("a saved write is the 5 m write while its pause's TTL is up to 5 minutes, and the 1 h write past it", () => {
    // Opus 5.5 writes 40,000 tokens for $0.20 at 5 m and $0.32 at 1 h.
    const rows = [
      { ttlMs: TTL - 1, write5m: 40000, write1h: 0, usd: 0.2 },
      { ttlMs: TTL, write5m: 40000, write1h: 0, usd: 0.2 },
      { ttlMs: TTL + 1, write5m: 0, write1h: 40000, usd: 0.32 },
      { ttlMs: 3600000, write5m: 0, write1h: 40000, usd: 0.32 },
    ]
    for (const { ttlMs, usd, ...tokens } of rows) {
      const pending = { spend: r(1000), touchMs: T, ttlMs, promptMs: T + ttlMs + 100000 }
      const out = foldStatsEvents({ ...INITIAL_STATS, pending }, history([opus(pending.promptMs + 1000, 'm1', 39992, 0, ttlMs)]), OPUS).state
      expect(out.saved.avoided).toMatchObject(tokens)
      expect(near(out.saved.avoided.usd)).toBe(usd)
    }
  })
})

// A dollar figure to the nano-dollar, so that float sums stay out of the equalities.
const near = (usd: number | null): number => Math.round((usd ?? -1) * 1e9) / 1e9

describe("the session's cache use: the main thread's replies, counted by what the cache did with their input-side tokens", () => {
  // Opus 5.5 at twice its prices, for a count made once the price record had changed.
  const DOUBLE: PriceList = { 'claude-opus-5-5': { input: 8e-6, read: 4e-7, write5m: 1e-5, write1h: 1.6e-5, above: null } }

  test('a session with no reply has no use and no newest reply', () => {
    expect(INITIAL_STATS.use).toEqual({ uncached: NO_SPEND, read: NO_SPEND, written: NO_SPEND })
    expect(INITIAL_STATS.lastReply).toBeNull()
  })

  test('after three replies the totals are the sums of their uncached, read and written tokens, and their dollars at the price in force at each count', () => {
    const one = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000)]), OPUS).state
    const two = foldStatsEvents(one, history([opus(T + MIN, 'm2', 50000, 1000)]), DOUBLE).state
    const three = foldStatsEvents(two, history([opus(T + 2 * MIN, 'm3', 51000, 2000)]), OPUS).state
    expect(three.use.uncached).toMatchObject({ input: 24, read: 0, write5m: 0, write1h: 0 })
    expect(three.use.read).toMatchObject({ input: 0, read: 101000, write5m: 0, write1h: 0 })
    expect(three.use.written).toMatchObject({ input: 0, read: 0, write5m: 53000, write1h: 0 })
    // Each part's dollars are its tokens at the rates in force when its reply was counted: the second reply's at double.
    expect(near(three.use.uncached.usd)).toBe(0.000128)
    expect(near(three.use.read.usd)).toBe(0.0302)
    expect(near(three.use.written.usd)).toBe(0.27)
  })

  test("the newest reply is the newest main-thread reply's tokens by kind, its 1 h write kept apart from its 5 m write, and it is no miss", () => {
    const newest: Response = { ...opus(T + MIN, 'm2', 4000, 1000), input: 5, write5m: 300, write1h: 700 }
    const out = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), newest]), OPUS).state
    expect(out.lastReply).toEqual({ split: { input: 5, read: 4000, write5m: 300, write1h: 700 }, miss: null })
    expect(out.use.written).toMatchObject({ write5m: 50300, write1h: 700 })
    // The older reply's 50,000 tokens at $5 per million, the newest's 300 at $5 and 700 at $8.
    expect(near(out.use.written.usd)).toBe(0.2571)
  })

  test("a part is priced at the tier its reply's whole prompt picks, as a miss's write is", () => {
    // Haiku 5.5 has higher rates over 100,000 tokens: this prompt is 110,008 tokens, though its read alone is under that.
    const haiku: Response = { ...resp(T, 'm1', 90000, 20000), model: 'claude-haiku-5-5', speed: 'standard' }
    const out = foldStatsEvents(INITIAL_STATS, history([haiku]), OPUS).state
    expect(near(out.use.uncached.usd)).toBe(0.000004)
    expect(near(out.use.read.usd)).toBe(0.0045)
    expect(near(out.use.written.usd)).toBe(0.0125)
  })

  test('a reply with no price keeps its tokens by kind, and leaves the dollars of the totals unknown, with its reason', () => {
    const nonesuch: Response = { ...resp(T + MIN, 'm2', 40000, 2000), model: 'claude-nonesuch-1', speed: 'standard' }
    const out = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), nonesuch]), OPUS).state
    const why = 'no price for claude-nonesuch-1'
    expect(out.use.uncached).toMatchObject({ input: 16, usd: null, why })
    expect(out.use.read).toMatchObject({ read: 40000, usd: null, why })
    expect(out.use.written).toMatchObject({ write5m: 52000, usd: null, why })
  })

  test('a recount keeps the totals and the newest reply, a miss with it, and adds only the replies newer than the last one counted', () => {
    const m1 = opus(T, 'm1', 0, 50000)
    const m2 = opus(T + 6 * MIN, 'm2', 0, 20000)
    const m3 = opus(T + 7 * MIN, 'm3', 20000, 400)
    const before = foldStatsEvents(INITIAL_STATS, history([m1, m2]), OPUS).state
    expect(before.lastReply?.miss).toMatchObject({ cause: 'lapse' })
    // The pass lost its cursor and walked the whole file: the two counted replies come again, and a third is new.
    const again = foldStatsEvents(before, history([m1, m2, m3], true), OPUS).state
    const once = foldStatsEvents(INITIAL_STATS, history([m1, m2, m3]), OPUS).state
    expect(again.use).toEqual(once.use)
    expect(again.lastReply).toEqual({ split: { input: 8, read: 20000, write5m: 400, write1h: 0 }, miss: null })
    // A recount that finds nothing newer leaves them as they were, the miss with them.
    const same = foldStatsEvents(before, history([m1, m2], true), OPUS).state
    expect(same.use).toEqual(before.use)
    expect(same.lastReply).toEqual(before.lastReply)
  })

  test('a row that took no tokens, as the engine writes its own error message, is no use of the cache: it adds nothing, asks no price and leaves the newest reply, its miss too', () => {
    const error: Response = { ...resp(T + 7 * MIN, 'm3', 0, 0), input: 0, model: '<synthetic>', speed: null }
    const before = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), opus(T + 6 * MIN, 'm2', 0, 20000)]), OPUS).state
    expect(before.lastReply?.miss).not.toBeNull()
    const out = foldStatsEvents(before, history([error]), OPUS).state
    expect(out.use).toEqual(before.use)
    expect(out.lastReply).toEqual(before.lastReply)
    expect(out.use.read.usd).not.toBeNull()
  })
})

// The error message the engine writes itself is a main-thread row that took no tokens: every count 0, no TTL, the model `<synthetic>`.
describe('a response that took no tokens, as the engine writes its own error message, is no reply: the next reply is judged against the one before it', () => {
  const error = (atMs: number, id: string): Response => ({ ...resp(atMs, id, 0, 0, null), input: 0, model: '<synthetic>', speed: null })
  const fold = (s: StatsState, responses: Response[], recount = false) => foldStatsEvents(s, history(responses, recount), OPUS)
  // The first reply wrote 50,000 tokens at a TTL of 5 min; the rewrite wrote 20,000 and read none.
  const first = opus(T, 'm1', 0, 50000)
  const rewrite = (atMs: number) => opus(atMs, 'm2', 0, 20000)

  test('a rewrite after an error row is judged by the reply before the row: a lapse when that reply is older than the TTL, though the row is not', () => {
    // The row came 10 min after the first reply, and the rewrite 2 min after the row.
    const { state, events } = fold(INITIAL_STATS, [first, error(T + 10 * MIN, 'e1'), rewrite(T + 12 * MIN)])
    expect(state.lastReply?.miss).toMatchObject({ cause: 'lapse' })
    expect(state.misses.lapse).toMatchObject({ count: 1, spend: { write5m: 20000 } })
    expect(state.misses.cold.count + state.misses.unexplained.count).toBe(0)
    expect(events).toEqual([{ atMs: T + 12 * MIN, cause: 'lapse', read: 0, write: 20000, gapMs: 12 * MIN }])
    expect(rundownSections(ZERO_TALLY_TALLY, state, DOLLARS).advice).toEqual(['misses: 1 (lapse 1 $0.10) · $0.10 rewritten'])
    expect(useRows(ZERO_TALLY_TALLY, state, DOLLARS)[0]).toBe('last reply: miss, lapse · 0% from cache · ~20k written · $0.10 · <1k uncached')
  })

  test('an error row leaves the time, size and TTL of the reply before it, and moves the cursor to itself', () => {
    const before = fold(INITIAL_STATS, [first]).state
    const { state, events, pauses } = fold(before, [error(T + 10 * MIN, 'e1')])
    expect([state.lastAtMs, state.lastTotal, state.lastTtlMs]).toEqual([T, 50008, TTL])
    expect(state.cursor).toBe('e1')
    // The row is no reply: it counts no miss, no long pause and no use of the cache.
    expect(state).toEqual({ ...before, cursor: 'e1' })
    expect(events).toEqual([])
    expect(pauses).toEqual([])
  })

  test('a cold mark before an error row survives it, and the rewrite after it is a cold miss', () => {
    const afterError = fold({ ...INITIAL_STATS, coldSince: [T + 3 * MIN] }, [first, error(T + 4 * MIN, 'e1')]).state
    expect(afterError.coldSince).toEqual([T + 3 * MIN])
    // The rewrite is 6 min after the first reply, past the TTL: the mark explains it first.
    const out = fold(afterError, [rewrite(T + 6 * MIN)]).state
    expect(out.misses.cold).toMatchObject({ count: 1, spend: { write5m: 20000 } })
    expect(out.misses.lapse.count + out.misses.unexplained.count).toBe(0)
    expect(out.coldSince).toEqual([])
  })

  test('an error row before any reply leaves the first reply after it the first of the transcript, which is never a miss', () => {
    const afterError = fold(INITIAL_STATS, [error(T, 'e1')]).state
    expect([afterError.lastAtMs, afterError.lastTotal, afterError.lastTtlMs]).toEqual([null, null, null])
    expect(afterError.cursor).toBe('e1')
    const out = fold(afterError, [opus(T + MIN, 'm1', 0, 50000)]).state
    expect(out.misses).toEqual(INITIAL_STATS.misses)
    expect(out.lastReply?.miss).toBeNull()
  })

  test('an idle stretch holding error rows is one long pause, from one reply to the next', () => {
    const one = fold(INITIAL_STATS, [first, error(T + 10 * MIN, 'e1'), rewrite(T + 12 * MIN)])
    expect(one.state.longCount).toBe(1)
    expect(one.state.longGaps).toEqual([12 * MIN])
    expect(one.state.maxMs).toBe(12 * MIN)
    expect(one.pauses).toEqual([{ atMs: T + 12 * MIN, gapMs: 12 * MIN }])
    // Each of two rows is more than the TTL after the one before it, and the stretch is still one pause.
    const two = fold(INITIAL_STATS, [first, error(T + 6 * MIN, 'e1'), error(T + 12 * MIN, 'e2'), rewrite(T + 13 * MIN)])
    expect(two.state.longGaps).toEqual([13 * MIN])
    expect(two.pauses).toEqual([{ atMs: T + 13 * MIN, gapMs: 13 * MIN }])
  })

  test('an error row within the TTL of the reply before it does not split the pause: the reply 7 min after the first is one pause of 7 min, and a lapse', () => {
    const { state, events, pauses } = fold(INITIAL_STATS, [first, error(T + 3 * MIN, 'e1'), rewrite(T + 7 * MIN)])
    expect(state.longCount).toBe(1)
    expect(state.longGaps).toEqual([7 * MIN])
    expect(pauses).toEqual([{ atMs: T + 7 * MIN, gapMs: 7 * MIN }])
    expect(state.misses.lapse.count).toBe(1)
    expect(events).toEqual([{ atMs: T + 7 * MIN, cause: 'lapse', read: 0, write: 20000, gapMs: 7 * MIN }])
  })

  test('a recount over a transcript holding an error row leaves the state a pass over it leaves', () => {
    const rows = [first, error(T + 10 * MIN, 'e1'), rewrite(T + 12 * MIN)]
    const counted = fold(INITIAL_STATS, rows.slice(0, 2)).state
    // The pass lost its cursor and walked the whole file: the counted rows come again, the error row among them, and the rewrite is new.
    const again = fold(counted, rows, true).state
    expect(again.misses.lapse.count).toBe(1)
    expect(again).toEqual(fold(INITIAL_STATS, rows).state)
    // A recount that finds nothing newer than the error row leaves the state as it was.
    expect(fold(counted, rows.slice(0, 2), true).state).toEqual(counted)
  })

  // The pings of the pause a prompt ended read 38,000 tokens, worth $0.0076. The first reply, at T, last touched the cache, which lasts 5 min. The error row comes 1 s after the prompt and the next reply 2 s after it, each folded in a pass of its own.
  describe('a pause pending when an error row comes waits for the first reply after it that took tokens', () => {
    const PINGS: Spend = { ...NO_SPEND, read: 38000, usd: 0.0076 }
    // A prompt 400 s after the first reply, after the cache would have expired.
    const late: PendingPause = { spend: PINGS, touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    // The state once the first reply and the error row are folded, the pause pending before both.
    const rowAfter = (pending: PendingPause) => fold(fold({ ...INITIAL_STATS, pending }, [first]).state, [error(pending.promptMs + 1000, 'e1')]).state
    // A reply read from the cache, 40,000 tokens and none of them written: no miss.
    const fromCache = (promptMs: number) => opus(promptMs + 2000, 'm2', 39992, 0)

    test('an error row right after the prompt leaves the pause pending, and moves no count and no spend', () => {
      const waiting = fold({ ...INITIAL_STATS, pending: late }, [first]).state
      const out = rowAfter(late)
      expect(out.pending).toEqual(late)
      expect(out).toEqual({ ...waiting, cursor: 'e1' })
    })

    test("the reply after it classifies the pause: a prompt after the cache would have expired is saved, the avoided write priced at that reply's model", () => {
      const out = fold(rowAfter(late), [fromCache(late.promptMs)]).state
      expect(out.pending).toBeNull()
      expect(out.saved).toMatchObject({ count: 1, spend: PINGS, avoided: { write5m: 40000, write1h: 0, why: null } })
      expect(near(out.saved.avoided.usd)).toBe(0.2)
      expect(out.ranOut.count + out.notNeeded.count).toBe(0)
      expect(carries(rundownSections(ZERO_TALLY_TALLY, out, DOLLARS).keepalive, 'earlier: 1 saved · refreshes $0.008 · 1 write avoided $0.20 · net $0.19 saved')).toBe(true)
    })

    test('a prompt before the cache would have expired is wasted and not needed, by the reply after the row', () => {
      const early: PendingPause = { ...late, promptMs: T + 100000 }
      const row = rowAfter(early)
      expect(row.pending).toEqual(early)
      const out = fold(row, [fromCache(early.promptMs)]).state
      expect(out.notNeeded).toEqual({ count: 1, spend: PINGS })
      expect(out.saved.count + out.ranOut.count).toBe(0)
      expect(out.pending).toBeNull()
    })

    test('a reply after the row that is a lapse miss makes the pause wasted and ran out, and the lapse is the overlap', () => {
      const out = fold(rowAfter(late), [rewrite(late.promptMs + 2000)]).state
      expect(out.ranOut).toEqual({ count: 1, spend: PINGS })
      expect(out.overlap).toBe(1)
      expect(out.misses.lapse.count).toBe(1)
      expect(out.saved.count + out.notNeeded.count).toBe(0)
      expect(out.pending).toBeNull()
    })

    test('a prompt that replaces the record before a reply that took tokens leaves the first pause unclassified: only the second is counted', () => {
      // The second prompt came 10 s after the first, and its pings read 19,000 tokens.
      const later: PendingPause = { spend: { ...NO_SPEND, read: 19000, usd: 0.0038 }, touchMs: T, ttlMs: TTL, promptMs: T + 410000 }
      const out = fold({ ...rowAfter(late), pending: later }, [fromCache(later.promptMs)]).state
      expect(out.saved).toMatchObject({ count: 1, spend: later.spend })
      expect(out.ranOut.count + out.notNeeded.count).toBe(0)
      expect(out.pending).toBeNull()
    })

    test('a prompt whose pause has no record replaces it too: no pause is counted', () => {
      const out = fold({ ...rowAfter(late), pending: null }, [fromCache(late.promptMs)]).state
      expect(out.saved.count + out.ranOut.count + out.notNeeded.count).toBe(0)
    })
  })
})

// The newest reply, when the fold counts it as a miss: the first reply wrote 50,000 tokens, and the second, which rewrote 20,000, is a miss of each cause in turn.
describe("the newest reply a miss: its cause and its rewrite's spend are held beside its tokens, and the spend is the one its cause's count took", () => {
  const first = opus(T, 'm1', 0, 50000)
  const second = (gapMs: number) => opus(T + gapMs, 'm2', 0, 20000)
  const foldPriced = (s: StatsState, responses: Response[]): StatsState => foldStatsEvents(s, history(responses), OPUS).state
  const byCause = {
    lapse: foldPriced(INITIAL_STATS, [first, second(6 * MIN)]),
    cold: foldPriced({ ...INITIAL_STATS, coldSince: [T + 30000] }, [first, second(MIN)]),
    unexplained: foldPriced(INITIAL_STATS, [first, second(MIN)]),
  }

  for (const cause of ['lapse', 'cold', 'unexplained'] as const) {
    test(`a ${cause} miss`, () => {
      const out = byCause[cause]
      expect(out.misses[cause].count).toBe(1)
      expect(out.lastReply).toEqual({ split: { input: 8, read: 0, write5m: 20000, write1h: 0 }, miss: { cause, spend: out.misses[cause].spend } })
      expect(out.misses[cause].spend).toMatchObject({ write5m: 20000 })
      expect(near(out.misses[cause].spend.usd)).toBe(0.1)
    })
  }

  test("a second miss of a cause holds its own rewrite, not the count's total", () => {
    const out = foldPriced(INITIAL_STATS, [first, second(6 * MIN), opus(T + 12 * MIN, 'm3', 0, 30000)])
    expect(out.misses.lapse.count).toBe(2)
    expect(out.misses.lapse.spend.write5m).toBe(50000)
    expect(out.lastReply?.miss).toMatchObject({ cause: 'lapse', spend: { write5m: 30000 } })
    expect(near(out.lastReply?.miss?.spend.usd ?? null)).toBe(0.15)
  })

  test('a reply after it that is no miss leaves no miss beside the newest reply, and the miss stays counted', () => {
    const out = foldPriced(byCause.lapse, [opus(T + 7 * MIN, 'm3', 20000, 400)])
    expect(out.lastReply).toEqual({ split: { input: 8, read: 20000, write5m: 400, write1h: 0 }, miss: null })
    expect(out.misses.lapse.count).toBe(1)
  })

  test('a miss with no price holds the rewrite in tokens, with its reason', () => {
    const nonesuch: Response = { ...second(6 * MIN), model: 'claude-nonesuch-1', speed: 'standard' }
    const out = foldPriced(INITIAL_STATS, [first, nonesuch])
    expect(out.lastReply?.miss).toMatchObject({ cause: 'lapse', spend: { write5m: 20000, usd: null, why: 'no price for claude-nonesuch-1' } })
  })
})

// Three Opus 5.5 replies that between them took 25,000 tokens uncached, read 2,000,000 from the cache and wrote 140,000: the session the rows below are worded from.
const SESSION_USE: StatsState = foldStatsEvents(
  INITIAL_STATS,
  history([
    { ...opus(T, 'm1', 500000, 100000), input: 10000 },
    { ...opus(T + MIN, 'm2', 700000, 20000), input: 5000 },
    { ...opus(T + 2 * MIN, 'm3', 800000, 20000), input: 10000 },
  ]),
  OPUS,
).state

describe('the last reply and the cache use, worded once', () => {
  const rows = (s: StatsState, money: Money) => useRows(ZERO_TALLY_TALLY, s, money)

  test('a session with no reply has neither row', () => {
    expect(rows(INITIAL_STATS, DOLLARS)).toEqual([])
  })

  test('the last reply gives the share read from the cache and what was written, and what was uncached when any was, with no miss words, in both units', () => {
    expect(rows(SESSION_USE, DOLLARS)[0]).toBe('last reply: 96% from cache · ~20k written · ~10k uncached')
    expect(rows(SESSION_USE, TOKENS)[0]).toBe('last reply: 96% from cache · ~20k written · ~10k uncached')
    const reply = (input: number) => foldStatsEvents(INITIAL_STATS, history([{ ...resp(T, 'm1', 140000, 4000), input }]), OPUS).state
    expect(rows(reply(8), DOLLARS)[0]).toBe('last reply: 97% from cache · ~4k written · <1k uncached')
    expect(rows(reply(0), DOLLARS)[0]).toBe('last reply: 97% from cache · ~4k written')
  })

  describe('a newest reply that missed the cache is named, with its cause and its rewrite\'s cost', () => {
    // A reply at Sonnet 4.6's prices ($3.75 per million written): it wrote 120,000 tokens and read 2,500, after a first reply that wrote 130,000. The fold counts it as a lapse miss after
    // a gap past the TTL, as a switch/compaction miss inside it after a cold mark, and as an unexplained miss inside it with none.
    const sonnet = (atMs: number, id: string, read: number, write: number, input = 0): Response => ({ ...resp(atMs, id, read, write), input, model: 'claude-sonnet-4-6', speed: 'standard' })
    const foldPriced = (s: StatsState, responses: Response[]): StatsState => foldStatsEvents(s, history(responses), OPUS).state
    const first = sonnet(T, 'm1', 0, 130000)
    const lapse = foldPriced(INITIAL_STATS, [first, sonnet(T + 6 * MIN, 'm2', 2500, 120000)])
    const row = (s: StatsState, money: Money) => rows(s, money)[0]

    test('in dollars it opens with the miss and its cause, by the misses row\'s names, and gives the cost after the written figure', () => {
      expect(row(lapse, DOLLARS)).toBe('last reply: miss, lapse · 2% from cache · ~120k written · $0.45')
      const cold = foldPriced({ ...INITIAL_STATS, coldSince: [T + 30000] }, [first, sonnet(T + MIN, 'm2', 2500, 120000)])
      expect(row(cold, DOLLARS)).toBe('last reply: miss, switch/compaction · 2% from cache · ~120k written · $0.45')
      const unexplained = foldPriced(INITIAL_STATS, [first, sonnet(T + MIN, 'm2', 2500, 120000)])
      expect(row(unexplained, DOLLARS)).toBe('last reply: miss, unexplained · 2% from cache · ~120k written · $0.45')
    })

    test("the cost is the rewrite the misses row adds to the cause, so the two rows cannot disagree", () => {
      expect(rundownSections(ZERO_TALLY_TALLY, lapse, DOLLARS).advice).toEqual(['misses: 1 (lapse 1 $0.45) · $0.45 rewritten'])
      const again = foldPriced(lapse, [sonnet(T + 12 * MIN, 'm3', 0, 80000)])
      expect(rundownSections(ZERO_TALLY_TALLY, again, DOLLARS).advice).toEqual(['misses: 2 (lapse 2 $0.75) · $0.75 rewritten'])
      expect(row(again, DOLLARS)).toBe('last reply: miss, lapse · 0% from cache · ~80k written · $0.30')
    })

    test('the uncached input, when there is any, stays last, after the cost it is no part of', () => {
      const uncached = foldPriced(INITIAL_STATS, [first, sonnet(T + 6 * MIN, 'm2', 2500, 120000, 1500)])
      expect(row(uncached, DOLLARS)).toBe('last reply: miss, lapse · 2% from cache · ~120k written · $0.45 · ~2k uncached')
      expect(row(uncached, TOKENS)).toBe('last reply: miss, lapse · 2% from cache · ~120k written · ~2k uncached')
    })

    test('in tokens the written figure is the rewrite, and the row gives no other cost: no dollar amount and no second token figure', () => {
      expect(row(lapse, TOKENS)).toBe('last reply: miss, lapse · 2% from cache · ~120k written')
      expect(row(lapse, TOKENS)).not.toMatch(/\$|tokens/)
    })

    test('a miss with no price is named with its cause, and gives no dollar amount, in dollars', () => {
      const unpriced = foldPriced(INITIAL_STATS, [first, { ...sonnet(T + 6 * MIN, 'm2', 2500, 120000), model: 'claude-nonesuch-1' }])
      expect(row(unpriced, DOLLARS)).toBe('last reply: miss, lapse · 2% from cache · ~120k written')
    })

    test('a reply after the miss that is no miss reads as a hit: no miss words and no cost', () => {
      const next = foldPriced(lapse, [sonnet(T + 7 * MIN, 'm3', 120000, 4000)])
      expect(row(next, DOLLARS)).toBe('last reply: 97% from cache · ~4k written')
      expect(row(next, TOKENS)).toBe('last reply: 97% from cache · ~4k written')
    })
  })

  test('a reply read wholly from the cache wrote nothing, and one written wholly read nothing', () => {
    const only = (read: number, write: number) => foldStatsEvents(INITIAL_STATS, history([{ ...resp(T, 'm1', read, write), input: 0 }]), OPUS).state
    expect(rows(only(50000, 0), DOLLARS)[0]).toBe('last reply: 100% from cache · 0 written')
    expect(rows(only(0, 18551), DOLLARS)[0]).toBe('last reply: 0% from cache · ~19k written')
  })

  test('the cache use gives the share its reads are of its input-side tokens, and the spend on reads, writes and uncached input, which sum to the total', () => {
    expect(rows(SESSION_USE, DOLLARS)[1]).toBe('cache use: 92% from cache · $1.20 (read $0.40 · written $0.70 · uncached $0.10)')
    const { uncached, read, written } = SESSION_USE.use
    expect(near((uncached.usd ?? 0) + (read.usd ?? 0) + (written.usd ?? 0))).toBe(1.2)
  })

  test('in tokens, or once a counted reply had no price, the spend is in tokens by kind and no dollar amount appears', () => {
    const tokens = 'cache use: 92% from cache · ~2000k read · ~140k written · ~25k uncached'
    expect(rows(SESSION_USE, TOKENS)[1]).toBe(tokens)
    const nonesuch = (atMs: number, id: string, read: number, write: number, input: number): Response => ({ ...resp(atMs, id, read, write), input, model: 'claude-nonesuch-1', speed: 'standard' })
    const unpriced = foldStatsEvents(
      INITIAL_STATS,
      history([{ ...opus(T, 'm1', 500000, 100000), input: 10000 }, nonesuch(T + MIN, 'm2', 700000, 20000, 5000), nonesuch(T + 2 * MIN, 'm3', 800000, 20000, 10000)]),
      OPUS,
    ).state
    expect(rows(unpriced, DOLLARS)[1]).toBe(tokens)
    for (const row of [...rows(SESSION_USE, TOKENS), ...rows(unpriced, DOLLARS)]) expect(row).not.toContain('$')
  })
})

describe('the misses row: each cause with its count and what its rewrites cost, by the status answer\'s cause names', () => {
  const lapses: StatCount = { count: 2, spend: { ...NO_SPEND, write5m: 80000, usd: 0.8 } }
  const switches: StatCount = { count: 1, spend: { ...NO_SPEND, write5m: 40000, usd: 0.3 } }
  const missed = (cold: StatCount, unexplained: StatCount = NONE): StatsState => ({ ...INITIAL_STATS, misses: { lapse: lapses, cold, unexplained } })

  test('in dollars each cause is followed by its rewrite cost, then the total', () => {
    expect(rundownSections(ZERO_TALLY_TALLY, missed(switches), DOLLARS).advice).toEqual(['misses: 3 (lapse 2 $0.80, switch/compaction 1 $0.30) · $1.10 rewritten'])
    const unexplained: StatCount = { count: 1, spend: { ...NO_SPEND, write5m: 20000, usd: 0.1 } }
    expect(rundownSections(ZERO_TALLY_TALLY, missed(switches, unexplained), DOLLARS).advice).toEqual([
      'misses: 4 (lapse 2 $0.80, switch/compaction 1 $0.30, unexplained 1 $0.10) · $1.20 rewritten',
    ])
  })

  test('in tokens each cause is followed by the tokens it rewrote, with no dollar amount', () => {
    expect(rundownSections(ZERO_TALLY_TALLY, missed(switches), TOKENS).advice).toEqual([
      'misses: 3 (lapse 2 ~80k tokens, switch/compaction 1 ~40k tokens) · ~120k tokens rewritten',
    ])
  })

  test('a cause with no price is given in tokens beside the priced one, and the total, which holds it, is in tokens', () => {
    const unpriced: StatCount = { count: 1, spend: { ...NO_SPEND, write5m: 40000, usd: null, why: 'no price for claude-nonesuch-1' } }
    expect(rundownSections(ZERO_TALLY_TALLY, missed(unpriced), DOLLARS).advice).toEqual([
      'misses: 3 (lapse 2 $0.80, switch/compaction 1 ~40k tokens) · ~120k tokens rewritten',
    ])
  })
})

// Long pauses: a gap longer than the TTL. The formula's boundaries at 5 m TTL and 15 s lead (285 s between pings).
describe('long pauses: the pings that cover a pause, the p90, and the fold', () => {
  const LEAD = 15000
  test('the p90 is the nearest rank: the ceil(0.9·n)-th smallest, so the max below ten gaps and the 9th of ten', () => {
    const mins = (k: number) => Array.from({ length: k }, (_, i) => (i + 1) * MIN)
    expect(p90Of(mins(9))).toBe(9 * MIN)
    expect(p90Of(mins(10))).toBe(9 * MIN)
    expect(p90Of(mins(20))).toBe(18 * MIN)
    expect(p90Of([9 * MIN, 1 * MIN, 5 * MIN])).toBe(9 * MIN)
  })

  test('the Keepalive lines carry the long pauses: their count, p90, mean and max', () => {
    const s = { ...INITIAL_STATS, lastTtlMs: TTL, longCount: 2, maxMs: 10 * MIN, longGaps: [6 * MIN, 10 * MIN] }
    expect(carries(rundownSections(tally(0, 0), s, TOKENS).keepalive, 'long pauses: 2 · p90 10:00 · mean 8:00 · max 10:00')).toBe(true)
  })

  test('a gap exactly the TTL is not long; a gap one second longer is, and records its gap', () => {
    const history = { responses: [resp(T, 'a', 0, 0), resp(T + TTL, 'b', 0, 0), resp(T + 2 * TTL + 1000, 'c', 0, 0)], recount: false } as any
    const out = foldStatsEvents(INITIAL_STATS, history, {})
    expect(out.state.longCount).toBe(1)
    expect(out.state.longGaps).toEqual([TTL + 1000])
    expect(out.pauses).toEqual([{ atMs: T + 2 * TTL + 1000, gapMs: TTL + 1000 }])
  })

  test('the kept gaps are the last 100, and the count and the max are all-time', () => {
    // The first gap is the largest and the first to be dropped; the others are distinct, so a window or a first-100 cap shows.
    const responses = [resp(T, 'r0', 0, 0)]
    let at = T
    for (let i = 0; i < 102; i++) {
      at += i === 0 ? TTL + 500000 : TTL + 1000 + i
      responses.push(resp(at, `r${i + 1}`, 0, 0))
    }
    const out = foldStatsEvents(INITIAL_STATS, { responses, recount: false } as any, {})
    expect(out.state.longCount).toBe(102)
    expect(out.state.longGaps.length).toBe(100)
    expect(out.state.longGaps[0]).toBe(TTL + 1002)
    expect(out.state.longGaps[99]).toBe(TTL + 1101)
    // The 102nd fold runs after the first gap was evicted: a window's max would be the 100th gap, not the evicted first.
    expect(out.state.maxMs).toBe(TTL + 500000)
  })
})


// The pieces of the rundown's lines: each label is its line's first piece, drawn dim, and the rest is one untoned piece. A line with no label is plain text:
// the tails that name which wasted pauses were the most, and the lapse-miss note. The text of each line is pinned above; these pin the pieces, read raw.
describe('the labels of the rundown: each is the first, dim piece of its line', () => {
  test('session: opens the session line, and the tally form puts the colon after the word it is given', () => {
    const t: TallyState = { pause: { pings: 2, spend: r(30000) }, session: { pings: 3, spend: r(60000) }, raisedMs: 16000, epoch: 0 }
    expect(sessionLineRaw(t, TOKENS)).toEqual(pieces('session:', ' 3 refreshes · ~60k read'))
    expect(rundownRaw(t, INITIAL_STATS, TOKENS).keepalive.slice(0, 2)).toEqual([pieces('pause:', ' 2 refreshes · ~30k read'), pieces('session:', ' 3 refreshes · ~60k read')])
    expect(sessionLineRaw(tally(0, 0), TOKENS)).toBe('')
  })

  test('the lead-raised note after the tallies is plain text', () => {
    const t: TallyState = { pause: { pings: 2, spend: r(30000) }, session: { pings: 3, spend: r(60000) }, raisedMs: 16000, epoch: 0 }
    expect(rundownRaw(t, INITIAL_STATS, TOKENS).keepalive.at(-1)).toBe('lead raised to 16s (slow refresh)')
  })

  test('the session line\'s fallback is the same label with no refreshes yet, and each call hands out its own pieces', () => {
    expect(noRefreshesLine()).toEqual(pieces('session:', ' no refreshes yet'))
    const first = noRefreshesLine() as { text: string }[]
    first[0]!.text = 'changed'
    first.pop()
    expect(noRefreshesLine()).toEqual(pieces('session:', ' no refreshes yet'))
  })

  test('earlier: opens the line of each kind of earlier pause, in dollars and in tokens', () => {
    const { keepalive } = rundownRaw(tally(0, 0), {
      ...INITIAL_STATS,
      saved: { count: 1, spend: r(1000), avoided: w(41008) },
      ranOut: { count: 2, spend: r(2000) },
      notNeeded: { count: 1, spend: r(1000) },
    }, TOKENS)
    expect(keepalive.slice(0, 3)).toEqual([
      pieces('earlier:', ' 1 saved · refreshes ~1k read · 1 write avoided ~41k written'),
      pieces('earlier:', ' 2 wasted, ran out · refreshes ~2k read'),
      pieces('earlier:', ' 1 wasted, not needed · refreshes ~1k read'),
    ])
    const pending = { spend: { ...NO_SPEND, read: 38000, usd: 0.0076 }, touchMs: T, ttlMs: TTL, promptMs: T + 400000 }
    const out = foldStatsEvents({ ...INITIAL_STATS, pending }, history([opus(T + 401000, 'm1', 39992, 0)]), OPUS).state
    expect(rundownRaw(ZERO_TALLY_TALLY, out, DOLLARS).keepalive).toEqual([pieces('earlier:', ' 1 saved · refreshes $0.008 · 1 write avoided $0.20 · net $0.19 saved')])
  })

  test('long pauses: opens the long pauses line, and the tails after it are plain text', () => {
    const s = { ...INITIAL_STATS, lastTtlMs: TTL, longCount: 2, maxMs: 10 * MIN, longGaps: [6 * MIN, 10 * MIN], overlap: 1, ranOut: { count: 2, spend: r(2000) }, notNeeded: { count: 1, spend: r(1000) } }
    const { keepalive } = rundownRaw(tally(0, 0), s, TOKENS)
    expect(keepalive.filter((line) => typeof line !== 'string')).toEqual([
      pieces('earlier:', ' 2 wasted, ran out · refreshes ~2k read'),
      pieces('earlier:', ' 1 wasted, not needed · refreshes ~1k read'),
      pieces('long pauses:', ' 2 · p90 10:00 · mean 8:00 · max 10:00'),
    ])
    expect(keepalive.filter((line) => typeof line === 'string')).toEqual([
      '1 lapse miss = a ran-out pause (one event, in both)',
      'most wasted pauses ran out: pauses outlast refreshes',
    ])
  })

  test('misses: opens the misses line of the Advice section, in dollars and in tokens', () => {
    const out = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), opus(T + 6 * MIN, 'm2', 0, 20000)]), OPUS).state
    expect(rundownRaw(ZERO_TALLY_TALLY, out, DOLLARS).advice).toEqual([pieces('misses:', ' 1 (lapse 1 $0.10) · $0.10 rewritten')])
    expect(rundownRaw(ZERO_TALLY_TALLY, out, TOKENS).advice).toEqual([pieces('misses:', ' 1 (lapse 1 ~20k tokens) · ~20k tokens rewritten')])
  })

  test('last reply: and cache use: open the This session rows, in dollars and in tokens, and a missed newest reply keeps its label', () => {
    expect(rundownRaw(ZERO_TALLY_TALLY, SESSION_USE, DOLLARS).use).toEqual([
      pieces('last reply:', ' 96% from cache · ~20k written · ~10k uncached'),
      pieces('cache use:', ' 92% from cache · $1.20 (read $0.40 · written $0.70 · uncached $0.10)'),
    ])
    expect(rundownRaw(ZERO_TALLY_TALLY, SESSION_USE, TOKENS).use).toEqual([
      pieces('last reply:', ' 96% from cache · ~20k written · ~10k uncached'),
      pieces('cache use:', ' 92% from cache · ~2000k read · ~140k written · ~25k uncached'),
    ])
    const missed = foldStatsEvents(INITIAL_STATS, history([opus(T, 'm1', 0, 50000), opus(T + 6 * MIN, 'm2', 0, 20000)]), OPUS).state
    expect(rundownRaw(ZERO_TALLY_TALLY, missed, DOLLARS).use[0]).toEqual(pieces('last reply:', ' miss, lapse · 0% from cache · ~20k written · $0.10 · <1k uncached'))
  })
})
