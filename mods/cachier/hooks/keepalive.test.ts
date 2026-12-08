import { describe, expect, test } from 'claude-code/testing'
import type { CacheView, ColdMark, KeepaliveState, RestFact, Spend } from '../types'
import {
  armedOf,
  autoLine,
  autoNotice,
  autoOff,
  autoOn,
  autoRow,
  costOf as costRaw,
  costText as costTextWith,
  forkSpend,
  defaultsOf,
  failureOf,
  enable,
  enabledStop,
  enableText as enableTextWith,
  gapOpen,
  INITIAL,
  isUserPrompt,
  lapsedReason,
  raisedLeadOf,
  raiseNote,
  countPing,
  INITIAL_TALLY,
  pastHalfTtl,
  pastHalfTtlStop,
  ZERO_TALLY,
  restartPause,
  off,
  pingLine,
  plannedOf,
  pressOf,
  promptDropped,
  promptSubmitted,
  rearm,
  reasonOf,
  refused,
  reset,
  restored,
  retriedOf,
  step as stepRaw,
  stopFor,
  takenOver,
  turnBegun,
  turnEnded,
  underAuto,
  offerOf as offerRaw,
  pressOfferOf as pressOfferRaw,
  type Figure,
  type Step,
  coldBegun,
  coldLanded,
  modeOf,
  recount,
} from './keepalive'
import type { Comparison } from './advice'
import { CAUSE_WORDS, expiredAt } from './countdown'
import { pieces } from './fixture'
import { plainOf, wrapLine } from './sections'
import { sessionLineOf } from './stats'
import { PRICES, TOKENS, type Money } from './prices'
import { rebuildSpendOf } from './verdict'
import { refreshIntervalMs } from './setup'

const T = 1_000_000
// A step's and a figure's lines as the tests below read them: each line's text, a labelled line being its pieces joined. The pieces have their own tests at the end.
const readStep = (s: Step) => ({ ...s, lines: s.lines.map(plainOf) })
const readFigure = (f: Figure | null) => (f === null ? null : { ...f, lines: f.lines.map(plainOf) })
// The rest fact and the cause of the reset mark standing are the step's last inputs: a test that names none runs with none.
const NO_REST: RestFact = { kind: 'none', canAct: false }
type Cause = ColdMark['reason'] | null
const stepWith = (k: KeepaliveState, view: CacheView, live: number | null, gap: boolean, now: number, money: Money, rebuild: Spend | null, rest: RestFact = NO_REST, cause: Cause = null) =>
  readStep(stepRaw(k, view, live, gap, now, money, rebuild, rest, cause))
const costWith = (...args: Parameters<typeof costRaw>) => readFigure(costRaw(...args))
const offerWith = (...args: Parameters<typeof offerRaw>) => readFigure(offerRaw(...args))
const pressOfferWith = (...args: Parameters<typeof pressOfferRaw>) => readFigure(pressOfferRaw(...args))
// The figures each surface wraps: the Keepalive section's rows, and the sentences `/cachier keepalive on` answers with.
const CACHED = '~33k cached'
const WRITTEN = '~33k written'
const F = `refresh ${CACHED} · every 4 min`
const REREAD = `refresh ${CACHED}`
const REBUILD = `if cold: rebuild ${WRITTEN}`
// The wording an expired cache keeps.
const EXPIRED_F = 'next refresh ~33k read · every 4 min'
const EXPIRED_REREAD = `refresh ${CACHED}`
const INTERVAL = 'every 4 min'
const RESUMES = ' · resumes on next prompt'
const ANSWER_WARM = `A refresh reads the warm cache: ${CACHED}`
const ANSWER_REBUILD = `if it goes cold, your next prompt rebuilds it: ${WRITTEN}`
const known = { kind: 'known' as const, touchMs: T, ttlMs: 300000, ttlLabel: '5m' as const, promptTokens: 32884, outputTokens: 0, model: 'claude-opus-5-5', speed: 'standard' }
// The tests below word their figures in tokens, as a session with no price list does; the dollar wording has its own tests.
const rebuildOf = (v: CacheView, money: Money) => (v.kind === 'known' ? rebuildSpendOf(v, money) : null)
const step = (k: KeepaliveState, v: CacheView, live: number | null, gap: boolean, now: number, rest: RestFact = NO_REST, cause: Cause = null) =>
  stepWith(k, v, live, gap, now, TOKENS, rebuildOf(v, TOKENS), rest, cause)
const pairOf = (v: CacheView, money: Money, warm = true) => ({ warm, rebuild: rebuildOf(v, money) })
const costOf = (k: KeepaliveState, v: CacheView, warm = true) => costWith(k, v, TOKENS, pairOf(v, TOKENS, warm))
const costText = (v: typeof known, lead: number, count: number) => costTextWith(v, lead, refreshIntervalMs(lead, v.ttlMs)!, count, TOKENS, pairOf(v, TOKENS))
const enableText = (v: CacheView, lead: number, count: number, stop: string | null, warm = true, cause: Cause = null) =>
  enableTextWith(v, lead, count, stop, TOKENS, pairOf(v, TOKENS, warm), cause)
// Opus 5.5 rates per token: input $4, 5 m write $5, 1 h write $8, read $0.20 per million.
const OPUS = PRICES
const DOLLARS: Money = { unit: 'dollars', list: OPUS, model: 'claude-opus-5-5', speed: 'standard', ttl: '5m' }
const on = (leadMs: number, count: number, extra: Partial<KeepaliveState> = {}): KeepaliveState => ({
  ...INITIAL,
  config: { leadMs, count },
  remaining: count,
  runCount: count,
  ...extra,
})
const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

describe('the idle gap and turn bookkeeping', () => {
  test('the gap is a boolean: open at rest, closed by a turn starting or a prompt entering, reopened by a turn ending', () => {
    expect(gapOpen(INITIAL)).toBe(true)
    expect(gapOpen(turnBegun(INITIAL, 't1')!)).toBe(false)
    expect(gapOpen(turnEnded(turnBegun(INITIAL, 't1')!, 't1')!)).toBe(true)
    expect(gapOpen(promptSubmitted(INITIAL))).toBe(false)
  })

  test('a submitted prompt that is dropped reopens the gap, unless a turn is running', () => {
    expect(gapOpen(promptDropped(promptSubmitted(INITIAL)))).toBe(true)
    expect(gapOpen(promptDropped({ ...promptSubmitted(INITIAL), active: true }))).toBe(false)
  })

  test('a session reset starts a new pause epoch, so a fork sent in the old session counts into no pause of the new one', () => {
    expect(reset(on(60000, 2, { pauseEpoch: 4 })).pauseEpoch).toBe(5)
  })

  test('a reset is off, and moves neither the generation nor the sequence backwards', () => {
    expect(reset(on(60000, 2, { seq: 5, generation: 9 }))).toMatchObject({ config: null, seq: 5, generation: 10 })
  })

  test('a turn end for a turn already ended changes nothing', () => {
    const done = turnEnded(turnBegun(INITIAL, 't1')!, 't1')!
    expect(turnEnded(done, 't1')).toBeUndefined()
  })

  test('a cold mark is pending from its start until it lands, and each step moves the generation', () => {
    const begun = coldBegun(INITIAL)
    expect(begun).toMatchObject({ coldPending: true, generation: INITIAL.generation + 1 })
    expect(coldLanded(begun)).toMatchObject({ coldPending: false, generation: INITIAL.generation + 2 })
    expect(step(on(60000, 2, { coldPending: true }), known, null, true, T + 240000)).toMatchObject({ heading: 'paused', why: 'recording cache reset' })
  })

  test('off keeps the turn bookkeeping, drops the config, and bumps the generation', () => {
    const k = off({ ...on(60000, 2), active: true, lastTurn: 't9', seq: 4, generation: 7 })
    expect(k).toMatchObject({ config: null, remaining: 0, active: true, lastTurn: 't9', seq: 4, generation: 8 })
  })
})

describe('step', () => {
  test('off schedules nothing, reads off on the heading, and has no reason, no line and no last-refresh line', () => {
    expect(step(INITIAL, known, null, true, T + 240000)).toEqual({ kind: 'wait', heading: 'off', why: null, lines: [] })
    expect(step({ ...INITIAL, last: { read: 1, write: 2 } }, known, null, true, T)).toEqual({ kind: 'wait', heading: 'off', why: null, lines: [] })
  })

  test('with no known TTL there is nothing to count from, so nothing is scheduled, whatever the time', () => {
    for (const view of [{ kind: 'unread' }, { kind: 'ttl-unknown' }] as const) {
      expect(step(on(60000, 2), view, null, true, T + 999999999)).toEqual({
        kind: 'wait',
        heading: 'on, no count',
        why: null,
        lines: ['no live cache · nothing scheduled'],
      })
    }
    expect(step(on(60000, 2), { kind: 'no-cache' }, null, true, T + 999999999)).toEqual({
      kind: 'wait',
      heading: 'on, no count',
      why: null,
      lines: ['no live cache · nothing scheduled · cache from next reply'],
    })
  })

  test('a lead at the TTL pauses keepalive and says why, and so does a lead above it', () => {
    expect(step(on(300000, 2), known, null, true, T)).toEqual({
      kind: 'wait',
      heading: 'paused',
      why: 'lead 300s ≥ 300s TTL · sends nothing',
      lines: [REBUILD],
    })
    expect(step(on(400000, 2), known, null, true, T)).toMatchObject({ heading: 'paused', why: 'lead 400s ≥ 300s TTL · sends nothing', lines: [REBUILD] })
  })

  test('a due refresh is sent with no record of a cost shown: nothing holds it back once the lead has begun', () => {
    expect(step(on(60000, 2), known, null, true, T + 240000)).toEqual({ kind: 'ping', heading: 'on, refreshing', why: null, lines: [F, REBUILD] })
  })

  test('a ping is due the lead before the TTL after the last touch, and not before', () => {
    expect(step(on(60000, 2), known, null, true, T + 100000)).toEqual({ kind: 'wait', heading: 'on, refreshing', why: null, lines: [F, REBUILD, 'next in 2:20 · 2 left'] })
    expect(step(on(60000, 2), known, null, true, T + 239999)).toEqual({ kind: 'wait', heading: 'on, refreshing', why: null, lines: [F, REBUILD, 'next in 0:01 · 2 left'] })
    expect(step(on(60000, 2), known, null, true, T + 240000)).toEqual({ kind: 'ping', heading: 'on, refreshing', why: null, lines: [F, REBUILD] })
  })

  test('a due ping waits for the idle gap; outside it no fork is started', () => {
    expect(step(on(60000, 2), known, null, false, T + 240000)).toEqual({
      kind: 'wait',
      heading: 'on, refreshing',
      why: null,
      lines: [F, REBUILD, 'refresh due · waits for turn end'],
    })
  })

  test('at or past the TTL the cache has lapsed: keepalive is armed with expired and never pings', () => {
    expect(step(on(60000, 2), known, null, true, T + 300000)).toEqual({
      kind: 'stop',
      reason: 'cache expired',
      heading: 'paused',
      why: `cache expired${RESUMES}`,
      lines: [EXPIRED_REREAD, INTERVAL],
    })
  })

  test('when the count is used up, pings stop', () => {
    expect(step(on(60000, 2, { remaining: 0 }), known, null, true, T + 240000)).toEqual({
      kind: 'stop',
      reason: 'count used',
      heading: 'paused',
      why: `count used${RESUMES}`,
      lines: [REREAD, INTERVAL, REBUILD],
    })
  })

  test('a stopped keepalive shows its reason and never pings until a prompt re-arms it', () => {
    const stopped = on(60000, 2, { stop: 'nothing to fork yet' })
    expect(step(stopped, known, null, true, T + 240000)).toEqual({
      kind: 'wait',
      heading: 'stopped',
      why: 'nothing to fork yet · restarts on next prompt',
      lines: [F, REBUILD],
    })
  })

  test('a learned count of none reads paused, with the running figure and the reason beneath it', () => {
    expect(step({ ...on(60000, 2), runCount: 0, remaining: 0 }, known, null, true, T + 100000)).toEqual({
      kind: 'wait',
      heading: 'paused',
      why: `0 refreshes this pause (learned: pauses rarely outlast TTL)${RESUMES}`,
      lines: [F, REBUILD],
    })
  })

  test('a live request start later than the transcript touch moves the due time; an earlier one does not', () => {
    expect(step(on(60000, 2), known, T + 100000, true, T + 240000).lines).toEqual([F, REBUILD, 'next in 1:40 · 2 left'])
    expect(step(on(60000, 2), known, T - 50000, true, T + 240000).kind).toBe('ping')
  })

  test('while keepalive runs, its figures follow the cost as it changes, and a stop names what a refresh reads', () => {
    const k = on(60000, 2)
    const grown = { ...known, promptTokens: 40000 }
    expect(step(k, grown, null, true, T + 100000).lines[0]).toBe('refresh ~40k cached · every 4 min')
    expect(step({ ...k, stop: 'count used' }, known, null, true, T).lines).toEqual([REREAD, INTERVAL, REBUILD])
    expect(step(k, { kind: 'no-cache' }, null, true, T).lines).toEqual(['no live cache · nothing scheduled · cache from next reply'])
  })

  test('the last ping is its own line after the figures, so a live session can check the served threshold', () => {
    const k = { ...on(60000, 2), last: { read: 14361, write: 18523 } }
    expect(step(k, known, null, true, T + 100000).lines).toEqual([F, REBUILD, 'next in 2:20 · 2 left', 'last refresh: 14361 read · 18523 written'])
  })

  test('a stopped keepalive still names the last ping', () => {
    const k = { ...on(60000, 2, { stop: 'count used' }), last: { read: 0, write: 18000 } }
    expect(step(k, known, null, true, T)).toMatchObject({ why: `count used${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD, 'last refresh: 0 read · 18000 written'] })
  })

  // One row per branch of step, in its order: the heading word, the reason line and the lines, each branch with a last refresh sent.
  describe('the twelve branches, each with the heading word, the reason line and the lines it gives', () => {
    const last = { read: 14361, write: 18523 }
    const LAST = 'last refresh: 14361 read · 18523 written'
    const run = (extra: Partial<KeepaliveState>, view: CacheView, gap: boolean, now: number, lead = 60000) =>
      step({ ...on(lead, 2, extra), last }, view, null, gap, now)
    const rows: [string, ReturnType<typeof step>, ReturnType<typeof step>][] = [
      ['off', step({ ...INITIAL, last }, known, null, true, T), { kind: 'wait', heading: 'off', why: null, lines: [] }],
      [
        'a recorded stop by design',
        run({ stop: 'count used' }, known, true, T),
        { kind: 'wait', heading: 'paused', why: `count used${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD, LAST] },
      ],
      [
        'a recorded failure',
        run({ stop: 'API error 529 (overloaded)' }, known, true, T),
        { kind: 'wait', heading: 'stopped', why: 'API error 529 (overloaded) · restarts on next prompt', lines: [F, REBUILD, LAST] },
      ],
      [
        'a cold mark being written',
        run({ coldPending: true }, known, true, T + 100000),
        { kind: 'wait', heading: 'paused', why: 'recording cache reset', lines: [F, REBUILD, LAST] },
      ],
      [
        'a lead at or above the TTL',
        run({}, known, true, T, 300000),
        { kind: 'wait', heading: 'paused', why: 'lead 300s ≥ 300s TTL · sends nothing', lines: [REBUILD, LAST] },
      ],
      [
        'no live cache',
        run({}, { kind: 'no-cache' }, true, T),
        { kind: 'wait', heading: 'on, no count', why: null, lines: ['no live cache · nothing scheduled · cache from next reply', LAST] },
      ],
      [
        'the cache expired',
        run({}, known, true, T + 300000),
        { kind: 'stop', reason: 'cache expired', heading: 'paused', why: `cache expired${RESUMES}`, lines: [EXPIRED_REREAD, INTERVAL, LAST] },
      ],
      [
        'a learned count of none',
        run({ runCount: 0, remaining: 0 }, known, true, T + 100000),
        { kind: 'wait', heading: 'paused', why: `0 refreshes this pause (learned: pauses rarely outlast TTL)${RESUMES}`, lines: [F, REBUILD, LAST] },
      ],
      [
        'the count used',
        run({ remaining: 0 }, known, true, T + 240000),
        { kind: 'stop', reason: 'count used', heading: 'paused', why: `count used${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD, LAST] },
      ],
      [
        'a refresh scheduled',
        run({}, known, true, T + 100000),
        { kind: 'wait', heading: 'on, refreshing', why: null, lines: [F, REBUILD, 'next in 2:20 · 2 left', LAST] },
      ],
      [
        'a refresh due',
        run({}, known, false, T + 240000),
        { kind: 'wait', heading: 'on, refreshing', why: null, lines: [F, REBUILD, 'refresh due · waits for turn end', LAST] },
      ],
      ['a refresh sent now', run({}, known, true, T + 240000), { kind: 'ping', heading: 'on, refreshing', why: null, lines: [F, REBUILD, LAST] }],
    ]
    for (const [name, got, want] of rows) {
      test(name, () => expect(got).toEqual(want))
    }

    test('no line of any branch begins with a state word, alone or after keepalive', () => {
      for (const [, got] of rows) {
        for (const line of [...(got.why === null ? [] : [got.why]), ...got.lines]) {
          expect(line).not.toMatch(/^(keepalive |)(off|on|refreshing|paused|stopped|no count)\b/)
        }
      }
    })
  })
})

// A reset mark leaves keepalive no cache to count from: it is handed a no-cache view, and the mark's cause reaches the judge as an input, since the judge is pure and reads no state. The
// no-count verdict then says what reset the cache and when keepalive resumes, on the reason line beneath the unchanged heading. Each cause's word is countdown.ts's; the sentence round it is the judge's.
describe('a reset mark over no cache: the no-count verdict says what reset the cache and when keepalive resumes', () => {
  const NO_CACHE: CacheView = { kind: 'no-cache' }
  const FIGURE = 'no live cache · nothing scheduled · cache from next reply'
  const RESETS: [ColdMark['reason'], string][] = [
    ['model switch', 'reset by model switch'],
    ['compaction', 'reset by compaction'],
    ['cleared', 'cleared by /clear'],
  ]

  test('each cause is named on the reason line, beneath the heading, the kind and the figure row of the verdict with no mark', () => {
    const unmarked = step(on(60000, 2), NO_CACHE, null, true, T)
    expect(unmarked).toEqual({ kind: 'wait', heading: 'on, no count', why: null, lines: [FIGURE] })
    for (const [cause, reset] of RESETS) {
      expect(step(on(60000, 2), NO_CACHE, null, true, T, NO_REST, cause)).toEqual({ ...unmarked, why: `${reset} · resumes on next reply` })
    }
  })

  test('the cause is the word countdown.ts gives it, so a cause reworded there is reworded here', () => {
    for (const [cause] of RESETS) expect(step(on(60000, 2), NO_CACHE, null, true, T, NO_REST, cause).why).toContain(CAUSE_WORDS[cause])
  })

  test('the reason holds whatever the time, the gap or the lead, since there is nothing to count from', () => {
    for (const [cause, reset] of RESETS) {
      for (const [gap, now, lead] of [[true, T + 999999999, 60000], [false, T, 60000], [true, T, 300000]] as const) {
        expect(step(on(lead, 2), NO_CACHE, null, gap, now, NO_REST, cause)).toEqual({
          kind: 'wait',
          heading: 'on, no count',
          why: `${reset} · resumes on next reply`,
          lines: [FIGURE],
        })
      }
    }
  })

  test('the reason is one row of the status answer, and begins with no state word, as no reason does', () => {
    for (const [cause] of RESETS) {
      const why = step(on(60000, 2), NO_CACHE, null, true, T, NO_REST, cause).why!
      expect(why).not.toMatch(/^(keepalive |)(off|on|refreshing|paused|stopped|no count)\b/)
      expect(wrapLine(why)).toHaveLength(1)
    }
  })

  test('a recorded stop keeps its own reason, whether or not a mark stands', () => {
    for (const stop of ['count used', 'cache expired', 'overnight', 'API error 529 (overloaded)']) {
      const stopped = on(60000, 2, { stop })
      const unmarked = step(stopped, NO_CACHE, null, true, T)
      expect(unmarked.why).toContain(stop)
      for (const [cause] of RESETS) expect(step(stopped, NO_CACHE, null, true, T, NO_REST, cause)).toEqual(unmarked)
    }
  })

  test('a held rest stops keepalive with its own reason, whether or not a mark stands', () => {
    const held: RestFact = { kind: 'held', canAct: true }
    const unmarked = step(on(60000, 2), NO_CACHE, null, true, T, held)
    expect(unmarked).toMatchObject({ kind: 'stop', reason: 'overnight', why: `overnight${RESUMES}` })
    for (const [cause] of RESETS) expect(step(on(60000, 2), NO_CACHE, null, true, T, held, cause)).toEqual(unmarked)
  })

  test('keepalive off says nothing of a reset', () => {
    for (const [cause] of RESETS) expect(step(INITIAL, NO_CACHE, null, true, T, NO_REST, cause)).toEqual({ kind: 'wait', heading: 'off', why: null, lines: [] })
  })

  test('while the mark\'s write is pending, the reset reason follows the pending one', () => {
    for (const [cause, reset] of RESETS) {
      expect(step(on(60000, 2, { coldPending: true }), NO_CACHE, null, true, T, NO_REST, cause)).toEqual({
        kind: 'wait',
        heading: 'paused',
        why: 'recording cache reset',
        lines: [`${reset} · resumes on next reply`, FIGURE],
      })
    }
  })
})

describe('enabledStop follows the cache\'s one expiry owner', () => {
  test('at a lead below the TTL it stops at exactly the expiry, and not one millisecond before, nor with a live start later than the reply\'s', () => {
    expect(enabledStop(known, 15000, null, T + 300000)).toBe('cache expired')
    expect(enabledStop(known, 15000, null, T + 299999)).toBeNull()
    expect(enabledStop(known, 15000, T + 5000, T + 300000)).toBeNull()
  })
  test('at a lead at or above the TTL it never stops, while the owner answers expired', () => {
    expect(expiredAt(known, null, T + 400000)).toBe(true)
    expect(enabledStop(known, 300000, null, T + 400000)).toBeNull()
  })
})

// While a cold mark's write is pending, the verdict is `paused` with the pending reason first, then the reason the settled verdict gives
// with no write pending when it has one, then its lines without the schedule line. Its kind is `wait`, so the tick sends nothing and records no stop.
describe('a pending cold-mark write keeps the lines the settled verdict gives, apart from its schedule line', () => {
  const last = { read: 14361, write: 18523 }
  const LAST = 'last refresh: 14361 read · 18523 written'
  const PENDING = 'recording cache reset'
  const run = (extra: Partial<KeepaliveState>, view: CacheView, gap: boolean, now: number, lead = 60000) =>
    step({ ...on(lead, 2, { coldPending: true, ...extra }), last }, view, null, gap, now)
  const rows: [string, ReturnType<typeof step>, ReturnType<typeof step>][] = [
    ['a refresh scheduled', run({}, known, true, T + 100000), { kind: 'wait', heading: 'paused', why: PENDING, lines: [F, REBUILD, LAST] }],
    ['a refresh due with the turn running', run({}, known, false, T + 240000), { kind: 'wait', heading: 'paused', why: PENDING, lines: [F, REBUILD, LAST] }],
    ['a refresh due with the gap open', run({}, known, true, T + 240000), { kind: 'wait', heading: 'paused', why: PENDING, lines: [F, REBUILD, LAST] }],
    [
      'a learned count of none',
      run({ runCount: 0, remaining: 0 }, known, true, T + 100000),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: [`0 refreshes this pause (learned: pauses rarely outlast TTL)${RESUMES}`, F, REBUILD, LAST] },
    ],
    [
      'a lead at or above the TTL',
      run({}, known, true, T, 300000),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: ['lead 300s ≥ 300s TTL · sends nothing', REBUILD, LAST] },
    ],
    [
      'an expired cache with its stop unrecorded',
      run({}, known, true, T + 300000),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: [`cache expired${RESUMES}`, EXPIRED_REREAD, INTERVAL, LAST] },
    ],
    [
      'a count used with its stop unrecorded',
      run({ remaining: 0 }, known, true, T + 240000),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: [`count used${RESUMES}`, REREAD, INTERVAL, REBUILD, LAST] },
    ],
    [
      'a counted view of no cache',
      run({}, { kind: 'no-cache' }, true, T),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: ['no live cache · nothing scheduled · cache from next reply', LAST] },
    ],
    [
      'a TTL-unknown view',
      run({}, { kind: 'ttl-unknown' }, true, T),
      { kind: 'wait', heading: 'paused', why: PENDING, lines: ['no live cache · nothing scheduled', LAST] },
    ],
  ]
  for (const [name, got, want] of rows) {
    test(name, () => expect(got).toEqual(want))
  }

  test('no line of the overlay is the schedule line, however the settled verdict reads', () => {
    for (const [, got] of rows) {
      for (const line of got.lines) expect(line).not.toMatch(/^(next in |refresh due · waits)/)
    }
    // The control: the settled verdict the overlay is laid over does draw the schedule row.
    expect(step({ ...on(60000, 2), last }, known, null, true, T + 100000).lines).toContain('next in 2:20 · 2 left')
  })

  test('with keepalive off or a stop held, a pending write leaves the verdict as it is', () => {
    const held = (extra: Partial<KeepaliveState>) => step({ ...on(60000, 2, extra), last }, known, null, true, T)
    expect(step({ ...INITIAL, coldPending: true, last }, known, null, true, T)).toEqual({ kind: 'wait', heading: 'off', why: null, lines: [] })
    for (const stop of ['count used', 'cache expired', 'API error 529 (overloaded)']) {
      expect(held({ stop, coldPending: true })).toEqual(held({ stop }))
    }
  })

  test('a recorded stop is held first: the pending write adds nothing to it', () => {
    expect(run({ stop: 'count used' }, known, true, T)).toEqual({ kind: 'wait', heading: 'paused', why: `count used${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD, LAST] })
  })
})

// A stop by design names how often a refresh would be sent wherever the figure of one refresh is given: the view known and the lead below
// its TTL. The twelve-branch rows above pin the unrecorded stops and a recorded count used.
describe('a stop by design names how often a refresh would be sent, wherever the lead is below the TTL', () => {
  const last = { read: 14361, write: 18523 }
  const LAST = 'last refresh: 14361 read · 18523 written'

  test('a recorded stop of the cache expired gives the figure, the interval row and the last refresh, as its unrecorded stop does', () => {
    expect(step({ ...on(60000, 2, { stop: 'cache expired' }), last }, known, null, true, T)).toEqual({
      kind: 'wait',
      heading: 'paused',
      why: `cache expired${RESUMES}`,
      lines: [REREAD, INTERVAL, REBUILD, LAST],
    })
  })

  test('recording a count-used stop changes neither the figure of what a refresh reads nor the interval row', () => {
    const unrecorded = step({ ...on(60000, 2, { remaining: 0 }), last }, known, null, true, T + 240000)
    expect(unrecorded.lines).toEqual([REREAD, INTERVAL, REBUILD, LAST])
    expect(step({ ...on(60000, 2, { remaining: 0, stop: 'count used' }), last }, known, null, true, T + 240000).lines).toEqual(unrecorded.lines)
  })

  test('a by-design stop with the lead at or above the TTL keeps the figure and gives no interval row, recorded or not', () => {
    for (const leadMs of [300000, 400000]) {
      for (const stop of ['count used', 'cache expired']) {
        expect(step(on(leadMs, 2, { stop }), known, null, true, T).lines).toEqual([REREAD, REBUILD])
      }
    }
  })

  test('a learned count of none whose cache expired gives the figure, the interval row and the last refresh, recorded or not', () => {
    const none = { ...on(60000, 2, { runCount: 0, remaining: 0 }), last }
    expect(step(none, known, null, true, T + 300000)).toEqual({
      kind: 'stop',
      reason: 'cache expired',
      heading: 'paused',
      why: `cache expired${RESUMES}`,
      lines: [EXPIRED_REREAD, INTERVAL, LAST],
    })
    expect(step({ ...none, stop: 'cache expired' }, known, null, true, T + 300000)).toEqual({
      kind: 'wait',
      heading: 'paused',
      why: `cache expired${RESUMES}`,
      lines: [EXPIRED_REREAD, INTERVAL, LAST],
    })
  })

  test('the interval row is the interval the figures line gives at the same lead', () => {
    expect(costOf(on(15000, 3), known)?.lines[1]).toBe('every 4:45')
    expect(step(on(15000, 3, { stop: 'count used' }), known, null, true, T).lines).toEqual([REREAD, 'every 4:45', REBUILD])
  })
})

// The rest fact is the step's last input. With keepalive on and no stop held, a due fact on a warm cache (a known view, not expired) with the main thread idle
// gives the `overnight` stop, and a held fact gives it whatever the cache. Every other state reads as it does with no fact.
describe('the overnight stop: the step\'s answer to a due or a held rest fact', () => {
  const DUE: RestFact = { kind: 'due', canAct: true }
  const HELD: RestFact = { kind: 'held', canAct: true }
  const NONE: RestFact = { kind: 'none', canAct: true }
  const OVERNIGHT = `overnight${RESUMES}`
  const WARM = T + 100000
  const stopped = { kind: 'stop', reason: 'overnight', heading: 'paused', why: OVERNIGHT } as const
  // A state, and what it is read on: the view, the live touch, whether the main thread is idle, and the time.
  type Case = [name: string, k: KeepaliveState, view: CacheView, live: number | null, gap: boolean, now: number]

  test('a due fact on a warm cache, with keepalive on, no stop held and the main thread idle, gives the stop, with the figures of any stop by design', () => {
    expect(step(on(60000, 2), known, null, true, WARM, DUE)).toEqual({ ...stopped, lines: [REREAD, INTERVAL, REBUILD] })
    // The figures are the count used's: only the reason and its line differ.
    const used = step(on(60000, 2, { remaining: 0 }), known, null, true, WARM)
    expect(used).toMatchObject({ kind: 'stop', reason: 'count used', lines: [REREAD, INTERVAL, REBUILD] })
  })

  test('the stop is given at the last instant the cache is warm, and the cache\'s own expiry is given at the next', () => {
    expect(step(on(60000, 2), known, null, true, T + 299999, DUE)).toMatchObject(stopped)
    expect(step(on(60000, 2), known, null, true, T + 300000, DUE)).toMatchObject({ kind: 'stop', reason: 'cache expired' })
  })

  test('a due fact gives the stop in place of a refresh that is due at the same moment, and no refresh is sent while the stop holds', () => {
    expect(step(on(60000, 2), known, null, true, T + 240000).kind).toBe('ping')
    expect(step(on(60000, 2), known, null, true, T + 240000, DUE)).toMatchObject(stopped)
    expect(step(on(60000, 2, { stop: 'overnight' }), known, null, true, T + 240000, DUE).kind).toBe('wait')
  })

  // Each is a state in which something other than the fact decides: with a due fact the step reads as it does with none.
  const decided: Case[] = [
    ['keepalive off', INITIAL, known, null, true, WARM],
    ['the cache expired', on(60000, 2), known, null, true, T + 300000],
    ['the refreshes used, not yet recorded', on(60000, 2, { remaining: 0 }), known, null, true, WARM],
    ['the refreshes used, recorded', on(60000, 2, { stop: 'count used' }), known, null, true, WARM],
    ['the cache expired, recorded', on(60000, 2, { stop: 'cache expired' }), known, null, true, WARM],
    ['a failure recorded', on(60000, 2, { stop: 'API error 529 (overloaded)' }), known, null, true, WARM],
    ['the overnight stop recorded', on(60000, 2, { stop: 'overnight' }), known, null, true, WARM],
    ['a learned count of none', on(60000, 2, { runCount: 0, remaining: 0 }), known, null, true, WARM],
    ['a lead at the TTL', on(300000, 2), known, null, true, WARM],
    ['a lead above the TTL', on(400000, 2), known, null, true, WARM],
    ['a view with no cache', on(60000, 2), { kind: 'no-cache' }, null, true, WARM],
    ['a view with no known TTL', on(60000, 2), { kind: 'ttl-unknown' }, null, true, WARM],
    ['a view not read', on(60000, 2), { kind: 'unread' }, null, true, WARM],
    ['a turn running', on(60000, 2), known, null, false, WARM],
  ]

  // The states a held fact leaves as they are: keepalive off, and a stop already held.
  const HELD_OVER = ['keepalive off', 'the refreshes used, recorded', 'the cache expired, recorded', 'a failure recorded', 'the overnight stop recorded']

  test('with a due fact each state that something else decides reads as it does with none', () => {
    for (const [name, k, view, live, gap, now] of decided) {
      expect([name, step(k, view, live, gap, now, DUE)]).toEqual([name, step(k, view, live, gap, now, NO_REST)])
    }
  })

  test('with a fact that is none, the step is the one there was: no state gives the overnight stop', () => {
    const more: Case[] = [
      ['a refresh scheduled', on(60000, 2), known, null, true, WARM],
      ['a cold mark being written', on(60000, 2, { coldPending: true }), known, null, true, WARM],
    ]
    for (const [name, k, view, live, gap, now] of [...decided, ...more]) {
      for (const rest of [NO_REST, NONE]) {
        const verdict = step(k, view, live, gap, now, rest)
        expect([name, verdict.kind === 'stop' && verdict.reason === 'overnight']).toEqual([name, false])
      }
    }
  })

  test('the stop is only the overnight one when it is recorded: a due fact over a recorded stop adds no stop of its own', () => {
    for (const stop of ['count used', 'cache expired', 'overnight', 'API error 529 (overloaded)']) {
      expect(step(on(60000, 2, { stop }), known, null, true, WARM, DUE).kind).toBe('wait')
    }
  })

  test('a held fact gives the stop whatever the cache: expired, unread, with no cache, or with the refreshes used or never sent', () => {
    const everything = decided.filter(([name]) => !HELD_OVER.includes(name))
    expect(everything).toHaveLength(9)
    for (const [name, k, view, live, gap, now] of everything) {
      expect([name, step(k, view, live, gap, now, HELD)]).toMatchObject([name, stopped])
    }
    expect(step(on(60000, 2), known, null, true, WARM, HELD)).toEqual({ ...stopped, lines: [REREAD, INTERVAL, REBUILD] })
  })

  test('a held fact gives the stop with a turn running, on an expired cache, and with no cache, with the figures that state has', () => {
    expect(step(on(60000, 2), known, null, false, WARM, HELD)).toEqual({ ...stopped, lines: [REREAD, INTERVAL, REBUILD] })
    expect(step(on(60000, 2), known, null, true, T + 300000, HELD)).toEqual({ ...stopped, lines: [EXPIRED_REREAD, INTERVAL] })
    expect(step(on(60000, 2), { kind: 'no-cache' }, null, true, WARM, HELD)).toEqual({ ...stopped, lines: [] })
    expect(step(on(300000, 2), known, null, true, WARM, HELD)).toEqual({ ...stopped, lines: [REREAD, REBUILD] })
  })

  test('a held fact leaves keepalive off and a stop already held as they read with none', () => {
    for (const name of HELD_OVER) {
      const [, k, view, live, gap, now] = decided.find(([n]) => n === name)!
      expect([name, step(k, view, live, gap, now, HELD)]).toEqual([name, step(k, view, live, gap, now, NO_REST)])
    }
  })

  test('a pending cold-mark write holds a due or a held stop back: the verdict is a wait that names the stop beneath the pending reason', () => {
    const pending = on(60000, 2, { coldPending: true })
    for (const rest of [DUE, HELD]) {
      expect(step(pending, known, null, true, WARM, rest)).toEqual({
        kind: 'wait',
        heading: 'paused',
        why: 'recording cache reset',
        lines: [OVERNIGHT, REREAD, INTERVAL, REBUILD],
      })
    }
  })

  test('the recorded overnight stop reads paused by design, with the same figures as any other, whatever the fact', () => {
    const recorded = on(60000, 2, { stop: 'overnight' })
    for (const rest of [NO_REST, NONE, DUE, HELD]) {
      expect(step(recorded, known, null, true, WARM, rest)).toEqual({ kind: 'wait', heading: 'paused', why: OVERNIGHT, lines: [REREAD, INTERVAL, REBUILD] })
    }
    expect(step(recorded, known, null, true, T + 300000)).toMatchObject({ kind: 'wait', heading: 'paused', why: OVERNIGHT, lines: [REREAD, INTERVAL] })
    expect(armedOf(recorded)).toBe(true)
    expect(armedOf(on(60000, 2))).toBe(false)
  })

  test('the status line names no failure for it, and the pie\'s figure of the refresh is gone, as under any stop', () => {
    expect(failureOf(on(60000, 3, { stop: 'overnight' }), known)).toBeNull()
    expect(costOf(on(60000, 2, { stop: 'overnight' }), known)).toBeNull()
    expect(costOf(on(60000, 2), known)).not.toBeNull()
  })

  test('the toggle\'s text words the stop, should a run be enabled at it', () => {
    expect(enableText(known, 60000, 3, 'overnight')).toContain('Paused: your daily rest began; it resumes after your next prompt.')
  })

  test('the lines of the stop begin with no state word', () => {
    for (const verdict of [step(on(60000, 2), known, null, true, WARM, DUE), step(on(60000, 2, { stop: 'overnight' }), known, null, true, WARM)]) {
      for (const line of [...(verdict.why === null ? [] : [verdict.why]), ...verdict.lines]) expect(line).not.toMatch(/^(keepalive |)(off|on|refreshing|paused|stopped|no count)\b/)
    }
  })

  test('the raw lines of the stop are labelled as the same lines of any stop by design are', () => {
    const raw = stepRaw(on(60000, 2), known, null, true, WARM, TOKENS, rebuildOf(known, TOKENS), DUE, null)
    const used = stepRaw(on(60000, 2, { remaining: 0 }), known, null, true, WARM, TOKENS, rebuildOf(known, TOKENS), NO_REST, null)
    expect(raw.lines).toEqual(used.lines)
    expect(raw.lines).toEqual([pieces('refresh', ' ~33k cached'), 'every 4 min', pieces('if cold:', ' rebuild ~33k written')])
  })
})

describe('enable: a new run starts on, stopped only by its cache', () => {
  test('enabling with a known TTL starts the run with no stop', () => {
    expect(enable(INITIAL, 60000, 2, 2, known, null, T + 1000)).toMatchObject({ config: { leadMs: 60000, count: 2 }, stop: null })
  })

  test('enabling with the lead already begun starts the run with no stop, so its refresh is due at once', () => {
    const k = enable(INITIAL, 60000, 2, 2, known, null, T + 240000)
    expect(k.stop).toBeNull()
    expect(step(k, known, null, true, T + 240000).kind).toBe('ping')
  })

  test('enabling while the TTL is unknown or cold starts the run with no stop: it waits for a figure', () => {
    for (const view of [{ kind: 'no-cache' }, { kind: 'ttl-unknown' }, { kind: 'unread' }] as const) {
      expect(enable(INITIAL, 60000, 2, 2, view, null, T).stop).toBeNull()
    }
  })

  test('enabling with a cache already past its TTL leaves the run stopped: the cache expired', () => {
    expect(enable(INITIAL, 60000, 2, 2, known, null, T + 400000)).toMatchObject({ stop: 'cache expired' })
  })

  test('the cost line names the tokens each ping reads, how often, and that a first ping can write', () => {
    const text = costText(known, 60000, 3)
    expect(text).toContain(ANSWER_WARM)
    expect(text).toContain(ANSWER_REBUILD)
    expect(text).toContain('every 4 min')
    expect(text).toContain('5m TTL')
    expect(text).toContain("can also write that turn's new tokens")
    expect(text).toContain('write')
    expect(text).toContain('3 refreshes')
  })

  test('the toggle text shows the cost when it is known, a waiting message when not, and any stop reached', () => {
    expect(enableText(known, 60000, 3, null)).toContain('every 4 min')
    expect(enableText(known, 60000, 3, null)).toContain(ANSWER_WARM)
    expect(enableText(known, 60000, 3, null)).toContain(ANSWER_REBUILD)
    expect(enableText(known, 60000, 3, null).startsWith('keepalive on: lead 60 s, 3 refreshes.')).toBe(true)
    expect(enableText(known, 300000, 3, null)).toContain('Paused: lead 300s ≥ 300s TTL')
    expect(enableText({ kind: 'no-cache' }, 60000, 3, null)).toContain('nothing is scheduled until there is one')
    expect(enableText(known, 60000, 3, 'cache expired')).toContain('Paused: the cache expired; it resumes after your next prompt.')
  })

  test('the toggle text names a failure stop as given, and says the next prompt restarts it', () => {
    expect(enableText(known, 60000, 3, 'API error 529 (overloaded)')).toContain('Stopped: API error 529 (overloaded); your next prompt restarts it.')
  })

  test('with no cache and no mark the toggle text says there is no live cache yet; with a mark it says what reset the cache and that nothing is scheduled until the next reply writes a new one', () => {
    const none = enableText({ kind: 'no-cache' }, 60000, 3, null)
    expect(none).toBe('keepalive on: lead 60 s, 3 refreshes. No live cache to count from yet, so nothing is scheduled until there is one.')
    for (const [cause, reset] of [['model switch', 'reset by model switch'], ['compaction', 'reset by compaction'], ['cleared', 'cleared by /clear']] as const) {
      const text = enableText({ kind: 'no-cache' }, 60000, 3, null, true, cause)
      expect(text).toBe(`keepalive on: lead 60 s, 3 refreshes. The cache was ${reset}, so nothing is scheduled until the next reply writes a new one.`)
      expect(text).toContain(CAUSE_WORDS[cause])
    }
  })

  test('a user prompt refills the count and clears the stop; a prompt when off changes nothing', () => {
    expect(rearm(on(60000, 3, { remaining: 0, stop: 'count used' }), 3)).toMatchObject({ remaining: 3, runCount: 3, stop: null, pauseEpoch: 1 })
    // The count is the one the caller resolved for this run: a break-even count can differ from the last run's.
    expect(rearm(on(60000, 3, { remaining: 0 }), 24)).toMatchObject({ remaining: 24, runCount: 24 })
    expect(rearm(INITIAL, 0)).toEqual({ ...INITIAL, pauseEpoch: 1 })
  })
})

describe('isUserPrompt', () => {
  test('the user\'s own prompts re-arm: typed, or sent through the phone bridge', () => {
    expect(isUserPrompt({ kind: 'composer' })).toBe(true)
    expect(isUserPrompt({ kind: 'bridge' })).toBe(true)
  })

  test('a peer session, a schedule, a notification or a plugin does not re-arm', () => {
    for (const kind of ['peer', 'scheduled-trigger', 'task-notification', 'plugin', 'unclassified']) {
      expect(isUserPrompt({ kind })).toBe(false)
    }
  })
})

describe('reasonOf and stopFor: how a ping\'s outcome stops keepalive', () => {
  test('an answered fork that read the cache has no stop reason', () => {
    expect(reasonOf({ isAnswered: true, text: 'ok', usage: { ...zero, cache_read_input_tokens: 1 } })).toBeNull()
  })

  test('each way a fork fails names itself', () => {
    expect(reasonOf({ isAnswered: false, reason: 'nothing-to-fork' })).toBe('nothing to fork yet')
    expect(reasonOf({ isAnswered: false, reason: 'empty-reply', usage: zero })).toBe('empty reply')
    expect(reasonOf({ isAnswered: false, reason: 'aborted', usage: zero })).toBe('aborted')
    expect(reasonOf({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: zero } as any)).toBe('API error 529 (overloaded)')
    expect(reasonOf({ isAnswered: false, reason: 'api-error', status: null, error: 'unknown', usage: zero } as any)).toBe(
      'API error, no response (unknown)',
    )
  })

  test('a served answer within the lead stops nothing; an unserved one stops with its reason', () => {
    expect(stopFor({ isAnswered: true, text: 'ok', usage: { ...zero, cache_read_input_tokens: 14361 } })).toBeNull()
    expect(stopFor({ isAnswered: true, text: 'ok', usage: { ...zero, cache_creation_input_tokens: 18000 } })).toBe('reply not served from cache')
    expect(stopFor({ isAnswered: false, reason: 'empty-reply' } as any)).toBe('empty reply')
    expect(stopFor({ isAnswered: false, reason: 'empty-reply', usage: zero })).toBe('reply not served from cache')
    expect(stopFor({ isAnswered: false, reason: 'empty-reply', usage: { ...zero, cache_read_input_tokens: 336000 } })).toBeNull()
    expect(stopFor({ isAnswered: false, reason: 'aborted', usage: { ...zero, cache_read_input_tokens: 336000 } })).toBe('aborted')
  })

  test('a slow ping raises the lead to twice its round trip; a round trip at or under half the lead raises nothing', () => {
    expect(raisedLeadOf(15000, 7300)).toBe(15000)
    expect(raisedLeadOf(15000, 7500)).toBe(15000)
    expect(raisedLeadOf(15000, 8000)).toBe(16000)
  })

  test('a raise past half the TTL is one past it: exactly half is still raised, and the stop names the round trip and the lead it needs', () => {
    expect(pastHalfTtl(150000, 300000)).toBe(false)
    expect(pastHalfTtl(150001, 300000)).toBe(true)
    expect(pastHalfTtlStop(160000, 320000, 300000)).toBe('160.0s round trip needs 320s lead > ½ of 300s TTL')
    expect(pastHalfTtlStop(75001, 151000, 300000)).toBe('75.1s round trip needs 151s lead > ½ of 300s TTL')
  })

  test('a raised lead rounds up to whole seconds, so the pane and the debug log show a clean figure', () => {
    expect(raisedLeadOf(15000, 8010)).toBe(17000)
  })

  test('a count of 0 reads 0, under a thousand reads <1k, and the rest round to whole thousands', () => {
    expect(costOf(on(15000, 3), { ...known, promptTokens: 0 })?.label).toBe('keep warm 0 read/refresh · if cold 0 tokens rebuild')
    expect(costOf(on(15000, 3), { ...known, promptTokens: 999 })?.label).toBe('keep warm <1k read/refresh · if cold <1k tokens rebuild')
    expect(costOf(on(15000, 3), { ...known, promptTokens: 1000 })?.label).toBe('keep warm ~1k read/refresh · if cold ~1k tokens rebuild')
    expect(costOf(on(15000, 3), { ...known, promptTokens: 1500 })?.label).toBe('keep warm ~2k read/refresh · if cold ~2k tokens rebuild')
  })

  test('the lead is never lowered: a faster ping after a raise leaves it where it is', () => {
    expect(raisedLeadOf(16000, 2000)).toBe(16000)
    expect(raisedLeadOf(16000, 8000)).toBe(16000)
    expect(raisedLeadOf(18000, 7000)).toBe(18000)
  })

  test('a reply after the TTL lapses says so, and the details pane names a raised lead in seconds', () => {
    expect(lapsedReason(300000)).toBe('round trip over 300s TTL, no reply yet')
    expect(raiseNote(16000)).toBe('lead raised to 16s (slow refresh)')
  })
})

describe('retriedOf and refused: a refusal the engine calls a rate limit is retried until half the lead is left before the expiry', () => {
  // A refusal of the given kind at the given status, null for no response, as the engine reports an API error.
  const refusedWith = (error: string, status: number | null = 429): any => ({ isAnswered: false, reason: 'api-error', status, error, usage: zero })
  const LIMIT = "API error 429 (rate_limit), no retry before expiry"

  test('a rate limit is retried whatever its status, null included; no other kind of API error is', () => {
    expect(retriedOf(refusedWith('rate_limit'))).toBe(true)
    expect(retriedOf(refusedWith('rate_limit', null))).toBe(true)
    expect(retriedOf(refusedWith('overloaded', 529))).toBe(false)
    expect(retriedOf(refusedWith('server_error', null))).toBe(false)
    expect(retriedOf(refusedWith('unknown', 500))).toBe(false)
    expect(retriedOf({ isAnswered: false, reason: 'empty-reply', usage: zero })).toBe(false)
    expect(retriedOf({ isAnswered: true, text: 'ok', usage: { ...zero, cache_read_input_tokens: 1 } })).toBe(false)
  })

  test('a refusal whose reply and one tick leave half the lead before the expiry is retried: the count is given back and no stop is written', () => {
    const k = on(15000, 3, { remaining: 2, last: { read: 18551, write: 0 } })
    expect(refused(k, 15000, 'API error 429 (rate_limit)', 286500, 300000, 1000)).toEqual({ state: { ...k, remaining: 3 }, retry: 'allowed' })
  })

  test('the allowance is exact at half the lead: a reply and tick that leave exactly half the lead allow a retry, one millisecond more does not', () => {
    const k = on(15000, 3, { remaining: 2 })
    expect(refused(k, 15000, 'API error 429 (rate_limit)', 291500, 300000, 1000).retry).toBe('allowed')
    expect(refused(k, 15000, 'API error 429 (rate_limit)', 291501, 300000, 1000).retry).toBe('none')
  })

  test('a refusal with less than half the lead left, or with no expiry to give, ends the run with its reason and the window\'s end', () => {
    const k = on(15000, 3, { remaining: 2 })
    expect(refused(k, 15000, 'API error 429 (rate_limit)', 292000, 300000, 1000)).toEqual({ state: { ...k, remaining: 3, stop: LIMIT }, retry: 'none' })
    expect(refused(k, 15000, 'API error 429 (rate_limit)', 286500, null, 1000)).toEqual({ state: { ...k, remaining: 3, stop: LIMIT }, retry: 'none' })
    expect(refused(k, 15000, 'API error, no response (rate_limit)', 292000, 300000, 1000).state.stop).toBe(
      "API error, no response (rate_limit), no retry before expiry",
    )
  })

  test('a ping line\'s retry field says whether a rate-limited refusal let a retry through or wrote the ending stop, and is null on every other line', () => {
    const line = (retry: 'allowed' | 'none' | null) =>
      pingLine({ decidedMs: 0, seq: 1, generation: 1, leadMs: 15000, ttlMs: 300000, roundTripMs: 1500, usage: null, outcome: 'API error 429 (rate_limit)', stale: false, retry })
    expect(line('allowed').retry).toBe('allowed')
    expect(line('none').retry).toBe('none')
    expect(line(null).retry).toBeNull()
  })
})

describe('the debug lines and the tallies', () => {
  test('a ping line carries time, lead, TTL, generation, round trip, usage, and outcome', () => {
    const r = pingLine({
      decidedMs: Date.parse('2026-10-18T10:00:00.000Z'),
      seq: 2,
      generation: 5,
      leadMs: 60000,
      ttlMs: 300000,
      roundTripMs: 1900,
      usage: { ...zero, input_tokens: 8, output_tokens: 18, cache_read_input_tokens: 14361, cache_creation_input_tokens: 18523 },
      outcome: 'answered',
      stale: false,
      retry: null,
    })
    expect(r).toEqual({
      time: '2026-10-18T10:00:00.000Z',
      seq: 2,
      generation: 5,
      lead_s: 60,
      ttl_s: 300,
      round_trip_ms: 1900,
      usage: { read: 14361, write: 18523, input: 8, output: 18 },
      outcome: 'answered',
      stale: false,
      retry: null,
    })
  })

  test('a ping with no usage logs null usage, and a stale one is marked', () => {
    const r = pingLine({ decidedMs: 0, seq: 1, generation: 1, leadMs: 1000, ttlMs: 300000, roundTripMs: 5, usage: null, outcome: 'aborted', stale: true, retry: null })
    expect(r.usage).toBeNull()
    expect(r.stale).toBe(true)
  })

  // A fork's usage as the spend it adds, priced at Opus 5.5.
  const spent = (read: number, write = 0, ttl: '5m' | '1h' = '5m') =>
    forkSpend({ ...zero, cache_read_input_tokens: read, cache_creation_input_tokens: write }, { ...known, ttlLabel: ttl }, DOLLARS)
  const kinds = (t: { pings: number; spend: { read: number; write5m: number; write1h: number } }) => [t.pings, t.spend.read, t.spend.write5m, t.spend.write1h]

  test('every fork counts into both tallies by what it read and wrote, kept apart; one with no usage adds a ping and no tokens', () => {
    const once = countPing(INITIAL_TALLY, spent(14361, 18523), null, { late: false, pauseEpoch: 0 })
    expect(kinds(once.pause)).toEqual([1, 14361, 18523, 0])
    expect(kinds(once.session)).toEqual([1, 14361, 18523, 0])
    const twice = countPing(once, null, null, { late: false, pauseEpoch: 0 })
    expect(kinds(twice.session)).toEqual([2, 14361, 18523, 0])
  })

  test("a fork's write is priced at the TTL of the cache it was sent on, and its read at the cache read rate", () => {
    const usd = (s: { usd: number | null }) => (s.usd === null ? null : Math.round(s.usd * 1e9) / 1e9)
    expect(usd(spent(1_000_000))).toBe(0.2)
    expect(usd(spent(0, 1_000_000))).toBe(5)
    expect(spent(0, 1_000_000, '1h')).toMatchObject({ write5m: 0, write1h: 1_000_000 })
    expect(usd(spent(0, 1_000_000, '1h'))).toBe(8)
  })

  test('a fork that outlives the TTL counts once: its late reply adds its tokens and no ping', () => {
    const late = countPing(INITIAL_TALLY, spent(1000), null, { late: true, pauseEpoch: 0 })
    expect(kinds(late.session)).toEqual([0, 1000, 0, 0])
    expect(kinds(late.pause)).toEqual([0, 1000, 0, 0])
  })

  test('a fork sent before a prompt started a new pause adds to the session but not to that pause', () => {
    const counted = countPing(restartPause(INITIAL_TALLY, 1), spent(1000), null, { late: false, pauseEpoch: 0 })
    expect(counted.pause).toEqual(ZERO_TALLY)
    expect(kinds(counted.session)).toEqual([1, 1000, 0, 0])
  })

  test('a user prompt clears the pause and keeps the session; a raise is kept as the session raised lead', () => {
    const counted = countPing(INITIAL_TALLY, spent(1000), 16000, { late: false, pauseEpoch: 0 })
    expect(counted.raisedMs).toBe(16000)
    expect(restartPause(counted, 1)).toMatchObject({ pause: ZERO_TALLY, session: { pings: 1, spend: { read: 1000 } }, raisedMs: 16000 })
  })

  test('the details pane names this session in the unit shown, and no pause or raise', () => {
    const sent = { late: false, pauseEpoch: 0 }
    const t = countPing(countPing(INITIAL_TALLY, spent(32884), 16000, sent), null, null, sent)
    expect(plainOf(sessionLineOf(t, TOKENS))).toBe('session: 2 refreshes · ~33k read')
    expect(plainOf(sessionLineOf(t, DOLLARS))).toBe('session: 2 refreshes · $0.007')
  })

  test('in dollars, the ping is priced on every surface; a model with no price is worded in tokens', () => {
    const WARM = 'refresh $0.007 (~33k cached)'
    const COLD = 'if cold: rebuild ~$0.16 (~33k written)'
    expect(costWith(on(60000, 3), known, DOLLARS, pairOf(known, DOLLARS))).toEqual({
      label: 'keep warm $0.007/refresh · if cold ~$0.16 rebuild',
      lines: [WARM, 'every 4 min', COLD],
    })
    const lines = (k: KeepaliveState, now: number) => stepWith(k, known, null, true, now, DOLLARS, rebuildOf(known, DOLLARS)).lines
    expect(lines(on(60000, 2), T + 100000)).toEqual([`${WARM} · every 4 min`, COLD, 'next in 2:20 · 2 left'])
    expect(lines(on(60000, 2, { remaining: 0 }), T + 240000)).toEqual([WARM, INTERVAL, COLD])
    const fable = { ...known, model: 'claude-nonesuch-1' }
    const unpriced = pairOf(fable, DOLLARS)
    expect(costWith(on(60000, 3), fable, DOLLARS, unpriced)?.label).toBe('keep warm ~33k read/refresh · if cold ~33k tokens rebuild')
    expect(costWith(on(60000, 3), fable, DOLLARS, unpriced)?.lines.at(-1)).toBe(REBUILD)
    expect(costTextWith(fable, 60000, refreshIntervalMs(60000, fable.ttlMs)!, 3, DOLLARS, unpriced)).toContain(`${ANSWER_WARM}, every 4 min`)
  })

  test('the pair reads <$0.001 with no tilde and ~$0.00 at exactly zero, on the hover and in the section', () => {
    const tiny = { ...known, promptTokens: 10 }
    const label = (v: typeof known) => costWith(on(60000, 3), v, DOLLARS, pairOf(v, DOLLARS))
    expect(label(tiny)?.label).toBe('keep warm <$0.001/refresh · if cold <$0.001 rebuild')
    expect(label(tiny)?.lines.at(-1)).toBe('if cold: rebuild <$0.001 (<1k written)')
    const zeroed = { ...known, promptTokens: 0 }
    expect(label(zeroed)?.label).toBe('keep warm $0.00/refresh · if cold ~$0.00 rebuild')
    expect(label(zeroed)?.lines.at(-1)).toBe('if cold: rebuild ~$0.00 (0 written)')
  })

  test('the rebuild counts the last reply\'s output beside the context, in tokens and in dollars', () => {
    const replied = { ...known, promptTokens: 33000, outputTokens: 200 }
    expect(costWith(on(60000, 3), replied, TOKENS, pairOf(replied, TOKENS))?.label).toBe('keep warm ~33k read/refresh · if cold ~33k tokens rebuild')
    expect(costWith(on(60000, 3), replied, DOLLARS, pairOf(replied, DOLLARS))?.lines.at(-1)).toBe('if cold: rebuild ~$0.17 (~33k written)')
  })
})

describe('the footer line and the status line: what each shows', () => {
  test('costOf gives the context each ping reads and how often while keepalive runs, and nothing when it is off, stopped, or paused', () => {
    expect(costOf(INITIAL, known)).toBeNull()
    expect(costOf(on(60000, 3), known)).toEqual({
      label: 'keep warm ~33k read/refresh · if cold ~33k tokens rebuild',
      lines: [REREAD, INTERVAL, REBUILD],
    })
    // An expired cache keeps the label and the two lines of the refresh alone.
    expect(costOf(on(60000, 3), known, false)).toEqual({
      label: '~33k read/refresh',
      lines: ['next refresh ~33k read', INTERVAL],
    })
    // A run that learned no refreshes for this pause shows no figure: the line says it is paused.
    expect(costOf({ ...on(60000, 3), runCount: 0 }, known)).toBeNull()
    expect(costOf(on(60000, 3, { stop: 'count used' }), known)).toBeNull()
    expect(costOf(on(60000, 3, { stop: 'API error 529 (overloaded)' }), known)).toBeNull()
    expect(costOf(on(400000, 3), known)).toBeNull()
    expect(costOf(on(60000, 3), { kind: 'no-cache' })).toBeNull()
    expect(costOf(on(15000, 3), known)?.lines[1]).toBe('every 4:45')
  })

  test('offerOf is the figure of the run a press would start: one refresh at its lead, in the unit given; nothing where it sends no refresh or there is no known cache', () => {
    const offer = (v: CacheView, money: Money, lead: number, count: number, warm = true) => offerWith(v, money, lead, count, pairOf(v, money, warm))
    expect(offer(known, TOKENS, 15000, 3)).toEqual({
      label: 'keep warm ~33k read/refresh · if cold ~33k tokens rebuild',
      lines: [REREAD, 'every 4:45', REBUILD],
    })
    expect(offer(known, DOLLARS, 15000, 3)?.lines[0]).toMatch(/^refresh \$[\d.]+ \(~33k cached\)$/)
    expect(offer(known, TOKENS, 15000, 3, false)).toEqual({ label: '~33k read/refresh', lines: ['next refresh ~33k read', 'every 4:45'] })
    expect(offer(known, TOKENS, 15000, 0)).toBeNull()
    expect(offer(known, TOKENS, 300000, 3)).toBeNull()
    expect(offer({ kind: 'no-cache' }, TOKENS, 15000, 3)).toBeNull()
  })

  test('pressOfferOf is the resume\'s figure where the press sends refreshes, and the rebuild price alone, with no section lines, on a warm cache where it sends none', () => {
    const press = (v: CacheView, money: Money, lead: number, count: number, warm = true) => pressOfferWith(v, money, lead, count, pairOf(v, money, warm))
    expect(press(known, TOKENS, 15000, 3)).toEqual(offerWith(known, TOKENS, 15000, 3, pairOf(known, TOKENS)))
    expect(press(known, TOKENS, 15000, 3, false)).toEqual(offerWith(known, TOKENS, 15000, 3, pairOf(known, TOKENS, false)))
    expect(press(known, TOKENS, 300000, 3)).toEqual({ label: 'if cold ~33k tokens rebuild', lines: [] })
    expect(press(known, TOKENS, 300000, 0)).toEqual({ label: 'if cold ~33k tokens rebuild', lines: [] })
    expect(press(known, TOKENS, 15000, 0)).toEqual({ label: 'if cold ~33k tokens rebuild', lines: [] })
    expect(press(known, DOLLARS, 15000, 0)?.label).toMatch(/^if cold ~\$[\d.]+ rebuild$/)
    expect(press(known, TOKENS, 15000, 0, false)).toBeNull()
    expect(press(known, TOKENS, 300000, 3, false)).toBeNull()
    expect(press({ kind: 'no-cache' }, TOKENS, 300000, 0)).toBeNull()
    expect(pressOfferWith(known, TOKENS, 15000, 0, { warm: true, rebuild: null })).toBeNull()
  })

  test('the interval a run pings at is minutes and seconds when the seconds are not zero, whole minutes otherwise', () => {
    const at = (lead: number) => costOf(on(lead, 2), known)?.lines[1]
    expect(at(15000)).toBe('every 4:45')
    expect(at(60000)).toBe('every 4 min')
    expect(at(235000)).toBe('every 1:05')
  })

  test('failureOf names a stop that is not by design, or a lead at or above the TTL, in one clause; count used and cache expired are by design', () => {
    expect(failureOf(INITIAL, known)).toBeNull()
    expect(failureOf(on(60000, 3), known)).toBeNull()
    expect(failureOf(on(60000, 3, { stop: 'count used' }), known)).toBeNull()
    expect(failureOf(on(60000, 3, { stop: 'cache expired' }), known)).toBeNull()
    expect(failureOf(on(60000, 3, { stop: 'API error 529 (overloaded)' }), known)).toBe('keepalive stopped: API error 529 (overloaded)')
    expect(failureOf(on(60000, 3, { stop: '160s round trip needs 320s lead > ½ of 300s TTL' }), known)).toBe(
      'keepalive stopped: 160s round trip needs 320s lead > ½ of 300s TTL',
    )
    expect(failureOf(on(400000, 3), known)).toBe('keepalive paused: lead 400s ≥ 300s TTL')
  })
})

describe('the countdown press: the same toggle as the command, with the session values', () => {
  const defaults = { leadMs: 15000, count: null, cap: null }

  test('off turns on with the values last used this session, else the defaults', () => {
    expect(pressOf(INITIAL, defaults)).toEqual({ kind: 'on', leadMs: 15000, count: null })
    expect(pressOf({ ...INITIAL, lastUsed: { leadMs: 30000, count: 5 } }, defaults)).toEqual({
      kind: 'on',
      leadMs: 30000,
      count: 5,
    })
  })

  test('a click turns keepalive off whenever it is on, refreshing or not, and on when it is off', () => {
    expect(pressOf(on(60000, 3), defaults)).toEqual({ kind: 'off' })
    expect(pressOf(on(60000, 3, { stop: 'count used' }), defaults)).toEqual({ kind: 'off' })
    expect(pressOf(on(300000, 3), defaults)).toEqual({ kind: 'off' })
    expect(pressOf({ ...on(60000, 3), runCount: 0 }, defaults)).toEqual({ kind: 'off' })
    expect(pressOf(INITIAL, defaults)).toMatchObject({ kind: 'on' })
  })

})

describe('defaultsOf: the click values from the plugin options', () => {
  test('the lead is read in seconds, the count is never pinned, and the option caps it', () => {
    expect(defaultsOf({ keepalive_lead_s: 60, keepalive_count: 3 })).toEqual({ leadMs: 60000, count: null, cap: 3 })
    expect(defaultsOf({ keepalive_lead_s: 60 })).toEqual({ leadMs: 60000, count: null, cap: null })
    expect(defaultsOf({ keepalive_lead_s: 60, keepalive_count: '' })).toEqual({ leadMs: 60000, count: null, cap: null })
  })

  test('a lead that is not a positive number, or a count that is not a whole number above zero, is refused by name', () => {
    expect(() => defaultsOf({ keepalive_lead_s: 0, keepalive_count: 3 })).toThrow('keepalive_lead_s')
    expect(() => defaultsOf({ keepalive_lead_s: 'sixty', keepalive_count: 3 })).toThrow('keepalive_lead_s')
    expect(() => defaultsOf({ keepalive_lead_s: 60, keepalive_count: 2.5 })).toThrow('keepalive_count')
    expect(() => defaultsOf({ keepalive_lead_s: 60, keepalive_count: 0 })).toThrow('keepalive_count')
  })

  test('a paused keepalive\'s lines say what a refresh reads and how often: each by-design stop, the enable reply, and a lapsed enable', () => {
    const paused = (stop: string) => step(on(60000, 2, { stop }), known, null, true, T)
    expect(paused('cache expired')).toMatchObject({ heading: 'paused', why: `cache expired${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD] })
    expect(paused('count used')).toMatchObject({ heading: 'paused', why: `count used${RESUMES}`, lines: [REREAD, INTERVAL, REBUILD] })
    const lapsed = { ...known, touchMs: T - 400000 }
    expect(step(on(60000, 2), lapsed, null, true, T)).toMatchObject({ heading: 'paused', why: `cache expired${RESUMES}` })
    const reply = enableText(lapsed, 60000, 2, 'cache expired')
    expect(reply).toContain('Each refresh reads ~33k cached.')
    expect(reply).not.toMatch(/warm cache|if cold|if it goes cold/)
    expect(reply).toContain('Paused: the cache expired; it resumes after your next prompt.')
    expect(reply).not.toContain('every')
  })

})

describe('the pair: the warm refresh price and the cold rebuild price, stated while the cache is warm', () => {
  const expired = T + 300000
  const lines = (k: KeepaliveState, now: number, view: CacheView = known) => step(k, view, null, true, now).lines

  test('the section and the /cachier keepalive on answer wrap one figure: the section\'s refresh, next refresh and rebuild rows hold the answer\'s figure, in dollars and in tokens', () => {
    for (const money of [TOKENS, DOLLARS]) {
      const rebuild = rebuildOf(known, money)
      const sectionLines = (k: KeepaliveState, now: number) => stepWith(k, known, null, true, now, money, rebuild).lines
      const answer = (stop: string | null, warm = true) => enableTextWith(known, 60000, 3, stop, money, pairOf(known, money, warm), null)
      const warmRow = sectionLines(on(60000, 2), T + 100000)[0]!.replace(/^refresh | · every 4 min$/g, '')
      expect(answer(null)).toContain(`A refresh reads the warm cache: ${warmRow},`)
      // The armed row of a pause by design reads the same figure as the warm row.
      expect(sectionLines(on(60000, 2, { stop: 'count used' }), T)[0]).toBe(`refresh ${warmRow}`)
      const rebuilt = sectionLines(on(60000, 2), T + 100000)[1]!.replace(/^if cold: rebuild /, '')
      expect(answer(null)).toContain(`; if it goes cold, your next prompt rebuilds it: ${rebuilt}.`)
      const next = sectionLines(on(60000, 2, { stop: 'API error 529 (overloaded)' }), expired)[0]!.replace(/^next refresh | · every 4 min$/g, '')
      expect(enableTextWith(known, 60000, 3, null, money, pairOf(known, money, false), null)).toContain(`Next refresh: ${next},`)
    }
  })

  test('no row of the section, in any state, holds the old explanatory words, a seconds figure spaced from its s, or a closing full stop', () => {
    const states: [KeepaliveState, CacheView, number][] = [
      [on(60000, 2), known, T + 100000],
      [on(60000, 2), known, T + 240000],
      [on(60000, 2, { stop: 'count used' }), known, T],
      [on(60000, 2, { stop: 'cache expired' }), known, expired],
      [on(60000, 2, { stop: 'API error 529 (overloaded)' }), known, T],
      [on(60000, 2, { runCount: 0, remaining: 0 }), known, T],
      [on(300000, 2), known, T],
      [{ ...on(60000, 2), coldPending: true }, known, T],
      [on(60000, 2), { kind: 'no-cache' }, T],
    ]
    for (const [k, view, now] of states) {
      const rows = stepWith({ ...k, last: { read: 1, write: 2 } }, view, null, true, now, TOKENS, rebuildOf(view, TOKENS))
      expect(rows.lines.length + (rows.why === null ? 0 : 1)).toBeGreaterThan(0)
      for (const row of [...(rows.why === null ? [] : [rows.why]), ...rows.lines]) {
        expect(row).not.toMatch(/cached tokens|your next prompt|Each pause sends|about to lapse|warm cache|\d s\b|\.$/)
      }
    }
  })

  test('an expired cache keeps the wording of the refresh alone, at a lead below the TTL and at a lead at or above it', () => {
    expect(lines(on(60000, 2, { stop: 'count used' }), expired)).toEqual([EXPIRED_REREAD, INTERVAL])
    expect(lines(on(60000, 2, { stop: 'cache expired' }), expired)).toEqual([EXPIRED_REREAD, INTERVAL])
    expect(lines(on(60000, 2, { stop: 'API error 529 (overloaded)' }), expired)).toEqual([EXPIRED_F])
    expect(lines(on(60000, 2, { runCount: 0, remaining: 0 }), expired)).toEqual([EXPIRED_REREAD, INTERVAL])
    for (const stop of ['count used', 'cache expired']) expect(lines(on(400000, 2, { stop }), expired)).toEqual([EXPIRED_REREAD])
    expect(costOf(on(60000, 2), known, false)?.label).toBe('~33k read/refresh')
  })

  test('no line of an expired cache holds the pair\'s words', () => {
    const all = [
      ...lines(on(60000, 2), expired),
      ...lines(on(60000, 2, { stop: 'API error 529 (overloaded)' }), expired),
      ...lines(on(400000, 2, { stop: 'count used' }), expired),
      ...(costOf(on(60000, 2), known, false)?.lines ?? []),
      enableText(known, 60000, 2, 'cache expired'),
    ]
    for (const line of all) expect(line).not.toMatch(/keep warm|warm cache|if cold|if it goes cold/)
  })

  test('a failure-stopped run at a lead at or above the TTL states no price, warm or not', () => {
    expect(lines(on(400000, 2, { stop: 'API error 529 (overloaded)' }), T)).toEqual([])
  })

  test('the paused line has no lead rule: a warm cache at a lead at or above the TTL takes the pair, without an interval row', () => {
    expect(lines(on(400000, 2, { stop: 'cache expired' }), T)).toEqual([REREAD, REBUILD])
  })

  test('a lead at or above the TTL with no stop held states the rebuild price alone on a warm cache, and nothing else', () => {
    expect(lines(on(300000, 2), T)).toEqual([REBUILD])
    expect(lines(on(400000, 2), T)).toEqual([REBUILD])
    expect(lines(on(300000, 2), T).join('\n')).not.toMatch(/refresh|warm cache/)
    const alone = enableText(known, 300000, 3, null)
    expect(alone).toBe('keepalive on: lead 300 s, 3 refreshes. Paused: lead 300s ≥ 300s TTL. If it goes cold, your next prompt rebuilds it: ~33k written.')
    expect(alone).not.toMatch(/\/refresh|Next refresh|each refresh|warm cache/i)
    expect(enableText(known, 400000, 3, null)).toContain('Paused: lead 400s ≥ 300s TTL. If it goes cold, ')
  })

  test('the enable text at a lead at or above the TTL puts the rebuild sentence before any stop tail', () => {
    const text = enableText(known, 300000, 3, 'cache expired')
    expect(text.indexOf('If it goes cold, your next prompt rebuilds it: ~33k written.')).toBeGreaterThan(0)
    expect(text.indexOf('If it goes cold')).toBeLessThan(text.indexOf('Paused: the cache expired'))
    const failed = enableText(known, 300000, 3, 'API error 529 (overloaded)')
    expect(failed.indexOf('If it goes cold')).toBeLessThan(failed.indexOf('Stopped: API error 529'))
  })

  test('the enable text at a lead at or above the TTL words the rebuild in dollars with tokens written, in tokens for a view with output, and tokens only for a model with no price', () => {
    const priced = enableTextWith(known, 300000, 3, null, DOLLARS, pairOf(known, DOLLARS), null)
    expect(priced).toMatch(/ If it goes cold, your next prompt rebuilds it: ~\$0\.\d\d \(~33k written\)\.$/)
    const output = { ...known, promptTokens: 33000, outputTokens: 200 }
    expect(enableText(output, 300000, 3, null)).toMatch(/ If it goes cold, your next prompt rebuilds it: ~33k written\.$/)
    const unpriced = { ...known, model: 'claude-nonesuch-1' }
    const none = enableTextWith(unpriced, 300000, 3, null, DOLLARS, pairOf(unpriced, DOLLARS), null)
    expect(none).toMatch(/ If it goes cold, your next prompt rebuilds it: ~33k written\.$/)
    expect(none).not.toContain('$')
  })

  test('the enable text handed an expired pair at a lead at or above the TTL states the head and the lead sentence alone', () => {
    expect(enableText(known, 300000, 24, null, false)).toBe('keepalive on: lead 300 s, 24 refreshes. Paused: lead 300s ≥ 300s TTL.')
    expect(enableText(known, 400000, 3, null, false)).toBe('keepalive on: lead 400 s, 3 refreshes. Paused: lead 400s ≥ 300s TTL.')
    expect(enableText({ kind: 'no-cache' }, 300000, 3, null, true)).not.toMatch(/If it goes cold/)
  })

  test('on an expired cache, at the tick, with no rebuild priced, or on an expired cache while a cold mark write is pending, a lead at or above the TTL adds no line', () => {
    expect(lines(on(300000, 2), T + 300000)).toEqual([])
    expect(stepWith(on(300000, 2), known, null, true, T, TOKENS, null)).toMatchObject({ kind: 'wait', heading: 'paused', lines: [] })
    expect(step({ ...on(300000, 2), coldPending: true }, known, null, true, T + 300000)).toMatchObject({ why: 'recording cache reset', lines: ['lead 300s ≥ 300s TTL · sends nothing'] })
  })

  test('the rebuild line at a lead at or above the TTL is present one millisecond before the touch plus the TTL and absent exactly at it', () => {
    expect(lines(on(300000, 2), T + 299999)).toEqual([REBUILD])
    expect(lines(on(300000, 2), T + 300000)).toEqual([])
    expect(lines(on(300000, 2), T + 399999, known)).toEqual([])
    expect(step(on(300000, 2), known, T + 100000, true, T + 399999).lines).toEqual([REBUILD])
    expect(step(on(300000, 2), known, T + 100000, true, T + 400000).lines).toEqual([])
  })

  test('a verdict handed no rebuild spend, as the tick works it out, states the warm half alone and the same kind', () => {
    const tick = stepWith(on(60000, 2), known, null, true, T + 240000, TOKENS, null)
    expect(tick).toMatchObject({ kind: 'ping', lines: [F] })
    expect(step(on(60000, 2), known, null, true, T + 240000)).toMatchObject({ kind: 'ping', lines: [F, REBUILD] })
    expect(stepWith(on(60000, 2, { stop: 'count used' }), known, null, true, T, TOKENS, null).lines).toEqual([REREAD, INTERVAL])
  })

  test('under a cold mark the counted view is empty, so no refresh price and no rebuild price is stated', () => {
    const none: CacheView = { kind: 'no-cache' }
    expect(lines(on(60000, 2), T, none)).toEqual(['no live cache · nothing scheduled · cache from next reply'])
    expect(costOf(on(60000, 2), none)).toBeNull()
    expect(enableText(none, 60000, 2, null)).not.toMatch(/warm cache|if it goes cold/)
  })

  test('a warm enable text states the warm figure after warm cache and the rebuild after if it goes cold, keeping its wrapping', () => {
    expect(enableText(known, 15000, 3, null)).toBe(
      'keepalive on: lead 15 s, 3 refreshes. A refresh reads the warm cache: ~33k cached, every 4:45 (5m TTL less the 15 s lead); if it goes cold, your next prompt rebuilds it: ~33k written. The first refresh after a turn can also write that turn\'s new tokens. 3 refreshes, then it stops until a prompt.',
    )
  })

  test('the words the wording guard rejects appear nowhere in the pair, but cold inside if cold and if it goes cold', () => {
    const all = [
      ...(costOf(on(60000, 2), known)?.lines ?? []),
      costOf(on(60000, 2), known)?.label ?? '',
      ...lines(on(60000, 2, { stop: 'count used' }), T),
      enableText(known, 15000, 3, null),
    ]
    for (const text of all) {
      const rest = text.replace(/if cold|if it goes cold/gi, '')
      expect(rest).not.toMatch(/ping|armed|cold|\bpar\b/i)
    }
  })
})

describe('lastUsed: the session remembers the lead and count it was last enabled with', () => {
  test('enable records them, and off keeps them while turning keepalive off', () => {
    const enabled = enable(INITIAL, 30000, 5, 5, known, null, T)
    expect(enabled.lastUsed).toEqual({ leadMs: 30000, count: 5 })
    expect(off(enabled)).toMatchObject({ config: null, lastUsed: { leadMs: 30000, count: 5 } })
  })

  test('a session reset forgets them', () => {
    const enabled = enable(INITIAL, 30000, 5, 5, known, null, T)
    expect(reset(enabled).lastUsed).toBeNull()
  })
})

describe('restored: keepalive state an earlier load left, in this version\'s shape', () => {
  test('a field of the right kind is kept, a nullable one of its shape too, and the generation moves on', () => {
    const held = { ...INITIAL, config: { leadMs: 20000, count: 4 }, remaining: 2, active: true, gap: false, lastTurn: 't7', generation: 5, seq: 9 }
    expect(restored(held)).toEqual({ ...held, generation: 6 })
  })

  test('a field the earlier version did not have takes the default, and one of another kind is replaced by it', () => {
    const { pauseEpoch: _gone, ...older } = { ...INITIAL, config: { leadMs: 15000, count: 3 }, generation: 2 }
    expect(restored({ ...older, remaining: 'three', extra: 1 })).toEqual({ ...INITIAL, config: { leadMs: 15000, count: 3 }, generation: 3 })
  })

  test('a nullable field is kept when null or of its shape, and takes the default otherwise', () => {
    const held = { ...INITIAL, config: { leadMs: 15000 }, lastUsed: { leadMs: 15000, count: 3 }, last: { read: 19000, write: 0 }, stop: 7, lastTurn: null }
    expect(restored(held)).toEqual({ ...INITIAL, lastUsed: { leadMs: 15000, count: 3 }, last: { read: 19000, write: 0 }, generation: 1 })
  })

  test('nothing held, or no object, is the default with the generation moved on', () => {
    expect(restored(undefined)).toEqual({ ...INITIAL, generation: 1 })
    expect(restored('x')).toEqual({ ...INITIAL, generation: 1 })
  })
})

describe('modeOf and recount: the mode a session starts in, and an unpinned count that follows the prices', () => {
  test('on and auto read as themselves, and any other value as off', () => {
    expect(modeOf('on')).toBe('on')
    expect(modeOf('auto')).toBe('auto')
    expect(modeOf('off')).toBe('off')
    for (const other of ['', undefined, null, 'Auto', 'ON', 'automatic', true, 1]) expect(modeOf(other)).toBe('off')
  })

  test('an unpinned run takes the new count until its first ping; a pinned run, a run that pinged, or keepalive off keep theirs', () => {
    const fresh = { ...on(60000, 3), config: { leadMs: 60000, count: null } }
    expect(recount(fresh, 24)).toMatchObject({ remaining: 24, runCount: 24 })
    expect(recount(fresh, 3)).toBe(fresh)
    const pinned = on(60000, 3)
    expect(recount(pinned, 24)).toBe(pinned)
    const pinged = { ...fresh, remaining: 2 }
    expect(recount(pinged, 24)).toBe(pinged)
    expect(recount(INITIAL, 24)).toBe(INITIAL)
  })
})

// The governor: who decides keepalive's on or off state. `none` where no one but the user does, `auto` while the start mode switches it, `manual` once a toggle took over.
describe('the governor: auto in charge of keepalive\'s state, or a manual toggle having taken over', () => {
  const AUTO: KeepaliveState = { ...INITIAL, governor: 'auto' }
  const MANUAL: KeepaliveState = { ...INITIAL, governor: 'manual' }

  test('a session begins with none in charge, and its reset returns there from auto or from manual', () => {
    expect(INITIAL.governor).toBe('none')
    expect(reset({ ...on(60000, 2), governor: 'auto' }).governor).toBe('none')
    expect(reset(MANUAL).governor).toBe('none')
  })

  test('turning keepalive off keeps the governor, as it keeps the lead and count last used; enabling and re-arming keep it too', () => {
    for (const governor of ['none', 'auto', 'manual'] as const) {
      expect(off({ ...on(60000, 2), governor }).governor).toBe(governor)
      expect(enable({ ...INITIAL, governor }, 60000, 2, 2, known, null, T).governor).toBe(governor)
      expect(rearm({ ...on(60000, 2), governor }, 2).governor).toBe(governor)
    }
  })

  test('a manual toggle takes over a session auto governs, in the state the toggle itself made', () => {
    const pressed = enable(AUTO, 30000, 5, 5, known, null, T)
    expect(takenOver(pressed)).toEqual({ ...pressed, governor: 'manual' })
    const unpressed = off({ ...on(30000, 5), governor: 'auto' })
    expect(takenOver(unpressed)).toEqual({ ...unpressed, governor: 'manual' })
  })

  test('a takeover changes nothing where no one governs, or where the user already does', () => {
    expect(takenOver(INITIAL)).toBe(INITIAL)
    expect(takenOver(MANUAL)).toBe(MANUAL)
  })

  test('a session start under auto puts auto in charge of the state the reset left, and nothing else changes', () => {
    const fresh = reset({ ...on(60000, 2, { generation: 3 }), governor: 'manual' })
    expect(underAuto(fresh)).toEqual({ ...fresh, governor: 'auto' })
  })

  test('a reload keeps a governor of the three, and reads one that is missing, or none of the three, as none', () => {
    for (const governor of ['none', 'auto', 'manual']) expect(restored({ ...INITIAL, governor }).governor).toBe(governor)
    const { governor: _gone, ...older } = { ...INITIAL, config: { leadMs: 15000, count: 3 }, generation: 2 }
    expect(restored(older)).toEqual({ ...INITIAL, config: { leadMs: 15000, count: 3 }, generation: 3 })
    for (const garbled of ['automatic', 'Auto', '', 3, null, true, {}, ['auto']]) expect(restored({ ...INITIAL, governor: garbled }).governor).toBe('none')
    expect(restored({ ...INITIAL, config: { leadMs: 15000, count: 3 }, governor: 'garbled' })).toMatchObject({ config: { leadMs: 15000, count: 3 }, governor: 'none' })
  })
})

describe('autoOn and autoOff: auto\'s switches, made only while auto is in charge and keepalive is as the decision read it', () => {
  const AUTO: KeepaliveState = { ...INITIAL, governor: 'auto', pauseEpoch: 7, generation: 4 }
  // A 5 m cache touched at T, which has lapsed by T + 400000: where a click enables a run with a stop, auto's run is armed.
  const LAPSED = T + 400000

  test('a switch on is the click\'s run armed for the pause the prompt began: the same, but with no stop though the cache has lapsed', () => {
    const click = enable(AUTO, 15000, null, 3, known, null, LAPSED)
    expect(click.stop).toBe('cache expired')
    expect(autoOn(AUTO, 15000, null, 3)).toEqual({ ...click, stop: null })
    expect(autoOn(AUTO, 15000, null, 3)).toMatchObject({
      config: { leadMs: 15000, count: null },
      remaining: 3,
      runCount: 3,
      stop: null,
      last: null,
      lastUsed: { leadMs: 15000, count: null },
      governor: 'auto',
      generation: 5,
    })
  })

  test('a switch on starts no pause epoch: the prompt\'s re-arm began the pause, and a second advance would leave its refreshes out of its tally', () => {
    expect(autoOn(AUTO, 15000, null, 3)?.pauseEpoch).toBe(7)
    expect(rearm(AUTO, 3).pauseEpoch).toBe(8)
  })

  test('a switch on declines where a manual toggle took over, where no one governs, and where keepalive is already on', () => {
    expect(autoOn({ ...AUTO, governor: 'manual' }, 15000, null, 3)).toBeUndefined()
    expect(autoOn({ ...AUTO, governor: 'none' }, 15000, null, 3)).toBeUndefined()
    expect(autoOn({ ...on(15000, 3), governor: 'auto' }, 15000, null, 3)).toBeUndefined()
  })

  test('a switch off is keepalive off with auto still in charge, and keeps what turning off keeps', () => {
    const running = { ...on(15000, 3, { seq: 4, active: true, lastTurn: 't2', generation: 6, lastUsed: { leadMs: 15000, count: null } }), governor: 'auto' as const }
    expect(autoOff(running)).toEqual(off(running))
    expect(autoOff(running)).toMatchObject({ config: null, governor: 'auto', generation: 7, seq: 4, active: true, lastTurn: 't2', lastUsed: { leadMs: 15000, count: null } })
  })

  test('a switch off declines where a manual toggle took over, where no one governs, and where keepalive is already off', () => {
    const running = on(15000, 3)
    expect(autoOff({ ...running, governor: 'manual' })).toBeUndefined()
    expect(autoOff({ ...running, governor: 'none' })).toBeUndefined()
    expect(autoOff(AUTO)).toBeUndefined()
  })
})

// The words of auto: the Keepalive section's row, the notice of a switch and its debug line. The row's figures are dollars in either unit, as the TTL block's are.
describe('autoRow, autoNotice and autoLine: what auto says of its state and of each switch', () => {
  const priced = (over: Partial<Extract<Comparison, { kind: 'priced' }>> = {}): Comparison => ({ kind: 'priced', onUsd: 0.6, offUsd: 5, favours: 'on', of: 10, source: 'recent', ...over })
  const rowOf = (governor: KeepaliveState['governor'], running: boolean, reading: Parameters<typeof autoRow>[2]) => {
    const row = autoRow(governor, running, reading)
    return row === null ? null : plainOf(row)
  }

  test('no row where no one governs, and nothing but the takeover where a manual toggle took over, whatever the comparison', () => {
    for (const reading of [priced(), { kind: 'waiting', have: 2 }, { kind: 'unpriced' }, { kind: 'unread', have: 0 }] as const) {
      expect(autoRow('none', false, reading)).toBeNull()
      expect(autoRow('none', true, reading)).toBeNull()
      expect(rowOf('manual', true, reading)).toBe('auto: a manual toggle took over')
      expect(rowOf('manual', false, reading)).toBe('auto: a manual toggle took over')
    }
  })

  test('the row is labelled: the label is its first, dim piece, and the rest one untoned piece', () => {
    expect(autoRow('manual', false, { kind: 'unpriced' })).toEqual(pieces('auto:', ' a manual toggle took over'))
    expect(autoRow('auto', false, { kind: 'waiting', have: 3 })).toEqual(pieces('auto:', ' waiting for numbers · 3 of 5 priceable pauses'))
  })

  test('auto waits for numbers, and says how many of the 5 priceable pauses it has, or that there is no cache reading yet where it has them', () => {
    expect(rowOf('auto', false, { kind: 'waiting', have: 0 })).toBe('auto: waiting for numbers · 0 of 5 priceable pauses')
    expect(rowOf('auto', false, { kind: 'waiting', have: 4 })).toBe('auto: waiting for numbers · 4 of 5 priceable pauses')
    expect(rowOf('auto', false, { kind: 'unread', have: 2 })).toBe('auto: waiting for numbers · 2 of 5 priceable pauses')
    expect(rowOf('auto', false, { kind: 'unread', have: 5 })).toBe('auto: waiting for numbers · no cache reading yet')
    expect(rowOf('auto', false, { kind: 'unread', have: 50 })).toBe('auto: waiting for numbers · no cache reading yet')
  })

  test('auto with no price for the model says it has no numbers', () => {
    expect(rowOf('auto', false, { kind: 'unpriced' })).toBe('auto: no numbers · no price for this model')
    expect(rowOf('auto', true, { kind: 'unpriced' })).toBe('auto: no numbers · no price for this model')
  })

  test('with keepalive in the state the comparison favours, the row names the state and what it saves over the other, and the pauses behind it', () => {
    expect(rowOf('auto', true, priced())).toBe('auto: on · on saves $4.40 vs off (10 recent pauses)')
    expect(rowOf('auto', false, priced({ onUsd: 5.4, offUsd: 4.8, favours: 'off' }))).toBe('auto: off · off saves $0.60 vs on (10 recent pauses)')
    expect(rowOf('auto', true, priced({ source: 'session', of: 5 }))).toBe('auto: on · on saves $4.40 vs off (5 pauses this session)')
  })

  test('with keepalive in the other state, the row says the next prompt decides where the comparison favours the switch', () => {
    expect(rowOf('auto', false, priced())).toBe('auto: off · on saves $4.40 vs off (10 recent pauses) · next prompt decides')
    expect(rowOf('auto', true, priced({ onUsd: 5.4, offUsd: 4.8, favours: 'off' }))).toBe('auto: on · off saves $0.60 vs on (10 recent pauses) · next prompt decides')
  })

  test('where the other state is cheaper by too little to clear the bar, the row says so and promises nothing', () => {
    expect(rowOf('auto', false, priced({ onUsd: 100, offUsd: 104.4, favours: null }))).toBe('auto: off · on saves $4.40 vs off (10 recent pauses) · too little to switch')
    expect(rowOf('auto', true, priced({ onUsd: 104.4, offUsd: 100, favours: null, of: 1 }))).toBe('auto: on · off saves $4.40 vs on (1 recent pause) · too little to switch')
  })

  test('where the current state is cheaper by too little to clear the bar, the row states the figure, with no tail', () => {
    expect(rowOf('auto', true, priced({ onUsd: 100, offUsd: 100.004, favours: null }))).toBe('auto: on · on saves $0.004 vs off (10 recent pauses)')
    expect(rowOf('auto', false, priced({ onUsd: 100.004, offUsd: 100, favours: null }))).toBe('auto: off · off saves $0.004 vs on (10 recent pauses)')
  })

  test('where on and off cost the same, the row says so', () => {
    expect(rowOf('auto', false, priced({ onUsd: 0, offUsd: 0, favours: null }))).toBe('auto: off · on and off cost the same (10 recent pauses)')
    expect(rowOf('auto', true, priced({ onUsd: 0.3, offUsd: 0.3 + 1e-12, favours: null }))).toBe('auto: on · on and off cost the same (10 recent pauses)')
  })

  test('the notice of a switch names the state switched to, what it would have saved over the other and the pauses behind it', () => {
    expect(autoNotice('on', 4.4, 10, 'recent')).toBe('cachier: auto turned keepalive on: on would have saved $4.40 over off in 10 recent pauses.')
    expect(autoNotice('off', 0.6, 5, 'session')).toBe('cachier: auto turned keepalive off: off would have saved $0.60 over on in 5 pauses this session.')
    expect(autoNotice('on', 0.0123, 1, 'recent')).toBe('cachier: auto turned keepalive on: on would have saved $0.012 over off in 1 recent pause.')
  })

  test('the debug line of a switch carries its time, the state, the raw saving, the pauses and which set they are', () => {
    expect(autoLine({ decidedMs: Date.UTC(2026, 11, 5, 9, 30, 15, 250), to: 'on', savedUsd: 4.4, of: 10, source: 'recent' })).toEqual({
      time: '2026-12-05T09:30:15.250Z',
      to: 'on',
      saved_usd: 4.4,
      pauses: 10,
      source: 'recent',
    })
    expect(autoLine({ decidedMs: 0, to: 'off', savedUsd: 0.1 + 0.2, of: 5, source: 'session' })).toMatchObject({ to: 'off', saved_usd: 0.1 + 0.2, pauses: 5, source: 'session' })
  })
})

// The refreshes the pie counts: a run that refreshes gives its count and the refreshes left of it, exactly where the refresh figure is given, and a spent count on a
// warm cache gives its count with none left. `known` is a 5 m cache touched at T, so T + 100000 is warm and T + 300000 is its expiry.
describe('plannedOf: the run\'s count and the refreshes still to come, where the refresh figure is given, and through the last TTL of a spent count', () => {
  const LEAD = 15000
  const WARM = T + 100000
  const refreshing = on(LEAD, 6, { remaining: 4 })
  // The states that give no refresh figure, each with the cache it is judged on: keepalive off, a recorded failure stop, a learned count of 0, a lead at or above
  // the TTL, and a view with no known cache.
  const NO_FIGURE: [string, KeepaliveState, CacheView][] = [
    ['keepalive off', INITIAL, known],
    ['a recorded failure stop', on(LEAD, 6, { remaining: 4, stop: 'API error 529 (overloaded)' }), known],
    ['a learned count of 0', on(LEAD, 6, { runCount: 0, remaining: 0 }), known],
    ['a lead at the TTL', on(300000, 6), known],
    ['a lead above the TTL', on(400000, 6), known],
    ['no cache yet', refreshing, { kind: 'no-cache' }],
    ['a TTL not known', refreshing, { kind: 'ttl-unknown' }],
    ['a TTL not read', refreshing, { kind: 'unread' }],
  ]

  test('a refreshing run with a count of 6 and 4 left gives 6 and 4', () => {
    expect(plannedOf(refreshing, known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 4 })
  })

  test('keepalive off, a recorded failure stop, a learned count of 0, a lead at or above the TTL and no known cache give none', () => {
    for (const [name, k, view] of NO_FIGURE) expect([name, plannedOf(k, view, null, WARM)]).toEqual([name, null])
  })

  test('the counts are given exactly where the refresh figure is, in every one of those states and the refreshing one', () => {
    expect(costOf(refreshing, known)).not.toBeNull()
    for (const [name, k, view] of [['a refreshing run', refreshing, known] as const, ...NO_FIGURE]) {
      expect([name, plannedOf(k, view, null, WARM) !== null]).toEqual([name, costOf(k, view) !== null])
    }
  })

  test('the counts follow the run\'s count and the refreshes left of it, wherever the run stands', () => {
    expect(plannedOf(on(LEAD, 6), known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 6 })
    expect(plannedOf(on(LEAD, 6, { remaining: 1 }), known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 1 })
    expect(plannedOf(on(LEAD, 6, { remaining: 0 }), known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 0 })
    expect(plannedOf({ ...on(LEAD, 2), config: { leadMs: LEAD, count: null }, runCount: 24, remaining: 24 }, known, null, WARM)).toEqual({ leadMs: LEAD, count: 24, left: 24 })
  })

  test('a count-used stop on a warm cache gives the run\'s count and none still to come', () => {
    expect(plannedOf(on(LEAD, 6, { remaining: 0, stop: 'count used' }), known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 0 })
  })

  test('a cache-expired stop, the overnight stop and a failure stop give none', () => {
    for (const stop of ['cache expired', 'overnight', 'API error 529 (overloaded)']) {
      expect([stop, plannedOf(on(LEAD, 6, { remaining: 0, stop }), known, null, WARM)]).toEqual([stop, null])
    }
  })

  test('a count-used stop gives its counts only while the cache is warm, by the cache\'s one expiry owner', () => {
    const spent = on(LEAD, 6, { remaining: 0, stop: 'count used' })
    expect(plannedOf(spent, known, null, T + 299999)).toEqual({ leadMs: LEAD, count: 6, left: 0 })
    expect(plannedOf(spent, known, null, T + 300000)).toBeNull()
    // A live request start after the reply's moves the expiry on, and the cache is warm again.
    expect(plannedOf(spent, known, T + 100000, T + 300000)).toEqual({ leadMs: LEAD, count: 6, left: 0 })
    for (const view of [{ kind: 'no-cache' }, { kind: 'ttl-unknown' }, { kind: 'unread' }] as const) expect(plannedOf(spent, view, null, WARM)).toBeNull()
  })

  test('a count-used stop with keepalive off gives none', () => {
    expect(plannedOf({ ...INITIAL, stop: 'count used' }, known, null, WARM)).toBeNull()
  })

  test('before the first refresh, a recount from 6 to 4 changes the counts given from 6 and 6 to 4 and 4', () => {
    const fresh: KeepaliveState = { ...on(LEAD, 6), config: { leadMs: LEAD, count: null } }
    expect(plannedOf(fresh, known, null, WARM)).toEqual({ leadMs: LEAD, count: 6, left: 6 })
    expect(plannedOf(recount(fresh, 4), known, null, WARM)).toEqual({ leadMs: LEAD, count: 4, left: 4 })
  })
})

// The pieces of the Keepalive figures' labelled lines: each label is its line's first piece, drawn dim, and the rest is one untoned piece; the lines that
// state a fact or a figure without a label are plain text. The text of each line is pinned above, through its text; these pin the pieces, read raw.
describe('the labels of the Keepalive figures: each is the first, dim piece of its line', () => {
  const rawStep = (k: KeepaliveState, view: CacheView, gap: boolean, now: number, live: number | null = null, rest: RestFact = NO_REST) =>
    stepRaw(k, view, live, gap, now, TOKENS, rebuildOf(view, TOKENS), rest, null)
  const LAST = { read: 14361, write: 18523 }

  test('refresh, if cold: and next in, on a running keepalive with its schedule', () => {
    expect(rawStep(on(60000, 2), known, true, T + 100000).lines).toEqual([
      pieces('refresh', ' ~33k cached · every 4 min'),
      pieces('if cold:', ' rebuild ~33k written'),
      pieces('next in', ' 2:20 · 2 left'),
    ])
  })

  test('last refresh: is the last line, after the figures and the schedule', () => {
    expect(rawStep({ ...on(60000, 2), last: LAST }, known, true, T + 100000).lines.at(-1)).toEqual(pieces('last refresh:', ' 14361 read · 18523 written'))
    expect(rawStep({ ...on(60000, 2, { stop: 'count used' }), last: LAST }, known, true, T).lines.at(-1)).toEqual(pieces('last refresh:', ' 14361 read · 18523 written'))
  })

  test('refresh is the row of a paused-by-design verdict, beside the plain interval row and the if cold: row', () => {
    expect(rawStep(on(60000, 2, { stop: 'count used' }), known, true, T).lines).toEqual([
      pieces('refresh', ' ~33k cached'),
      'every 4 min',
      pieces('if cold:', ' rebuild ~33k written'),
    ])
  })

  test('next refresh is the row of an expired cache, with the interval after it in a failure stop, and on its own row in the figure of a run', () => {
    expect(rawStep(on(60000, 2, { stop: 'API error 529 (overloaded)' }), known, true, T + 300000).lines).toEqual([pieces('next refresh', ' ~33k read · every 4 min')])
    expect(costRaw(on(60000, 3), known, TOKENS, pairOf(known, TOKENS, false))?.lines).toEqual([pieces('next refresh', ' ~33k read'), 'every 4 min'])
    expect(offerRaw(known, TOKENS, 15000, 3, pairOf(known, TOKENS, false))?.lines).toEqual([pieces('next refresh', ' ~33k read'), 'every 4:45'])
  })

  test('the figures of a warm cache are labelled the same in the cost, the offer and the press', () => {
    const rows = [pieces('refresh', ' ~33k cached'), 'every 4:45', pieces('if cold:', ' rebuild ~33k written')]
    expect(costRaw(on(15000, 3), known, TOKENS, pairOf(known, TOKENS))?.lines).toEqual(rows)
    expect(offerRaw(known, TOKENS, 15000, 3, pairOf(known, TOKENS))?.lines).toEqual(rows)
    expect(pressOfferRaw(known, TOKENS, 15000, 3, pairOf(known, TOKENS))?.lines).toEqual(rows)
  })

  test('the unlabelled lines are plain text: the due-now sentence, the interval row and the no-cache sentence', () => {
    expect(rawStep(on(60000, 2), known, false, T + 240000).lines.at(-1)).toBe('refresh due · waits for turn end')
    expect(rawStep(on(60000, 2), { kind: 'no-cache' }, true, T).lines).toEqual(['no live cache · nothing scheduled · cache from next reply'])
    expect(rawStep(on(60000, 2, { stop: 'count used' }), known, true, T).lines.filter((line) => typeof line === 'string')).toEqual(['every 4 min'])
  })
})
