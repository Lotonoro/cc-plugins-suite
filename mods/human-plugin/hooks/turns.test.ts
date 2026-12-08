import { expect, test } from 'claude-code/testing'
import type { Notice } from '../types'
import { pointerText } from './done'
import {
  carried, carryHeld, carriesHeld, endHold, endTurn, giveBack, handOver, notEntered, offer, onItsWay, owed, pending, reset, setOnChange, setWalkAsking, startTurn, takeHeld, undelivered, unreadIds,
} from './turns'

// The queue is module state: each test starts from an idle session with nothing held.
// LIVE: every item is still on the list.
const LIVE = () => true
const NOW = async () => LIVE
const kept = (into: string[]) => async (text: string) => {
  into.push(text)
  return true
}

test('setOnChange is told after each change to the held and waiting notices, and pending() keeps the held ones apart from the waiting ones', () => {
  reset()
  let told = 0
  setOnChange(() => {
    told += 1
  })
  startTurn()
  offer({ id: 1, text: 'a' })
  offer({ id: 2, text: 'b' })
  expect(told).toBe(2)
  endTurn('t1', true, LIVE)
  expect(told).toBe(3)
  giveBack([{ id: 0, text: 'z' }])
  expect(pending()).toEqual({ held: [{ id: 0, text: 'z' }, { id: 1, text: 'a' }, { id: 2, text: 'b' }], waiting: [] })
  takeHeld()
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(told).toBe(5)
  setOnChange(() => {})
})

test('a notice offered while the session is idle is submitted, not held', () => {
  reset()
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('submit')
  expect(endTurn('t1', false, LIVE)).toBe(null)
})

test('a notice offered while a turn runs waits for a read point, and is appended there once', async () => {
  reset()
  startTurn()
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('queued')
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a'])
})

test('an appended notice is unread until a step of the turn carries it, and then nothing is left for the turn end', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  await handOver(kept([]), NOW)
  expect(unreadIds()).toEqual([1, 2])
  carried()
  expect(unreadIds()).toEqual([])
  expect(endTurn('t1', false, LIVE)).toBe(null)
})

test('a notice the engine refuses goes back to waiting, with those after it, and the turn end submits their text', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  offer({ id: 3, text: '#3 is done: c' })
  const appended: string[] = []
  await handOver(async text => {
    appended.push(text)
    return text !== '#2 is done: b'
  }, NOW)
  expect(appended).toEqual(['#1 is done: a', '#2 is done: b'])
  expect(unreadIds()).toEqual([1])
  carried()
  const left = endTurn('t1', false, LIVE)?.text
  expect(left).toContain('#2 is done: b')
  expect(left).toContain('#3 is done: c')
  expect(left?.includes('#1 is done:')).toBe(false)
})

test('the turn end submits a pointer, not the text again, for a notice appended that no step carried', async () => {
  reset()
  startTurn()
  offer({ id: 4, text: '#4 is done: d' })
  await handOver(kept([]), NOW)
  const left = endTurn('t1', false, LIVE)?.text
  expect(left).toContain('#4')
  expect(left?.includes('is done:')).toBe(false)
  expect(endTurn('t1', false, LIVE)).toBe(null)
})

test('the turn end leaves the session idle: a later notice is submitted', async () => {
  reset()
  startTurn()
  endTurn('t1', false, LIVE)
  expect(offer({ id: 5, text: '#5 is done: e' })).toBe('submit')
})

test('a turn end that submits keeps the session busy: a notice that lands before that turn starts waits for it', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  expect(endTurn('t1', false, LIVE)?.text).toBe('#1 is done: a')
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('queued')
})

test('a turn-end submit that does not enter holds its notices for the human\'s next prompt, and the session is idle again', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  const submit = endTurn('t1', false, LIVE)
  expect(submit?.notices).toEqual([{ id: 1, text: '#1 is done: a' }])
  notEntered(submit?.notices ?? [])
  expect(takeHeld()).toEqual([{ id: 1, text: '#1 is done: a' }])
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('submit')
})

test('a notice offered while a hand-over is appending waits for the next read point', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  const appended: string[] = []
  await handOver(async text => {
    offer({ id: 2, text: '#2 is done: b' })
    appended.push(text)
    return true
  }, NOW)
  expect(appended).toEqual(['#1 is done: a'])
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a', '#2 is done: b'])
})

test('a /clear drops what the old conversation still held', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  await handOver(async text => text === '#1 is done: a', NOW)
  reset()
  expect(unreadIds()).toEqual([])
  expect(endTurn('t1', false, LIVE)).toBe(null)
  expect(offer({ id: 3, text: '#3 is done: c' })).toBe('submit')
})

test('an interrupt holds the waiting notices for the human\'s next prompt, and submits nothing', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  expect(endTurn('t1', true, LIVE)).toBe(null)
  expect(takeHeld()).toEqual([{ id: 1, text: '#1 is done: a' }])
  expect(takeHeld()).toEqual([])
})

test('an interrupt does not hold a notice already appended: its row is in the conversation, and the next request reads it', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  expect(endTurn('t1', true, LIVE)).toBe(null)
  expect(takeHeld()).toEqual([])
})

test('a held notice a prompt did not carry goes back, ahead of the others', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  giveBack([{ id: 0, text: '#0 is done: z' }])
  expect(takeHeld()).toEqual([
    { id: 0, text: '#0 is done: z' },
    { id: 1, text: '#1 is done: a' },
  ])
})

test('only the human\'s own prompts carry held notices: the composer and the remote bridge', () => {
  expect(carriesHeld({ kind: 'composer' })).toBe(true)
  expect(carriesHeld({ kind: 'bridge' })).toBe(true)
  expect(carriesHeld({ kind: 'plugin' })).toBe(false)
  expect(carriesHeld({ kind: 'peer' })).toBe(false)
  expect(carriesHeld({ kind: 'task-notification' })).toBe(false)
})

test('a /clear drops the held notices too', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  reset()
  expect(takeHeld()).toEqual([])
})

test('a notice that lands before the first one\'s turn starts waits for that turn: one turn carries both, each read once', async () => {
  reset()
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('submit')
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('queued')
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#2 is done: b'])
  carried()
  expect(endTurn('t1', false, LIVE)).toBe(null)
})

test('a submit that does not enter hands its notice and the waiting ones to the next human prompt, and the session is idle again', () => {
  reset()
  const first = { id: 1, text: '#1 is done: a' }
  expect(offer(first)).toBe('submit')
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('queued')
  notEntered([first])
  expect(takeHeld()).toEqual([first, { id: 2, text: '#2 is done: b' }])
  expect(offer({ id: 3, text: '#3 is done: c' })).toBe('submit')
})

test('a turn end drops the notice of an item the agent has removed, and keeps the rest', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  const left = endTurn('t1', false, id => id !== 1)?.text
  expect(left).toContain('#2 is done: b')
  expect(left?.includes('#1 is done:')).toBe(false)
})

test('a turn end with only a removed item\'s notice starts no turn', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  expect(endTurn('t1', false, () => false)).toBe(null)
})

test('an interrupt holds only the notices whose items are still on the list', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  expect(endTurn('t1', true, id => id === 2)).toBe(null)
  expect(takeHeld()).toEqual([{ id: 2, text: '#2 is done: b' }])
})

test('a pointer to an appended notice whose item was removed is not submitted', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  expect(endTurn('t1', false, () => false)).toBe(null)
})

type Prompt = { origin: { kind: string }; text: string; context?: readonly string[] }
type Answer = { text?: string; drop?: unknown }
const composer = (text: string): Prompt => ({ origin: { kind: 'composer' }, text })

test('the human\'s prompt carries the held notices as context, once', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  const seen: unknown[] = []
  const next = async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { text: e.text }
  }
  expect(await carryHeld(composer('hi'), next, LIVE)).toEqual({ text: 'hi' })
  await carryHeld(composer('again'), next, LIVE)
  expect(seen).toEqual([['#1 is done: a'], undefined])
})

test('a held notice whose item the agent removed is dropped, not carried: the human\'s prompt gets only the live ones', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  endTurn('t1', true, LIVE)
  const seen: unknown[] = []
  const next = async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { text: e.text }
  }
  await carryHeld(composer('hi'), next, id => id !== 1)
  expect(seen).toEqual([['#2 is done: b']])
  await carryHeld(composer('again'), next, LIVE)
  expect(seen).toEqual([['#2 is done: b'], undefined])
})

test('a held notice only for removed items carries nothing: the prompt goes through with no context', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  const seen: unknown[] = []
  await carryHeld(composer('hi'), async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { text: e.text }
  }, () => false)
  expect(seen).toEqual([undefined])
  expect(takeHeld()).toEqual([])
})

test('a prompt that is refused gives the held notices back, so the next human prompt carries them', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  const seen: unknown[] = []
  const refused = async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { drop: 'no' }
  }
  expect(await carryHeld(composer('hi'), refused, LIVE)).toEqual({ drop: 'no' })
  await carryHeld(composer('again'), async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { text: e.text }
  }, LIVE)
  expect(seen).toEqual([['#1 is done: a'], ['#1 is done: a']])
})

test('a prompt that throws gives the held notices back and rethrows the error', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  const failing = async (): Promise<Answer> => {
    throw new Error('boom')
  }
  await expect(carryHeld(composer('hi'), failing, LIVE)).rejects.toThrow('boom')
  expect(takeHeld()).toEqual([{ id: 1, text: '#1 is done: a' }])
})

test('a plugin\'s prompt passes through untouched and leaves the held notices for the human', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  endTurn('t1', true, LIVE)
  const plugin: Prompt = { origin: { kind: 'plugin' }, text: 'p' }
  const seen: unknown[] = []
  await carryHeld(plugin, async (e: Prompt): Promise<Answer> => {
    seen.push(e)
    return { text: e.text }
  }, LIVE)
  expect(seen).toEqual([plugin])
  expect(takeHeld()).toEqual([{ id: 1, text: '#1 is done: a' }])
})

test('a queued notice whose item is gone when its row would be appended is dropped, not appended', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  const appended: string[] = []
  await handOver(kept(appended), async () => id => id !== 1)
  expect(appended).toEqual(['#2 is done: b'])
  expect(endTurn('t1', false, LIVE)?.text).toBe('human-plugin: #2 was marked done while you worked; its notice is above.')
})

test('the hand-over reads the list again before each row: an item removed while an earlier row was appended is dropped', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  const items = new Set([1, 2])
  const appended: string[] = []
  await handOver(async text => {
    appended.push(text)
    items.delete(2)
    return true
  }, async () => {
    // A snapshot of the list at the call, as the mod's read takes it: a check made once, before the loop, would not see the removal.
    const snapshot = new Set(items)
    return id => snapshot.has(id)
  })
  expect(appended).toEqual(['#1 is done: a'])
})

test('a second end of the same turn changes nothing: a submit the first end made keeps the session busy', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  expect(endTurn('t1', false, LIVE)?.text).toBe('#1 is done: a')
  expect(endTurn('t1', false, LIVE)).toBe(null)
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('queued')
})

test('an interrupt during a hand-over\'s append holds the notices it had not appended, and the one in flight once it is refused', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: 'a' })
  offer({ id: 2, text: 'b' })
  const appended: string[] = []
  let started!: () => void
  const begun = new Promise<void>(resolve => { started = resolve })
  let verdict!: (kept: boolean) => void
  const decided = new Promise<boolean>(resolve => { verdict = resolve })
  const run = handOver(async text => {
    appended.push(text)
    started()
    return decided
  }, NOW)
  await begun
  expect(endTurn('t1', true, LIVE)).toBe(null)
  verdict(false)
  await run
  expect(appended).toEqual(['a'])
  expect(takeHeld().map(notice => notice.id)).toEqual([1, 2])
})

test('an interrupt during a hand-over\'s append delivers the notice in flight once, and holds the notices after it, never appending them', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: 'a' })
  offer({ id: 2, text: 'b' })
  const appended: string[] = []
  let started!: () => void
  const begun = new Promise<void>(resolve => { started = resolve })
  let verdict!: (kept: boolean) => void
  const decided = new Promise<boolean>(resolve => { verdict = resolve })
  const run = handOver(async text => {
    appended.push(text)
    started()
    return decided
  }, NOW)
  await begun
  expect(endTurn('t1', true, LIVE)).toBe(null)
  verdict(true)
  await run
  expect(appended).toEqual(['a'])
  expect(takeHeld().map(notice => notice.id)).toEqual([2])
})

test('a notice appended after an interrupt ended its turn is not pointed at by the next turn\'s end', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: 'a' })
  let started!: () => void
  const begun = new Promise<void>(resolve => { started = resolve })
  let verdict!: (kept: boolean) => void
  const decided = new Promise<boolean>(resolve => { verdict = resolve })
  const run = handOver(async () => {
    started()
    return decided
  }, NOW)
  await begun
  expect(endTurn('t1', true, LIVE)).toBe(null)
  verdict(true)
  await run
  startTurn()
  expect(endTurn('t2', false, LIVE)).toBe(null)
})

test('a notice appended after a normal end of its turn is not pointed at by the next turn\'s end', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: 'a' })
  let started!: () => void
  const begun = new Promise<void>(resolve => { started = resolve })
  let verdict!: (kept: boolean) => void
  const decided = new Promise<boolean>(resolve => { verdict = resolve })
  const run = handOver(async () => {
    started()
    return decided
  }, NOW)
  await begun
  expect(endTurn('t1', false, LIVE)).toBe(null)
  verdict(true)
  await run
  startTurn()
  expect(endTurn('t2', false, LIVE)).toBe(null)
})

// A walk is asking (walk.ts switches it): the engine refuses a submit made while the walk's command hook is in flight, so none is tried. Each test that
// switches it on starts from reset(), which switches it off.
test('while a walk is asking, a notice offered to an idle session waits and no submit is asked for: the session stays idle, and the saved record is told', () => {
  reset()
  let told = 0
  setOnChange(() => {
    told += 1
  })
  setWalkAsking(true)
  expect(offer({ id: 1, text: 'a' })).toBe('walk')
  expect(offer({ id: 2, text: 'b' })).toBe('walk')
  expect(told).toBe(2)
  expect(pending()).toEqual({ held: [], waiting: [{ id: 1, text: 'a' }, { id: 2, text: 'b' }] })
  setOnChange(() => {})
})

test('a notice offered while a turn runs goes to its read point when a walk is asking, as it does without one', async () => {
  reset()
  startTurn()
  setWalkAsking(true)
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('queued')
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a'])
})

test('a walk that cannot arm its release ends the hold itself: the next notice takes the idle path, and the turn it starts appends the walk\'s earlier notice once', async () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  setWalkAsking(false)
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('submit')
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a'])
})

test('the next turn to start appends the notices a walk kept, once each, and leaves out the one whose item has gone', async () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  offer({ id: 3, text: '#3 is done: c' })
  setWalkAsking(false)
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), async () => id => id !== 2)
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a', '#3 is done: c'])
  expect(pending()).toEqual({ held: [], waiting: [] })
})

test('a turn that ends, not interrupted, while a walk is asking submits nothing: its leftovers wait with the pointer to a notice it appended, the session is idle, and the walk\'s release delivers both', async () => {
  reset()
  let told = 0
  setOnChange(() => {
    told += 1
  })
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  offer({ id: 2, text: '#2 is done: b' })
  offer({ id: 3, text: '#3 is done: c' })
  setWalkAsking(true)
  const before = told
  expect(endTurn('t1', false, id => id !== 3)).toBe(null)
  expect(told).toBeGreaterThan(before)
  expect(pending()).toEqual({ held: [], waiting: [{ id: 2, text: '#2 is done: b' }] })
  expect(offer({ id: 4, text: '#4 is done: d' })).toBe('walk')
  expect(endHold(LIVE)).toEqual({
    text: 'human-plugin: #1 was marked done while you worked; its notice is above.\n\n#2 is done: b\n\n#4 is done: d',
    notices: [{ id: 2, text: '#2 is done: b' }, { id: 4, text: '#4 is done: d' }],
    pointed: [1],
    pointedNames: [],
  })
  setOnChange(() => {})
})

test('a request that starts before the walk\'s release carries the notices a turn appended, so the release does not point to them', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  setWalkAsking(true)
  expect(endTurn('t1', false, LIVE)).toBe(null)
  startTurn()
  carried()
  expect(endTurn('t2', false, LIVE)).toBe(null)
  offer({ id: 2, text: '#2 is done: b' })
  expect(endHold(LIVE)).toEqual({ text: '#2 is done: b', notices: [{ id: 2, text: '#2 is done: b' }], pointed: [], pointedNames: [] })
})

test('a pointer a turn kept for the walk\'s release is left out when the item of the notice it points to has gone', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  await handOver(kept([]), NOW)
  setWalkAsking(true)
  expect(endTurn('t1', false, LIVE)).toBe(null)
  expect(endHold(id => id !== 1)?.text).toBe('human-plugin: #2 was marked done while you worked; its notice is above.')
})

test('a turn that is interrupted while a walk is asking holds its leftovers for the human\'s next prompt, as it does without one', () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  setWalkAsking(true)
  expect(endTurn('t1', true, LIVE)).toBe(null)
  expect(pending()).toEqual({ held: [{ id: 1, text: '#1 is done: a' }], waiting: [] })
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('walk')
})

test('a /clear ends the hold: a notice offered afterwards takes the idle path', () => {
  reset()
  setWalkAsking(true)
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('walk')
  reset()
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('submit')
})

// The walk's release (deliver.ts makes it a second after the walk's end): it ends the hold and takes what is owed, by the rule a turn's end uses.
test('the release ends the hold and delivers the waiting notices whose items are still on the list as one prompt, each once, and the session is busy until that prompt enters', () => {
  reset()
  let told = 0
  setOnChange(() => {
    told += 1
  })
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  offer({ id: 2, text: '#2 is done: b' })
  offer({ id: 3, text: '#3 is done: c' })
  const before = told
  expect(endHold(id => id !== 2)).toEqual({
    text: '#1 is done: a\n\n#3 is done: c',
    notices: [{ id: 1, text: '#1 is done: a' }, { id: 3, text: '#3 is done: c' }],
    pointed: [],
    pointedNames: [],
  })
  expect(told).toBeGreaterThan(before)
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(endHold(LIVE)).toBe(null)
  // The prompt is starting a turn: a notice that lands before it starts waits for it.
  expect(offer({ id: 4, text: '#4 is done: d' })).toBe('queued')
  setOnChange(() => {})
})

test('a release with nothing owed delivers nothing, tells the saved record of nothing, ends the hold and leaves the session idle: the next notice takes the idle path', () => {
  reset()
  let told = 0
  setOnChange(() => {
    told += 1
  })
  setWalkAsking(true)
  expect(endHold(LIVE)).toBe(null)
  expect(told).toBe(0)
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('submit')
  setOnChange(() => {})
})

test('a release whose only waiting notices are for items that have gone delivers nothing and ends the hold', () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  expect(endHold(() => false)).toBe(null)
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('submit')
})

test('a release whose prompt does not enter holds its notices for the human\'s next prompt, and the session is idle again', () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  const submit = endHold(LIVE)
  notEntered(submit?.notices ?? [])
  expect(takeHeld()).toEqual([{ id: 1, text: '#1 is done: a' }])
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('submit')
})

test('a release with a turn running delivers nothing but ends the hold: that turn appends the waiting notices at its read point, and its end submits what it leaves', async () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  startTurn()
  expect(endHold(LIVE)).toBe(null)
  expect(pending()).toEqual({ held: [], waiting: [{ id: 1, text: '#1 is done: a' }] })
  // A notice offered after the release goes to the running turn, and not to the walk.
  expect(offer({ id: 2, text: '#2 is done: b' })).toBe('queued')
  expect(endTurn('t1', false, LIVE)?.text).toBe('#1 is done: a\n\n#2 is done: b')
})

test('a release with a turn running leaves the notices for that turn\'s read point, which appends each once', async () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  startTurn()
  expect(endHold(LIVE)).toBe(null)
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  await handOver(kept(appended), NOW)
  expect(appended).toEqual(['#1 is done: a'])
})

test('a release while a submit is starting a turn delivers nothing: the notices wait for that turn', () => {
  reset()
  expect(offer({ id: 1, text: '#1 is done: a' })).toBe('submit')
  setWalkAsking(true)
  offer({ id: 2, text: '#2 is done: b' })
  expect(endHold(LIVE)).toBe(null)
  expect(pending()).toEqual({ held: [], waiting: [{ id: 2, text: '#2 is done: b' }] })
})

test('a turn that starts while the hold is on appends the notices a walk kept, and the release has nothing left to deliver', async () => {
  reset()
  setWalkAsking(true)
  offer({ id: 1, text: '#1 is done: a' })
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  carried()
  expect(appended).toEqual(['#1 is done: a'])
  expect(endHold(LIVE)).toBe(null)
  expect(endTurn('t1', false, LIVE)).toBe(null)
})

test('the release leaves the notices an interrupt held for the human\'s prompt, and a pointer to an interrupted turn\'s appended notices is not sent', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  offer({ id: 2, text: '#2 is done: b' })
  setWalkAsking(true)
  expect(endTurn('t1', true, LIVE)).toBe(null)
  offer({ id: 3, text: '#3 is done: c' })
  expect(endHold(LIVE)).toEqual({ text: '#3 is done: c', notices: [{ id: 3, text: '#3 is done: c' }], pointed: [], pointedNames: [] })
  expect(takeHeld()).toEqual([{ id: 2, text: '#2 is done: b' }])
})

test('a release whose only owed notices are held ones delivers nothing, and they stay for the human\'s next prompt', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  offer({ id: 2, text: '#2 is done: b' })
  endTurn('t0', true, LIVE)
  setWalkAsking(true)
  startTurn()
  offer({ id: 3, text: '#3 is done: c' })
  await handOver(kept([]), NOW)
  expect(endTurn('t1', true, LIVE)).toBe(null)
  expect(endHold(LIVE)).toBe(null)
  expect(takeHeld()).toEqual([{ id: 2, text: '#2 is done: b' }])
})

test('a release delivers a pointer alone when a turn that ended during the walk left only appended notices no request carried', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  setWalkAsking(true)
  expect(endTurn('t1', false, LIVE)).toBe(null)
  expect(endHold(LIVE)).toEqual({
    text: 'human-plugin: #1 was marked done while you worked; its notice is above.',
    notices: [],
    pointed: [1],
    pointedNames: [],
  })
})

test('a release that has pointed to the appended notices has taken them: a turn that ends later does not point to them again', async () => {
  reset()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(kept([]), NOW)
  setWalkAsking(true)
  expect(endTurn('t1', false, LIVE)).toBe(null)
  const submit = endHold(LIVE)
  expect(submit?.pointed).toEqual([1])
  // The prompt did not enter, so no request carried the pointer; a turn that starts and ends afterwards leaves it unsaid.
  notEntered(submit?.notices ?? [])
  startTurn()
  offer({ id: 2, text: '#2 is done: b' })
  expect(endTurn('t2', false, LIVE)?.text).toBe('#2 is done: b')
})

// ---- An entry about no item: the question whether the Agent TODO list is current (todo.ts words it, deliver.ts offers it). It has no id, a pointer line of its own and a name, so
// what the human list holds never decides whether it is owed. The predicates below answer as the hooks' do: an id is on the list or it is not, and the id an entry about no item
// lacks (`undefined`) is never on it.
const ASK: Notice = { text: 'Is your list current?', pointer: 'human-plugin: the question about your list is above.', name: 'the list question' }
const NAME = 'the list question'
const item = (id: number): Notice => ({ id, text: `#${id} is done: item` })
const onList = (...ids: number[]) => (id: number): boolean => ids.includes(id)
const readOf = (...ids: number[]) => async () => onList(...ids)
// A prompt that enters, and what it was passed as context.
const entering = (seen: unknown[]) => async (e: Prompt): Promise<Answer> => {
  seen.push(e.context)
  return { text: e.text }
}

test('an item\'s entry is owed while its item is on the list, an entry about no item always, and any other entry never, though the list could not be read and every id is kept', () => {
  expect(owed(item(1), onList(1))).toBe(true)
  expect(owed(item(1), onList(2))).toBe(false)
  expect(owed(ASK, onList())).toBe(true)
  expect(owed(ASK, () => true)).toBe(true)
  // No numeric id and none of the fields an entry about no item has: it names no item and no question, so there is nothing to deliver for.
  for (const stray of [
    { text: 'x' },
    { id: 'one', text: 'x' },
    { text: 'x', pointer: 'p' },
    { text: 'x', name: 'n' },
    { pointer: 'p', name: 'n' },
    { text: 'x', pointer: 1, name: 'n' },
    { text: 3, pointer: 'p', name: 'n' },
    { text: 'x', pointer: 'p', name: null },
  ]) {
    expect(owed(stray as never, () => true)).toBe(false)
  }
})

test('an entry about no item offered while a turn runs is appended at the next read point, once, with no item on the list; a request that carries it leaves nothing for the turn\'s end', async () => {
  reset()
  startTurn()
  expect(offer(ASK)).toBe('queued')
  const appended: string[] = []
  await handOver(kept(appended), readOf())
  await handOver(kept(appended), readOf())
  expect(appended).toEqual([ASK.text])
  carried()
  expect(endTurn('t1', false, onList())).toBe(null)
})

test('a read point drops an item\'s notice only for its own item, and keeps the entry about no item between the notices that stay, in the order they came', async () => {
  reset()
  startTurn()
  offer(item(1))
  offer(ASK)
  offer(item(2))
  const appended: string[] = []
  await handOver(kept(appended), readOf(2))
  expect(appended).toEqual([ASK.text, '#2 is done: item'])
})

test('a turn that ends before a read point submits one prompt with the entry\'s text among the notices waiting, in the order they came, and a submit that does not enter holds all of them', () => {
  reset()
  startTurn()
  offer(item(1))
  offer(ASK)
  offer(item(2))
  const submit = endTurn('t1', false, onList(1, 2))
  expect(submit).toEqual({ text: ['#1 is done: item', ASK.text, '#2 is done: item'].join('\n\n'), notices: [item(1), ASK, item(2)], pointed: [], pointedNames: [] })
  notEntered(submit?.notices ?? [])
  expect(takeHeld()).toEqual([item(1), ASK, item(2)])
})

test('a turn\'s end submits the text of a waiting entry about no item though no item is on the list, and drops the notices of the items that are gone', () => {
  reset()
  startTurn()
  offer(item(1))
  offer(ASK)
  expect(endTurn('t1', false, onList())?.text).toBe(ASK.text)
})

test('a turn that ends with the entry appended and no request after it submits its own pointer line after the pointer to the items\' notices appended, and never its text', async () => {
  reset()
  startTurn()
  offer(item(4))
  offer(ASK)
  await handOver(kept([]), readOf(4))
  const submit = endTurn('t1', false, onList(4))
  expect(submit).toEqual({ text: `${pointerText([4])}\n\n${ASK.pointer}`, notices: [], pointed: [4], pointedNames: [NAME] })
  expect(submit?.text.includes(ASK.text)).toBe(false)
  // The prompt keeps the session busy until its turn starts.
  expect(offer(item(5))).toBe('queued')
})

test('a turn that ends with only the entry appended and no request after it submits its pointer line alone, though no item is on the list', async () => {
  reset()
  startTurn()
  offer(item(1))
  offer(ASK)
  await handOver(kept([]), readOf(1))
  expect(endTurn('t1', false, onList())?.text).toBe(ASK.pointer)
})

test('an interrupt holds the entry for the human\'s next prompt though no item is on the list, and that prompt carries it as context once', async () => {
  reset()
  startTurn()
  offer(ASK)
  expect(endTurn('t1', true, onList())).toBe(null)
  expect(pending()).toEqual({ held: [ASK], waiting: [] })
  const seen: unknown[] = []
  await carryHeld(composer('hi'), entering(seen), onList())
  await carryHeld(composer('again'), entering(seen), onList())
  expect(seen).toEqual([[ASK.text], undefined])
})

test('the human\'s prompt carries a held entry about no item, beside the held notices of the items still on the list, in the order they were held', async () => {
  reset()
  startTurn()
  offer(item(1))
  offer(ASK)
  offer(item(2))
  endTurn('t1', true, onList(1, 2))
  const seen: unknown[] = []
  await carryHeld(composer('hi'), entering(seen), onList(2))
  expect(seen).toEqual([[`${ASK.text}\n\n#2 is done: item`]])
})

test('a refused submit holds the entry, and a prompt of the human\'s that is refused gives it back, so the next prompt carries it once', async () => {
  reset()
  expect(offer(ASK)).toBe('submit')
  notEntered([ASK])
  expect(pending()).toEqual({ held: [ASK], waiting: [] })
  const seen: unknown[] = []
  await carryHeld(composer('hi'), async (e: Prompt): Promise<Answer> => {
    seen.push(e.context)
    return { drop: 'no' }
  }, onList())
  expect(pending()).toEqual({ held: [ASK], waiting: [] })
  await carryHeld(composer('again'), entering(seen), onList())
  await carryHeld(composer('once more'), entering(seen), onList())
  expect(seen).toEqual([[ASK.text], [ASK.text], undefined])
})

test('while a walk is asking the entry waits and no submit is tried; the walk\'s release delivers it once, beside the notices that waited with it', () => {
  reset()
  setWalkAsking(true)
  expect(offer(ASK)).toBe('walk')
  expect(offer(item(1))).toBe('walk')
  expect(pending()).toEqual({ held: [], waiting: [ASK, item(1)] })
  expect(endHold(onList(1))).toEqual({ text: `${ASK.text}\n\n#1 is done: item`, notices: [ASK, item(1)], pointed: [], pointedNames: [] })
  expect(endHold(onList(1))).toBe(null)
})

test('a release that finds the entry appended and no request after it submits its pointer line, naming it, and not its text', async () => {
  reset()
  startTurn()
  offer(ASK)
  await handOver(kept([]), readOf())
  setWalkAsking(true)
  expect(endTurn('t1', false, onList())).toBe(null)
  expect(undelivered(NAME)).toBe('unread')
  expect(endHold(onList())).toEqual({ text: ASK.pointer, notices: [], pointed: [], pointedNames: [NAME] })
})

test('the next turn to start appends the entry a walk kept, once', async () => {
  reset()
  setWalkAsking(true)
  offer(ASK)
  setWalkAsking(false)
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), readOf())
  await handOver(kept(appended), readOf())
  expect(appended).toEqual([ASK.text])
  expect(endHold(onList())).toBe(null)
})

test('a /clear drops the entry from every list', async () => {
  reset()
  startTurn()
  offer(ASK)
  endTurn('t0', true, onList())
  startTurn()
  offer(ASK)
  await handOver(kept([]), readOf())
  offer(ASK)
  reset()
  expect(undelivered(NAME)).toBe(null)
  expect(pending()).toEqual({ held: [], waiting: [] })
})

test('an entry with no numeric id and none of the fields of an entry about no item is dropped at every site, though every item is on the list', async () => {
  const stray = { text: 'stray' } as unknown as Notice
  reset()
  startTurn()
  offer(stray)
  const appended: string[] = []
  await handOver(kept(appended), NOW)
  expect(appended).toEqual([])
  reset()
  startTurn()
  offer(stray)
  expect(endTurn('t1', false, LIVE)).toBe(null)
  reset()
  startTurn()
  offer(stray)
  expect(endTurn('t1', true, LIVE)).toBe(null)
  expect(takeHeld()).toEqual([])
  reset()
  setWalkAsking(true)
  offer(stray)
  expect(endHold(LIVE)).toBe(null)
  reset()
  giveBack([stray])
  const seen: unknown[] = []
  await carryHeld(composer('hi'), entering(seen), LIVE)
  expect(seen).toEqual([undefined])
})

test('the entry is undelivered while it waits, then while it is appended and unread, and the test names which; once a request has carried it, it is not', async () => {
  reset()
  expect(undelivered(NAME)).toBe(null)
  startTurn()
  offer(ASK)
  expect(undelivered(NAME)).toBe('waiting')
  await handOver(kept([]), readOf())
  expect(undelivered(NAME)).toBe('unread')
  carried()
  expect(undelivered(NAME)).toBe(null)
})

test('the entry is undelivered while it is held for the human\'s next prompt; not while that prompt is awaited with it, again if that prompt is refused, and not once a prompt carrying it has entered', async () => {
  reset()
  startTurn()
  offer(ASK)
  endTurn('t1', true, onList())
  expect(undelivered(NAME)).toBe('held')
  const during: (string | null)[] = []
  await carryHeld(composer('hi'), async (e: Prompt): Promise<Answer> => {
    during.push(undelivered(NAME))
    return { drop: 'no', text: e.text }
  }, onList())
  expect(during).toEqual([null])
  expect(undelivered(NAME)).toBe('held')
  await carryHeld(composer('again'), async (e: Prompt): Promise<Answer> => ({ text: e.text }), onList())
  expect(undelivered(NAME)).toBe(null)
})

test('a refused submit holds the entry: it is undelivered, as held', () => {
  reset()
  expect(offer(ASK)).toBe('submit')
  notEntered([ASK])
  expect(undelivered(NAME)).toBe('held')
})

test('the test knows the entry by its name: the notice of an item, or an entry of another name, is never it', () => {
  reset()
  startTurn()
  offer(item(1))
  offer({ text: 'another', pointer: 'p', name: 'another entry' })
  expect(undelivered(NAME)).toBe(null)
  expect(undelivered('another entry')).toBe('waiting')
  endTurn('t1', true, onList(1))
  expect(undelivered(NAME)).toBe(null)
  expect(undelivered('another entry')).toBe('held')
})

test('when copies of the entry sit in more than one list the test names the list that reaches the agent sooner: waiting or unread before held', async () => {
  reset()
  startTurn()
  offer(ASK)
  endTurn('t1', true, onList())
  expect(undelivered(NAME)).toBe('held')
  startTurn()
  offer(ASK)
  expect(undelivered(NAME)).toBe('waiting')
  await handOver(kept([]), readOf())
  expect(undelivered(NAME)).toBe('unread')
})

test('a turn\'s end that takes the waiting entry for its prompt leaves it in no list: it is not undelivered while that prompt starts its turn, nor once the turn has started', () => {
  reset()
  startTurn()
  offer(ASK)
  expect(endTurn('t1', false, onList())?.text).toBe(ASK.text)
  expect(undelivered(NAME)).toBe(null)
  startTurn()
  expect(undelivered(NAME)).toBe(null)
})

test('while a read point awaits the entry\'s append it is in no list; a refused append puts it back to waiting, and a kept row leaves it unread', async () => {
  reset()
  startTurn()
  offer(ASK)
  const during: (string | null)[] = []
  await handOver(async () => {
    during.push(undelivered(NAME))
    return false
  }, readOf())
  expect(during).toEqual([null])
  expect(undelivered(NAME)).toBe('waiting')
  await handOver(async () => {
    during.push(undelivered(NAME))
    return true
  }, readOf())
  expect(during).toEqual([null, null])
  expect(undelivered(NAME)).toBe('unread')
})

// The windows in which the entry is in no list though the agent has not read it (turns.ts holds three lists and no record of a submit in flight): a question offered in one is delivered a
// second time, which costs the agent one more read of it and nothing is lost.
test('after a turn\'s end has submitted a prompt that points to the appended entry, it is not undelivered until that turn starts; one offered then is appended at that turn\'s first read point', async () => {
  reset()
  startTurn()
  offer(ASK)
  await handOver(kept([]), readOf())
  expect(endTurn('t1', false, onList())?.text).toBe(ASK.pointer)
  expect(undelivered(NAME)).toBe(null)
  expect(offer(ASK)).toBe('queued')
  expect(undelivered(NAME)).toBe('waiting')
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), readOf())
  expect(appended).toEqual([ASK.text])
})

test('an interrupt after the entry was appended leaves it in no list: it is not undelivered, and one offered with the session idle is submitted as its own turn', async () => {
  reset()
  startTurn()
  offer(ASK)
  await handOver(kept([]), readOf())
  expect(endTurn('t1', true, onList())).toBe(null)
  expect(undelivered(NAME)).toBe(null)
  expect(offer(ASK)).toBe('submit')
})

test('while an idle submit of the entry has not yet started its turn it is not undelivered; one offered then waits, and that turn appends it at its start', async () => {
  reset()
  expect(offer(ASK)).toBe('submit')
  expect(undelivered(NAME)).toBe(null)
  expect(offer(ASK)).toBe('queued')
  expect(undelivered(NAME)).toBe('waiting')
  startTurn()
  const appended: string[] = []
  await handOver(kept(appended), readOf())
  expect(appended).toEqual([ASK.text])
})

test('the idle rule\'s input says an answer is on its way while the entry waits or is appended unread, and nothing once a request has carried it', async () => {
  reset()
  expect(onItsWay()).toBe(null)
  startTurn()
  offer(ASK)
  expect(onItsWay()).toBe('answer')
  await handOver(kept([]), readOf())
  expect(onItsWay()).toBe('answer')
  carried()
  expect(onItsWay()).toBe(null)
})

test('a held entry is not on its way: the idle rule\'s input is nothing while it waits for the human\'s next prompt', () => {
  reset()
  startTurn()
  offer(ASK)
  endTurn('t1', true, onList())
  expect(onItsWay()).toBe(null)
})
