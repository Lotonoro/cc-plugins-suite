import { expect, test } from 'claude-code/testing'
import { DONE_MAX, EMPTY, LINE_BREAK, act, carryNext, clearAll, laterStamp, listText, mergeRestored, nextItem, normalizeItem, normalizeStore, openRanked, parseInput, poseItem, rankOrder, sameItem, sameItems, selectedItem, withStamp, type Ctx, type ToolInput } from './items'
import { openOf } from './commands'
import { doneNotice, expire, press, reply, turnsOf } from './done'
import type { Item, Store } from '../types'

// Code points written as numbers, so no editor or encoding changes a joiner or a variation selector that draws as nothing.
const cps = (...codes: number[]): string => String.fromCodePoint(...codes)

const input = (raw: unknown): ToolInput => {
  const parsed = parseInput(raw)
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.value
}
const MAIN: Ctx = { agent: null, now: 1000 }
const SUB: Ctx = { agent: 'sub-1', now: 1000 }
const withState = (id: number, state: Item['state']): Item => ({
  id, title: `Item ${id}`, detail: '', blocking: false, createdAt: 0, state, pressedAt: null, note: null, agent: null, unread: false, posed: false,
  options: [], answer: null, yesno: false, replied: false, doneLabel: null, thread: [], windowTurns: [], windowChanged: false, reasks: 0,
})
const blockingItem = (id: number, state: Item['state'] = 'open'): Item => ({ ...withState(id, state), blocking: true })
// An item a walk has shown the person: the same item, posed.
const posedItem = (item: Item): Item => ({ ...item, posed: true })

const added =(store: Store, title: string, ctx: Ctx = MAIN) => {
  const out = act(store, input({ action: 'add', title }), ctx)
  if ('deny' in out) throw new Error(out.deny)
  return out
}

test('parseInput accepts each action and rejects malformed input', () => {
  expect(parseInput({ action: 'add', title: 'Pick a db' })).toEqual({
    ok: true,
    value: { action: 'add', title: 'Pick a db', detail: '', blocking: false, options: [], yesno: false, doneLabel: null },
  })
  expect(parseInput({ action: 'list' })).toEqual({ ok: true, value: { action: 'list' } })
  expect(parseInput({ action: 'add' }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: '   ' }).ok).toBe(false)
  expect(parseInput({ action: 'update' }).ok).toBe(false)
  expect(parseInput({ action: 'update', id: 0 }).ok).toBe(false)
  expect(parseInput({ action: 'update', id: 1.5 }).ok).toBe(false)
  expect(parseInput({ action: 'bogus' }).ok).toBe(false)
  expect(parseInput(null).ok).toBe(false)
})

test('done labels a plain to-do: accepted on add and update, trimmed, one line', () => {
  expect(parseInput({ action: 'add', title: 'Pick a db', done: '  Go with sqlite  ' })).toEqual({
    ok: true,
    value: { action: 'add', title: 'Pick a db', detail: '', blocking: false, options: [], yesno: false, doneLabel: 'Go with sqlite' },
  })
  expect(parseInput({ action: 'update', id: 2, done: 'Go with sqlite' })).toEqual({
    ok: true,
    value: { action: 'update', id: 2, doneLabel: 'Go with sqlite' },
  })
  expect(parseInput({ action: 'add', title: 'Pick a db', done: 'Go\nwith sqlite' })).toMatchObject({ ok: true, value: { doneLabel: 'Go with sqlite' } })
})

test('done is refused on a yes/no or a decision, with the reason, and when blank or not text', () => {
  expect(parseInput({ action: 'add', title: 'Ship it?', yesno: true, done: 'Ship' })).toEqual({
    ok: false,
    reason: 'done is for a to-do: a yes/no or a decision already says what each press means',
  })
  expect(parseInput({ action: 'add', title: 'Pick', options: [{ label: 'A' }, { label: 'B' }], done: 'A' })).toMatchObject({ ok: false })
  expect(parseInput({ action: 'update', id: 2, options: [{ label: 'A' }, { label: 'B' }], done: 'A' })).toMatchObject({ ok: false })
  expect(parseInput({ action: 'add', title: 'Pick a db', done: '   ' })).toEqual({ ok: false, reason: 'done needs a label, e.g. "Go with sqlite"' })
  expect(parseInput({ action: 'add', title: 'Pick a db', done: 3 })).toEqual({ ok: false, reason: 'done must be text' })
})

test('act stores a done label on a plain to-do, and refuses one on a yes/no or a decision, or options on a labelled to-do', () => {
  const made = added(EMPTY, 'Pick a db')
  expect(act(made.store, input({ action: 'add', title: 'Pick a db', done: 'Go with sqlite' }), MAIN)).toMatchObject({
    added: { doneLabel: 'Go with sqlite' },
  })
  expect(made.added?.doneLabel).toBe(null)
  const labelled = act(made.store, input({ action: 'update', id: 1, done: 'Go with sqlite' }), MAIN)
  if ('deny' in labelled) throw new Error(labelled.deny)
  expect(labelled.store.items[0]?.doneLabel).toBe('Go with sqlite')
  expect(labelled.reply).toBe('updated #1')
  expect(act(labelled.store, input({ action: 'update', id: 1, done: 'Go with sqlite' }), MAIN)).toMatchObject({ reply: 'no change to #1' })
  const yes = added(EMPTY, 'Ship it?', MAIN).store
  const yesno = { items: yes.items.map(it => ({ ...it, yesno: true })), next: yes.next, term: null }
  expect(act(yesno, input({ action: 'update', id: 1, done: 'Ship' }), MAIN)).toEqual({
    deny: '#1 is a yes/no question or a decision: its buttons say what a press means, so it takes no done label',
  })
  const decision = { items: [{ ...withState(1, 'open'), options: [{ label: 'A', description: '', recommended: false }, { label: 'B', description: '', recommended: false }] }], next: 2, term: null }
  expect(act(decision, input({ action: 'update', id: 1, done: 'Ship' }), MAIN)).toMatchObject({ deny: expect.any(String) })
  expect(act(labelled.store, input({ action: 'update', id: 1, options: [{ label: 'A' }, { label: 'B' }] }), MAIN)).toEqual({
    deny: "#1 has a done label: it is a to-do, which takes no options; clear the label first with done: ''",
  })
})

test('add numbers items from 1, replies with the id only, and marks the item unread and unposed', () => {
  const first = added(EMPTY, 'Pick a db')
  expect(first.reply).toBe('added #1')
  expect(first.added?.id).toBe(1)
  expect(first.added?.unread).toBe(true)
  expect(first.added?.posed).toBe(false)
  expect(added(EMPTY, 'Pick a db', SUB).added?.posed).toBe(false)
  expect(act(EMPTY, input({ action: 'add', title: 'Approve it', blocking: true, yesno: true }), MAIN)).toMatchObject({ added: { posed: false } })
  expect(first.added?.state).toBe('open')
  expect(first.added?.agent).toBe(null)
  expect(first.store.next).toBe(2)
  const second = added(first.store, 'Merge the PR')
  expect(second.reply).toBe('added #2')
})

test('ids are never reused after a remove', () => {
  const one = added(EMPTY, 'a').store
  const gone = act(one, input({ action: 'remove', id: 1 }), MAIN)
  if ('deny' in gone) throw new Error(gone.deny)
  expect(added(gone.store, 'b').reply).toBe('added #2')
})

// A list whose one item is sent (done-pending), as the human's reply left it: answered, and read.
const sentList = (extra: Partial<Item> = {}): Store => {
  const { store } = added(EMPTY, 'Pick a db')
  return { ...store, items: store.items.map(it => ({ ...it, state: 'done-pending' as const, answer: 'Use sqlite', replied: true, unread: false, ...extra })) }
}
const changed = (store: Store, raw: Record<string, unknown>) => {
  const out = act(store, input({ id: 1, ...raw }), MAIN)
  if ('deny' in out) throw new Error(out.deny)
  return out
}

test('an append, and an update that sets a title, detail, blocking, options, a note or a done label, reopen a sent item unread with no answer', () => {
  const sent = sentList({ detail: 'which store?' })
  const sets: Record<string, unknown>[] = [
    { action: 'append', text: 'more context' },
    { action: 'update', title: 'Pick a cache' },
    { action: 'update', detail: 'postgres' },
    { action: 'update', blocking: true },
    { action: 'update', options: [{ label: 'Use sqlite' }, { label: 'Use postgres' }] },
    { action: 'update', note: 'still open' },
    { action: 'update', done: 'Go with sqlite' },
  ]
  for (const raw of sets) {
    const out = changed(sent, raw)
    expect(out.store.items[0]).toMatchObject({ state: 'open', unread: true, pressedAt: null, answer: null, replied: false })
    expect(out.reply).toBe(raw.action === 'append' ? 'appended to #1' : 'updated #1')
    expect(out.changed).toEqual({ id: 1, reopened: true, promoted: false })
  }
})

test('an update that changes nothing, a note equal to the current one included, says so and leaves a sent item sent', () => {
  const sent = sentList({ note: 'recheck', detail: 'postgres' })
  for (const raw of [{ title: 'Pick a db' },{ note: 'recheck' }, { detail: 'postgres' }, { blocking: false }]) {
    expect(changed(sent, { action: 'update', ...raw })).toEqual({ store: sent, reply: 'no change to #1', added: null, changed: null })
  }
})

test('a whitespace-only edit of the detail or the note is no change, sent or in its undo window: it replies no change and leaves the item as it was', () => {
  const sent = sentList({ detail: 'postgres', note: 'recheck' })
  for (const raw of [{ detail: 'postgres ' }, { detail: ' postgres\n' }, { note: 'recheck ' }]) {
    expect(changed(sent, { action: 'update', ...raw })).toEqual({ store: sent, reply: 'no change to #1', added: null, changed: null })
  }
  const bare = sentList()
  expect(changed(bare, { action: 'update', detail: '  ' })).toEqual({ store: bare, reply: 'no change to #1', added: null, changed: null })
  const waiting = sentList({ state: 'done-waiting', pressedAt: 500, note: 'recheck' })
  expect(changed(waiting, { action: 'update', note: 'recheck ' })).toEqual({ store: waiting, reply: 'no change to #1', added: null, changed: null })
})

test('a whitespace-only edit beside a clear does not make the change set something: it applies without reopening a sent item', () => {
  const sent = sentList({ detail: 'postgres', note: 'recheck' })
  const noted = changed(sent, { action: 'update', detail: 'postgres ', note: '' })
  expect(noted.store.items[0]).toMatchObject({ state: 'done-pending', note: null, answer: 'Use sqlite' })
  expect(noted.reply).toBe('updated #1')
  expect(noted.changed).toEqual({ id: 1, reopened: false, promoted: false })
  const detailed = changed(sent, { action: 'update', detail: '', note: 'recheck ' })
  expect(detailed.store.items[0]).toMatchObject({ state: 'done-pending', detail: '', answer: 'Use sqlite' })
  expect(detailed.reply).toBe('updated #1')
  expect(detailed.changed).toEqual({ id: 1, reopened: false, promoted: false })
})

test('a field cleared alone applies without reopening a sent item; a clear with a change that sets something reopens it', () => {
  const sent = sentList({ note: 'recheck', detail: 'postgres', doneLabel: 'Go with sqlite' })
  for (const [raw, field, value] of [
    [{ note: '' }, 'note', null],
    [{ done: '' }, 'doneLabel', null],
    [{ detail: '' }, 'detail', ''],
    [{ detail: ' \n ' }, 'detail', ''],
  ] as const) {
    const out = changed(sent, { action: 'update', ...raw })
    expect(out.store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', unread: false, [field]: value })
    expect(out.reply).toBe('updated #1')
    expect(out.changed).toEqual({ id: 1, reopened: false, promoted: false })
  }
  const both = changed(sent, { action: 'update', note: '', title: 'Pick a cache' })
  expect(both.store.items[0]).toMatchObject({ state: 'open', note: null, unread: true, answer: null })
  expect(both.changed).toEqual({ id: 1, reopened: true, promoted: false })
})

test('a whitespace-only detail is a clear: it applies to a sent item without reopening it, and the list shows no stray line for it', () => {
  const sent = sentList({ detail: 'postgres' })
  const cleared = changed(sent, { action: 'update', detail: '   ' })
  expect(cleared.reply).toBe('updated #1')
  expect(cleared.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(cleared.store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', replied: true, detail: '' })
  expect(listText(cleared.store.items)).toBe('#1 non-blocking, done-pending: Pick a db\n  you: Use sqlite')
  expect(changed(cleared.store, { action: 'append', text: 'Postgres is simpler.' }).store.items[0]).toMatchObject({
    detail: '',
    thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'Postgres is simpler.' }],
  })
})

test('a whitespace-only note is a clear too: it applies to a sent item without reopening it, and the list shows no note for it', () => {
  const noted = changed(sentList({ note: 'recheck' }), { action: 'update', note: '   ' })
  expect(noted.reply).toBe('updated #1')
  expect(noted.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(noted.store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', note: null })
  expect(listText(noted.store.items)).toBe('#1 non-blocking, done-pending: Pick a db\n  you: Use sqlite')
})

test('a change on an item in its undo window applies its fields and leaves the window running', () => {
  const waiting = sentList({ state: 'done-waiting', pressedAt: 500 })
  for (const raw of [{ action: 'update', note: 'recheck', title: 'Pick a cache' }, { action: 'append', text: 'more' }]) {
    const out = changed(waiting, raw)
    expect(out.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: 500, answer: 'Use sqlite', replied: true })
    expect(out.changed).toEqual({ id: 1, reopened: false, promoted: false })
  }
  expect(changed(waiting, { action: 'update', note: 'recheck' }).store.items[0]?.note).toBe('recheck')
  expect(changed(waiting, { action: 'append', text: 'more' }).store.items[0]?.windowTurns).toEqual([{ speaker: 'agent', words: 'more' }])
})

test('a change to an open item leaves its unread mark as it was', () => {
  const { store } = added(EMPTY, 'Pick a db')
  const read = { ...store, items: store.items.map(it => ({ ...it, unread: false })) }
  expect(changed(read, { action: 'append', text: 'more' }).store.items[0]?.unread).toBe(false)
  expect(changed(store, { action: 'append', text: 'more' }).store.items[0]?.unread).toBe(true)
})

test('the outcome of a change names the item and says whether it reopened or promoted it; an add, a list and a remove name none', () => {
  const { store } = added(EMPTY, 'Pick a db')
  expect(changed(store, { action: 'update', title: 'Pick a cache' }).changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(changed(sentList(), { action: 'append', text: 'more' }).changed).toEqual({ id: 1, reopened: true, promoted: false })
  expect(added(EMPTY, 'a').changed).toBe(null)
  expect(act(store, input({ action: 'list' }), MAIN)).toMatchObject({ changed: null })
  expect(changed(store, { action: 'remove' })).toMatchObject({ changed: null })
})

test('an update that makes an open item blocking says it promoted it; an unmark, a change to an item already blocking, a no-op and a change to an item not open do not', () => {
  const { store } = added(EMPTY, 'Pick a db')
  const promoted = changed(store, { action: 'update', blocking: true })
  expect(promoted.store.items[0]).toMatchObject({ blocking: true, state: 'open' })
  expect(promoted.changed).toEqual({ id: 1, reopened: false, promoted: true })
  expect(changed(promoted.store, { action: 'update', blocking: false }).changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(changed(promoted.store, { action: 'update', blocking: true }).changed).toBe(null)
  expect(changed(promoted.store, { action: 'update', blocking: true, title: 'Pick a cache' }).changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(changed(sentList(), { action: 'update', blocking: true }).changed).toEqual({ id: 1, reopened: true, promoted: false })
  expect(changed(sentList({ state: 'done-waiting', pressedAt: 500 }), { action: 'update', blocking: true }).changed).toEqual({ id: 1, reopened: false, promoted: false })
})

// A list whose one item is posed: a walk has shown the person its question. `extra` sets what else the item is.
const posedList = (extra: Partial<Item> = {}): Store => {
  const { store } = added(EMPTY, 'Pick a db')
  return { ...store, items: store.items.map(it => ({ ...it, posed: true, unread: false, ...extra })) }
}

test('an append to a posed item leaves it unposed, whatever the item is: an unanswered one, one the person answered before, an answer in its undo window, a sent answer', () => {
  const kinds: [string, Partial<Item>][] = [
    ['an unanswered item', {}],
    ['an item the person answered before', { thread: [{ speaker: 'human', words: 'Use sqlite' }] }],
    ['an answer in its undo window', { state: 'done-waiting', pressedAt: 500, answer: 'Use sqlite', replied: true }],
    ['a sent answer', { state: 'done-pending', answer: 'Use sqlite', replied: true }],
  ]
  for (const [name, extra] of kinds) {
    const before = posedList(extra)
    expect([name, before.items[0]?.posed]).toEqual([name, true])
    expect([name, changed(before, { action: 'append', text: 'more context' }).store.items[0]?.posed]).toEqual([name, false])
  }
})

test('an update that changes a posed item leaves it unposed, whatever it sets or clears and whatever the item\'s state', () => {
  const updates: Record<string, unknown>[] = [
    { title: 'Pick a cache' },
    { detail: 'postgres' },
    { detail: '' },
    { blocking: true },
    { note: 'still open' },
    { note: '' },
    { done: 'Go with postgres' },
    { done: '' },
  ]
  for (const kind of [{}, { state: 'done-waiting', pressedAt: 500, answer: 'Use sqlite' }, { state: 'done-pending', answer: 'Use sqlite' }] as Partial<Item>[]) {
    const before = posedList({ detail: 'which store?', note: 'recheck', doneLabel: 'Go with sqlite', ...kind })
    for (const raw of updates) {
      expect([kind, raw, changed(before, { action: 'update', ...raw }).store.items[0]?.posed]).toEqual([kind, raw, false])
    }
  }
  const options = [{ label: 'Use sqlite' }, { label: 'Use postgres' }]
  expect(changed(posedList(), { action: 'update', options }).store.items[0]?.posed).toBe(false)
  // A change that also states a term still clears the mark, and sets the term.
  const termed = changed(posedList(), { action: 'update', title: 'Pick a cache', term: 'Boss' })
  expect(termed.store.items[0]?.posed).toBe(false)
  expect(termed.store.term).toBe('Boss')
})

test('an update that changes nothing leaves a posed item posed and the list as it was: an equal field, a whitespace-only edit, an unmarking of a mark not set', () => {
  const before = posedList({ detail: 'which store?', note: 'recheck' })
  for (const raw of [{ title: 'Pick a db' }, { note: 'recheck' }, { note: 'recheck ' }, { detail: 'which store?' }, { detail: ' which store?\n' }, { blocking: false }]) {
    expect([raw, changed(before, { action: 'update', ...raw })]).toEqual([raw, { store: before, reply: 'no change to #1', added: null, changed: null }])
  }
})

test('a term-only update leaves a posed item posed, from the main agent, which sets the term, and from a subagent, whose term is not used', () => {
  const before = posedList()
  const main = changed(before, { action: 'update', term: 'Boss' })
  expect(main.store.items[0]?.posed).toBe(true)
  expect(main.store.term).toBe('Boss')
  const sub = act(before, input({ action: 'update', id: 1, term: 'Boss' }), SUB)
  if ('deny' in sub) throw new Error(sub.deny)
  expect(sub.store.items[0]?.posed).toBe(true)
  expect(sub.store.term).toBe(null)
})

test('a change to one item leaves the mark of every other item as it was, and a remove or a list leaves every mark as it was', () => {
  const [one, two] = [posedItem(withState(1, 'open')), posedItem(withState(2, 'open'))]
  const before: Store = { items: [one, two], next: 3, term: null }
  const out = changed(before, { id: 2, action: 'append', text: 'more context' })
  expect(out.store.items.map(it => it.posed)).toEqual([true, false])
  expect(changed(before, { id: 2, action: 'update', title: 'Another' }).store.items.map(it => it.posed)).toEqual([true, false])
  expect(changed(before, { id: 2, action: 'remove' }).store.items.map(it => it.posed)).toEqual([true])
  expect(changed(before, { action: 'list' }).store).toBe(before)
})

test('poseItem marks the item it names posed and nothing else: another item, the counter and the term stay as they were', () => {
  const before: Store = { items: [withState(1, 'open'), blockingItem(2), withState(3, 'done-pending')], next: 9, term: 'Boss' }
  const out = poseItem(before, 2)
  expect(out).toEqual({ ...before, items: [before.items[0], posedItem(blockingItem(2)), before.items[2]] })
  expect(poseItem(out, 2)).toEqual(out)
  expect(poseItem(before, 3).items.map(it => it.posed)).toEqual([false, false, true])
  expect(poseItem(before, 7)).toEqual(before)
  expect(before.items.map(it => it.posed)).toEqual([false, false, false])
})

test('update and remove of an unknown id are denied', () => {
  expect(act(EMPTY, input({ action: 'update', id: 9, title: 'x' }), MAIN)).toEqual({ deny: 'no item #9' })
  expect(act(EMPTY, input({ action: 'remove', id: 9 }), MAIN)).toEqual({ deny: 'no item #9' })
})

test('the main agent removes any item; a subagent removes only its own', () => {
  const mainItem = added(EMPTY, 'main ask').store
  expect(act(mainItem, input({ action: 'remove', id: 1 }), SUB)).toEqual({
    deny: '#1 was filed by the main agent; only it can remove it',
  })
  const subItem = added(EMPTY, 'sub ask', SUB).store
  const removed = act(subItem, input({ action: 'remove', id: 1 }), SUB)
  if ('deny' in removed) throw new Error(removed.deny)
  expect(removed.reply).toBe('removed #1')
  expect(removed.store.items).toEqual([])
  const mainRemoves = act(subItem, input({ action: 'remove', id: 1 }), MAIN)
  if ('deny' in mainRemoves) throw new Error(mainRemoves.deny)
  expect(mainRemoves.reply).toBe('removed #1')
})

test('only list carries the list; every other reply is one short line', () => {
  const { store } = added(added(EMPTY, 'first').store, 'second')
  const listed = act(store, input({ action: 'list' }), MAIN)
  if ('deny' in listed) throw new Error(listed.deny)
  expect(listed.reply).toBe(listText(store.items))
  expect(listed.reply).toContain('#1')
  expect(listed.reply).toContain('#2')
  expect(listed.reply).toContain('first')
  expect(listed.reply).toContain('second')
  const updated = act(store, input({ action: 'update', id: 2, detail: 'more' }), MAIN)
  if ('deny' in updated) throw new Error(updated.deny)
  expect(updated.reply.includes('\n')).toBe(false)
  expect(updated.reply.includes('first')).toBe(false)
  expect(listText([])).toBe('no items')
})

test('clearing the list keeps the id counter, so the next add never reuses an id', () => {
  const { store } = added(added(EMPTY, 'first').store, 'second')
  const cleared = clearAll(store)
  expect(cleared.items).toEqual([])
  expect(added(cleared, 'third').reply).toBe('added #3')
})

test('a /clear carries the saved id counter into the new session, and never lowers it', () => {
  expect(carryNext(EMPTY, 7).next).toBe(7)
  expect(added(carryNext(EMPTY, 7), 'after clear').reply).toBe('added #7')
  expect(carryNext({ items: [], next: 9, term: null }, 7).next).toBe(9)
  expect(carryNext(EMPTY, undefined).next).toBe(1)
  expect(carryNext(EMPTY, '7').next).toBe(1)
  expect(carryNext(EMPTY, 2.5).next).toBe(1)
})

test('a rebuilt list keeps an item added after the transcript was read, drops one the transcript ended, and never lowers the counter', () => {
  const replayed = added(added(EMPTY, 'from the transcript').store, 'also replayed').store
  const live = added({ items: [], next: 7, term: null }, 'added meanwhile').store
  const removedInTranscript = { ...live, items: [...live.items, { ...(replayed.items[0] as Item), id: 5 }] }
  const merged = mergeRestored(removedInTranscript, replayed, [1, 2, 5])
  expect(merged.items.map(it => `${it.id} ${it.title}`)).toEqual(['1 from the transcript', '2 also replayed', '7 added meanwhile'])
  expect(merged.next).toBe(8)
  expect(mergeRestored(EMPTY, { items: [], next: 4, term: null }, [1, 2, 3]).next).toBe(4)
  expect(mergeRestored({ items: [], next: 9, term: null }, { items: [], next: 4, term: null }, [1, 2, 3]).next).toBe(9)
})

test('a rebuilt list is unposed for every item the transcript knows, which holds no record of a walk\'s dialogs; an item added after the transcript was read keeps its flag', () => {
  const replayed = added(added(EMPTY, 'from the transcript').store, 'also replayed').store
  const live: Store = { items: [...replayed.items.map(posedItem), posedItem(withState(7, 'open'))], next: 8, term: null }
  const merged = mergeRestored(live, replayed, [1, 2])
  expect(merged.items.map(it => [it.id, it.posed])).toEqual([[1, false], [2, false], [7, true]])
})

test('append adds a section to the end of the detail, after a blank line, and replies with the id', () => {
  const first = added(EMPTY, 'Pick a db')
  const brief = act(first.store, input({ action: 'update', id: 1, detail: 'Which store?' }), MAIN)
  if (!('store' in brief)) throw new Error('update denied')
  const out = act(brief.store, input({ action: 'append', id: 1, text: 'Postgres is simpler.' }), MAIN)
  if (!('store' in out)) throw new Error(out.deny)
  expect(out.reply).toBe('appended to #1')
  expect(out.store.items[0]?.detail).toBe('Which store?\n\nPostgres is simpler.')
})

test('append onto an empty detail sets it, and an unknown id is denied', () => {
  const first = added(EMPTY, 'Pick a db')
  const out = act(first.store, input({ action: 'append', id: 1, text: 'Two options.' }), MAIN)
  if (!('store' in out)) throw new Error(out.deny)
  expect(out.store.items[0]?.detail).toBe('Two options.')
  expect(act(first.store, input({ action: 'append', id: 9, text: 'x' }), MAIN)).toEqual({ deny: 'no item #9' })
})

test('append needs an id and text, and text that is only spaces is refused', () => {
  expect(parseInput({ action: 'append', id: 1 })).toEqual({ ok: false, reason: 'append needs text' })
  expect(parseInput({ action: 'append', text: 'x' })).toEqual({ ok: false, reason: 'append needs the item id (a whole number from 1)' })
  expect(parseInput({ action: 'append', id: 1, text: '   ' })).toEqual({ ok: false, reason: 'append needs text' })
})

test('an update identical to the item\'s current state changes nothing and replies no change', () => {
  const first = added(EMPTY, 'Pick a db')
  const same = act(first.store, input({ action: 'update', id: 1, title: 'Pick a db' }), MAIN)
  if (!('store' in same)) throw new Error(same.deny)
  expect(same.reply).toBe('no change to #1')
  expect(same.store).toBe(first.store)
  const real = act(first.store, input({ action: 'update', id: 1, title: 'Pick a cache' }), MAIN)
  if (!('store' in real)) throw new Error(real.deny)
  expect(real.reply).toBe('updated #1')
})

test('options are parsed as AskUserQuestion takes them: 2 to 4 one-line labels, at most one recommended, labels that differ', () => {
  expect(parseInput({ action: 'add', title: 'Pick', options: [{ label: 'Use sqlite', description: 'Simple' }, { label: 'Use postgres', recommended: true }] })).toEqual({
    ok: true,
    value: {
      action: 'add',
      title: 'Pick',
      detail: '',
      blocking: false,
      options: [
        { label: 'Use sqlite', description: 'Simple', recommended: false },
        { label: 'Use postgres', description: '', recommended: true },
      ],
      yesno: false,
      doneLabel: null,
    },
  })
  const one = [{ label: 'a' }]
  const five = [1, 2, 3, 4, 5].map(n => ({ label: `o${n}` }))
  expect(parseInput({ action: 'add', title: 'x', options: one }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: 'x', options: five }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: 'x', options: [{ label: 'a', recommended: true }, { label: 'b', recommended: true }] }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: 'x', options: [{ label: 'a' }, { label: 'a' }] }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: 'x', options: [{ label: 'a\nb' }, { label: 'c' }] }).ok).toBe(false)
})

test('a yes/no question is marked yesno and takes no options: the marker is parsed, and rejected together with named options', () => {
  expect(parseInput({ action: 'add', title: 'Ship it?', yesno: true })).toEqual({
    ok: true,
    value: { action: 'add', title: 'Ship it?', detail: '', blocking: false, options: [], yesno: true, doneLabel: null },
  })
  expect(parseInput({ action: 'add', title: 'Ship it?', yesno: false }).ok).toBe(true)
  expect(parseInput({ action: 'add', title: 'Ship it?', yesno: 'yes' }).ok).toBe(false)
  expect(parseInput({ action: 'add', title: 'Ship it?', yesno: true, options: [{ label: 'Yes' }, { label: 'No' }] }).ok).toBe(false)
})

test('a yes/no item is filed with the marker, and an update cannot give it options', () => {
  const made = act(EMPTY, input({ action: 'add', title: 'Ship it?', yesno: true }), MAIN)
  if (!('store' in made)) throw new Error(made.deny)
  expect(made.store.items[0]?.yesno).toBe(true)
  expect(act(made.store, input({ action: 'update', id: 1, options: [{ label: 'Yes' }, { label: 'No' }] }), MAIN)).toEqual({ deny: '#1 is a yes/no question: it takes no options' })
})

test('an update replaces the options; one that repeats them changes nothing', () => {
  const options = [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }]
  const made = act(EMPTY, input({ action: 'add', title: 'Pick a db', options }), MAIN)
  if (!('store' in made)) throw new Error('denied')
  expect(made.store.items[0]?.options.map(o => o.label)).toEqual(['Use sqlite', 'Use postgres'])
  expect(act(made.store, input({ action: 'update', id: 1, options }), MAIN)).toEqual({ store: made.store, reply: 'no change to #1', added: null, changed: null })
  const more = act(made.store, input({ action: 'update', id: 1, options: [...options, { label: 'Use a file' }] }), MAIN)
  expect('store' in more && more.reply).toBe('updated #1')
})

test('an option description edited only by spaces is no change, and a real description change still reopens a sent item', () => {
  const sent = sentList({ options: [{ label: 'Use sqlite', description: 'Simple', recommended: false }, { label: 'Use postgres', description: '', recommended: false }] })
  for (const options of [
    [{ label: 'Use sqlite', description: 'Simple  ' }, { label: 'Use postgres', description: '   ' }],
    [{ label: 'Use sqlite', description: ' Simple\n' }, { label: 'Use postgres', description: '' }],
  ]) {
    expect(changed(sent, { action: 'update', options })).toEqual({ store: sent, reply: 'no change to #1', added: null, changed: null })
  }
  const real = changed(sent, { action: 'update', options: [{ label: 'Use sqlite', description: 'Simple and cheap ' }, { label: 'Use postgres' }] })
  expect(real.store.items[0]).toMatchObject({ state: 'open', unread: true, answer: null })
  expect(real.store.items[0]?.options[0]?.description).toBe('Simple and cheap ')
  expect(real.changed).toEqual({ id: 1, reopened: true, promoted: false })
})

test('the pane\'s item is the selected one, with none selected the first in the ranking; a selection whose item is gone names none', () => {
  let store = EMPTY
  for (const title of ['a', 'b', 'c']) store = added(store, title).store
  expect(selectedItem(store.items, 2)?.id).toBe(2)
  expect(selectedItem(store.items, null)?.id).toBe(1)
  const without2 = store.items.filter(it => it.id !== 2)
  expect(selectedItem(without2, 2)).toBe(undefined)
  expect(selectedItem(store.items, 9)).toBe(undefined)
  expect(selectedItem([], 1)).toBe(undefined)
})

test('with none selected the pane\'s item is the first of the whole list in the ranking: a blocking item filed after a non-blocking one, whatever its state', () => {
  expect(selectedItem([withState(1, 'open'), blockingItem(2)], null)?.id).toBe(2)
  expect(selectedItem([blockingItem(2), withState(1, 'open')], null)?.id).toBe(2)
  // The band ranks the items of every state, so the pane's item with none selected is its first row, a sent one included.
  expect(selectedItem([withState(1, 'open'), blockingItem(2, 'done-pending')], null)?.id).toBe(2)
  expect(selectedItem([withState(3, 'open'), withState(2, 'done-waiting')], null)?.id).toBe(2)
  // A selection is the item it names, whatever the ranking puts first.
  expect(selectedItem([withState(1, 'open'), blockingItem(2)], 1)?.id).toBe(1)
})

test('with none selected the pane\'s item is an answered item no walk has shown before an open item a walk has, though the open one has the lower number', () => {
  expect(selectedItem([posedItem(withState(1, 'open')), withState(2, 'done-waiting')], null)?.id).toBe(2)
  expect(selectedItem([posedItem(blockingItem(1)), withState(2, 'done-pending')], null)?.id).toBe(2)
  expect(selectedItem([withState(2, 'done-pending'), posedItem(withState(1, 'open'))], null)?.id).toBe(2)
  // Among items of one tier the ranking goes on as before, and a selection is the item it names whatever the tiers say.
  expect(selectedItem([posedItem(blockingItem(1)), posedItem(withState(2, 'done-pending')), withState(3, 'open')], null)?.id).toBe(3)
  expect(selectedItem([posedItem(withState(1, 'open')), withState(2, 'done-pending')], 1)?.id).toBe(1)
})

test('the Claude list\'s view names no human item, whatever the list holds, while no selection still names the first', () => {
  let store = EMPTY
  for (const title of ['a', 'b', 'c']) store = added(store, title).store
  expect(selectedItem(store.items, 'claude-todo')).toBe(undefined)
  expect(selectedItem([], 'claude-todo')).toBe(undefined)
  expect(selectedItem(store.items, null)?.id).toBe(1)
})

test('an added item is not a reply', () => {
  expect(added(EMPTY, 'Pick a db').store.items[0]?.replied).toBe(false)
})

test('the ranking puts a blocking item above a non-blocking one whatever their numbers, and the lower number first between two of a kind, in every state', () => {
  const items = [withState(1, 'open'), blockingItem(2), withState(3, 'open'), blockingItem(4)]
  expect([...items].sort(rankOrder).map(it => it.id)).toEqual([2, 4, 1, 3])
  expect([...items].reverse().sort(rankOrder).map(it => it.id)).toEqual([2, 4, 1, 3])
  const states = [withState(1, 'done-waiting'), withState(2, 'open'), blockingItem(3, 'done-pending'), withState(4, 'done-pending')]
  expect([...states].sort(rankOrder).map(it => it.id)).toEqual([3, 1, 2, 4])
})

test('the ranking puts an item no walk has shown above one a walk has, then a blocking item above a non-blocking one, then the lower number first, whatever the numbers and the state', () => {
  // Unposed blocking, unposed non-blocking, posed blocking, posed non-blocking: each kind twice, the numbers against the order.
  const kinds = [posedItem(withState(1, 'open')), posedItem(blockingItem(2)), withState(3, 'open'), blockingItem(4), posedItem(withState(5, 'open')), posedItem(blockingItem(6)), withState(7, 'open'), blockingItem(8)]
  expect([...kinds].sort(rankOrder).map(it => it.id)).toEqual([4, 8, 3, 7, 2, 6, 1, 5])
  expect([...kinds].reverse().sort(rankOrder).map(it => it.id)).toEqual([4, 8, 3, 7, 2, 6, 1, 5])
  // A posed item of any state ranks below an unposed one of any state: an answer given from the pane never put the item in a walk.
  const states = [posedItem(blockingItem(1)), withState(2, 'done-waiting'), posedItem(withState(3, 'done-pending')), blockingItem(4, 'done-pending')]
  expect([...states].sort(rankOrder).map(it => it.id)).toEqual([4, 2, 1, 3])
})

test('openRanked and nextItem give the open items in that order, and the pane\'s next item after a removal is the first of the open ones left', () => {
  const kinds = [posedItem(withState(1, 'open')), posedItem(blockingItem(2)), withState(3, 'open'), blockingItem(4), blockingItem(5, 'done-pending'), withState(6, 'done-waiting')]
  expect(openRanked(kinds).map(it => it.id)).toEqual([4, 3, 2, 1])
  let left = kinds
  const next: number[] = []
  for (let item = nextItem(left); item !== undefined; item = nextItem(left)) {
    next.push(item.id)
    left = left.filter(it => it.id !== item?.id)
  }
  expect(next).toEqual([4, 3, 2, 1])
  expect(left.map(it => it.id)).toEqual([5, 6])
})

test('openRanked gives the open items in the ranking, those in a press or sent left out', () => {
  const items = [withState(1, 'open'), blockingItem(2, 'done-pending'), blockingItem(3), withState(4, 'done-waiting'), withState(5, 'open'), blockingItem(6, 'done-waiting')]
  expect(openRanked(items).map(it => it.id)).toEqual([3, 1, 5])
  expect(openRanked([withState(1, 'done-pending')])).toEqual([])
  expect(openRanked([])).toEqual([])
})

test('nextItem takes the first open item in the ranking, skipping items in a press or sent, and none when none is open', () => {
  // The open items are 1 and 4: the first of them, whichever item has left (3, say, in its press).
  const items = [withState(1, 'open'), withState(2, 'done-pending'), withState(3, 'done-waiting'), withState(4, 'open'), withState(5, 'done-pending')]
  expect(nextItem(items)?.id).toBe(1)
  // Item 1 has just been sent (its press's window ended): the first open item is the one above it.
  const sent = [withState(1, 'done-pending'), withState(2, 'done-pending'), withState(3, 'open'), withState(4, 'open')]
  expect(nextItem(sent)?.id).toBe(3)
  // A blocking item comes first whatever its number, when it is open.
  expect(nextItem([withState(1, 'open'), blockingItem(2)])?.id).toBe(2)
  expect(nextItem([withState(1, 'open'), blockingItem(2, 'done-pending')])?.id).toBe(1)
  expect(nextItem([withState(2, 'done-pending'), withState(3, 'done-pending')])).toBeUndefined()
  expect(nextItem([])).toBeUndefined()
})

test('the pane\'s next item and /todo\'s first open item are the same item, for every list of three items in any state, blocking or not, posed or not', () => {
  const kinds = (['open', 'done-waiting', 'done-pending'] as const).flatMap(state => [false, true].flatMap(blocking => [false, true].map(posed => ({ state, blocking, posed }))))
  for (const [a, b, c] of kinds.flatMap(a => kinds.flatMap(b => kinds.map(c => [a, b, c] as const)))) {
    const items = [a, b, c].map((kind, k) => ({ ...withState(k + 1, kind.state), blocking: kind.blocking, posed: kind.posed }))
    // The ranking's first among the open items: the first unposed blocking one, else the first unposed one, else the first posed blocking one, else the first (the
    // numbers rise down the list).
    const open = items.filter(it => it.state === 'open')
    const first = open.find(it => !it.posed && it.blocking) ?? open.find(it => !it.posed) ?? open.find(it => it.blocking) ?? open[0]
    expect(nextItem(items)?.id, JSON.stringify([a, b, c])).toBe(first?.id)
    expect(openOf(items)[0]?.id, JSON.stringify([a, b, c])).toBe(first?.id)
  }
})

// An item as release 0.1 wrote it: only these six fields.
const legacy = { id: 1, title: 'Pick a db', detail: 'Which store?', blocking: true, createdAt: 5, state: 'open' }

test('an item an older release wrote is filled with the defaults of every field added since', () => {
  expect(normalizeItem(legacy)).toEqual({
    id: 1, title: 'Pick a db', detail: 'Which store?', blocking: true, createdAt: 5, state: 'open', pressedAt: null, note: null,
    agent: null, unread: false, posed: false, options: [], yesno: false, answer: null, replied: false, doneLabel: null, thread: [], windowTurns: [], windowChanged: false, reasks: 0,
  })
})

test('a stored posed flag is kept when it is true, and an item stored with no flag, or one of another type, is unposed', () => {
  expect(normalizeItem({ ...legacy, posed: true })?.posed).toBe(true)
  for (const stored of [false, 'true', 1, null, undefined, {}, []]) expect([stored, normalizeItem({ ...legacy, posed: stored })?.posed]).toEqual([stored, false])
  expect(normalizeStore({ items: [{ ...legacy, posed: true }, { ...legacy, id: 2 }], next: 3 }).items.map(it => it.posed)).toEqual([true, false])
  // The flag survives every state an item is stored in.
  for (const state of ['open', 'done-waiting', 'done-pending']) expect(normalizeItem({ ...legacy, state, pressedAt: 7, posed: true })?.posed).toBe(true)
  // A window with no press time is cancelled as the item loads, and the flag is not part of what that undoes.
  expect(normalizeItem({ ...legacy, state: 'done-waiting', answer: 'Use sqlite', posed: true })).toMatchObject({ state: 'open', posed: true })
})

test('a stored window\'s update mark is kept while the window runs, and dropped from an item in no window or one never pressed', () => {
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: 7, answer: 'Use sqlite', windowChanged: true })?.windowChanged).toBe(true)
  expect(normalizeItem({ ...legacy, state: 'done-waiting', answer: 'Use sqlite', windowChanged: true })).toMatchObject({ state: 'open', windowChanged: false })
  expect(normalizeItem({ ...legacy, state: 'done-pending', windowChanged: true })?.windowChanged).toBe(false)
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: 7, windowChanged: 'yes' })?.windowChanged).toBe(false)
})

test('a stored window\'s agent turns are kept while the window runs, and dropped from an item in no window', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'It needs a file.' }
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: 7, windowTurns: [agentTurn] })?.windowTurns).toEqual([agentTurn])
  expect(normalizeItem({ ...legacy, state: 'done-pending', windowTurns: [agentTurn] })?.windowTurns).toEqual([])
  expect(normalizeItem({ ...legacy, state: 'open', windowTurns: [agentTurn] })?.windowTurns).toEqual([])
})

test('an item stored without a done label, a stored label kept, and a label of the wrong type is null', () => {
  expect(normalizeItem(legacy)?.doneLabel).toBe(null)
  expect(normalizeItem({ ...legacy, doneLabel: 'Go with sqlite' })?.doneLabel).toBe('Go with sqlite')
  expect(normalizeItem({ ...legacy, doneLabel: 3 })?.doneLabel).toBe(null)
})

test('a field of the wrong type takes its default, and an unknown state becomes open', () => {
  const item = normalizeItem({ ...legacy, state: 'bogus', detail: 3, blocking: 'yes', createdAt: 'now', options: 'two', yesno: 'true', replied: 1 })
  expect(item).toMatchObject({ state: 'open', detail: '', blocking: false, createdAt: 0, options: [], yesno: false, replied: false })
  expect(normalizeItem({ ...legacy, options: [{ label: 'Yes', recommended: true }, { label: '' }, 'no', null] })?.options).toEqual([
    { label: 'Yes', description: '', recommended: true },
  ])
})

test('an item with no whole-number id from 1, or no title, is dropped', () => {
  expect(normalizeItem({ title: 'no id', detail: '', blocking: false, createdAt: 0, state: 'open' })).toBeNull()
  expect(normalizeItem({ ...legacy, id: '2' })).toBeNull()
  expect(normalizeItem({ ...legacy, id: 0 })).toBeNull()
  expect(normalizeItem({ ...legacy, id: 1.5 })).toBeNull()
  expect(normalizeItem({ id: 4, detail: 'no title' })).toBeNull()
  expect(normalizeItem(null)).toBeNull()
})

test('a stored list is normalized item by item, its garbage dropped, and its counter kept above the highest id', () => {
  expect(normalizeStore({ items: [legacy, { title: 'garbage' }], next: 2 })).toEqual({ items: [normalizeItem(legacy)], next: 2, term: null })
  expect(normalizeStore({ items: [{ ...legacy, id: 5 }], next: 2 }).next).toBe(6)
  expect(normalizeStore(undefined)).toEqual(EMPTY)
  expect(normalizeStore({ items: 'none', next: 'x' })).toEqual(EMPTY)
})


test('a done label is capped at 24 display columns: 24 ASCII is accepted, 25 refused; 12 wide characters (two columns each) accepted, 13 refused', () => {
  const reason = 'done must be at most 24 columns: name what a press does in a few words'
  expect(parseInput({ action: 'add', title: 'Pick', done: 'a'.repeat(24) })).toMatchObject({ ok: true, value: { doneLabel: 'a'.repeat(24) } })
  expect(parseInput({ action: 'add', title: 'Pick', done: 'a'.repeat(25) })).toEqual({ ok: false, reason })
  expect(parseInput({ action: 'update', id: 1, done: '中'.repeat(12) })).toMatchObject({ ok: true, value: { doneLabel: '中'.repeat(12) } })
  expect(parseInput({ action: 'update', id: 1, done: '中'.repeat(13) })).toEqual({ ok: false, reason })
})

test('the band\'s answer cap and the tool\'s label limit are one constant, 24 columns', () => {
  expect(DONE_MAX).toBe(24)
  expect(parseInput({ action: 'add', title: 'Pick', done: 'a'.repeat(DONE_MAX) }).ok).toBe(true)
  expect(parseInput({ action: 'add', title: 'Pick', done: 'a'.repeat(DONE_MAX + 1) }).ok).toBe(false)
})

test('an update with done: \'\' clears the label; on a plain to-do with none it changes nothing, and an add refuses it', () => {
  expect(parseInput({ action: 'update', id: 2, done: '' })).toEqual({ ok: true, value: { action: 'update', id: 2, doneLabel: null } })
  expect(parseInput({ action: 'add', title: 'Pick', done: '' })).toEqual({ ok: false, reason: 'done needs a label, e.g. "Go with sqlite"' })
  const labelled = act(added(EMPTY, 'Pick a db').store, input({ action: 'update', id: 1, done: 'Go with sqlite' }), MAIN)
  if ('deny' in labelled) throw new Error(labelled.deny)
  const cleared = act(labelled.store, input({ action: 'update', id: 1, done: '' }), MAIN)
  if ('deny' in cleared) throw new Error(cleared.deny)
  expect(cleared.store.items[0]?.doneLabel).toBe(null)
  expect(cleared.reply).toBe('updated #1')
  expect(act(cleared.store, input({ action: 'update', id: 1, done: '' }), MAIN)).toMatchObject({ reply: 'no change to #1' })
})

// A call that is not denied, for the term tests: the outcome, or the test fails with the denial.
const applied = (store: Store, raw: Record<string, unknown>, ctx: Ctx = MAIN) => {
  const out = act(store, input(raw), ctx)
  if ('deny' in out) throw new Error(out.deny)
  return out
}
const TERM_TOO_LONG = 'term must be at most 20 columns: give the short word or name you use for the human'
const NOT_USED = ' (term not used: only the main agent sets it)'

test('a term is read as one line with single spaces, a blank one clears it, and one that is not text is refused for a main agent, naming the field', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  expect(applied(EMPTY, { action: 'add', title: 'Pick a db', term: '  Team\n   lead  ' }).store.term).toBe('Team lead')
  expect(applied(owned, { action: 'add', title: 'Second', term: '   ' }).store.term).toBe('')
  expect(applied(owned, { action: 'update', id: 1, term: '' }).store.term).toBe('')
  expect(act(owned, input({ action: 'add', title: 'Second', term: 3 }), MAIN)).toEqual({ deny: 'term must be text' })
  expect(act(owned, input({ action: 'update', id: 1, term: null }), MAIN)).toEqual({ deny: 'term must be text' })
})

test('a term is at most 20 columns, a wide character taking two: 20 is accepted, 21 refused with the limit named; 10 wide characters accepted, 11 refused', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db' }).store
  expect(applied(EMPTY, { action: 'add', title: 'Pick', term: 'a'.repeat(20) }).store.term).toBe('a'.repeat(20))
  expect(act(EMPTY, input({ action: 'add', title: 'Pick', term: 'a'.repeat(21) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
  expect(applied(owned, { action: 'update', id: 1, term: '中'.repeat(10) }).store.term).toBe('中'.repeat(10))
  expect(act(owned, input({ action: 'update', id: 1, term: '中'.repeat(11) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
})

test('the label and term limits read the scan\'s widths: ⭐ takes two columns, so 12 are a label and 13 are refused, 10 are a term and 11 are refused', () => {
  const labelReason = 'done must be at most 24 columns: name what a press does in a few words'
  expect(parseInput({ action: 'add', title: 'Pick', done: '⭐'.repeat(12) })).toMatchObject({ ok: true, value: { doneLabel: '⭐'.repeat(12) } })
  expect(parseInput({ action: 'add', title: 'Pick', done: '⭐'.repeat(13) })).toEqual({ ok: false, reason: labelReason })
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db' }).store
  expect(applied(owned, { action: 'update', id: 1, term: '⭐'.repeat(10) }).store.term).toBe('⭐'.repeat(10))
  expect(act(owned, input({ action: 'update', id: 1, term: '⭐'.repeat(11) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
})

test('the label and term limits count a joined sequence as one unit: 12 families of four are a label and 13 are refused, 10 are a term and 11 are refused', () => {
  const labelReason = 'done must be at most 24 columns: name what a press does in a few words'
  const family = cps(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
  expect(parseInput({ action: 'add', title: 'Pick', done: family.repeat(12) })).toMatchObject({ ok: true, value: { doneLabel: family.repeat(12) } })
  expect(parseInput({ action: 'add', title: 'Pick', done: family.repeat(13) })).toEqual({ ok: false, reason: labelReason })
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db' }).store
  expect(applied(owned, { action: 'update', id: 1, term: family.repeat(10) }).store.term).toBe(family.repeat(10))
  expect(act(owned, input({ action: 'update', id: 1, term: family.repeat(11) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
})

test('a character the old table counted one column but tmux draws two is refused at its drawn width, and one it counted two but tmux draws one is accepted at its drawn width', () => {
  const labelReason = 'done must be at most 24 columns: name what a press does in a few words'
  // U+2648 ♈ and U+1F004 🀄 are two columns wide.
  for (const wide of [cps(0x2648), cps(0x1f004)]) {
    expect(parseInput({ action: 'add', title: 'Pick', done: wide.repeat(12) }).ok, `12 of U+${wide.codePointAt(0)?.toString(16)}`).toBe(true)
    expect(parseInput({ action: 'add', title: 'Pick', done: wide.repeat(13) }), `13 of U+${wide.codePointAt(0)?.toString(16)}`).toEqual({ ok: false, reason: labelReason })
  }
  // U+1F321 🌡 is one column wide: 24 make a label, 25 do not.
  const thermometer = cps(0x1f321)
  expect(parseInput({ action: 'add', title: 'Pick', done: thermometer.repeat(24) }).ok).toBe(true)
  expect(parseInput({ action: 'add', title: 'Pick', done: thermometer.repeat(25) })).toEqual({ ok: false, reason: labelReason })
})

test('a main agent\'s refused term refuses the whole call: an add is not made and an update applies none of its fields', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  expect(act(owned, input({ action: 'update', id: 1, title: 'Renamed', term: 'x'.repeat(21) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
  expect(act(owned, input({ action: 'update', id: 1, title: 'Renamed', term: 3 }), MAIN)).toEqual({ deny: 'term must be text' })
  expect(act(owned, input({ action: 'add', title: 'Second', term: 'x'.repeat(21) }), MAIN)).toEqual({ deny: TERM_TOO_LONG })
})

test('a subagent\'s term is not used, so one that would not check, over the limit or not text, does not refuse its add or its update', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  const added = applied(owned, { action: 'add', title: 'Sub ask', term: 'x'.repeat(21) }, SUB)
  expect(added.store.items.map(it => it.title)).toEqual(['Pick a db', 'Sub ask'])
  expect(added.store.term).toBe('owner')
  expect(added.reply).toBe(`added #2${NOT_USED}`)
  const edited = applied(owned, { action: 'update', id: 1, note: 'recheck', term: 3 }, SUB)
  expect(edited.store.items[0]?.note).toBe('recheck')
  expect(edited.reply).toBe(`updated #1${NOT_USED}`)
  expect(applied(owned, { action: 'update', id: 1, term: 'x'.repeat(21) }, SUB).reply).toBe(`no change to #1${NOT_USED}`)
})

test('an update that gives neither an item field nor a term is refused, and the reason lists the term', () => {
  expect(parseInput({ action: 'update', id: 1 })).toEqual({ ok: false, reason: 'update changes nothing: give a title, detail, blocking, note, options, done or term' })
})

test('an add from the main agent with a term sets it, and its reply names the term after the id', () => {
  const out = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' })
  expect(out.store.term).toBe('owner')
  expect(out.reply).toBe('added #1 (term set to "owner")')
  expect(out.added?.id).toBe(1)
})

test('a call with no term leaves the list\'s term and adds no note; a later term replaces it; a blank one clears it', () => {
  const first = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' })
  const plain = applied(first.store, { action: 'add', title: 'Second' })
  expect(plain.store.term).toBe('owner')
  expect(plain.reply).toBe('added #2')
  const replaced = applied(plain.store, { action: 'add', title: 'Third', term: 'boss' })
  expect(replaced.store.term).toBe('boss')
  expect(replaced.reply).toBe('added #3 (term set to "boss")')
  const cleared = applied(replaced.store, { action: 'add', title: 'Fourth', term: '  ' })
  expect(cleared.store.term).toBe('')
  expect(cleared.store.items.map(it => it.title)).toEqual(['Pick a db', 'Second', 'Third', 'Fourth'])
  expect(cleared.reply).toBe('added #4 (term cleared)')
})

test('an update of an id no item has is refused, whatever term it states', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  expect(act(owned, input({ action: 'update', id: 9, term: 'boss' }), MAIN)).toEqual({ deny: 'no item #9' })
})

test('a subagent\'s term is not used: its add adds the item, leaves the list\'s term, and its reply says so', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  const sub = applied(owned, { action: 'add', title: 'Sub ask', term: 'the user' }, SUB)
  expect(sub.store.term).toBe('owner')
  expect(sub.store.items.map(it => it.title)).toEqual(['Pick a db', 'Sub ask'])
  expect(sub.reply).toBe(`added #2${NOT_USED}`)
})

test('a subagent\'s update applies its other fields and leaves the term; a term-only one replies no change, with the note', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  const edited = applied(owned, { action: 'update', id: 1, note: 'recheck', term: 'the user' }, SUB)
  expect(edited.store.items[0]?.note).toBe('recheck')
  expect(edited.store.term).toBe('owner')
  expect(edited.reply).toBe(`updated #1${NOT_USED}`)
  const only = applied(owned, { action: 'update', id: 1, term: 'the user' }, SUB)
  expect(only.store.term).toBe('owner')
  expect(only.reply).toBe(`no change to #1${NOT_USED}`)
})

test('a term-only update from the main agent sets the term and leaves an open item as it was; a blank one clears the term', () => {
  const made = applied(EMPTY, { action: 'add', title: 'Pick a db' }).store
  const set = applied(made, { action: 'update', id: 1, term: 'owner' })
  expect(set.store.term).toBe('owner')
  expect(set.store.items).toEqual(made.items)
  expect(set.changed).toBe(null)
  expect(set.reply).toBe('no change to #1 (term set to "owner")')
  const cleared = applied(set.store, { action: 'update', id: 1, term: '' })
  expect(cleared.store.term).toBe('')
  expect(cleared.reply).toBe('no change to #1 (term cleared)')
})

test('a term-only update on a sent item sets the term and leaves the item sent', () => {
  const out = applied(sentList(), { action: 'update', id: 1, term: 'owner' })
  expect(out.store.term).toBe('owner')
  expect(out.store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', replied: true })
  expect(out.changed).toBe(null)
})

test('a blank term on an update clears the term, and the update\'s other fields still apply', () => {
  const owned = applied(EMPTY, { action: 'add', title: 'Pick a db', term: 'owner' }).store
  const retitled = applied(owned, { action: 'update', id: 1, title: 'Pick a cache', term: '  ' })
  expect(retitled.store.term).toBe('')
  expect(retitled.store.items[0]?.title).toBe('Pick a cache')
  expect(retitled.reply).toBe('updated #1 (term cleared)')
})

test('an update with a term that changes a field the human is asked about reopens a sent item, as without the term, and sets the term', () => {
  const sent = sentList()
  const withTerm = applied(sent, { action: 'update', id: 1, title: 'Pick a cache', term: 'owner' })
  const without = applied(sent, { action: 'update', id: 1, title: 'Pick a cache' })
  expect(withTerm.store.items).toEqual(without.store.items)
  expect(withTerm.store.items[0]).toMatchObject({ state: 'open', unread: true })
  expect(withTerm.changed).toEqual({ id: 1, reopened: true, promoted: false })
  expect(withTerm.changed).toEqual(without.changed)
  expect(withTerm.store.term).toBe('owner')
  expect(withTerm.reply).toBe('updated #1 (term set to "owner")')
})

test('a stored term is kept as text, a stored blank reads as the cleared term, and anything else, or no term at all, reads as none', () => {
  expect(normalizeStore({ items: [], next: 2, term: 'owner' })).toEqual({ items: [], next: 2, term: 'owner' })
  expect(normalizeStore({ items: [], next: 2, term: '' })).toEqual({ items: [], next: 2, term: '' })
  expect(normalizeStore({ items: [], next: 2, term: '  ' })).toEqual({ items: [], next: 2, term: '' })
  expect(normalizeStore({ items: [], next: 2 })).toEqual({ items: [], next: 2, term: null })
  expect(normalizeStore({ items: [], next: 2, term: 7 })).toEqual({ items: [], next: 2, term: null })
})

test('clearing the list clears the term with the items, and keeps the counter', () => {
  expect(clearAll({ items: [], next: 3, term: 'owner' })).toEqual({ items: [], next: 3, term: null })
})

test('a rebuilt list keeps a term stated live, a cleared one included, and takes the rebuilt term only when none was stated live', () => {
  const rebuilt: Store = { items: [], next: 1, term: 'owner' }
  expect(mergeRestored({ items: [], next: 1, term: 'mine' }, rebuilt, []).term).toBe('mine')
  expect(mergeRestored({ items: [], next: 1, term: '' }, rebuilt, []).term).toBe('')
  expect(mergeRestored({ items: [], next: 1, term: null }, rebuilt, []).term).toBe('owner')
  expect(mergeRestored(EMPTY, { items: [], next: 1, term: null }, []).term).toBe(null)
})

test('a term the main agent clears live stays cleared when a rebuild joins a transcript that states another', () => {
  const live = applied(EMPTY, { action: 'add', title: 'Pick a db', term: '  ' }).store
  expect(mergeRestored(live, { items: [], next: 1, term: 'owner' }, []).term).toBe('')
})

test('an unknown action names every action it takes', () => {
  expect(parseInput({ action: 'bogus' })).toEqual({ ok: false, reason: 'action must be add, update, append, remove or list' })
})

test('an update whose title is blank says the title is empty; a title that is not text says it is not text', () => {
  expect(parseInput({ action: 'update', id: 1, title: '   ' })).toEqual({ ok: false, reason: 'title is empty' })
  expect(parseInput({ action: 'update', id: 1, title: 3 })).toEqual({ ok: false, reason: 'title must be text' })
})

test('a blank note is parsed as clearing the note, and clears it from a sent item without reopening it', () => {
  expect(parseInput({ action: 'update', id: 1, note: '  ' })).toEqual({ ok: true, value: { action: 'update', id: 1, note: null } })
  const { store } = added(EMPTY, 'Pick a db')
  const noted = { ...store, items: store.items.map(it => ({ ...it, note: 'recheck', state: 'done-pending' as const })) }
  const cleared = act(noted, input({ action: 'update', id: 1, note: '' }), MAIN)
  if ('deny' in cleared) throw new Error(cleared.deny)
  expect(cleared.store.items[0]).toMatchObject({ note: null, state: 'done-pending' })
  expect(cleared.reply).toBe('updated #1')
})

test('a whitespace-only detail parses as an empty one, on add and on update; a real detail is kept as written', () => {
  expect(parseInput({ action: 'add', title: 'Pick a db', detail: '   ' })).toEqual({
    ok: true,
    value: { action: 'add', title: 'Pick a db', detail: '', blocking: false, options: [], yesno: false, doneLabel: null },
  })
  expect(parseInput({ action: 'update', id: 1, detail: ' \n ' })).toEqual({ ok: true, value: { action: 'update', id: 1, detail: '' } })
  expect(parseInput({ action: 'update', id: 1, detail: '  Which store?\n' })).toEqual({
    ok: true,
    value: { action: 'update', id: 1, detail: '  Which store?\n' },
  })
})

test('a whitespace-only detail on add is stored empty: the new item lists with no stray line, and an append sets its detail alone', () => {
  const made = act(EMPTY, input({ action: 'add', title: 'Pick a db', detail: '   ' }), MAIN)
  if (!('store' in made)) throw new Error(made.deny)
  expect(made.store.items[0]?.detail).toBe('')
  expect(listText(made.store.items)).toBe('#1 non-blocking, open: Pick a db')
  const appended = act(made.store, input({ action: 'append', id: 1, text: 'Two options.' }), MAIN)
  if (!('store' in appended)) throw new Error(appended.deny)
  expect(appended.store.items[0]?.detail).toBe('Two options.')
})

test('a stored detail or note of only spaces loads as cleared: an append sets the detail alone, and the list shows no stray line', () => {
  const loaded = normalizeStore({ items: [{ ...legacy, detail: '   ', note: ' \n ' }], next: 2 })
  expect(loaded.items[0]).toMatchObject({ detail: '', note: null })
  expect(listText(loaded.items)).toBe('#1 blocking, open: Pick a db')
  const appended = act(loaded, input({ action: 'append', id: 1, text: 'Two options.' }), MAIN)
  if (!('store' in appended)) throw new Error(appended.deny)
  expect(appended.store.items[0]?.detail).toBe('Two options.')
  expect(normalizeItem({ ...legacy, detail: '  Which store?  ', note: ' recheck ' })).toMatchObject({ detail: '  Which store?  ', note: ' recheck ' })
})

test('an undo window with no press time was never pressed, so the item is open; a timed one stays', () => {
  expect(normalizeItem({ ...legacy, state: 'done-waiting' })).toMatchObject({ state: 'open', pressedAt: null })
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: NaN })).toMatchObject({ state: 'open', pressedAt: null })
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: 7 })).toMatchObject({ state: 'done-waiting', pressedAt: 7 })
})

test('an unpressed window\'s agent turns load folded as a cancelled window folds them: into the brief with no human turn, after the thread with one; a timed window keeps them', () => {
  const agentTurn = { speaker: 'agent' as const, words: 'It needs a file.' }
  expect(normalizeItem({ ...legacy, state: 'done-waiting', answer: 'Use sqlite', replied: true, windowTurns: [agentTurn] })).toMatchObject({
    state: 'open', answer: null, replied: false, detail: 'Which store?\n\nIt needs a file.', thread: [], windowTurns: [],
  })
  const human = { speaker: 'human' as const, words: 'Use postgres' }
  expect(normalizeItem({ ...legacy, state: 'done-waiting', thread: [human], windowTurns: [agentTurn] })).toMatchObject({
    state: 'open', detail: 'Which store?', thread: [human, agentTurn], windowTurns: [],
  })
  expect(normalizeItem({ ...legacy, state: 'done-waiting', pressedAt: 7, windowTurns: [agentTurn] })).toMatchObject({ state: 'done-waiting', windowTurns: [agentTurn] })
})

// A reply the human typed, sent through its undo window (done.ts): the item is left with the reply as its sent answer.
const sentReply = (store: Store, text: string): Store => expire(reply(store, 1, 1000, text), 1, 1000).store

test('a reply, an append, a reply and an append leave a thread of four turns in that order, the words exact, and the brief as it was', () => {
  let store = added(EMPTY, 'Pick a db').store
  store = changed(store, { action: 'update', detail: 'Which store?' }).store
  store = sentReply(store, 'Use sqlite')
  store = changed(store, { action: 'append', text: 'It needs a file.' }).store
  store = sentReply(store, 'Use postgres')
  store = changed(store, { action: 'append', text: 'It needs a server.' }).store
  expect(store.items[0]?.detail).toBe('Which store?')
  expect(turnsOf(store.items[0] as Item)).toEqual([
    { speaker: 'human', words: 'Use sqlite' },
    { speaker: 'agent', words: 'It needs a file.' },
    { speaker: 'human', words: 'Use postgres' },
    { speaker: 'agent', words: 'It needs a server.' },
  ])
})

test('a reply sent and then an append before the agent has read the notice puts the reply first and the agent\'s turn second', () => {
  const out = changed(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite'), { action: 'append', text: 'It needs a file.' })
  expect(out.store.items[0]).toMatchObject({ state: 'open', unread: true })
  expect(turnsOf(out.store.items[0] as Item)).toEqual([{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'It needs a file.' }])
})

test('an agent turn added to an open item the human has answered is unread, though the human has read the item since', () => {
  const archived = changed(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite'), { action: 'append', text: 'It needs a file.' }).store
  const seen = { ...archived, items: archived.items.map(it => ({ ...it, unread: false })) }
  const again = changed(seen, { action: 'append', text: 'Or a server?' })
  expect(again.store.items[0]).toMatchObject({ state: 'open', unread: true })
  expect(turnsOf(again.store.items[0] as Item).map(turn => turn.words)).toEqual(['Use sqlite', 'It needs a file.', 'Or a server?'])
})

test('an append in a reply\'s undo window is an agent turn after the reply: the window runs on, and its end leaves the reply first, recorded once', () => {
  const waiting = reply(added(EMPTY, 'Pick a db').store, 1, 1000, 'Use sqlite')
  const appended = changed(waiting, { action: 'append', text: 'It needs a file.' })
  expect(appended.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: 1000, detail: '', windowTurns: [{ speaker: 'agent', words: 'It needs a file.' }] })
  expect(appended.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(turnsOf(expire(appended.store, 1, 1000).store.items[0] as Item)).toEqual([
    { speaker: 'human', words: 'Use sqlite' },
    { speaker: 'agent', words: 'It needs a file.' },
  ])
})

test('an update in a reply\'s undo window changes the item and the window runs on; its end archives the reply once and reopens the item, sending the reply', () => {
  const waiting = reply(added(EMPTY, 'Pick a db').store, 1, 1000, 'Use sqlite')
  const updated = changed(waiting, { action: 'update', detail: 'Postgres or sqlite?' })
  expect(updated.store.items[0]).toMatchObject({ state: 'done-waiting', pressedAt: 1000, detail: 'Postgres or sqlite?', windowTurns: [] })
  expect(updated.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(listText(updated.store.items)).toBe('#1 non-blocking, done-waiting: Pick a db - Postgres or sqlite?\n  you: Use sqlite')
  const out = expire(updated.store, 1, 1000)
  expect(out.sent).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', replied: true })
  expect(out.store.items[0]).toMatchObject({ state: 'open', unread: true, answer: null, replied: false, detail: 'Postgres or sqlite?', windowChanged: false })
  expect(turnsOf(out.store.items[0] as Item)).toEqual([{ speaker: 'human', words: 'Use sqlite' }])
  expect(expire(out.store, 1, 1000).sent).toBe(null)
})

test('an update in a bare done press\'s window reopens the item at its end, the press archived as its turn', () => {
  const waiting = press(added(EMPTY, 'Pick a db').store, 1, 1000, null)
  const out = expire(changed(waiting, { action: 'update', note: 'which one?' }).store, 1, 1000)
  expect(out.store.items[0]).toMatchObject({ state: 'open', note: 'which one?', thread: [{ speaker: 'human', words: 'pressed done' }] })
})

test('an update in an undo window that changes nothing, or only clears a field, leaves the item sent at the window\'s end, as it would a sent item', () => {
  const waiting = reply(added(EMPTY, 'Pick a db').store, 1, 1000, 'Use sqlite')
  const noop = changed(waiting, { action: 'update', note: '   ' })
  expect(noop.reply).toBe('no change to #1')
  expect(expire(noop.store, 1, 1000).store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', thread: [] })
  const noted = { ...waiting, items: waiting.items.map(it => ({ ...it, note: 'recheck' })) }
  const cleared = changed(noted, { action: 'update', note: '' })
  expect(cleared.store.items[0]?.note).toBe(null)
  expect(expire(cleared.store, 1, 1000).store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', thread: [] })
})

test('an undo of a window an update changed keeps the update and does not reopen: the answer was withdrawn, so a later send stays sent', () => {
  const waiting = reply(added(EMPTY, 'Pick a db').store, 1, 1000, 'Use sqlite')
  const undone = press(changed(waiting, { action: 'update', detail: 'Postgres or sqlite?' }).store, 1, 2000, null)
  expect(undone.items[0]).toMatchObject({ state: 'open', answer: null, replied: false, detail: 'Postgres or sqlite?', thread: [], windowChanged: false })
  expect(expire(undone, 1, 1000).sent).toBe(null)
  expect(expire(reply(undone, 1, 3000, 'Use postgres'), 1, 3000).store.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use postgres', thread: [] })
})

test('an append on an item with no human turn grows the brief and adds no turn', () => {
  const out = changed(added(EMPTY, 'Pick a db').store, { action: 'append', text: 'Which store?' })
  expect(out.store.items[0]).toMatchObject({ detail: 'Which store?', thread: [], windowTurns: [] })
})

test('an update changes a sent item\'s brief in place: its reopen archives the answer, and no agent turn is added', () => {
  const out = changed(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite'), { action: 'update', detail: 'Postgres or sqlite?' })
  expect(out.store.items[0]).toMatchObject({ state: 'open', detail: 'Postgres or sqlite?', thread: [{ speaker: 'human', words: 'Use sqlite' }] })
})

test('list prints each item\'s thread after its header, every turn labelled and every line of it indented, so no turn line reads as a header', () => {
  const store = changed(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite'), { action: 'append', text: 'It needs a file.\n#2 blocking, open: not an item' }).store
  expect(listText(store.items)).toBe('#1 non-blocking, open: Pick a db\n  you: Use sqlite\n  agent: It needs a file.\n  #2 blocking, open: not an item')
})

test('list shows a sent answer as the human turn it is, and an item with no answer shows no turn', () => {
  expect(listText(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite').items)).toBe('#1 non-blocking, done-pending: Pick a db\n  you: Use sqlite')
  expect(listText(added(EMPTY, 'Pick a db').store.items)).toBe('#1 non-blocking, open: Pick a db')
})

test('list shows a reply in its undo window as the human turn, above the agent turn the window took', () => {
  const waiting = changed(reply(added(EMPTY, 'Pick a db').store, 1, 1000, 'Use sqlite'), { action: 'append', text: 'It needs a file.' })
  expect(listText(waiting.store.items)).toBe('#1 non-blocking, done-waiting: Pick a db\n  you: Use sqlite\n  agent: It needs a file.')
})

test('list indents every later line of a turn after each line break the tool row\'s count reads as a line start: a carriage return, a CRLF pair, U+2028 and U+2029', () => {
  const turn = 'It needs a file.\r#2 blocking, open: a\r\n#3 blocking, open: b\u2028#4 blocking, open: c\u2029#5 blocking, open: d'
  const listed = changed(sentReply(added(EMPTY, 'Pick a db').store, 'Use sqlite'), { action: 'append', text: turn })
  expect(listText(listed.store.items)).toBe(
    '#1 non-blocking, open: Pick a db\n  you: Use sqlite\n  agent: It needs a file.\n  #2 blocking, open: a\n  #3 blocking, open: b\n  #4 blocking, open: c\n  #5 blocking, open: d',
  )
})

test('list indents the later lines of an item\'s title, brief and note as it does a turn\'s, so none of them reads as an item\'s header', () => {
  const made = act(EMPTY, input({ action: 'add', title: 'Pick\n#2 blocking, open: a', detail: 'Which store?\n#3 blocking, open: b' }), MAIN)
  if (!('store' in made)) throw new Error(made.deny)
  const noted = act(made.store, input({ action: 'update', id: 1, note: 'recheck\n#4 blocking, open: c' }), MAIN)
  if (!('store' in noted)) throw new Error(noted.deny)
  expect(listText(noted.store.items)).toBe('#1 non-blocking, open: Pick\n  #2 blocking, open: a - Which store?\n  #3 blocking, open: b (note: recheck\n  #4 blocking, open: c)')
})

// A list whose one item is a decision with these options, filed as the agent files one.
const decided = (options: unknown[]): Store => {
  const made = act(EMPTY, input({ action: 'add', title: 'Pick a db', options }), MAIN)
  if (!('store' in made)) throw new Error(made.deny)
  return made.store
}

test('list prints each decision\'s options under its header, the recommended one first, each as the pane\'s button writes it and then its description, and before the thread\'s turns', () => {
  const store = decided([{ label: 'Use sqlite' }, { label: 'Use postgres', description: 'Simpler to run.', recommended: true }])
  expect(listText(store.items)).toBe('#1 non-blocking, open: Pick a db\n  option: Use postgres (recommended) — Simpler to run.\n  option: Use sqlite')
  const sent = sentReply(store, 'Use sqlite')
  expect(listText(sent.items)).toBe(
    '#1 non-blocking, done-pending: Pick a db\n  option: Use postgres (recommended) — Simpler to run.\n  option: Use sqlite\n  you: Use sqlite',
  )
  const answered = changed(sent, { action: 'append', text: 'It needs a file.' }).store
  expect(listText(answered.items)).toBe(
    '#1 non-blocking, open: Pick a db\n  option: Use postgres (recommended) — Simpler to run.\n  option: Use sqlite\n  you: Use sqlite\n  agent: It needs a file.',
  )
})

test('list prints a decision\'s options under its header and before the turns of an answer in its undo window, the agent turn the window took last', () => {
  const waiting = press(decided([{ label: 'Use sqlite' }, { label: 'Use postgres', description: 'Simpler to run.', recommended: true }]), 1, 1000, 'Use sqlite')
  expect(listText(waiting.items)).toBe(
    '#1 non-blocking, done-waiting: Pick a db\n  option: Use postgres (recommended) — Simpler to run.\n  option: Use sqlite\n  you: Use sqlite',
  )
  const taken = changed(waiting, { action: 'append', text: 'It needs a file.' }).store
  expect(listText(taken.items)).toBe(
    '#1 non-blocking, done-waiting: Pick a db\n  option: Use postgres (recommended) — Simpler to run.\n  option: Use sqlite\n  you: Use sqlite\n  agent: It needs a file.',
  )
})

test('list prints no dash after an option with no description, or with a blank one', () => {
  const store = decided([{ label: 'Use sqlite' }, { label: 'Use postgres', description: '  ', recommended: true }])
  expect(listText(store.items)).toBe('#1 non-blocking, open: Pick a db\n  option: Use postgres (recommended)\n  option: Use sqlite')
})

test('list prints no option line for a to-do, a labelled to-do or a yes/no question', () => {
  const todo = added(EMPTY, 'Pick a db').store
  const labelled = act(todo, input({ action: 'add', title: 'Install it', done: 'Installed' }), MAIN)
  if (!('store' in labelled)) throw new Error(labelled.deny)
  const yesno = act(labelled.store, input({ action: 'add', title: 'Ship it?', yesno: true }), MAIN)
  if (!('store' in yesno)) throw new Error(yesno.deny)
  expect(listText(yesno.store.items)).toBe('#1 non-blocking, open: Pick a db\n#2 non-blocking, open: Install it\n#3 non-blocking, open: Ship it?')
})

test('list indents every later line of an option line, whether it comes from the label or the description, after each line break the tool row\'s count reads as a line start', () => {
  const store = decided([
    {
      label: 'Use sqlite\r#2 blocking, open: a',
      description: 'Simple.\n#3 blocking, open: b\r#4 blocking, open: c\r\n#5 blocking, open: d\u{2028}#6 blocking, open: e\u{2029}#7 blocking, open: f',
    },
    { label: 'Use postgres #8 blocking, open: g', recommended: true },
    { label: 'Use a file\u{2028}#9 blocking, open: h\u{2029}#10 blocking, open: i' },
  ])
  expect(listText(store.items)).toBe(
    '#1 non-blocking, open: Pick a db\n' +
      '  option: Use postgres #8 blocking, open: g (recommended)\n' +
      '  option: Use sqlite\n  #2 blocking, open: a — Simple.\n  #3 blocking, open: b\n  #4 blocking, open: c\n  #5 blocking, open: d\n  #6 blocking, open: e\n  #7 blocking, open: f\n' +
      '  option: Use a file\n  #9 blocking, open: h\n  #10 blocking, open: i',
  )
})

test('a list an older release wrote loads with empty threads, and a stored thread drops its malformed turns and keeps the rest', () => {
  expect(normalizeItem(legacy)).toMatchObject({ thread: [], windowTurns: [] })
  expect(normalizeItem({
    ...legacy,
    thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'robot', words: 'x' }, { speaker: 'agent' }, 'junk', { speaker: 'agent', words: '  ' }, { speaker: 'agent', words: 'It needs a file.' }],
    windowTurns: 'none',
  })).toMatchObject({ thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'It needs a file.' }], windowTurns: [] })
})

// The sentence that tells the agent how to re-ask an item whose ask has changed: a reply's notice, the steering, the tool description and the buttons note say it in these words.
const REASK = 'If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item\'s earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange.'
const SQLITE_OR_POSTGRES = [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }]
// The note a call that leaves a sent decision's buttons as they were ends its outcome with, for SQLITE_OR_POSTGRES: the buttons in the pane's order, each as the pane's
// button writes it, then the re-ask sentence.
const BUTTONS_NOTE = ` (its buttons are still [Use postgres (recommended)] [Use sqlite]. ${REASK})`
// A decision's option pressed and sent, as sentReply leaves a reply: the item as the agent finds it when the notice arrives.
const sentPress = (store: Store, answer: string): Store => expire(press(store, 1, 1000, answer), 1, 1000).store

test('the first append after a reply to a decision is sent names its buttons in the pane\'s order and the re-ask sentence, and still adds the turn; so does the first append after an option press is sent', () => {
  const store = decided(SQLITE_OR_POSTGRES)
  for (const sent of [sentReply(store, 'Use sqlite'), sentPress(store, 'Use sqlite')]) {
    expect(sent.items[0]).toMatchObject({ state: 'done-pending', answer: 'Use sqlite' })
    const out = applied(sent, { action: 'append', id: 1, text: 'It needs a file.' })
    expect(out.reply).toBe(`appended to #1${BUTTONS_NOTE}`)
    expect(out.changed).toEqual({ id: 1, reopened: true, promoted: false })
    expect(out.store.items[0]).toMatchObject({
      state: 'open',
      options: sent.items[0]?.options,
      thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'It needs a file.' }],
    })
  }
})

test('an append to a decision carries no buttons note before any answer, in an answer\'s undo window, or after that window\'s end', () => {
  const store = decided(SQLITE_OR_POSTGRES)
  expect(applied(store, { action: 'append', id: 1, text: 'More context.' }).reply).toBe('appended to #1')
  for (const waiting of [reply(store, 1, 1000, 'Use sqlite'), press(store, 1, 1000, 'Use sqlite')]) {
    const inWindow = applied(waiting, { action: 'append', id: 1, text: 'It needs a file.' })
    expect(inWindow.reply).toBe('appended to #1')
    const ended = expire(inWindow.store, 1, 1000).store
    expect(ended.items[0]?.state).toBe('open')
    expect(applied(ended, { action: 'append', id: 1, text: 'Or a server?' }).reply).toBe('appended to #1')
  }
})

test('an update to a decision in an answer\'s undo window carries no buttons note, and at the window\'s end the item reopens, so the next append carries none', () => {
  const inWindow = applied(reply(decided(SQLITE_OR_POSTGRES), 1, 1000, 'Use sqlite'), { action: 'update', id: 1, title: 'Pick a cache' })
  expect(inWindow.reply).toBe('updated #1')
  const ended = expire(inWindow.store, 1, 1000)
  expect(ended).toMatchObject({ sent: { state: 'done-pending' }, reopened: true })
  expect(applied(ended.store, { action: 'append', id: 1, text: 'Or a server?' }).reply).toBe('appended to #1')
})

test('the note comes once for each answer: a second append with no human turn between carries none, and after the human replies again and it is sent the next append carries it again', () => {
  const first = applied(sentReply(decided(SQLITE_OR_POSTGRES), 'Use sqlite'), { action: 'append', id: 1, text: 'It needs a file.' })
  expect(first.reply).toBe(`appended to #1${BUTTONS_NOTE}`)
  const second = applied(first.store, { action: 'append', id: 1, text: 'Or a server?' })
  expect(second.reply).toBe('appended to #1')
  expect(applied(second.store, { action: 'append', id: 1, text: 'Say which.' }).reply).toBe('appended to #1')
  const again = applied(sentReply(second.store, 'Use postgres'), { action: 'append', id: 1, text: 'It scales.' })
  expect(again.reply).toBe(`appended to #1${BUTTONS_NOTE}`)
})

test('the first update after a reply to a decision is sent that changes the title or the detail, with no options or the same ones, names its buttons and still applies; a term it states is noted after them', () => {
  const sent = sentReply(decided(SQLITE_OR_POSTGRES), 'Use sqlite')
  for (const raw of [
    { title: 'Pick a cache' },
    { detail: 'Which store for the cache?' },
    { title: 'Pick a cache', detail: 'Which store for the cache?' },
    { title: 'Pick a cache', options: SQLITE_OR_POSTGRES },
    { detail: 'Which store for the cache?', options: SQLITE_OR_POSTGRES },
  ]) {
    const out = applied(sent, { action: 'update', id: 1, ...raw })
    expect([raw, out.reply]).toEqual([raw, `updated #1${BUTTONS_NOTE}`])
    expect(out.changed).toEqual({ id: 1, reopened: true, promoted: false })
    expect(out.store.items[0]).toMatchObject({ state: 'open', options: sent.items[0]?.options })
  }
  expect(applied(sent, { action: 'update', id: 1, title: 'Pick a cache' }).store.items[0]).toMatchObject({ title: 'Pick a cache', state: 'open' })
  expect(applied(sent, { action: 'update', id: 1, title: 'Pick a cache', term: 'owner' }).reply).toBe(`updated #1${BUTTONS_NOTE} (term set to "owner")`)
  expect(applied(sent, { action: 'update', id: 1, title: 'Pick a cache', term: 'owner' }, SUB).reply).toBe(`updated #1${BUTTONS_NOTE}${NOT_USED}`)
})

test('an update after a reply that gives other options carries no buttons note, alone or with a new title, and re-asks: the append after it carries none either', () => {
  const sent = sentReply(decided(SQLITE_OR_POSTGRES), 'Use sqlite')
  const four = [{ label: 'Sharded' }, { label: 'Replicated', recommended: true }, { label: 'Managed' }, { label: 'Keep sqlite' }]
  for (const raw of [
    { options: four },
    { title: 'Pick a store at scale', options: four },
    { title: 'Pick a cache', options: [{ label: 'Use sqlite' }, { label: 'Use postgres' }] },
  ]) {
    const out = applied(sent, { action: 'update', id: 1, ...raw })
    expect([raw, out.reply]).toEqual([raw, 'updated #1'])
    expect(applied(out.store, { action: 'append', id: 1, text: 'It scales.' }).reply).toBe('appended to #1')
  }
})

test('an update after a reply that asks through blocking or the note carries no buttons note and uses up the firing; one that clears the detail, or changes nothing, carries none and leaves the next append its note', () => {
  const store = decided(SQLITE_OR_POSTGRES)
  const sent = sentReply({ ...store, items: store.items.map(it => ({ ...it, detail: 'Which store?' })) }, 'Use sqlite')
  // A title given as it is, or a blank detail, beside a change that asks is not a change to what the human reads in the title or the detail.
  for (const raw of [{ blocking: true }, { note: 'recheck' }, { title: 'Pick a db', blocking: true }, { detail: '  ', blocking: true }]) {
    const out = applied(sent, { action: 'update', id: 1, ...raw })
    expect([raw, out.reply]).toEqual([raw, 'updated #1'])
    expect(out.changed).toEqual({ id: 1, reopened: true, promoted: false })
    expect(applied(out.store, { action: 'append', id: 1, text: 'It needs a file.' }).reply).toBe('appended to #1')
  }
  const cleared = applied(sent, { action: 'update', id: 1, detail: '' })
  expect(cleared.reply).toBe('updated #1')
  expect(cleared.changed).toEqual({ id: 1, reopened: false, promoted: false })
  const asIs = applied(sent, { action: 'update', id: 1, title: 'Pick a db' })
  const unmarked = applied(sent, { action: 'update', id: 1, blocking: false })
  expect([asIs.reply, unmarked.reply]).toEqual(['no change to #1', 'no change to #1'])
  for (const out of [cleared, asIs, unmarked]) {
    expect(applied(out.store, { action: 'append', id: 1, text: 'It needs a file.' }).reply).toBe(`appended to #1${BUTTONS_NOTE}`)
  }
})

test('an append or an update to a to-do, a labelled to-do or a yes/no after a reply is sent carries no buttons note', () => {
  for (const extra of [{}, { doneLabel: 'Go with sqlite' }, { yesno: true }] as Partial<Item>[]) {
    const sent = sentList(extra)
    expect([extra, changed(sent, { action: 'append', text: 'more context' }).reply]).toEqual([extra, 'appended to #1'])
    expect([extra, changed(sent, { action: 'update', title: 'Pick a cache' }).reply]).toEqual([extra, 'updated #1'])
  }
})

test('the note writes a line break in a label as a space, a CRLF pair as one, so the reply is one line; the item keeps the label as it was written', () => {
  const labels = ['Use\rsqlite', 'Use postgres', 'Use a\u{2028}file', 'Use a\u{2029}server']
  const out = applied(sentReply(decided(labels.map((label, k) => ({ label, recommended: k === 1 }))), 'Use sqlite'), { action: 'append', id: 1, text: 'It needs a file.' })
  expect(out.reply).toBe(`appended to #1 (its buttons are still [Use postgres (recommended)] [Use sqlite] [Use a file] [Use a server]. ${REASK})`)
  expect(LINE_BREAK.test(out.reply)).toBe(false)
  expect(out.store.items[0]?.options.map(option => option.label)).toEqual(labels)
  // A label an older release stored holds a line feed, which the input check now refuses.
  const stored = normalizeStore({
    items: [{ ...legacy, state: 'done-pending', answer: 'x', options: [{ label: 'Use a\r\nfile', description: '', recommended: false }, { label: 'Use postgres', description: '', recommended: true }] }],
    next: 2,
  })
  expect(applied(stored, { action: 'append', id: 1, text: 'It needs a file.' }).reply).toBe(`appended to #1 (its buttons are still [Use postgres (recommended)] [Use a file]. ${REASK})`)
})

// The decision the re-ask tests are set on: `Pick a db`, `Which store?`, and the options `Use sqlite` and `Use postgres`, neither recommended, so the pane's order is the filed one.
const DB_OPTIONS = [{ label: 'Use sqlite' }, { label: 'Use postgres' }]
const filedDb = (extra: Record<string, unknown> = {}): Store => applied(EMPTY, { action: 'add', title: 'Pick a db', detail: 'Which store?', options: DB_OPTIONS, ...extra }).store
// What a re-ask of it gives: a new title and a new detail, both differing from the filed ones.
const NEW_ASK = { title: 'Pick a store at scale', detail: 'Which store holds up at ten times the load?' }
// The buttons note the re-ask of a sent DB_OPTIONS decision ends its outcome with, when it leaves the buttons as they were.
const DB_NOTE = ` (its buttons are still [Use sqlite] [Use postgres]. ${REASK})`
// The same list with every item read, as the pane leaves it once the person has looked.
const readOf = (store: Store): Store => ({ ...store, items: store.items.map(it => ({ ...it, unread: false })) })

test('a re-ask, an update that changes the title and the detail, of a sent decision leaves it open and unread with no answer, an empty thread and window, one re-ask more and its filing time as it was, and reports it reopened', () => {
  const sent = sentReply(filedDb(), 'Use sqlite')
  const before = sent.items[0] as Item
  expect(before).toMatchObject({ state: 'done-pending', answer: 'Use sqlite', reasks: 0, createdAt: MAIN.now })
  const out = applied(sent, { action: 'update', id: 1, ...NEW_ASK }, { agent: null, now: 5000 })
  expect(out.store.items[0]).toMatchObject({
    ...NEW_ASK, state: 'open', unread: true, pressedAt: null, answer: null, replied: false, thread: [], windowTurns: [], windowChanged: false, reasks: 1, createdAt: before.createdAt,
  })
  expect(out.changed).toEqual({ id: 1, reopened: true, promoted: false })
  expect(out.reply).toBe(`updated #1${DB_NOTE}`)
  const withOptions = applied(sent, { action: 'update', id: 1, ...NEW_ASK, options: [{ label: 'Sharded' }, { label: 'Replicated' }] })
  expect(withOptions.reply).toBe('updated #1')
  expect(withOptions.store.items[0]).toMatchObject({ state: 'open', thread: [], reasks: 1 })
})

test('a re-ask of an open item that holds an exchange empties its thread and marks it unread, though the person had read it; an open item with no exchange is marked unread too', () => {
  const answered = changed(sentReply(filedDb(), 'Use sqlite'), { action: 'append', text: 'It needs a file.' }).store
  const read = readOf(answered)
  expect(read.items[0]).toMatchObject({ state: 'open', unread: false, reasks: 0, thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'It needs a file.' }] })
  const out = changed(read, { action: 'update', ...NEW_ASK })
  expect(out.store.items[0]).toMatchObject({ ...NEW_ASK, state: 'open', unread: true, thread: [], reasks: 1 })
  expect(out.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(changed(readOf(filedDb()), { action: 'update', ...NEW_ASK }).store.items[0]).toMatchObject({ state: 'open', unread: true, thread: [], reasks: 1 })
})

test('after a re-ask the next append adds a section to the brief and no turn, and the human\'s next reply, once sent and followed by an append, gives a thread of that reply and that append only', () => {
  const reasked = changed(sentReply(filedDb(), 'Use sqlite'), { action: 'update', ...NEW_ASK }).store
  const appended = changed(reasked, { action: 'append', text: 'Ten times the load, one writer.' })
  expect(appended.reply).toBe('appended to #1')
  expect(appended.store.items[0]).toMatchObject({ detail: `${NEW_ASK.detail}\n\nTen times the load, one writer.`, thread: [], reasks: 1 })
  const next = changed(sentReply(appended.store, 'Sharded'), { action: 'append', text: 'Sharded it is.' })
  expect(next.store.items[0]).toMatchObject({ state: 'open', thread: [{ speaker: 'human', words: 'Sharded' }, { speaker: 'agent', words: 'Sharded it is.' }], reasks: 1 })
})

test('a re-ask in a reply\'s undo window empties the thread and the window\'s agent turns and keeps the reply in the window: at the window\'s end the notice carries the reply and the item opens with it as its one turn; an undo press leaves it open with an empty thread', () => {
  const answered = changed(sentReply(filedDb(), 'Use sqlite'), { action: 'append', text: 'It needs a file.' }).store
  const waiting = readOf(changed(reply(answered, 1, 2000, 'What about scale?'), { action: 'append', text: 'Scale needs a server.' }).store)
  expect(waiting.items[0]).toMatchObject({
    state: 'done-waiting',
    pressedAt: 2000,
    unread: false,
    reasks: 0,
    thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'It needs a file.' }],
    windowTurns: [{ speaker: 'agent', words: 'Scale needs a server.' }],
  })
  const reasked = changed(waiting, { action: 'update', ...NEW_ASK })
  expect(reasked.changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(reasked.store.items[0]).toMatchObject({
    ...NEW_ASK, state: 'done-waiting', pressedAt: 2000, answer: 'What about scale?', replied: true, thread: [], windowTurns: [], windowChanged: true, unread: true, reasks: 1,
  })
  const ended = expire(reasked.store, 1, 2000)
  expect(doneNotice(ended.sent as Item)).toContain('The human replied on #1: What about scale?')
  expect(ended.reopened).toBe(true)
  expect(ended.store.items[0]).toMatchObject({
    ...NEW_ASK, state: 'open', unread: true, answer: null, thread: [{ speaker: 'human', words: 'What about scale?' }], windowTurns: [], windowChanged: false, reasks: 1,
  })
  const undone = press(reasked.store, 1, 3000, null)
  expect(undone.items[0]).toMatchObject({ ...NEW_ASK, state: 'open', answer: null, thread: [], windowTurns: [], windowChanged: false, unread: true, reasks: 1 })
  expect(expire(undone, 1, 2000).sent).toBe(null)
})

test('an agent append made in a reply\'s undo window after a re-ask waits in the window: at the window\'s end it follows the reply in the thread, and after an undo press it is a section of the brief', () => {
  const reasked = changed(reply(filedDb(), 1, 2000, 'What about scale?'), { action: 'update', ...NEW_ASK }).store
  const appended = changed(reasked, { action: 'append', text: 'Ten times the load.' })
  expect(appended.reply).toBe('appended to #1')
  expect(appended.store.items[0]).toMatchObject({ state: 'done-waiting', thread: [], windowTurns: [{ speaker: 'agent', words: 'Ten times the load.' }], reasks: 1 })
  expect(expire(appended.store, 1, 2000).store.items[0]).toMatchObject({
    state: 'open', thread: [{ speaker: 'human', words: 'What about scale?' }, { speaker: 'agent', words: 'Ten times the load.' }], windowTurns: [], reasks: 1,
  })
  expect(press(appended.store, 1, 3000, null).items[0]).toMatchObject({ state: 'open', thread: [], windowTurns: [], detail: `${NEW_ASK.detail}\n\nTen times the load.`, reasks: 1 })
})

test('after a sent reply, an update that changes only the title, only the detail, or a new title with the detail cleared or edited by spaces, or that gives the title and the detail as stored beside blocking, a note or new options, keeps the exchange and the re-ask count', () => {
  const sent = sentReply(filedDb(), 'Use sqlite')
  const stored = { title: 'Pick a db', detail: 'Which store?' }
  for (const raw of [
    { title: 'Pick a cache' },
    { detail: 'Which store for the cache?' },
    { ...stored, blocking: true },
    { ...stored, note: 'recheck' },
    { ...stored, options: [{ label: 'Sharded' }, { label: 'Replicated' }] },
    { title: 'Pick a cache', detail: '' },
    { title: 'Pick a cache', detail: ' Which store?  ' },
  ]) {
    const out = changed(sent, { action: 'update', ...raw })
    expect(out.store.items[0], JSON.stringify(raw)).toMatchObject({ state: 'open', unread: true, answer: null, thread: [{ speaker: 'human', words: 'Use sqlite' }], reasks: 0 })
    expect(out.changed, JSON.stringify(raw)).toEqual({ id: 1, reopened: true, promoted: false })
  }
})

test('a re-ask of an open blocking item reports it neither reopened nor promoted, the outcome that starts no push; one of a sent blocking item reports it reopened, the outcome that starts one', () => {
  const blocking = filedDb({ blocking: true })
  expect(changed(blocking, { action: 'update', ...NEW_ASK }).changed).toEqual({ id: 1, reopened: false, promoted: false })
  expect(changed(sentReply(blocking, 'Use sqlite'), { action: 'update', ...NEW_ASK }).changed).toEqual({ id: 1, reopened: true, promoted: false })
})

test('an item stored without a re-ask count normalizes to 0, a stored count is kept in every item state, and a value that is no whole number from 0 takes 0', () => {
  expect(normalizeItem(legacy)?.reasks).toBe(0)
  for (const state of ['open', 'done-waiting', 'done-pending']) expect([state, normalizeItem({ ...legacy, state, pressedAt: 7, reasks: 2 })?.reasks]).toEqual([state, 2])
  // A window with no press time is cancelled as the item loads, and the count is not part of what that undoes.
  expect(normalizeItem({ ...legacy, state: 'done-waiting', answer: 'Use sqlite', reasks: 2 })).toMatchObject({ state: 'open', reasks: 2 })
  for (const stored of ['2', -1, 1.5, null, undefined, NaN, Infinity, true, {}, []]) expect([stored, normalizeItem({ ...legacy, reasks: stored })?.reasks]).toEqual([stored, 0])
  expect(normalizeStore({ items: [{ ...legacy, reasks: 2 }, { ...legacy, id: 2 }], next: 3 }).items.map(it => it.reasks)).toEqual([2, 0])
})

test('an item as an add builds it, and as a re-ask leaves it, has the keys in the order normalizeItem gives, so the same item normalized reads as the same JSON text', () => {
  const made = added(EMPTY, 'Pick a db').added as Item
  expect(JSON.stringify(normalizeItem(made))).toBe(JSON.stringify(made))
  const reasked = changed(sentReply(filedDb(), 'Use sqlite'), { action: 'update', ...NEW_ASK }).store.items[0] as Item
  expect(JSON.stringify(normalizeItem(reasked))).toBe(JSON.stringify(reasked))
})

test('after a re-ask, list prints the item\'s header line and its option lines and no turn, so the archived answer is not in it', () => {
  const reasked = changed(sentReply(filedDb(), 'Use sqlite'), { action: 'update', ...NEW_ASK }).store
  expect(listText(reasked.items)).toBe('#1 non-blocking, open: Pick a store at scale - Which store holds up at ten times the load?\n  option: Use sqlite\n  option: Use postgres')
})

test('a to-do whose bare done press was sent shows the press as a turn until it is re-asked with a new title and a new detail, and then shows none, in its turns or in list', () => {
  const pressed = expire(press(added(EMPTY, 'Pick a db').store, 1, 1000, null), 1, 1000).store
  expect(turnsOf(pressed.items[0] as Item)).toEqual([{ speaker: 'human', words: 'pressed done' }])
  const reasked = changed(pressed, { action: 'update', title: 'Install the db', detail: 'Install postgres 16.' }).store
  expect(reasked.items[0]).toMatchObject({ state: 'open', thread: [], reasks: 1 })
  expect(turnsOf(reasked.items[0] as Item)).toEqual([])
  expect(listText(reasked.items)).toBe('#1 non-blocking, open: Install the db - Install postgres 16.')
})

// What the list's stamp is, and what counts as an update of it: an item's content, never the unread and posed marks, the term or the id counter.

const option = (label: string, description = ''): Item['options'][number] => ({ label, description, recommended: false })

test('two items have the same content when they match field by field, whatever order their keys came in, the unread and posed marks aside', () => {
  const item = withState(1, 'open')
  expect(sameItem(item, { ...item })).toBe(true)
  expect(sameItem(item, { ...item, unread: true })).toBe(true)
  expect(sameItem(item, { ...item, posed: true })).toBe(true)
  expect(sameItem({ ...item, unread: true }, { ...item, posed: true })).toBe(true)
  const { id, title, ...others } = item
  const reordered: Item = { ...others, title, id }
  expect(Object.keys(reordered)).not.toEqual(Object.keys(item))
  expect(sameItem(item, reordered)).toBe(true)
  expect(sameItem(reordered, item)).toBe(true)
})

test('every other field of an item is content: one that differs, at any depth, makes two items differ, and a nested value with its keys in another order does not', () => {
  const decision: Item = {
    ...withState(1, 'open'),
    options: [option('Go', 'now'), option('Stop')],
    thread: [{ speaker: 'agent', words: 'Why?' }],
    windowTurns: [{ speaker: 'human', words: 'yes' }],
  }
  const changes: Partial<Item>[] = [
    { id: 2 }, { title: 'Other' }, { detail: 'brief' }, { blocking: true }, { createdAt: 1 }, { state: 'done-pending' }, { pressedAt: 5 }, { note: 'n' }, { agent: 'sub' },
    { yesno: true }, { answer: 'yes' }, { replied: true }, { doneLabel: 'Go' }, { windowChanged: true }, { reasks: 1 },
    { options: [option('Go', 'later'), option('Stop')] }, { options: [option('Stop'), option('Go', 'now')] }, { options: [] },
    { thread: [{ speaker: 'agent', words: 'Why not?' }] }, { thread: [] }, { windowTurns: [{ speaker: 'human', words: 'no' }] },
  ]
  for (const change of changes) expect(sameItem(decision, { ...decision, ...change }), JSON.stringify(change)).toBe(false)
  const reorderedOption = { recommended: false, description: 'now', label: 'Go' }
  expect(sameItem(decision, { ...decision, options: [reorderedOption, option('Stop')] })).toBe(true)
  expect(sameItem(decision, { ...decision, thread: [{ words: 'Why?', speaker: 'agent' }] })).toBe(true)
})

test('two item lists have the same content when they are as long and their items pair off in order, each pair by the item rule', () => {
  const one = withState(1, 'open')
  const two = withState(2, 'open')
  expect(sameItems([], [])).toBe(true)
  expect(sameItems([one, two], [{ ...one, unread: true }, { ...two, posed: true }])).toBe(true)
  expect(sameItems([one, two], [two, one])).toBe(false)
  expect(sameItems([one], [one, two])).toBe(false)
  expect(sameItems([one, two], [one])).toBe(false)
  expect(sameItems([one, two], [one, { ...two, title: 'Other' }])).toBe(false)
})

test('a stored stamp is kept when it is a finite number, 0 included, and any other value reads as a list never stamped, with no key left behind', () => {
  expect(normalizeStore({ items: [], next: 2, stamp: 1_700_000_000_000 })).toStrictEqual({ items: [], next: 2, term: null, stamp: 1_700_000_000_000 })
  expect(normalizeStore({ items: [], next: 2, stamp: 0 })).toStrictEqual({ items: [], next: 2, term: null, stamp: 0 })
  for (const stored of ['1700', null, undefined, Number.NaN, Infinity, -Infinity, true, {}, [], [1]]) {
    expect(normalizeStore({ items: [], next: 2, stamp: stored }), String(stored)).toStrictEqual({ items: [], next: 2, term: null })
  }
  expect(normalizeStore({ items: [], next: 2 })).toStrictEqual({ items: [], next: 2, term: null })
  expect(normalizeStore(undefined)).toStrictEqual(EMPTY)
})

test('clearing the list unstamps it with the items and keeps the counter, and a carry of the counter keeps the stamp', () => {
  expect(clearAll({ items: [withState(1, 'open')], next: 3, term: 'owner', stamp: 99 })).toStrictEqual({ items: [], next: 3, term: null })
  expect(carryNext({ items: [], next: 3, term: null, stamp: 99 }, 7)).toStrictEqual({ items: [], next: 7, term: null, stamp: 99 })
  expect(carryNext(EMPTY, 7)).toStrictEqual({ items: [], next: 7, term: null })
})

test('a rebuilt list takes the later of the live and the replayed stamps, an absent one counting as none and 0 as a stamp, and carries none when neither has one', () => {
  const store = (stamp?: number): Store => ({ items: [], next: 1, term: null, ...(stamp === undefined ? {} : { stamp }) })
  expect(mergeRestored(store(900), store(500), []).stamp).toBe(900)
  expect(mergeRestored(store(500), store(900), []).stamp).toBe(900)
  expect(mergeRestored(store(), store(500), []).stamp).toBe(500)
  expect(mergeRestored(store(900), store(), []).stamp).toBe(900)
  expect(mergeRestored(store(0), store(), []).stamp).toBe(0)
  expect(mergeRestored(store(), store(0), []).stamp).toBe(0)
  expect(mergeRestored(store(), store(), [])).toStrictEqual(store())
})

test('the later of two stamps is the greater, an absent stamp is none, and a store takes a stamp or loses it without a key left behind', () => {
  expect(laterStamp(undefined, undefined)).toBeUndefined()
  expect(laterStamp(0, undefined)).toBe(0)
  expect(laterStamp(undefined, 0)).toBe(0)
  expect(laterStamp(3, 5)).toBe(5)
  expect(laterStamp(5, 3)).toBe(5)
  const stamped: Store = { items: [], next: 1, term: null, stamp: 4 }
  expect(withStamp(stamped, undefined)).toStrictEqual({ items: [], next: 1, term: null })
  expect(withStamp(stamped, 9)).toStrictEqual({ items: [], next: 1, term: null, stamp: 9 })
  expect(withStamp(EMPTY, 0)).toStrictEqual({ items: [], next: 1, term: null, stamp: 0 })
})
