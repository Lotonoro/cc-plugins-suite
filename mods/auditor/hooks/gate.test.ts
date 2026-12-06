import { describe, expect, test } from 'claude-code/testing'
import type { Conversation, FailCause, GateVerdict, OpenReview } from '../types/index'
import { attemptOf, causeOf, errorLine, failedLine, printGate, verdictOf, withFailure } from './gate'

// A conversation holding only what the gate, its printout and its events read, with nothing holding the gate: the auditor on, entries recorded, no review open, no interrupt mark, no note held, and the turn started by the user's own prompt; no attempt has been counted.
const conversation = (over: Partial<Conversation> = {}): Conversation =>
  ({
    off: false,
    record: { blocks: ['[1] USER: fix the parser\n\n'] },
    interrupted: false,
    pendingNotes: [],
    turnStart: 'user',
    midTurn: false,
    dispatches: 4,
    epoch: 1,
    attempts: 0,
    ...over,
  }) as unknown as Conversation

const open = (number: number, dispatchedAt = 1000): OpenReview => ({ number, record: [], dispatchedAt, nothingWakes: false })

const MINUTE = 60_000
// When the latest failure of the conversations below happened.
const FAILED_AT = 5_000_000

// A conversation whose latest review is the `failures`th to fail in a row, as the failure paths write it, in a turn something other than the user's own prompt started.
const failed = (failing: FailCause, failures: number, over: Partial<Conversation> = {}): Conversation =>
  conversation({ failing, failures, failingSince: FAILED_AT - 90 * MINUTE, failedAt: FAILED_AT, turnStart: 'other', ...over })

// Each condition that holds the gate, in the gate's order, with a conversation change under which it alone holds and the verdict that names it. The failure that holds is a stuck one, which no time ends.
const HOLDS: readonly { over: Partial<Conversation>; verdict: GateVerdict }[] = [
  { over: { off: true }, verdict: { kind: 'off' } },
  { over: { review: open(7) }, verdict: { kind: 'review open', number: 7 } },
  { over: { record: { blocks: [] } }, verdict: { kind: 'nothing recorded' } },
  { over: { interrupted: true }, verdict: { kind: 'interrupt mark' } },
  { over: { pendingNotes: [{ number: 3, text: 'a' }, { number: 4, text: 'b' }] }, verdict: { kind: 'held notes', count: 2 } },
  { over: { failing: 'stuck', failures: 1, failingSince: FAILED_AT, failedAt: FAILED_AT, turnStart: 'other' }, verdict: { kind: 'stuck' } },
]

describe('verdictOf', () => {
  test('a conversation nothing holds gets dispatch', () => {
    expect(verdictOf(conversation(), FAILED_AT)).toEqual({ kind: 'dispatch' })
  })

  for (const { over, verdict } of HOLDS) {
    test(`a conversation where only ${verdict.kind} holds gets ${verdict.kind}`, () => {
      expect(verdictOf(conversation(over), FAILED_AT)).toEqual(verdict)
    })
  }

  test('over every combination of the conditions, the verdict is dispatch when none holds, and else names the earliest in the gate\'s order', () => {
    for (let mask = 0; mask < 1 << HOLDS.length; mask++) {
      const holding = HOLDS.filter((_, i) => (mask & (1 << i)) !== 0)
      const over = Object.assign({}, ...holding.map(h => h.over)) as Partial<Conversation>
      expect(verdictOf(conversation(over), FAILED_AT)).toEqual(holding[0]?.verdict ?? { kind: 'dispatch' })
    }
  })

  test('a conversation stored as not failing holds nothing', () => {
    expect(verdictOf(conversation({ failing: false, turnStart: 'other' }), FAILED_AT)).toEqual({ kind: 'dispatch' })
  })
})

describe('verdictOf after a failed review', () => {
  const TRANSIENT: readonly FailCause[] = ['refused', 'context overflow', 'engine error', 'empty answer', 'not dispatched', 'no start', 'no finish', 'unknown']
  const ALL: readonly FailCause[] = [...TRANSIENT, 'usage limit', 'stuck']
  const OTHER_STARTS = ['other', 'notice', null] as const

  test('the first failure of a class that has an immediate retry is retried at once: it dispatches at the moment of the failure, whatever started the turn', () => {
    for (const failing of TRANSIENT) {
      for (const turnStart of OTHER_STARTS) expect(verdictOf(failed(failing, 1, { turnStart }), FAILED_AT)).toEqual({ kind: 'dispatch' })
    }
  })

  // The minutes each class waits after its failure number 1, 2, 3 and on, judged on the latest failure's time.
  const WAITS: readonly (readonly [string, readonly FailCause[], readonly number[]])[] = [
    ['a class with an immediate retry', TRANSIENT, [0, 10, 20, 40, 60, 60, 60, 60]],
    ['the usage limit', ['usage limit'], [60, 120, 240, 240, 240, 240]],
  ]
  for (const [name, classes, minutes] of WAITS) {
    test(`${name} waits ${minutes.join(', ')} minutes after its failures 1, 2, 3 and on: held with the time of the next try until the wait has passed since the latest failure, dispatched from then`, () => {
      for (const failing of classes) {
        minutes.forEach((wait, i) => {
          const c = failed(failing, i + 1)
          const next = FAILED_AT + wait * MINUTE
          if (wait > 0) {
            expect(verdictOf(c, FAILED_AT)).toEqual({ kind: 'backoff', next })
            expect(verdictOf(c, next - 1)).toEqual({ kind: 'backoff', next })
          }
          expect(verdictOf(c, next)).toEqual({ kind: 'dispatch' })
          expect(verdictOf(c, next + 1)).toEqual({ kind: 'dispatch' })
        })
      }
    })
  }

  test('a run of any length waits the longest wait of its class and no more', () => {
    expect(verdictOf(failed('engine error', 5000), FAILED_AT)).toEqual({ kind: 'backoff', next: FAILED_AT + 60 * MINUTE })
    expect(verdictOf(failed('usage limit', 5000), FAILED_AT)).toEqual({ kind: 'backoff', next: FAILED_AT + 240 * MINUTE })
  })

  test('the wait is the latest failure\'s class\'s, with the count of the run', () => {
    expect(verdictOf(failed('usage limit', 3), FAILED_AT)).toEqual({ kind: 'backoff', next: FAILED_AT + 240 * MINUTE })
    expect(verdictOf(failed('engine error', 3), FAILED_AT)).toEqual({ kind: 'backoff', next: FAILED_AT + 20 * MINUTE })
  })

  test('a failure that will not clear on its own is held at every moment, however long ago it was, with no time of a next try', () => {
    for (const failures of [1, 2, 9]) {
      for (const later of [0, 1, 365 * 86_400_000]) expect(verdictOf(failed('stuck', failures), FAILED_AT + later)).toEqual({ kind: 'stuck' })
    }
  })

  test('a turn the user\'s own prompt started dispatches whatever the wait and the class', () => {
    for (const failing of ALL) expect(verdictOf(failed(failing, 6, { turnStart: 'user' }), FAILED_AT)).toEqual({ kind: 'dispatch' })
  })

  test('a reviewer\'s settle is no turn the user started, whatever start the last turn left: it lifts no wait', () => {
    expect(verdictOf(failed('engine error', 2, { turnStart: 'user' }), FAILED_AT, true)).toEqual({ kind: 'backoff', next: FAILED_AT + 10 * MINUTE })
    expect(verdictOf(failed('usage limit', 1, { turnStart: 'user' }), FAILED_AT, true)).toEqual({ kind: 'backoff', next: FAILED_AT + 60 * MINUTE })
    expect(verdictOf(failed('stuck', 1, { turnStart: 'user' }), FAILED_AT, true)).toEqual({ kind: 'stuck' })
  })

  test('a reviewer\'s settle after a first failure of a class with an immediate retry dispatches it', () => {
    expect(verdictOf(failed('engine error', 1, { turnStart: 'user' }), FAILED_AT, true)).toEqual({ kind: 'dispatch' })
  })

  test('a failure stored before failures were counted is retried at once unless its class never clears on its own, whatever started the turn and whatever the time', () => {
    for (const failing of [true, 'no answer', ...ALL.filter(cause => cause !== 'stuck')] as const) {
      for (const turnStart of OTHER_STARTS) expect(verdictOf(conversation({ failing, turnStart }), FAILED_AT)).toEqual({ kind: 'dispatch' })
    }
  })

  test('a stuck failure stored before failures were counted is held for the user\'s own prompt or the toggle, as one counted is', () => {
    for (const turnStart of OTHER_STARTS) {
      expect(verdictOf(conversation({ failing: 'stuck', turnStart }), FAILED_AT)).toEqual({ kind: 'stuck' })
      expect(verdictOf(conversation({ failing: 'stuck', turnStart }), FAILED_AT + 365 * 86_400_000)).toEqual({ kind: 'stuck' })
    }
    expect(verdictOf(conversation({ failing: 'stuck', turnStart: 'user' }), FAILED_AT)).toEqual({ kind: 'dispatch' })
    expect(verdictOf(conversation({ failing: 'stuck', turnStart: 'user' }), FAILED_AT, true)).toEqual({ kind: 'stuck' })
  })

  test('the higher conditions hold a failed review\'s retry as they hold any dispatch', () => {
    expect(verdictOf(failed('engine error', 1, { off: true }), FAILED_AT)).toEqual({ kind: 'off' })
    expect(verdictOf(failed('engine error', 1, { interrupted: true }), FAILED_AT)).toEqual({ kind: 'interrupt mark' })
    expect(verdictOf(failed('engine error', 2, { pendingNotes: [{ number: 1, text: 'a' }] }), FAILED_AT)).toEqual({ kind: 'held notes', count: 1 })
    expect(verdictOf(failed('engine error', 1, { record: { blocks: [] } }), FAILED_AT)).toEqual({ kind: 'nothing recorded' })
  })
})

describe('causeOf', () => {
  test('a conversation that is not failing has no cause', () => {
    expect(causeOf(conversation())).toBeUndefined()
    expect(causeOf(conversation({ failing: false }))).toBeUndefined()
  })

  test('a failure has its own cause, whichever class it holds', () => {
    for (const cause of ['refused', 'context overflow', 'usage limit', 'stuck', 'engine error', 'empty answer', 'not dispatched', 'no start', 'no finish', 'unknown'] as const) {
      expect(causeOf(conversation({ failing: cause }))).toBe(cause)
    }
  })

  test('a failure stored before causes existed has the unknown cause', () => {
    expect(causeOf(conversation({ failing: true }))).toBe('unknown')
  })

  test('a failure stored as the cause no answer, which no review sets now, has the engine error cause, never none', () => {
    expect(causeOf(conversation({ failing: 'no answer' }))).toBe('engine error')
  })
})

describe('printGate', () => {
  const NOW = new Date(2026, 11, 5, 15, 0).getTime()
  // The printout's lines for a conversation read at NOW, in session s1.
  const lines = (over: Partial<Conversation> = {}): string[] => printGate(conversation(over), NOW, 's1').split('\n')

  test('a conversation nothing holds prints dispatch, then each field', () => {
    expect(printGate(conversation(), NOW, 's1')).toBe(
      [
        'gate: dispatch',
        'off: no',
        'open review: none',
        'record entries: 1',
        'interrupt mark: no',
        'held notes: 0',
        'failing: no',
        'turn start: user',
        'mid-turn: no',
        'dispatches: 4',
        'epoch: 1',
        'last completed review: none',
        'session: s1',
      ].join('\n'),
    )
  })

  test('a conversation backing off after a failed review prints the time of the next try, its cause, the turn start, the counts and the last review\'s date and time', () => {
    const failedAt = new Date(2026, 11, 5, 14, 55).getTime()
    const over = { failing: 'engine error', failures: 2, failingSince: failedAt - 5 * MINUTE, failedAt, turnStart: 'other', dispatches: 12, epoch: 2, last: { at: new Date(2026, 11, 2, 14, 3).getTime(), note: true } } as const
    expect(printGate(conversation(over), NOW, 's1')).toBe(
      [
        'gate: holds: backoff after a failed review, next try 2026-12-05 15:05',
        'off: no',
        'open review: none',
        'record entries: 1',
        'interrupt mark: no',
        'held notes: 0',
        'failing: yes, cause engine error',
        'turn start: other',
        'mid-turn: no',
        'dispatches: 12',
        'epoch: 2',
        'last completed review: 2026-12-02 14:03',
        'session: s1',
      ].join('\n'),
    )
  })

  test('a failed review whose wait has passed prints dispatch, and one that never clears on its own prints that only the user\'s prompt or the toggle dispatches again', () => {
    const failedAt = new Date(2026, 11, 5, 14, 40).getTime()
    expect(lines({ failing: 'engine error', failures: 2, failedAt, failingSince: failedAt, turnStart: 'other' })[0]).toBe('gate: dispatch')
    expect(lines({ failing: 'stuck', failures: 1, failedAt, failingSince: failedAt, turnStart: 'other' })[0]).toBe("gate: holds: failed review that will not clear on its own, waits for the user's own prompt or the toggle")
  })

  test('a backoff judged with no clock reading is judged at the failure, and says the clock was unread', () => {
    const failedAt = new Date(2026, 11, 5, 14, 55).getTime()
    const printed = printGate(conversation({ failing: 'engine error', failures: 2, failingSince: failedAt, failedAt, turnStart: 'other' }), undefined, 's1').split('\n')
    expect(printed[0]).toBe('gate: holds: backoff after a failed review, next try 2026-12-05 15:05 (clock unread)')
  })

  test('a failure stored before failures were counted prints dispatch', () => {
    expect(lines({ failing: true, turnStart: 'other' })[0]).toBe('gate: dispatch')
    expect(printGate(conversation({ failing: 'engine error', turnStart: 'other' }), undefined, 's1').split('\n')[0]).toBe('gate: dispatch')
  })

  test('a stuck failure stored before failures were counted prints that only the user\'s prompt or the toggle dispatches again', () => {
    expect(lines({ failing: 'stuck', turnStart: 'other' })[0]).toBe("gate: holds: failed review that will not clear on its own, waits for the user's own prompt or the toggle")
  })

  test('off prints the verdict off and the field, and the rest as they stand', () => {
    const printed = lines({ off: true })
    expect(printed[0]).toBe('gate: holds: off')
    expect(printed).toContain('off: yes')
    expect(printed).toContain('record entries: 1')
  })

  test('held notes print their count in the verdict and in their field, the verdict in the singular for one', () => {
    const printed = (n: number): string[] => lines({ pendingNotes: Array.from({ length: n }, (_, i) => ({ number: i + 1, text: 'a' })) }).filter(l => l.startsWith('gate:') || l.startsWith('held notes:'))
    expect(printed(1)).toEqual(['gate: holds: 1 held note', 'held notes: 1'])
    expect(printed(2)).toEqual(['gate: holds: 2 held notes', 'held notes: 2'])
  })

  test('an open review prints its number in the verdict, and its number and age in its field', () => {
    const printed = lines({ review: open(7, NOW - 12 * 60_000 - 5_000) })
    expect(printed[0]).toBe('gate: holds: review 7 open')
    expect(printed).toContain('open review: 7, 12 min old')
  })

  test('an age is read in the largest unit it fills, whole', () => {
    const reviewLine = (ageMs: number): string | undefined => lines({ review: open(7, NOW - ageMs) }).find(l => l.startsWith('open review:'))
    expect(reviewLine(0)).toBe('open review: 7, 0 s old')
    expect(reviewLine(59_999)).toBe('open review: 7, 59 s old')
    expect(reviewLine(60_000)).toBe('open review: 7, 1 min old')
    expect(reviewLine(3_599_999)).toBe('open review: 7, 59 min old')
    expect(reviewLine(3_600_000)).toBe('open review: 7, 1 h old')
    expect(reviewLine(86_399_999)).toBe('open review: 7, 23 h old')
    expect(reviewLine(86_400_000)).toBe('open review: 7, 1 d old')
    expect(reviewLine(3 * 86_400_000 + 7_200_000)).toBe('open review: 7, 3 d old')
  })

  test('a review dispatched after the clock\'s reading prints an age of zero, not a negative one', () => {
    expect(lines({ review: open(7, NOW + 3000) })).toContain('open review: 7, 0 s old')
  })

  test('an age or a session id that was not read prints unread', () => {
    const printed = printGate(conversation({ review: open(7) }), undefined, undefined).split('\n')
    expect(printed).toContain('open review: 7, age unread')
    expect(printed).toContain('session: unread')
  })

  test('the last completed review prints its date and time in the host\'s local time, each part padded', () => {
    expect(lines({ last: { at: new Date(2026, 0, 5, 3, 7).getTime(), note: false } })).toContain('last completed review: 2026-01-05 03:07')
  })

  test('a failure stored before causes existed prints the unknown cause, and no turn start prints none', () => {
    const printed = lines({ failing: true, turnStart: null })
    expect(printed).toContain('failing: yes, cause unknown')
    expect(printed).toContain('turn start: none')
  })

  test('a failure stored as the cause no answer prints the engine error cause', () => {
    expect(lines({ failing: 'no answer' })).toContain('failing: yes, cause engine error')
  })

  test('mid-turn prints yes while the worker is in a turn', () => {
    expect(lines({ midTurn: true })).toContain('mid-turn: yes')
  })

  test('every field is printed whatever holds the gate: with every condition holding, the first names the verdict and each field shows its own', () => {
    const everything = Object.assign({}, ...HOLDS.map(h => h.over), { review: open(7, NOW - 90_000), midTurn: true }) as Partial<Conversation>
    expect(lines(everything)).toEqual([
      'gate: holds: off',
      'off: yes',
      'open review: 7, 1 min old',
      'record entries: 0',
      'interrupt mark: yes',
      'held notes: 2',
      'failing: yes, cause stuck',
      'turn start: other',
      'mid-turn: yes',
      'dispatches: 4',
      'epoch: 1',
      'last completed review: none',
      'session: s1',
    ])
  })
})

describe('attemptOf', () => {
  const AT = 5000
  const DISPATCH: GateVerdict = { kind: 'dispatch' }
  const NOTHING: GateVerdict = { kind: 'nothing recorded' }
  const OPEN_7: GateVerdict = { kind: 'review open', number: 7 }

  test('an attempt that dispatches writes a line with the time, the dispatch count it judged, the verdict and the number of the review it dispatches', () => {
    expect(attemptOf(conversation({ dispatches: 4 }), DISPATCH, AT)).toEqual({
      line: { at: AT, event: 'attempt', dispatches: 4, verdict: DISPATCH, review: 5, attempts: 0 },
      kept: { lastVerdict: DISPATCH, attempts: 0 },
    })
  })

  test('the first attempt of a conversation writes a line whatever holds the gate, with no review number', () => {
    for (const { verdict } of HOLDS) {
      expect(attemptOf(conversation(), verdict, AT)).toEqual({
        line: { at: AT, event: 'attempt', dispatches: 4, verdict, review: null, attempts: 0 },
        kept: { lastVerdict: verdict, attempts: 0 },
      })
    }
  })

  test('an attempt held by the verdict of the last line writes nothing, and is counted', () => {
    expect(attemptOf(conversation({ lastVerdict: OPEN_7, attempts: 2 }), OPEN_7, AT)).toEqual({ line: undefined, kept: { lastVerdict: OPEN_7, attempts: 3 } })
  })

  test('an attempt whose verdict differs from the last line\'s writes a line that counts the attempts in between, and counts from none again', () => {
    expect(attemptOf(conversation({ lastVerdict: OPEN_7, attempts: 3 }), NOTHING, AT)).toEqual({
      line: { at: AT, event: 'attempt', dispatches: 4, verdict: NOTHING, review: null, attempts: 3 },
      kept: { lastVerdict: NOTHING, attempts: 0 },
    })
  })

  test('a verdict of the same kind with another review number, another count or another time of the next try is a different verdict', () => {
    const number = attemptOf(conversation({ lastVerdict: OPEN_7, attempts: 1 }), { kind: 'review open', number: 8 }, AT)
    expect(number.line).toMatchObject({ verdict: { kind: 'review open', number: 8 }, attempts: 1 })
    const count = attemptOf(conversation({ lastVerdict: { kind: 'held notes', count: 1 }, attempts: 1 }), { kind: 'held notes', count: 2 }, AT)
    expect(count.line).toMatchObject({ verdict: { kind: 'held notes', count: 2 }, attempts: 1 })
    const next = attemptOf(conversation({ lastVerdict: { kind: 'backoff', next: 100 }, attempts: 1 }), { kind: 'backoff', next: 200 }, AT)
    expect(next.line).toMatchObject({ verdict: { kind: 'backoff', next: 200 }, attempts: 1 })
  })

  test('an attempt held again by a backoff with the same time of the next try, or by a stuck failure, writes nothing and is counted', () => {
    const wait: GateVerdict = { kind: 'backoff', next: 100 }
    expect(attemptOf(conversation({ lastVerdict: wait, attempts: 2 }), wait, AT)).toEqual({ line: undefined, kept: { lastVerdict: wait, attempts: 3 } })
    const stuck: GateVerdict = { kind: 'stuck' }
    expect(attemptOf(conversation({ lastVerdict: stuck, attempts: 0 }), stuck, AT)).toEqual({ line: undefined, kept: { lastVerdict: stuck, attempts: 1 } })
  })

  test('an attempt that dispatches writes a line even where the last line was a dispatch too, and counts the attempts in between', () => {
    expect(attemptOf(conversation({ lastVerdict: DISPATCH, attempts: 1 }), DISPATCH, AT)).toMatchObject({ line: { verdict: DISPATCH, review: 5, attempts: 1 }, kept: { lastVerdict: DISPATCH, attempts: 0 } })
  })

  test('over a run of attempts, a line is written at each change of verdict and at each dispatch, each counting the attempts since the line before', () => {
    const held: GateVerdict = { kind: 'held notes', count: 2 }
    const run: GateVerdict[] = [held, held, NOTHING, NOTHING, NOTHING, DISPATCH, DISPATCH, held]
    let kept: Pick<Conversation, 'lastVerdict' | 'attempts'> = { attempts: 0 }
    const written: { at: number; attempts: number }[] = []
    run.forEach((verdict, i) => {
      const attempt = attemptOf(conversation(kept), verdict, i)
      if (attempt.line?.event === 'attempt') written.push({ at: attempt.line.at, attempts: attempt.line.attempts })
      kept = attempt.kept
    })
    expect(written).toEqual([{ at: 0, attempts: 0 }, { at: 2, attempts: 1 }, { at: 5, attempts: 2 }, { at: 6, attempts: 0 }, { at: 7, attempts: 0 }])
  })

  test('a line holds the time, the count, the verdict, the review and the attempts, and nothing else', () => {
    const { line } = attemptOf(conversation({ record: { blocks: ['[1] USER: a secret\n\n'] }, lastMessage: 'a secret too' } as Partial<Conversation>), DISPATCH, AT)
    expect(Object.keys(line ?? {}).sort()).toEqual(['at', 'attempts', 'dispatches', 'event', 'review', 'verdict'])
    expect(JSON.stringify(line)).not.toContain('secret')
  })
})

describe('failedLine and errorLine', () => {
  const AT_FAILED = 6000
  const LONG = `${'x'.repeat(300)}${'y'.repeat(700)}`

  test('a failed review\'s line holds the time, the review that failed and the reason', () => {
    expect(failedLine(AT_FAILED, 3, 'reviewer ended its turn with an empty answer')).toEqual({ at: AT_FAILED, event: 'failed', review: 3, reason: 'reviewer ended its turn with an empty answer' })
  })

  test('a dispatch error\'s line holds the time and the message, and the time is null where the clock could not be read', () => {
    expect(errorLine(AT_FAILED, 'spawn broke')).toEqual({ at: AT_FAILED, event: 'error', message: 'spawn broke' })
    expect(errorLine(null, 'clock unavailable')).toEqual({ at: null, event: 'error', message: 'clock unavailable' })
  })

  test('a reason or a message of 1,000 characters is kept as its first 300, and the cut is counted', () => {
    expect(failedLine(AT_FAILED, 1, LONG)).toMatchObject({ reason: `${'x'.repeat(300)} …+700 characters` })
    expect(errorLine(AT_FAILED, LONG)).toMatchObject({ message: `${'x'.repeat(300)} …+700 characters` })
  })

  test('a text of exactly 300 characters is kept whole, and one of 301 is cut by one', () => {
    expect(failedLine(AT_FAILED, 1, 'x'.repeat(300))).toMatchObject({ reason: 'x'.repeat(300) })
    expect(errorLine(AT_FAILED, 'x'.repeat(301))).toMatchObject({ message: `${'x'.repeat(300)} …+1 characters` })
  })
})

describe('withFailure', () => {
  test('a failure that gives back no slice keeps the size of the slice the run failed on, and one that gives back a slice sets it again', () => {
    const first = withFailure(conversation(), 'engine error', undefined, FAILED_AT, ['a'.repeat(1000)])
    expect(first.failedBytes).toBe(1000)
    const second = withFailure(first, 'not dispatched', undefined, FAILED_AT + MINUTE, undefined)
    expect(second.failedBytes).toBe(1000)
    expect(second.failures).toBe(2)
    expect(withFailure(second, 'engine error', undefined, FAILED_AT + 2 * MINUTE, ['a'.repeat(500)]).failedBytes).toBe(500)
  })
})
