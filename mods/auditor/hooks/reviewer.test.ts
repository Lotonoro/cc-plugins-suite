import { describe, expect, test } from 'claude-code/testing'
import type { AgentInfo } from 'claude-code'
import type { Conversation, OpenReview } from '../types/index'
import { adopt, compactionInstructions, compactionModel, countUnmatched, hasHandBackFrame, idleTimerOf, isEndNotice, isHandBackFrame, isNotice, isReviewerEntry, isReviewerName, keeps, land, lapseListFacts, lapseOf, learn, letGo, letGoSwitched, letGoSwitchedIdle, markers, namesReviewer, needsIds, originOf, reapIdle, reviewModels, spawnChoice, spawning, standingOf, stopMissed, sweepable, teamNameOf, withTurnEnd } from './reviewer'
import type { Identity } from './reviewer'
import { FIRST_NAMES } from './names'

const ID: Identity = { plugin: 'auditor', description: 'auditor review' }
const TIMEOUT = 600_000

// A conversation holding only what the reviewer's identity reads; review 4 is open at epoch 2.
const conversation = (over: Partial<Conversation> = {}): Conversation =>
  ({ off: false, epoch: 2, reviewerContext: 0, reviewerIds: [], reviewerNames: [], reviewerModels: {}, spawnsInFlight: [], review: { number: 4, record: [], dispatchedAt: 1, nothingWakes: false }, ...over }) as unknown as Conversation
// A list entry; `spawnedBy` is set only when given.
const listed = (id: string, over: Partial<AgentInfo> = {}): AgentInfo => ({ id, type: 'general-purpose', status: 'running', description: 'd', ...over }) as AgentInfo
const spawn = (over: Partial<Conversation['spawnsInFlight'][number]> = {}): Conversation['spawnsInFlight'][number] => ({ brief: 'b', epoch: 2, number: 4, startedAt: 1000, ...over })

describe('standingOf', () => {
  test('the stored reviewer is the current one', () => {
    expect(standingOf(conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] }), 'ag1')).toBe('current')
  })

  test('a retired reviewer is a former one', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerContext: 90_000 })
    expect(standingOf(letGo(c, 'rotation', 'ag1', 80_000).next, 'ag1')).toBe('former')
  })

  test('a reviewer switched off is a former one', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] })
    expect(standingOf(letGo(c, 'switch off', 'ag1').next, 'ag1')).toBe('former')
  })

  test('a reviewer forgotten on a /clear is a former one, since its marker is kept', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] })
    expect(standingOf(conversation({ ...markers(c), epoch: 3 }), 'ag1')).toBe('former')
  })

  test('a stale spawn is a former reviewer, whether it was stood in or not', () => {
    const c = conversation({ spawnsInFlight: [spawn()] })
    expect(standingOf(land(c, 'b', 4, 1, { agentId: 'ag9', model: 'm' }).next, 'ag9')).toBe('former')
  })

  test('a reviewer replaced by another is a former one, and the other is the current one', () => {
    const c = conversation({ reviewer: { id: 'ag2', model: 'm' }, reviewerIds: ['ag1', 'ag2'] })
    expect([standingOf(c, 'ag1'), standingOf(c, 'ag2')]).toEqual(['former', 'current'])
  })

  test('the worker\'s own agents, and an absent id, are neither, a name under a reviewer\'s included', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerNames: ['auditor-sam'] })
    expect([standingOf(c, 'sub1'), standingOf(c, undefined), standingOf(c, 'auditor-sam')]).toEqual(['neither', 'neither', 'neither'])
  })

  test('a spawn whose id no hook has stored is neither: the origin classifier is what matches it', () => {
    expect(standingOf(conversation({ spawnsInFlight: [spawn()] }), 'ag7')).toBe('neither')
  })
})

describe('originOf', () => {
  const send = (origin: { kind: string; name?: string }, agentId?: string) => ({ from: 'send' as const, origin, agentId })

  test('a send from the model inside an agent this plugin spawned is the spawned agent\'s, current, former or unlanded alike', () => {
    expect(originOf('auditor', send({ kind: 'plugin', name: 'auditor' }, 'ag7'))).toBe('spawned')
  })

  test('a send this plugin\'s own hook made carries no agent id, and is the plugin\'s own', () => {
    expect(originOf('auditor', send({ kind: 'plugin', name: 'auditor' }))).toBe('own')
  })

  test('a send from the model, or from another plugin, is neither, whatever the agent id', () => {
    expect(originOf('auditor', send({ kind: 'model' }, 'ag7'))).toBe('neither')
    expect(originOf('auditor', send({ kind: 'plugin', name: 'cachier' }, 'ag7'))).toBe('neither')
    expect(originOf('auditor', send({ kind: 'plugin' }, 'ag7'))).toBe('neither')
  })

  test('a hook this plugin\'s is its own, another plugin\'s and the engine\'s are neither', () => {
    expect(originOf('auditor', { from: 'hook', origin: { plugin: 'auditor' } })).toBe('own')
    expect(originOf('auditor', { from: 'hook', origin: { plugin: 'cachier' } })).toBe('neither')
    expect(originOf('auditor', { from: 'hook', origin: { plugin: 'engine' } })).toBe('neither')
  })

  test('a list entry this plugin spawned is spawned, one the model or the person started, or another plugin, is neither', () => {
    expect(originOf('auditor', { from: 'listed', agent: { spawnedBy: 'auditor' } })).toBe('spawned')
    expect(originOf('auditor', { from: 'listed', agent: {} })).toBe('neither')
    expect(originOf('auditor', { from: 'listed', agent: { spawnedBy: 'cachier' } })).toBe('neither')
  })
})

describe('isReviewerEntry', () => {
  const c = conversation({ reviewer: { id: 'ag2', model: 'm' }, reviewerIds: ['ag1', 'ag2'] })

  test('an entry whose id the state knows is a reviewer\'s, current or former', () => {
    expect([isReviewerEntry(ID, c, listed('ag1')), isReviewerEntry(ID, c, listed('ag2'))]).toEqual([true, true])
  })

  test('an entry the list names as this plugin\'s spawn is a reviewer\'s though the state does not know its id', () => {
    expect(isReviewerEntry(ID, c, listed('ag7', { spawnedBy: 'auditor' }))).toBe(true)
  })

  test('the worker\'s own agent is not, under a reviewer\'s name or spawned by another plugin included', () => {
    expect(isReviewerEntry(ID, c, listed('sub1'))).toBe(false)
    expect(isReviewerEntry(ID, c, listed('sub2', { name: 'auditor-sam' }))).toBe(false)
    expect(isReviewerEntry(ID, c, listed('sub3', { spawnedBy: 'cachier' }))).toBe(false)
  })
})

describe('the team names', () => {
  test('a spawn runs under the name its result gives a teammate, which carries the engine\'s rename of a taken name, else under the name its call gave', () => {
    expect(teamNameOf('auditor-sam-2@team', 'auditor-sam')).toBe('auditor-sam-2')
    expect(teamNameOf('auditor-sam@team', 'auditor-sam')).toBe('auditor-sam')
    expect(teamNameOf(undefined, 'auditor-sam')).toBe('auditor-sam')
    expect(teamNameOf(undefined, undefined)).toBeUndefined()
  })

  test('a team name is a reviewer\'s when this conversation holds it, whatever its shape, and no other is', () => {
    const c = conversation({ reviewerNames: ['auditor-sam', 'helper'] })
    expect([isReviewerName(c, 'auditor-sam'), isReviewerName(c, 'helper')]).toEqual([true, true])
    for (const name of ['auditor-sam-2', 'auditor-reviewer', 'auditor-helper', 'sam', '']) expect(isReviewerName(c, name)).toBe(false)
  })
})

describe('the text matchers', () => {
  const peer = (text: string, kind = 'peer') => ({ text, origin: { kind } })

  test('a hand-back frame is the marker opening the first line, or the line after an agent-message envelope, whichever agent it names', () => {
    expect(hasHandBackFrame('[Subagent hand-back] Explore finished\nthe report')).toBe(true)
    expect(hasHandBackFrame('<agent-message from="scratch-tester">\n[Subagent hand-back] scratch-tester done')).toBe(true)
    expect(hasHandBackFrame('<agent-message from="auditor-sam">\nauditor, review 3:\n[Subagent hand-back] x')).toBe(false)
    expect(hasHandBackFrame('the report said [Subagent hand-back] first')).toBe(false)
    expect(hasHandBackFrame('')).toBe(false)
  })

  test('a prompt has the frame of a hand-back only from a peer, and a note quoting the frame has none: its first line is the envelope and its second the review line', () => {
    expect(isHandBackFrame(peer('[Subagent hand-back] auditor-sam finished'))).toBe(true)
    expect(isHandBackFrame(peer('<agent-message from="auditor-sam">\n[Subagent hand-back] done'))).toBe(true)
    expect(isHandBackFrame(peer('[Subagent hand-back] auditor-sam finished', 'composer'))).toBe(false)
    expect(isHandBackFrame(peer('<agent-message from="auditor-sam">\nauditor, review 3:\n[Subagent hand-back] auditor-sam'))).toBe(false)
    expect(isHandBackFrame(peer('auditor, review 3:\nthe line [Subagent hand-back] auditor-sam says'))).toBe(false)
  })

  describe('the first line of a hand-back', () => {
    const c = conversation({ reviewerNames: ['auditor-sam', 'auditor-sam-2'] })

    test('names a reviewer when a token of it, split at whitespace and punctuation with a dash kept inside a token, is a name this conversation holds', () => {
      expect(namesReviewer(c, '[Subagent hand-back] auditor-sam (auditor:reviewer) finished')).toBe(true)
      expect(namesReviewer(c, '[Subagent hand-back] auditor-sam-2 finished')).toBe(true)
      expect(namesReviewer(c, '<agent-message from="auditor-sam">')).toBe(true)
      expect(namesReviewer(c, '[Subagent hand-back] "auditor-sam": finished')).toBe(true)
    })

    test('names none when a name is only part of a longer token, or the line holds no name', () => {
      expect(namesReviewer(c, '[Subagent hand-back] auditor-sam-helper finished')).toBe(false)
      expect(namesReviewer(c, '[Subagent hand-back] auditor-samuel finished')).toBe(false)
      expect(namesReviewer(c, '[Subagent hand-back] my-auditor-sam finished')).toBe(false)
      expect(namesReviewer(c, '[Subagent hand-back] auditor-reviewer finished')).toBe(false)
      expect(namesReviewer(c, '[Subagent hand-back] Explore finished')).toBe(false)
    })

    test('reads the first line alone', () => {
      expect(namesReviewer(c, '[Subagent hand-back] Explore finished\nReport: x.ts:1 cites auditor-sam.')).toBe(false)
    })

    test('names none where the conversation holds no name', () => {
      expect(namesReviewer(conversation(), '[Subagent hand-back] auditor-sam done')).toBe(false)
    })

    test('a blank name held is no name: the empty token a line opening with a bracket has names no reviewer', () => {
      expect(namesReviewer(conversation({ reviewerNames: ['', 'auditor-sam'] }), '[Subagent hand-back] Explore finished')).toBe(false)
    })
  })

  test('an end-of-run notice is a JSON object of type idle_notification; any other body is not', () => {
    expect(isEndNotice(JSON.stringify({ type: 'idle_notification', from: 'auditor-sam' }))).toBe(true)
    expect(isEndNotice(JSON.stringify({ type: 'message' }))).toBe(false)
    expect(isEndNotice('{"type":"idle_notification"')).toBe(false)
    expect(isEndNotice('null')).toBe(false)
    expect(isEndNotice('idle_notification')).toBe(false)
  })

  const block = (summary: string): string => `<task-notification>\n<summary>${summary}</summary>\n</task-notification>`
  const notice = (text: string, kind = 'task-notification') => ({ text, origin: { kind } })

  test('a task notification naming the spawn description is the reviewer\'s, one block or several', () => {
    expect(isNotice(ID, notice(block('Agent "auditor review" failed')))).toBe(true)
    expect(isNotice(ID, notice(`${block('Agent "auditor review" completed')}\n${block('Agent "auditor review" failed')}`))).toBe(true)
  })

  test('a batch holding another task\'s notification is not the reviewer\'s', () => {
    expect(isNotice(ID, notice(`${block('Agent "auditor review" completed')}\n${block('Agent "Find the bug" completed')}`))).toBe(false)
  })

  test('text with no block is judged by its text, and an origin other than a task notification is never the reviewer\'s', () => {
    expect(isNotice(ID, notice('Agent "auditor review" failed'))).toBe(true)
    expect(isNotice(ID, notice('Agent "Find the bug" failed'))).toBe(false)
    expect(isNotice(ID, notice(block('Agent "auditor review" failed'), 'peer'))).toBe(false)
  })

  test('the description is the one passed in', () => {
    expect(isNotice({ ...ID, description: 'other review' }, notice(block('Agent "auditor review" failed')))).toBe(false)
    expect(isNotice({ ...ID, description: 'other review' }, notice(block('Agent "other review" failed')))).toBe(true)
  })
})

describe('learn', () => {
  const pending = (over: Partial<Conversation> = {}): Conversation => conversation({ spawnsInFlight: [spawn()], ...over })

  test('a spawn for the open review stands in as the reviewer, with its id and model on its entry, and its id and name marked', () => {
    const next = learn(pending(), 'b', 'ag1', 'haiku', 'auditor-sam-2')
    expect(next).toMatchObject({ reviewer: { id: 'ag1', model: 'haiku' }, reviewerIds: ['ag1'], reviewerNames: ['auditor-sam-2'], spawnsInFlight: [{ brief: 'b', id: 'ag1', model: 'haiku' }] })
  })

  test('a spawn that runs under no name known to its hook marks its id alone', () => {
    expect(learn(pending({ reviewerNames: ['auditor-sam'] }), 'b', 'ag1', 'm', undefined)).toMatchObject({ reviewerIds: ['ag1'], reviewerNames: ['auditor-sam'] })
  })

  test('it stands in nothing while off, while a reviewer is stored, from another epoch, or for another review', () => {
    expect(learn(pending({ off: true }), 'b', 'ag1', 'm', 'n').reviewer).toBeUndefined()
    expect(learn(pending({ reviewer: { id: 'ag0', model: 'm' } }), 'b', 'ag1', 'm', 'n').reviewer).toEqual({ id: 'ag0', model: 'm' })
    expect(learn(pending({ spawnsInFlight: [spawn({ epoch: 1 })] }), 'b', 'ag1', 'm', 'n').reviewer).toBeUndefined()
    expect(learn(pending({ spawnsInFlight: [spawn({ number: 3 })] }), 'b', 'ag1', 'm', 'n').reviewer).toBeUndefined()
  })

  test('a spawn no entry matches only marks its id and name, and a mark already held is not repeated', () => {
    const next = learn(pending({ reviewerIds: ['ag1'], reviewerNames: ['n'] }), 'other brief', 'ag1', 'm', 'n')
    expect(next.reviewer).toBeUndefined()
    expect(next.spawnsInFlight).toEqual([spawn()])
    expect([next.reviewerIds, next.reviewerNames]).toEqual([['ag1'], ['n']])
  })

  // Review 4's brief is going to a spawn: its route is set, and no reviewer has stood in for it yet.
  const routed = { number: 4, record: [], dispatchedAt: 1, nothingWakes: false, briefTo: 'spawn: no reviewer yet' as const }

  test('a spawn that stands in records its id as the reviewer its review\'s brief reached', () => {
    expect(learn(pending({ review: routed }), 'b', 'ag1', 'm', 'n').review?.briefedId).toBe('ag1')
  })

  test('the id is recorded for a review with a route and no id, and for no other: a spawn that stands in nothing, a review with no route and one holding an id are left as they are', () => {
    expect(learn(pending({ review: routed, off: true }), 'b', 'ag1', 'm', 'n').review?.briefedId).toBeUndefined()
    expect(learn(pending({ review: routed, spawnsInFlight: [spawn({ number: 3 })] }), 'b', 'ag1', 'm', 'n').review?.briefedId).toBeUndefined()
    expect(learn(pending(), 'b', 'ag1', 'm', 'n').review?.briefedId).toBeUndefined()
    expect(learn(pending({ review: { ...routed, briefedId: 'ag0' } }), 'b', 'ag1', 'm', 'n').review?.briefedId).toBe('ag0')
  })
})

describe('adopt', () => {
  const adoptable = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewerIds: ['ag0'], ...over })
  const adopted = (c: Conversation, now: number | undefined = 1500) => adopt(c, 'ag1', 'auditor-sam', now, TIMEOUT)

  test('a caller is stored as the reviewer, with its id and name marked, when none is stored and no older spawn blocks it', () => {
    expect(adopted(adoptable())).toMatchObject({ reviewer: { id: 'ag1', model: '' }, reviewerIds: ['ag0', 'ag1'], reviewerNames: ['auditor-sam'] })
  })

  test('a caller the list gives no name is stored with its id marked and no name added', () => {
    expect(adopt(adoptable({ reviewerNames: ['auditor-ann'] }), 'ag1', undefined, 1500, TIMEOUT)).toMatchObject({ reviewer: { id: 'ag1', model: '' }, reviewerIds: ['ag0', 'ag1'], reviewerNames: ['auditor-ann'] })
  })

  test('nothing is adopted while off, while a reviewer is stored, or for an id the state already knows', () => {
    const off = adoptable({ off: true })
    expect(adopted(off)).toBe(off)
    const stored = adoptable({ reviewer: { id: 'ag0', model: 'm' } })
    expect(adopted(stored)).toBe(stored)
    const known = adoptable({ reviewerIds: ['ag0', 'ag1'] })
    expect(adopted(known)).toBe(known)
  })

  test('an older epoch\'s spawn with no id of its own, or with the caller\'s, blocks adoption', () => {
    for (const id of [undefined, 'ag1']) {
      const c = adoptable({ epoch: 3, spawnsInFlight: [spawn({ epoch: 2, ...(id === undefined ? {} : { id }) })] })
      expect(adopted(c)).toBe(c)
    }
  })

  test('it blocks nothing when its hook named another id, when it is past the timeout, or when it is this epoch\'s', () => {
    expect(adopted(adoptable({ epoch: 3, spawnsInFlight: [spawn({ epoch: 2, id: 'ag9' })] })).reviewer).toEqual({ id: 'ag1', model: '' })
    expect(adopted(adoptable({ epoch: 3, spawnsInFlight: [spawn({ epoch: 2 })] }), 1000 + TIMEOUT + 1).reviewer).toEqual({ id: 'ag1', model: '' })
    expect(adopted(adoptable({ epoch: 3, spawnsInFlight: [spawn({ epoch: 3 })] })).reviewer).toEqual({ id: 'ag1', model: '' })
  })

  test('with no clock reading every older epoch\'s spawn blocks, however old', () => {
    const c = adoptable({ epoch: 3, spawnsInFlight: [spawn({ epoch: 2 })] })
    expect(adopted(c, undefined)).toBe(c)
  })

  test('a former reviewer is never adopted, whatever the list says of its name', () => {
    const c = letGo(conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] }), 'switch off', 'ag1').next
    expect(adopted(c)).toBe(c)
  })
})

describe('spawning, landing and ending a reviewer', () => {
  // The name the draw gives to the first name at `index` of the list, behind the plugin's prefix.
  const named = (index: number): string => `auditor-${FIRST_NAMES[index] ?? ''}`
  // Nothing shown by the agent list and random number 0: the draw takes the first name it has left.
  const DRAW = { prefix: 'auditor-', listed: [] as AgentInfo[] | undefined, random: 0 }

  test('a spawn started clears the stored reviewer and its context, adds its entry, and takes a drawn name that joins the names', () => {
    const c = conversation({ reviewer: { id: 'ag0', model: 'm' }, reviewerContext: 5, reviewerIds: ['ag0'], reviewerNames: ['auditor-ann'] })
    const { next, name } = spawning(c, spawn(), DRAW)
    expect(name).toBe(named(0))
    expect(next).toMatchObject({ reviewer: undefined, reviewerContext: 0, reviewerIds: ['ag0'], spawnsInFlight: [spawn()], reviewerNames: ['auditor-ann', named(0)] })
  })

  test('the draw leaves out the names the agent list shows, whatever the status of the entry and whoever spawned it, and the names this conversation used, a list entry with no name showing none', () => {
    const shown = [
      listed('ag6', { name: named(0), status: 'completed' }),
      listed('ag7', { name: named(1), status: 'killed', spawnedBy: 'cachier' }),
      listed('ag8', { name: named(3), status: 'idle', spawnedBy: 'auditor' }),
      listed('ag9'),
    ]
    expect(spawning(conversation({ reviewerNames: [named(2)] }), spawn(), { ...DRAW, listed: shown }).name).toBe(named(4))
  })

  test('two spawns in a row, with the same list and the same random number, draw two different names, the second leaving out the first\'s', () => {
    const first = spawning(conversation(), spawn(), DRAW)
    const second = spawning(first.next, spawn({ brief: 'c' }), DRAW)
    expect(second.name).not.toBe(first.name)
    expect(second.next.reviewerNames).toEqual([first.name, second.name])
  })

  test('a list that could not be read leaves out only the names this conversation used', () => {
    expect(spawning(conversation({ reviewerNames: [named(0)] }), spawn(), { ...DRAW, listed: undefined }).name).toBe(named(1))
  })

  test('a name held already is not added twice: with every name used and shown the whole list is drawn from', () => {
    const everyName = FIRST_NAMES.map((_, index) => named(index))
    const shown = everyName.map((name, index) => listed(`ag${index}`, { name }))
    const { next, name } = spawning(conversation({ reviewerNames: everyName }), spawn(), { ...DRAW, listed: shown })
    expect(name).toBe(named(0))
    expect(next.reviewerNames).toEqual(everyName)
  })

  const flying = (over: Partial<Conversation> = {}): Conversation => conversation({ spawnsInFlight: [spawn()], ...over })

  test('a spawn landing under its epoch with its review open stands in as the reviewer, its id marked', () => {
    const landing = land(flying(), 'b', 4, 2, { agentId: 'ag1', model: 'haiku' })
    expect(landing).toMatchObject({ id: 'ag1', stale: false, stood: true })
    expect(landing.next).toMatchObject({ reviewer: { id: 'ag1', model: 'haiku' }, reviewerIds: ['ag1'] })
  })

  test('its model is the one its hook kept on its entry when that entry names the same id', () => {
    const c = flying({ spawnsInFlight: [spawn({ id: 'ag1', model: 'kept' })] })
    expect(land(c, 'b', 4, 2, { agentId: 'ag1', model: 'result' }).next.reviewer).toEqual({ id: 'ag1', model: 'kept' })
    expect(land(c, 'b', 4, 2, { agentId: 'ag2', model: 'result' }).next.reviewer).toEqual({ id: 'ag2', model: 'result' })
    expect(land(c, 'b', 4, 2, { agentId: 'ag2' }).next.reviewer).toEqual({ id: 'ag2', model: '' })
  })

  test('a result with no id takes its entry\'s id, else the stored reviewer\'s, else lands with none', () => {
    expect(land(flying({ spawnsInFlight: [spawn({ id: 'ag5' })] }), 'b', 4, 2, {})).toMatchObject({ id: 'ag5', stood: true })
    expect(land(flying({ reviewer: { id: 'ag6', model: 'm' } }), 'b', 4, 2, {})).toMatchObject({ id: 'ag6', stood: true })
    const none = land(flying(), 'b', 4, 2, {})
    expect(none).toMatchObject({ id: undefined, stale: false, stood: false })
    expect(none.next).toEqual(flying())
  })

  test('a stale landing marks its id and stands in nothing, and with no id of its own it lands with none, the stored reviewer\'s id not borrowed', () => {
    const stored = flying({ reviewer: { id: 'ag6', model: 'm' } })
    const stale = land(stored, 'b', 4, 1, { agentId: 'ag1', model: 'm' })
    expect(stale).toMatchObject({ id: 'ag1', stale: true, stood: false })
    expect(stale.next).toMatchObject({ reviewer: { id: 'ag6', model: 'm' }, reviewerIds: ['ag1'] })
    expect(land(stored, 'b', 4, 1, {})).toMatchObject({ id: undefined, stale: true, stood: false })
  })

  test('a spawn whose review closed since, with another reviewer stored, is not stood in again, and the stored one stays', () => {
    const c = flying({ review: undefined, reviewer: { id: 'ag6', model: 'm' } })
    const landing = land(c, 'b', 4, 2, { agentId: 'ag1', model: 'm' })
    expect(landing).toMatchObject({ id: 'ag1', stood: false })
    expect(landing.next).toMatchObject({ reviewer: { id: 'ag6', model: 'm' }, reviewerIds: ['ag1'] })
  })

  test('a spawn adopted by name before it landed is stood in again by its own landing even when its review closed', () => {
    const c = flying({ review: undefined, reviewer: { id: 'ag1', model: '' }, reviewerIds: ['ag1'] })
    const landing = land(c, 'b', 4, 2, { agentId: 'ag1', model: 'haiku' })
    expect(landing).toMatchObject({ stood: true })
    expect(landing.next.reviewer).toEqual({ id: 'ag1', model: 'haiku' })
  })

  test('the markers a /clear keeps are the ids, the names and the models the reviewers ran on', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerNames: ['n'], reviewerModels: { ag1: 'm' }, reviewerContext: 7 })
    expect(markers(c)).toEqual({ reviewerIds: ['ag1'], reviewerNames: ['n'], reviewerModels: { ag1: 'm' } })
  })

  // Review 4's brief is going to a spawn: its route is set, and no reviewer has stood in for it yet.
  const routed = { number: 4, record: [], dispatchedAt: 1, nothingWakes: false, briefTo: 'spawn: no reviewer yet' as const }

  test('a landing that stands in for the open review records its id as the reviewer its brief reached', () => {
    expect(land(flying({ review: routed }), 'b', 4, 2, { agentId: 'ag1', model: 'haiku' }).next.review?.briefedId).toBe('ag1')
  })

  test('a landing leaves the id its review\'s route already has, since the id asks whom the brief reached and not who holds the review now', () => {
    expect(land(flying({ review: { ...routed, briefedId: 'ag5' } }), 'b', 4, 2, { agentId: 'ag6', model: 'm' }).next.review?.briefedId).toBe('ag5')
  })

  test('a landing records no id for a review with no route, for a review other than its own, or when it stands in nothing', () => {
    expect(land(flying(), 'b', 4, 2, { agentId: 'ag1' }).next.review?.briefedId).toBeUndefined()
    const other = flying({ review: { ...routed, number: 5 }, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] })
    expect(land(other, 'b', 4, 2, { agentId: 'ag1' }).next.review?.briefedId).toBeUndefined()
    expect(land(flying({ review: routed }), 'b', 4, 1, { agentId: 'ag1' }).next.review?.briefedId).toBeUndefined()
    expect(land(flying({ review: undefined }), 'b', 4, 2, { agentId: 'ag1' }).next.review).toBeUndefined()
  })
})

describe('the choice a reviewer is spawned for', () => {
  const entry = (over: Partial<Conversation['spawnsInFlight'][number]> = {}) => spawn({ choice: 'sonnet', ...over })

  test('a spawn that stands in carries the choice its entry was spawned for, and its model is recorded for its id', () => {
    const next = learn(conversation({ spawnsInFlight: [entry()] }), 'b', 'ag1', 'claude-sonnet-5-5', 'n')
    expect(next.reviewer).toEqual({ id: 'ag1', model: 'claude-sonnet-5-5', choice: 'sonnet' })
    expect(next.reviewerModels).toEqual({ ag1: 'claude-sonnet-5-5' })
    expect(next.spawnsInFlight).toEqual([entry({ id: 'ag1', model: 'claude-sonnet-5-5' })])
  })

  test('a spawn that is not stood in still has its model recorded for its id, and a blank model records none', () => {
    expect(learn(conversation({ spawnsInFlight: [entry({ epoch: 1 })] }), 'b', 'ag1', 'claude-sonnet-5-5', 'n').reviewerModels).toEqual({ ag1: 'claude-sonnet-5-5' })
    expect(learn(conversation({ spawnsInFlight: [entry()] }), 'b', 'ag1', '', 'n').reviewerModels).toEqual({})
  })

  test('an entry without a choice stands in a reviewer without one', () => {
    expect(learn(conversation({ spawnsInFlight: [spawn()] }), 'b', 'ag1', 'm', 'n').reviewer).toEqual({ id: 'ag1', model: 'm' })
  })

  test('landing stands the spawn in with its entry\'s choice and records its model, a stale landing\'s included', () => {
    const landing = land(conversation({ spawnsInFlight: [entry()] }), 'b', 4, 2, { agentId: 'ag1', model: 'claude-sonnet-5-5' })
    expect(landing.next.reviewer).toEqual({ id: 'ag1', model: 'claude-sonnet-5-5', choice: 'sonnet' })
    expect(landing.next.reviewerModels).toEqual({ ag1: 'claude-sonnet-5-5' })
    const stale = land(conversation({ spawnsInFlight: [entry()] }), 'b', 4, 1, { agentId: 'ag1', model: 'claude-sonnet-5-5' })
    expect(stale.next.reviewerModels).toEqual({ ag1: 'claude-sonnet-5-5' })
  })

  test('a landing whose entry is gone keeps the choice of the reviewer already stored under its id', () => {
    const c = conversation({ review: undefined, reviewer: { id: 'ag1', model: '', choice: 'opus' }, reviewerIds: ['ag1'] })
    expect(land(c, 'b', 4, 2, { agentId: 'ag1', model: 'claude-opus-5-5' }).next.reviewer).toEqual({ id: 'ag1', model: 'claude-opus-5-5', choice: 'opus' })
  })

  test('the choice of the spawn in flight for a brief is found by the brief alone, and is none for an unknown brief or an entry that predates choices', () => {
    const c = conversation({ spawnsInFlight: [entry({ brief: 'a', choice: 'opus' }), entry({ brief: 'b', choice: 'claude-opus-4-6' }), spawn({ brief: 'c' })] })
    expect(spawnChoice(c, 'b')).toBe('claude-opus-4-6')
    expect(spawnChoice(c, 'a')).toBe('opus')
    expect(spawnChoice(c, 'c')).toBeUndefined()
    expect(spawnChoice(c, 'unknown')).toBeUndefined()
    expect(spawnChoice(conversation(), 'a')).toBeUndefined()
  })

  test('adoption takes the choice of the current epoch\'s newest spawn in flight, else the conversation\'s', () => {
    const adopted = (over: Partial<Conversation>) => adopt(conversation({ reviewerIds: ['ag0'], ...over }), 'ag1', 'auditor-sam', 1500, TIMEOUT).reviewer
    expect(adopted({ choice: 'haiku', spawnsInFlight: [entry({ choice: 'opus', brief: 'a' }), entry({ choice: 'sonnet', brief: 'b' })] })).toEqual({ id: 'ag1', model: '', choice: 'sonnet' })
    expect(adopted({ choice: 'haiku', spawnsInFlight: [entry({ choice: 'opus', epoch: 1, id: 'ag9' })] })).toEqual({ id: 'ag1', model: '', choice: 'haiku' })
    expect(adopted({ choice: 'haiku' })).toEqual({ id: 'ag1', model: '', choice: 'haiku' })
    expect(adopted({})).toEqual({ id: 'ag1', model: '' })
  })
})

describe('whether a stored reviewer is kept at a switch', () => {
  // The stored reviewer's own model is 'm', which names no id: it is judged by its names.
  const held = (choice: string | undefined, spawnedFor: string | undefined, over: Partial<Conversation> = {}): Conversation =>
    conversation({ review: undefined, reviewerIds: ['ag1'], ...(choice === undefined ? {} : { choice }), reviewer: { id: 'ag1', model: 'm', ...(spawnedFor === undefined ? {} : { choice: spawnedFor }) }, ...over })
  // The same, for a reviewer whose spawn resolved to `model`.
  const ranOn = (model: string, choice: string | undefined, spawnedFor: string | undefined, over: Partial<Conversation> = {}): Conversation =>
    held(choice, spawnedFor, { reviewer: { id: 'ag1', model, ...(spawnedFor === undefined ? {} : { choice: spawnedFor }) }, ...over })

  test('a reviewer spawned for the conversation\'s choice is kept, whatever the ids say, the id it runs included', () => {
    expect(keeps(held('haiku', 'haiku'), {})).toBe(true)
    expect(keeps(held('claude-opus-4-6[1m]', 'claude-opus-4-6[1m]'), { 'claude-opus-4-6[1m]': 'claude-sonnet-5' })).toBe(true)
    expect(keeps(ranOn('claude-haiku-5-5', 'haiku', 'haiku'), { haiku: 'claude-haiku-5-6' })).toBe(true)
    expect(keeps(ranOn('claude-opus-4-6', 'claude-opus-4-6[1m]', 'claude-opus-4-6[1m]'), {})).toBe(true)
  })

  test('a reviewer spawned for another name, whose own id is not known, is kept when both names\' ids are known and equal, and let go otherwise', () => {
    expect(keeps(held('claude-haiku-5-5', 'haiku'), { haiku: 'claude-haiku-5-5-20261001' })).toBe(true)
    expect(keeps(held('sonnet', 'haiku'), { haiku: 'claude-haiku-5-5', sonnet: 'claude-haiku-5-5' })).toBe(true)
    expect(keeps(held('sonnet', 'haiku'), { haiku: 'claude-haiku-5-5' })).toBe(false)
    expect(keeps(held('sonnet', 'haiku'), {})).toBe(false)
    expect(keeps(held('opus', 'claude-opus-4-6'), { opus: 'claude-opus-5-5' })).toBe(false)
  })

  test('a reviewer spawned for another name is kept when the id it runs is the id the choice resolves to, and let go otherwise', () => {
    expect(keeps(ranOn('claude-haiku-5-5', 'claude-haiku-5-5', 'haiku'), {})).toBe(true)
    expect(keeps(ranOn('claude-haiku-5-5', 'claude-haiku-5-5-20261001', 'haiku'), {})).toBe(true)
    expect(keeps(ranOn('claude-haiku-5-5-20261001', 'claude-haiku-5-5', 'haiku'), {})).toBe(true)
    expect(keeps(ranOn('claude-haiku-5-5', 'claude-haiku-5-6', 'haiku'), {})).toBe(false)
    expect(keeps(ranOn('claude-sonnet-5-5', 'sonnet', 'claude-sonnet-5-5'), { sonnet: 'claude-sonnet-5-5' })).toBe(true)
    expect(keeps(ranOn('claude-sonnet-5-5', 'sonnet', 'claude-sonnet-5-5'), { sonnet: 'claude-sonnet-5-6' })).toBe(false)
    expect(keeps(ranOn('claude-sonnet-5-5', 'sonnet', 'claude-sonnet-5-5'), {})).toBe(false)
  })

  test('the id the reviewer runs outweighs what the stored ids say its own name resolves to, both ways', () => {
    expect(keeps(ranOn('claude-haiku-5-5', 'claude-haiku-5-6', 'haiku'), { haiku: 'claude-haiku-5-6' })).toBe(false)
    expect(keeps(ranOn('claude-haiku-5-6', 'claude-haiku-5-6', 'haiku'), { haiku: 'claude-haiku-5-5' })).toBe(true)
  })

  test('where the id the reviewer runs is not known, the names decide through the stored ids: blank, or no full id', () => {
    for (const model of ['', 'm']) {
      expect(keeps(ranOn(model, 'claude-haiku-5-5', 'haiku'), { haiku: 'claude-haiku-5-5' })).toBe(true)
      expect(keeps(ranOn(model, 'claude-haiku-5-6', 'haiku'), { haiku: 'claude-haiku-5-5' })).toBe(false)
      expect(keeps(ranOn(model, 'claude-haiku-5-5', 'haiku'), {})).toBe(false)
    }
  })

  test('the id recorded for the reviewer\'s id is the one it runs when it stores none', () => {
    const adopted = ranOn('', 'claude-haiku-5-5', 'haiku', { reviewerModels: { ag1: 'claude-haiku-5-5' } })
    expect(keeps(adopted, {})).toBe(true)
    expect(keeps({ ...adopted, reviewerModels: { ag1: 'claude-haiku-5-4' } }, { haiku: 'claude-haiku-5-5' })).toBe(false)
  })

  test('a conversation with no choice has switched nothing, and a reviewer with none ran the default', () => {
    expect(keeps(held(undefined, 'sonnet'), {})).toBe(true)
    expect(keeps(held('haiku', undefined), {})).toBe(true)
    expect(keeps(held('sonnet', undefined), {})).toBe(false)
  })

  test('the stored ids are needed only where the comparison goes through an alias', () => {
    expect(needsIds(held('sonnet', 'haiku'))).toBe(true)
    expect(needsIds(held('sonnet', undefined))).toBe(true)
    expect(needsIds(held('haiku', 'haiku'))).toBe(false)
    expect(needsIds(held('haiku', undefined))).toBe(false)
    expect(needsIds(held(undefined, 'sonnet'))).toBe(false)
    expect(needsIds(conversation({ choice: 'sonnet' }))).toBe(false)
    expect(needsIds(held('claude-haiku-5-6', 'claude-haiku-5-5'))).toBe(false)
    expect(needsIds(ranOn('', 'claude-haiku-5-6', 'haiku'))).toBe(true)
  })

  test('where the id the reviewer runs is known, only the choice\'s name can need the stored ids, and the same name needs none', () => {
    expect(needsIds(ranOn('claude-haiku-5-5', 'claude-haiku-5-6', 'haiku'))).toBe(false)
    expect(needsIds(ranOn('claude-haiku-5-5', 'sonnet', 'haiku'))).toBe(true)
    expect(needsIds(ranOn('claude-haiku-5-5', 'haiku', 'haiku'))).toBe(false)
    expect(needsIds(ranOn('', 'sonnet', 'haiku', { reviewerModels: { ag1: 'claude-haiku-5-5' } }))).toBe(true)
    expect(needsIds(ranOn('', 'claude-haiku-5-6', 'haiku', { reviewerModels: { ag1: 'claude-haiku-5-5' } }))).toBe(false)
  })

  test('letting a switched reviewer go clears it like a rotation and notes the reason, and keeps its marks', () => {
    const { next, released } = letGoSwitched(held('sonnet', 'haiku', { reviewerContext: 9 }), {})
    expect(released).toBe('ag1')
    expect(next).toMatchObject({ reviewer: undefined, reviewerContext: 0, lastLetGo: 'model switch', reviewerIds: ['ag1'] })
  })

  test('a reviewer that is kept, or none stored, lets nothing go', () => {
    const kept = held('haiku', 'haiku')
    expect(letGoSwitched(kept, {})).toEqual({ next: kept, released: undefined })
    const none = conversation({ choice: 'sonnet' })
    expect(letGoSwitched(none, {})).toEqual({ next: none, released: undefined })
  })

  test('a reviewer that runs another id than the choice resolves to is let go, and one that runs it is kept, whatever the stored id of its own name', () => {
    const stale = ranOn('claude-haiku-5-5', 'claude-haiku-5-6', 'haiku')
    expect(letGoSwitched(stale, { haiku: 'claude-haiku-5-6' }).released).toBe('ag1')
    expect(letGoSwitchedIdle(stale, { haiku: 'claude-haiku-5-6' }).released).toBe('ag1')
    const current = ranOn('claude-haiku-5-6', 'claude-haiku-5-6', 'haiku')
    expect(letGoSwitched(current, { haiku: 'claude-haiku-5-5' })).toEqual({ next: current, released: undefined })
    expect(letGoSwitchedIdle(current, { haiku: 'claude-haiku-5-5' })).toEqual({ next: current, released: undefined })
  })

  test('the switch\'s own let-go takes an idle reviewer only: no review open, no spawn in flight', () => {
    expect(letGoSwitchedIdle(held('sonnet', 'haiku'), {}).released).toBe('ag1')
    const reviewing = held('sonnet', 'haiku', { review: { number: 4, record: [], dispatchedAt: 1, nothingWakes: false } })
    expect(letGoSwitchedIdle(reviewing, {})).toEqual({ next: reviewing, released: undefined })
    const spawning = held('sonnet', 'haiku', { spawnsInFlight: [spawn()] })
    expect(letGoSwitchedIdle(spawning, {})).toEqual({ next: spawning, released: undefined })
    const same = held('haiku', 'haiku')
    expect(letGoSwitchedIdle(same, {})).toEqual({ next: same, released: undefined })
  })
})

describe('the models a review\'s log names', () => {
  test('the reviewer that held the review names them: the choice it was spawned for and the model it resolved to', () => {
    const c = conversation({ choice: 'opus', reviewer: { id: 'ag1', model: 'claude-haiku-5-5', choice: 'haiku' } })
    expect(reviewModels(c, 4)).toEqual({ configured: 'haiku', resolved: 'claude-haiku-5-5' })
  })

  test('a reviewer whose result has not landed has no resolved model, unless the record of its id has one', () => {
    const adopted = conversation({ reviewer: { id: 'ag1', model: '', choice: 'haiku' } })
    expect(reviewModels(adopted, 4)).toEqual({ configured: 'haiku', resolved: null })
    expect(reviewModels({ ...adopted, reviewerModels: { ag1: 'claude-haiku-5-5' } }, 4)).toEqual({ configured: 'haiku', resolved: 'claude-haiku-5-5' })
  })

  test('with no reviewer the spawn in flight for the review\'s number names the choice', () => {
    const c = conversation({ choice: 'opus', spawnsInFlight: [spawn({ number: 3, choice: 'fable' }), spawn({ number: 4, choice: 'sonnet', brief: 'x' })] })
    expect(reviewModels(c, 4)).toEqual({ configured: 'sonnet', resolved: null })
  })

  test('with neither it is the conversation\'s choice, and with no choice yet, null', () => {
    expect(reviewModels(conversation({ choice: 'opus' }), 4)).toEqual({ configured: 'opus', resolved: null })
    expect(reviewModels(conversation(), 4)).toEqual({ configured: null, resolved: null })
  })

  test('a reviewer with no choice of its own falls to the spawn in flight, then to the conversation\'s choice', () => {
    expect(reviewModels(conversation({ choice: 'opus', reviewer: { id: 'ag1', model: 'm' } }), 4)).toEqual({ configured: 'opus', resolved: 'm' })
  })
})

describe('the model a compaction is priced at', () => {
  test('the model recorded for the compacting reviewer\'s id, whichever reviewer is stored since', () => {
    const c = conversation({ reviewer: { id: 'ag2', model: 'claude-sonnet-5-5', choice: 'sonnet' }, reviewerModels: { ag1: 'claude-haiku-5-5', ag2: 'claude-sonnet-5-5' } })
    expect(compactionModel(c, 'ag1', {})).toBe('claude-haiku-5-5')
    expect(compactionModel(c, 'ag2', {})).toBe('claude-sonnet-5-5')
  })

  test('the stored reviewer\'s own model, for a state that kept none per id', () => {
    expect(compactionModel(conversation({ reviewer: { id: 'ag1', model: 'claude-haiku-5-5' } }), 'ag1', {})).toBe('claude-haiku-5-5')
  })

  test('a stored reviewer adopted before its result landed takes the id its choice gets from the chain', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: '', choice: 'haiku' } })
    expect(compactionModel(c, 'ag1', { haiku: 'claude-haiku-5-5-20261001' })).toBe('claude-haiku-5-5')
    expect(compactionModel(conversation({ reviewer: { id: 'ag1', model: '', choice: 'claude-opus-4-6' } }), 'ag1', {})).toBe('claude-opus-4-6')
  })

  test('with no model recorded and no chain to an id it is unknown, a former reviewer kept only by its id included', () => {
    expect(compactionModel(conversation({ reviewer: { id: 'ag1', model: '', choice: 'haiku' } }), 'ag1', {})).toBeUndefined()
    expect(compactionModel(conversation({ reviewer: { id: 'ag1', model: '' } }), 'ag1', {})).toBeUndefined()
    expect(compactionModel(conversation({ reviewerIds: ['ag0'] }), 'ag0', { haiku: 'claude-haiku-5-5' })).toBeUndefined()
  })
})

describe('the instructions a compaction of a reviewer is given', () => {
  const KEEPS = 'You are the auditor reviewer. Keep: every instruction, rule and preference of the user you have found, with where it was given. Drop: the details of reviews that found nothing to note.'
  const CARRY = 'Carry the findings you have so far in this review, with their evidence, in the summary.'
  const stored = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], ...over })
  // Review 11 open, with `place` as the entries tool has recorded it on the review.
  const reading = (place?: OpenReview['place']): Conversation => stored({ review: { number: 11, record: [], dispatchedAt: 1, nothingWakes: false, ...(place === undefined ? {} : { place }) } })

  test('with no review open they are what the reviewer keeps, and nothing of any review', () => {
    expect(compactionInstructions(stored({ review: undefined }), 'ag1')).toBe(KEEPS)
  })

  test('with a review open they add its number, the line that carries its findings, and the next page of each list the entries tool has served, the record first', () => {
    expect(compactionInstructions(reading({ record: 143, live: 4 }), 'ag1')).toBe(
      `${KEEPS}\n\nReview 11 is open. ${CARRY} Say in the summary where you stopped reading each list of the entries tool, as the \`from\` of its next page: record from=143, live from=4.`,
    )
  })

  test('a list the tool has served no page of is left out', () => {
    expect(compactionInstructions(reading({ record: 9 }), 'ag1')).toContain('as the `from` of its next page: record from=9.')
    expect(compactionInstructions(reading({ live: 4 }), 'ag1')).toContain('as the `from` of its next page: live from=4.')
  })

  test('with neither list served the review is named and its findings carried, and no place is asked for', () => {
    expect(compactionInstructions(reading(), 'ag1')).toBe(`${KEEPS}\n\nReview 11 is open. ${CARRY}`)
    expect(compactionInstructions(reading({}), 'ag1')).toBe(`${KEEPS}\n\nReview 11 is open. ${CARRY}`)
  })

  test('only the stored reviewer has the review: the compaction of a reviewer let go is what the reviewer keeps', () => {
    const replaced = { ...reading({ record: 143 }), reviewer: { id: 'ag2', model: 'm' }, reviewerIds: ['ag1', 'ag2'] }
    expect(compactionInstructions(replaced, 'ag1')).toBe(KEEPS)
    expect(compactionInstructions(replaced, 'ag2')).toContain('Review 11 is open.')
  })

  test('with no reviewer stored, no compaction has a review to name', () => {
    expect(compactionInstructions({ ...reading({ record: 143 }), reviewer: undefined }, 'ag1')).toBe(KEEPS)
  })
})

describe('letting a reviewer go', () => {
  const stored = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerNames: ['n'], reviewerContext: 7, ...over })

  test('a reviewer past the rotation limit is let go with its id returned, its context cleared, its marks kept and the reason noted; one at the limit is not', () => {
    const past = letGo(stored({ reviewerContext: 80_001 }), 'rotation', 'ag1', 80_000)
    expect(past.released).toBe('ag1')
    expect(past.next).toMatchObject({ reviewer: undefined, reviewerContext: 0, reviewerIds: ['ag1'], reviewerNames: ['n'], lastLetGo: 'rotation' })
    const at = stored({ reviewerContext: 80_000 })
    expect(letGo(at, 'rotation', 'ag1', 80_000)).toEqual({ next: at, released: undefined })
  })

  for (const reason of ['switch off', 'session end', 'failed review', 'reaped idle'] as const) {
    test(`a ${reason} lets the stored reviewer go whatever its context: its id returned, its context cleared, its marks kept and the reason noted`, () => {
      const gone = letGo(stored(), reason, 'ag1')
      expect(gone.released).toBe('ag1')
      expect(gone.next).toMatchObject({ reviewer: undefined, reviewerContext: 0, reviewerIds: ['ag1'], reviewerNames: ['n'], lastLetGo: reason })
    })
  }

  test('a refused brief notes its reason and returns the refused id, and leaves the stored reviewer to the spawn that replaces it', () => {
    const c = stored()
    expect(letGo(c, 'refused brief', 'ag1')).toEqual({ next: { ...c, lastLetGo: 'refused brief' }, released: 'ag1' })
  })

  test('a stale landing notes its reason and returns the landed id, the stored reviewer staying', () => {
    const c = stored()
    expect(letGo(c, 'stale landing', 'ag9')).toEqual({ next: { ...c, lastLetGo: 'stale landing' }, released: 'ag9' })
  })

  test('a stale landing whose id is the stored reviewer\'s lets nothing go', () => {
    const c = stored()
    expect(letGo(c, 'stale landing', 'ag1')).toEqual({ next: c, released: undefined })
  })

  test('a rejected spawn notes its reason and returns the learned id, and clears the stored reviewer when it is that id', () => {
    const c = stored({ reviewerContext: 7 })
    expect(letGo(c, 'rejected spawn', 'ag1')).toEqual({ next: { ...c, reviewer: undefined, reviewerContext: 0, lastLetGo: 'rejected spawn' }, released: 'ag1' })
  })

  test('a rejected spawn whose id is not the stored reviewer\'s leaves the stored reviewer', () => {
    const c = stored({ reviewerContext: 7 })
    expect(letGo(c, 'rejected spawn', 'ag9')).toEqual({ next: { ...c, lastLetGo: 'rejected spawn' }, released: 'ag9' })
  })

  test('with no id to let go, nothing is released and the last reason stays; a clearing reason still clears', () => {
    const c = conversation({ reviewerContext: 3, lastLetGo: 'rotation' })
    expect(letGo(c, 'switch off', undefined)).toEqual({ next: { ...c, reviewer: undefined, reviewerContext: 0 }, released: undefined })
    expect(letGo(c, 'refused brief', undefined)).toEqual({ next: c, released: undefined })
    expect(letGo(stored(), 'rejected spawn', undefined)).toEqual({ next: stored(), released: undefined })
  })

  test('a later let-go replaces the reason', () => {
    expect(letGo(stored({ lastLetGo: 'rotation' }), 'switch off', 'ag1').next.lastLetGo).toBe('switch off')
  })
})

describe('the lapse of an open review', () => {
  const stored = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], ...over })
  const dispatchedAt = 1
  const limits = (start: number, finish: number) => ({ start, finish })

  test('a review held by a stored reviewer lapses as never finished once its limit passed, and not before', () => {
    expect(lapseOf(stored(), dispatchedAt + 600_001, limits(600_000, 600_000))).toBe('no finish')
    expect(lapseOf(stored(), dispatchedAt + 600_000, limits(600_000, 600_000))).toBeUndefined()
  })

  test('a review with no stored reviewer lapses as never started once its limit passed, and not before', () => {
    expect(lapseOf(conversation(), dispatchedAt + 600_001, limits(600_000, 600_000))).toBe('no start')
    expect(lapseOf(conversation(), dispatchedAt + 600_000, limits(600_000, 600_000))).toBeUndefined()
  })

  test('each lapse reads its own limit alone', () => {
    expect(lapseOf(stored(), dispatchedAt + 100, limits(1, 99))).toBe('no finish')
    expect(lapseOf(stored(), dispatchedAt + 100, limits(99, 1_000))).toBeUndefined()
    expect(lapseOf(conversation(), dispatchedAt + 100, limits(99, 1_000))).toBe('no start')
    expect(lapseOf(conversation(), dispatchedAt + 100, limits(1_000, 1))).toBeUndefined()
  })

  test('no open review never lapses', () => {
    expect(lapseOf(conversation({ review: undefined }), dispatchedAt + 1_000_000, limits(1, 1))).toBeUndefined()
  })

  test('letting the stuck reviewer go for the lapse clears it, keeps its markers and notes the reason', () => {
    const c = stored({ reviewerContext: 5 })
    expect(letGo(c, 'lapsed', 'ag1')).toEqual({ next: { ...c, reviewer: undefined, reviewerContext: 0, lastLetGo: 'lapsed' }, released: 'ag1' })
  })
})

describe('what the agent list says at a lapse', () => {
  // ag1 holds review 4 and ag0 was let go before it. The plugin's own spawns carry `spawnedBy`.
  const held = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag0', 'ag1'], ...over })
  const spawned = (id: string, over: Partial<AgentInfo> = {}): AgentInfo => listed(id, { spawnedBy: 'auditor', type: 'auditor:reviewer', name: 'auditor-sam', ...over })

  test('the held reviewer is the stored one, and its status is the one the list gives it, whatever it is', () => {
    for (const status of ['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed'] as const) {
      expect(lapseListFacts(ID, held(), [spawned('ag1', { status })])).toMatchObject({ heldId: 'ag1', heldStatus: status })
    }
  })

  test('a held reviewer the list does not show is absent, whatever else it shows', () => {
    expect(lapseListFacts(ID, held(), []).heldStatus).toBe('absent')
    expect(lapseListFacts(ID, held(), [spawned('ag0'), listed('sub1')]).heldStatus).toBe('absent')
  })

  test('a list that could not be read leaves the held reviewer\'s status unread, and names no spawn and no total', () => {
    expect(lapseListFacts(ID, held(), undefined)).toEqual({ heldId: 'ag1', heldStatus: 'unread', unknown: undefined, unknownTotal: undefined })
  })

  test('with no reviewer held there is no id and no status to give, read or not, and the spawns are still named', () => {
    const none = held({ reviewer: undefined })
    expect(lapseListFacts(ID, none, [spawned('ag1')])).toMatchObject({ heldId: undefined, heldStatus: undefined })
    expect(lapseListFacts(ID, none, undefined)).toEqual({ heldId: undefined, heldStatus: undefined, unknown: undefined, unknownTotal: undefined })
    expect(lapseListFacts(ID, none, [spawned('ag9', { status: 'idle' })])).toMatchObject({ unknown: [{ agentId: 'ag9', status: 'idle' }], unknownTotal: 1 })
  })

  test('an unknown spawn is a listed agent the list names as this plugin\'s whose id the state does not know, with its status', () => {
    expect(lapseListFacts(ID, held(), [spawned('ag1'), spawned('ag7', { status: 'idle' }), spawned('ag8', { status: 'running' })])).toMatchObject({
      unknown: [{ agentId: 'ag7', status: 'idle' }, { agentId: 'ag8', status: 'running' }],
      unknownTotal: 2,
    })
  })

  test('a reviewer the state let go, the held reviewer and the worker\'s own agents are never unknown spawns, a name under a reviewer\'s included', () => {
    const agents = [
      spawned('ag0', { status: 'idle' }),
      spawned('ag1'),
      listed('sub1'),
      listed('sub2', { name: 'auditor-sam', type: 'auditor:reviewer' }),
      listed('sub3', { spawnedBy: 'cachier', name: 'auditor-sam' }),
    ]
    expect(lapseListFacts(ID, held(), agents)).toMatchObject({ unknown: [], unknownTotal: 0 })
  })

  test('three are named at most, the first three the list gives, and the total counts every one', () => {
    const agents = [spawned('agA', { status: 'idle' }), spawned('agB'), listed('sub1'), spawned('agC', { status: 'waiting' }), spawned('agD', { status: 'killed' }), spawned('agE')]
    const facts = lapseListFacts(ID, held(), agents)
    expect(facts.unknown).toEqual([{ agentId: 'agA', status: 'idle' }, { agentId: 'agB', status: 'running' }, { agentId: 'agC', status: 'waiting' }])
    expect(facts.unknownTotal).toBe(5)
  })

  test('exactly three are all named, and four name three with a total of four', () => {
    const three = [spawned('agA'), spawned('agB'), spawned('agC')]
    expect(lapseListFacts(ID, held(), three)).toMatchObject({ unknownTotal: 3 })
    expect(lapseListFacts(ID, held(), three).unknown?.length).toBe(3)
    expect(lapseListFacts(ID, held(), [...three, spawned('agD')])).toMatchObject({ unknownTotal: 4 })
    expect(lapseListFacts(ID, held(), [...three, spawned('agD')]).unknown?.length).toBe(3)
  })

  test('it is judged on the conversation it is given: the reviewer a lapse let go is held before the let-go, and known, so never unknown, after it', () => {
    const before = held()
    const after = letGo(before, 'lapsed', 'ag1').next
    const agents = [spawned('ag1', { status: 'idle' })]
    expect(lapseListFacts(ID, before, agents)).toMatchObject({ heldId: 'ag1', heldStatus: 'idle', unknownTotal: 0 })
    expect(lapseListFacts(ID, after, agents)).toMatchObject({ heldId: undefined, heldStatus: undefined, unknownTotal: 0 })
  })
})

describe('the reviewer\'s latest turn end', () => {
  test('is noted on the stored reviewer whose turn ended, and on no other', () => {
    const c = conversation({ reviewer: { id: 'ag1', model: 'm' } })
    expect(withTurnEnd(c, 'ag1', 50).reviewer).toEqual({ id: 'ag1', model: 'm', endedAt: 50 })
    expect(withTurnEnd(c, 'ag9', 50)).toBe(c)
    expect(withTurnEnd(conversation(), 'ag1', 50)).toEqual(conversation())
  })

  test('goes with the reviewer when it is let go', () => {
    expect(letGo(withTurnEnd(conversation({ reviewer: { id: 'ag1', model: 'm' } }), 'ag1', 50), 'reaped idle', 'ag1').next.reviewer).toBeUndefined()
  })
})

describe('the reviewer turn ends that closed nothing', () => {
  const FORMER = 'former reviewer'
  const LET_GO = 'let go during its settle'
  // ag1 is stored and ag0 was let go; review 4 is open, dispatched by the fourth dispatch.
  const held = (over: Partial<Conversation> = {}): Conversation => conversation({ reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag0', 'ag1'], ...over })

  test('a former reviewer\'s turn end is counted on the open review with its agent and arrival time, and the review that took it is named', () => {
    const c = held()
    const counted = countUnmatched(c, 'ag0', FORMER, 7000, 4)
    expect(counted).toMatchObject({ reason: FORMER, review: 4, open: 4 })
    expect(counted.next.review).toMatchObject({ number: 4, record: [], dispatchedAt: 1, nothingWakes: false })
    expect(counted.next.review?.unmatched).toEqual({ former: 1, letGo: 0, last: [{ agentId: 'ag0', at: 7000 }] })
    expect(c.review?.unmatched).toBeUndefined()
  })

  test('a reviewer let go during its settle is counted in a count of its own, beside the other', () => {
    const first = countUnmatched(held(), 'ag0', LET_GO, 7000, 4)
    expect(first).toMatchObject({ reason: LET_GO, review: 4 })
    expect(first.next.review?.unmatched).toEqual({ former: 0, letGo: 1, last: [{ agentId: 'ag0', at: 7000 }] })
    const second = countUnmatched(first.next, 'ag0', FORMER, 7001, 4)
    expect(second.next.review?.unmatched).toEqual({ former: 1, letGo: 1, last: [{ agentId: 'ag0', at: 7000 }, { agentId: 'ag0', at: 7001 }] })
  })

  test('the stored reviewer\'s turn end, and one from an agent the state does not know, count nothing and name no reason', () => {
    const c = held()
    for (const id of ['ag1', 'sub1']) {
      const counted = countUnmatched(c, id, FORMER, 7000, 4)
      expect(counted.next).toBe(c)
      expect(counted.reason).toBeUndefined()
      expect(counted.review).toBeUndefined()
    }
  })

  test('with no review open it names its reason, counts on none and leaves the conversation as it was', () => {
    const c = held({ review: undefined })
    const counted = countUnmatched(c, 'ag0', FORMER, 7000, 4)
    expect(counted.next).toBe(c)
    expect(counted.reason).toBe(FORMER)
    expect(counted.review).toBeUndefined()
    expect(counted.open).toBeUndefined()
  })

  test('a review dispatched after the dispatch count the turn end read is newer than it and is not counted on, though it is the review open; one dispatched by then is counted on', () => {
    const c = held()
    const newer = countUnmatched(c, 'ag0', FORMER, 7000, 3)
    expect(newer.next).toBe(c)
    expect(newer).toMatchObject({ reason: FORMER, review: undefined, open: 4 })
    expect(countUnmatched(c, 'ag0', FORMER, 7000, 4)).toMatchObject({ review: 4, open: 4 })
    expect(countUnmatched(c, 'ag0', FORMER, 7000, 9)).toMatchObject({ review: 4, open: 4 })
  })

  test('only the latest two are kept in full, newest last, in the order they were recorded; the count covers every one', () => {
    let c = held({ reviewerIds: ['ag0', 'ag1', 'agA', 'agB', 'agC', 'agE', 'agD'] })
    for (const [id, at] of [['agA', 100], ['agB', 200], ['agC', 300], ['agE', 400], ['agD', 400]] as const) c = countUnmatched(c, id, FORMER, at, 4).next
    expect(c.review?.unmatched).toEqual({ former: 5, letGo: 0, last: [{ agentId: 'agE', at: 400 }, { agentId: 'agD', at: 400 }] })
  })
})

describe('the reap of an idle reviewer', () => {
  // Dispatch 4 was the last; no review is open and no spawn is in flight, at epoch 2.
  const idle = (over: Partial<Conversation> = {}): Conversation =>
    conversation({ review: undefined, dispatches: 4, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerNames: ['n'], reviewerContext: 7, ...over })
  const timer = { id: 'ag1', dispatches: 4, epoch: 2 }

  test('a stored reviewer with no open review and no spawn in flight has a timer identity: its id, the dispatch count and the epoch', () => {
    expect(idleTimerOf(idle())).toEqual(timer)
  })

  test('no timer identity while a review is open, a spawn is in flight or no reviewer is stored', () => {
    expect(idleTimerOf(idle({ review: conversation().review }))).toBeUndefined()
    expect(idleTimerOf(idle({ spawnsInFlight: [spawn()] }))).toBeUndefined()
    expect(idleTimerOf(idle({ reviewer: undefined }))).toBeUndefined()
  })

  test('the fire lets the same idle reviewer go: its id returned, its context cleared, its marks kept and the reason noted', () => {
    const gone = reapIdle(idle(), timer)
    expect(gone.released).toBe('ag1')
    expect(gone.next).toMatchObject({ reviewer: undefined, reviewerContext: 0, reviewerIds: ['ag1'], reviewerNames: ['n'], lastLetGo: 'reaped idle' })
  })

  const unchanged: [string, Conversation][] = [
    ['a review is open', idle({ review: conversation().review })],
    ['a spawn is in flight', idle({ spawnsInFlight: [spawn()] })],
    ['another reviewer is stored', idle({ reviewer: { id: 'ag2', model: 'm' } })],
    ['no reviewer is stored', idle({ reviewer: undefined })],
    ['a dispatch was made since', idle({ dispatches: 5 })],
    ['the epoch moved', idle({ epoch: 3 })],
  ]
  for (const [when, c] of unchanged) {
    test(`the fire changes nothing when ${when}`, () => {
      expect(reapIdle(c, timer)).toEqual({ next: c, released: undefined })
    })
  }
})

describe('stopMissed', () => {
  test('a stop the engine took is missed when the list still shows the reviewer in any status that is not ended, and says which', () => {
    for (const status of ['pending', 'running', 'waiting', 'idle'] as const) {
      expect(stopMissed(false, [listed('ag1', { status })], 'ag1')).toBe(`the list still shows it ${status}`)
    }
  })

  test('a stop the engine took is not missed when the list shows the reviewer ended, shows it not at all, or could not be read', () => {
    for (const status of ['completed', 'failed', 'killed'] as const) expect(stopMissed(false, [listed('ag1', { status })], 'ag1')).toBeUndefined()
    expect(stopMissed(false, [], 'ag1')).toBeUndefined()
    expect(stopMissed(false, [listed('ag2', { status: 'idle' })], 'ag1')).toBeUndefined()
    expect(stopMissed(false, undefined, 'ag1')).toBeUndefined()
  })

  test('a stop the engine refused is missed whatever the list says, the refusal named first', () => {
    expect(stopMissed(true, undefined, 'ag1')).toBe('the engine refused it')
    expect(stopMissed(true, [], 'ag1')).toBe('the engine refused it')
    expect(stopMissed(true, [listed('ag1', { status: 'killed' })], 'ag1')).toBe('the engine refused it')
  })
})

describe('the idle reviewers a sweep stops', () => {
  const former = (over: Partial<Conversation> = {}): Conversation => conversation({ review: undefined, reviewer: { id: 'ag2', model: 'm' }, reviewerIds: ['ag1', 'ag2', 'ag3'], ...over })

  test('every listed idle reviewer the state knows and does not store is swept, in the list\'s order', () => {
    expect(sweepable(former(), [listed('ag3', { status: 'idle' }), listed('ag2', { status: 'idle' }), listed('ag1', { status: 'idle' })])).toEqual(['ag3', 'ag1'])
  })

  test('the stored reviewer is not swept, idle or not', () => {
    expect(sweepable(former(), [listed('ag2', { status: 'idle' })])).toEqual([])
    expect(sweepable(former({ review: conversation().review }), [listed('ag2', { status: 'idle' })])).toEqual([])
  })

  test('an entry that is not idle is not swept', () => {
    for (const status of ['pending', 'running', 'waiting', 'completed', 'failed', 'killed'] as const) expect(sweepable(former(), [listed('ag1', { status })])).toEqual([])
  })

  test('an entry the state does not know is not swept, whoever spawned it or whatever it is called', () => {
    const agents = [listed('ag9', { status: 'idle', spawnedBy: 'auditor', type: 'auditor:reviewer', name: 'auditor-sam' }), listed('ag8', { status: 'idle', type: 'auditor:reviewer', name: 'auditor-sam-2' })]
    expect(sweepable(former(), agents)).toEqual([])
  })

  test('nothing is swept while a spawn is in flight', () => {
    expect(sweepable(former({ spawnsInFlight: [spawn()] }), [listed('ag1', { status: 'idle' })])).toEqual([])
  })

  test('a reviewer stored by no state at all is swept once the state knows it', () => {
    expect(sweepable(former({ reviewer: undefined }), [listed('ag1', { status: 'idle' })])).toEqual(['ag1'])
  })
})
