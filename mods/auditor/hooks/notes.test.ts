import { describe, expect, test } from 'claude-code/testing'
import type { Conversation, Fault, OpenReview } from '../types/index'
import { ESCALATION, QUIET, STALL, admitSend, committedNudge, countsForPrompt, decideRefusal, endClassOf, faultKey, followUpText, frameNote, isStoppedRefusal, marksOf, readSend, reviewLine, settleOutcome } from './notes'
import type { Refusal, Slot } from './notes'
import { REVIEWER_PROMPT } from './prompt'

// Review 3's open slot, empty, from a brief that said nothing will wake the worker unless told otherwise.
const OPEN = (over: Partial<Slot> = {}): Slot => ({ number: 3, nothingWakes: true, ...over })
const SENT = (text: string, to = 'main') => readSend(to, text)

describe('readSend', () => {
  test('a note to main reads its number, its body, and no marks', () => {
    expect(SENT('auditor, review 3:\na.ts:4 swallows it.')).toEqual({ toMain: true, number: 3, body: 'a.ts:4 swallows it.', quiet: false, escalation: false, stall: false })
  })

  test('the body keeps every line, trimmed', () => {
    expect(SENT('\n auditor, review 3:\n\n  a.ts:4 swallows it.\n\nb.ts:2 also.\n').body).toBe('a.ts:4 swallows it.\n\nb.ts:2 also.')
  })

  test('the review line may open the first line, with the body after it', () => {
    expect(SENT('auditor, review 57: Escalation: auth.')).toMatchObject({ number: 57, body: 'Escalation: auth.', escalation: true })
  })

  test('copies of the review line after the first are set aside, so a marker after them still counts', () => {
    expect(SENT('auditor, review 3:\nauditor, review 3:\n\nStalled: nothing wakes you.')).toMatchObject({ number: 3, body: 'Stalled: nothing wakes you.', stall: true })
  })

  test('a review line mentioned mid-note is kept', () => {
    expect(SENT('auditor, review 3:\na.ts:4 swallows it.\nauditor, review 2:\nb.ts:2 also.').body).toBe('a.ts:4 swallows it.\nauditor, review 2:\nb.ts:2 also.')
  })

  test('a text with no opening review line has no number, and its body is the text', () => {
    expect(SENT('a.ts:4 swallows it. auditor, review 3:')).toMatchObject({ number: null, body: 'a.ts:4 swallows it. auditor, review 3:' })
  })

  test('the quiet status after the review line is quiet; a near miss is not', () => {
    expect(SENT('auditor, review 3:\n  Nothing to note.\n')).toMatchObject({ quiet: true })
    expect(SENT('auditor, review 3:\nNothing to note, but a.ts:4 swallows it.')).toMatchObject({ quiet: false })
  })

  test('only an address that is exactly main goes to main', () => {
    for (const to of ['Main', 'main ', 'other-agent', 'team-lead']) expect(SENT('auditor, review 3:\nx', to).toMain).toBe(false)
  })

  test('a mark counts only where it opens the body', () => {
    expect(SENT('auditor, review 3:\na.ts:4 swallows it. Escalation: not at the start. Stalled: neither.')).toMatchObject({ escalation: false, stall: false })
  })
})

describe('marksOf', () => {
  test('reads a stored body\'s marks', () => {
    expect(marksOf('Escalation: auth.')).toEqual({ escalation: true, stall: false })
    expect(marksOf('Stalled: you ended the turn.')).toEqual({ escalation: false, stall: true })
    expect(marksOf('a.ts:4 swallows it.')).toEqual({ escalation: false, stall: false })
  })
})

describe('countsForPrompt', () => {
  test('a review dispatched after the user\'s latest own prompt counts for it, and one dispatched before it or at it does not', () => {
    expect(countsForPrompt({ dispatchesAtPrompt: 2 }, 3)).toBe(true)
    expect(countsForPrompt({ dispatchesAtPrompt: 2 }, 2)).toBe(false)
    expect(countsForPrompt({ dispatchesAtPrompt: 2 }, 1)).toBe(false)
  })
})

describe('committedNudge', () => {
  // Review 3 is open, dispatched after the user's latest own prompt unless told otherwise (that prompt came after review 2).
  const standing = (over: Partial<Pick<Conversation, 'nudged' | 'dispatchesAtPrompt'>> = {}, note?: string): Pick<Conversation, 'nudged' | 'review' | 'dispatchesAtPrompt'> =>
    ({ nudged: false, dispatchesAtPrompt: 2, review: { number: 3, record: [], dispatchedAt: 1, nothingWakes: true, ...(note === undefined ? {} : { note }) }, ...over })

  test('no guard and no note in the open review\'s slot is no nudge', () => {
    expect(committedNudge(standing())).toBe(false)
    expect(committedNudge({ nudged: false, dispatchesAtPrompt: 0, review: undefined })).toBe(false)
  })

  test('the guard set is a nudge, with or without an open review', () => {
    expect(committedNudge(standing({ nudged: true }))).toBe(true)
    expect(committedNudge({ nudged: true, dispatchesAtPrompt: 0, review: undefined })).toBe(true)
  })

  test('a stall note admitted into the slot of a review dispatched since the user\'s latest own prompt is a nudge, before it is booked', () => {
    expect(committedNudge(standing({}, 'Stalled: you said you would update the config.'))).toBe(true)
  })

  test('a stall note in the slot of a review dispatched before the user\'s latest own prompt is not: booked, it would set no guard', () => {
    expect(committedNudge(standing({ dispatchesAtPrompt: 3 }, 'Stalled: you said you would update the config.'))).toBe(false)
    expect(committedNudge(standing({ dispatchesAtPrompt: 5 }, 'Stalled: you said you would update the config.'))).toBe(false)
  })

  test('a body in the slot that is not a stall note is not a nudge', () => {
    expect(committedNudge(standing({}, 'a.ts:4 swallows it.'))).toBe(false)
    expect(committedNudge(standing({}, 'Escalation: auth.'))).toBe(false)
  })
})

describe('admitSend', () => {
  // `committed`: whether a nudge has gone out to the worker this prompt (`committedNudge`).
  const refused = (text: string, review: Slot | undefined, to = 'main', committed = false): string => {
    const verdict = admitSend(SENT(text, to), review, 7, committed)
    if (verdict.admitted) throw new Error('admitted')
    return verdict.reason
  }

  test('a note for the open review, to main, into an empty slot is admitted at the given epoch', () => {
    expect(admitSend(SENT('auditor, review 3:\na.ts:4 swallows it.'), OPEN(), 7, false)).toEqual({ admitted: true, number: 3, epoch: 7 })
  })

  test('with no open review, a send is refused', () => {
    expect(refused('auditor, review 3:\nx', undefined)).toContain('no review open')
  })

  test('a send with no review line is refused, and the reason does not name the open review\'s number', () => {
    const reason = refused('a.ts:4 swallows it.', OPEN())
    expect(reason).toContain('auditor, review N:')
    expect(reason).not.toContain('3')
  })

  test('a send naming another review\'s number is refused', () => {
    expect(refused('auditor, review 2:\nx', OPEN())).toContain('review 2 is not the open review')
  })

  test('a send to anyone but main is refused', () => {
    expect(refused('auditor, review 3:\nx', OPEN(), 'team-lead')).toContain('"main" only')
  })

  test('an empty or whitespace body is refused', () => {
    expect(refused('auditor, review 3:', OPEN())).toContain('nothing after its review line')
    expect(refused('auditor, review 3:\n \n\t', OPEN())).toContain('nothing after its review line')
  })

  test('the quiet status is refused', () => {
    expect(refused('auditor, review 3:\nNothing to note.', OPEN())).toContain('a quiet review sends nothing')
  })

  test('a second note into a filled slot is refused', () => {
    expect(refused('auditor, review 3:\nb.ts:1 too.', OPEN({ note: 'a.ts:4 swallows it.' }))).toContain('one note already')
  })

  test('a stall note is refused from a review whose brief did not say nothing will wake the worker, and admitted from one that did', () => {
    expect(refused('auditor, review 3:\nStalled: x.', OPEN({ nothingWakes: false }))).toContain('sends no "Stalled:" note')
    expect(admitSend(SENT('auditor, review 3:\nStalled: x.'), OPEN(), 7, false)).toMatchObject({ admitted: true })
  })

  test('a stall note is refused while a nudge has gone out to the worker this prompt, and admitted while none has', () => {
    expect(refused('auditor, review 3:\nStalled: x.', OPEN(), 'main', true)).toContain('a nudge already went out to the worker this prompt')
    expect(admitSend(SENT('auditor, review 3:\nStalled: x.'), OPEN(), 7, false)).toEqual({ admitted: true, number: 3, epoch: 7 })
  })

  test('a note that is not a stall note is admitted whether or not a nudge has gone out', () => {
    expect(admitSend(SENT('auditor, review 3:\na.ts:4 swallows it.'), OPEN(), 7, true)).toMatchObject({ admitted: true })
    expect(admitSend(SENT('auditor, review 3:\nEscalation: auth.'), OPEN(), 7, true)).toMatchObject({ admitted: true })
  })

  test('a stall note from a review whose brief did not say nothing will wake the worker is refused for that, whatever the nudge', () => {
    expect(refused('auditor, review 3:\nStalled: x.', OPEN({ nothingWakes: false }), 'main', true)).toContain('did not say nothing will wake the worker')
  })
})

describe('isStoppedRefusal', () => {
  test('both measured wordings, naming main and naming a teammate, are the stopped-session refusal', () => {
    expect(isStoppedRefusal('The main conversation was not messaged: the session was stopped and nobody has sent input since.')).toBe(true)
    expect(isStoppedRefusal('Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.')).toBe(true)
  })

  test('another refusal is not, nor a near miss of the tail', () => {
    expect(isStoppedRefusal('main is gone')).toBe(false)
    expect(isStoppedRefusal('the session was stopped')).toBe(false)
    expect(isStoppedRefusal('Not sent: a plugin hook refused it (no)')).toBe(false)
  })
})

describe('decideRefusal', () => {
  const STOPPED = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  // Review 3 is open at epoch 7, its slot filled when the note was admitted (the gate) or still empty (the follow-up).
  const conversation = (over: Partial<Conversation> = {}, review: Partial<OpenReview> = {}): Conversation =>
    ({ epoch: 7, interrupted: false, pendingNotes: [], memory: [], review: { number: 3, record: [], dispatchedAt: 1, nothingWakes: true, ...review }, ...over }) as unknown as Conversation
  const booked = (c: Conversation): Conversation => ({ ...c, memory: [...c.memory, { number: 3, text: 'booked' }] })
  const NOTE = SENT('auditor, review 3:\na.ts:4 swallows it.')
  const refusal = (over: Partial<Refusal> = {}): Refusal => ({ number: 3, epoch: 7, sent: NOTE, reason: 'main is gone', filling: false, ...over })

  test('a note refused with the stopped-session wording is held with its booking, on the held list, its slot kept', () => {
    const c = conversation({}, { note: 'a.ts:4 swallows it.' })
    const decided = decideRefusal(c, refusal({ reason: STOPPED }), booked)
    expect(decided.outcome).toBe('hold')
    expect(decided.next).toMatchObject({ pendingNotes: [{ number: 3, text: 'a.ts:4 swallows it.' }], memory: [{ number: 3, text: 'booked' }], review: { note: 'a.ts:4 swallows it.' } })
    expect(decided.next.review).not.toHaveProperty('delivered')
  })

  test('another refusal is held while the interrupt mark is set, and releases the slot while it is not', () => {
    const c = conversation({}, { note: 'a.ts:4 swallows it.' })
    expect(decideRefusal({ ...c, interrupted: true }, refusal(), booked).outcome).toBe('hold')
    const released = decideRefusal(c, refusal(), booked)
    expect(released.outcome).toBe('release')
    expect(released.next.review).not.toHaveProperty('note')
    expect(released.next.pendingNotes).toEqual([])
  })

  test('a send that threw has no reason, so it releases whatever the mark', () => {
    const c = conversation({ interrupted: true }, { note: 'a.ts:4 swallows it.' })
    expect(decideRefusal(c, refusal({ reason: undefined }), booked).outcome).toBe('release')
  })

  test('a release clears only the send\'s own review\'s slot', () => {
    const c = conversation({}, { number: 4, note: 'later review\'s note.' })
    const decided = decideRefusal(c, refusal(), booked)
    expect(decided.outcome).toBe('release')
    expect(decided.next).toBe(c)
  })

  test('a hold under an older epoch is stale: nothing is written', () => {
    const c = conversation({ epoch: 8 }, { note: 'a.ts:4 swallows it.' })
    const decided = decideRefusal(c, refusal({ reason: STOPPED }), booked)
    expect(decided).toMatchObject({ outcome: 'hold', stale: true })
    expect(decided.next).toBe(c)
  })

  test('the follow-up\'s note is admitted into the empty slot and held when a signal is there', () => {
    const decided = decideRefusal(conversation(), refusal({ reason: STOPPED, filling: true }), booked)
    expect(decided.outcome).toBe('hold')
    expect(decided.next).toMatchObject({ pendingNotes: [{ number: 3, text: 'a.ts:4 swallows it.' }], review: { note: 'a.ts:4 swallows it.' } })
    expect(decideRefusal(conversation({ interrupted: true }), refusal({ filling: true }), booked).outcome).toBe('hold')
  })

  test('the follow-up with neither signal never touches the slot', () => {
    const c = conversation()
    const decided = decideRefusal(c, refusal({ filling: true }), booked)
    expect(decided.outcome).toBe('untouched')
    expect(decided.next).toBe(c)
  })

  test('the follow-up\'s note admission refuses is not held, and admission\'s reason comes back', () => {
    const c = conversation({}, { nothingWakes: false })
    const decided = decideRefusal(c, refusal({ reason: STOPPED, filling: true, sent: SENT('auditor, review 3:\nStalled: x.') }), booked)
    expect(decided.outcome).toBe('untouched')
    expect(decided.refused).toContain('sends no "Stalled:" note')
    expect(decided.next).toBe(c)
  })

  test('the follow-up\'s stall note is not held once a nudge has gone out to the worker this prompt, and admission\'s reason comes back', () => {
    const STALL_NOTE = SENT('auditor, review 3:\nStalled: x.')
    const c = conversation({ nudged: true })
    const decided = decideRefusal(c, refusal({ reason: STOPPED, filling: true, sent: STALL_NOTE }), booked)
    expect(decided.outcome).toBe('untouched')
    expect(decided.refused).toContain('a nudge already went out to the worker this prompt')
    expect(decided.next).toBe(c)
    expect(decideRefusal(conversation({ nudged: false }), refusal({ reason: STOPPED, filling: true, sent: STALL_NOTE }), booked).outcome).toBe('hold')
  })

  test('the follow-up under an older epoch fills no slot and holds nothing', () => {
    const c = conversation({ epoch: 8 })
    const decided = decideRefusal(c, refusal({ reason: STOPPED, filling: true }), booked)
    expect(decided.outcome).toBe('untouched')
    expect(decided.next).toBe(c)
  })
})

describe('settleOutcome', () => {
  // Review 4's turn end, with no note booked and no follow-up yet unless told otherwise.
  const END = (answer: string, over: Partial<Parameters<typeof settleOutcome>[0]> = {}) => settleOutcome({ note: undefined, number: 4, followedUp: false, reason: 'answer', answer, ...over })

  test('a booked note completes the review with it, whatever the turn end, and logs no answer', () => {
    expect(END('Sent.', { note: 'a.ts:4 swallows it.' })).toEqual({ status: 'complete', note: 'a.ts:4 swallows it.', logAnswer: false })
    expect(END('', { note: 'a.ts:4 swallows it.', reason: 'aborted' })).toEqual({ status: 'complete', note: 'a.ts:4 swallows it.', logAnswer: false })
    expect(END('auditor, review 4:\na.ts:4 swallows it.', { note: 'a.ts:4 swallows it.' })).toEqual({ status: 'complete', note: 'a.ts:4 swallows it.', logAnswer: false })
  })

  test('no note and a non-empty answer completes the review quiet, logged only when it is not the quiet status; an empty answer, a copied review line alone included, is incomplete', () => {
    expect(END('')).toEqual({ status: 'incomplete' })
    expect(END(' \n\t')).toEqual({ status: 'incomplete' })
    expect(END('auditor, review 4:\n  ')).toEqual({ status: 'incomplete' })
    expect(END(' Nothing to note.\n')).toEqual({ status: 'complete', note: null, logAnswer: false })
    expect(END('auditor, review 4:\nNothing to note.')).toEqual({ status: 'complete', note: null, logAnswer: false })
    expect(END('a.ts:4 swallows it.')).toEqual({ status: 'complete', note: null, logAnswer: true })
  })

  test('a note written as the answer, opening with the review\'s own line, gets the follow-up, a padded quiet status included', () => {
    expect(END('auditor, review 4:\na.ts:4 swallows it.')).toEqual({ status: 'follow-up' })
    expect(END('  auditor, review 4: a.ts:4 swallows it.')).toEqual({ status: 'follow-up' })
    expect(END('auditor, review 4:\nNothing to note. The worker left a.ts:4 as it was.')).toEqual({ status: 'follow-up' })
  })

  test('an answer without the review\'s own line, with an empty or exactly quiet body, or after the follow-up, settles without one', () => {
    expect(END('a.ts:4 swallows it. auditor, review 4:')).toEqual({ status: 'complete', note: null, logAnswer: true })
    expect(END('auditor, review 3:\na.ts:4 swallows it.')).toEqual({ status: 'complete', note: null, logAnswer: true })
    expect(END('auditor, review 4:\n Nothing to note. ')).toEqual({ status: 'complete', note: null, logAnswer: false })
    expect(END('auditor, review 4:')).toEqual({ status: 'incomplete' })
    expect(END('auditor, review 4:\na.ts:4 swallows it.', { followedUp: true })).toEqual({ status: 'complete', note: null, logAnswer: true })
    expect(END('Nothing to note.', { followedUp: true })).toEqual({ status: 'complete', note: null, logAnswer: false })
    expect(END('auditor, review 4:\na.ts:4 swallows it.', { reason: 'aborted' })).toEqual({ status: 'incomplete' })
  })

  test('no note and any other end fails the review', () => {
    expect(END('a.ts:4', { reason: 'aborted' })).toEqual({ status: 'incomplete' })
    expect(END('', { reason: 'error' })).toEqual({ status: 'incomplete' })
  })
})

describe('endClassOf', () => {
  // What a read of the reviewer's transcript gave: the keys the line carried, the others null.
  const fault = (over: Partial<Fault> = {}): Fault => ({ class: null, code: null, text: null, ...over })

  test('an aborted turn end is an interruption, a class of its own that is no failure cause', () => {
    expect(endClassOf('aborted', undefined)).toBe('interrupted')
  })

  test('a refusal is refused, whatever its category', () => {
    expect(endClassOf('refusal', fault({ class: 'refusal', code: 'cyber', text: 'no' }))).toBe('refused')
    expect(endClassOf('refusal', fault({ class: 'refusal' }))).toBe('refused')
    expect(endClassOf('refusal', undefined)).toBe('refused')
  })

  test('an answer turn end that did not complete its review is an empty answer', () => {
    expect(endClassOf('answer', undefined)).toBe('empty answer')
  })

  test('an error whose code is autocompact_thrashing is a context overflow, though its class is invalid_request', () => {
    expect(endClassOf('error', fault({ class: 'invalid_request', code: 'autocompact_thrashing' }))).toBe('context overflow')
  })

  test('an error whose code is usage_limit_reached is a usage limit, though its class is rate_limit', () => {
    expect(endClassOf('error', fault({ class: 'rate_limit', code: 'usage_limit_reached' }))).toBe('usage limit')
  })

  test('an error of the class authentication_failed, billing_error or model_not_found is stuck, and so is invalid_request with no finer code', () => {
    for (const name of ['authentication_failed', 'billing_error', 'model_not_found', 'invalid_request']) {
      expect(endClassOf('error', fault({ class: name }))).toBe('stuck')
    }
  })

  test('an error of any other class or code, or one with none read, is an engine error', () => {
    for (const name of ['rate_limit', 'overloaded', 'server_error', 'something_new']) expect(endClassOf('error', fault({ class: name }))).toBe('engine error')
    expect(endClassOf('error', fault({ class: 'rate_limit', code: 'something_new' }))).toBe('engine error')
    expect(endClassOf('error', fault())).toBe('engine error')
    expect(endClassOf('error', undefined)).toBe('engine error')
  })

  test('a code decides before the class: invalid_request with a code that is not the thrash is an engine error, never stuck', () => {
    expect(endClassOf('error', fault({ class: 'invalid_request', code: 'something_new' }))).toBe('engine error')
    expect(endClassOf('error', fault({ class: 'authentication_failed', code: 'something_new' }))).toBe('engine error')
  })

  test('codes are matched as whole strings, never as part of a longer one or of the message', () => {
    expect(endClassOf('error', fault({ class: 'invalid_request', code: 'autocompact_thrashing_again' }))).toBe('engine error')
    expect(endClassOf('error', fault({ class: 'rate_limit', code: 'not_usage_limit_reached' }))).toBe('engine error')
    expect(endClassOf('error', fault({ class: 'server_error', text: 'autocompact_thrashing and usage_limit_reached' }))).toBe('engine error')
    expect(endClassOf('error', fault({ class: 'my_billing_error' }))).toBe('engine error')
  })

  test('a turn end whose reason this table does not know is an engine error', () => {
    expect(endClassOf('something_new', undefined)).toBe('engine error')
  })
})

describe('faultKey', () => {
  test('the code where the line has one, else the class, else none', () => {
    expect(faultKey({ class: 'invalid_request', code: 'autocompact_thrashing', text: null })).toBe('autocompact_thrashing')
    expect(faultKey({ class: 'server_error', code: null, text: 'x' })).toBe('server_error')
    expect(faultKey({ class: null, code: null, text: null })).toBeNull()
    expect(faultKey(undefined)).toBeNull()
  })
})

describe('followUpText', () => {
  test('names the review, says it is not a new review and to fetch no entries, and asks for the note sent to main opening with the review line, or the quiet status', () => {
    const text = followUpText(4)
    expect(text).toContain('not a new review')
    expect(text).toContain('fetch no entries')
    expect(text).toContain('`main` with SendMessage')
    expect(text).toContain('opening with `auditor, review 4:`')
    expect(text).toContain('answer `Nothing to note.`')
  })
})

describe('frameNote', () => {
  test('the note follows a first line naming its review number', () => {
    expect(frameNote(3, 'a.ts:4 swallows it.')).toBe('auditor, review 3:\na.ts:4 swallows it.')
  })
})

describe('the prompt and the verdict agree', () => {
  test('for every review number, the review line, the quiet status and the marks the prompt names are the ones the verdict matches', () => {
    for (const marker of [reviewLine('N'), QUIET, ESCALATION, STALL]) expect(REVIEWER_PROMPT).toContain(`\`${marker}\``)
    for (const n of [1, 9, 10, 4321]) {
      const line = reviewLine('N').replace('N', String(n))
      expect(admitSend(SENT(`${line}\na.ts:4 swallows it.`), OPEN({ number: n }), 0, false)).toMatchObject({ admitted: true, number: n })
      expect(SENT(`${line}\n${QUIET}`).quiet).toBe(true)
      expect(SENT(`${line}\n${ESCALATION} auth.`).escalation).toBe(true)
      expect(SENT(`${line}\n${STALL} nothing wakes you.`).stall).toBe(true)
    }
  })
})
