import { describe, expect, test } from 'claude-code/testing'
import type { Fault, Silence } from '../types/index'
import { answerOf, buttonOf, footerWordsOf, labelOf, modelAnswerOf, modelFiguresOf, rowsOf, silenceWords } from './button'
import type { Figures } from './button'
import { choicesOf } from './models'

// 14:32 in the host's local time, built from local parts so the tests hold in any time zone.
const AT = new Date(2026, 10, 9, 14, 32).getTime()
// 18:00 the same day: the clock's reading the figures are judged at, so a time of day before it is today's.
const NOW = new Date(2026, 10, 9, 18, 0).getTime()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const figures = (over: Partial<Figures> = {}): Figures => ({ state: 'on', spent: 12.4, unpriced: [], total: 410.27, model: 'Haiku 5.5', reviews: 14, notes: 3, last: { at: AT, note: false }, cause: undefined, fault: undefined, held: 0, now: NOW, since: undefined, verdict: undefined, ...over })

describe('labelOf', () => {
  test('on, nothing spent yet, reads auditor on', () => {
    expect(labelOf(figures({ spent: 0 }))).toBe('auditor on')
  })

  test('on reads the dollars and the share', () => {
    expect(labelOf(figures())).toBe('auditor on ($12, 3%)')
  })

  test('on, with the share unknown, reads the dollars alone', () => {
    expect(labelOf(figures({ total: undefined }))).toBe('auditor on ($12)')
  })

  test('on, with the cost unknown (unpriced models and no priced spend), reads auditor on, naming no model', () => {
    expect(labelOf(figures({ spent: 0, unpriced: ['haiku'] }))).toBe('auditor on')
    expect(labelOf(figures({ spent: 0, unpriced: ['haiku', 'claude-unpriced-1-1'] }))).toBe('auditor on')
  })

  test('on, with priced spend and an unpriced model, reads the dollars marked partial in the share\'s place, though a session total is given', () => {
    expect(labelOf(figures({ spent: 0.75, unpriced: ['haiku'] }))).toBe('auditor on ($0.75, partial)')
    expect(labelOf(figures({ unpriced: ['haiku', 'claude-unpriced-1-1'] }))).toBe('auditor on ($12, partial)')
    expect(labelOf(figures({ spent: 0.75, unpriced: ['haiku'], total: undefined }))).toBe('auditor on ($0.75, partial)')
    expect(labelOf(figures({ spent: 0.004, unpriced: ['haiku'] }))).toBe('auditor on (<$0.01, partial)')
  })

  test('failing keeps the figures the same way', () => {
    expect(labelOf(figures({ state: 'failing' }))).toBe('auditor failing ($12, 3%)')
    expect(labelOf(figures({ state: 'failing', total: undefined }))).toBe('auditor failing ($12)')
    expect(labelOf(figures({ state: 'failing', spent: 0, unpriced: ['haiku'] }))).toBe('auditor failing')
  })

  test('failing, with priced spend and an unpriced model, reads the dollars marked partial', () => {
    expect(labelOf(figures({ state: 'failing', spent: 0.75, unpriced: ['haiku'] }))).toBe('auditor failing ($0.75, partial)')
  })

  test('off reads auditor off, whatever the figures', () => {
    expect(labelOf(figures({ state: 'off' }))).toBe('auditor off')
    expect(labelOf(figures({ state: 'off', unpriced: ['haiku'] }))).toBe('auditor off')
  })

  test('the dollars are whole from $10 and to the cent below, and the share one decimal below 1%', () => {
    expect(labelOf(figures({ spent: 3.4, total: 1000 }))).toBe('auditor on ($3.40, 0.3%)')
    expect(labelOf(figures({ spent: 0.42, total: 100 }))).toBe('auditor on ($0.42, 0.4%)')
    expect(labelOf(figures({ spent: 0.004, total: 100 }))).toBe('auditor on (<$0.01, <0.1%)')
  })

  test('a tally over the session total reads 100%', () => {
    expect(labelOf(figures({ spent: 5, total: 2 }))).toBe('auditor on ($5.00, 100%)')
  })

  test('the label names no model, whatever the state', () => {
    for (const state of ['on', 'off', 'failing'] as const) {
      expect(labelOf(figures({ state, model: 'Opus 4.6' }))).toBe(labelOf(figures({ state, model: 'sonnet' })))
      expect(labelOf(figures({ state, model: 'Opus 4.6' }))).not.toContain('Opus')
    }
  })
})

describe('labelOf with an age', () => {
  const failingFor = (ms: number, over: Partial<Figures> = {}): string => labelOf(figures({ state: 'failing', cause: 'engine error', since: NOW - ms, ...over }))

  test('failing reads the age since the run\'s first failure in the largest whole unit it fills: minutes, hours, days', () => {
    expect(failingFor(MIN)).toBe('auditor failing 1m ($12, 3%)')
    expect(failingFor(12 * MIN + 59_999)).toBe('auditor failing 12m ($12, 3%)')
    expect(failingFor(59 * MIN + 59_999)).toBe('auditor failing 59m ($12, 3%)')
    expect(failingFor(HOUR)).toBe('auditor failing 1h ($12, 3%)')
    expect(failingFor(3 * HOUR + 59 * MIN)).toBe('auditor failing 3h ($12, 3%)')
    expect(failingFor(DAY - 1)).toBe('auditor failing 23h ($12, 3%)')
    expect(failingFor(DAY)).toBe('auditor failing 1d ($12, 3%)')
    expect(failingFor(2 * DAY + 3 * HOUR)).toBe('auditor failing 2d ($12, 3%)')
    expect(failingFor(400 * DAY)).toBe('auditor failing 400d ($12, 3%)')
  })

  test('a failure under a minute old reads no age', () => {
    expect(failingFor(0)).toBe('auditor failing ($12, 3%)')
    expect(failingFor(MIN - 1)).toBe('auditor failing ($12, 3%)')
  })

  test('held reads the age since the latest dispatch the same way, and the dollars follow as they do for the other states', () => {
    const held = (ms: number, over: Partial<Figures> = {}): string => labelOf(figures({ state: 'held', since: NOW - ms, ...over }))
    expect(held(40 * MIN)).toBe('auditor held 40m ($12, 3%)')
    expect(held(30 * MIN, { total: undefined })).toBe('auditor held 30m ($12)')
    expect(held(3 * HOUR, { spent: 0.75, unpriced: ['haiku'] })).toBe('auditor held 3h ($0.75, partial)')
    expect(held(2 * DAY, { spent: 0 })).toBe('auditor held 2d')
    expect(held(0)).toBe('auditor held ($12, 3%)')
  })

  test('failing and held read the age in front of the dollars of a partial figure, and of an unknown cost', () => {
    expect(failingFor(5 * HOUR, { spent: 0.75, unpriced: ['haiku'] })).toBe('auditor failing 5h ($0.75, partial)')
    expect(failingFor(5 * HOUR, { spent: 0, unpriced: ['haiku'] })).toBe('auditor failing 5h')
  })

  test('no age shows where the clock was not read, where no time is held for the state, or where the time is after the clock\'s', () => {
    expect(failingFor(5 * HOUR, { now: undefined })).toBe('auditor failing ($12, 3%)')
    expect(labelOf(figures({ state: 'failing', cause: 'engine error', since: undefined }))).toBe('auditor failing ($12, 3%)')
    expect(labelOf(figures({ state: 'held', since: undefined }))).toBe('auditor held ($12, 3%)')
    expect(failingFor(-5 * HOUR)).toBe('auditor failing ($12, 3%)')
  })

  test('on and off read no age, whatever time they hold', () => {
    expect(labelOf(figures({ state: 'on', since: NOW - 5 * HOUR }))).toBe('auditor on ($12, 3%)')
    expect(labelOf(figures({ state: 'off', since: NOW - 5 * HOUR }))).toBe('auditor off')
  })
})

describe('rowsOf', () => {
  test('on, the cost row names the tally, the session total, the share and the prices, then the model row, the reviews row and the press row', () => {
    expect(rowsOf(figures())).toEqual([
      { key: 'cost', text: 'auditor $12.40 since on · session $410.27 · 3% · API list prices' },
      { key: 'model', text: 'reviewer model: Haiku 5.5' },
      { key: 'reviews', text: '14 reviews · 3 notes · last at 14:32, quiet' },
      { key: 'press', text: 'click to switch off' },
    ])
  })

  test('with the share unknown, the cost row leaves out the session and the share', () => {
    expect(rowsOf(figures({ total: undefined }))[0]).toEqual({ key: 'cost', text: 'auditor $12.40 since on · API list prices' })
  })

  test('with nothing spent yet, the cost row shows $0.00 and no share', () => {
    expect(rowsOf(figures({ spent: 0 }))[0]).toEqual({ key: 'cost', text: 'auditor $0.00 since on · API list prices' })
  })

  test('with the cost unknown, the cost row names every model with no price, comma-joined in the order given', () => {
    expect(rowsOf(figures({ spent: 0, unpriced: ['haiku'] }))[0]).toEqual({ key: 'cost', text: 'cost unknown: no price for haiku' })
    expect(rowsOf(figures({ spent: 0, unpriced: ['claude-unpriced-2-2', 'haiku', 'claude-unpriced-1-1'] }))[0]).toEqual({ key: 'cost', text: 'cost unknown: no price for claude-unpriced-2-2, haiku, claude-unpriced-1-1' })
  })

  test('with priced spend and an unpriced model, the cost row shows the tally with no session and no share, though a session total is given, then names every model with no price, last', () => {
    expect(rowsOf(figures({ spent: 0.75, unpriced: ['claude-unpriced-1-1'] }))[0]).toEqual({ key: 'cost', text: 'auditor $0.75 since on · API list prices · partial: no price for claude-unpriced-1-1' })
    expect(rowsOf(figures({ spent: 0.75, unpriced: ['A', 'B'] }))[0]).toEqual({ key: 'cost', text: 'auditor $0.75 since on · API list prices · partial: no price for A, B' })
    expect(rowsOf(figures({ spent: 0.75, unpriced: ['A', 'B'], total: undefined }))[0]).toEqual({ key: 'cost', text: 'auditor $0.75 since on · API list prices · partial: no price for A, B' })
  })

  test('a partial cost row names every unpriced model, however many, and the partial clause ends the row', () => {
    const many = ['claude-unpriced-1-1', 'claude-unpriced-2-2', 'claude-unpriced-3-3', 'claude-unpriced-4-4', 'haiku', 'an unknown model']
    expect(rowsOf(figures({ spent: 1.5, unpriced: many }))[0]?.text).toBe(`auditor $1.50 since on · API list prices · partial: no price for ${many.join(', ')}`)
  })

  test('a partial figure under a cent reads <$0.01', () => {
    expect(rowsOf(figures({ spent: 0.004, unpriced: ['haiku'] }))[0]?.text).toBe('auditor <$0.01 since on · API list prices · partial: no price for haiku')
  })

  test('under a cent, both figures read <$0.01', () => {
    expect(rowsOf(figures({ spent: 0.004, total: 0.0049 }))[0]?.text).toBe('auditor <$0.01 since on · session <$0.01 · 82% · API list prices')
  })

  test('off, the rows say no reviews run and no figures show, name the model, then offer to switch on, with no review facts', () => {
    expect(rowsOf(figures({ state: 'off' }))).toEqual([
      { key: 'cost', text: 'off: no reviews, no figures until switched on' },
      { key: 'model', text: 'reviewer model: Haiku 5.5' },
      { key: 'press', text: 'click to switch on' },
    ])
  })

  describe('the model row', () => {
    const modelRow = (over: Partial<Figures>): string | undefined => rowsOf(figures(over)).find(r => r.key === 'model')?.text

    test('a name reads as the catalog gives it, and a spelling with no name as the list spells it', () => {
      expect(modelRow({ model: 'Haiku 5.5' })).toBe('reviewer model: Haiku 5.5')
      expect(modelRow({ model: 'Opus 4.6' })).toBe('reviewer model: Opus 4.6')
      expect(modelRow({ model: 'sonnet' })).toBe('reviewer model: sonnet')
      expect(modelRow({ model: 'claude-opus-4-6' })).toBe('reviewer model: claude-opus-4-6')
    })

    test('it is the second row, right after the cost row, in each of on, off and failing', () => {
      for (const state of ['on', 'off', 'failing'] as const) {
        const rows = rowsOf(figures({ state, cause: state === 'failing' ? 'engine error' : undefined, held: 1 }))
        expect(rows.map(r => r.key).slice(0, 2)).toEqual(['cost', 'model'])
        expect(rows.filter(r => r.key === 'model')).toHaveLength(1)
      }
    })

    test('the other rows keep their words and their order among themselves', () => {
      const without = (over: Partial<Figures>) => rowsOf(figures(over)).filter(r => r.key !== 'model')
      expect(without({})).toEqual([
        { key: 'cost', text: 'auditor $12.40 since on · session $410.27 · 3% · API list prices' },
        { key: 'reviews', text: '14 reviews · 3 notes · last at 14:32, quiet' },
        { key: 'press', text: 'click to switch off' },
      ])
      expect(without({ state: 'off' })).toEqual([
        { key: 'cost', text: 'off: no reviews, no figures until switched on' },
        { key: 'press', text: 'click to switch on' },
      ])
      expect(without({ state: 'failing', cause: 'engine error', held: 1 })).toEqual([
        { key: 'cost', text: 'auditor $12.40 since on · session $410.27 · 3% · API list prices' },
        { key: 'reviews', text: '14 reviews · 3 notes · last at 14:32, quiet' },
        { key: 'press', text: 'click to switch off' },
        { key: 'state', text: 'failing: the review stopped on an engine error, no code · 1 note held' },
      ])
    })

    test('with the cost unknown for an unpriced id, the row names the next model and the cost row keeps its own words', () => {
      const rows = rowsOf(figures({ spent: 0, unpriced: ['claude-opus-4-6'], model: 'Sonnet 5.5' }))
      expect(rows[0]).toEqual({ key: 'cost', text: 'cost unknown: no price for claude-opus-4-6' })
      expect(rows[1]).toEqual({ key: 'model', text: 'reviewer model: Sonnet 5.5' })
    })

    test('with a partial figure, the row names the next model and the cost row keeps its own words', () => {
      const rows = rowsOf(figures({ unpriced: ['claude-opus-4-6'], model: 'Sonnet 5.5' }))
      expect(rows[0]).toEqual({ key: 'cost', text: 'auditor $12.40 since on · API list prices · partial: no price for claude-opus-4-6' })
      expect(rows[1]).toEqual({ key: 'model', text: 'reviewer model: Sonnet 5.5' })
    })
  })

  describe('the reviews row', () => {
    const reviews = (over: Partial<Figures>): string | undefined => rowsOf(figures(over)).find(r => r.key === 'reviews')?.text

    test('no review completed yet', () => {
      expect(reviews({ reviews: 0, notes: 0, last: undefined })).toBe('no reviews yet')
    })

    test('one review, quiet', () => {
      expect(reviews({ reviews: 1, notes: 0 })).toBe('1 review · no notes · last at 14:32, quiet')
    })

    test('one review, its note', () => {
      expect(reviews({ reviews: 1, notes: 1, last: { at: AT, note: true } })).toBe('1 review · 1 note · last at 14:32, note sent')
    })

    test('many reviews, quiet or with a note, with no notes at all or several', () => {
      expect(reviews({})).toBe('14 reviews · 3 notes · last at 14:32, quiet')
      expect(reviews({ last: { at: AT, note: true } })).toBe('14 reviews · 3 notes · last at 14:32, note sent')
      expect(reviews({ notes: 0 })).toBe('14 reviews · no notes · last at 14:32, quiet')
    })

    test('the close time is the local hour and minute, both two digits', () => {
      expect(reviews({ last: { at: new Date(2026, 10, 9, 7, 5).getTime(), note: false } })).toBe('14 reviews · 3 notes · last at 07:05, quiet')
      expect(reviews({ last: { at: new Date(2026, 10, 9, 0, 0).getTime(), note: false } })).toBe('14 reviews · 3 notes · last at 00:00, quiet')
    })

    test('failing shows the same reviews row as on', () => {
      expect(reviews({ state: 'failing', cause: 'engine error' })).toBe(reviews({}))
    })

    test('a last review on another day shows its date before the time, and one today shows the time alone', () => {
      expect(reviews({ now: new Date(2026, 11, 5, 9, 0).getTime(), last: { at: new Date(2026, 11, 2, 8, 29).getTime(), note: false } })).toBe('14 reviews · 3 notes · last at Dec 2 08:29, quiet')
      expect(reviews({ now: new Date(2026, 11, 5, 9, 0).getTime(), last: { at: new Date(2026, 11, 5, 8, 29).getTime(), note: true } })).toBe('14 reviews · 3 notes · last at 08:29, note sent')
    })

    test('the date is the day of the month with no padding, after the month\'s three letters', () => {
      const now = new Date(2027, 0, 20, 9, 0).getTime()
      expect(reviews({ now, last: { at: new Date(2027, 0, 3, 7, 5).getTime(), note: false } })).toContain('last at Jan 3 07:05, quiet')
      expect(reviews({ now, last: { at: new Date(2026, 11, 31, 23, 59).getTime(), note: false } })).toContain('last at Dec 31 23:59, quiet')
    })

    test('today begins at local midnight: a review one minute before it is of another day, and one at it is today\'s', () => {
      const now = new Date(2026, 10, 9, 0, 30).getTime()
      expect(reviews({ now, last: { at: new Date(2026, 10, 8, 23, 59).getTime(), note: false } })).toContain('last at Nov 8 23:59, quiet')
      expect(reviews({ now, last: { at: new Date(2026, 10, 9, 0, 0).getTime(), note: false } })).toContain('last at 00:00, quiet')
    })

    test('a clock that was not read leaves it unknown whether the day is today, so the date shows', () => {
      expect(reviews({ now: undefined })).toBe('14 reviews · 3 notes · last at Nov 9 14:32, quiet')
    })
  })

  describe('the state row, after the press row', () => {
    const state = (over: Partial<Figures>) => rowsOf(figures(over))
    const lastRow = (over: Partial<Figures>) => state(over).at(-1)

    test('neither failing nor holding a note shows none', () => {
      expect(state({}).map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press'])
    })

    test('failing names its cause, one wording for each class', () => {
      expect(lastRow({ state: 'failing', cause: 'refused', fault: { class: 'refusal', code: 'cyber', text: 'x' } })).toEqual({ key: 'state', text: 'failing: the model refused the review (cyber)' })
      expect(lastRow({ state: 'failing', cause: 'context overflow', fault: { class: 'invalid_request', code: 'autocompact_thrashing', text: 'x' } })).toEqual({ key: 'state', text: 'failing: the review ran out of reviewer context' })
      expect(lastRow({ state: 'failing', cause: 'usage limit', fault: { class: 'rate_limit', code: 'usage_limit_reached', text: 'x' } })).toEqual({ key: 'state', text: 'failing: the review hit the usage limit' })
      expect(lastRow({ state: 'failing', cause: 'stuck', fault: { class: 'billing_error', code: null, text: 'x' } })).toEqual({ key: 'state', text: 'failing: the review hit billing_error, which will not clear on its own' })
      expect(lastRow({ state: 'failing', cause: 'engine error', fault: { class: 'server_error', code: null, text: 'x' } })).toEqual({ key: 'state', text: 'failing: the review stopped on an engine error: server_error' })
      expect(lastRow({ state: 'failing', cause: 'empty answer' })).toEqual({ key: 'state', text: 'failing: the review ended with an empty answer' })
      expect(lastRow({ state: 'failing', cause: 'not dispatched' })).toEqual({ key: 'state', text: 'failing: a review could not be handed to a reviewer' })
      expect(lastRow({ state: 'failing', cause: 'no start' })).toEqual({ key: 'state', text: 'failing: the reviewer did not start in 10 minutes' })
      expect(lastRow({ state: 'failing', cause: 'no finish' })).toEqual({ key: 'state', text: 'failing: the reviewer did not finish in 10 minutes' })
      expect(lastRow({ state: 'failing', cause: 'unknown' })).toEqual({ key: 'state', text: 'failing: cause unknown; see the debug log' })
    })

    test('a refusal with no category from the API, and an engine error with no code, say so', () => {
      expect(lastRow({ state: 'failing', cause: 'refused', fault: { class: 'refusal', code: null, text: null } })?.text).toBe('failing: the model refused the review')
      expect(lastRow({ state: 'failing', cause: 'refused' })?.text).toBe('failing: the model refused the review')
      expect(lastRow({ state: 'failing', cause: 'engine error', fault: { class: null, code: null, text: null } })?.text).toBe('failing: the review stopped on an engine error, no code')
      expect(lastRow({ state: 'failing', cause: 'engine error' })?.text).toBe('failing: the review stopped on an engine error, no code')
    })

    test('an engine error names the finer code where the line has one, else its class', () => {
      expect(lastRow({ state: 'failing', cause: 'engine error', fault: { class: 'rate_limit', code: 'brand_new_code', text: null } })?.text).toBe('failing: the review stopped on an engine error: brand_new_code')
      expect(lastRow({ state: 'failing', cause: 'engine error', fault: { class: 'overloaded', code: null, text: null } })?.text).toBe('failing: the review stopped on an engine error: overloaded')
    })

    test('a stuck failure names the class it hit, and one that lost it still says it will not clear', () => {
      expect(lastRow({ state: 'failing', cause: 'stuck', fault: { class: 'invalid_request', code: null, text: null } })?.text).toBe('failing: the review hit invalid_request, which will not clear on its own')
      expect(lastRow({ state: 'failing', cause: 'stuck' })?.text).toBe('failing: the review hit an error that will not clear on its own')
    })

    test('no row reads the words of the cause no review sets now', () => {
      for (const cause of ['refused', 'context overflow', 'usage limit', 'stuck', 'engine error', 'empty answer', 'not dispatched', 'no start', 'no finish', 'unknown'] as const) {
        expect(lastRow({ state: 'failing', cause })?.text).not.toContain('ended a turn without an answer')
      }
    })

    test('held notes read in the singular and the plural', () => {
      expect(lastRow({ held: 1 })).toEqual({ key: 'state', text: '1 note held for your next prompt' })
      expect(lastRow({ held: 2 })).toEqual({ key: 'state', text: '2 notes held for your next prompt' })
    })

    test('failing and holding notes share the one row', () => {
      expect(lastRow({ state: 'failing', cause: 'engine error', held: 1 })?.text).toBe('failing: the review stopped on an engine error, no code · 1 note held')
      expect(lastRow({ state: 'failing', cause: 'no start', held: 2 })?.text).toBe('failing: the reviewer did not start in 10 minutes · 2 notes held')
    })

    test('the popup never exceeds five rows, in any state, and holds five while failing with notes held', () => {
      for (const state of ['on', 'off', 'failing'] as const) {
        for (const held of [0, 2]) expect(rowsOf(figures({ state, cause: state === 'failing' ? 'unknown' : undefined, held })).length).toBeLessThanOrEqual(5)
      }
      expect(rowsOf(figures({ state: 'failing', cause: 'unknown', held: 2 })).map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press', 'state'])
    })

    test('off shows no state row even with a cause or notes left over, and holds cost, model and press', () => {
      expect(rowsOf(figures({ state: 'off', cause: 'unknown', held: 2 })).map(r => r.key)).toEqual(['cost', 'model', 'press'])
    })

    describe('the clauses that follow the existing ones', () => {
      const FIRST_FAILURE = new Date(2026, 10, 9, 9, 0).getTime()
      const DISPATCHED = new Date(2026, 10, 9, 17, 20).getTime()
      const failing = (over: Partial<Figures>): string | undefined => lastRow({ state: 'failing', cause: 'engine error', since: FIRST_FAILURE, ...over })?.text
      const held = (over: Partial<Figures>): string | undefined => lastRow({ state: 'held', since: DISPATCHED, ...over })?.text
      const ENGINE = 'failing: the review stopped on an engine error, no code'

      test('a failing row names the time of the run\'s first failure after its cause', () => {
        expect(failing({})).toBe(`${ENGINE} · since 09:00`)
        expect(failing({ verdict: { kind: 'dispatch' } })).toBe(`${ENGINE} · since 09:00`)
        expect(failing({ verdict: { kind: 'review open', number: 5 } })).toBe(`${ENGINE} · since 09:00`)
      })

      test('during a backoff it names the time of the next try, and while stuck it says it waits for the user\'s prompt', () => {
        expect(failing({ verdict: { kind: 'backoff', next: NOW + 10 * MIN } })).toBe(`${ENGINE} · since 09:00 · next try 18:10`)
        expect(failing({ verdict: { kind: 'stuck' } })).toBe(`${ENGINE} · since 09:00 · waits for your prompt`)
      })

      test('held notes and the interrupt mark make the gate wait for the user\'s prompt, whatever the failure\'s own wait is', () => {
        expect(failing({ verdict: { kind: 'held notes', count: 2 } })).toBe(`${ENGINE} · since 09:00 · waits for your prompt`)
        expect(failing({ verdict: { kind: 'interrupt mark' } })).toBe(`${ENGINE} · since 09:00 · waits for your prompt`)
      })

      test('the held notes\' clause comes before the new ones, as it did, and the existing clauses keep their words and their order', () => {
        expect(failing({ held: 2, verdict: { kind: 'held notes', count: 2 } })).toBe(`${ENGINE} · 2 notes held · since 09:00 · waits for your prompt`)
        expect(failing({ held: 1, verdict: { kind: 'backoff', next: NOW + 10 * MIN } })).toBe(`${ENGINE} · 1 note held · since 09:00 · next try 18:10`)
        expect(failing({ held: 1, cause: 'no start' })).toBe('failing: the reviewer did not start in 10 minutes · 1 note held · since 09:00')
      })

      test('a failure stored with no time of its first failure names none, and keeps the rest', () => {
        expect(failing({ since: undefined })).toBe(ENGINE)
        expect(failing({ since: undefined, verdict: { kind: 'backoff', next: NOW + 10 * MIN } })).toBe(`${ENGINE} · next try 18:10`)
      })

      test('every time shown has its date when it is not today, and not otherwise', () => {
        const old = new Date(2026, 10, 7, 9, 30).getTime()
        const tomorrow = new Date(2026, 10, 10, 2, 0).getTime()
        expect(failing({ since: old, verdict: { kind: 'backoff', next: tomorrow } })).toBe(`${ENGINE} · since Nov 7 09:30 · next try Nov 10 02:00`)
        expect(held({ since: old, verdict: { kind: 'interrupt mark' } })).toBe('held after your Esc · since Nov 7 09:30 · waits for your prompt')
        expect(held({ since: old, verdict: { kind: 'review open', number: 4 } })).toBe('held: review 4 open since Nov 7 09:30')
      })

      test('with the clock unread, whether a time is today\'s is unknown, so its date shows, and no wait is named', () => {
        expect(failing({ now: undefined, since: DISPATCHED })).toBe(`${ENGINE} · since Nov 9 17:20`)
        expect(failing({ now: undefined, verdict: undefined })).toBe(`${ENGINE} · since Nov 9 09:00`)
      })

      test('held by notes keeps today\'s words, with the time of the dispatch after them', () => {
        expect(held({ held: 1, verdict: { kind: 'held notes', count: 1 } })).toBe('1 note held for your next prompt · since 17:20')
        expect(held({ held: 3, verdict: { kind: 'held notes', count: 3 } })).toBe('3 notes held for your next prompt · since 17:20')
      })

      test('held by the interrupt mark says it is held after the user\'s Esc, and waits for the prompt', () => {
        expect(held({ verdict: { kind: 'interrupt mark' } })).toBe('held after your Esc · since 17:20 · waits for your prompt')
      })

      test('held by the interrupt mark with notes held keeps today\'s words for the notes, which already say what they wait for', () => {
        expect(held({ held: 2, verdict: { kind: 'interrupt mark' } })).toBe('held after your Esc · 2 notes held for your next prompt · since 17:20')
      })

      test('held by a review open past its bound names the review and the time it has been open since, once', () => {
        expect(held({ verdict: { kind: 'review open', number: 4 } })).toBe('held: review 4 open since 17:20')
        expect(held({ held: 1, verdict: { kind: 'review open', number: 4 } })).toBe('held: review 4 open since 17:20 · 1 note held for your next prompt')
      })

      test('the state on keeps today\'s row as it was, whatever time and verdict it holds: the notes\' words alone, and none for an Esc', () => {
        expect(lastRow({ state: 'on', held: 1, since: DISPATCHED, verdict: { kind: 'held notes', count: 1 } })).toEqual({ key: 'state', text: '1 note held for your next prompt' })
        expect(state({ state: 'on', since: DISPATCHED, verdict: { kind: 'interrupt mark' } }).map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press'])
        expect(state({ state: 'on', since: DISPATCHED, verdict: { kind: 'review open', number: 4 } }).map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press'])
      })

      test('off shows none of it', () => {
        expect(state({ state: 'off', since: DISPATCHED, held: 2, verdict: { kind: 'off' } }).map(r => r.key)).toEqual(['cost', 'model', 'press'])
      })

      test('the rows stay within five, the state row the last, with every clause', () => {
        const rows = rowsOf(figures({ state: 'failing', cause: 'engine error', held: 2, since: FIRST_FAILURE, verdict: { kind: 'held notes', count: 2 } }))
        expect(rows.map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press', 'state'])
        expect(rows.at(-1)?.text).toBe(`${ENGINE} · 2 notes held · since 09:00 · waits for your prompt`)
        expect(rowsOf(figures({ state: 'held', held: 2, since: DISPATCHED, verdict: { kind: 'interrupt mark' } })).map(r => r.key)).toEqual(['cost', 'model', 'reviews', 'press', 'state'])
      })

      test('no row reads the words of the cause no review sets now, in any state', () => {
        for (const cause of ['refused', 'context overflow', 'usage limit', 'stuck', 'engine error', 'empty answer', 'not dispatched', 'no start', 'no finish', 'unknown'] as const) {
          expect(failing({ cause, verdict: { kind: 'stuck' } })).not.toContain('ended a turn without an answer')
        }
        expect(held({ verdict: { kind: 'interrupt mark' } })).not.toContain('ended a turn without an answer')
      })
    })
  })
})

describe('answerOf', () => {
  test('the answer is the label, then each popup row, one to a line', () => {
    expect(answerOf(figures())).toBe('auditor on ($12, 3%)\nauditor $12.40 since on · session $410.27 · 3% · API list prices\nreviewer model: Haiku 5.5\n14 reviews · 3 notes · last at 14:32, quiet\nclick to switch off')
    expect(answerOf(figures({ state: 'off' }))).toBe('auditor off\noff: no reviews, no figures until switched on\nreviewer model: Haiku 5.5\nclick to switch on\nlifted by: /auditor on')
  })

  test('a failing answer ends with the state row, where the gate waits for nothing', () => {
    expect(answerOf(figures({ state: 'failing', cause: 'not dispatched', held: 1 })).split('\n').at(-1)).toBe('failing: a review could not be handed to a reviewer · 1 note held')
  })

  describe('the line that says what lifts the state', () => {
    const lines = (over: Partial<Figures>): string[] => answerOf(figures(over)).split('\n')
    const FIRST_FAILURE = new Date(2026, 10, 9, 9, 0).getTime()

    test('a backoff names the time of the next try, with its date when it is not today', () => {
      const failing = { state: 'failing', cause: 'engine error', since: FIRST_FAILURE } as const
      expect(lines({ ...failing, verdict: { kind: 'backoff', next: NOW + 10 * MIN } }).slice(-2)).toEqual(['failing: the review stopped on an engine error, no code · since 09:00 · next try 18:10', 'lifted by: the next try, at 18:10'])
      expect(lines({ ...failing, verdict: { kind: 'backoff', next: new Date(2026, 10, 10, 2, 0).getTime() } }).at(-1)).toBe('lifted by: the next try, at Nov 10 02:00')
    })

    test('a failure that will not clear, held notes and the interrupt mark are lifted by the user\'s next prompt, held or not yet held', () => {
      expect(lines({ state: 'failing', cause: 'stuck', verdict: { kind: 'stuck' } }).at(-1)).toBe('lifted by: your next prompt')
      expect(lines({ state: 'held', since: NOW - 40 * MIN, held: 1, verdict: { kind: 'held notes', count: 1 } }).at(-1)).toBe('lifted by: your next prompt')
      expect(lines({ state: 'held', since: NOW - 40 * MIN, verdict: { kind: 'interrupt mark' } }).at(-1)).toBe('lifted by: your next prompt')
      expect(lines({ state: 'on', verdict: { kind: 'interrupt mark' } }).at(-1)).toBe('lifted by: your next prompt')
      expect(lines({ state: 'on', held: 1, verdict: { kind: 'held notes', count: 1 } }).slice(-2)).toEqual(['1 note held for your next prompt', 'lifted by: your next prompt'])
    })

    test('off is lifted by switching on, which is the one line off adds', () => {
      expect(lines({ state: 'off', verdict: { kind: 'off' } }).at(-1)).toBe('lifted by: /auditor on')
      expect(lines({ state: 'off' }).slice(0, -1)).toEqual(['auditor off', 'off: no reviews, no figures until switched on', 'reviewer model: Haiku 5.5', 'click to switch on'])
    })

    test('a state nothing waits on has no such line: the answer ends with its last row', () => {
      expect(lines({}).at(-1)).toBe('click to switch off')
      expect(lines({ verdict: { kind: 'dispatch' } }).at(-1)).toBe('click to switch off')
      expect(lines({ verdict: { kind: 'review open', number: 3 } }).at(-1)).toBe('click to switch off')
      expect(lines({ state: 'held', since: NOW - 40 * MIN, verdict: { kind: 'review open', number: 3 } }).at(-1)).toBe('held: review 3 open since 17:20')
      expect(lines({ state: 'failing', cause: 'engine error', since: NOW - HOUR, verdict: { kind: 'dispatch' } }).at(-1)).toBe('failing: the review stopped on an engine error, no code · since 17:00')
    })

    test('with the clock unread there is no wait to name, so no line', () => {
      expect(lines({ state: 'failing', cause: 'engine error', now: undefined, verdict: undefined }).at(-1)).toBe('failing: the review stopped on an engine error, no code')
    })
  })

  describe('footerWordsOf', () => {
    test('is the label and the popup rows, one to a line, and the answer is those with the lifting line after them', () => {
      const f = figures({ state: 'failing', cause: 'engine error', since: NOW - 3 * HOUR, verdict: { kind: 'stuck' } })
      expect(footerWordsOf(f)).toBe([labelOf(f), ...rowsOf(f).map(row => row.text)].join('\n'))
      expect(answerOf(f)).toBe(`${footerWordsOf(f)}\nlifted by: your next prompt`)
    })

    test('changes with the age and with each row, and is the same for the same figures', () => {
      const f = figures({ state: 'held', since: NOW - 40 * MIN, verdict: { kind: 'interrupt mark' } })
      expect(footerWordsOf(f)).toBe(footerWordsOf({ ...f }))
      expect(footerWordsOf({ ...f, now: NOW + 10_000 })).toBe(footerWordsOf(f))
      expect(footerWordsOf({ ...f, now: NOW + MIN })).not.toBe(footerWordsOf(f))
    })
  })

  test('a partial figure reads the same words in the answer: the label with partial, then the cost row naming every unpriced model', () => {
    expect(answerOf(figures({ spent: 0.75, unpriced: ['A', 'B'] }))).toBe('auditor on ($0.75, partial)\nauditor $0.75 since on · API list prices · partial: no price for A, B\nreviewer model: Haiku 5.5\n14 reviews · 3 notes · last at 14:32, quiet\nclick to switch off')
    expect(answerOf(figures({ state: 'failing', spent: 0.75, unpriced: ['A'], cause: 'engine error' })).split('\n').slice(0, 2)).toEqual(['auditor failing ($0.75, partial)', 'auditor $0.75 since on · API list prices · partial: no price for A'])
  })

  test('an unknown cost reads the same words in the answer: the plain label, then the cost row naming every unpriced model', () => {
    expect(answerOf(figures({ spent: 0, unpriced: ['A', 'B'] })).split('\n').slice(0, 2)).toEqual(['auditor on', 'cost unknown: no price for A, B'])
  })

  test('off reads its own words with unpriced models left over', () => {
    expect(answerOf(figures({ state: 'off', unpriced: ['A'] }))).toBe(answerOf(figures({ state: 'off' })))
  })
})

describe('buttonOf', () => {
  type Node = { type: string; props: Record<string, any> }
  const make = (type: string) => (props: Record<string, any>): Node => ({ type, props })
  const table = { Box: make('Box'), Text: make('Text'), Button: make('Button') } as any
  const drawn = (f: Figures): any => buttonOf(table, 'k', f, () => undefined)

  test('the button carries the label and its key, and the popup sits beside it in a keyed box', () => {
    const box = drawn(figures())
    const [button, popup] = box.props.children
    expect(button).toMatchObject({ type: 'Button', props: { key: 'k', plain: true, dimColor: true, label: 'auditor on ($12, 3%)' } })
    expect(box.props.key).toBe('auditor-box')
    expect(popup.props).toMatchObject({ position: 'absolute', bottom: 1, right: 0, display: 'none', hover: { display: 'flex' }, flexDirection: 'column' })
  })

  test('the popup holds one keyed dim row per wording row, in order', () => {
    const popup = drawn(figures()).props.children[1]
    expect(popup.props.children.map((row: Node) => row.props['key'])).toEqual(['cost', 'model', 'reviews', 'press'])
    expect(popup.props.children[0].props.children[0]).toMatchObject({ type: 'Text', props: { dimColor: true, children: ['auditor $12.40 since on · session $410.27 · 3% · API list prices'] } })
  })

  test('a partial figure is drawn in the label and in the cost row, with no share in either, though a session total is given', () => {
    const [button, popup] = drawn(figures({ spent: 0.75, unpriced: ['A', 'B'] })).props.children
    expect(button.props.label).toBe('auditor on ($0.75, partial)')
    expect(popup.props.children[0].props.children[0]).toMatchObject({ type: 'Text', props: { dimColor: true, children: ['auditor $0.75 since on · API list prices · partial: no price for A, B'] } })
  })

  test('the button carries the age in its label and the popup the state row\'s new clauses', () => {
    const [button, popup] = drawn(figures({ state: 'held', since: NOW - 40 * MIN, held: 1, verdict: { kind: 'held notes', count: 1 } })).props.children
    expect(button.props.label).toBe('auditor held 40m ($12, 3%)')
    const rows: Node[] = popup.props.children
    expect(rows.map(row => row.props['key'])).toEqual(['cost', 'model', 'reviews', 'press', 'state'])
    expect(rows.at(-1)?.props.children[0]).toMatchObject({ type: 'Text', props: { dimColor: true, wrap: 'truncate-end', children: ['1 note held for your next prompt · since 17:20'] } })
  })

  test('a press runs the handler given', () => {
    let pressed = 0
    const box: any = buttonOf(table, 'k', figures(), () => { pressed++ })
    box.props.children[0].props.onPress()
    expect(pressed).toBe(1)
  })
})

describe('silenceWords', () => {
  const FIRST = new Date(2026, 10, 9, 9, 0).getTime()
  const NEXT = new Date(2026, 10, 9, 18, 10).getTime()
  const DISPATCHED = new Date(2026, 10, 9, 17, 20).getTime()
  const words = (s: Silence): string => silenceWords(s, NOW)
  const FAULT: Fault = { class: 'api_error', code: 'overloaded_error', text: 'Overloaded' }
  // The classes whose failures are retried by themselves, so the run tells its wait.
  const WAITING = ['refused', 'context overflow', 'engine error', 'empty answer', 'not dispatched', 'no start', 'no finish', 'unknown'] as const

  test('a failing run that retries on its own names the time of its first failure, its cause, the time of the next try and that the user\'s next prompt tries too', () => {
    expect(words({ kind: 'waiting', since: FIRST, cause: 'engine error', fault: undefined, next: NEXT })).toBe(
      'auditor: reviews failing since 09:00: the review stopped on an engine error, no code. Next try 18:10, or at your next prompt.',
    )
  })

  test('its cause is worded as the footer\'s failing row words it, for every class that retries on its own', () => {
    for (const cause of WAITING) {
      const row = rowsOf(figures({ state: 'failing', cause, fault: FAULT })).at(-1)?.text ?? ''
      expect(row.startsWith('failing: ')).toBe(true)
      expect(words({ kind: 'waiting', since: FIRST, cause, fault: FAULT, next: NEXT })).toBe(`auditor: reviews failing since 09:00: ${row.slice('failing: '.length)}. Next try 18:10, or at your next prompt.`)
    }
  })

  test('a cause that has a code of its own names it, as the footer does', () => {
    expect(words({ kind: 'waiting', since: FIRST, cause: 'engine error', fault: FAULT, next: NEXT })).toContain('failing since 09:00: the review stopped on an engine error: overloaded_error. Next try')
    expect(words({ kind: 'waiting', since: FIRST, cause: 'refused', fault: { class: 'refusal', code: 'test_category', text: 'x' }, next: NEXT })).toContain('failing since 09:00: the model refused the review (test_category). Next try')
  })

  test('a usage limit says the reviews are paused, names the review that hit it and the time of the next try', () => {
    expect(words({ kind: 'usage limit', review: 7, next: NEXT })).toBe('auditor: reviews paused: review 7 hit the usage limit. Next try 18:10, or at your next prompt.')
  })

  test('a failure that will not clear on its own says the reviews are stopped, names the review and its class, and says what the user does', () => {
    const fault: Fault = { class: 'authentication_error', code: 'authentication_failed', text: null }
    expect(words({ kind: 'stuck', review: 7, fault })).toBe('auditor: reviews stopped: review 7 hit authentication_failed, which will not clear on its own. Type a prompt or switch the auditor off and on.')
    expect(words({ kind: 'stuck', review: 7, fault: { class: 'billing_error', code: null, text: null } })).toContain('review 7 hit billing_error, which will not clear')
  })

  test('a stuck failure whose reviewer left nothing of why names no class, and still reads as a sentence', () => {
    expect(words({ kind: 'stuck', review: 7, fault: undefined })).toBe('auditor: reviews stopped: review 7 hit an error, which will not clear on its own. Type a prompt or switch the auditor off and on.')
    expect(words({ kind: 'stuck', review: 7, fault: { class: null, code: null, text: null } })).toContain('review 7 hit an error, which will not clear')
  })

  test('a gate held after the Esc names the time of the latest dispatch and says the next prompt resumes the reviews', () => {
    expect(words({ kind: 'esc', since: DISPATCHED })).toBe('auditor: no review since 17:20: held after your Esc. Your next prompt resumes reviews.')
  })

  test('a gate holding notes names how many wait for the user\'s next prompt, in the singular for one', () => {
    expect(words({ kind: 'notes', since: DISPATCHED, count: 3 })).toBe('auditor: no review since 17:20: 3 notes wait for your next prompt.')
    expect(words({ kind: 'notes', since: DISPATCHED, count: 1 })).toBe('auditor: no review since 17:20: 1 note waits for your next prompt.')
  })

  test('a gate holding a review open past its bound names the review and the time it has been open since', () => {
    expect(words({ kind: 'open', since: DISPATCHED, review: 4 })).toBe('auditor: no review since 17:20: review 4 has been open since 17:20.')
  })

  test('every time shown has its date when it is not today\'s, and not otherwise', () => {
    const old = new Date(2026, 10, 7, 9, 30).getTime()
    const tomorrow = new Date(2026, 10, 10, 2, 0).getTime()
    expect(words({ kind: 'waiting', since: old, cause: 'unknown', fault: undefined, next: tomorrow })).toBe('auditor: reviews failing since Nov 7 09:30: cause unknown; see the debug log. Next try Nov 10 02:00, or at your next prompt.')
    expect(words({ kind: 'usage limit', review: 7, next: tomorrow })).toContain('Next try Nov 10 02:00, or')
    expect(words({ kind: 'esc', since: old })).toBe('auditor: no review since Nov 7 09:30: held after your Esc. Your next prompt resumes reviews.')
    expect(words({ kind: 'open', since: old, review: 4 })).toBe('auditor: no review since Nov 7 09:30: review 4 has been open since Nov 7 09:30.')
  })

  test('every text is at most 180 characters with a two-digit review number and dated times, whatever the cause', () => {
    const since = new Date(2026, 8, 28, 23, 59).getTime()
    const next = new Date(2026, 8, 30, 10, 15).getTime()
    const fault: Fault = { class: 'api_error', code: 'service_unavailable_error', text: 'x'.repeat(300) }
    const texts: string[] = [
      ...WAITING.map(cause => words({ kind: 'waiting', since, cause, fault, next })),
      words({ kind: 'usage limit', review: 99, next }),
      words({ kind: 'stuck', review: 99, fault: { class: 'invalid_request_error', code: 'authentication_failed', text: null } }),
      words({ kind: 'esc', since }),
      words({ kind: 'notes', since, count: 12 }),
      words({ kind: 'open', since, review: 99 }),
    ]
    expect(texts).toHaveLength(WAITING.length + 5)
    for (const text of texts) {
      expect(text.startsWith('auditor: ')).toBe(true)
      expect(Array.from(text).length).toBeLessThanOrEqual(180)
    }
  })

  test('a time is a time of day alone on the clock\'s own day and carries its date on any other, either side of midnight', () => {
    const late = new Date(2026, 10, 9, 23, 50).getTime()
    const after = new Date(2026, 10, 10, 0, 10).getTime()
    expect(silenceWords({ kind: 'esc', since: late }, late + MIN)).toBe('auditor: no review since 23:50: held after your Esc. Your next prompt resumes reviews.')
    expect(silenceWords({ kind: 'esc', since: late }, after)).toBe('auditor: no review since Nov 9 23:50: held after your Esc. Your next prompt resumes reviews.')
  })
})

describe('modelFiguresOf', () => {
  const marked = (current: string, catalog: string[] | undefined, ids: Record<string, string> = {}) => modelFiguresOf(current, choicesOf(catalog, undefined), ids).choices

  test('every choice is shown, the current one, the default and each Fable marked', () => {
    const choices = marked('sonnet', ['claude-fable-5-2'])
    expect(choices.map(c => c.name)).toEqual(['haiku', 'sonnet', 'opus', 'fable', 'claude-fable-5-2'])
    expect(choices.filter(c => c.isCurrent).map(c => c.name)).toEqual(['sonnet'])
    expect(choices.filter(c => c.isDefault).map(c => c.name)).toEqual(['haiku'])
    expect(choices.filter(c => c.isFable).map(c => c.name)).toEqual(['fable', 'claude-fable-5-2'])
  })

  test('an alias with no id yet is not marked, so the default never warns in a fresh install', () => {
    expect(marked('haiku', undefined).filter(c => c.costUnknown)).toEqual([])
  })

  test('a choice is checked at the id the chain gives it: a priced id is not marked, one outside the table is', () => {
    const choices = marked('haiku', ['claude-nosuch-9-9', 'claude-haiku-5-5'], { haiku: 'claude-haiku-5-5-20261001', sonnet: 'claude-nosuch-1-1' })
    expect(choices.filter(c => c.costUnknown).map(c => c.name)).toEqual(['sonnet', 'claude-nosuch-9-9'])
  })

  test('a model the table prices is not marked whichever model it is, and a context-suffixed variant of one is', () => {
    const choices = marked('haiku', ['claude-opus-4-6', 'claude-opus-4-6[1m]', 'claude-haiku-4-5-20251001'])
    expect(choices.filter(c => c.costUnknown).map(c => c.name)).toEqual(['claude-opus-4-6[1m]'])
  })

  test('a current model the list does not offer is marked on no row', () => {
    expect(marked('claude-gone-1-1', undefined).filter(c => c.isCurrent)).toEqual([])
  })
})

describe('modelAnswerOf', () => {
  // The ids are ones the price table never covers, so the answer reads the same as the table grows.
  const figuresOfAnswer = modelFiguresOf('haiku', choicesOf(['claude-fable-9-9', 'claude-nosuch-9-9'], undefined), {})

  test('names the model the reviewer runs on, then every choice with its marks, then how to set one', () => {
    expect(modelAnswerOf(figuresOfAnswer)).toBe(
      [
        'Reviewer model: haiku',
        'Choices:',
        '  haiku (current, default)',
        '  sonnet',
        '  opus',
        '  fable (Fable)',
        '  claude-fable-9-9 (Fable, cost unknown)',
        '  claude-nosuch-9-9 (cost unknown)',
        'Set one with /auditor model <name>.',
      ].join('\n'),
    )
  })

  test('a note on what the command did comes first', () => {
    expect(modelAnswerOf(figuresOfAnswer, 'Set: the next review runs on haiku.').split('\n')[0]).toBe('Set: the next review runs on haiku.')
  })
})
