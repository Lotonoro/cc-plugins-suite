import type { AgentInfo } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import type { Conversation, LoggedVerdict, OpenReview, StallWithheld, StopRecord, StopVerdict, Wake } from '../types/index'
import { reviewing, standing } from './fakes'
import { guardOf, isLogged, listVerdictOf, openOf, recordOf, refusalOf, reviewStop, stallFact, wakeOf, wakesNothing, withheld } from './stop'
import type { Reading, Stopped } from './stop'

const IDENTITY = { plugin: 'auditor', name: 'auditor-reviewer', description: 'auditor review' }

// A Stop that began at the user's fourth prompt, whose hooks beneath gave nothing and with nothing in flight.
const STOPPED: Stopped = { active: false, beneath: {}, stall: { tasks: [], crons: 0 }, started: 4 }

const ENTRY = (title: string, state: 'queued' | 'in_flight' = 'queued') => ({ title, state })
const NONE = { items: [], total: 0 }
// What the two lists gave: two TODO entries open, one of them in flight, and no blocking item.
const READ: Reading = { todo: [ENTRY('Fix the parser', 'in_flight'), ENTRY('Update the config')], blocking: NONE }

// The verdict of a Stop: the first guard that holds, those before the lists on the conversation and the Stop, then those on what the lists gave.
const verdictOf = (c: Conversation, s: Stopped, reading: Reading): StopVerdict => guardOf(c, s) ?? listVerdictOf(reading)

// The twenty values the log keeps for a verdict, and the three a verdict can take that no record carries.
const LOGGED: readonly LoggedVerdict[] = [
  'stall fact withheld: asked the user',
  'stall fact withheld: nudge already out',
  'stall fact withheld: broadcast',
  'stall fact withheld: agent list unread',
  'stall fact withheld: task lists omitted',
  'something in flight',
  'continuation',
  'beneath rejected',
  'beneath blocked',
  'beneath stopped',
  'nudge committed',
  'list read failed: TODO list',
  'list read failed: human list',
  'list shape unknown: TODO list',
  'list shape unknown: human list',
  'withheld: open blocking item',
  'no TODO entry open',
  'pinged',
  'write refused: epoch moved',
  'write refused: nudge committed',
]
const UNLOGGED: readonly StopVerdict[] = ['auditor off', 'stall fact withheld: user prompt arrived', 'stall fact withheld: prompt count unreadable']

describe('the Stop\'s guard verdict', () => {
  const FLIGHT: Wake = { tasks: ['subagent "Find the bug"'], crons: 0 }
  const cases: [string, Conversation, Stopped, Reading, StopVerdict][] = [
    ['the auditor is off', standing({ off: true }), STOPPED, READ, 'auditor off'],
    ['the last tool call asked the user', standing(), { ...STOPPED, stall: 'asked the user' }, READ, 'stall fact withheld: asked the user'],
    ['a nudge is already out', standing(), { ...STOPPED, stall: 'nudge already out' }, READ, 'stall fact withheld: nudge already out'],
    ['the main loop sent a broadcast', standing(), { ...STOPPED, stall: 'broadcast' }, READ, 'stall fact withheld: broadcast'],
    ['the agent list could not be read', standing(), { ...STOPPED, stall: 'agent list unread' }, READ, 'stall fact withheld: agent list unread'],
    ['the Stop omitted a task list', standing(), { ...STOPPED, stall: 'task lists omitted' }, READ, 'stall fact withheld: task lists omitted'],
    ['the user\'s own prompt arrived during the Stop', standing({ prompts: 5 }), STOPPED, READ, 'stall fact withheld: user prompt arrived'],
    ['the prompt count at the Stop\'s start could not be read', standing(), { ...STOPPED, started: undefined }, READ, 'stall fact withheld: prompt count unreadable'],
    ['an agent or task is in flight', standing(), { ...STOPPED, stall: FLIGHT }, READ, 'something in flight'],
    ['a scheduled wake-up is in flight', standing(), { ...STOPPED, stall: { tasks: [], crons: 1 } }, READ, 'something in flight'],
    ['the Stop follows a continuation (stop_hook_active)', standing(), { ...STOPPED, active: true }, READ, 'continuation'],
    ['the hooks beneath did not answer', standing(), { ...STOPPED, beneath: undefined }, READ, 'beneath rejected'],
    ['a hook beneath blocked', standing(), { ...STOPPED, beneath: { block: 'go on' } }, READ, 'beneath blocked'],
    ['a hook beneath blocked with an empty reason', standing(), { ...STOPPED, beneath: { block: '' } }, READ, 'beneath blocked'],
    ['a hook beneath stopped the session', standing(), { ...STOPPED, beneath: { preventContinuation: true } }, READ, 'beneath stopped'],
    ['the stall guard is set', standing({ nudged: true }), STOPPED, READ, 'nudge committed'],
    ['a stall note of a review dispatched since the user\'s prompt is admitted and not yet booked', standing({ dispatchesAtPrompt: 2, review: reviewing('Stalled: x.') }), STOPPED, READ, 'nudge committed'],
    ['the TODO list could not be read', standing(), STOPPED, { ...READ, todo: 'failed' }, 'list read failed: TODO list'],
    ['the human list could not be read', standing(), STOPPED, { ...READ, blocking: 'failed' }, 'list read failed: human list'],
    ['the TODO list is of a shape not known', standing(), STOPPED, { ...READ, todo: 'unknown' }, 'list shape unknown: TODO list'],
    ['the human list is of a shape not known', standing(), STOPPED, { ...READ, blocking: 'unknown' }, 'list shape unknown: human list'],
    ['an open blocking item stands', standing(), STOPPED, { ...READ, blocking: { items: [[3, 1700]], total: 1 } }, 'withheld: open blocking item'],
    ['no TODO entry is open', standing(), STOPPED, { ...READ, todo: [] }, 'no TODO entry open'],
    ['every guard passes', standing(), STOPPED, READ, 'pinged'],
  ]

  test('where a guard is the first to hold, it is the verdict and no other', () => {
    for (const [why, c, s, reading, expected] of cases) expect([why, verdictOf(c, s, reading)]).toEqual([why, expected])
  })

  test('the twenty values the log keeps are each the verdict of some Stop, and the other three are the ones no record carries', () => {
    const refusals = [standing({ epoch: 3 }), standing({ nudged: true })].flatMap(moved => refusalOf(moved, STOPPED, 2) ?? [])
    const yielded = new Set<StopVerdict>([...cases.map(([, , , , expected]) => expected), ...refusals])
    expect(LOGGED).toHaveLength(20)
    expect(new Set(LOGGED).size).toBe(20)
    expect([...yielded].filter(isLogged).sort()).toEqual([...LOGGED].sort())
    expect([...yielded].filter(verdict => !isLogged(verdict)).sort()).toEqual([...UNLOGGED].sort())
  })

  test('entries the hooks beneath returned, a note that is not a stall note and an older review\'s stall note stop nothing before the lists', () => {
    expect(guardOf(standing(), { ...STOPPED, beneath: { additionalContext: ['one', 'two'] } })).toBeUndefined()
    expect(guardOf(standing({ review: reviewing('a.ts:4 swallows it.') }), STOPPED)).toBeUndefined()
    expect(guardOf(standing({ dispatchesAtPrompt: 3, review: reviewing('Stalled: x.') }), STOPPED)).toBeUndefined()
  })

  test('where two guards hold, the earlier in the order is the verdict', () => {
    const both: [string, Conversation, Stopped, Reading, StopVerdict][] = [
      ['the auditor off over a continuation', standing({ off: true }), { ...STOPPED, active: true }, READ, 'auditor off'],
      ['a stall fact withheld over something in flight', standing(), { ...STOPPED, stall: 'broadcast' }, READ, 'stall fact withheld: broadcast'],
      ['the user\'s prompt over something in flight', standing({ prompts: 5 }), { ...STOPPED, stall: FLIGHT }, READ, 'stall fact withheld: user prompt arrived'],
      ['a prompt count unreadable over a continuation', standing(), { ...STOPPED, started: undefined, active: true }, READ, 'stall fact withheld: prompt count unreadable'],
      ['something in flight over a continuation', standing(), { ...STOPPED, stall: FLIGHT, active: true }, READ, 'something in flight'],
      ['a continuation over hooks that rejected', standing(), { ...STOPPED, active: true, beneath: undefined }, READ, 'continuation'],
      ['a rejection over a block', standing(), { ...STOPPED, beneath: undefined }, READ, 'beneath rejected'],
      ['a block over a stop of the session', standing(), { ...STOPPED, beneath: { block: 'go on', preventContinuation: true } }, READ, 'beneath blocked'],
      ['hooks beneath that stopped the session over a nudge committed', standing({ nudged: true }), { ...STOPPED, beneath: { preventContinuation: true } }, READ, 'beneath stopped'],
      ['a nudge committed over a failed list read', standing({ nudged: true }), STOPPED, { ...READ, todo: 'failed' }, 'nudge committed'],
      ['a failed TODO read over a failed human-list read', standing(), STOPPED, { todo: 'failed', blocking: 'failed' }, 'list read failed: TODO list'],
      ['a failed read of one list over an unknown shape of the other', standing(), STOPPED, { todo: 'unknown', blocking: 'failed' }, 'list read failed: human list'],
      ['an unknown TODO shape over an unknown human-list shape', standing(), STOPPED, { todo: 'unknown', blocking: 'unknown' }, 'list shape unknown: TODO list'],
      ['an unknown TODO shape over an open blocking item', standing(), STOPPED, { todo: 'unknown', blocking: { items: [[3, 1700]], total: 1 } }, 'list shape unknown: TODO list'],
      ['an open blocking item over no TODO entry open', standing(), STOPPED, { todo: [], blocking: { items: [[3, 1700]], total: 1 } }, 'withheld: open blocking item'],
    ]
    for (const [why, c, s, reading, expected] of both) expect([why, verdictOf(c, s, reading)]).toEqual([why, expected])
  })

  test('a blocking item of the shape of an open one, with TODO entries open and nothing else holding, is named by its number and creation time', () => {
    const reading: Reading = { todo: [ENTRY('Finish the migration', 'in_flight')], blocking: { items: [[220, 1_700_000_000_000]], total: 1 } }
    expect(verdictOf(standing(), STOPPED, reading)).toBe('withheld: open blocking item')
    expect(recordOf({ at: 1_700_000_100_000, active: false, beneath: {}, verdict: 'withheld: open blocking item', reading, followsPing: false })).toMatchObject({
      verdict: 'withheld: open blocking item',
      todo: { queued: 0, inFlight: 1 },
      blocking: { items: [[220, 1_700_000_000_000]], total: 1 },
    })
  })

  test('the verdict a decided ping gets is the write\'s own where the write refuses it', () => {
    const c = standing()
    expect(refusalOf(c, STOPPED, 2)).toBeUndefined()
    const refused: [string, Conversation, StopVerdict][] = [
      ['the epoch moved', standing({ epoch: 3 }), 'write refused: epoch moved'],
      ['the user\'s own prompt arrived', standing({ prompts: 5 }), 'stall fact withheld: user prompt arrived'],
      ['the stall guard was set', standing({ nudged: true }), 'write refused: nudge committed'],
      ['a stall note was admitted', standing({ review: reviewing('Stalled: x.') }), 'write refused: nudge committed'],
      ['the auditor was turned off', standing({ off: true }), 'auditor off'],
      ['the epoch moved and a nudge went out', standing({ epoch: 3, nudged: true }), 'write refused: epoch moved'],
    ]
    for (const [why, moved, expected] of refused) expect([why, refusalOf(moved, STOPPED, 2)]).toEqual([why, expected])
    expect(refusalOf(standing(), { ...STOPPED, stall: FLIGHT }, 2)).toBe('something in flight')
  })
})

describe('listVerdictOf and openOf', () => {
  test('a TODO read that succeeded keeps its entries when the human-list read failed, and the other way round', () => {
    const todoKept: Reading = { todo: [ENTRY('a'), ENTRY('b', 'in_flight')], blocking: 'failed' }
    expect(listVerdictOf(todoKept)).toBe('list read failed: human list')
    expect(openOf(todoKept)).toEqual([ENTRY('a'), ENTRY('b', 'in_flight')])
    const blockingKept: Reading = { todo: 'failed', blocking: { items: [[3, 1700]], total: 1 } }
    expect(listVerdictOf(blockingKept)).toBe('list read failed: TODO list')
    expect(openOf(blockingKept)).toEqual([])
  })

  test('a list that could not be read, or whose shape is not known, holds no entry', () => {
    expect(openOf({ todo: 'failed', blocking: NONE })).toEqual([])
    expect(openOf({ todo: 'unknown', blocking: NONE })).toEqual([])
    expect(openOf(READ)).toEqual(READ.todo)
  })
})

describe('recordOf', () => {
  const SEEN = { at: 1700, active: false, beneath: {} as Stopped['beneath'], verdict: 'pinged' as LoggedVerdict, reading: READ as Reading | undefined, followsPing: false }

  test('a record holds the Stop\'s time, whether it followed a continuation, what the hooks beneath answered, the verdict, the TODO entries open by state, the blocking items and whether it followed a ping', () => {
    const record: StopRecord = recordOf(SEEN)
    expect(record).toEqual({ at: 1700, continued: false, beneath: 0, verdict: 'pinged', todo: { queued: 1, inFlight: 1 }, blocking: NONE, followsPing: false })
    expect(recordOf({ ...SEEN, at: null, active: true, followsPing: true })).toMatchObject({ at: null, continued: true, followsPing: true })
  })

  test('what the hooks beneath answered is a word for a rejection, a block and a stop of the session, and else the count of context entries they gave', () => {
    const beneath: [string, Stopped['beneath'], StopRecord['beneath']][] = [
      ['a rejection', undefined, 'rejected'],
      ['a block', { block: 'go on' }, 'blocked'],
      ['a block with an empty reason', { block: '' }, 'blocked'],
      ['a stop of the session', { preventContinuation: true }, 'stopped'],
      ['a block and a stop of the session', { block: 'x', preventContinuation: true }, 'blocked'],
      ['no context', {}, 0],
      ['two context entries', { additionalContext: ['one', 'two'] }, 2],
    ]
    for (const [why, answer, expected] of beneath) expect([why, recordOf({ ...SEEN, beneath: answer }).beneath]).toEqual([why, expected])
  })

  test('each list\'s outcome is kept on its own: a TODO read that succeeded keeps its counts beside a failed human-list read, and the other way round', () => {
    const counts = recordOf({ ...SEEN, verdict: 'list read failed: human list', reading: { todo: [ENTRY('a'), ENTRY('b'), ENTRY('c', 'in_flight')], blocking: 'failed' } })
    expect(counts).toMatchObject({ verdict: 'list read failed: human list', todo: { queued: 2, inFlight: 1 }, blocking: null })
    const items = recordOf({ ...SEEN, verdict: 'list read failed: TODO list', reading: { todo: 'failed', blocking: { items: [[3, 1700]], total: 1 } } })
    expect(items).toMatchObject({ verdict: 'list read failed: TODO list', todo: null, blocking: { items: [[3, 1700]], total: 1 } })
  })

  test('a list of a shape not known, and lists never read, leave their fields null', () => {
    expect(recordOf({ ...SEEN, verdict: 'list shape unknown: TODO list', reading: { todo: 'unknown', blocking: 'unknown' } })).toMatchObject({ todo: null, blocking: null })
    expect(recordOf({ ...SEEN, verdict: 'continuation', reading: undefined })).toMatchObject({ todo: null, blocking: null })
  })

  test('a TODO list with no entry open counts none, and the blocking items stand as the reading gave them, ten at most with their total', () => {
    expect(recordOf({ ...SEEN, verdict: 'no TODO entry open', reading: { todo: [], blocking: NONE } })).toMatchObject({ todo: { queued: 0, inFlight: 0 }, blocking: NONE })
    const ten: [number, number][] = Array.from({ length: 10 }, (_, i) => [i + 1, 1000 + i])
    const twelve = recordOf({ ...SEEN, verdict: 'withheld: open blocking item', reading: { todo: [ENTRY('a')], blocking: { items: ten, total: 12 } } })
    expect(twelve.blocking).toEqual({ items: ten, total: 12 })
  })

  test('no title of any item or entry is in a record', () => {
    const record = recordOf({ ...SEEN, verdict: 'withheld: open blocking item', reading: { todo: [ENTRY('Secret entry title')], blocking: { items: [[3, 1700]], total: 1 } } })
    expect(JSON.stringify(record)).not.toContain('Secret')
  })

  test('a record with ten blocking items stays within what two copies of it, and its verdict, may take of a review\'s growth', () => {
    const ten: [number, number][] = Array.from({ length: 10 }, (_, i) => [1000 + i, 1_700_000_000_000 + i])
    const record = recordOf({ ...SEEN, at: 1_700_000_000_000, verdict: 'list shape unknown: human list', reading: { todo: [ENTRY('a')], blocking: { items: ten, total: 12 } }, followsPing: true })
    expect(new TextEncoder().encode(JSON.stringify(record)).length * 2).toBeLessThanOrEqual(1024)
  })
})

describe('reviewStop', () => {
  const LAST: StopRecord = { at: 1700, continued: false, beneath: 0, verdict: 'pinged', todo: { queued: 1, inFlight: 0 }, blocking: NONE, followsPing: false }

  test('a brief that carries the worker\'s last message covers the record present at its dispatch', () => {
    const kept: Pick<OpenReview, 'stop' | 'noStop'> = reviewStop(LAST, { carries: true, short: false })
    expect(kept).toEqual({ stop: LAST })
  })

  test('a brief that carries the last message with no live record says so', () => {
    expect(reviewStop(undefined, { carries: true, short: false })).toEqual({ noStop: 'no live record' })
  })

  test('a brief that carries none says why: its slice stopped short of the newest entry, or a settle dispatched it while the turn ran', () => {
    expect(reviewStop(LAST, { carries: false, short: true })).toEqual({ noStop: 'slice short of the newest entry' })
    expect(reviewStop(LAST, { carries: false, short: false })).toEqual({ noStop: 'settle while the turn ran' })
    expect(reviewStop(undefined, { carries: false, short: true })).toEqual({ noStop: 'slice short of the newest entry' })
  })
})

describe('the stall fact', () => {
  const held = (over: Partial<Conversation> = {}) => standing({ lastAsked: false, messaged: [], reviewerIds: [], ...over })
  const QUIET = { background_tasks: [], session_crons: [] }
  const AGENT = (over: Record<string, unknown> = {}) => ({ id: 'sub9', type: 'general-purpose', status: 'running', description: 'Find the bug', ...over }) as AgentInfo

  test('a conversation is withheld by the last tool call asking the user, a nudge already out or a broadcast', () => {
    expect(withheld(held())).toBe(false)
    expect(withheld(held({ lastAsked: true }))).toBe(true)
    expect(withheld(held({ nudged: true }))).toBe(true)
    expect(withheld(held({ messaged: ['helper', '*'] }))).toBe(true)
    expect(withheld(held({ messaged: ['helper'] }))).toBe(false)
  })

  test('a withheld fact is the reason, the first that holds: asked the user, a nudge out, a broadcast, the agent list unread, a task list omitted', () => {
    const reasons: [string, Conversation, Parameters<typeof stallFact>[2], Parameters<typeof stallFact>[3], StallWithheld][] = [
      ['asked', held({ lastAsked: true, nudged: true, messaged: ['*'] }), QUIET, [], 'asked the user'],
      ['nudged', held({ nudged: true, messaged: ['*'] }), QUIET, [], 'nudge already out'],
      ['broadcast', held({ messaged: ['*'] }), QUIET, [], 'broadcast'],
      ['no agent list', held(), { session_crons: [] }, undefined, 'agent list unread'],
      ['no agent list and no task list', held(), {}, undefined, 'agent list unread'],
      ['no task list', held(), { session_crons: [] }, [], 'task lists omitted'],
      ['no cron list', held(), { background_tasks: [] }, [], 'task lists omitted'],
    ]
    for (const [why, c, e, listed, expected] of reasons) expect([why, stallFact(IDENTITY, c, e, listed)]).toEqual([why, expected])
  })

  test('nothing in flight is a fact that wakes nothing', () => {
    const fact = stallFact(IDENTITY, held(), QUIET, [])
    expect(fact).toEqual({ tasks: [], crons: 0 })
    expect(wakesNothing(wakeOf(fact))).toBe(true)
  })

  test('a working agent is named, a subagent or a teammate; an idle one is not; the reviewer\'s own never is', () => {
    const fact = stallFact(
      IDENTITY,
      held({ reviewerIds: ['rev1'] }),
      QUIET,
      [AGENT(), AGENT({ id: 'mate1', teammateId: 'mate@team', description: 'Check the docs', status: 'waiting' }), AGENT({ id: 'idle1', status: 'idle', description: 'Idle one' }), AGENT({ id: 'rev1', description: 'auditor review' }), AGENT({ id: 'rev2', spawnedBy: 'auditor', description: 'a spawn not yet known' })],
    )
    expect(fact).toEqual({ tasks: ['subagent "Find the bug"', 'teammate "Check the docs"'], crons: 0 })
  })

  test('an agent the main loop messaged counts whatever its status, addressed by name, teammate address or id, with or without a ref suffix', () => {
    const idle = AGENT({ id: 'idle1', name: 'helper', status: 'idle', description: 'Idle one', teammateId: 'helper@team' })
    for (const to of ['helper', 'helper [ref1]', 'helper@team', 'idle1']) expect([to, stallFact(IDENTITY, held({ messaged: [to] }), QUIET, [idle])]).toEqual([to, { tasks: ['teammate "Idle one"'], crons: 0 }])
    expect(stallFact(IDENTITY, held({ messaged: ['someone else'] }), QUIET, [idle])).toEqual({ tasks: [], crons: 0 })
  })

  test('a Stop\'s other tasks and its scheduled wake-ups are named and counted; a task that is an agent\'s own is set aside, by its type or by its id', () => {
    const e = {
      background_tasks: [
        { id: 'sh1', type: 'shell', description: 'npm test' },
        { id: 'sub9', type: 'shell', description: 'the agent\'s own task under another spelling' },
        { id: 'mate1', type: 'teammate', description: 'a teammate' },
        { id: 'sub7', type: 'subagent', description: 'a subagent' },
      ],
      session_crons: [{}, {}],
    }
    expect(stallFact(IDENTITY, held(), e, [AGENT({ status: 'idle' })])).toEqual({ tasks: ['shell "npm test"'], crons: 2 })
  })

  test('only a fact that lists neither a task nor a wake-up wakes nothing', () => {
    expect(wakesNothing(null)).toBe(false)
    expect(wakesNothing({ tasks: [], crons: 0 })).toBe(true)
    expect(wakesNothing({ tasks: ['shell "npm test"'], crons: 0 })).toBe(false)
    expect(wakesNothing({ tasks: [], crons: 1 })).toBe(false)
    expect(wakeOf('broadcast')).toBeNull()
    expect(wakeOf({ tasks: [], crons: 1 })).toEqual({ tasks: [], crons: 1 })
  })
})
