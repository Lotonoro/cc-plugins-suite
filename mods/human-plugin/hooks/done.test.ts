import { expect, test } from 'claude-code/testing'
import {
  REASK,
  SEND_NOW_GUARD_MS,
  answerOf,
  answerShown,
  doneNotice,
  expire,
  findOpen,
  formsOf,
  isNumbered,
  optionText,
  orderedOptions,
  pointerText,
  press,
  reopen,
  reply,
  replyText,
  sendNow,
  turnsOf,
  undo,
  windowUnchanged,
  type Form,
} from './done'
import { TOOL, act, mergeRestored, normalizeStore, parseInput } from './items'
import { replay, rowsOf, type Source } from './replay'
import type { Item, Store, Turn } from '../types'

const item: Item = {
  id: 3,
  title: 'Pick a db',
  detail: 'postgres or sqlite',
  blocking: true,
  createdAt: 0,
  state: 'open',
  pressedAt: null,
  note: null,
  agent: null,
  unread: false,
  posed: false,
  options: [], answer: null, yesno: false, replied: false, doneLabel: null, thread: [], windowTurns: [], windowChanged: false, reasks: 0,
}
const store: Store = { items: [item], next: 4, term: null }
const stateOf = (s: Store) => s.items[0]?.state

test('the notice names the item by id and title, in the marker form the replay reads, and never carries the brief', () => {
  const brief = 'Long brief. '.repeat(200)
  const text = doneNotice({ ...item, detail: brief, state: 'done-pending' })
  expect(text.startsWith('#3 is done: Pick a db\nThe human marked it done.')).toBe(true)
  expect(text).not.toContain('Long brief.')
  expect(text).not.toContain('postgres or sqlite')
  expect(doneNotice({ ...item, detail: '' })).toBe(doneNotice({ ...item, detail: brief }))
})

test('a line break in the title or in a chosen option is drawn as a space, so no line of the notice reads as another marker', () => {
  const text = doneNotice({ ...item, title: 'Pick\n#9 is done: a db', options: [{ label: 'a\n#8 is done: b', description: '', recommended: false }], answer: 'a\n#8 is done: b', state: 'done-pending' })
  expect(text.split('\n').filter(line => /^#\d+ is done:/.test(line))).toEqual(['#3 is done: Pick #9 is done: a db'])
  expect(text).toContain('The human chose a #8 is done: b on #3.')
})

test('a reply\'s own spacing reaches the agent as the human typed it: only a line break becomes a space', () => {
  const text = doneNotice({ ...item, answer: 'use  `a  b`\tthen\nmore', state: 'done-pending' })
  expect(text).toContain('use  `a  b`\tthen more')
})

test('the pointer names the items whose notices are already in the conversation, and does not repeat a notice', () => {
  expect(pointerText([3])).toContain('#3')
  expect(pointerText([3, 5])).toContain('#3, #5')
  for (const text of [pointerText([3]), pointerText([3, 5])]) expect(/#\d+ is done:/.test(text)).toBe(false)
})

test('a done press opens the undo window and sends nothing yet', () => {
  const waiting = press(store, 3, 1000, null)
  expect(stateOf(waiting)).toBe('done-waiting')
  expect(waiting.items[0]?.pressedAt).toBe(1000)
})

test('a second press inside the window changes nothing; an undo cancels it, and the expiry then sends nothing', () => {
  const waiting = press(store, 3, 1000, null)
  expect(press(waiting, 3, 2000, null)).toEqual(waiting)
  const cancelled = undo(waiting, 3)
  expect(stateOf(cancelled)).toBe('open')
  const expired = expire(cancelled, 3, 1000)
  expect(expired.sent).toBe(null)
  expect(stateOf(expired.store)).toBe('open')
})

test('expiry of an open window sends the item exactly once', () => {
  const waiting = press(store, 3, 1000, null)
  const first = expire(waiting, 3, 1000)
  expect(first.sent?.id).toBe(3)
  expect(stateOf(first.store)).toBe('done-pending')
  expect(first.store.items[0]?.pressedAt).toBe(null)
  const again = expire(first.store, 3, 1000)
  expect(again.sent).toBe(null)
})

test('an expiry for an earlier press does not send a later press', () => {
  const firstWindow = press(store, 3, 1000, null)
  const cancelled = undo(firstWindow, 3)
  const secondWindow = press(cancelled, 3, 3000, null)
  expect(expire(secondWindow, 3, 1000).sent).toBe(null)
  expect(expire(secondWindow, 3, 3000).sent?.id).toBe(3)
})

test('a press on a sent item changes nothing', () => {
  const sent = expire(press(store, 3, 1000, null), 3, 1000).store
  expect(press(sent, 3, 5000, null)).toEqual(sent)
})

// The windows the send-now and the undo are tried on, all pressed at 1000 and all unchanged: a bare press, a press with an answer and a reply. And the windows the agent changed.
const AGENT_TURN: Turn = { speaker: 'agent', words: 'The sqlite file is in data/.' }
const withItem = (s: Store, over: Partial<Item>): Store => ({ ...s, items: s.items.map(it => ({ ...it, ...over })) })
const unchangedWindows: [string, Store][] = [
  ['a bare press', press(store, 3, 1000, null)],
  ['a press with an answer', press(store, 3, 1000, 'Use sqlite')],
  ['a reply', reply(store, 3, 1000, 'Use sqlite')],
]
const changedWindows: [string, Store][] = [
  ['a window the agent added a turn to', withItem(reply(store, 3, 1000, 'Use sqlite'), { windowTurns: [AGENT_TURN] })],
  ['a window an update changed', withItem(press(store, 3, 1000, 'Use sqlite'), { windowChanged: true })],
  ['a window with a turn and a change', withItem(press(store, 3, 1000, null), { windowTurns: [AGENT_TURN], windowChanged: true })],
]
const firstOf = (s: Store): Item => s.items[0] as Item

test('a window is unchanged while its item waits with no agent turn and no change that asks: an open item, a sent item and a window the agent turned or changed are not', () => {
  for (const [name, waiting] of unchangedWindows) expect(windowUnchanged(firstOf(waiting)), name).toBe(true)
  expect(windowUnchanged(item)).toBe(false)
  expect(windowUnchanged(firstOf(expire(press(store, 3, 1000, null), 3, 1000).store))).toBe(false)
  for (const [name, waiting] of changedWindows) expect(windowUnchanged(firstOf(waiting)), name).toBe(false)
})

test('the window\'s end reopens exactly the waiting items the unchanged-window predicate is false for', () => {
  for (const [name, waiting] of [...unchangedWindows, ...changedWindows]) {
    expect(expire(waiting, 3, 1000).reopened, name).toBe(!windowUnchanged(firstOf(waiting)))
  }
})

test('send-now on an unchanged window, at or past its guard, gives the list and the sent item the window\'s end gives for that token: a reply\'s text and mark are kept', () => {
  for (const [name, waiting] of unchangedWindows) {
    const ended = expire(waiting, 3, 1000)
    for (const at of [1000 + SEND_NOW_GUARD_MS, 1000 + 3000, 1000 + 86_400_000]) {
      expect(sendNow(waiting, 3, at), `${name} at ${at}`).toEqual({ kind: 'sent', store: ended.store, sent: ended.sent, token: 1000 })
    }
  }
  const replied = sendNow(reply(store, 3, 1000, 'Use sqlite'), 3, 1000 + SEND_NOW_GUARD_MS)
  if (replied.kind !== 'sent') throw new Error('the reply\'s window was not ended')
  expect(replied.sent).toMatchObject({ state: 'done-pending', pressedAt: null, answer: 'Use sqlite', replied: true })
  expect(firstOf(replied.store)).toEqual(replied.sent)
  expect(doneNotice(replied.sent)).toContain('The human replied on #3: Use sqlite')
  // The press's own token ended it: the expiry that finds the item sent sends nothing.
  expect(expire(replied.store, 3, 1000)).toEqual({ store: replied.store, sent: null, reopened: false })
})

test('send-now refuses at 489 ms after the press and sends at 490, for a press at any time; a refusal leaves the list as it was', () => {
  expect(SEND_NOW_GUARD_MS).toBe(490)
  for (const pressedAt of [0, 1000, 123_456_789]) {
    const waiting = press(store, 3, pressedAt, null)
    expect(sendNow(waiting, 3, pressedAt + 489)).toEqual({ kind: 'refused', store: waiting })
    expect(sendNow(waiting, 3, pressedAt)).toEqual({ kind: 'refused', store: waiting })
    expect(sendNow(waiting, 3, pressedAt - 5000)).toEqual({ kind: 'refused', store: waiting })
    expect(sendNow(waiting, 3, pressedAt + 490).kind).toBe('sent')
  }
})

test('send-now refuses a window the agent changed, an open item, a sent item and an item the list lacks, each leaving the list as it was', () => {
  const sent = expire(press(store, 3, 1000, null), 3, 1000).store
  const refused: [string, Store, number][] = [
    ...changedWindows.map(([name, waiting]): [string, Store, number] => [name, waiting, 1000 + 3000]),
    ['an open item', store, 5000],
    ['a sent item', sent, 5000],
    ['an item the list lacks', { items: [], next: 4, term: null }, 5000],
  ]
  for (const [name, list, at] of refused) {
    const out = sendNow(list, 3, at)
    expect(out, name).toEqual({ kind: 'refused', store: list })
    expect(out.store, name).toBe(list)
  }
  expect(sendNow(press(store, 3, 1000, null), 9, 5000).kind).toBe('refused')
})

test('a press on a waiting item changes nothing, with its own answer, another answer or none; a press on an open item opens its window as before', () => {
  for (const [name, waiting] of unchangedWindows) {
    for (const answer of [null, 'Use sqlite', 'Use postgres', 'yes']) expect(press(waiting, 3, 5000, answer), `${name}, ${String(answer)}`).toEqual(waiting)
  }
  const sent = expire(press(store, 3, 1000, null), 3, 1000).store
  for (const answer of [null, 'Use sqlite']) expect(press(sent, 3, 5000, answer), `a sent item, ${String(answer)}`).toEqual(sent)
  for (const [name, waiting] of changedWindows) expect(press(waiting, 3, 5000, null), name).toEqual(waiting)
  expect(firstOf(press(store, 3, 1000, 'Use sqlite'))).toMatchObject({ state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: false })
  expect(firstOf(press(store, 3, 1000, null))).toMatchObject({ state: 'done-waiting', pressedAt: 1000, answer: null })
})

test('an undo cancels a press\'s window and a reply\'s as the null press did, so the item is as it was before the press, and its expiry then sends nothing', () => {
  for (const [name, waiting] of unchangedWindows) {
    expect(undo(waiting, 3), name).toEqual(store)
    expect(expire(undo(waiting, 3), 3, 1000).sent, name).toBe(null)
  }
  for (const [name, waiting] of changedWindows) expect(firstOf(undo(waiting, 3)), name).toMatchObject({ state: 'open', pressedAt: null, answer: null, replied: false, windowTurns: [], windowChanged: false })
})

test('an undo leaves an open item, a sent item and an item the list lacks as they are, so a stale undo never opens a window', () => {
  const sent = expire(press(store, 3, 1000, null), 3, 1000).store
  expect(undo(store, 3)).toEqual(store)
  expect(undo(sent, 3)).toEqual(sent)
  expect(undo(unchangedWindows[0]?.[1] as Store, 9)).toEqual(unchangedWindows[0]?.[1])
  expect(undo({ items: [], next: 4, term: null }, 3)).toEqual({ items: [], next: 4, term: null })
})

test('a press on an option carries its label through the window; cancelling it clears the label', () => {
  const waiting = press(store, 3, 1000, 'Use postgres')
  expect(waiting.items[0]?.answer).toBe('Use postgres')
  expect(expire(waiting, 3, 1000).store.items[0]?.answer).toBe('Use postgres')
  expect(undo(waiting, 3).items[0]?.answer).toBe(null)
})

test('the notice of a pressed option names the choice; a plain done names the human\'s done', () => {
  expect(doneNotice({ ...item, answer: 'Use postgres' })).toContain('The human chose Use postgres on #3. Act on that choice')
  expect(doneNotice({ ...item, answer: null })).toContain('The human marked it done.')
})

test('the notice of a pressed yes or no names the answer, in the words of a choice\'s notice', () => {
  const answered = doneNotice({ ...item, yesno: true, answer: 'no', state: 'done-pending' })
  expect(answered).toContain('The human answered no on #3. Act on that answer, then remove it. Keep it only if the human still has a step of their own to take, updated to name that step; your own follow-up work does not stay on the list.')
  expect(answered).not.toContain('chose')
})

test('a reply on an open item opens its undo window with the text, a line break in it drawn as a space', () => {
  const waiting = reply(store, 3, 1000, 'Use sqlite\nnot postgres')
  expect(waiting.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite not postgres', replied: true })
})

test('a reply on an item that is not open changes nothing, so it never cancels a window', () => {
  const waiting = press(store, 3, 1000, null)
  expect(reply(waiting, 3, 2000, 'Use sqlite')).toEqual(waiting)
})

test('a reply that expires is sent with its text and its replied flag', () => {
  const sent = expire(reply(store, 3, 1000, 'Use sqlite'), 3, 1000).sent
  expect(sent).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', replied: true })
})

test('an undo of a reply clears its text and its replied flag', () => {
  const cancelled = undo(reply(store, 3, 1000, 'Use sqlite'), 3)
  expect(cancelled.items[0]).toMatchObject({ state: 'open', answer: null, replied: false })
})

test('the notice of a reply quotes it on its own line after the title, and names the reply', () => {
  const text = doneNotice({ ...item, answer: 'Use sqlite, not postgres', replied: true, state: 'done-pending' })
  expect(text).toBe(
    '#3 is done: Pick a db\nThe human replied on #3: Use sqlite, not postgres\nIf that reply settles the ask, act on it, then remove the item. If the ask stands and you need more from the human, or they asked you something, append what you have to say to #3. If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item\'s earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange. After an append, or an update that sets something, the item is open for their next reply. Your own follow-up work never stays on the list.',
  )
})

test('a bare done press on a to-do says the press is a go-ahead for a proposal or a recommendation, and asks to check it', () => {
  expect(doneNotice({ ...item, answer: null, state: 'done-pending' })).toBe(
    '#3 is done: Pick a db\nThe human marked it done. If the item proposed something or carried a recommendation, that is a go-ahead for it. ' +
      'Check that it is finished, then remove it. Keep it only if the human still has a step of their own to take, updated to name that step; your own follow-up work does not stay on the list.',
  )
})

test('a labelled to-do\'s press notice says what the human pressed, on its own line after the title', () => {
  const labelled = { ...item, doneLabel: 'Go with sqlite', answer: 'Go with sqlite', state: 'done-pending' as const }
  expect(doneNotice(labelled)).toBe(
    '#3 is done: Pick a db\nThe human pressed "Go with sqlite" on #3. Act on that, then remove it. Keep it only if the human still has a step of their own to take, updated to name that step; your own follow-up work does not stay on the list.',
  )
})

test('a labelled to-do\'s press carries its label through the window and into the sent item', () => {
  const waiting = press({ items: [{ ...item, doneLabel: 'Go with sqlite' }], next: 4, term: null }, 3, 1000, 'Go with sqlite')
  expect(waiting.items[0]).toMatchObject({ state: 'done-waiting', answer: 'Go with sqlite', replied: false })
  expect(expire(waiting, 3, 1000).sent).toMatchObject({ state: 'done-pending', answer: 'Go with sqlite' })
})

test('a reply on a labelled to-do is still a reply: its text is sent, and the label is not', () => {
  const labelled: Store = { items: [{ ...item, doneLabel: 'Go with sqlite' }], next: 4, term: null }
  const sent = expire(reply(labelled, 3, 1000, 'Use postgres instead'), 3, 1000).sent
  expect(sent).toMatchObject({ state: 'done-pending', answer: 'Use postgres instead', replied: true })
  expect(doneNotice(sent as Item)).toBe(
    '#3 is done: Pick a db\nThe human replied on #3: Use postgres instead\nIf that reply settles the ask, act on it, then remove the item. If the ask stands and you need more from the human, or they asked you something, append what you have to say to #3. If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item\'s earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange. After an append, or an update that sets something, the item is open for their next reply. Your own follow-up work never stays on the list.',
  )
})

test('a reply of no to a yes or no is still a reply: its notice names no answer', () => {
  const text = doneNotice({ ...item, yesno: true, answer: 'no', replied: true, state: 'done-pending' })
  expect(text).toContain('The human replied on #3: no\n')
  expect(text).not.toContain('answered')
})

const stamp = (second: number): string => `2026-10-20T10:00:${String(second).padStart(2, '0')}.000Z`
async function* piecesOf(text: string): AsyncGenerator<string> {
  yield text
}
const transcriptOf = (...rows: unknown[]): Source[] => [{ rows: rowsOf(piecesOf(rows.map(row => `${JSON.stringify(row)}\n`).join(''))), agent: null }]

// The replay reads the notice's first two lines, the marker and the reply; the sentences after them are the agent's to read and change freely.
test('a transcript holding the notice of a reply replays it as the reply the human typed', async () => {
  const sent = expire(reply(store, 3, 1000, 'Use  sqlite,\tnot postgres'), 3, 1000).sent as Item
  const add = { type: 'assistant', timestamp: stamp(0), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: TOOL, input: { action: 'add', title: 'Pick a db' } }] } }
  const added = { type: 'user', timestamp: stamp(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'added #3' }] } }
  const notice = { type: 'user', timestamp: stamp(2), message: { role: 'user', content: doneNotice(sent) }, origin: { kind: 'plugin', name: 'human-plugin' } }
  const rebuilt = await replay(transcriptOf(add, added, notice))
  expect(rebuilt.store.items[0]).toMatchObject({ id: 3, state: 'done-pending', answer: 'Use  sqlite,\tnot postgres', replied: true })
})

test('a line break of any kind in a reply is drawn as a space, carriage returns and the Unicode separators too', () => {
  expect(reply(store, 3, 1000, 'a\rb\u2028c\u2029d\r\ne').items[0]?.answer).toBe('a b c d e')
})

test('a press on a running window changes nothing, with or without an answer: only the undo cancels it', () => {
  const waiting = press(store, 3, 1000, 'Use postgres')
  expect(press(waiting, 3, 2000, 'Use sqlite')).toEqual(waiting)
  expect(press(waiting, 3, 2000, 'Use postgres')).toEqual(waiting)
  expect(press(waiting, 3, 2000, null)).toEqual(waiting)
  expect(undo(waiting, 3).items[0]).toMatchObject({ state: 'open', answer: null })
})

const applied = (s: Store, raw: Record<string, unknown>): Store => {
  const parsed = parseInput(raw)
  if (!parsed.ok) throw new Error(parsed.reason)
  const out = act(s, parsed.value, { agent: null, now: 0 })
  if ('deny' in out) throw new Error(out.deny)
  return out.store
}
const labelled: Store = { items: [{ ...item, doneLabel: 'Go with sqlite' }], next: 4, term: null }

test('a label changed inside the undo window still sends the label that was pressed', () => {
  const relabelled = applied(press(labelled, 3, 1000, 'Go with sqlite'), { action: 'update', id: 3, done: 'Use postgres' })
  expect(relabelled.items[0]).toMatchObject({ state: 'done-waiting', doneLabel: 'Use postgres', answer: 'Go with sqlite' })
  const sent = expire(relabelled, 3, 1000).sent
  expect(sent && doneNotice(sent)).toBe(
    '#3 is done: Pick a db\nThe human pressed "Go with sqlite" on #3. Act on that, then remove it. Keep it only if the human still has a step of their own to take, updated to name that step; your own follow-up work does not stay on the list.',
  )
})

test('undo of a labelled press clears its answer and reopens the item', () => {
  const undone = undo(press(labelled, 3, 1000, 'Go with sqlite'), 3)
  expect(undone.items[0]).toMatchObject({ state: 'open', answer: null, pressedAt: null, replied: false })
})

test('a change to a sent labelled press reopens it, clears its answer and keeps the label', () => {
  const sent = expire(press(labelled, 3, 1000, 'Go with sqlite'), 3, 1000).store
  expect(sent.items[0]).toMatchObject({ state: 'done-pending', answer: 'Go with sqlite' })
  const reopened = applied(sent, { action: 'update', id: 3, note: 'still open' })
  expect(reopened.items[0]).toMatchObject({ state: 'open', answer: null, replied: false, doneLabel: 'Go with sqlite', note: 'still open' })
})

test('reopen puts a sent item back to open, unread, with its press, answer and reply cleared; any other item is left as it is', () => {
  const replied = expire(reply(store, 3, 1000, 'Use postgres'), 3, 1000).store
  const out = reopen(replied, 3)
  expect(out.reopened).toBe(true)
  expect(out.store.items[0]).toMatchObject({ state: 'open', pressedAt: null, answer: null, replied: false, unread: true })
  const waiting = press(store, 3, 1000, 'Use sqlite')
  expect(reopen(waiting, 3)).toEqual({ store: waiting, reopened: false })
  expect(reopen(store, 3)).toEqual({ store, reopened: false })
  expect(reopen(replied, 9)).toEqual({ store: replied, reopened: false })
})

test('a window running when the agent changes the item still sends what the human gave', () => {
  const changed = applied(reply(store, 3, 1000, 'Use postgres'), { action: 'append', id: 3, text: 'more context' })
  expect(changed.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: 1000 })
  const sent = expire(changed, 3, 1000).sent
  expect(sent && doneNotice(sent)).toContain('The human replied on #3: Use postgres')
})

test('a sent answer reads as the human turn of its kind: a reply\'s words, an option, a yes or no, a labelled press\'s label, or the phrase of a bare done', () => {
  const sentWith = (over: Partial<Item>): Item => ({ ...item, state: 'done-pending', ...over })
  expect(turnsOf(sentWith({ answer: 'Use sqlite, not postgres', replied: true }))).toEqual([{ speaker: 'human', words: 'Use sqlite, not postgres' }])
  expect(turnsOf(sentWith({ answer: 'Use postgres' }))).toEqual([{ speaker: 'human', words: 'Use postgres' }])
  expect(turnsOf(sentWith({ yesno: true, answer: 'no' }))).toEqual([{ speaker: 'human', words: 'no' }])
  expect(turnsOf(sentWith({ doneLabel: 'Go with sqlite', answer: 'Go with sqlite' }))).toEqual([{ speaker: 'human', words: 'Go with sqlite' }])
  expect(turnsOf(sentWith({ answer: null }))).toEqual([{ speaker: 'human', words: 'pressed done' }])
})

test('an answer in its undo window is the newest human turn while the window runs, a bare press\'s included; an item with no press has none', () => {
  expect(turnsOf(item)).toEqual([])
  expect(turnsOf(press(store, 3, 1000, 'Use postgres').items[0] as Item)).toEqual([{ speaker: 'human', words: 'Use postgres' }])
  expect(turnsOf(press(store, 3, 1000, null).items[0] as Item)).toEqual([{ speaker: 'human', words: 'pressed done' }])
})

test('while a reply\'s window runs, its turns read as the thread, then the reply, then the agent turns the window took', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'The sqlite file is in data/.' }
  const earlier = { speaker: 'human' as const, words: 'Use postgres' }
  const waiting = { ...item, state: 'done-waiting' as const, pressedAt: 1000, answer: 'Use sqlite', replied: true, thread: [earlier], windowTurns: [agentTurn] }
  expect(turnsOf(waiting)).toEqual([earlier, { speaker: 'human', words: 'Use sqlite' }, agentTurn])
})

test('reopen archives the sent answer as the thread\'s human turn before it clears the answer: the item is open and unread', () => {
  const sent = expire(reply(store, 3, 1000, 'Use postgres'), 3, 1000).store
  expect(reopen(sent, 3).store.items[0]).toMatchObject({
    state: 'open', answer: null, replied: false, unread: true, thread: [{ speaker: 'human', words: 'Use postgres' }],
  })
})

test('the words of each kind of answer stay on the item after a reopen: an option, a yes or no, a labelled press and a bare done', () => {
  const decision: Item = { ...item, options: [{ label: 'Use postgres', description: '', recommended: false }, { label: 'Use sqlite', description: '', recommended: false }] }
  const cases: [Store, string | null, string][] = [
    [{ items: [decision], next: 4, term: null }, 'Use postgres', 'Use postgres'],
    [{ items: [{ ...item, yesno: true }], next: 4, term: null }, 'no', 'no'],
    [{ items: [{ ...item, doneLabel: 'Go with sqlite' }], next: 4, term: null }, 'Go with sqlite', 'Go with sqlite'],
    [store, null, 'pressed done'],
  ]
  for (const [before, answer, words] of cases) {
    const sent = expire(press(before, 3, 1000, answer), 3, 1000).store
    expect(reopen(sent, 3).store.items[0]?.thread).toEqual([{ speaker: 'human', words }])
  }
})

test('an undo press on a window the agent added a turn to folds that turn into the brief, as an append would add it: with no human turn in the thread, the thread gains nothing', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'The sqlite file is in data/.' }
  const waiting: Store = { items: [{ ...item, state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: true, windowTurns: [agentTurn] }], next: 4, term: null }
  expect(undo(waiting, 3).items[0]).toMatchObject({
    state: 'open', answer: null, replied: false, detail: 'postgres or sqlite\n\nThe sqlite file is in data/.', thread: [], windowTurns: [],
  })
})

test('after an undo the item has no human turn, so the window\'s turn and the next append both grow the brief, in order', () => {
  const waiting = applied(press(store, 3, 1000, 'Use sqlite'), { action: 'append', id: 3, text: 'It needs a file.' })
  const grown = applied(undo(waiting, 3), { action: 'append', id: 3, text: 'Two files.' })
  expect(grown.items[0]).toMatchObject({ state: 'open', detail: 'postgres or sqlite\n\nIt needs a file.\n\nTwo files.', thread: [] })
})

test('an undo into an empty brief sets it to the window\'s turn alone, as an append onto an empty brief does', () => {
  const blank: Store = { items: [{ ...item, detail: '' }], next: 4, term: null }
  const waiting = applied(press(blank, 3, 1000, 'Use sqlite'), { action: 'append', id: 3, text: 'It needs a file.' })
  expect(undo(waiting, 3).items[0]).toMatchObject({ detail: 'It needs a file.', thread: [] })
})

test('an undo gives the window\'s turns to the brief while the thread holds no human turn, and to the thread after its last turn once it holds one', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'The sqlite file is in data/.' }
  const earlier = { speaker: 'human' as const, words: 'Use postgres' }
  const windowed = (thread: Turn[]): Store => ({ items: [{ ...item, thread, state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: true, windowTurns: [agentTurn] }], next: 4, term: null })
  expect(undo(windowed([]), 3).items[0]).toMatchObject({ detail: 'postgres or sqlite\n\nThe sqlite file is in data/.', thread: [] })
  expect(undo(windowed([earlier]), 3).items[0]).toMatchObject({ detail: 'postgres or sqlite', thread: [earlier, agentTurn] })
})

test('a window the agent added a turn to ends by sending the reply and reopening the item: the reply first, the agent\'s turn after, and the notice carries the reply', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'The sqlite file is in data/.' }
  const waiting: Store = { items: [{ ...item, state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: true, windowTurns: [agentTurn] }], next: 4, term: null }
  const out = expire(waiting, 3, 1000)
  expect(out.sent).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', replied: true })
  expect(out.store.items[0]).toMatchObject({ state: 'open', unread: true, answer: null, replied: false, windowTurns: [] })
  expect(turnsOf(out.store.items[0] as Item)).toEqual([{ speaker: 'human', words: 'Use sqlite' }, agentTurn])
  expect(doneNotice(out.sent as Item)).toContain('The human replied on #3: Use sqlite')
})

test('expiry reports that it reopened the item when an agent turn or an update its window took is in it, and not otherwise', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'The sqlite file is in data/.' }
  const turned: Store = { items: [{ ...item, state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: true, windowTurns: [agentTurn] }], next: 4, term: null }
  const updated: Store = { items: [{ ...item, state: 'done-waiting', pressedAt: 1000, answer: 'Use sqlite', replied: true, windowChanged: true }], next: 4, term: null }
  expect(expire(turned, 3, 1000).reopened).toBe(true)
  expect(expire(updated, 3, 1000).reopened).toBe(true)
  expect(expire(press(store, 3, 1000, 'Use sqlite'), 3, 1000).reopened).toBe(false)
  expect(expire(press(store, 3, 1000, null), 3, 1000).reopened).toBe(false)
  expect(expire(store, 3, 1000).reopened).toBe(false)
})

test('orderedOptions puts the recommended option first and keeps the rest in their order, and leaves the item\'s options as they are', () => {
  const options = [
    { label: 'A', description: '', recommended: false },
    { label: 'B', description: '', recommended: false },
    { label: 'C', description: '', recommended: true },
    { label: 'D', description: '', recommended: false },
  ]
  expect(orderedOptions({ ...item, options }).map(option => option.label)).toEqual(['C', 'A', 'B', 'D'])
  expect(options.map(option => option.label)).toEqual(['A', 'B', 'C', 'D'])
})

test('optionText writes an option as the pane\'s button shows it: its label, then (recommended) on the recommended one, and never its description', () => {
  expect(optionText({ label: 'Use postgres', description: 'Simpler to run.', recommended: true })).toBe('Use postgres (recommended)')
  expect(optionText({ label: 'Use sqlite', description: 'Simpler to run.', recommended: false })).toBe('Use sqlite')
  expect(optionText({ label: 'Use sqlite', description: '', recommended: false })).toBe('Use sqlite')
})

const DECISION = [
  { label: 'Use sqlite', description: '', recommended: false },
  { label: 'Use postgres', description: '', recommended: true },
]
const TOKEN = 5000
// The same list with every item read: an answer clears the unread mark, which a press does not.
const readOf = (s: Store): Store => ({ ...s, items: s.items.map(it => ({ ...it, unread: false })) })

test('an item takes the forms its kind takes, a reply among them: a decision its option numbers, a yes/no yes and no, a to-do done', () => {
  expect(formsOf({ ...item, options: DECISION })).toEqual(['option', 'reply'])
  expect(formsOf({ ...item, yesno: true })).toEqual(['yes', 'no', 'reply'])
  expect(formsOf(item)).toEqual(['done', 'reply'])
  expect(formsOf({ ...item, doneLabel: 'Go with sqlite' })).toEqual(['done', 'reply'])
})

test('an item with options and a yes/no marker takes its options, as the pane draws it', () => {
  expect(formsOf({ ...item, yesno: true, options: DECISION })).toEqual(['option', 'reply'])
})

test('reply text is trimmed as the pane trims it, and text blank after that is no reply', () => {
  expect(replyText('  Use sqlite  ')).toBe('Use sqlite')
  expect(replyText(' Use sqlite ')).toBe('Use sqlite')
  expect(replyText('')).toBe(null)
  expect(replyText(' \t ')).toBe(null)
  expect(replyText(' ')).toBe(null)
})

test('a number names an item when it is the item\'s id as text, so digits with a leading zero name none', () => {
  expect(isNumbered(item, '3')).toBe(true)
  expect(isNumbered(item, '03')).toBe(false)
  expect(isNumbered(item, '30')).toBe(false)
})

test('the not-open decision names a number no item has missing, a sent item sent and an item in its undo window undoing, and gives an open item as it is', () => {
  const sent: Item = { ...item, id: 4, state: 'done-pending', answer: 'done' }
  const waiting: Item = { ...item, id: 5, state: 'done-waiting', pressedAt: 1000, answer: 'done' }
  const list: Store = { items: [item, sent, waiting], next: 6, term: null }
  expect(findOpen(list, '9')).toEqual({ kind: 'not open', outcome: { kind: 'missing' } })
  expect(findOpen(list, '4')).toEqual({ kind: 'not open', outcome: { kind: 'sent', item: sent } })
  expect(findOpen(list, '5')).toEqual({ kind: 'not open', outcome: { kind: 'undoing', item: waiting } })
  expect(findOpen(list, '3')).toEqual({ kind: 'open', item })
})

test('the not-open decision names the item by its id as text: a leading zero, a number beyond the safe range and an empty list name none', () => {
  const list: Store = { items: [item], next: 4, term: null }
  for (const digits of ['03', '30', '0', '12345678901234567890']) expect([digits, findOpen(list, digits)]).toEqual([digits, { kind: 'not open', outcome: { kind: 'missing' } }])
  expect(findOpen({ items: [], next: 1, term: null }, '3')).toEqual({ kind: 'not open', outcome: { kind: 'missing' } })
})

test('the answer form is refused as the not-open decision refuses: for every form, the same outcome and the list as it was', () => {
  const sent: Item = { ...item, id: 4, state: 'done-pending', answer: 'done' }
  const waiting: Item = { ...item, id: 5, state: 'done-waiting', pressedAt: 1000, answer: 'done' }
  const list: Store = { items: [item, sent, waiting], next: 6, term: null }
  const forms: Form[] = [{ kind: 'done' }, { kind: 'yes' }, { kind: 'option', n: 1 }, { kind: 'reply', text: 'x' }]
  for (const digits of ['9', '4', '5']) {
    const found = findOpen(list, digits)
    if (found.kind !== 'not open') throw new Error(`#${digits} is open`)
    for (const form of forms) expect([digits, answerOf(list, digits, form, TOKEN)]).toEqual([digits, { store: list, outcome: found.outcome }])
  }
})

test('a form on a number no item has changes nothing and is missing, a number beyond the safe range included', () => {
  expect(answerOf(store, '9', { kind: 'done' }, TOKEN)).toEqual({ store, outcome: { kind: 'missing' } })
  expect(answerOf(store, '12345678901234567890', { kind: 'reply', text: 'x' }, TOKEN)).toEqual({ store, outcome: { kind: 'missing' } })
})

test('a done on a to-do applies its press: its label as it stands at the write, or a bare press without one, and reads the item', () => {
  const labelled: Store = { items: [{ ...item, doneLabel: 'Go with sqlite', unread: true }], next: 4, term: null }
  const answered = answerOf(labelled, '3', { kind: 'done' }, TOKEN)
  expect(answered.outcome).toEqual({ kind: 'applied', item: labelled.items[0], answer: 'Go with sqlite' })
  expect(answered.store).toEqual(readOf(press(labelled, 3, TOKEN, 'Go with sqlite')))
  const bare = answerOf(store, '3', { kind: 'done' }, TOKEN)
  expect(bare.outcome).toEqual({ kind: 'applied', item, answer: 'done' })
  expect(bare.store).toEqual(readOf(press(store, 3, TOKEN, null)))
})

test('a yes and a no on a yes/no apply that answer, as a press of it does', () => {
  const question: Store = { items: [{ ...item, yesno: true, unread: true }], next: 4, term: null }
  const yes = answerOf(question, '3', { kind: 'yes' }, TOKEN)
  expect(yes.outcome).toEqual({ kind: 'applied', item: question.items[0], answer: 'yes' })
  expect(yes.store).toEqual(readOf(press(question, 3, TOKEN, 'yes')))
  const no = answerOf(question, '3', { kind: 'no' }, TOKEN)
  expect(no.outcome).toEqual({ kind: 'applied', item: question.items[0], answer: 'no' })
  expect(no.store).toEqual(readOf(press(question, 3, TOKEN, 'no')))
})

test('an option number applies the option at that number in the pane\'s order, the recommended one first', () => {
  const decision: Store = { items: [{ ...item, options: DECISION }], next: 4, term: null }
  const first = answerOf(decision, '3', { kind: 'option', n: 1 }, TOKEN)
  expect(first.outcome).toEqual({ kind: 'applied', item: decision.items[0], answer: 'Use postgres' })
  expect(first.store).toEqual(readOf(press(decision, 3, TOKEN, 'Use postgres')))
  expect(answerOf(decision, '3', { kind: 'option', n: 2 }, TOKEN).outcome).toMatchObject({ kind: 'applied', answer: 'Use sqlite' })
})

test('a reply on an open item applies as a reply does: one line, marked as a reply, and the item is read', () => {
  const unread: Store = { items: [{ ...item, unread: true }], next: 4, term: null }
  const out = answerOf(unread, '3', { kind: 'reply', text: 'Use sqlite\nnot postgres' }, TOKEN)
  expect(out.outcome).toEqual({ kind: 'applied', item: unread.items[0], answer: 'Use sqlite\nnot postgres' })
  expect(out.store).toEqual(readOf(reply(unread, 3, TOKEN, 'Use sqlite\nnot postgres')))
  expect(out.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: TOKEN, answer: 'Use sqlite not postgres', replied: true, unread: false })
})

test('an item in its undo window or sent takes no form: whatever the form, it changes nothing and the outcome names the state', () => {
  const waiting = press(store, 3, 1000, 'Use sqlite')
  const sent = expire(press(store, 3, 1000, null), 3, 1000).store
  const forms: Form[] = [{ kind: 'done' }, { kind: 'yes' }, { kind: 'option', n: 1 }, { kind: 'reply', text: 'x' }]
  for (const form of forms) {
    expect(answerOf(waiting, '3', form, TOKEN)).toEqual({ store: waiting, outcome: { kind: 'undoing', item: waiting.items[0] } })
    expect(answerOf(sent, '3', form, TOKEN)).toEqual({ store: sent, outcome: { kind: 'sent', item: sent.items[0] } })
  }
})

test('a form the item\'s kind does not take changes nothing and is answered with the forms it takes: a done on a decision, a yes or a no or an option on a to-do, a done on a yes/no', () => {
  const decision: Store = { items: [{ ...item, options: DECISION }], next: 4, term: null }
  const question: Store = { items: [{ ...item, yesno: true }], next: 4, term: null }
  expect(answerOf(decision, '3', { kind: 'done' }, TOKEN)).toEqual({ store: decision, outcome: { kind: 'takes', item: decision.items[0] } })
  expect(answerOf(store, '3', { kind: 'yes' }, TOKEN)).toEqual({ store, outcome: { kind: 'takes', item } })
  expect(answerOf(store, '3', { kind: 'no' }, TOKEN)).toEqual({ store, outcome: { kind: 'takes', item } })
  expect(answerOf(store, '3', { kind: 'option', n: 1 }, TOKEN)).toEqual({ store, outcome: { kind: 'takes', item } })
  expect(answerOf(question, '3', { kind: 'done' }, TOKEN)).toEqual({ store: question, outcome: { kind: 'takes', item: question.items[0] } })
})

test('an option number out of the decision\'s range is answered with the forms it takes: zero, one past the last, and a number beyond every safe integer', () => {
  const decision: Store = { items: [{ ...item, options: DECISION }], next: 4, term: null }
  for (const n of [0, 3, Number('9'.repeat(400))]) {
    expect(answerOf(decision, '3', { kind: 'option', n }, TOKEN)).toEqual({ store: decision, outcome: { kind: 'takes', item: decision.items[0] } })
  }
})

test('a refused form leaves an unread item unread, and a number no item has leaves the list as it is', () => {
  const unread: Store = { items: [{ ...item, unread: true }], next: 4, term: null }
  expect(answerOf(unread, '3', { kind: 'yes' }, TOKEN).store).toEqual(unread)
  expect(answerOf(unread, '9', { kind: 'done' }, TOKEN).store).toEqual(unread)
})

// A walk's guarded answer: the item as the walk showed it (`item`), and the list as it stands when the answer is written. The walk owns its session, unless
// a test says it does not.
const listOf = (shown: Item): Store => ({ items: [shown], next: 4, term: null })
const owned = (): boolean => true
const answeredAs = (now: Item, shown: Item, form: Form) => answerShown(listOf(now), shown, form, TOKEN, owned)
const decisionItem: Item = { ...item, options: DECISION }

test('an unchanged item takes a walk\'s answer as the same form of /todo <n> <form> takes it: the same list, the same outcome', () => {
  const forms: [Item, Form][] = [
    [item, { kind: 'done' }],
    [{ ...item, doneLabel: 'Ship it' }, { kind: 'done' }],
    [{ ...item, yesno: true }, { kind: 'yes' }],
    [{ ...item, yesno: true }, { kind: 'no' }],
    [decisionItem, { kind: 'option', n: 2 }],
    [item, { kind: 'reply', text: 'Use sqlite\nnot postgres' }],
  ]
  for (const [shown, form] of forms) {
    const direct = answerOf(listOf(shown), '3', form, TOKEN)
    expect(answeredAs(shown, shown, form)).toEqual(direct)
    expect(direct.outcome.kind).toBe('applied')
  }
})

test('a note or brief edit, and an agent append to an item the human never answered, leave the item as shown: the answer is written', () => {
  const edited: Item = { ...item, note: 'A new note', detail: `${item.detail}\n\nAn appended section`, unread: true }
  const out = answeredAs(edited, item, { kind: 'done' })
  expect(out.outcome).toEqual({ kind: 'applied', item: edited, answer: 'done' })
  expect(out.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: TOKEN, unread: false })
})

test('an item changed since it was shown takes no answer: the list is left as it is and the outcome is changed', () => {
  const thread: Turn[] = [{ speaker: 'human', words: 'Use sqlite' }]
  const changes: [string, Item, Item][] = [
    ['a new title', item, { ...item, title: 'Pick a cache' }],
    ['a new done label', item, { ...item, doneLabel: 'Ship it' }],
    ['a relabelled option', decisionItem, { ...decisionItem, options: [{ ...DECISION[0]!, label: 'Use mysql' }, DECISION[1]!] }],
    ['an option removed', decisionItem, { ...decisionItem, options: [DECISION[0]!] }],
    ['options given to a to-do', item, decisionItem],
    ['the recommended mark moved, which reorders the pane', decisionItem, { ...decisionItem, options: [{ ...DECISION[0]!, recommended: true }, { ...DECISION[1]!, recommended: false }] }],
    ['an answer sent elsewhere', item, { ...item, state: 'done-pending', answer: 'done' }],
    ['an answer in its undo window elsewhere', item, { ...item, state: 'done-waiting', pressedAt: 1, answer: 'done' }],
    ['a turn added to its thread', item, { ...item, thread }],
    ['a thread that grew while the item is open again', { ...item, thread }, { ...item, thread: [...thread, { speaker: 'agent', words: 'Which one?' }] }],
    ['a thread turn reworded', { ...item, thread }, { ...item, thread: [{ speaker: 'human', words: 'Use postgres' }] }],
    ['a re-ask count raised, the title, the options and the thread as shown', item, { ...item, reasks: 1 }],
  ]
  for (const [name, shown, now] of changes) {
    const out = answeredAs(now, shown, shown.options.length > 0 ? { kind: 'option', n: 1 } : { kind: 'done' })
    expect([name, out.outcome]).toEqual([name, { kind: 'changed' }])
    expect([name, out.store]).toEqual([name, listOf(now)])
  }
})

test('an item that has left the list takes no answer and the outcome is missing', () => {
  const out = answerShown({ items: [], next: 4, term: null }, item, { kind: 'done' }, TOKEN, owned)
  expect(out).toEqual({ store: { items: [], next: 4, term: null }, outcome: { kind: 'missing' } })
  const other = answerShown({ items: [{ ...item, id: 4 }], next: 5, term: null }, item, { kind: 'done' }, TOKEN, owned)
  expect(other.outcome).toEqual({ kind: 'missing' })
  expect(other.store.items[0]).toMatchObject({ id: 4, state: 'open' })
})

test('the guard reads the options in the pane\'s order: the same labels in another stored order are the same item', () => {
  const reordered: Item = { ...decisionItem, options: [DECISION[1]!, DECISION[0]!] }
  expect(answeredAs(reordered, decisionItem, { kind: 'option', n: 1 }).outcome.kind).toBe('applied')
})

test('a walk that no longer owns its session takes no answer, whatever the item now is: the list is left as it is and the outcome is session', () => {
  const thread: Turn[] = [{ speaker: 'human', words: 'Use sqlite' }]
  const lists: [string, Store][] = [
    ['the item as shown', listOf(item)],
    ['a changed item', listOf({ ...item, title: 'Pick a cache' })],
    ['an item answered elsewhere', listOf({ ...item, thread })],
    ['an item that has left the list', { items: [], next: 4, term: null }],
  ]
  for (const [name, list] of lists) {
    const out = answerShown(list, item, { kind: 'done' }, TOKEN, () => false)
    expect([name, out.outcome]).toEqual([name, { kind: 'session' }])
    expect([name, out.store]).toEqual([name, list])
  }
})

test('the re-ask sentence says how to re-ask, that a re-ask clears the item\'s earlier exchange, and to write the new detail as a standalone question; it holds no line break and no opening parenthesis', () => {
  expect(REASK).toBe(
    "If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item's earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange.",
  )
  expect(REASK).not.toContain('\n')
  expect(REASK).not.toContain(' (')
})

// A walk that showed an item, then the agent's calls on it. The items are set up by the human's and the agent's calls applied in order, so the re-ask counts the shown item
// and the item answered carry are the ones the calls made (a re-ask raises it); a test that wrote the same count on both would test nothing. The list is taken as the calls leave it,
// and as every read and write of the live list leaves it, through normalizeStore (shared.ts), where a field the normalizer does not keep is lost.
const PATHS: [string, (s: Store) => Store][] = [
  ['as the calls leave it', s => s],
  ['through normalizeStore after every write', normalizeStore],
]
const REASKED = { action: 'update', id: 3, title: 'Pick a store', detail: 'Which store?' }

test('a walk\'s answer is refused when, after it showed the item, the human\'s reply was sent elsewhere, the agent re-asked it and set the title back to the one shown: only the re-ask count tells it from the item shown', () => {
  for (const [path, pass] of PATHS) {
    const shown = pass(store).items[0] as Item
    const sent = pass(expire(reply(pass(store), 3, 1000, 'Use sqlite'), 3, 1000).store)
    const reasked = pass(applied(sent, REASKED))
    const back = pass(applied(reasked, { action: 'update', id: 3, title: shown.title }))
    expect(back.items[0], path).toMatchObject({ state: 'open', title: shown.title, doneLabel: shown.doneLabel, thread: shown.thread, reasks: 1 })
    expect([path, shown.reasks]).toEqual([path, 0])
    const out = answerShown(back, shown, { kind: 'done' }, TOKEN, owned)
    expect([path, out.outcome]).toEqual([path, { kind: 'changed' }])
    expect([path, out.store]).toEqual([path, back])
  }
})

test('a walk\'s answer is refused when the item was never answered, the agent re-asked it and set the title back to the one shown', () => {
  for (const [path, pass] of PATHS) {
    const shown = pass(store).items[0] as Item
    const reasked = pass(applied(pass(store), REASKED))
    const back = pass(applied(reasked, { action: 'update', id: 3, title: shown.title }))
    expect(back.items[0], path).toMatchObject({ state: 'open', title: shown.title, thread: [], reasks: 1 })
    expect([path, shown.reasks]).toEqual([path, 0])
    const out = answerShown(back, shown, { kind: 'done' }, TOKEN, owned)
    expect([path, out.outcome]).toEqual([path, { kind: 'changed' }])
    expect([path, out.store]).toEqual([path, back])
  }
})

test('a walk\'s answer is refused after a re-ask in the other cases too: the new title kept, and a shown thread the re-ask emptied', () => {
  const shown = store.items[0] as Item
  const kept = applied(store, REASKED)
  expect(answerShown(kept, shown, { kind: 'done' }, TOKEN, owned)).toEqual({ store: kept, outcome: { kind: 'changed' } })
  const earlier = applied(expire(reply(store, 3, 1000, 'Use postgres'), 3, 1000).store, { action: 'append', id: 3, text: 'It needs a server.' })
  const shownThread = earlier.items[0] as Item
  expect(shownThread).toMatchObject({ state: 'open', thread: [{ speaker: 'human', words: 'Use postgres' }, { speaker: 'agent', words: 'It needs a server.' }] })
  const back = applied(applied(earlier, REASKED), { action: 'update', id: 3, title: shownThread.title })
  expect(back.items[0]?.thread).toEqual([])
  expect(answerShown(back, shownThread, { kind: 'done' }, TOKEN, owned)).toEqual({ store: back, outcome: { kind: 'changed' } })
})

test('a walk\'s answer is still written after an update that changes only the brief or the note, or an append to an item the human never answered: none is a re-ask, so the count is as shown', () => {
  const shown = store.items[0] as Item
  for (const raw of [{ action: 'update', id: 3, detail: 'Which store?' }, { action: 'update', id: 3, note: 'recheck' }, { action: 'append', id: 3, text: 'More context.' }]) {
    const now = applied(store, raw)
    expect([raw, now.items[0]?.reasks]).toEqual([raw, shown.reasks])
    const out = answerShown(now, shown, { kind: 'done' }, TOKEN, owned)
    expect([raw, out.outcome.kind]).toEqual([raw, 'applied'])
    expect(out.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: TOKEN })
  }
})

// A tool call and its result as the transcript holds them, written at the given second.
const callRow = (second: number, id: string, input: unknown) => ({ type: 'assistant', timestamp: stamp(second), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: TOOL, input }] } })
const resultRow = (second: number, id: string, text: string) => ({ type: 'user', timestamp: stamp(second), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })

test('a walk\'s answer is still written when a rebuild joins the list a replay gives, at the transcript\'s row times and not the live clock\'s: for an item never re-asked, and for one re-asked once before the show', async () => {
  const filed = { action: 'add', title: 'Pick a db', detail: 'postgres or sqlite' }
  const sequences: Record<string, unknown>[][] = [[filed], [filed, REASKED]]
  for (const calls of sequences) {
    const live = calls.reduce<Store>((list, raw) => applied(list, raw), { items: [], next: 3, term: null })
    const shown = live.items[0] as Item
    const rows = calls.flatMap((raw, k) => [callRow(2 * k, `c${k}`, raw), resultRow(2 * k + 1, `c${k}`, raw.action === 'add' ? 'added #3' : 'updated #3')])
    const rebuilt = await replay(transcriptOf(...rows))
    const merged = mergeRestored(live, rebuilt.store, rebuilt.known)
    expect([calls.length, merged.items[0]?.createdAt === shown.createdAt]).toEqual([calls.length, false])
    expect([calls.length, merged.items[0]?.reasks]).toEqual([calls.length, calls.length - 1])
    const out = answerShown(merged, shown, { kind: 'done' }, TOKEN, owned)
    expect([calls.length, out.outcome.kind]).toEqual([calls.length, 'applied'])
  }
})
