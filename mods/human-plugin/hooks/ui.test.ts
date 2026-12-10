import { expect, test } from 'claude-code/testing'
import { displayColumns } from './columns'
import { act, listText, normalizeItem, parseInput } from './items'
import { answerOf, doneNotice, expire, press, reply, undo, type Form } from './done'
import { backlogTail, bandDraws, cutToColumns, foldCount, headerLines, rowLayout, wrapText } from './layout'
import { liveStamp, stampChange } from './stamp'
import { backlogPane, backlogRows, backlogStamps, band, claudeColumn, drawnStamps, pane, paneRows, ringKey, rowTexts, toolLine, type Handlers, type Table, type View } from './ui'
import { GLYPH, etaTail } from './todo'
import type { Item, Store, TodoItem, Turn } from '../types'

// A table whose constructors return their props, so a test reads the tree the drawing built.
type Node = { type: string; children?: unknown[]; wrap?: string; [k: string]: unknown }
const table = {
  Box: (p: Record<string, unknown>) => ({ type: 'Box', ...p }),
  Text: (p: Record<string, unknown>) => ({ type: 'Text', ...p }),
  Button: (p: Record<string, unknown>) => ({ type: 'Button', ...p }),
  Markdown: (p: Record<string, unknown>) => ({ type: 'Markdown', ...p }),
} as unknown as Table
// The same table with the `Input` a terminal or desktop surface has: the mobile table above has none.
const withInput = { ...table, Input: (p: Record<string, unknown>) => ({ type: 'Input', ...p }) } as unknown as Table
const handlers: Handlers = { pick: () => {}, done: () => {}, sendNow: () => {}, undo: () => {}, more: () => {}, reply: () => {}, copy: () => {}, backlog: () => {}, stamp: () => {} }
const submit = (field: Node | undefined, text: string): void => (field?.onSubmit as (value: string, e: unknown) => void)(text, {})
const view = (): View => ({ maxRows: 50, now: 0, windowMs: 5000 })

const texts = (node: unknown): string[] => {
  if (typeof node === 'string') return [node]
  if (typeof node !== 'object' || node === null) return []
  const n = node as Node
  return (n.children ?? []).flatMap(texts)
}
const nodes = (node: unknown, type: string): Node[] => {
  if (typeof node !== 'object' || node === null) return []
  const n = node as Node
  return [...(n.type === type ? [n] : []), ...(n.children ?? []).flatMap(c => nodes(c, type))]
}

// A detail over 200 characters, several sentences, ending in a marker the drawing must not cut.
const DETAIL = 'We compared two stores on the same data. Reads were slower on sqlite under load. Writes kept up on both. ' +
  'The tie-break is operations: the team already runs postgres. Recheck the numbers before the freeze. Last sentence.'
const item: Item = {
  id: 1,
  title: 'Pick a db',
  detail: DETAIL,
  blocking: true,
  createdAt: 0,
  state: 'open',
  pressedAt: null,
  note: 'still open',
  agent: null,
  unread: false,
  posed: false,
  options: [], answer: null, yesno: false, replied: false, doneLabel: null, thread: [], windowTurns: [], windowChanged: false, reasks: 0,
}
const store: Store = { items: [item], next: 2, term: null }

test('the pane draws the shown item alone: no other item\'s title or button, and its whole detail and controls', () => {
  const two: Store = { items: [item, { ...item, id: 2, title: 'Pick a cache', detail: 'Second brief.', blocking: false, note: null }], next: 3, term: null }
  const tree = pane(table, handlers, two, { ...view(), selected: 2 })
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['Second brief.'])
  expect(texts(tree).join('')).not.toContain('We compared')
  expect(JSON.stringify(tree)).not.toContain('Pick a db')
  expect(nodes(tree, 'Button').map(n => n.key)).toEqual(['done-2'])
})

test('the pane draws a brief\'s table as a list, and the stored detail keeps the table', () => {
  const detail = 'Pick one.\n\n| Store | Cost |\n|---|---|\n| sqlite | low |'
  const stored: Store = { items: [{ ...item, detail, note: null }], next: 2, term: null }
  const tree = pane(table, handlers, stored, { ...view(), selected: 1 })
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['Pick one.\n\n- **sqlite**: Cost: low'])
  expect(stored.items[0]?.detail).toBe(detail)
})

test('with nothing selected the pane shows the first item', () => {
  const tree = pane(table, handlers, store, { ...view(), selected: null })
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual([DETAIL])
})

test('a selection whose item is gone draws no other item: the pane is closing, and it shows nothing', () => {
  const three: Store = { items: [1, 3, 5].map(id => ({ ...item, id, title: `t${id}`, detail: `brief ${id}` })), next: 6, term: null }
  const gone = pane(table, handlers, three, { ...view(), selected: 2 })
  expect(nodes(gone, 'Markdown')).toEqual([])
  expect(nodes(gone, 'Button')).toEqual([])
})

test('an empty list draws the empty-state text', () => {
  expect(texts(pane(table, handlers, { items: [], next: 2, term: null }, { ...view(), selected: null })).join('')).toBe('Nothing to do for you.')
})
// A decision brief as the steering asks for it: the question on its first line, then sections.
const BRIEF = ['**Which store for the cache?**', '', '## Recommendation', 'Postgres.', '', '## Options', '- A: sqlite. Costs: slower reads under load.', '- B: postgres. Costs: one more service.'].join('\n')

test('the band shows no detail: a brief is read in the pane, which draws all of it', () => {
  const briefed: Store = { items: [{ ...item, detail: BRIEF, note: null }], next: 2, term: null }
  expect(texts(band(table, handlers, briefed, view())).join('')).not.toContain('Which store')
  expect(nodes(pane(table, handlers, briefed, view()), 'Markdown').map(n => n.text)).toEqual([BRIEF])
})

test('a waiting item shows a check and an undo countdown on its done control', () => {
  const waiting: Store = { items: [{ ...item, options: [], answer: null, state: 'done-waiting', pressedAt: 0 }], next: 2, term: null }
  const tree = band(table, handlers, waiting, { maxRows: 50, now: 2000, windowMs: 5000 })
  expect(texts(tree).join('')).toContain('✓')
  expect(nodes(tree, 'Button').some(b => b.label === '[↶ 3s]' && b.plain === true)).toBe(true)
})

test('the band\'s buttons are plain glyphs in brackets: a check to press done, and a row\'s title is plain', () => {
  const tree = band(table, handlers, { items: [store.items[0] as Item, { ...item, id: 2, blocking: false }], next: 3, term: null }, view())
  const buttons = nodes(tree, 'Button')
  const done = buttons.find(b => b.key === 'done-1')
  expect(done?.label).toBe('[✓]')
  expect(done?.plain).toBe(true)
  expect(buttons.find(b => b.key === 'title-1')?.plain).toBe(true)
})

test('a title and its done button are separated by a space, and the control does not shrink', () => {
  const tree = band(table, handlers, store, view())
  const row = nodes(tree, 'Box').find(n => (n.children as Node[]).some(k => k.key === 'title-1')) as Node
  const kids = row.children as Node[]
  const at = kids.findIndex(k => k.key === 'title-1')
  expect(kids[at + 1]).toMatchObject({ type: 'Box', flexShrink: 0 })
  expect((kids[at + 1]?.children as Node[])[0]).toEqual({ type: 'Text', children: [' '] })
  expect((kids[at + 1]?.children as Node[])[1]?.key).toBe('done-1')
})

test('the band row\'s id and control do not shrink, so a narrow row shrinks the title alone', () => {
  const tree = band(table, handlers, store, view())
  const row = nodes(tree, 'Box').find(n => n.key === 'item-1') as Node
  const kids = row.children as Node[]
  expect(kids[0]).toMatchObject({ type: 'Box', flexShrink: 0 })
  expect(texts(kids[0]).join('')).toContain('#1 ')
  const at = kids.findIndex(k => k.key === 'title-1')
  expect(kids[at]?.flexShrink).toBeUndefined()
  expect(kids[at + 1]).toMatchObject({ type: 'Box', flexShrink: 0 })
})

test('the fixed labels beside text that can wrap do not shrink: the header chip, an answer\'s marker, and an undo button', () => {
  const holder = (tree: unknown, key: string) => nodes(tree, 'Box').find(box => (box.children ?? []).some(c => (c as Node).key === key))
  const header = (band(table, handlers, store, view()) as Node).children?.[0] as Node
  expect(header.children?.[0]).toMatchObject({ type: 'Box', flexShrink: 0 })
  const decision: Item = { ...item, detail: '', options: [{ label: 'Use sqlite', description: '', recommended: false }] }
  const answerRow = nodes(pane(table, handlers, { items: [decision], next: 2, term: null }, { ...view(), selected: 1 }), 'Box').find(box => box.key === 'answer-row-1-0')
  expect((answerRow?.children as Node[])[0]).toMatchObject({ type: 'Box', flexShrink: 0 })
  const waiting = band(table, handlers, { items: [{ ...item, state: 'done-waiting', pressedAt: 0, options: [], answer: null }], next: 2, term: null }, { maxRows: 50, now: 2000, windowMs: 5000 })
  expect(holder(waiting, 'undo-1')).toMatchObject({ flexShrink: 0 })
  // The armed control's pressed button holds its label's width and never shrinks either.
  expect(holder(waiting, 'done-1')).toMatchObject({ width: 3, flexShrink: 0 })
})

const at = (id: number, blocking: boolean): Item => ({ ...item, id, blocking, detail: '', note: null, options: [], answer: null })

test('the summary row is a button that opens the pane on the first folded item, a blocking one first, and says what it folds', () => {
  const crowded: Store = { items: [1, 2, 3, 4, 5].map(id => at(id, true)).concat(at(6, false)), next: 7, term: null }
  const opened: number[] = []
  const press: Handlers = { ...handlers, more: id => void opened.push(id) }
  const tree = band(table, press, crowded, { maxRows: 4, now: 0, windowMs: 5000 })
  const more = nodes(tree, 'Button').find(b => b.key === 'band-more')
  expect(more).toMatchObject({ plain: true, label: '+3 blocking · +1 more […]' })
  expect(nodes(tree, 'Text').filter(n => texts(n).join('').includes('#')).length).toBe(2)
  const onPress = more?.onPress as () => void
  onPress()
  expect(opened).toEqual([3])
})

test('a summary of only non-blocking items opens the pane on the first folded one, and is dim', () => {
  const opened: number[] = []
  const press: Handlers = { ...handlers, more: id => void opened.push(id) }
  const tree = band(table, press, { items: [at(1, false), at(2, false), at(3, false)], next: 4, term: null }, { ...view(), maxRows: 3 })
  const more = nodes(tree, 'Button').find(b => b.key === 'band-more')
  expect(more).toMatchObject({ label: '+2 more […]', dimColor: true })
  const onPress = more?.onPress as () => void
  onPress()
  expect(opened).toEqual([2])
})

test('a summary holding a blocking item sits in a warning box; one of only non-blocking items sits in none', () => {
  const holderOfMore = (tree: unknown) => nodes(tree, 'Box').find(box => (box.children ?? []).some(c => (c as Node).key === 'band-more'))
  const blocked = band(table, handlers, { items: [at(1, true), at(2, true), at(3, false)], next: 4, term: null }, { ...view(), maxRows: 2 })
  expect(holderOfMore(blocked)?.backgroundColor).toBe('warning')
  const quiet = band(table, handlers, { items: [at(1, false), at(2, false), at(3, false)], next: 4, term: null }, { ...view(), maxRows: 3 })
  expect(holderOfMore(quiet)?.backgroundColor).toBeUndefined()
})

test('the header is the chip and the count only: it has no button, with items shown or folded', () => {
  const folded = band(table, handlers, { items: [at(1, true), at(2, false)], next: 3, term: null }, { ...view(), maxRows: 2 })
  expect(nodes((folded as Node).children?.[0], 'Button')).toEqual([])
  expect(buttonKeys(folded)).not.toContain('details')
  expect(buttonKeys(band(table, handlers, { items: [{ ...at(1, true), detail: 'One line.' }], next: 2, term: null }, view()))).not.toContain('details')
})

test('a title gets […] only for a decision with options, whose answers are in the pane alone; a to-do or a yes/no never does, even with a brief or a note', () => {
  const titleOf = (one: Item) => nodes(band(table, handlers, { items: [one], next: 2, term: null }, view()), 'Button').find(b => b.key === 'title-1')?.label
  expect(titleOf(at(1, true))).toBe('Pick a db')
  expect(titleOf({ ...at(1, true), detail: 'One line.' })).toBe('Pick a db')
  expect(titleOf({ ...at(1, true), note: 'still open' })).toBe('Pick a db')
  expect(titleOf({ ...at(1, true), yesno: true })).toBe('Pick a db')
  expect(titleOf({ ...at(1, true), yesno: true, detail: 'Ship it?' })).toBe('Pick a db')
  expect(titleOf({ ...at(1, true), options: [{ label: 'Use sqlite', description: '', recommended: false }, { label: 'Use postgres', description: '', recommended: true }] })).toBe('Pick a db […]')
})

const yesNo = (over: Partial<Item> = {}): Item => ({ ...at(1, true), yesno: true, ...over })

test('a yes/no row draws its yes and no marks after the title, plain', () => {
  const tree = band(table, handlers, { items: [yesNo()], next: 2, term: null }, view())
  expect(buttonKeys(tree)).toEqual(['title-1', 'yes-1', 'no-1'])
  const marks = nodes(tree, 'Button').filter(b => b.key === 'yes-1' || b.key === 'no-1')
  expect(marks.map(b => b.label)).toEqual(['[✓]', '[✗]'])
  expect(marks.every(b => b.plain === true)).toBe(true)
})

test('a yes/no row\'s marks answer yes and no, through the done handler', () => {
  const answers: (string | null)[] = []
  const press: Handlers = { ...handlers, done: (_id, answer) => void answers.push(answer) }
  const tree = band(table, press, { items: [yesNo()], next: 2, term: null }, view())
  const pressKey = (key: string) => (nodes(tree, 'Button').find(b => b.key === key)?.onPress as () => void)()
  pressKey('yes-1')
  pressKey('no-1')
  expect(answers).toEqual(['yes', 'no'])
})

test('a yes/no question\'s marks are plain and bare in the pane, as the band\'s are', () => {
  const shown = pane(table, handlers, { items: [yesNo({ detail: 'Brief.' })], next: 2, term: null }, { ...view(), selected: 1 })
  for (const key of ['yes-1', 'no-1']) {
    const mark = nodes(shown, 'Button').find(b => b.key === key)
    expect(mark).toMatchObject({ plain: true })
    expect(mark?.variant).toBeUndefined()
    expect(nodes(shown, 'Box').find(box => (box.children ?? []).some(c => c === mark))?.backgroundColor).toBeUndefined()
  }
  const bandTree = band(table, handlers, { items: [yesNo()], next: 2, term: null }, view())
  expect(nodes(bandTree, 'Box').find(box => (box.children ?? []).some(c => (c as Node).key === 'yes-1'))?.backgroundColor).toBeUndefined()
})

test('a yes/no answer pressed draws its answer and the undo countdown in place of both marks', () => {
  const waiting = yesNo({ state: 'done-waiting', pressedAt: 0, answer: 'no' })
  const tree = band(table, handlers, { items: [waiting], next: 2, term: null }, { maxRows: 50, now: 2000, windowMs: 5000 })
  expect(buttonKeys(tree)).toEqual(['title-1', 'no-1', 'undo-1'])
  expect(nodes(tree, 'Button').find(b => b.key === 'undo-1')?.label).toBe('[↶ 3s]')
  expect(texts(tree).join('')).toContain('[✗]')
  expect(texts(tree).join('')).not.toContain('[✓]')
})

test('a yes/no answer pressed yes draws a check in its undo window, and a no a cross', () => {
  const armed = (answer: string) => band(table, handlers, { items: [yesNo({ state: 'done-waiting', pressedAt: 0, answer })], next: 2, term: null }, { maxRows: 50, now: 2000, windowMs: 5000 })
  expect(texts(armed('yes')).join('')).toContain('[✓]')
  expect(texts(armed('yes')).join('')).not.toContain('✗')
  expect(texts(armed('no')).join('')).toContain('[✗]')
  expect(texts(armed('no')).join('')).not.toContain('✓')
  // A window the agent has added a turn to draws the pressed answer as it always did, the mark pressed and its answer, beside the undo button alone.
  const changed = (answer: string) =>
    band(table, handlers, { items: [yesNo({ state: 'done-waiting', pressedAt: 0, answer, windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })], next: 2, term: null }, { maxRows: 50, now: 2000, windowMs: 5000 })
  expect(texts(changed('yes')).join('')).toContain('✓ yes ')
  expect(texts(changed('no')).join('')).toContain('✗ no ')
  expect(buttonKeys(changed('no'))).toEqual(['title-1', 'undo-1'])
})

test('the header is a chip filled in warning while a blocking item is open, and in permission otherwise; the count is plain', () => {
  const chip = (tree: unknown) => nodes(tree, 'Text').find(n => texts(n).join('').includes('Human TODO'))
  const quiet = band(table, handlers, { items: [at(1, false)], next: 2, term: null }, view())
  expect(chip(quiet)?.backgroundColor).toBe('permission')
  expect(chip(quiet)?.color).toBe('inverseText')
  const blocked = band(table, handlers, { items: [at(1, false), at(2, true)], next: 3, term: null }, view())
  expect(chip(blocked)?.backgroundColor).toBe('warning')
  const count = nodes(blocked, 'Text').find(n => texts(n).join('').includes('2 open'))
  expect(count?.backgroundColor).toBeUndefined()
})

test('the chip reads Human TODO until the agent states a term, and the term then TODO once it does; a term the agent cleared reads Human TODO', () => {
  const chipText = (tree: unknown) => nodes(tree, 'Text').map(n => texts(n).join('')).find(text => text.includes('TODO'))
  expect(chipText(band(table, handlers, store, view()))).toBe(' Human TODO ')
  expect(chipText(band(table, handlers, { ...store, term: 'owner' }, view()))).toBe(' owner TODO ')
  expect(chipText(band(table, handlers, { ...store, term: 'Team lead' }, view()))).toBe(' Team lead TODO ')
  expect(chipText(band(table, handlers, { ...store, term: '' }, view()))).toBe(' Human TODO ')
})

test('the pane draws no term: an empty list still reads Nothing to do for you, and an item\'s pane shows none', () => {
  expect(texts(pane(table, handlers, { items: [], next: 2, term: 'owner' }, { ...view(), selected: null })).join('')).toBe('Nothing to do for you.')
  expect(JSON.stringify(pane(table, handlers, { ...store, term: 'owner' }, { ...view(), selected: 1 }))).not.toContain('owner')
})

test('the shown item draws no frame of its own inside the pane\'s', () => {
  const tree = pane(table, handlers, store, { ...view(), selected: 1 })
  expect(nodes(tree, 'Box').filter(n => n.borderStyle !== undefined)).toEqual([])
})

test('the detail draws its header, then its note, then the brief, and its controls last', () => {
  const tree = pane(table, handlers, store, view())
  const box = nodes(tree, 'Box').find(n => n.key === 'pane-1')
  const parts = (box?.children ?? []).map(c => {
    const n = c as Node
    if (n.type === 'Markdown') return 'markdown'
    if (nodes(n, 'Button').length > 0) return 'control'
    return texts(n).join('').startsWith('note:') ? 'note' : 'header'
  })
  expect(parts).toEqual(['header', 'note', 'markdown', 'control'])
})
const LONG_BRIEF = 'We compared two stores.\n\nReads were slower on sqlite under load.\n\nThe tie-break is operations.'
test('a call to the mod\'s tool draws one line: the action, the id, and for an add the title and whether it blocks', () => {
  expect(toolLine({ input: { action: 'add', title: 'Pick a db', detail: LONG_BRIEF, blocking: true }, output: 'added #3', isRunning: false, isErrored: false }))
    .toBe('human-plugin: added #3 Pick a db (blocking)')
  expect(toolLine({ input: { action: 'add', title: 'Note', detail: LONG_BRIEF }, output: 'added #4', isRunning: false, isErrored: false }))
    .toBe('human-plugin: added #4 Note')
  expect(toolLine({ input: { action: 'update', id: 3, note: 'recheck' }, output: 'updated #3', isRunning: false, isErrored: false }))
    .toBe('human-plugin: updated #3')
  expect(toolLine({ input: { action: 'remove', id: 2 }, output: 'removed #2', isRunning: false, isErrored: false }))
    .toBe('human-plugin: removed #2')
})

test('a term note in an add\'s or an update\'s reply is left out of the transcript row: each row reads as the same call without a term', () => {
  const row = (input: unknown, output: string) => toolLine({ input, output, isRunning: false, isErrored: false })
  const add = { action: 'add', title: 'Pick a db', blocking: true }
  expect(row(add, 'added #3 (term set to "owner")')).toBe('human-plugin: added #3 Pick a db (blocking)')
  expect(row(add, 'added #3')).toBe('human-plugin: added #3 Pick a db (blocking)')
  expect(row({ action: 'add', title: 'Pick (a) db' }, 'added #4 (term not used: only the main agent sets it)')).toBe('human-plugin: added #4 Pick (a) db')
  expect(row({ action: 'add', title: 'Sub ask', term: 'x'.repeat(21) }, 'added #5 (term not used: only the main agent sets it)')).toBe('human-plugin: added #5 Sub ask')
  expect(row({ action: 'update', id: 3, note: 'recheck', term: 'owner' }, 'updated #3 (term set to "owner")')).toBe('human-plugin: updated #3')
  expect(row({ action: 'update', id: 3, term: 'owner' }, 'no change to #3 (term cleared)')).toBe('human-plugin: no change to #3')
})

test('an append draws one line naming the item it grew', () => {
  expect(toolLine({ input: { action: 'append', id: 3, text: LONG_BRIEF }, output: 'appended to #3', isRunning: false, isErrored: false }))
    .toBe('human-plugin: appended to #3')
  expect(toolLine({ input: { action: 'append', id: 3, text: LONG_BRIEF }, output: undefined, isRunning: true, isErrored: false })).toBe('human-plugin: appending to #3…')
})

// A decision of these options whose reply is sent: the item as the agent finds it when the notice arrives.
const sentDecision = (options: Item['options']): Store => {
  const decision: Item = { ...item, detail: '', note: null, options }
  return expire(reply({ items: [decision], next: 2, term: null }, 1, 1000, 'Use sqlite'), 1, 1000).store
}
const TWO_OPTIONS: Item['options'] = [
  { label: 'Use sqlite', description: 'Simpler', recommended: false },
  { label: 'Use postgres', description: 'Shared', recommended: true },
]

test('an append or an update whose reply carries the buttons note draws the outcome alone, with a term note after the buttons note cut as well', () => {
  const sent = sentDecision(TWO_OPTIONS)
  const row = (input: unknown, output: string) => toolLine({ input, output, isRunning: false, isErrored: false })
  // The cut is the row's, whatever the note says: an append's outcome is what comes before the first ` (`, as an add's and an update's is.
  expect(row({ action: 'append', id: 3, text: LONG_BRIEF }, 'appended to #3 (any note)')).toBe('human-plugin: appended to #3')
  expect(row({ action: 'remove', id: 2 }, 'removed #2')).toBe('human-plugin: removed #2')
  const appended = act(sent, { action: 'append', id: 1, text: 'It needs a file.' }, { agent: null, now: 0 })
  if (!('store' in appended)) throw new Error(appended.deny)
  expect(appended.reply).toContain(' (its buttons are still [Use postgres (recommended)] [Use sqlite]. ')
  expect(row({ action: 'append', id: 1, text: 'It needs a file.' }, appended.reply)).toBe('human-plugin: appended to #1')
  const updated = act(sent, { action: 'update', id: 1, title: 'Pick a cache' }, { agent: null, now: 0 })
  if (!('store' in updated)) throw new Error(updated.deny)
  expect(updated.reply).toContain(' (its buttons are still [Use postgres (recommended)] [Use sqlite]. ')
  expect(row({ action: 'update', id: 1, title: 'Pick a cache' }, updated.reply)).toBe('human-plugin: updated #1')
  expect(row({ action: 'update', id: 1, title: 'Pick a cache', term: 'owner' }, `${updated.reply} (term set to "owner")`)).toBe('human-plugin: updated #1')
})

test('the buttons note names the buttons the pane draws for the same decision, in its order: a line break in a label is a space in the note, and the button keeps it', () => {
  const options: Item['options'] = [
    { label: 'Use sqlite', description: 'Simpler', recommended: false },
    { label: 'Use\rfiles', description: '', recommended: false },
    { label: 'Use postgres', description: 'Shared', recommended: true },
    { label: 'Use a server', description: '', recommended: false },
  ]
  const out = act(sentDecision(options), { action: 'append', id: 1, text: 'It needs a file.' }, { agent: null, now: 0 })
  if (!('store' in out)) throw new Error(out.deny)
  const drawn = nodes(pane(table, handlers, out.store, { ...view(), selected: 1 }), 'Button').filter(n => String(n.key).startsWith('answer-')).map(n => String(n.label))
  expect(drawn).toEqual(['[Use postgres (recommended)]', '[Use sqlite]', '[Use\rfiles]', '[Use a server]'])
  expect(out.reply.match(/\[[^\]]*\]/g)).toEqual(drawn.map(label => label.replace('\r', ' ')))
})

test('a list draws the number of items, and a list with none says so', () => {
  expect(toolLine({ input: { action: 'list' }, output: '#1 blocking, open: a\n#2 non-blocking, open: b', isRunning: false, isErrored: false }))
    .toBe('human-plugin: listed 2 open')
  expect(toolLine({ input: { action: 'list' }, output: 'no items', isRunning: false, isErrored: false })).toBe('human-plugin: listed 0 open')
})

test('a reply that reads like an item header does not raise the open count: a thread line is indented, so the count is of items', () => {
  const sent = expire(reply(store, 1, 1000, '#3 blocking, open: x'), 1, 1000).store
  const reopened = act(sent, { action: 'append', id: 1, text: 'It needs a file.' }, { agent: null, now: 0 })
  if (!('store' in reopened)) throw new Error(reopened.deny)
  const listed = listText(reopened.store.items)
  expect(listed).toContain('\n  you: #3 blocking, open: x\n')
  expect(toolLine({ input: { action: 'list' }, output: listed, isRunning: false, isErrored: false })).toBe('human-plugin: listed 1 open')
})

test('a reply whose later lines read as item headers behind a carriage return or a Unicode separator does not raise the open count', () => {
  const sent = expire(reply(store, 1, 1000, 'Use sqlite'), 1, 1000).store
  const reopened = act(sent, { action: 'append', id: 1, text: 'It needs a file.\r#3 blocking, open: x\u2028#4 non-blocking, open: y\u2029#5 blocking, open: z' }, { agent: null, now: 0 })
  if (!('store' in reopened)) throw new Error(reopened.deny)
  expect(toolLine({ input: { action: 'list' }, output: listText(reopened.store.items), isRunning: false, isErrored: false })).toBe('human-plugin: listed 1 open')
})

test('an option whose label or description reads as an item header behind a line break does not raise the open count: each later line of an option is indented', () => {
  const decision: Item = { ...item, options: [
    { label: 'Use sqlite\r#2 blocking, open: a', description: 'Simple.\n#3 blocking, open: b\r\n#4 non-blocking, open: c\u{2028}#5 blocking, open: d\u{2029}#6 blocking, open: e', recommended: false },
    { label: 'Use postgres #7 blocking, open: f', description: '', recommended: true },
  ] }
  const listed = listText([decision])
  for (const text of ['#2 blocking, open: a — Simple.', '#3 blocking, open: b', '#4 non-blocking, open: c', '#5 blocking, open: d', '#6 blocking, open: e']) {
    expect(listed).toContain(`\n  ${text}`)
  }
  expect(listed).toContain('\n  option: Use postgres #7 blocking, open: f (recommended)')
  expect(toolLine({ input: { action: 'list' }, output: listed, isRunning: false, isErrored: false })).toBe('human-plugin: listed 1 open')
})

test('an errored call draws its error text, and a running one draws what it is doing', () => {
  expect(toolLine({ input: { action: 'remove', id: 9 }, output: 'no item #9', isRunning: false, isErrored: true })).toBe('human-plugin: no item #9')
  expect(toolLine({ input: { action: 'add', title: 'Pick a db' }, output: undefined, isRunning: true, isErrored: false })).toBe('human-plugin: adding "Pick a db"…')
})

test('a title with a line break still draws as one line', () => {
  expect(toolLine({ input: { action: 'add', title: 'Two\nlines' }, output: 'added #5', isRunning: false, isErrored: false })).toBe('human-plugin: added #5 Two lines')
})

test('a decision\'s answers are the pane\'s buttons, recommended first and marked; no check button', () => {
  const decision: Item = { ...item, detail: '', options: [
    { label: 'Use sqlite', description: 'Simpler', recommended: false },
    { label: 'Use postgres', description: 'Shared', recommended: true },
  ] }
  const tree = pane(table, handlers, { items: [decision], next: 2, term: null }, { ...view(), selected: 1 })
  const labels = nodes(tree, 'Button').filter(n => String(n.key).startsWith('answer-')).map(n => n.label)
  expect(labels).toEqual(['[Use postgres (recommended)]', '[Use sqlite]'])
  expect(nodes(tree, 'Button').some(n => n.key === 'done-1')).toBe(false)
})

test('each answer is a keyed row: a ▸ in the inline-code colour, then a plain button labelled in brackets that lights in that colour and bold on hover', () => {
  const decision: Item = { ...item, detail: '', options: [
    { label: 'Use sqlite', description: '', recommended: false },
    { label: 'Use postgres', description: '', recommended: true },
  ] }
  const tree = pane(table, handlers, { items: [decision], next: 2, term: null }, { ...view(), selected: 1 })
  const rows = nodes(tree, 'Box').filter(box => String(box.key).startsWith('answer-row-'))
  expect(rows.length).toBe(2)
  for (const row of rows) {
    const kids = row.children as Node[]
    expect(kids[0]).toMatchObject({ type: 'Box', flexShrink: 0 })
    expect((kids[0]?.children as Node[])[0]).toEqual({ type: 'Text', color: 'suggestion', children: ['▸'] })
    expect((kids[0]?.children as Node[])[1]).toEqual({ type: 'Text', children: [' '] })
    expect(kids[1]).toMatchObject({ type: 'Button', plain: true, hover: { color: 'suggestion', bold: true } })
    expect(kids[1]?.variant).toBeUndefined()
    expect(String(kids[1]?.key).startsWith('answer-')).toBe(true)
  }
  expect(rows.map(row => (row.children as Node[])[1]?.label)).toEqual(['[Use postgres (recommended)]', '[Use sqlite]'])
})

test('no pane control sits in a background Box: the answers, the done and undo controls, and the marks', () => {
  const decision: Item = { ...item, detail: '', options: [{ label: 'Use sqlite', description: '', recommended: false }] }
  const trees = [
    pane(table, handlers, { items: [decision], next: 2, term: null }, { ...view(), selected: 1 }),
    pane(table, handlers, { items: [at(1, true)], next: 2, term: null }, view()),
    pane(table, handlers, { items: [{ ...at(1, true), state: 'done-waiting', pressedAt: 0 }], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 }),
    pane(table, handlers, { items: [yesNo({ detail: 'Brief.' })], next: 2, term: null }, { ...view(), selected: 1 }),
  ]
  for (const tree of trees) {
    expect(nodes(tree, 'Button').length).toBeGreaterThan(0)
    expect(nodes(tree, 'Box').filter(box => box.backgroundColor !== undefined && (box.children ?? []).some(c => (c as Node).type === 'Button'))).toEqual([])
  }
})

test('an answer draws its label only: no option description is in the pane', () => {
  const decision: Item = { ...item, detail: '', options: [
    { label: 'Use sqlite', description: 'Simpler to run', recommended: false },
    { label: 'Use postgres', description: 'Shared with the team', recommended: true },
  ] }
  const drawn = JSON.stringify(pane(table, handlers, { items: [decision], next: 2, term: null }, { ...view(), selected: 1 }))
  expect(drawn).not.toContain('Simpler to run')
  expect(drawn).not.toContain('Shared with the team')
})

test('a decision\'s answers are not in the band: answering means opening the item', () => {
  const decision: Item = { ...item, detail: '', options: [
    { label: 'Use sqlite', description: '', recommended: false },
    { label: 'Use postgres', description: '', recommended: true },
  ] }
  const tree = band(table, handlers, { items: [decision], next: 2, term: null }, view())
  expect(nodes(tree, 'Button').some(n => String(n.key).startsWith('answer-') || n.key === 'done-1')).toBe(false)
})

test('a plain item is a plain check in the pane, with or without a brief', () => {
  const plain: Item = { ...item, detail: '', options: [] }
  expect(nodes(pane(table, handlers, { items: [plain], next: 2, term: null }, { ...view(), selected: 1 }), 'Button').find(n => n.key === 'done-1')?.label).toBe('[✓]')
  expect(nodes(pane(table, handlers, { items: [item], next: 2, term: null }, { ...view(), selected: 1 }), 'Button').find(n => n.key === 'done-1')?.label).toBe('[✓]')
})

test('a labelled to-do\'s check reads its label, in the band and in the pane, and its press passes the label on', () => {
  const labelled: Item = { ...item, detail: '', doneLabel: 'Go with sqlite' }
  const calls: [number, string | null][] = []
  const h: Handlers = { ...handlers, done: (id, answer) => calls.push([id, answer]) }
  const bandButton = nodes(band(table, h, { items: [labelled], next: 2, term: null }, view()), 'Button').find(b => b.key === 'done-1')
  expect(bandButton?.label).toBe('[✓ Go with sqlite]')
  const paneButton = nodes(pane(table, h, { items: [labelled], next: 2, term: null }, { ...view(), selected: 1 }), 'Button').find(b => b.key === 'done-1')
  expect(paneButton?.label).toBe('[✓ Go with sqlite]')
  ;(bandButton?.onPress as () => void)()
  ;(paneButton?.onPress as () => void)()
  expect(calls).toEqual([[1, 'Go with sqlite'], [1, 'Go with sqlite']])
})

test('an item an older release stored draws a bare check: its done label normalizes to none', () => {
  const old = normalizeItem({ id: 1, title: 'Pick a db', detail: '', blocking: false, createdAt: 5, state: 'open' }) as Item
  const drawn = band(table, handlers, { items: [old], next: 2, term: null }, view())
  expect(nodes(drawn, 'Button').find(b => b.key === 'done-1')?.label).toBe('[✓]')
})

test('a bare to-do\'s press passes no label, so the notice is the bare one', () => {
  const calls: [number, string | null][] = []
  const h: Handlers = { ...handlers, done: (id, answer) => calls.push([id, answer]) }
  const button = nodes(band(table, h, { items: [{ ...item, detail: '' }], next: 2, term: null }, view()), 'Button').find(b => b.key === 'done-1')
  ;(button?.onPress as () => void)()
  expect(calls).toEqual([[1, null]])
})

test('a labelled to-do pressed draws its label beside the undo countdown, and a bare to-do draws no label', () => {
  const waiting: Item = { ...item, detail: '', doneLabel: 'Go with sqlite', state: 'done-waiting', pressedAt: 0, answer: 'Go with sqlite' }
  const tree = pane(table, handlers, { items: [waiting], next: 2, term: null }, { ...view(), selected: 1 })
  // The label is inside the armed control, the pressed button under the key the open control had, and the countdown is the undo button's: no text `✓ Go with sqlite ` stands in the row.
  const pressed = nodes(tree, 'Button').find(b => b.key === 'done-1')
  expect(texts(pressed).join('')).toBe('[✓ Go with sqlite]')
  expect(pressed?.label).toBeUndefined()
  expect(nodes(tree, 'Button').find(b => b.key === 'undo-1')?.label).toBe('[↶ 5s]')
  expect(JSON.stringify(tree)).not.toContain('✓ Go with sqlite ')
  const bare = JSON.stringify(band(table, handlers, { items: [{ ...item, detail: '' }], next: 2, term: null }, view()))
  expect(bare).toContain('[✓]')
  expect(bare).not.toContain('Go with sqlite')
})

test('an answer pressed in the pane keeps every option row, the chosen one green bold and the others dimmed, beside the countdown; the band\'s check is plain', () => {
  const options = [{ label: 'Use postgres', description: '', recommended: true }, { label: 'Use sqlite', description: '', recommended: false }]
  const waiting: Item = { ...item, detail: '', state: 'done-waiting', pressedAt: 0, answer: 'Use postgres', options }
  const tree = pane(table, handlers, { items: [waiting], next: 2, term: null }, { ...view(), selected: 1 })
  // Both rows are drawn where they were: the chosen one's pointer is a check, and its button, under its open key, holds one green bold text; the other option is a dim button with no hover.
  const rows = nodes(tree, 'Box').filter(box => String(box.key).startsWith('answer-row-'))
  expect(rows.map(row => shown(row))).toEqual(['✓ [Use postgres (recommended)]', '▸ [Use sqlite]'])
  const [chosen, other] = nodes(tree, 'Button').filter(b => String(b.key).startsWith('answer-'))
  expect(chosen).toMatchObject({ key: 'answer-1-0', plain: true, children: [{ type: 'Text', color: 'green', bold: true }] })
  expect(chosen?.label).toBeUndefined()
  expect(other).toMatchObject({ key: 'answer-1-1', plain: true, dimColor: true, label: '[Use sqlite]' })
  expect(other?.hover).toBeUndefined()
  expect(nodes(tree, 'Button').find(b => b.key === 'undo-1')?.label).toBe('[↶ 5s]')
  expect(JSON.stringify(tree)).not.toContain('✓ Use postgres ')
  // The band has no answer row for a decision: it draws the pressed check and the undo button alone.
  const inBand = band(table, handlers, { items: [waiting], next: 2, term: null }, view())
  expect(nodes(inBand, 'Button').map(b => b.key)).toEqual(['title-1', 'undo-1'])
  expect(texts(inBand).join('')).toContain('✓ Use postgres ')
})

// The band's buttons in the order the focus ring walks them.
const buttonKeys = (tree: unknown): string[] => nodes(tree, 'Button').map(b => String(b.key))

test('an item whose undo window has ended keeps the keys its armed row drew, so the window ending moves no other button in the focus ring', () => {
  const buttons = (state: Item['state'], over: Partial<Item> = {}): string[] => {
    const one: Item = { ...at(1, true), ...over, state, pressedAt: state === 'done-waiting' ? 0 : null }
    return buttonKeys(band(table, handlers, { items: [one, at(2, true)], next: 3, term: null }, view()))
  }
  // The armed row of a to-do is its button under the open key and its undo button under a key of its own, and the sent row keeps both.
  expect(buttons('done-waiting')).toEqual(['title-1', 'done-1', 'undo-1', 'title-2', 'done-2'])
  expect(buttons('done-pending')).toEqual(buttons('done-waiting'))
  // A yes/no's armed row has the mark pressed, and the sent row the same: the other mark's key goes at the press, as the open row's second mark does.
  for (const answer of ['yes', 'no']) {
    expect(buttons('done-waiting', { yesno: true, answer })).toEqual(['title-1', `${answer}-1`, 'undo-1', 'title-2', 'done-2'])
    expect(buttons('done-pending', { yesno: true, answer })).toEqual(buttons('done-waiting', { yesno: true, answer }))
  }
  // A row that is not armed (a reply, a window the agent changed) draws the undo alone while the window runs and keeps it when it ends; the sent row adds the mark's key before it.
  expect(buttons('done-waiting', { answer: 'Use sqlite', replied: true })).toEqual(['title-1', 'undo-1', 'title-2', 'done-2'])
  expect(buttons('done-pending', { answer: 'Use sqlite', replied: true })).toEqual(['title-1', 'done-1', 'undo-1', 'title-2', 'done-2'])
})

test('the pane asks for the shown item alone: a short item is its header, control, reply field and detail line', () => {
  const short = { ...at(1, true), detail: 'One line.', note: null }
  expect(paneRows(short)).toBe(4)
})

test('the pane\'s rows grow with the shown brief\'s lines and its note, and not with the other items', () => {
  const long = { ...at(2, false), detail: LONG_BRIEF, note: 'still open' }
  const short = { ...at(1, true), detail: 'One line.', note: null }
  expect(paneRows(long)).toBe(1 + 1 + 1 + 1 + 5)
  expect(paneRows(short)).toBe(1 + 1 + 1 + 1)
})

test('a one-item list with no detail asks for the bare item, and no shown item asks for one row', () => {
  const bare = { ...at(1, true), detail: '', note: null }
  expect(paneRows(bare)).toBe(3)
  // A bare press's window asks the same rows: the armed drawing draws no 'pressed done' turn, and its undo button takes the row of the reply field.
  expect(paneRows({ ...bare, state: 'done-waiting', pressedAt: 0 })).toBe(3)
  expect(paneRows(undefined)).toBe(1)
})

test('a whitespace-only brief is no brief: the title is bare, the pane asks for no brief row and draws no markdown', () => {
  const blank = { ...at(1, true), detail: '  \n ', note: null }
  const titleOf = nodes(band(table, handlers, { items: [blank], next: 2, term: null }, view()), 'Button').find(b => b.key === 'title-1')?.label
  expect(titleOf).toBe('Pick a db')
  expect(paneRows(blank)).toBe(3)
  expect(nodes(pane(table, handlers, { items: [blank], next: 2, term: null }, view()), 'Markdown')).toEqual([])
})

test('the done button draws its label as written in the pane: plain, so the terminal adds no brackets of its own', () => {
  const done = nodes(pane(table, handlers, { items: [at(1, true)], next: 2, term: null }, view()), 'Button').find(b => b.key === 'done-1')
  expect(done).toMatchObject({ plain: true, label: '[✓]' })
  expect(done?.variant).toBeUndefined()
})

test('the undo button in the pane is plain too: its countdown reads [↶ 3s] as written', () => {
  const waiting: Item = { ...at(1, true), state: 'done-waiting', pressedAt: 0 }
  const undoButton = nodes(pane(table, handlers, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 }), 'Button').find(b => b.key === 'undo-1')
  expect(undoButton).toMatchObject({ plain: true, label: '[↶ 3s]' })
  expect(undoButton?.variant).toBeUndefined()
})

// The box that holds the item's button under `key` (its done button by default), the one that carries the button's background.
const holderOf = (tree: unknown, key = 'done-1'): Node | undefined => nodes(tree, 'Box').find(box => (box.children ?? []).some(c => (c as Node).key === key))

test('the pane\'s done buttons sit bare, as the band\'s do', () => {
  const one = { items: [at(1, true)], next: 2, term: null }
  expect(holderOf(pane(table, handlers, one, view()))?.backgroundColor).toBeUndefined()
  expect(holderOf(band(table, handlers, one, view()))?.backgroundColor).toBeUndefined()
  const waiting: Item = { ...at(1, true), state: 'done-waiting', pressedAt: 0 }
  const waitingPane = pane(table, handlers, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })
  expect(holderOf(waitingPane, 'undo-1')).toBeDefined()
  expect(holderOf(waitingPane, 'undo-1')?.backgroundColor).toBeUndefined()
  expect(holderOf(band(table, handlers, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 }), 'done-1')?.backgroundColor).toBeUndefined()
})

test('a list reply counts its items, not its lines: two items with multi-line details are listed 2 open', () => {
  const reply = '#1 blocking, open: Pick a db - Which store?\n\nMore context.\n#2 non-blocking, open: Cache - one\ntwo\nthree'
  expect(toolLine({ input: { action: 'list' }, output: reply, isRunning: false, isErrored: false })).toBe('human-plugin: listed 2 open')
})

test('the pane asks for the rows the item draws, and the row a heading adds', () => {
  const briefed = { ...at(1, true), detail: '# Brief\n\nOne.\nTwo.', note: null }
  // The header (1), control (1), reply field (1), then four detail lines and the heading's extra row.
  expect(paneRows(briefed)).toBe(1 + 1 + 1 + 4 + 1)
})

test('the pane draws a one-line reply field after an open item\'s controls, keyed by the item', () => {
  const tree = pane(withInput, handlers, store, view())
  // No `value`: a redraw that set one would wipe the text the person is typing.
  expect(nodes(tree, 'Input').map(f => [f.key, f.placeholder, f.submitLabel, f.value])).toEqual([['reply-1', 'Reply…', 'send', undefined]])
  expect(((tree as Node).children as Node[]).at(-1)?.type).toBe('Input')
  expect(nodes(tree, 'Input')[0]?.autoFocus).toBeUndefined()
})

test('no reply field for an item whose press is in its undo window, or sent', () => {
  const waiting = { items: [{ ...item, state: 'done-waiting' as const, pressedAt: 0 }], next: 2, term: null }
  const sent = { items: [{ ...item, state: 'done-pending' as const }], next: 2, term: null }
  expect(nodes(pane(withInput, handlers, waiting, view()), 'Input')).toEqual([])
  expect(nodes(pane(withInput, handlers, sent, view()), 'Input')).toEqual([])
})

test('the band draws no reply field, on any surface', () => {
  expect(nodes(band(withInput, handlers, store, view()), 'Input')).toEqual([])
})

test('a surface whose table has no Input (mobile) draws the pane without a field, and keeps its controls', () => {
  const tree = pane(table, handlers, store, view())
  expect(nodes(tree, 'Input')).toEqual([])
  expect(nodes(tree, 'Button').map(b => b.key)).toEqual(['done-1'])
})

test('a reply submitted is trimmed and handed to reply; an empty or blank one is not', () => {
  const sent: [number, string][] = []
  const h: Handlers = { ...handlers, reply: (id, text) => sent.push([id, text]) }
  const field = nodes(pane(withInput, h, store, view()), 'Input')[0]
  submit(field, '  Use sqlite  ')
  submit(field, '')
  submit(field, ' \t ')
  expect(sent).toEqual([[1, 'Use sqlite']])
})

test('a reply of only U+00A0 is not sent: the field trims as JavaScript does, so U+00A0 around a reply is trimmed and alone is nothing', () => {
  const nbsp = String.fromCharCode(0xa0)
  const sent: [number, string][] = []
  const h: Handlers = { ...handlers, reply: (id, text) => sent.push([id, text]) }
  const field = nodes(pane(withInput, h, store, view()), 'Input')[0]
  submit(field, nbsp)
  expect(sent).toEqual([])
  submit(field, `${nbsp}Use sqlite${nbsp}`)
  expect(sent).toEqual([[1, 'Use sqlite']])
})

// The form a control of the pane answers with, by the control's own kind or place: a decision's answer by its place in the pane's order, a yes or a
// no by its kind, and a to-do's check as done, whose answer is its label or none.
const formOf = (key: string): Form => {
  if (key.startsWith('answer-')) return { kind: 'option', n: Number(key.split('-')[2]) + 1 }
  if (key.startsWith('yes-')) return { kind: 'yes' }
  if (key.startsWith('no-')) return { kind: 'no' }
  return { kind: 'done' }
}

// The form resolves on the store as the press leaves it, and once each window has ended both give the same item and the same notice.
const sameAsPress = (store: Store, form: Form, pressed: Store): void => {
  const resolved = answerOf(store, '1', form, 1000)
  expect(resolved.outcome.kind).toBe('applied')
  expect(expire(resolved.store, 1, 1000)).toEqual(expire(pressed, 1, 1000))
  expect(doneNotice(expire(resolved.store, 1, 1000).sent as Item)).toBe(doneNotice(expire(pressed, 1, 1000).sent as Item))
}

test('each answer the pane\'s controls send is a form the resolver applies, and gives the notice its press gives, for every kind of item', () => {
  const options = [
    { label: 'Use sqlite', description: '', recommended: false },
    { label: 'Use postgres', description: '', recommended: false },
    { label: 'Use mysql', description: '', recommended: true },
  ]
  for (const kind of [{ detail: '' }, { detail: '', doneLabel: 'Ship it' }, { detail: '', yesno: true }, { detail: '', options }] as Partial<Item>[]) {
    const store0: Store = { items: [{ ...item, ...kind }], next: 2, term: null }
    // The pane drawn afresh, its handlers recording what each control sends.
    const drawn = (sent: [number, string | null][], replies: [number, string][]) =>
      pane(withInput, { ...handlers, done: (id, answer) => void sent.push([id, answer]), reply: (id, text) => void replies.push([id, text]) }, store0, {
        ...view(),
        selected: 1,
      })
    const keys = nodes(drawn([], []), 'Button')
      .map(b => String(b.key))
      .filter(key => /^(answer-1-\d+|done-1|yes-1|no-1)$/.test(key))
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      const sent: [number, string | null][] = []
      const tree = drawn(sent, [])
      ;(nodes(tree, 'Button').find(b => b.key === key)?.onPress as () => void)()
      expect(sent.length).toBe(1)
      sameAsPress(store0, formOf(key), press(store0, 1, 1000, sent[0]?.[1] ?? null))
    }
    const replies: [number, string][] = []
    submit(nodes(drawn([], replies), 'Input')[0], '  Use sqlite  ')
    expect(replies).toEqual([[1, 'Use sqlite']])
    sameAsPress(store0, { kind: 'reply', text: 'Use sqlite' }, reply(store0, 1, 1000, 'Use sqlite'))
  }
})

test('a reply in its unchanged undo window dims the item\'s answers and draws send now, the undo countdown and its text as a check, not a cross, even on a yes or no', () => {
  const replied = { ...yesNo(), state: 'done-waiting' as const, pressedAt: 0, answer: 'no', replied: true }
  const tree = pane(table, handlers, { items: [replied], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })
  // The reply's text is a check whatever it says: the marks the buttons carry are labels, and the texts drawn hold no cross.
  expect(texts(tree).join('')).toContain('✓ replied: no')
  expect(texts(tree).join('')).not.toContain('✗')
  // The yes/no's own marks stay where they were, dim; then send now, which holds its label as a text, and the undo countdown.
  expect(nodes(tree, 'Button').map(b => [b.key, b.label, b.dimColor])).toEqual([
    ['yes-1', '[✓]', true],
    ['no-1', '[✗]', true],
    ['send-1', undefined, undefined],
    ['undo-1', '[↶ 3s]', undefined],
  ])
})

test('the band\'s reply check names no reply text: a 200-character reply draws ✓ replied alone, and the pane draws it whole', () => {
  const long = 'Use the staging cache, not production, because ' + 'x'.repeat(150)
  const replied = { ...item, state: 'done-waiting' as const, pressedAt: 0, answer: long, replied: true }
  const bandTree = band(table, handlers, { items: [replied], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })
  expect(texts(bandTree).join('')).toContain('✓ replied')
  expect(texts(bandTree).join('')).not.toContain('Use the staging cache')
  const paneTree = pane(table, handlers, { items: [replied], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })
  expect(texts(paneTree).join('')).toContain(long)
})

test('the undo button of a running window calls the undo handler', () => {
  const undone: number[] = []
  const answered: [number, string | null][] = []
  const h: Handlers = { ...handlers, undo: id => void undone.push(id), done: (id, answer) => void answered.push([id, answer]) }
  const waiting = { ...item, state: 'done-waiting' as const, pressedAt: 0, answer: 'Use sqlite' }
  const tree = pane(table, h, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })
  ;(nodes(tree, 'Button').find(b => b.key === 'undo-1')?.onPress as () => void)()
  expect(undone).toEqual([1])
  expect(answered).toEqual([])
})

test('the header counts the open items, and the sent ones by their own count: an item in its undo window is in neither', () => {
  const waiting = { ...at(2, false), state: 'done-waiting' as const, pressedAt: 0, answer: null }
  const sent = { ...at(3, false), state: 'done-pending' as const }
  const tree = band(table, handlers, { items: [at(1, false), waiting, sent], next: 4, term: null }, { ...view(), now: 1000 })
  const count = nodes(tree, 'Text').find(n => /\d+ open/.test(texts(n).join('')))
  expect(texts(count).join('')).toBe(' 1 open, 1 sent ')
})

test('the header is amber only while a blocking item is open: one already sent or in its undo window does not make the chip warning', () => {
  const chip = (tree: unknown) => nodes(tree, 'Text').find(n => texts(n).join('').includes('Human TODO'))
  const sent = band(table, handlers, { items: [{ ...at(1, true), state: 'done-pending' as const }], next: 2, term: null }, view())
  expect(chip(sent)?.backgroundColor).toBe('permission')
  const waiting = band(table, handlers, { items: [{ ...at(1, true), state: 'done-waiting' as const, pressedAt: 0, answer: null }], next: 2, term: null }, { ...view(), now: 1000 })
  expect(chip(waiting)?.backgroundColor).toBe('permission')
})

test('a list counts the open items only: a sent or waiting item is listed, but is not counted', () => {
  const reply = '#1 blocking, open: Pick a db\n#2 non-blocking, done-pending: Cache\n#3 non-blocking, done-waiting: Ship'
  expect(toolLine({ input: { action: 'list' }, output: reply, isRunning: false, isErrored: false })).toBe('human-plugin: listed 1 open')
})

test('each fenced block in a brief has a copy button after it that copies the block\'s lines alone, on the pressing surface', () => {
  const copied: [string, unknown][] = []
  const h: Handlers = { ...handlers, copy: (text, surface) => void copied.push([text, surface]) }
  const brief = 'Run this:\n\n```sh\nls -la\ncd /tmp\n```\n\nThen this:\n\n```\nmake test\n```\n\nDone.'
  const tree = pane(table, h, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['Run this:', '```sh\nls -la\ncd /tmp\n```', 'Then this:', '```\nmake test\n```', 'Done.'])
  const copies = nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))
  expect(copies.map(b => [b.key, b.label, b.plain])).toEqual([['copy-1-1', '[copy]', true], ['copy-1-3', '[copy]', true]])
  for (const b of copies) (b.onPress as (press: { surface: string }) => void)({ surface: 'terminal' })
  expect(copied).toEqual([['ls -la\ncd /tmp', 'terminal'], ['make test', 'terminal']])
})

test('the pane asks for a row more for each copy button', () => {
  const plain = { ...item, detail: 'One.\nTwo.\nThree.', note: null }
  const coded = { ...item, detail: 'One.\n```\nTwo.\n```', note: null }
  expect(paneRows(coded)).toBe(paneRows({ ...plain, detail: 'One.\nTwo.\nThree.\nFour.' }) + 1)
})

// Six turns: the two oldest are folded, the last four whole.
const SIX: Turn[] = [
  { speaker: 'human', words: 'Use sqlite' },
  { speaker: 'agent', words: 'Noted.' },
  { speaker: 'human', words: 'And the cache?' },
  { speaker: 'agent', words: 'Redis.' },
  { speaker: 'human', words: 'Fine.' },
  { speaker: 'agent', words: 'Done with that.' },
]

test('an item with six turns draws its two older turns as one dim line each, then the last four whole, then its controls and reply field', () => {
  const tree = pane(withInput, handlers, { items: [{ ...item, detail: '', note: null, thread: SIX }], next: 2, term: null }, view())
  const kids = (tree as Node).children as Node[]
  expect(kids.slice(1).map(k => k.key ?? k.type)).toEqual(['turn-1-0', 'turn-1-1', 'turn-1-2', 'turn-1-3', 'turn-1-4', 'turn-1-5', 'done-1', 'reply-1'])
  expect(kids.slice(1, 3).map(k => [texts(k).join(''), nodes(k, 'Text')[0]?.dimColor, nodes(k, 'Text')[0]?.wrap])).toEqual([['you: Use sqlite', true, 'truncate-end'], ['agent: Noted.', true, 'truncate-end']])
  expect(kids.slice(3, 7).map(k => [texts(k).join(''), nodes(k, 'Markdown').map(m => m.text)])).toEqual([['you: And the cache?', []], ['agent:', ['Redis.']], ['you: Fine.', []], ['agent:', ['Done with that.']]])
})

test('a sent reply is drawn as the newest turn, just above its ✓ sent', () => {
  const sent: Item = { ...item, detail: '', note: null, state: 'done-pending', answer: 'Use sqlite', replied: true, thread: [{ speaker: 'agent', words: 'Which store?' }] }
  const tree = pane(withInput, handlers, { items: [sent], next: 2, term: null }, view())
  const kids = (tree as Node).children as Node[]
  // The sent mark is one control row of two inert buttons, the check under the key the reply's pressed control stood on and `sent` under the undo's.
  expect(kids.slice(-2).map(k => k.key ?? k.type)).toEqual(['turn-1-1', 'Box'])
  expect(texts(kids.at(-2)).join('')).toBe('you: Use sqlite')
  expect(nodes(kids.at(-1), 'Button').map(b => [b.key, b.label, b.dimColor])).toEqual([['done-1', '✓', true], ['undo-1', 'sent', true]])
  expect(shown(kids.at(-1))).toBe('✓ sent')
})

test('a reply in its undo window is drawn as the newest turn above its controls, with the agent turn it took after it', () => {
  const waiting: Item = { ...item, detail: '', note: null, state: 'done-waiting', pressedAt: 0, answer: 'Use sqlite', replied: true, windowTurns: [{ speaker: 'agent', words: 'Noted.' }] }
  const kids = (pane(withInput, handlers, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 }) as Node).children as Node[]
  expect(kids.length).toBe(4)
  expect(texts(kids[1]).join('')).toBe('you: Use sqlite')
  expect(nodes(kids[2], 'Markdown').map(m => m.text)).toEqual(['Noted.'])
  expect(nodes(kids[3], 'Button').map(b => b.key)).toEqual(['undo-1'])
})

test('an agent turn with fenced blocks is drawn as a brief: a copy button under each block copies exactly its lines', () => {
  const copied: [string, unknown][] = []
  const h: Handlers = { ...handlers, copy: (text, surface) => void copied.push([text, surface]) }
  const turn: Turn = { speaker: 'agent', words: 'Run this:\n\n```sh\nls -la\ncd /tmp\n```\n\nThen this:\n\n```\nmake test\n```' }
  const tree = pane(table, h, { items: [{ ...item, detail: '', note: null, thread: [turn] }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['Run this:', '```sh\nls -la\ncd /tmp\n```', 'Then this:', '```\nmake test\n```'])
  const copies = nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))
  expect(copies.map(b => [b.key, b.label])).toEqual([['copy-turn-1-0-1', '[copy]'], ['copy-turn-1-0-3', '[copy]']])
  for (const b of copies) (b.onPress as (press: { surface: string }) => void)({ surface: 'terminal' })
  expect(copied).toEqual([['ls -la\ncd /tmp', 'terminal'], ['make test', 'terminal']])
})

// A Markdown text that opens with a fence (up to three columns in, as a block in a list item is cut) is drawn as code.
const FENCE = /^ {0,3}(`{3,}|~{3,})/

// The rows a drawn tree takes, counted from the tree as the surface lays it out: a column stacks its children and a row is as tall as its
// tallest; a text is a row a line; a Markdown block a row a line and one more under each heading, but a fenced block is code and has none;
// a button or a field is one row.
const drawnRows = (node: unknown): number => {
  const n = node as Node
  if (n.type === 'Text') return texts(n).join('').split('\n').length
  if (n.type === 'Markdown') {
    const text = String(n.text)
    const headings = FENCE.test(text) ? 0 : text.split('\n').filter(line => /^#{1,6}\s/.test(line)).length
    return text.split('\n').length + headings
  }
  if (n.type === 'Button' || n.type === 'Input') return 1
  const rows = (n.children ?? []).map(drawnRows)
  return n.flexDirection === 'column' ? rows.reduce((sum, r) => sum + r, 0) : Math.max(0, ...rows)
}

test('the pane\'s row request for an item with a thread equals the rows its drawn output takes, for text that does not wrap', () => {
  const thread: Turn[] = [
    { speaker: 'human', words: 'Use sqlite' },
    { speaker: 'agent', words: 'Noted.' },
    { speaker: 'human', words: 'Both.\nStill open?' },
    { speaker: 'agent', words: '# Plan\n\nRun this:\n\n```sh\nls -la\n# not a heading\n```\n\n| Store | Cost |\n|---|---|\n| sqlite | low |' },
    { speaker: 'human', words: 'Fine.' },
    { speaker: 'agent', words: 'Done.\n\nThanks.' },
  ]
  const one: Item = { ...item, detail: 'Brief.\n\nMore.', note: 'still open\nsecond line', thread }
  const decision: Item['options'] = [{ label: 'Postgres', description: '', recommended: true }, { label: 'sqlite', description: '', recommended: false }]
  const drawn = (shown: Item): number => drawnRows(pane(withInput, handlers, { items: [shown], next: 2, term: null }, view()))
  expect(paneRows(one)).toBe(drawn(one))
  expect(paneRows({ ...one, options: decision })).toBe(drawn({ ...one, options: decision }))
  const sent: Item = { ...one, options: decision, state: 'done-pending', answer: 'Postgres' }
  expect(paneRows(sent)).toBe(drawn(sent))
  const waiting: Item = { ...one, options: [], state: 'done-waiting', pressedAt: 0, answer: 'Postgres', replied: true, windowTurns: [{ speaker: 'agent', words: 'Also this.' }] }
  expect(paneRows(waiting)).toBe(drawn(waiting))
})

test('the pane\'s row request equals the drawn rows for fenced blocks in list items, in the brief and in a thread turn', () => {
  const nested = '# Options\n\n- a\n  - b\n    ```sh\n    # not a heading\n    ls\n    ```\n  - c\n\n1. step\n   ~~~\n   make\n   ~~~\n\nAfter.'
  const withTurn: Item = { ...item, detail: nested, note: null, thread: [{ speaker: 'human', words: 'Ok' }, { speaker: 'agent', words: nested }] }
  const drawn = (shown: Item): number => drawnRows(pane(withInput, handlers, { items: [shown], next: 2, term: null }, view()))
  expect(paneRows(withTurn)).toBe(drawn(withTurn))
  expect(paneRows({ ...withTurn, thread: [] })).toBe(drawn({ ...withTurn, thread: [] }))
})

test('the pane asks for the rows a reply in its undo window draws: its header, the reply as a turn, the agent turn it took, and the undo button', () => {
  const waiting: Item = { ...at(1, true), state: 'done-waiting', pressedAt: 0, answer: 'Use sqlite', replied: true, windowTurns: [{ speaker: 'agent', words: 'Noted.' }] }
  expect(paneRows(waiting)).toBe(1 + 1 + 2 + 1)
  expect(paneRows(waiting)).toBe(drawnRows(pane(withInput, handlers, { items: [waiting], next: 2, term: null }, { ...view(), now: 0, windowMs: 3000 })))
})

// The list after one call of the agent's, the call parsed as the tool parses it: a re-ask is the agent's update, so the item the pane draws after it is the one the calls leave.
const afterCall = (list: Store, raw: Record<string, unknown>): Store => {
  const parsed = parseInput(raw)
  if (!parsed.ok) throw new Error(parsed.reason)
  const out = act(list, parsed.value, { agent: null, now: 0 })
  if ('deny' in out) throw new Error(out.deny)
  return out.store
}
const NO_ITEMS: Store = { items: [], next: 1, term: null }
const turnRows = (tree: unknown): Node[] => nodes(tree, 'Box').filter(box => String(box.key).startsWith('turn-'))

test('after a re-ask the pane draws the item as a freshly filed one: the new title, brief and buttons, none of the reply and no turn row, and the rows and the tree a freshly added item with them has', () => {
  const filing = { action: 'add', title: 'Pick a db', detail: 'Which store?', options: [{ label: 'Use sqlite' }, { label: 'Use postgres' }] }
  const reask = { action: 'update', id: 1, title: 'Pick a store at scale', detail: 'Which store holds up at ten times the load?' }
  const fresh = afterCall(NO_ITEMS, { ...filing, title: reask.title, detail: reask.detail })
  const freshTree = pane(withInput, handlers, fresh, { ...view(), selected: 1 })
  const replied = expire(reply(afterCall(NO_ITEMS, filing), 1, 1000, 'What about scale?'), 1, 1000).store
  const answeredBack = afterCall(replied, { action: 'append', id: 1, text: 'It needs a file.' })
  const before = pane(withInput, handlers, answeredBack, { ...view(), selected: 1 })
  expect(turnRows(before).length).toBe(2)
  expect(JSON.stringify(before)).toContain('What about scale?')
  for (const [name, list] of [['open, with the exchange', answeredBack], ['sent, with the reply', replied]] as const) {
    const reasked = afterCall(list, reask)
    const tree = pane(withInput, handlers, reasked, { ...view(), selected: 1 })
    const drawn = JSON.stringify(tree)
    expect(drawn, name).toContain('Pick a store at scale')
    expect(drawn, name).not.toContain('What about scale?')
    expect(drawn, name).not.toContain('It needs a file.')
    expect(turnRows(tree), name).toEqual([])
    expect(nodes(tree, 'Markdown').map(n => n.text), name).toEqual([reask.detail])
    expect(nodes(tree, 'Button').filter(n => String(n.key).startsWith('answer-')).map(n => n.label), name).toEqual(['[Use sqlite]', '[Use postgres]'])
    expect(paneRows(reasked.items[0]), name).toBe(paneRows(fresh.items[0]))
    expect(drawn, name).toBe(JSON.stringify(freshTree))
  }
})

test('after a re-ask the pane draws a to-do whose bare done press was sent with no pressed done turn', () => {
  const pressed = expire(press(afterCall(NO_ITEMS, { action: 'add', title: 'Pick a db' }), 1, 1000, null), 1, 1000).store
  expect(JSON.stringify(pane(withInput, handlers, pressed, { ...view(), selected: 1 }))).toContain('pressed done')
  const reasked = afterCall(pressed, { action: 'update', id: 1, title: 'Install the db', detail: 'Install postgres 16.' })
  const tree = pane(withInput, handlers, reasked, { ...view(), selected: 1 })
  expect(JSON.stringify(tree)).not.toContain('pressed done')
  expect(turnRows(tree)).toEqual([])
  expect(paneRows(reasked.items[0])).toBe(paneRows(afterCall(NO_ITEMS, { action: 'add', title: 'Install the db', detail: 'Install postgres 16.' }).items[0]))
})

test('a fence in a second-level list item has a copy button, its block is drawn without the item\'s indent, and the pane asks for its row', () => {
  const copied: [string, unknown][] = []
  const h: Handlers = { ...handlers, copy: (text, surface) => void copied.push([text, surface]) }
  const brief = '- a\n  - b\n    ```sh\n    ls\n    ```'
  const tree = pane(table, h, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['- a\n  - b', '```sh\nls\n```'])
  const copies = nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))
  expect(copies.map(b => [b.key, b.label, b.plain])).toEqual([['copy-1-1', '[copy]', true]])
  for (const b of copies) (b.onPress as (press: { surface: string }) => void)({ surface: 'terminal' })
  expect(copied).toEqual([['ls', 'terminal']])
  const plain = { ...item, detail: '- a\n  - b\n    one\n    two\n    three', note: null }
  expect(paneRows({ ...item, detail: brief, note: null })).toBe(paneRows(plain) + 1)
})

test('a fence on a list marker\'s own line reaches the pane as one block that starts with its marker, and its copy holds only the lines inside', () => {
  const copied: [string, unknown][] = []
  const h: Handlers = { ...handlers, copy: (text, surface) => void copied.push([text, surface]) }
  const brief = '1. x\n   - ```sh\n     ls\n     ```\nafter'
  const tree = pane(table, h, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['1. x', '- ```sh\n  ls\n  ```', 'after'])
  const copies = nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))
  expect(copies.map(b => b.key)).toEqual(['copy-1-1'])
  for (const b of copies) (b.onPress as (press: { surface: string }) => void)({ surface: 'terminal' })
  expect(copied).toEqual([['ls', 'terminal']])
})

test('a fence indented four spaces outside a list is no fence: no copy button, and a table after it is drawn as a list', () => {
  const brief = '    ```sh\n    ls\n    ```\n\n| a | b |\n|---|---|\n| 1 | 2 |'
  const tree = pane(table, handlers, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['    ```sh\n    ls\n    ```\n\n- **1**: b: 2'])
  expect(nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))).toEqual([])
})

test('a fence four or more columns past its list item\'s content column is no fence: no copy button, and its lines stay prose', () => {
  const brief = '- a\n      ```sh\n      ls\n      ```'
  const tree = pane(table, handlers, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual([brief])
  expect(nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))).toEqual([])
})

test('a backtick run with a backtick in its info string is no fence: no copy button, and the table after it is drawn as a list', () => {
  const brief = '```x```\n| a | b |\n|---|---|\n| 1 | 2 |'
  const tree = pane(table, handlers, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['```x```\n\n- **1**: b: 2'])
  expect(nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))).toEqual([])
})

test('a tilde fence with a backtick line inside has one copy button, and a table after its close is drawn as a list', () => {
  const copied: [string, unknown][] = []
  const h: Handlers = { ...handlers, copy: (text, surface) => void copied.push([text, surface]) }
  const brief = '~~~\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n~~~\n| c | d |\n|---|---|\n| 3 | 4 |'
  const tree = pane(table, h, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['~~~\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n~~~', '- **3**: d: 4'])
  const copies = nodes(tree, 'Button').filter(b => String(b.key).startsWith('copy-'))
  expect(copies.map(b => b.key)).toEqual(['copy-1-0'])
  for (const b of copies) (b.onPress as (press: { surface: string }) => void)({ surface: 'terminal' })
  expect(copied).toEqual([['```\n| a | b |\n|---|---|\n| 1 | 2 |', 'terminal']])
})

test('a table after a fence in a second-level list item is drawn as a list, with no indent of four or more columns', () => {
  const brief = '- a\n  - b\n    ```sh\n    ls\n    ```\n    | x | y |\n    |---|---|\n    | 1 | 2 |'
  const tree = pane(table, handlers, { items: [{ ...item, detail: brief, note: null }], next: 2, term: null }, view())
  expect(nodes(tree, 'Markdown').map(n => n.text)).toEqual(['- a\n  - b', '```sh\nls\n```', '- **1**: y: 2'])
})


// The Claude column: the band's tree with the Claude list beside the human list.
const mk = (state: TodoItem['state'], n: number, prefix = state === 'queued' ? 'q' : 'f'): TodoItem[] => Array.from({ length: n }, (_, k) => ({ title: `${prefix}${k + 1}`, state, eta: `eta ${prefix}${k + 1}` }))
const flight = (n: number): TodoItem[] => mk('in_flight', n)
const queue = (n: number): TodoItem[] => mk('queued', n)
const humans = (n: number, blocking = false): Store => ({ items: Array.from({ length: n }, (_, k) => at(k + 1, blocking && k === 0)), next: n + 1, term: null })
const drawn = (store: Store, todo: TodoItem[], columns: number, maxRows = 50, isDocked = false, name = '', openItem?: number): Node =>
  band(table, handlers, store, { ...view(), maxRows, openItem, claude: { items: todo, columns, isDocked, name } }) as Node
// Trees are compared as JSON: a press handler is a fresh closure on every draw.
const sameTree = (a: unknown, b: unknown, name?: string): void => expect(JSON.stringify(a), name).toBe(JSON.stringify(b))
const columnsOf = (tree: Node): Node[] => (tree.children ?? []) as Node[]
// The Claude column's lines, as the text each draws: the header's heading and counts, a row's text, the label of the `+N queued` button.
const lineTexts = (column: Node): string[] => (column.children as Node[]).map(line => shown(line))
// A step's row as the text it draws where it fits its layout width: the glyph, the title, and ` · ` with the ETA.
const stepLine = (it: TodoItem): string => `${GLYPH[it.state]} ${it.title} · ${it.eta}`

// The lists the width rule is tried on, as layout.test.ts states them with the columns of each one's widest step row (written out and counted there): the short list's is 35, the
// one with a long queued step 91, the long list's 89, the wide list's 49 (a wide character two columns) and the tiny list's 13. The column is as wide as that row and its margin.
const stepOf = (title: string, state: TodoItem['state'], eta = 'no ETA'): TodoItem => ({ title, state, eta })
const SHORT_LIST = [stepOf('M16 run 1 and 2 with tuner', 'in_flight', '~1 h'), ...[1, 2, 3].map(k => stepOf(`q${k}`, 'queued'))]
const LONG_QUEUED_LIST = [...SHORT_LIST, stepOf('y'.repeat(80), 'queued')]
const LONG_LIST = [stepOf('x'.repeat(80), 'in_flight', '~1 h')]
const WIDE_LIST = [stepOf('漢'.repeat(20), 'in_flight', '~1 h')]
const TINY_LIST = [stepOf('q1', 'queued')]
// An in-flight step whose row (its glyph and space, the title and ` · no ETA`) is `row` columns, and one queued step of 13: a list whose widest row is `row`, of 13 or more.
const twoSteps = (row: number): TodoItem[] => [stepOf('a'.repeat(row - 11), 'in_flight'), stepOf('q1', 'queued')]
const LISTS: [string, TodoItem[], number][] = [
  ['the short list', SHORT_LIST, 35],
  ['the short list with a long queued step', LONG_QUEUED_LIST, 91],
  ['the long list', LONG_LIST, 89],
  ['the wide list', WIDE_LIST, 49],
  ['the tiny list', TINY_LIST, 13],
]
// The cell of the Claude column's first character, counted from 1 at the band's left edge, read from the drawn tree: the column's box is at the band's right edge, and its text starts
// after the padding the box keeps.
const firstCell = (tree: Node, box: Node): number => Number(tree.width) - Number(box.width) + 1 + Number(box.paddingLeft ?? 0)

test('with no Claude items the human list draws the same at a wide band and a narrow one, nothing in it cut', () => {
  const wide = drawn(humans(2), [], 120)
  for (const columns of [90, 300]) sameTree(drawn(humans(2), [], columns), wide)
})

test('at 120 columns the band is two boxes, each with its empty column inside: the Claude column as wide as its widest step row needs, within the 56 it had and never under 32, and the human list the rest', () => {
  // [list, the human list's box, the column's box]: the tiny list's row is 13 columns, under the floor; the short list's 35 give the column 36; the long list's row is wider than the 56 it had.
  for (const [list, human, claude] of [[TINY_LIST, 88, 32], [SHORT_LIST, 84, 36], [LONG_LIST, 64, 56]] as const) {
    const tree = drawn(humans(2), list, 120)
    const [left, right] = columnsOf(tree)
    expect(tree, `${claude}`).toMatchObject({ type: 'Box', flexDirection: 'row', width: 120 })
    expect(left, `${claude}`).toMatchObject({ type: 'Box', flexDirection: 'column', width: human, paddingRight: 1 })
    expect(right, `${claude}`).toMatchObject({ type: 'Box', flexDirection: 'column', width: claude, paddingLeft: 1 })
    expect(columnsOf(tree).length, `${claude}`).toBe(2)
    expect(texts(left).join(''), `${claude}`).toContain('Human TODO')
    expect(texts(left).join(''), `${claude}`).not.toContain('Agent TODO')
  }
  expect(lineTexts(columnsOf(drawn(humans(2), queue(1), 120))[1] as Node)[0]).toBe('Agent TODO 0 active, 1 queued')
})

test('the human column holds the rows the human list draws alone in the layout width it keeps beside the column', () => {
  const store = humans(3, true)
  // The tiny list's row is 13 columns, so beside it the column is its floor of 32 and the human list's box is 88, keeping one column empty: its rows are laid out in 87.
  const alone = drawn(store, [], 87) as Node
  const left = columnsOf(drawn(store, queue(1), 120))[0] as Node
  expect(left).toMatchObject({ width: 88, paddingRight: 1 })
  sameTree(left.children, alone.children)
  expect(nodes(left, 'Button').map(b => b.key)).toEqual(nodes(alone, 'Button').map(b => b.key))
})

test('under 96 columns the Claude column hides and the human list draws as it does with no Claude items', () => {
  sameTree(drawn(humans(2), [...flight(1), ...queue(2)], 90), drawn(humans(2), [], 90))
})

test('the Claude column draws each row as its glyph, its title and its ETA', () => {
  const right = columnsOf(drawn(humans(2), [...flight(1), ...queue(1)], 120))[1] as Node
  expect(lineTexts(right).slice(1)).toEqual(['◐ f1 · eta f1', '○ q1 · eta q1'])
})

test('the Claude header counts the list in the short form, in flight as active', () => {
  const right = columnsOf(drawn(humans(2), [...flight(2), ...queue(3)], 120))[1] as Node
  expect(lineTexts(right)[0]).toBe('Agent TODO 2 active, 3 queued')
})

test('the header is a row of the heading as text and the counts as a button, handed their text cut at the column\'s layout width: 31 beside the human list, which holds the two-digit counts whole and cuts the three-digit counts\' 32 columns with an ellipsis; alone the column is laid out in its 32 and holds them whole', () => {
  const header = (store: Store, todo: TodoItem[]) => (columnsOf(drawn(store, todo, 96))[store.items.length === 0 ? 0 : 1] as Node).children?.[0] as Node
  const twoDigits = [...flight(12), ...queue(13)]
  const beside = header(humans(2), twoDigits)
  const box = columnsOf(drawn(humans(2), twoDigits, 96))[1] as Node
  // The box is 32 wide and keeps its first column empty: the text is laid out in the 31 after it.
  expect(Number(box.width) - Number(box.paddingLeft)).toBe(31)
  const [heading, counts] = beside.children as [Node, Node]
  // The heading keeps its space as text, and only the counts are the button.
  expect([beside.type, heading.type, heading.children, counts.type, counts.key, counts.plain]).toEqual(['Box', 'Text', ['Agent TODO '], 'Button', 'claude-header', true])
  expect(counts.label).toBe('12 active, 13 queued')
  expect(shown(beside)).toBe('Agent TODO 12 active, 13 queued')
  expect(displayColumns(shown(beside))).toBe(31)
  // One-digit counts, 29 columns, are whole in the 31.
  expect(shown(header(humans(2), [...flight(1), ...queue(1)]))).toBe('Agent TODO 1 active, 1 queued')
  // Alone, the column is 32 wide with no empty column: the same header is whole.
  const alone = columnsOf(drawn(humans(0), twoDigits, 96))[0] as Node
  expect(alone).toMatchObject({ width: 32 })
  expect(alone.paddingLeft).toBeUndefined()
  expect(shown(header(humans(0), twoDigits))).toBe('Agent TODO 12 active, 13 queued')
  // Three-digit counts make the header 32 columns, so beside the list the header is cut to its 31 with an ellipsis.
  const over = header(humans(2), [...flight(120), ...queue(13)])
  expect(shown(over)).toBe('Agent TODO 120 active, 13 queu…')
  expect(displayColumns(shown(over))).toBe(31)
})

test('the counts are a button while the cut leaves them a column and plain heading text below: `1 …` at a layout width of 14, `1…` at 13 and `…` at 12, and at 11 and 6 the header is the cut heading with no button; +N queued is a button in the column at every width, the only one at 11 or less', () => {
  // The column drawn alone is laid out in all of a band narrower than 32 columns, and is given no height: the queued steps keep their one line, `+2 queued` for the two, cut at the width. The step's row
  // follows the pane's tail rule: its ETA tail is whole at 14 and 13, cut at 12 and 11, and left out at 6, where the room beside `◐ f1` keeps no character of it.
  for (const [columns, heading, counts, queued, row] of [
    [14, 'Agent TODO ', '1 …', '+2 queued', '◐ f1 · eta f1'],
    [13, 'Agent TODO ', '1…', '+2 queued', '◐ f1 · eta f1'],
    [12, 'Agent TODO ', '…', '+2 queued', '◐ f1 · eta …'],
    [11, 'Agent TODO…', '', '+2 queued', '◐ f1 · eta…'],
    [6, 'Agent…', '', '+2 qu…', '◐ f1'],
  ] as const) {
    const column = columnsOf(drawn(humans(0), [...flight(1), ...queue(2)], columns))[0] as Node
    const [head, ...rest] = (column.children as Node[])[0]?.children as Node[]
    const where = `${columns}`
    expect([head?.type, shown(head), rest.map(part => [part.type, part.key, part.label])], where).toEqual([
      'Text',
      heading,
      counts === '' ? [] : [['Button', 'claude-header', counts]],
    ])
    expect(nodes(column, 'Button').map(button => button.key), where).toEqual(counts === '' ? ['claude-queued'] : ['claude-header', 'claude-queued'])
    expect(lineTexts(column), where).toEqual([`${heading}${counts}`, row, queued])
  }
})

test('a queued-only column drawn alone is its header and one queued line at every width: with three queued steps `+3 queued` as the dim button, cut at 6; with one, the step\'s row where the counts are a button and `+1 queued` where they are not', () => {
  const alone = (columns: number, todo: TodoItem[]): Node => columnsOf(drawn(humans(0), todo, columns))[0] as Node
  const buttons = (column: Node) => nodes(column, 'Button').map(button => [button.key, button.label, button.dimColor])
  for (const [columns, header, counts, queued] of [
    [120, 'Agent TODO 0 active, 3 queued', '0 active, 3 queued', '+3 queued'],
    [14, 'Agent TODO 0 …', '0 …', '+3 queued'],
    [13, 'Agent TODO 0…', '0…', '+3 queued'],
    [12, 'Agent TODO …', '…', '+3 queued'],
    [11, 'Agent TODO…', '', '+3 queued'],
    [6, 'Agent…', '', '+3 qu…'],
  ] as const) {
    const column = alone(columns, queue(3))
    expect(lineTexts(column), `three at ${columns}`).toEqual([header, queued])
    expect(buttons(column), `three at ${columns}`).toEqual([...(counts === '' ? [] : [['claude-header', counts, undefined]]), ['claude-queued', queued, true]])
  }
  for (const [columns, header, counts, line] of [
    [120, 'Agent TODO 0 active, 1 queued', '0 active, 1 queued', '○ q1 · eta q1'],
    [14, 'Agent TODO 0 …', '0 …', '○ q1 · eta q1'],
    [13, 'Agent TODO 0…', '0…', '○ q1 · eta q1'],
    [12, 'Agent TODO …', '…', '○ q1 · eta …'],
    [11, 'Agent TODO…', '', '+1 queued'],
    [6, 'Agent…', '', '+1 qu…'],
  ] as const) {
    const column = alone(columns, queue(1))
    expect(lineTexts(column), `one at ${columns}`).toEqual([header, line])
    expect(buttons(column), `one at ${columns}`).toEqual(counts === '' ? [['claude-queued', line, true]] : [['claude-header', counts, undefined]])
  }
})

test('every drawn column with a queued step has a press at every band width, +N queued the only one at 11 or less; a column with no queued step has the counts alone, so no press at 11 or less', () => {
  for (let columns = 1; columns <= 40; columns++) {
    const keys = (todo: TodoItem[]): unknown[] => nodes(columnsOf(drawn(humans(0), todo, columns))[0], 'Button').map(button => button.key)
    for (const todo of [queue(1), queue(3), [...flight(2), ...queue(1)], [...flight(2), ...queue(4)]]) {
      expect(keys(todo).length, `${columns}, ${todo.length} steps`).toBeGreaterThan(0)
      if (columns <= 11) expect(keys(todo), `${columns}, ${todo.length} steps`).toEqual(['claude-queued'])
    }
    expect(keys(flight(2)), `${columns}, in flight only`).toEqual(columns <= 11 ? [] : ['claude-header'])
  }
})

// The column under a name the agent has stated: its heading is the name and TODO, and the name gives way first.
test('with a name stated the header is the name and TODO as text, then the counts as a button, and the rows beneath are the ones a column with no name draws', () => {
  const todo = [...flight(2), ...queue(3)]
  const named = columnsOf(drawn(humans(2), todo, 120, 50, false, 'Ada'))[1] as Node
  const [heading, counts] = (named.children?.[0] as Node).children as [Node, Node]
  expect([heading.type, heading.children, counts.type, counts.key, counts.plain, counts.label]).toEqual(['Text', ['Ada TODO '], 'Button', 'claude-header', true, '2 active, 3 queued'])
  expect(lineTexts(named)[0]).toBe('Ada TODO 2 active, 3 queued')
  expect(JSON.stringify(named)).not.toContain('Agent TODO')
  sameTree((named.children as Node[]).slice(1), ((columnsOf(drawn(humans(2), todo, 120))[1] as Node).children as Node[]).slice(1))
  // The same column drawn alone, and under another name.
  expect(lineTexts(columnsOf(drawn(humans(0), todo, 120, 50, false, 'Cachier'))[0] as Node)[0]).toBe('Cachier TODO 2 active, 3 queued')
  // A name holding a colon is whole where the column has the room: the long list's column is 56 wide at 120, so the 36-column line is whole in its 55.
  expect(lineTexts(columnsOf(drawn(humans(2), LONG_LIST, 120, 50, false, 'Ada: backend'))[1] as Node)[0]).toBe('Ada: backend TODO 1 active, 0 queued')
})

test('a name of 60 columns is cut and the counts are kept whole in the 31 columns beside the human list: `xxxxxx… TODO ` and `1 active, 2 queued`, the counts a button', () => {
  const right = columnsOf(drawn(humans(2), [...flight(1), ...queue(2)], 96, 50, false, 'x'.repeat(60)))[1] as Node
  const [heading, counts] = (right.children?.[0] as Node).children as [Node, Node]
  expect([heading.children, counts.type, counts.key, counts.label]).toEqual([['xxxxxx… TODO '], 'Button', 'claude-header', '1 active, 2 queued'])
  expect(displayColumns(lineTexts(right)[0] ?? '')).toBe(31)
  // Two-digit counts are 20 columns, so the name keeps 5: `xxxx…`.
  const twoDigits = columnsOf(drawn(humans(2), [...flight(12), ...queue(13)], 96, 50, false, 'x'.repeat(60)))[1] as Node
  expect(lineTexts(twoDigits)[0]).toBe('xxxx… TODO 12 active, 13 queued')
})

test('a name cut to its ellipsis keeps the counts a button down to a layout width of 8 and is plain text below: `… TODO 1…` at 9, `… TODO …` at 8, `… TODO…` at 7 and `… TOD…` at 6, +N queued the one press at 7 or less', () => {
  const todo = [...flight(1), ...queue(2)]
  for (const [columns, heading, counts] of [
    [25, '… TODO ', '1 active, 2 queued'],
    [24, '… TODO ', '1 active, 2 queu…'],
    [9, '… TODO ', '1…'],
    [8, '… TODO ', '…'],
    [7, '… TODO…', ''],
    [6, '… TOD…', ''],
  ] as const) {
    const column = columnsOf(drawn(humans(0), todo, columns, 50, false, 'x'.repeat(60)))[0] as Node
    const [head, ...rest] = (column.children as Node[])[0]?.children as Node[]
    const where = `${columns}`
    expect([head?.type, shown(head), rest.map(part => [part.type, part.key, part.label])], where).toEqual(['Text', heading, counts === '' ? [] : [['Button', 'claude-header', counts]]])
    expect(nodes(column, 'Button').map(button => button.key), where).toEqual(counts === '' ? ['claude-queued'] : ['claude-header', 'claude-queued'])
    expect(displayColumns(lineTexts(column)[0] ?? ''), where).toBeLessThanOrEqual(columns)
  }
})

test('a header with a name stated is never wider than the layout width, at every width from 1 to 60, for a name of narrow, wide and joined characters', () => {
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
  for (const name of ['x'.repeat(60), '漢'.repeat(30), family.repeat(8), 'Ada']) {
    for (let columns = 1; columns <= 60; columns++) {
      const column = claudeColumn(table, handlers, [...flight(1), ...queue(2)], { box: columns, layout: columns }, 20, name) as Node
      expect(displayColumns(lineTexts(column)[0] ?? ''), `${JSON.stringify(name)} in ${columns}`).toBeLessThanOrEqual(columns)
    }
  }
})

// A step's row as the column draws it: a row Box of the glyph's Text, the title's Text, which holds the space and the title, and, where the step's ETA is drawn, the tail's Text. The glyph is in the
// state's colour and not dim; an in-flight title has no colour and no dim, and a queued title is dim; the tail is dim with no colour in both states. A node of any has no key, press or hover.
const glyphText = (state: 'in_flight' | 'queued') => ({ type: 'Text', color: state === 'in_flight' ? 'suggestion' : 'planMode', children: [state === 'in_flight' ? '◐' : '○'] })
const titleText = (state: 'in_flight' | 'queued', title: string) => ({ type: 'Text', ...(state === 'queued' ? { dimColor: true } : {}), children: [title] })
const tailText = (tail: string) => ({ type: 'Text', dimColor: true, children: [tail] })
const stepRowOf = (state: 'in_flight' | 'queued', title: string, tail?: string) => ({
  type: 'Box',
  children: [glyphText(state), titleText(state, title), ...(tail === undefined ? [] : [tailText(tail)])],
})
const flyingRow = (title: string, tail?: string) => stepRowOf('in_flight', title, tail)
const queuedRow = (title: string, tail?: string) => stepRowOf('queued', title, tail)

test('a step with no ETA draws its tail as any other does: its row is a glyph text in the state\'s colour beside a title text and a tail text on one line, in-flight first, the title handed its text cut at the column\'s layout width less the glyph\'s and the tail\'s, with no address, press or hover', () => {
  const long = 'x'.repeat(80)
  const right = columnsOf(drawn(humans(6), [{ title: 'queued one', state: 'queued', eta: 'no ETA' }, { title: long, state: 'in_flight', eta: 'no ETA' }], 120))[1] as Node
  const rows = (right.children as Node[]).slice(1)
  // The column is 56 wide and keeps one column empty, so it is laid out in 55: beside the glyph and the ` · no ETA` tail, a title that does not fit is cut to 45 columns and an ellipsis, its space among them.
  expect(rows).toStrictEqual([flyingRow(` ${'x'.repeat(43)}…`, ' · no ETA'), queuedRow(' queued one', ' · no ETA')])
})

test('beside one human item three queued items draw as the header and one +3 queued row, and no queued item', () => {
  const right = columnsOf(drawn(humans(1), queue(3), 120))[1] as Node
  expect(lineTexts(right)).toEqual(['Agent TODO 0 active, 3 queued', '+3 queued'])
  expect(lineTexts(columnsOf(drawn(humans(1), queue(6), 120))[1] as Node)).toEqual(['Agent TODO 0 active, 6 queued', '+6 queued'])
})

test('queued rows fill down to the human list\'s height, the last a summary when they do not all fit', () => {
  // The human list: its header and 3 rows, 4 in all. The column: its header, 1 in flight, 2 rows left for 3 queued.
  const right = columnsOf(drawn(humans(3), [...flight(1), ...queue(3)], 120))[1] as Node
  expect(lineTexts(right)).toEqual(['Agent TODO 1 active, 3 queued', '◐ f1 · eta f1', '○ q1 · eta q1', '+2 queued'])
  const all = columnsOf(drawn(humans(3), [...flight(1), ...queue(2)], 120))[1] as Node
  expect(lineTexts(all)).toEqual(['Agent TODO 1 active, 2 queued', '◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2'])
})

test('every in-flight item has a row however many there are, and when they fill the human list\'s height the queued items keep one line, the +4 queued row', () => {
  const right = columnsOf(drawn(humans(2), [...flight(5), ...queue(4)], 120))[1] as Node
  expect(lineTexts(right)).toEqual(['Agent TODO 5 active, 4 queued', ...flight(5).map(stepLine), '+4 queued'])
})

test('the queued line counts toward the fold: at maxRows 6 a column of its header, five in-flight rows and +2 queued is seven lines, so the band scrolls and the human list folds one row earlier, to five lines with its summary row last', () => {
  const [left, right] = columnsOf(drawn(humans(30), [...flight(5), ...queue(2)], 120, 6)) as [Node, Node]
  expect(lineTexts(right)).toEqual(['Agent TODO 5 active, 2 queued', ...flight(5).map(stepLine), '+2 queued'])
  const rows = left.children as Node[]
  expect(rows).toHaveLength(5)
  expect(nodes(rows[4], 'Button').map(button => button.key)).toEqual(['band-more'])
  // With no queued item the column is six lines, which the band holds, and the list draws six.
  expect((columnsOf(drawn(humans(30), flight(5), 120, 6))[0] as Node).children).toHaveLength(6)
})

test('with no human items and a step in the agent\'s list the column draws alone at the band\'s right edge, nothing to its left, as wide as its widest step row needs: 32 for rows of 13 columns, 35 for the short list\'s, and the 56 it had for a row wider than that', () => {
  const small = [...flight(2), ...queue(3)]
  const cases: [TodoItem[], number][] = [[small, 32], [SHORT_LIST, 35], [LONG_LIST, 56]]
  for (const [list, width] of cases) {
    const tree = drawn(humans(0), list, 120)
    expect(tree, `${width}`).toMatchObject({ type: 'Box', flexDirection: 'row', justifyContent: 'flex-end', width: 120 })
    const [only, ...rest] = columnsOf(tree) as [Node, ...Node[]]
    expect(rest, `${width}`).toEqual([])
    expect(only, `${width}`).toMatchObject({ type: 'Box', flexDirection: 'column', width })
    expect(only.paddingLeft, `${width}`).toBeUndefined()
    expect(JSON.stringify(tree), `${width}`).not.toContain('Human TODO')
  }
  expect(lineTexts(columnsOf(drawn(humans(0), small, 120))[0] as Node)).toEqual(['Agent TODO 2 active, 3 queued', '◐ f1 · eta f1', '◐ f2 · eta f2', '+3 queued'])
})

test('the column alone never hides on a narrow band, and keeps 32 columns', () => {
  const tree = drawn(humans(0), flight(1), 60)
  expect(columnsOf(tree)).toHaveLength(1)
  expect(columnsOf(tree)[0]).toMatchObject({ width: 32 })
})

test('at a bodyColumns of 96, 120 and 155 with both lists drawn, the boxes keep the widths the width rule rules, the human box padded one column on its right and the Claude box one on its left, so the Claude column\'s lines are cut at its box less that column', () => {
  // [the list, the band, the human box, the Claude box]: rows of 13 columns keep the column its floor of 32, which is all it had at 96; a widest row of 35 gives it 36; a row of 89 gives it the 56 and
  // the 77 it had at 120 and 155, today's widths, where the row is cut.
  const small = [...flight(1), ...queue(1)]
  const cases: [TodoItem[], number, number, number][] = [
    [small, 96, 64, 32],
    [small, 120, 88, 32],
    [small, 155, 123, 32],
    [twoSteps(35), 120, 84, 36],
    [twoSteps(89), 120, 64, 56],
    [twoSteps(89), 155, 78, 77],
  ]
  for (const [todo, columns, human, claude] of cases) {
    const cut = claude - 1
    const tree = drawn(humans(2), todo, columns)
    const [left, right] = columnsOf(tree) as [Node, Node]
    const where = `${columns}, a Claude box of ${claude}`
    expect(columnsOf(tree), where).toHaveLength(2)
    expect(tree, where).toMatchObject({ type: 'Box', flexDirection: 'row', justifyContent: 'flex-end', width: columns })
    expect(left, where).toMatchObject({ type: 'Box', flexDirection: 'column', width: human, paddingRight: 1 })
    expect(right, where).toMatchObject({ type: 'Box', flexDirection: 'column', width: claude, paddingLeft: 1 })
    expect(left.paddingLeft, where).toBeUndefined()
    expect(right.paddingRight, where).toBeUndefined()
    // The Claude column's lines are the header's row and a row for each item, handed their text cut to the box less its padding, none with a width of its own or a cut of its own.
    expect(Number(right.width) - Number(right.paddingLeft), where).toBe(cut)
    expect((right.children as Node[]).map(line => line.type), where).toEqual(['Box', 'Box', 'Box'])
    for (const line of right.children as Node[]) expect([line.wrap, line.width, displayColumns(shown(line)) <= cut], where).toEqual([undefined, undefined, true])
  }
})

test('the Claude column\'s first character is in the band cell its width puts it in: 216 for the short list at 250, beside the human list and alone; for the tiny list, 220 beside and 219 alone, where the floor clamps; for the long list at 120, 66 beside and 65 alone, where the ceiling clamps', () => {
  // [the list, the band, the cell beside two human items, the cell alone]
  const cases: [TodoItem[], number, number, number][] = [
    [SHORT_LIST, 250, 216, 216],
    [TINY_LIST, 250, 220, 219],
    [LONG_LIST, 120, 66, 65],
  ]
  for (const [todo, columns, beside, alone] of cases) {
    const both = drawn(humans(2), todo, columns)
    expect(firstCell(both, columnsOf(both)[1] as Node), `${columns} beside, ${todo.length} steps`).toBe(beside)
    const only = drawn(humans(0), todo, columns)
    expect(firstCell(only, columnsOf(only)[0] as Node), `${columns} alone, ${todo.length} steps`).toBe(alone)
  }
})

test('at 250 columns beside the short list the human list is a box of 214 padded one column on its right, its rows laid out in 213, and the column of 36 draws its step row whole, with no row of it ending in an ellipsis', () => {
  const [left, right] = columnsOf(drawn(humans(2), SHORT_LIST, 250)) as [Node, Node]
  expect(left).toMatchObject({ width: 214, paddingRight: 1 })
  expect(right).toMatchObject({ width: 36, paddingLeft: 1 })
  sameTree(left.children, (drawn(humans(2), [], 213) as Node).children)
  // Beside two human items the short list's one in-flight row draws, and its three queued steps are the one `+3 queued`.
  const lines = lineTexts(right)
  expect(lines).toEqual(['Agent TODO 1 active, 3 queued', '◐ M16 run 1 and 2 with tuner · ~1 h', '+3 queued'])
  for (const line of lines) expect(line.endsWith('…'), line).toBe(false)
})

test('a human item whose title is 150 columns draws whole at 250 columns beside the short list, where the half of the band the column had left it a box of 125 and cut it', () => {
  const title = 'w'.repeat(150)
  const store: Store = { items: [{ ...at(1, false), title }], next: 2, term: null }
  const left = columnsOf(drawn(store, SHORT_LIST, 250))[0] as Node
  expect(left).toMatchObject({ width: 214, paddingRight: 1 })
  expect(shown(cellsOf(left, 1)[1])).toBe(title)
  // A box of 125 is laid out in 124, which leaves the title the 102 columns after the id and the control cell.
  const before = shown(cellsOf(drawn(store, [], 124), 1)[1])
  expect(before).toBe(`${'w'.repeat(101)}…`)
})

test('the named list at 250 columns is a column of 36 whose header cuts the name, ending in an ellipsis, before it cuts the counts: `Pangoscale… TODO 1 active, 3 queued`', () => {
  const name = 'Pangoscale tuner and metronome build'
  expect(displayColumns(name)).toBe(36)
  const [left, right] = columnsOf(drawn(humans(2), SHORT_LIST, 250, 50, false, name)) as [Node, Node]
  expect([left.width, right.width]).toEqual([214, 36])
  const [heading, counts] = (right.children?.[0] as Node).children as [Node, Node]
  expect([heading.children, counts.type, counts.key, counts.label]).toEqual([['Pangoscale… TODO '], 'Button', 'claude-header', '1 active, 3 queued'])
  expect(lineTexts(right)[0]).toBe('Pangoscale… TODO 1 active, 3 queued')
})

test('the column holds its widest step row whether or not that row draws: the short list with a long queued step is a column of 92 at 250, its 91-column queued row left to `+4 queued` beside two human items and drawn whole beside ten', () => {
  const two = columnsOf(drawn(humans(2), LONG_QUEUED_LIST, 250))[1] as Node
  expect(two).toMatchObject({ width: 92, paddingLeft: 1 })
  expect(lineTexts(two)).toEqual(['Agent TODO 1 active, 4 queued', '◐ M16 run 1 and 2 with tuner · ~1 h', '+4 queued'])
  const ten = columnsOf(drawn(humans(10), LONG_QUEUED_LIST, 250, 11))[1] as Node
  expect(ten).toMatchObject({ width: 92, paddingLeft: 1 })
  expect(lineTexts(ten)).toEqual(['Agent TODO 1 active, 4 queued', '◐ M16 run 1 and 2 with tuner · ~1 h', '○ q1 · no ETA', '○ q2 · no ETA', '○ q3 · no ETA', `○ ${'y'.repeat(80)} · no ETA`])
})

test('wherever the column is laid out in as many columns as its widest step row, every step row it draws is whole, for each list at every band from 96 to 300, beside two human items and alone', { timeoutMs: 60000 }, () => {
  let held = 0
  for (const [name, todo, widest] of LISTS) {
    const whole = todo.map(stepLine)
    for (const humanCount of [0, 2]) {
      for (let columns = 96; columns <= 300; columns++) {
        const column = columnsOf(drawn(humans(humanCount), todo, columns))[humanCount === 0 ? 0 : 1] as Node
        if (Number(column.width) - Number(column.paddingLeft ?? 0) < widest) continue
        held++
        // The lines after the header are the step rows and the `+N queued` line.
        for (const line of lineTexts(column).slice(1)) expect(whole.includes(line) || /^\+\d+ queued$/.test(line), `${name}, ${humanCount} human, ${columns}: ${line}`).toBe(true)
      }
    }
  }
  // The sweep reaches every list at some width, beside the human list and alone, so it holds something.
  expect(held).toBeGreaterThan(LISTS.length * 2)
})

test('the pane\'s backlog draws each step of the named lists as the row it always drew: the glyph, the title and the ETA tail, a wide title\'s whole', () => {
  const rows = (todo: TodoItem[]): string[] => ((backlogPane(table, handlers, todo, 250) as Node).children?.slice(2) as Node[]).map(row => shown(row))
  expect(rows(SHORT_LIST)).toEqual(['◐ M16 run 1 and 2 with tuner · ~1 h', '○ q1 · no ETA', '○ q2 · no ETA', '○ q3 · no ETA'])
  expect(rows(LONG_QUEUED_LIST)).toEqual(['◐ M16 run 1 and 2 with tuner · ~1 h', '○ q1 · no ETA', '○ q2 · no ETA', '○ q3 · no ETA', `○ ${'y'.repeat(80)} · no ETA`])
  expect(rows(LONG_LIST)).toEqual([`◐ ${'x'.repeat(80)} · ~1 h`])
  expect(rows(WIDE_LIST)).toEqual([`◐ ${'漢'.repeat(20)} · ~1 h`])
})

// The trees the band draws for a list alone, with no padding on any box: the human list of two plain to-dos whose rows fit their lines, each its prefix, its title in a
// box that shrinks and a control cell of 17 columns (the reply's `✓ replied [↶ 5s]` and the space before it), and the Claude column alone at 120 and at 40, which a row of 13 columns holds in
// the floor of 32 at both.
const TODAY_HUMAN = '{"type":"Box","flexDirection":"column","children":[{"type":"Box","children":[{"type":"Box","flexShrink":0,"children":[{"type":"Text","bold":true,"color":"inverseText","backgroundColor":"permission","children":[" Human TODO "]}]},{"type":"Text","children":[" 2 open "]}]},{"type":"Box","key":"item-1","children":[{"type":"Box","flexShrink":0,"children":[{"type":"Text","bold":false,"dimColor":true,"children":["  #1 "]}]},{"type":"Box","flexShrink":1,"children":[{"type":"Button","key":"title-1","plain":true,"label":"Pick a db"}]},{"type":"Box","width":17,"flexShrink":0,"children":[{"type":"Text","children":[" "]},{"type":"Button","key":"done-1","plain":true,"label":"[✓]"}]}]},{"type":"Box","key":"item-2","children":[{"type":"Box","flexShrink":0,"children":[{"type":"Text","bold":false,"dimColor":true,"children":["  #2 "]}]},{"type":"Box","flexShrink":1,"children":[{"type":"Button","key":"title-2","plain":true,"label":"Pick a db"}]},{"type":"Box","width":17,"flexShrink":0,"children":[{"type":"Text","children":[" "]},{"type":"Button","key":"done-2","plain":true,"label":"[✓]"}]}]}]}'
const TODAY_CLAUDE_120 = '{"type":"Box","flexDirection":"row","justifyContent":"flex-end","width":120,"children":[{"type":"Box","flexDirection":"column","width":32,"children":[{"type":"Box","children":[{"type":"Text","children":["Agent TODO "]},{"type":"Button","key":"claude-header","plain":true,"label":"1 active, 0 queued"}]},{"type":"Box","children":[{"type":"Text","color":"suggestion","children":["◐"]},{"type":"Text","children":[" f1"]},{"type":"Text","dimColor":true,"children":[" · eta f1"]}]}]}]}'
const TODAY_CLAUDE_40 = '{"type":"Box","flexDirection":"row","justifyContent":"flex-end","width":40,"children":[{"type":"Box","flexDirection":"column","width":32,"children":[{"type":"Box","children":[{"type":"Text","children":["Agent TODO "]},{"type":"Button","key":"claude-header","plain":true,"label":"1 active, 0 queued"}]},{"type":"Box","children":[{"type":"Text","color":"suggestion","children":["◐"]},{"type":"Text","children":[" f1"]},{"type":"Text","dimColor":true,"children":[" · eta f1"]}]}]}]}'

test('a list drawn alone is the tree the band draws with no padding on any box: the human list at 120 and 90 columns with no Claude items, the Claude column at 120 and 40 with no human items', () => {
  const alone: [string, Node, string][] = [
    ['human at 120', drawn(humans(2), [], 120), TODAY_HUMAN],
    ['human at 90', drawn(humans(2), [], 90), TODAY_HUMAN],
    ['Claude at 120', drawn(humans(0), flight(1), 120), TODAY_CLAUDE_120],
    ['Claude at 40', drawn(humans(0), flight(1), 40), TODAY_CLAUDE_40],
  ]
  for (const [name, tree, golden] of alone) {
    // A press handler is a fresh closure on every draw, so the tree is compared as the JSON it serializes to.
    expect(JSON.parse(JSON.stringify(tree)), name).toEqual(JSON.parse(golden))
    expect(JSON.stringify(tree), name).not.toContain('padding')
  }
})

test('the state table: each row, at 120 columns and at 90', () => {
  const fold = 6 // maxRows that folds a list of 8 items into a summary row
  const cases: { name: string; human: Store; todo: TodoItem[]; maxRows: number; wide: 'both' | 'human' | 'claude'; narrow: 'human' | 'claude' }[] = [
    { name: '2: no human items, in flight', human: humans(0), todo: [...flight(2), ...queue(1)], maxRows: 50, wide: 'claude', narrow: 'claude' },
    { name: '3: human, no Claude', human: humans(3), todo: [], maxRows: 50, wide: 'human', narrow: 'human' },
    { name: '3: human folded, no Claude', human: humans(8), todo: [], maxRows: fold, wide: 'human', narrow: 'human' },
    { name: '4: human, queued only', human: humans(3), todo: queue(4), maxRows: 50, wide: 'both', narrow: 'human' },
    { name: '4: folded human, queued only', human: humans(8), todo: queue(4), maxRows: fold, wide: 'both', narrow: 'human' },
    { name: '5: human, in flight within the height', human: humans(4), todo: [...flight(2), ...queue(5)], maxRows: 50, wide: 'both', narrow: 'human' },
    { name: '5: folded human, in flight within the height', human: humans(8), todo: [...flight(2), ...queue(5)], maxRows: fold, wide: 'both', narrow: 'human' },
    { name: '6: human, in flight overflowing', human: humans(2), todo: [...flight(6), ...queue(2)], maxRows: 50, wide: 'both', narrow: 'human' },
    { name: '7: folded human, in flight overflowing', human: humans(8), todo: [...flight(9), ...queue(2)], maxRows: fold, wide: 'both', narrow: 'human' },
  ]
  for (const c of cases) {
    const wide = drawn(c.human, c.todo, 120, c.maxRows)
    const narrow = drawn(c.human, c.todo, 90, c.maxRows)
    if (c.wide === 'claude') {
      expect(columnsOf(wide).length, c.name).toBe(1)
      expect(texts(wide).join(''), c.name).not.toContain('Human TODO')
    } else if (c.wide === 'human') {
      // The human list alone: one column of its header and rows, the width of the band and nothing of the Claude column.
      expect(wide, c.name).toMatchObject({ type: 'Box', flexDirection: 'column' })
      expect(wide.width, c.name).toBeUndefined()
      expect(shown(wide), c.name).not.toContain('Agent TODO')
    } else {
      const [left, right] = columnsOf(wide)
      expect(texts(left).join(''), c.name).toContain('Human TODO')
      expect(shown(right), c.name).toContain('Agent TODO')
    }
    if (c.narrow === 'claude') expect(shown(narrow), c.name).toContain('Agent TODO')
    else expect(shown(narrow), c.name).not.toContain('Agent TODO')
    if (c.narrow === 'human') sameTree(narrow, drawn(c.human, [], 90, c.maxRows), c.name)
  }
})

test('state table row 7: with a column taller than maxRows the human list folds one row earlier, its summary in the top maxRows - 1 rows and its last row', () => {
  const store = humans(12)
  const human = (todo: TodoItem[]) => columnsOf(drawn(store, todo, 120, 10))[0] as Node
  const rowCount = (column: Node) => (column.children as Node[]).length
  // Header and 9 in-flight rows are 10 rows: the human list folds where it does today (header, 8 items, summary: 10 rows). Beside the column of 32 that rows of 13 columns keep it is a box of 88, laid out in 87.
  const same = human(flight(9))
  expect(rowCount(same)).toBe(10)
  expect(nodes(same, 'Button').filter(b => b.key === 'band-more')).toHaveLength(1)
  sameTree(same.children, drawn(store, [], 87, 10).children)
  // Header and 10 in-flight rows are 11 rows: one row earlier, the summary the 9th row.
  const earlier = human(flight(10))
  expect(rowCount(earlier)).toBe(9)
  const last = (earlier.children as Node[])[8] as Node
  expect(nodes(last, 'Button').map(b => b.key)).toEqual(['band-more'])
  expect(nodes(earlier, 'Button').filter(b => String(b.key).startsWith('title-'))).toHaveLength(7)
})

test('with maxRows 10 and a column no taller than maxRows the human list folds as it does with no Claude items', () => {
  const store = humans(12)
  // The human list beside a column of 32 at 120 is a box of 88, laid out in 87.
  sameTree((columnsOf(drawn(store, flight(3), 120, 10))[0] as Node).children, drawn(store, [], 87, 10).children)
})

test('with maxRows 10 and 30 in-flight items the column is taller than maxRows and holds every one', () => {
  const right = columnsOf(drawn(humans(2), flight(30), 120, 10))[1] as Node
  expect((right.children as Node[]).length).toBe(31)
  expect(lineTexts(right).slice(1)).toEqual(flight(30).map(stepLine))
})

test('with maxRows 10, a folded human list and more in-flight items than maxRows, the summary row is its last row within the window\'s top maxRows - 1', () => {
  const left = columnsOf(drawn(humans(14, true), flight(15), 120, 10))[0] as Node
  const rows = left.children as Node[]
  const at = rows.findIndex(row => nodes(row, 'Button').some(b => b.key === 'band-more'))
  expect(at).toBe(rows.length - 1)
  expect(at).toBeLessThan(10 - 1)
})

test('a human list of exactly maxRows lines beside a column taller than maxRows still folds, one row earlier: its summary is its last row, within the window\'s top maxRows - 1', () => {
  // The human list: its header and 9 items, 10 lines, which fits maxRows 10 whole. The column: its header and 10 in-flight rows, 11 lines.
  const left = columnsOf(drawn(humans(9), flight(10), 120, 10))[0] as Node
  const rows = left.children as Node[]
  expect(rows).toHaveLength(9)
  expect(nodes(rows[8], 'Button').map(b => b.key)).toEqual(['band-more'])
  expect(nodes(left, 'Button').filter(b => String(b.key).startsWith('title-'))).toHaveLength(7)
  // Beside a column of 10 lines the same list fits whole, with no summary.
  const whole = columnsOf(drawn(humans(9), flight(9), 120, 10))[0] as Node
  expect((whole.children as Node[]).length).toBe(10)
  expect(nodes(whole, 'Button').some(b => b.key === 'band-more')).toBe(false)
})

// What a subtree shows: its text and its buttons' labels, in drawing order. A button with no label (the armed one) shows the text it holds.
const shown = (node: unknown): string => {
  if (typeof node === 'string') return node
  const n = node as Node
  return n.type === 'Button' && n.label !== undefined ? String(n.label) : (n.children ?? []).map(shown).join('')
}

// A human list as the band draws it, with the columns its rows are laid out in: beside the Claude column, in a box of `list` columns that keeps one
// empty, or full width, laid out in all of its `list`. `maxRows` leaves room for every row. A squeezed list is a box of 20 to 63 columns, which the band draws
// only beside this plugin's docked pane. The column beside it is the one `queue(1)` draws, whose one row is 13 columns, so the column is its floor of 32 at every band and a band of
// `list` and 32 draws a human box of `list`.
const COLUMN_FLOOR = 32
const BESIDE = 'beside the column'
const FULL = 'full width'
const SQUEEZED = 'squeezed beside the docked pane'
type Where = typeof BESIDE | typeof FULL | typeof SQUEEZED
const humanList = (store: Store, list: number, where: Where, maxRows = 1000, openItem?: number): { left: Node; layout: number } =>
  where === BESIDE
    ? { left: columnsOf(drawn(store, queue(1), list + COLUMN_FLOOR, maxRows, false, '', openItem))[0] as Node, layout: list - 1 }
    : where === SQUEEZED
      ? { left: columnsOf(drawn(store, queue(1), list + COLUMN_FLOOR, maxRows, true, '', openItem))[0] as Node, layout: list - 1 }
      : { left: drawn(store, [], list, maxRows, false, '', openItem), layout: list }

const U3 = '[↶ 3s]'
const saidControl = (answer: string, mark = '✓') => ({ before: `${mark} `, answer, after: answer === '' ? U3 : ` ${U3}` })
const REPLIED_CONTROL = { before: '✓ replied ', answer: '', after: U3 }
// The armed forms of a pressed button beside its undo button, which the row reserves its control column for: the open control's text, then the undo button after a space; a yes/no's
// two marks each have the other's cells blank (a mark and its space, 4 columns), so the undo button starts on one column whichever mark was pressed.
const ARMED_PLAIN = { before: '[✓]', answer: '', after: ` ${U3}` }
const ARMED_YES = { before: '[✓]    ', answer: '', after: ` ${U3}` }
const ARMED_NO = { before: '    [✗]', answer: '', after: ` ${U3}` }
const armedLabelled = (label: string) => ({ before: '[✓ ', answer: label, after: `] ${U3}` })

test('the row\'s texts are built once for the drawing and the layout: the id, the title on one line and a decision\'s marker, the open control around its answer, and each way a press can say its answer', () => {
  expect(rowTexts(at(12, false), 3000)).toEqual({
    prefix: '  #12 ',
    title: 'Pick a db',
    marker: '',
    open: { before: '[✓]', answer: '', after: '' },
    pressed: [saidControl(''), REPLIED_CONTROL, ARMED_PLAIN],
    squeezed: `✓ ${U3}`,
    sent: '✓ sent',
  })
  expect(rowTexts({ ...at(12, false), unread: true }, 3000).prefix).toBe('• #12 ')
  expect(rowTexts({ ...at(1, false), doneLabel: 'Go with sqlite' }, 3000)).toMatchObject({
    open: { before: '[✓ ', answer: 'Go with sqlite', after: ']' },
    pressed: [saidControl('Go with sqlite'), REPLIED_CONTROL, saidControl(''), armedLabelled('Go with sqlite')],
  })
  expect(rowTexts({ ...at(1, false), yesno: true }, 3000)).toMatchObject({
    open: { before: '[✓] [✗]', answer: '', after: '' },
    pressed: [saidControl('yes'), saidControl('no', '✗'), REPLIED_CONTROL, saidControl(''), ARMED_YES, ARMED_NO],
  })
  const options = [{ label: 'Use sqlite', description: '', recommended: false }, { label: 'Use postgres', description: '', recommended: true }]
  expect(rowTexts({ ...at(1, false), options }, 3000)).toMatchObject({
    title: 'Pick a db',
    marker: ' […]',
    open: { before: '', answer: '', after: '' },
    pressed: [saidControl('Use sqlite'), saidControl('Use postgres'), REPLIED_CONTROL, saidControl('')],
  })
  // A line break and the blanks around it are one space.
  expect(rowTexts({ ...at(1, false), title: 'Ask the owner \n  then the one' }, 3000).title).toBe('Ask the owner then the one')
  // The undo button at its widest, the first second of the window: the seconds it starts from.
  expect(rowTexts(at(1, false), 12000).pressed[0]?.after).toBe('[↶ 12s]')
  expect(rowTexts(at(1, false), 12000).pressed.at(-1)?.after).toBe(' [↶ 12s]')
  expect(rowTexts(at(1, false), 12000).squeezed).toBe('✓ [↶ 12s]')
  expect(rowTexts(at(1, false), 2500).squeezed).toBe('✓ [↶ 3s]')
  expect(rowTexts(at(1, false), 0).squeezed).toBe('✓ [↶ 0s]')
})

// Every kind of control, with the states it reaches and what each draws as a control in a row whose answer width is `answer` columns and whose pressed controls
// are `squeezed` or not. A to-do's longest label is 24 columns, a term's 20, and a decision's option has no limit. The undo window is view()'s: 5 seconds, from the
// press. The answers are ASCII, so a text's length is its columns.
const LABEL = 'Go with sqlite for cache'
const TERM = 'Operations lead team'
const LONG = 'A title that is longer than the list and has a pneumonoultramicroscopic word'
const LONGER = `${LONG} and goes on, with ${LONG}`
const BROKEN = 'Ask the owner first\nthen the one who wrote the long title that wraps in a narrow list'
const OPTION = 'Use sqlite for the cache'
const LONG_OPTION = `${Array.from({ length: 30 }, () => 'word').join(' ')}x`
const choicesOf = (first: string) => [{ label: first, description: '', recommended: true }, { label: 'Use postgres', description: '', recommended: false }]
// A decision of three options, filed with the recommended one second: the pane draws postgres, sqlite and mysql, in that order, so sqlite is the second option drawn and the first one filed.
const THREE: Item['options'] = [
  { label: 'Use sqlite', description: '', recommended: false },
  { label: 'Use postgres', description: '', recommended: true },
  { label: 'Use mysql', description: '', recommended: false },
]
const UNDO = '[↶ 5s]'
const waiting = (answer: string | null, replied = false): Partial<Item> => ({ state: 'done-waiting', pressedAt: 0, answer, replied })
const SENT: Partial<Item> = { state: 'done-pending', answer: 'Use it', replied: true }
const cutA = (text: string, columns: number): string => (text.length <= columns ? text : `${text.slice(0, columns - 1)}…`)
// `keys`: the keys of the control cell's buttons in drawing order, for the row's id, `squeezed` where the row is at the third rung. `armed`: the label of the pressed button of an armed
// state, its one green bold Text, at the answer width the row's rung gives; a state that is not armed has none, and an armed one is drawn as its row's squeezed pressed text at the third rung.
type KindState = {
  name: string
  over: Partial<Item>
  answer: string | null
  text: (answer: number, squeezed: boolean) => string
  keys: (id: number, squeezed: boolean) => string[]
  armed?: (answer: number) => string
}
type Kind = { name: string; base: Partial<Item>; states: KindState[] }
const keyed =
  (...templates: string[]) =>
  (id: number): string[] =>
    templates.map(template => template.replace('#', String(id)))
const replyState = (mark = '✓'): KindState => ({ name: 'pressed with a reply', over: waiting('Not yet', true), answer: null, text: (_, squeezed) => (squeezed ? `${mark} ${UNDO}` : `✓ replied ${UNDO}`), keys: keyed('undo-#') })
const sentState: KindState = { name: 'sent', over: SENT, answer: null, text: () => '✓ sent', keys: keyed('done-#', 'undo-#') }
const answered = (name: string, answer: string, mark = '✓'): KindState => ({
  name,
  over: waiting(answer),
  answer,
  text: (k, squeezed) => (squeezed ? `${mark} ${UNDO}` : `${mark} ${cutA(answer, k)} ${UNDO}`),
  keys: keyed('undo-#'),
})
// The cells a yes/no's other mark takes while one mark is armed: the other mark and the space between them.
const BLANK_MARK = '    '
// A pressed to-do, labelled to-do or yes/no in a row at the first two rungs: the pressed button, which keeps its key and shows its label as a Text, then the undo button after a space;
// the other mark of a yes/no is blank cells before the pressed mark (a no) or after it (a yes). At the third rung it is the squeezed pressed text, its undo button alone.
const armedState = (name: string, over: Partial<Item>, answer: string | null, armed: (answer: number) => string, key: string, mark = '✓', blank: 'before' | 'after' | 'none' = 'none'): KindState => ({
  name,
  over,
  answer,
  armed,
  text: (k, squeezed) => (squeezed ? `${mark} ${UNDO}` : `${blank === 'before' ? BLANK_MARK : ''}${armed(k)}${blank === 'after' ? BLANK_MARK : ''} ${UNDO}`),
  keys: (id, squeezed) => (squeezed ? [`undo-${id}`] : [key.replace('#', String(id)), `undo-${id}`]),
})
const KINDS: Kind[] = [
  {
    name: 'a plain to-do',
    base: {},
    states: [
      { name: 'open', over: {}, answer: null, text: () => '[✓]', keys: keyed('done-#') },
      armedState('pressed with none', waiting(null), null, () => '[✓]', 'done-#'),
      replyState(),
      sentState,
    ],
  },
  {
    name: 'a labelled to-do',
    base: { doneLabel: LABEL },
    states: [
      { name: 'open', over: {}, answer: null, text: k => `[✓ ${cutA(LABEL, k)}]`, keys: keyed('done-#') },
      armedState('pressed with its label', waiting(LABEL), LABEL, k => `[✓ ${cutA(LABEL, k)}]`, 'done-#'),
      replyState(),
      sentState,
    ],
  },
  {
    name: 'a yes/no',
    base: { yesno: true },
    states: [
      { name: 'open', over: {}, answer: null, text: () => '[✓] [✗]', keys: keyed('yes-#', 'no-#') },
      armedState('pressed yes', waiting('yes'), null, () => '[✓]', 'yes-#', '✓', 'after'),
      armedState('pressed no', waiting('no'), null, () => '[✗]', 'no-#', '✗', 'before'),
      { ...replyState(), over: waiting('no', true) },
      sentState,
    ],
  },
  {
    name: 'a decision',
    base: { options: choicesOf(OPTION) },
    states: [{ name: 'open', over: {}, answer: null, text: () => '', keys: keyed() }, answered('pressed with an option', OPTION), replyState(), sentState],
  },
  {
    name: 'a decision with an option of 150 columns',
    base: { options: choicesOf(LONG_OPTION) },
    states: [{ name: 'open', over: {}, answer: null, text: () => '', keys: keyed() }, answered('pressed with the long option', LONG_OPTION), replyState(), sentState],
  },
]

// A title cut by hand at its room, ASCII: whole, or the start that leaves a column for the ellipsis, a decision's marker kept whole after it where the room holds both.
const labelBy = (title: string, marker: string, room: number): string => {
  if (title.length + marker.length <= room) return title + marker
  if (marker !== '' && room >= marker.length + 1) return `${title.slice(0, room - marker.length - 1)}…${marker}`
  return `${title}${marker}`.slice(0, room - 1) + '…'
}

// The cells of a drawn row: the row itself and its cells.
const rowOf = (left: Node, id: number): Node => nodes(left, 'Box').find(box => box.key === `item-${id}`) as Node
const cellsOf = (left: Node, id: number): Node[] => rowOf(left, id).children as Node[]

// One kind of control in one state, drawn as a row of a list whose rows are laid out in `layoutWidth` columns: one row of three cells, none under another;
// the prefix; the title's label in a box that shrinks, the title cut by hand to the room the prefix and the control cell leave it; the control cell of the
// layout's width with the state's control at its start, a pressed answer in a box of the layout's answer width holding the answer cut by hand to it; the buttons the
// state draws under the keys it draws them under; and no Button in the list holding a Text but the pressed button of an armed state, which holds the one green bold Text
// that is its label, set never to wrap, in a box as wide as the label. It returns the title's label and the control cell's width, which every state of a kind shares.
// `squeezed`: the row is in a squeezed list, which starts its ladder at the third rung: every pressed control is its mark and undo button, with no box for an answer.
const checkRow = (left: Node, layoutWidth: number, row: Item, state: KindState, digits: number, where: string, squeezed = false): { label: string; width: number } => {
  const id = row.id
  const laid = rowLayout(rowTexts(row, view().windowMs), layoutWidth, squeezed)
  if (squeezed) expect(laid.rung, where).toBe(3)
  expect(rowOf(left, id).flexDirection, where).toBeUndefined()
  const cells = cellsOf(left, id)
  expect(
    cells.map(cell => cell.type),
    where,
  ).toEqual(['Box', 'Box', 'Box'])
  const [prefix, titleCell, controlCell] = cells as [Node, Node, Node]
  expect(prefix, where).toMatchObject({ flexShrink: 0 })
  const prefixColumns = displayColumns(shown(prefix))
  expect(prefixColumns, where).toBe(digits + 4)
  // The title: a button in a box that shrinks, its label the one-line title cut to the room the prefix and the control cell leave it.
  expect(titleCell, where).toMatchObject({ flexShrink: 1 })
  expect(
    (titleCell.children as Node[]).map(kid => [kid.type, kid.key]),
    where,
  ).toEqual([['Button', `title-${id}`]])
  const label = String((titleCell.children as Node[])[0]?.label)
  const room = Math.max(1, layoutWidth - prefixColumns - Number(controlCell.width))
  const marker = row.options.length > 0 ? ' […]' : ''
  expect(label, where).toBe(labelBy(row.title.replace(/\s*\n\s*/g, ' '), marker, room))
  expect(displayColumns(label), where).toBeLessThanOrEqual(room)
  expect(controlCell.width, where).toBe(laid.control)
  expect(laid.room, where).toBe(room)
  // The control cell: of the control column's width, never shrunk, the state's control after a space at its start (none for a decision still open).
  expect(controlCell, where).toMatchObject({ flexShrink: 0 })
  const want = state.text(laid.answer, laid.rung === 3)
  const kids = controlCell.children as Node[]
  if (want === '') {
    expect(kids, where).toEqual([])
  } else {
    expect(kids[0], where).toEqual({ type: 'Text', children: [' '] })
    expect(shown(controlCell), where).toBe(` ${want}`)
    expect(displayColumns(shown(controlCell)), where).toBeLessThanOrEqual(Number(controlCell.width))
  }
  // The buttons of the control cell, by key, in drawing order.
  expect(
    nodes(controlCell, 'Button').map(button => button.key),
    where,
  ).toEqual(state.keys(id, laid.rung === 3))
  if (state.text(laid.answer, laid.rung === 3) === '✓ sent') {
    expect(
      nodes(controlCell, 'Button').map(button => [button.label, button.plain, button.dimColor, typeof button.onPress]),
      where,
    ).toEqual([['✓', true, true, 'function'], ['sent', true, true, 'function']])
  }
  // A pressed answer sits in a box of the row's answer width, or its own width when that is smaller, and is cut to it. A squeezed pressed control has no box
  // and no answer text. An armed state's one box is its pressed button's, as wide as the label.
  const armed = state.armed !== undefined && laid.rung !== 3
  if (armed) {
    const text = state.armed?.(laid.answer) as string
    const boxes = nodes(controlCell, 'Box').filter(box => box !== controlCell && box.width !== undefined)
    expect(boxes, where).toHaveLength(1)
    expect(boxes[0], where).toMatchObject({ width: displayColumns(text), flexShrink: 0 })
    expect(boxes[0]?.children, where).toEqual([nodes(controlCell, 'Button')[0]])
    const pressed = nodes(controlCell, 'Button')[0] as Node
    expect(pressed, where).toMatchObject({ plain: true })
    expect(pressed.label, where).toBeUndefined()
    expect(pressed.children, where).toHaveLength(1)
    const label = (pressed.children as Node[])[0] as Node
    expect(label, where).toMatchObject({ type: 'Text', color: 'green', bold: true, wrap: 'truncate-end' })
    expect(shown(label), where).toBe(text)
  } else if (state.answer !== null && laid.rung !== 3) {
    const boxes = nodes(controlCell, 'Box').filter(box => box !== controlCell && box.width !== undefined)
    expect(boxes, where).toHaveLength(1)
    expect(boxes[0], where).toMatchObject({ width: Math.min(state.answer.length, laid.answer), flexShrink: 0 })
    expect(shown(boxes[0]), where).toBe(cutA(state.answer, laid.answer))
  } else if (state.answer !== null) {
    expect(nodes(controlCell, 'Box').filter(box => box !== controlCell && box.width !== undefined), where).toEqual([])
    expect(shown(controlCell), where).not.toContain(state.answer)
  }
  // No button holds a text but an armed state's pressed button.
  const holders = nodes(left, 'Button').filter(button => nodes(button, 'Text').length > 0)
  expect(holders.map(button => button.key), `${where}: the buttons holding a text`).toEqual(armed ? [state.keys(id, false)[0]] : [])
  return { label, width: Number(controlCell.width) }
}

// Every kind of control in every state, as a row of a list of each of `lists` columns, at an id of `digits` digits and for each title.
const sweep = (where: Where, lists: number[], titles: string[], digits: number): void => {
  const id = Number('1'.repeat(digits))
  for (const kind of KINDS) {
    for (const title of titles) {
      for (const list of lists) {
        const layout = where === FULL ? list : list - 1
        const labels = new Set<string>()
        const widths = new Set<number>()
        for (const state of kind.states) {
          const name = `${kind.name}, ${state.name}, ${digits} digits, list of ${list} ${where}, ${JSON.stringify(title)}`
          const row: Item = { ...at(id, false), title, ...kind.base, ...state.over }
          const drawnList = humanList({ items: [row], next: id + 1, term: TERM }, list, where)
          expect(drawnList.layout, name).toBe(layout)
          if (where !== FULL) expect(drawnList.left, name).toMatchObject({ type: 'Box', flexDirection: 'column', width: list, paddingRight: 1 })
          else expect(drawnList.left.width, name).toBeUndefined()
          const drawnRow = checkRow(drawnList.left, layout, row, state, digits, name, where === SQUEEZED)
          labels.add(drawnRow.label)
          widths.add(drawnRow.width)
        }
        // A press, an undo and the window's end move nothing: the title's label and the control cell's width are the same in every state, so the control
        // starts on the same column throughout.
        expect(labels.size, `${kind.name}, ${digits} digits, list of ${list} ${where}: title labels`).toBe(1)
        expect(widths.size, `${kind.name}, ${digits} digits, list of ${list} ${where}: control cells`).toBe(1)
      }
    }
  }
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, k) => from + k)

for (const digits of [1, 2, 3, 4]) {
  test(`every kind of control in every state, at an id of ${digits} digit${digits === 1 ? '' : 's'} and a full-width list of 20 to 63, with a title longer than the list and one holding a line break: the row is one line of three cells, the title is cut to its room, and the control starts on the same column in every state`, { timeoutMs: 60000 }, () => {
    sweep(FULL, range(20, 63), [LONG, BROKEN], digits)
  })

  test(`every kind of control in every state, at an id of ${digits} digit${digits === 1 ? '' : 's'} and a squeezed list of 20 to 63 beside the Claude column, with a title longer than the list and one holding a line break: the row is one line of three cells, the title is cut to its room, the control starts on the same column in every state, and every pressed control is its mark and undo button with no answer text`, { timeoutMs: 60000 }, () => {
    sweep(SQUEEZED, range(20, 63), [LONG, BROKEN], digits)
  })

  test(`every kind of control in every state, at an id of ${digits} digit${digits === 1 ? '' : 's'} and a list of 64 to 120 beside the Claude column and full width: the row is one line of three cells, the title is cut to its room, and the control starts on the same column in every state`, { timeoutMs: 60000 }, () => {
    sweep(BESIDE, range(64, 120), [LONGER], digits)
    sweep(FULL, range(64, 120), [LONGER], digits)
  })
}

// The open mark: `▸` in the `suggestion` colour, in the first of the two columns before the id, on the row of the item `view.openItem` names. A row's prefix is its first cell while it draws one.
const OPEN_MARK = '▸'
const prefixCellOf = (tree: unknown, id: number): Node => (rowOf(tree as Node, id).children as Node[])[0] as Node
const drawsOpenMark = (node: unknown): boolean => nodes(node, 'Text').some(text => text.color === 'suggestion' && shown(text) === OPEN_MARK)
const markedRows = (tree: unknown): number[] =>
  nodes(tree, 'Box')
    .filter(box => String(box.key).startsWith('item-') && drawsOpenMark(box))
    .map(box => Number(String(box.key).slice('item-'.length)))

test('the band marks the row of the item the pane is open on with ▸ in the suggestion colour, in the column the unread dot takes and as a text of its own, so the id keeps its bold or dim style; no other row has the mark', () => {
  const three: Store = { items: [at(1, true), at(2, false), at(3, false)], next: 4, term: null }
  for (const [openItem, bold] of [[1, true], [2, false], [3, false]] as const) {
    const tree = band(table, handlers, three, { ...view(), openItem })
    expect(markedRows(tree), `#${openItem} open`).toEqual([openItem])
    expect(prefixCellOf(tree, openItem), `#${openItem} open`).toEqual({
      type: 'Box',
      flexShrink: 0,
      children: [{ type: 'Text', color: 'suggestion', children: [OPEN_MARK] }, { type: 'Text', bold, dimColor: !bold, children: [` #${openItem} `] }],
    })
    for (const other of [1, 2, 3].filter(id => id !== openItem)) expect(shown(prefixCellOf(tree, other)), `#${other} beside #${openItem} open`).toBe(`  #${other} `)
  }
})

test('the open mark takes the unread dot\'s column and wins it: a marked unread row draws ▸ and no dot, an unread row beside it keeps its dot, and the mark is as wide as the dot', () => {
  const unread: Item = { ...at(1, false), unread: true }
  const store: Store = { items: [unread, { ...at(2, false), unread: true }, at(3, false)], next: 4, term: null }
  const tree = band(table, handlers, store, { ...view(), openItem: 1 })
  expect(shown(prefixCellOf(tree, 1))).toBe('▸ #1 ')
  expect(shown(prefixCellOf(tree, 2))).toBe('• #2 ')
  expect(shown(prefixCellOf(tree, 3))).toBe('  #3 ')
  // The layout measures the prefix as `rowTexts` has it, whose first column is the dot: the mark as drawn is as many columns, and so is the whole prefix.
  const dot = rowTexts(unread, 3000).prefix.charAt(0)
  expect(dot).toBe('•')
  const mark = shown((prefixCellOf(tree, 1).children as Node[])[0])
  expect(displayColumns(mark)).toBe(displayColumns(dot))
  expect(displayColumns(shown(prefixCellOf(tree, 1)))).toBe(displayColumns(rowTexts(unread, 3000).prefix))
})

test('no row is marked when the view names no open item, an item not in the list, or an item the band folds into its summary row: the band is then the one drawn with no open item, summary row included', () => {
  const store = humans(12)
  const props = { ...view(), maxRows: 10 }
  const plain = band(table, handlers, store, props)
  const drawnIds = nodes(plain, 'Button').filter(b => String(b.key).startsWith('title-')).map(b => Number(String(b.key).slice('title-'.length)))
  const folded = store.items.map(it => it.id).filter(id => !drawnIds.includes(id))
  // The list folds, so there is a summary row and items it holds; a row the band draws is marked when it is named.
  expect(nodes(plain, 'Button').some(b => b.key === 'band-more')).toBe(true)
  expect(folded.length).toBeGreaterThan(0)
  expect(markedRows(band(table, handlers, store, { ...props, openItem: drawnIds[0] }))).toEqual([drawnIds[0]])
  for (const openItem of [undefined, 99, ...folded]) {
    expect(markedRows(band(table, handlers, store, { ...props, openItem })), `open item ${openItem}`).toEqual([])
    sameTree(band(table, handlers, store, { ...props, openItem }), plain, `open item ${openItem}`)
  }
})

test('the Claude column is drawn as it is whatever item is open: the mark on a human row changes nothing beside it', () => {
  const todo = [...flight(2), ...queue(3)]
  const open = drawn(humans(2), todo, 120, 50, false, '', 1)
  expect(markedRows(open)).toEqual([1])
  sameTree(columnsOf(open)[1], columnsOf(drawn(humans(2), todo, 120))[1])
})

test('a row too narrow to draw its prefix draws no mark: it is the row drawn with no open item', () => {
  const store: Store = { items: [at(12, false)], next: 13, term: null }
  // The id 12 makes the prefix six columns, and a list of six leaves the title no column beside it (rowLayout): the row is its title alone.
  const marked = drawn(store, [], 6, 50, false, '', 12)
  expect(cellsOf(marked, 12).map(cell => cell.type)).toEqual(['Box'])
  expect(markedRows(marked)).toEqual([])
  sameTree(marked, drawn(store, [], 6))
})

// What the open mark leaves of a row: every cell but the prefix is the one drawn with no open item, and the prefix is the unmarked prefix with the mark in the unread column, as wide.
const checkMarked = (plain: Node, marked: Node, id: number, where: string): void => {
  const was = cellsOf(plain, id)
  const now = cellsOf(marked, id)
  expect(markedRows(marked), where).toEqual([id])
  expect(now.length, where).toBe(was.length)
  expect(now[0], where).toMatchObject({ type: 'Box', flexShrink: 0 })
  expect(shown(now[0]), where).toBe(`${OPEN_MARK}${shown(was[0]).slice(1)}`)
  expect(displayColumns(shown(now[0])), where).toBe(displayColumns(shown(was[0])))
  sameTree(now.slice(1), was.slice(1), where)
}

// `sweep`'s rows, each drawn with and without the mark, in a list of each of `lists` columns.
const markSweep = (where: Where, lists: number[], titles: string[], digits: number): void => {
  const id = Number('1'.repeat(digits))
  for (const kind of KINDS) {
    for (const state of kind.states) {
      for (const title of titles) {
        for (const list of lists) {
          const alone: Store = { items: [{ ...at(id, false), title, ...kind.base, ...state.over }], next: id + 1, term: TERM }
          const name = `${kind.name}, ${state.name}, ${digits} digits, list of ${list} ${where}, ${JSON.stringify(title)}`
          checkMarked(humanList(alone, list, where).left, humanList(alone, list, where, 1000, id).left, id, name)
        }
      }
    }
  }
}

for (const digits of [1, 2, 3, 4]) {
  test(`the open mark moves nothing at an id of ${digits} digit${digits === 1 ? '' : 's'}: in a full-width list of 20 to 63, a squeezed one of 20 to 63, and a list of 64 to 120 beside the Claude column and full width, every kind of control in every state is drawn as it is with no mark but for its prefix, which has the same display columns`, { timeoutMs: 60000 }, () => {
    markSweep(FULL, range(20, 63), [LONG, BROKEN], digits)
    markSweep(SQUEEZED, range(20, 63), [LONG, BROKEN], digits)
    markSweep(BESIDE, range(64, 120), [LONGER], digits)
    markSweep(FULL, range(64, 120), [LONGER], digits)
  })
}

test('a title that fits its room is drawn whole, and the control follows it one blank after: nothing is cut in a list of 64 or more for a short title, and the row\'s text is the id, the title, a space and the control', () => {
  for (const [name, store, text] of [
    ['a plain to-do', { items: [at(12, false)], next: 13, term: null }, '  #12 Pick a db [✓]'],
    ['a yes/no', { items: [yesNo({ id: 12, blocking: false })], next: 13, term: null }, '  #12 Pick a db [✓] [✗]'],
    ['a to-do labelled at 24 columns', { items: [{ ...at(12, false), doneLabel: LABEL }], next: 13, term: null }, `  #12 Pick a db [✓ ${LABEL}]`],
    ['a decision', { items: [{ ...at(12, false), options: choicesOf(OPTION) }], next: 13, term: null }, '  #12 Pick a db […]'],
  ] as [string, Store, string][]) {
    for (const [where, list] of [[BESIDE, 64], [BESIDE, 70], [FULL, 64], [FULL, 100], [FULL, 120]] as const) {
      const row = rowOf(humanList(store, list, where).left, 12)
      expect(shown(row).trimEnd(), `${name}, ${list} ${where}`).toBe(text)
    }
  }
})

test('pressing the control of a to-do whose label is cut passes the whole label on, and the undo of its pressed control undoes', () => {
  const calls: [number, string | null][] = []
  const sentNow: number[] = []
  const undone: number[] = []
  const press: Handlers = { ...handlers, done: (id, answer) => void calls.push([id, answer]), sendNow: id => void sentNow.push(id), undo: id => void undone.push(id) }
  const labelled: Item = { ...at(1, false), doneLabel: LABEL }
  const columns = 38
  const open = band(table, press, { items: [labelled], next: 2, term: null }, { ...view(), claude: { items: [], columns } })
  const control = nodes(open, 'Button').find(b => b.key === 'done-1')
  // The id takes 5 and the title keeps 10 of the 38 columns, so the control column is 23 columns at most: the armed control, the widest state, is the label and 11 columns
  // more, so the label is cut to 11 columns.
  expect(control?.label).toBe('[✓ Go with sq…]')
  ;(control?.onPress as () => void)()
  const pressed = band(table, press, { items: [{ ...labelled, ...waiting(LABEL) }], next: 2, term: null }, { ...view(), claude: { items: [], columns } })
  expect(shown(cellsOf(pressed as Node, 1)[2])).toBe(' [✓ Go with sq…] [↶ 5s]')
  expect(nodes(pressed, 'Button').map(b => b.key)).toEqual(['title-1', 'done-1', 'undo-1'])
  // The armed button sends now; the undo button undoes; neither is the done handler's press.
  ;(nodes(pressed, 'Button').find(b => b.key === 'done-1')?.onPress as () => void)()
  ;(nodes(pressed, 'Button').find(b => b.key === 'undo-1')?.onPress as () => void)()
  expect(calls).toEqual([[1, LABEL]])
  expect(sentNow).toEqual([1])
  expect(undone).toEqual([1])
})

test('a squeezed pressed control is its mark and its undo button, for a yes/no\'s no a cross: `✓ [↶ 5s]` and `✗ [↶ 5s]` in a full-width list of 25, whatever the answer, a reply included', () => {
  const rows: [string, Item, string][] = [
    ['a plain to-do', { ...at(1, false), ...waiting(null) }, `✓ ${UNDO}`],
    ['a to-do pressed with its label', { ...at(1, false), doneLabel: LABEL, ...waiting(LABEL) }, `✓ ${UNDO}`],
    ['a yes/no pressed yes', yesNo({ id: 1, blocking: false, ...waiting('yes') }), `✓ ${UNDO}`],
    ['a yes/no pressed no', yesNo({ id: 1, blocking: false, ...waiting('no') }), `✗ ${UNDO}`],
    ['a reply', { ...at(1, false), ...waiting('Not yet', true) }, `✓ ${UNDO}`],
    ['a decision pressed with an option', { ...at(1, false), options: choicesOf(OPTION), ...waiting(OPTION) }, `✓ ${UNDO}`],
  ]
  for (const [name, row, control] of rows) {
    const left = drawn({ items: [row], next: 2, term: null }, [], 25)
    expect(shown(cellsOf(left, 1)[2]), name).toBe(` ${control}`)
    const cell = cellsOf(left, 1)[2] as Node
    expect(nodes(cell, 'Box').filter(box => box !== cell && box.width !== undefined), name).toEqual([])
    // The list is not squeezed, but its row is at the third rung: today's pressed text with the undo button under its own key, and no armed button holding a text.
    expect(nodes(cell, 'Button').map(b => b.key), name).toEqual(['undo-1'])
    expect(nodes(left, 'Button').filter(b => nodes(b, 'Text').length > 0), name).toEqual([])
  }
})

// The display column the button under `key` starts on in a drawn subtree: the columns of everything drawn before it, a text and a button's label alike.
const columnOf = (root: unknown, key: string): number => {
  let columns = 0
  let found = -1
  const walk = (node: unknown): void => {
    if (found >= 0) return
    if (typeof node === 'string') {
      columns += displayColumns(node)
      return
    }
    const n = node as Node
    if (n.type === 'Button' && n.key === key) {
      found = columns
      return
    }
    if (n.type === 'Button' && n.label !== undefined) {
      columns += displayColumns(String(n.label))
      return
    }
    for (const child of n.children ?? []) walk(child)
  }
  walk(root)
  return found
}

// The kinds that draw an armed control while their window is unchanged, each pressed: the item's fields, the key the pressed button keeps, which is its open key, the keys that
// must not be drawn, and the label it shows.
const ARMED: { name: string; over: Partial<Item>; key: string; absent: string[]; label: string }[] = [
  { name: 'a plain to-do', over: waiting(null), key: 'done-1', absent: ['yes-1', 'no-1'], label: '[✓]' },
  { name: 'a labelled to-do', over: { doneLabel: LABEL, ...waiting(LABEL) }, key: 'done-1', absent: ['yes-1', 'no-1'], label: `[✓ ${LABEL}]` },
  { name: 'a yes/no pressed yes', over: { yesno: true, ...waiting('yes') }, key: 'yes-1', absent: ['no-1', 'done-1'], label: '[✓]' },
  { name: 'a yes/no pressed no', over: { yesno: true, ...waiting('no') }, key: 'no-1', absent: ['yes-1', 'done-1'], label: '[✗]' },
]

test('an armed control is the pressed button under its open key, its label one green bold text that never wraps, then the undo button under its own key: the first sends now and the second undoes', () => {
  const calls: string[] = []
  const press: Handlers = { ...handlers, done: id => void calls.push(`done ${id}`), sendNow: id => void calls.push(`send now ${id}`), undo: id => void calls.push(`undo ${id}`) }
  const undoColumns = new Map<string, number>()
  for (const kind of ARMED) {
    const tree = band(table, press, { items: [{ ...at(1, false), ...kind.over }], next: 2, term: null }, { ...view(), claude: { items: [], columns: 120 } })
    const cell = cellsOf(tree as Node, 1)[2] as Node
    const buttons = nodes(cell, 'Button')
    expect(buttons.map(b => b.key), kind.name).toEqual([kind.key, 'undo-1'])
    const [pressed, undoButton] = buttons as [Node, Node]
    // The pressed button: plain, with no label of its own and one text child, in a box of the label's width that does not shrink.
    expect(pressed, kind.name).toMatchObject({ type: 'Button', plain: true })
    expect(pressed.label, kind.name).toBeUndefined()
    expect(pressed.children, kind.name).toEqual([{ type: 'Text', color: 'green', bold: true, wrap: 'truncate-end', children: [kind.label] }])
    expect(
      nodes(cell, 'Box').find(box => (box.children ?? []).includes(pressed)),
      kind.name,
    ).toMatchObject({ width: displayColumns(kind.label), flexShrink: 0, children: [pressed] })
    // The undo button is after it, and keeps its width.
    expect(undoButton, kind.name).toMatchObject({ plain: true, label: '[↶ 5s]' })
    expect(nodes(cell, 'Box').find(box => (box.children ?? []).includes(undoButton)), kind.name).toMatchObject({ flexShrink: 0 })
    // No button is drawn under a mark the row does not have.
    for (const key of kind.absent) expect(buttonKeys(tree).includes(key), `${kind.name}: ${key}`).toBe(false)
    ;(pressed.onPress as () => void)()
    ;(undoButton.onPress as () => void)()
    expect(calls, kind.name).toEqual(['send now 1', 'undo 1'])
    calls.length = 0
    undoColumns.set(kind.name, columnOf(cell, 'undo-1'))
  }
  // The undo button starts on one column whichever mark of a yes/no was pressed: the leading space, the two marks' cells, the other's blank, and a space.
  expect(undoColumns.get('a yes/no pressed yes')).toBe(1 + 3 + 4 + 1)
  expect(undoColumns.get('a yes/no pressed no')).toBe(1 + 4 + 3 + 1)
  expect(undoColumns.get('a plain to-do')).toBe(1 + 3 + 1)
  expect(undoColumns.get('a labelled to-do')).toBe(1 + displayColumns(`[✓ ${LABEL}]`) + 1)
})

test('no button holds a text in the band or the pane but an armed control\'s pressed button or a reply\'s send now, which hold exactly one, in the one style, send now only `[send now]`: in every kind and state, at every width and in the pane', () => {
  for (const kind of KINDS) {
    for (const state of kind.states) {
      const alone: Store = { items: [{ ...at(1, false), ...kind.base, ...state.over }], next: 2, term: null }
      // The pane draws a decision's chosen option armed too, under its open key: the recommended option is the first drawn, and the pressed states of a decision answer it. It draws a reply's
      // unchanged window armed whatever the kind, the one button that holds a text then `[send now]`; the band draws a reply as it always did.
      const chosen = kind.base.options !== undefined && state.over.state === 'done-waiting' && state.over.replied !== true ? 'answer-1-0' : null
      const replying = state.over.state === 'done-waiting' && state.over.replied === true
      const armedInPane = state.armed !== undefined ? (state.keys(1, false)[0] as string) : replying ? 'send-1' : chosen
      const trees: [string, unknown, string | null][] = [
        ['the band with no width', band(table, handlers, alone, view()), state.armed !== undefined ? (state.keys(1, false)[0] as string) : null],
        ['the band at 120 columns', band(table, handlers, alone, { ...view(), claude: { items: [], columns: 120 } }), state.armed !== undefined ? (state.keys(1, false)[0] as string) : null],
        ['the band at 25 columns, the third rung', band(table, handlers, alone, { ...view(), claude: { items: [], columns: 25 } }), null],
        ['the pane', pane(table, handlers, alone, { ...view(), selected: 1 }), armedInPane],
        ['the pane with an input', pane(withInput, handlers, alone, { ...view(), selected: 1 }), armedInPane],
      ]
      for (const [where, tree, armedKey] of trees) {
        const name = `${kind.name}, ${state.name}, ${where}`
        const holders = nodes(tree, 'Button').filter(b => nodes(b, 'Text').length > 0)
        expect(
          holders.map(b => b.key),
          name,
        ).toEqual(armedKey === null ? [] : [armedKey])
        for (const holder of holders) {
          expect(holder.children, name).toHaveLength(1)
          // A decision's option is a row of the pane that wraps as its open label does, so its text is not set to cut; every other text is set never to wrap.
          expect(holder.children?.[0], name).toMatchObject({ type: 'Text', color: 'green', bold: true })
          expect((holder.children?.[0] as Node).wrap, name).toBe(String(holder.key).startsWith('answer-') ? undefined : 'truncate-end')
          if (holder.key === 'send-1') expect(shown(holder), name).toBe('[send now]')
        }
      }
    }
  }
})

test('a row\'s title is cut to the same text open, armed, changed, sent and undone, in every kind and at widths of 40, 64, 80 and 120, alone and beside the Claude column', () => {
  const noted: Turn[] = [{ speaker: 'agent', words: 'Noted.' }]
  const kinds: [string, Partial<Item>, string | null][] = [
    ['a plain to-do', {}, null],
    ['a labelled to-do', { doneLabel: LABEL }, LABEL],
    ['a yes/no pressed yes', { yesno: true }, 'yes'],
    ['a yes/no pressed no', { yesno: true }, 'no'],
    ['a decision', { options: choicesOf(OPTION) }, OPTION],
  ]
  for (const [name, base, answer] of kinds) {
    const open: Item = { ...at(1, false), ...base, title: LONGER }
    const asStore = (one: Item): Store => ({ items: [one], next: 2, term: null })
    const states: [string, Item][] = [
      ['open', open],
      ['armed', { ...open, ...waiting(answer) }],
      ['changed by an agent turn', { ...open, ...waiting(answer), windowTurns: noted }],
      ['changed by an update', { ...open, ...waiting(answer), windowChanged: true }],
      ['sent', { ...open, state: 'done-pending', answer, pressedAt: null }],
      ['undone', undo(press(asStore(open), 1, 0, answer), 1).items[0] as Item],
    ]
    expect(states[5]?.[1], `${name}: an undone item is the open one`).toEqual(open)
    for (const columns of [40, 64, 80, 120]) {
      for (const todo of [[], queue(1)]) {
        const titles = new Set(
          states.map(([, one]) => {
            const tree = drawn(asStore(one), todo, columns)
            return String(nodes(tree, 'Button').find(b => b.key === 'title-1')?.label)
          }),
        )
        expect(titles.size, `${name}, ${columns} columns, ${todo.length === 0 ? 'alone' : 'beside the column'}: ${[...titles].join(' | ')}`).toBe(1)
      }
    }
  }
})

test('a changed window, a reply, a pressed decision and a row at the third rung in a list that is not squeezed draw today\'s pressed control: its undo button under `undo-<id>` and no armed button', () => {
  const noted: Turn[] = [{ speaker: 'agent', words: 'Noted.' }]
  const rows: [string, Item, string][] = [
    ['a to-do whose window took an agent turn', { ...at(1, false), ...waiting(null), windowTurns: noted }, `✓ ${UNDO}`],
    ['a labelled to-do whose window an update changed', { ...at(1, false), doneLabel: LABEL, ...waiting(LABEL), windowChanged: true }, `✓ ${LABEL} ${UNDO}`],
    ['a yes/no pressed no whose window took an agent turn', yesNo({ id: 1, blocking: false, ...waiting('no'), windowTurns: noted }), `✗ no ${UNDO}`],
    ['a reply', { ...at(1, false), ...waiting('Not yet', true) }, `✓ replied ${UNDO}`],
    ['a yes/no replied to', yesNo({ id: 1, blocking: false, ...waiting('no', true) }), `✓ replied ${UNDO}`],
    ['a decision pressed with an option', { ...at(1, false), options: choicesOf(OPTION), ...waiting(OPTION) }, `✓ ${OPTION} ${UNDO}`],
  ]
  for (const [name, row, text] of rows) {
    const one: Store = { items: [row], next: 2, term: null }
    for (const [where, tree] of [
      ['a band with no width', band(table, handlers, one, view())],
      ['a band of 120', drawn(one, [], 120)],
    ] as [string, Node][]) {
      const cell = cellsOf(tree, 1)[2] as Node
      expect(shown(cell), `${name}, ${where}`).toBe(` ${text}`)
      expect(nodes(cell, 'Button').map(b => b.key), `${name}, ${where}`).toEqual(['undo-1'])
      expect(nodes(tree, 'Button').filter(b => nodes(b, 'Text').length > 0), `${name}, ${where}`).toEqual([])
    }
  }
  // The row is at the third rung in a list of 25 that is not squeezed: a plain to-do, a labelled one and a yes/no's yes and no each draw the squeezed text.
  for (const [name, over, mark] of [
    ['a plain to-do', waiting(null), '✓'],
    ['a labelled to-do', { doneLabel: LABEL, ...waiting(LABEL) }, '✓'],
    ['a yes', { yesno: true, ...waiting('yes') }, '✓'],
    ['a no', { yesno: true, ...waiting('no') }, '✗'],
  ] as [string, Partial<Item>, string][]) {
    const left = drawn({ items: [{ ...at(1, false), ...over }], next: 2, term: null }, [], 25)
    const cell = cellsOf(left, 1)[2] as Node
    expect(shown(cell), name).toBe(` ${mark} ${UNDO}`)
    expect(nodes(cell, 'Button').map(b => b.key), name).toEqual(['undo-1'])
    expect(nodes(left, 'Button').filter(b => nodes(b, 'Text').length > 0), name).toEqual([])
  }
})

test('a sent row is two inert dim buttons, a check under the key its pressed row\'s control had and `sent` under the undo\'s: a yes or a no under its mark, every other item under `done-<id>`, a reply included, and the keys its pressed row drew are all kept', () => {
  const rows: [string, Partial<Item>, string][] = [
    ['a yes', { yesno: true, answer: 'yes' }, 'yes-1'],
    ['a no', { yesno: true, answer: 'no' }, 'no-1'],
    ['a to-do', { answer: null }, 'done-1'],
    ['a labelled to-do', { doneLabel: LABEL, answer: LABEL }, 'done-1'],
    ['a labelled to-do whose label reads yes', { doneLabel: 'yes', answer: 'yes' }, 'done-1'],
    ['a yes/no replied to with yes', { yesno: true, answer: 'yes', replied: true }, 'done-1'],
    ['a yes/no replied to with no', { yesno: true, answer: 'no', replied: true }, 'done-1'],
    ['a to-do replied to', { answer: 'Use sqlite', replied: true }, 'done-1'],
    ['a decision', { options: choicesOf(OPTION), answer: OPTION }, 'done-1'],
  ]
  const calls: string[] = []
  const press: Handlers = {
    pick: () => void calls.push('pick'),
    done: () => void calls.push('done'),
    sendNow: () => void calls.push('send now'),
    undo: () => void calls.push('undo'),
    more: () => void calls.push('more'),
    reply: () => void calls.push('reply'),
    copy: () => void calls.push('copy'),
    backlog: () => void calls.push('backlog'),
    stamp: () => void calls.push('stamp'),
  }
  for (const [name, over, mark] of rows) {
    const sent: Item = { ...at(1, false), ...over, state: 'done-pending', pressedAt: null }
    const pressed: Item = { ...sent, state: 'done-waiting', pressedAt: 0 }
    const store: Store = { items: [sent], next: 2, term: null }
    const draws: [string, Node][] = [
      ['a band with no width', band(table, press, store, view()) as Node],
      ['a band of 120', band(table, press, store, { ...view(), claude: { items: [], columns: 120 } }) as Node],
      ['a band of 25', band(table, press, store, { ...view(), claude: { items: [], columns: 25 } }) as Node],
    ]
    for (const [where, tree] of draws) {
      const cell = cellsOf(tree, 1)[2] as Node
      const buttons = nodes(cell, 'Button')
      expect(buttons.map(b => [b.key, b.label, b.plain, b.dimColor]), `${name}, ${where}`).toEqual([[mark, '✓', true, true], ['undo-1', 'sent', true, true]])
      expect(shown(cell), `${name}, ${where}`).toBe(' ✓ sent')
      // Inert: pressing either calls no handler.
      for (const button of buttons) (button.onPress as () => void)()
      expect(calls, `${name}, ${where}`).toEqual([])
    }
    // Every key its pressed row drew is a key of the sent row.
    for (const [where, build] of [
      ['a band with no width', (one: Item) => band(table, press, { items: [one], next: 2, term: null }, view())],
      ['a band of 120', (one: Item) => band(table, press, { items: [one], next: 2, term: null }, { ...view(), claude: { items: [], columns: 120 } })],
      ['a band of 25', (one: Item) => band(table, press, { items: [one], next: 2, term: null }, { ...view(), claude: { items: [], columns: 25 } })],
    ] as [string, (one: Item) => unknown][]) {
      for (const key of buttonKeys(build(pressed))) expect(buttonKeys(build(sent)), `${name}, ${where}: ${key}`).toContain(key)
    }
    // The pane draws the sent item with the same two buttons in one row, and asks for the rows it draws.
    const paneTree = pane(withInput, press, store, { ...view(), selected: 1 }) as Node
    const control = (paneTree.children as Node[]).at(-1) as Node
    expect(nodes(control, 'Button').map(b => [b.key, b.label, b.plain, b.dimColor]), `${name}, the pane`).toEqual([[mark, '✓', true, true], ['undo-1', 'sent', true, true]])
    expect(shown(control), `${name}, the pane`).toBe('✓ sent')
    expect(paneRows(sent), `${name}, the pane`).toBe(drawnRows(paneTree))
  }
})

test('the key a band undo puts the ring on is read from the item as it stood in its window: a yes/no\'s mark pressed, a yes/no replied to takes its first mark whatever it was replied, and a to-do takes its button whatever its label or reply reads; a decision has none in the band', () => {
  const target = (over: Partial<Item>): string | null => ringKey({ ...at(1, false), ...over }, 'band', 'undo')
  expect(target({ yesno: true, ...waiting('no') })).toBe('no-1')
  expect(target({ yesno: true, ...waiting('yes') })).toBe('yes-1')
  expect(target({ yesno: true, ...waiting('no', true) })).toBe('yes-1')
  expect(target({ yesno: true, ...waiting('yes', true) })).toBe('yes-1')
  expect(target(waiting(null))).toBe('done-1')
  expect(target({ doneLabel: LABEL, ...waiting(LABEL) })).toBe('done-1')
  expect(target({ doneLabel: 'yes', ...waiting('yes') })).toBe('done-1')
  expect(target({ doneLabel: 'no', ...waiting('no') })).toBe('done-1')
  expect(target(waiting('yes', true))).toBe('done-1')
  expect(target(waiting('Use sqlite', true))).toBe('done-1')
  // A window an agent turn or an update changed reopens to the same control.
  expect(target({ yesno: true, ...waiting('no'), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('no-1')
  expect(target({ ...waiting(null), windowChanged: true })).toBe('done-1')
  // The id is the item's.
  expect(ringKey({ ...at(14, false), yesno: true, ...waiting('no') }, 'band', 'undo')).toBe('no-14')
  // A decision's answers are in the pane alone: the band has no control to put the ring on.
  expect(target({ options: choicesOf(OPTION), ...waiting(OPTION) })).toBeNull()
  expect(target({ options: choicesOf(OPTION), ...waiting('Use mysql', true) })).toBeNull()
})

test('the key an undo in the pane puts the ring on is the control the answer came from, as the pane draws it: a decision\'s option by its place in the drawn order, a yes/no\'s mark, a to-do\'s check, and for a reply the field it came from, `reply-<id>`; an answer the options no longer hold names none', () => {
  const target = (over: Partial<Item>): string | null => ringKey({ ...at(1, false), ...over }, 'pane', 'undo')
  // THREE draws postgres (the recommended one) first, then sqlite and mysql, whichever order they were filed in.
  expect(target({ options: THREE, ...waiting('Use postgres') })).toBe('answer-1-0')
  expect(target({ options: THREE, ...waiting('Use sqlite') })).toBe('answer-1-1')
  expect(target({ options: THREE, ...waiting('Use mysql') })).toBe('answer-1-2')
  expect(target({ yesno: true, ...waiting('no') })).toBe('no-1')
  expect(target({ yesno: true, ...waiting('yes') })).toBe('yes-1')
  expect(target(waiting(null))).toBe('done-1')
  expect(target({ doneLabel: LABEL, ...waiting(LABEL) })).toBe('done-1')
  expect(target({ doneLabel: 'yes', ...waiting('yes') })).toBe('done-1')
  // A window an agent turn or an update changed reopens to the same control.
  expect(target({ options: THREE, ...waiting('Use sqlite'), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('answer-1-1')
  expect(target({ yesno: true, ...waiting('no'), windowChanged: true })).toBe('no-1')
  // The id is the item's.
  expect(ringKey({ ...at(14, false), options: THREE, ...waiting('Use sqlite') }, 'pane', 'undo')).toBe('answer-14-1')
  // A reply came from the reply field, which the pane draws again once the item is open: whatever the kind of item, the ring goes back to it.
  expect(target(waiting('Use sqlite', true))).toBe('reply-1')
  expect(target({ yesno: true, ...waiting('no', true) })).toBe('reply-1')
  expect(target({ options: THREE, ...waiting('Use mysql', true) })).toBe('reply-1')
  expect(target({ doneLabel: LABEL, ...waiting('Not yet', true) })).toBe('reply-1')
  expect(target({ ...waiting('Not yet', true), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('reply-1')
  expect(ringKey({ ...at(14, false), ...waiting('Not yet', true) }, 'pane', 'undo')).toBe('reply-14')
  // An answer none of the options holds came from no button the pane draws.
  expect(target({ options: THREE, ...waiting('Use oracle') })).toBeNull()
  expect(target({ options: THREE, ...waiting(null) })).toBeNull()
})

test('the key a band press puts the ring on is the undo button where the pressed row draws no armed button, and none where it does: a row at the third rung, a window that took an agent turn or an update, a reply; a decision has none in the band', () => {
  const target = (over: Partial<Item>, squeezed = false): string | null => ringKey({ ...at(1, false), ...over }, 'band', 'press', squeezed)
  // A row drawn armed keeps the key the press was made on: the ring is already on it.
  expect(target(waiting(null))).toBeNull()
  expect(target({ doneLabel: LABEL, ...waiting(LABEL) })).toBeNull()
  expect(target({ yesno: true, ...waiting('yes') })).toBeNull()
  expect(target({ yesno: true, ...waiting('no') })).toBeNull()
  // A row at the third rung draws the squeezed pressed text, so the key the press was made on is drawn no more.
  expect(target(waiting(null), true)).toBe('undo-1')
  expect(target({ doneLabel: LABEL, ...waiting(LABEL) }, true)).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('yes') }, true)).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('no') }, true)).toBe('undo-1')
  // A window the agent took a turn in or an update changed, and a reply, draw today's pressed control at any rung.
  expect(target({ ...waiting(null), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('no'), windowChanged: true })).toBe('undo-1')
  expect(target(waiting('Not yet', true))).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('no', true) })).toBe('undo-1')
  // The id is the item's.
  expect(ringKey({ ...at(14, false), ...waiting(null) }, 'band', 'press', true)).toBe('undo-14')
  // A decision's answers are in the pane alone: the band has no control to put the ring on.
  expect(target({ options: choicesOf(OPTION), ...waiting(OPTION) }, true)).toBeNull()
  expect(target({ options: choicesOf(OPTION), ...waiting(OPTION) })).toBeNull()
})

test('the key a press in the pane puts the ring on is the key it was pressed under where the pane draws the armed control, `send-<id>` for a reply\'s unchanged window, and the undo button where it draws none: a window that took an agent turn or an update, an answer the options no longer hold', () => {
  const target = (over: Partial<Item>, squeezed = false): string | null => ringKey({ ...at(1, false), ...over }, 'pane', 'press', squeezed)
  // The armed control is drawn under the key the press was made on, at the place the open control had in the focus order: the call is made while the open drawing is the current one, and the
  // pane keeps the ring by place across the redraw that follows.
  expect(target(waiting(null))).toBe('done-1')
  expect(target({ doneLabel: LABEL, ...waiting(LABEL) })).toBe('done-1')
  expect(target({ yesno: true, ...waiting('yes') })).toBe('yes-1')
  expect(target({ yesno: true, ...waiting('no') })).toBe('no-1')
  expect(target({ options: THREE, ...waiting('Use postgres') })).toBe('answer-1-0')
  expect(target({ options: THREE, ...waiting('Use sqlite') })).toBe('answer-1-1')
  expect(target({ options: THREE, ...waiting('Use mysql') })).toBe('answer-1-2')
  // The pane has no rungs: a row squeezed in the band is no row of the pane's.
  expect(target(waiting(null), true)).toBe('done-1')
  // The id is the item's.
  expect(ringKey({ ...at(14, false), options: THREE, ...waiting('Use sqlite') }, 'pane', 'press')).toBe('answer-14-1')
  // A window the agent took a turn in or an update changed, and an answer the options no longer hold, draw today's pressed control, whose one button is the undo button.
  expect(target({ ...waiting(null), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('undo-1')
  expect(target({ options: THREE, ...waiting('Use sqlite'), windowChanged: true })).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('no'), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('undo-1')
  expect(target({ options: THREE, ...waiting('Use oracle') })).toBe('undo-1')
  // A reply's unchanged window is drawn armed in the pane whatever the kind of item, its pressed button `send-<id>`: the ring goes there, so an Enter on it sends and the undo button is one Tab on.
  expect(target(waiting('Not yet', true))).toBe('send-1')
  expect(target({ doneLabel: LABEL, ...waiting('Not yet', true) })).toBe('send-1')
  expect(target({ yesno: true, ...waiting('no', true) })).toBe('send-1')
  expect(target({ options: THREE, ...waiting('Use mysql', true) })).toBe('send-1')
  expect(target(waiting('Not yet', true), true)).toBe('send-1')
  expect(ringKey({ ...at(14, false), ...waiting('Not yet', true) }, 'pane', 'press')).toBe('send-14')
  // One an agent turn or an update changed draws the collapsed control, whose one button is the undo button.
  expect(target({ ...waiting('Not yet', true), windowTurns: [{ speaker: 'agent', words: 'Noted.' }] })).toBe('undo-1')
  expect(target({ yesno: true, ...waiting('no', true), windowChanged: true })).toBe('undo-1')
  expect(ringKey({ ...at(14, false), ...waiting('Not yet', true), windowChanged: true }, 'pane', 'press')).toBe('undo-14')
})

test('an open button tells its press whether its row is at the third rung, and the key the ring is then put on is one the pressed row draws: the undo button at the third rung, the pressed button\'s own key where the row is armed', () => {
  const asked: (boolean | undefined)[] = []
  const press: Handlers = { ...handlers, done: (_id, _answer, squeezed) => void asked.push(squeezed) }
  const kinds: [string, Partial<Item>, string | null, string][] = [
    ['a plain to-do', {}, null, 'done-1'],
    ['a labelled to-do', { doneLabel: LABEL }, LABEL, 'done-1'],
    ['a yes', { yesno: true }, 'yes', 'yes-1'],
    ['a no', { yesno: true }, 'no', 'no-1'],
  ]
  for (const [name, base, answer, key] of kinds) {
    for (const [columns, squeezed] of [[120, false], [25, true]] as const) {
      const where = `${name} at ${columns} columns`
      const open: Item = { ...at(1, false), ...base }
      const asStore = (one: Item): Store => ({ items: [one], next: 2, term: null })
      const openTree = band(table, press, asStore(open), { ...view(), claude: { items: [], columns } })
      const button = nodes(openTree, 'Button').find(b => b.key === key)
      ;(button?.onPress as () => void)()
      expect(asked, where).toEqual([squeezed])
      asked.length = 0
      const pressed: Item = { ...open, ...waiting(answer) }
      const ring = ringKey(pressed, 'band', 'press', squeezed)
      const keys = buttonKeys(band(table, handlers, asStore(pressed), { ...view(), claude: { items: [], columns } }))
      expect(ring, where).toBe(squeezed ? 'undo-1' : null)
      // The key the ring ends on is drawn: the one the press was made on, kept by the armed button, or the undo button.
      expect(keys.includes(ring ?? key), where).toBe(true)
      expect(keys.includes(key), where).toBe(!squeezed)
    }
  }
})

test('the summary row is cut at the list\'s layout width with an ellipsis, on its warning fill, and a press on it still opens the first folded item', () => {
  const opened: number[] = []
  const press: Handlers = { ...handlers, more: id => void opened.push(id) }
  const summary = '+1 blocking · +7 more […]'
  expect(displayColumns(summary)).toBe(25)
  const store = humans(8, true)
  for (const [columns, label] of [[40, summary], [25, summary], [20, '+1 blocking · +7 mo…'], [19, '+1 blocking · +7 m…']] as const) {
    // The rows the header leaves are one: the summary of every item.
    const probe = band(table, press, store, { ...view(), claude: { items: [], columns } }) as Node
    const [chip, count] = ((probe.children as Node[])[0] as Node).children as [Node, Node]
    const tree = band(table, press, store, { ...view(), maxRows: headerLines(shown(chip), shown(count), columns) + 1, claude: { items: [], columns } }) as Node
    const rows = (tree.children as Node[]).slice(1)
    expect(rows, `${columns}`).toHaveLength(1)
    expect(rows[0], `${columns}`).toMatchObject({ type: 'Box', backgroundColor: 'warning' })
    const more = nodes(tree, 'Button').find(b => b.key === 'band-more')
    expect(more?.label, `${columns}`).toBe(label)
    expect(displayColumns(String(more?.label)), `${columns}`).toBeLessThanOrEqual(columns)
    ;(more?.onPress as () => void)()
  }
  expect(opened).toEqual([1, 1, 1, 1])
})

test('in a full-width list the header counts the lines the count wraps to beside the chip, and the fold takes them: 2 lines at 19 columns and 1 at 20, so maxRows 10 holds 7 rows and a summary at 19 and 9 whole at 20', () => {
  const store = humans(9)
  for (const [columns, headerRows, rows, summary] of [[19, 2, 7, true], [20, 1, 9, false]] as const) {
    const tree = drawn(store, [], columns, 10)
    const kids = tree.children as Node[]
    expect(kids.filter(row => String(row.key).startsWith('item-')), `${columns}`).toHaveLength(rows)
    expect(nodes(kids[kids.length - 1], 'Button').some(b => b.key === 'band-more'), `${columns}`).toBe(summary)
    // The header is the chip and the count as it always was, whose lines are counted: ` 9 open ` wraps to ` 9 open` and a space at 19, and fits at 20.
    expect(wrapText(' 9 open ', columns - 12).length, `${columns}`).toBe(headerRows)
    expect(kids.length - 1 + headerRows, `${columns}`).toBeLessThanOrEqual(10)
  }
})

test('every row is one line, so a list folds by its rows and not by their text: 12 items at maxRows 10 draw the header, 8 items and the summary, whatever the titles, at a list of 20 and of 100, and a column as tall as the list fills down to its lines', () => {
  const store: Store = { items: Array.from({ length: 12 }, (_, k) => ({ ...at(k + 1, false), title: k % 2 === 0 ? LONGER : 'Hi' })), next: 13, term: null }
  for (const columns of [30, 100]) {
    const tree = drawn(store, [], columns, 10)
    const kids = tree.children as Node[]
    expect(kids.filter(row => String(row.key).startsWith('item-')), `${columns}`).toHaveLength(8)
    expect(nodes(kids[kids.length - 1], 'Button').map(b => b.key), `${columns}`).toEqual(['band-more'])
    expect(kids, `${columns}`).toHaveLength(10)
  }
  // Beside the column the Claude column is as tall as the list: its header and one row for each of the list's lines under its header.
  const [left, right] = columnsOf(drawn(humans(8), queue(30), 105, 10)) as [Node, Node]
  expect((left.children as Node[]).length).toBe(9)
  expect(lineTexts(right)).toEqual(['Agent TODO 0 active, 30 queued', ...queue(7).map(stepLine), '+23 queued'])
})

test('pressing a control, undoing it and letting its window end leave the same rows folded and the same control cell, at every maxRows', () => {
  const rowsFolded = (state: Partial<Item>, maxRows: number): { keys: string[]; folded: string } => {
    const items = Array.from({ length: 8 }, (_, k) => ({
      ...at(k + 1, false),
      title: 'Second to-do with a labelled control and a long title too',
      doneLabel: 'Approve the migration ok',
      ...(k === 2 ? state : {}),
    }))
    const left = columnsOf(drawn({ items, next: 9, term: null }, queue(1), 105, maxRows))[0] as Node
    // The keys of what is drawn; the summary's label (it says how many are folded) and the width of every control cell are the rows folded and the cells.
    const cellWidths = nodes(left, 'Box').filter(b => String(b.key).startsWith('item-')).map(row => (row.children as Node[])[2]?.width)
    return { keys: nodes(left, 'Button').map(b => String(b.key)), folded: JSON.stringify([nodes(left, 'Button').filter(b => b.key === 'band-more').map(b => b.label), cellWidths]) }
  }
  // The pressed row and the sent row draw the undo button's key after the pressed button's (#3's, in the row of the item pressed): that is the one key they add.
  const withUndo = (keys: string[]): string[] => keys.flatMap(key => (key === 'done-3' ? [key, 'undo-3'] : [key]))
  let folds = 0
  for (let maxRows = 3; maxRows <= 40; maxRows++) {
    const open = rowsFolded({}, maxRows)
    const pressed = rowsFolded({ state: 'done-waiting', pressedAt: 0, answer: 'Approve the migration ok' }, maxRows)
    const sent = rowsFolded({ state: 'done-pending', answer: 'Approve the migration ok' }, maxRows)
    expect(pressed.folded, `pressed, maxRows ${maxRows}`).toBe(open.folded)
    expect(sent.folded, `sent, maxRows ${maxRows}`).toBe(open.folded)
    expect(pressed.keys, `pressed, maxRows ${maxRows}`).toEqual(withUndo(open.keys))
    expect(sent.keys, `sent, maxRows ${maxRows}`).toEqual(withUndo(open.keys))
    if (open.keys.includes('band-more')) folds++
  }
  // The sweep crosses rows folded and rows whole: the header and 8 one-line rows fit from a maxRows of 9, so 3 to 8 fold.
  expect(folds).toBe(6)
})

test('in the pane a pressed control whose window changed is drawn as the band has always drawn it there: its mark, its answer whole and its undo button, no answer box and nothing cut, at any band width', () => {
  // Each is given an agent turn, so its window is a changed one and draws the collapsed control: the unchanged window of a decision draws its option rows instead.
  const noted: Turn[] = [{ speaker: 'agent', words: 'Noted.' }]
  const decision: Item = { ...at(1, false), options: choicesOf(LONG_OPTION), ...waiting(LONG_OPTION), windowTurns: noted }
  const replied: Item = { ...at(1, false), ...waiting(`${'a long reply '.repeat(20)}`, true), windowTurns: noted }
  for (const [name, row, words] of [
    ['a decision pressed with a 150-column option', decision, `✓ ${LONG_OPTION} `],
    ['a long reply', replied, `✓ replied: ${replied.answer} `],
  ] as const) {
    const trees = [20, 64, 96, 120].map(columns => pane(table, handlers, { items: [row], next: 2, term: null }, { ...view(), selected: 1, claude: { items: [], columns } }))
    for (const tree of trees) {
      expect(nodes(tree, 'Text').some(text => texts(text).join('') === words), name).toBe(true)
      expect(nodes(tree, 'Box').filter(box => box.width !== undefined), name).toEqual([])
      expect(nodes(tree, 'Button').find(b => b.key === 'undo-1')?.label, name).toBe('[↶ 5s]')
      expect(nodes(tree, 'Button').some(b => b.key === 'done-1'), name).toBe(false)
    }
    for (const tree of trees) sameTree(tree, trees[0], name)
  }
})

// The pane's armed drawing: a press whose window is unchanged keeps every row of the open item where it was, every button of it at its place in the focus order (the pane's ring is kept by place across a
// redraw), tells the answer by the control and by no turn, and puts the undo button in the row of the reply field. `PANE_KINDS` are the controls it draws for, each pressed (`other`: a yes/no's other mark,
// which is drawn dimmed then, with the answer its press has always carried; `collapsed`: the control row the same press draws once its window has changed), and `PANE_SHAPES` what the item holds besides them.
type PaneKind = { name: string; over: Partial<Item>; answer: string | null; key: string; label: string; other?: { key: string; label: string; answer: string }; collapsed: string }
const PANE_KINDS: PaneKind[] = [
  { name: 'a plain to-do', over: {}, answer: null, key: 'done-1', label: '[✓]', collapsed: `✓ ${UNDO}` },
  { name: 'a labelled to-do', over: { doneLabel: LABEL }, answer: LABEL, key: 'done-1', label: `[✓ ${LABEL}]`, collapsed: `✓ ${LABEL} ${UNDO}` },
  { name: 'a yes/no pressed yes', over: { yesno: true }, answer: 'yes', key: 'yes-1', label: '[✓]', other: { key: 'no-1', label: '[✗]', answer: 'no' }, collapsed: `✓ yes ${UNDO}` },
  { name: 'a yes/no pressed no', over: { yesno: true }, answer: 'no', key: 'no-1', label: '[✗]', other: { key: 'yes-1', label: '[✓]', answer: 'yes' }, collapsed: `✗ no ${UNDO}` },
  { name: 'a decision pressed on its second option', over: { options: THREE }, answer: 'Use sqlite', key: 'answer-1-1', label: '[Use sqlite]', collapsed: `✓ Use sqlite ${UNDO}` },
]
const THREAD: Turn[] = [
  { speaker: 'human', words: 'Use sqlite' },
  { speaker: 'agent', words: 'Noted.' },
]
const PANE_SHAPES: [string, Partial<Item>][] = [
  ['no brief', { detail: '' }],
  ['a brief', { detail: 'Which store?\n\nThe numbers are in the report.' }],
  ['a thread of two turns', { detail: '', thread: THREAD }],
]
const openOf = (kind: PaneKind, shape: Partial<Item>, blocking = false): Item => ({ ...at(1, blocking), ...kind.over, ...shape })
const pressedOf = (kind: PaneKind, shape: Partial<Item>, blocking = false): Item => ({ ...openOf(kind, shape, blocking), ...waiting(kind.answer) })
// The pane of one item as the terminal draws it, with the reply field: the press was at 0, the window is 5 s.
const paneOf = (one: Item, press: Handlers = handlers): Node => pane(withInput, press, { items: [one], next: 2, term: null }, { ...view(), selected: 1 }) as Node
// The keys of a drawn subtree, in drawing order.
const keysIn = (node: unknown): string[] => {
  const n = node as Node
  return [...(typeof n.key === 'string' ? [n.key] : []), ...(n.children ?? []).flatMap(child => (typeof child === 'string' ? [] : keysIn(child)))]
}
// The row of the pane that holds the button under `key`.
const rowWith = (tree: Node, key: string): Node => (tree.children as Node[]).find(child => keysIn(child).includes(key)) as Node
// What the pane's turns say: a human turn in full, an agent turn by its label.
const said = (tree: Node): string[] => turnRows(tree).map(row => texts(row).join(''))
const paneHeader = (one: Item): string => texts((paneOf(one).children as Node[])[0]).join('')
const NOTED: Turn[] = [{ speaker: 'agent', words: 'Noted.' }]

test('the pane asks for exactly the rows of the open item while its press window is unchanged, and draws them: a to-do, a labelled to-do, a yes/no and a three-option decision, bare, with a brief and with a thread of two turns', () => {
  for (const kind of PANE_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      const name = `${kind.name}, ${shape}`
      const open = openOf(kind, over)
      const armed = pressedOf(kind, over)
      expect(paneRows(armed), name).toBe(paneRows(open))
      // What is asked is what is drawn, open and armed alike.
      expect(drawnRows(paneOf(open)), name).toBe(paneRows(open))
      expect(drawnRows(paneOf(armed)), name).toBe(paneRows(armed))
    }
  }
})

test('an unchanged press window keeps the open item\'s keyed rows in their order and the undo button takes the field\'s row: the chosen control under its open key in one green bold text, every other option and a yes/no\'s other mark dimmed with no hover, and each press its own', () => {
  for (const kind of PANE_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      const name = `${kind.name}, ${shape}`
      const calls: string[] = []
      const press: Handlers = {
        ...handlers,
        done: (id, answer) => void calls.push(`done ${id} ${answer}`),
        sendNow: id => void calls.push(`send now ${id}`),
        undo: id => void calls.push(`undo ${id}`),
      }
      const open = paneOf(openOf(kind, over))
      const armed = paneOf(pressedOf(kind, over), press)
      // The open item's keys in their order, but for the reply field, whose row the undo button takes: no button of the open pane is dropped, so none changes its place in the focus order, which the
      // engine keeps the pane's ring by across a redraw. A yes/no's other mark is one of them: a ring on a `no` must still be on it when the `yes` before it is not drawn as a button.
      expect(keysIn(armed), name).toEqual([...keysIn(open).filter(key => key !== 'reply-1'), 'undo-1'])
      const last = (armed.children as Node[]).at(-1) as Node
      expect(nodes(last, 'Button').map(b => [b.key, b.label, b.plain]), name).toEqual([['undo-1', UNDO, true]])
      expect(nodes(armed, 'Input'), name).toEqual([])
      ;(nodes(last, 'Button')[0]?.onPress as () => void)()
      expect(calls, name).toEqual(['undo 1'])
      calls.length = 0
      // The chosen control: its button under the key the open control had, with no label of its own and one green bold text, and its press sends now.
      const chosen = nodes(armed, 'Button').find(b => b.key === kind.key) as Node
      expect(chosen, name).toMatchObject({ type: 'Button', plain: true })
      expect(chosen.label, name).toBeUndefined()
      expect(chosen.children, name).toHaveLength(1)
      expect((chosen.children as Node[])[0], name).toMatchObject({ type: 'Text', color: 'green', bold: true })
      expect(texts(chosen).join(''), name).toBe(kind.label)
      ;(chosen.onPress as () => void)()
      expect(calls, name).toEqual(['send now 1'])
      calls.length = 0
      if (kind.other !== undefined) {
        // A yes/no's other mark stays under its open key, its label and its cells, dimmed with no hover style, and its press is the one it has always been: it changes nothing in a running window (done.ts).
        const other = nodes(armed, 'Button').find(b => b.key === kind.other?.key) as Node
        expect([other.key, other.label, other.plain, other.dimColor, other.hover], name).toEqual([kind.other.key, kind.other.label, true, true, undefined])
        ;(other.onPress as () => void)()
        expect(calls, name).toEqual([`done 1 ${kind.other.answer}`])
        calls.length = 0
      }
      if (kind.over.options === undefined) {
        // A to-do's check or a yes/no's mark keeps the columns it had: the row is as wide as it was and the pressed mark starts where it did, the other mark in its own cells.
        const was = rowWith(open, kind.key)
        const now = rowWith(armed, kind.key)
        expect(displayColumns(shown(now)), name).toBe(displayColumns(shown(was)))
        expect(columnOf(now, kind.key), name).toBe(columnOf(was, kind.key))
        continue
      }
      // A decision keeps one row for each option, in the order they are drawn: the chosen row's pointer is a green bold check, and the others' is dim.
      const rows = nodes(armed, 'Box').filter(box => String(box.key).startsWith('answer-row-'))
      expect(rows.map(row => String(row.key)), name).toEqual(['answer-row-1-0', 'answer-row-1-1', 'answer-row-1-2'])
      expect(rows.map(row => shown(row)), name).toEqual(['▸ [Use postgres (recommended)]', '✓ [Use sqlite]', '▸ [Use mysql]'])
      expect(nodes(rows[1], 'Text')[0], name).toMatchObject({ color: 'green', bold: true, children: ['✓'] })
      expect(nodes(rows[0], 'Text')[0], name).toMatchObject({ dimColor: true, children: ['▸'] })
      expect(nodes(rows[2], 'Text')[0], name).toMatchObject({ dimColor: true, children: ['▸'] })
      // Every other option is a dim button with no hover style, and its press is the one it has always been: it changes nothing in a running window (done.ts).
      const others = nodes(armed, 'Button').filter(b => String(b.key).startsWith('answer-') && b.key !== kind.key)
      expect(others.map(b => [b.key, b.label, b.plain, b.dimColor, b.hover]), name).toEqual([
        ['answer-1-0', '[Use postgres (recommended)]', true, true, undefined],
        ['answer-1-2', '[Use mysql]', true, true, undefined],
      ])
      for (const other of others) (other.onPress as () => void)()
      expect(calls, name).toEqual(['done 1 Use postgres', 'done 1 Use mysql'])
    }
  }
})

test('the armed header is the open header with `done` for `open`, as long as it, blocking or not; a window an agent turn or an update changed says done-waiting', () => {
  for (const blocking of [true, false]) {
    for (const kind of PANE_KINDS) {
      const name = `${kind.name}, ${blocking ? 'blocking' : 'non-blocking'}`
      const open = paneHeader(openOf(kind, {}, blocking))
      expect(open, name).toBe(`#1 ${blocking ? 'blocking' : 'non-blocking'}, open: Pick a db`)
      const armed = paneHeader(pressedOf(kind, {}, blocking))
      expect(armed, name).toBe(open.replace(', open: ', ', done: '))
      expect(armed.length, name).toBe(open.length)
      for (const change of [{ windowTurns: NOTED }, { windowChanged: true }] as Partial<Item>[]) {
        expect(paneHeader({ ...pressedOf(kind, {}, blocking), ...change }), name).toBe(open.replace(', open: ', ', done-waiting: '))
      }
    }
  }
})

test('an unchanged press window draws no turn for its answer; a window an agent turn took and one an update changed draw the collapsed control and the one `you:` turn', () => {
  for (const kind of PANE_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      const name = `${kind.name}, ${shape}`
      const thread = ((over.thread ?? []) as Turn[]).map(turn => (turn.speaker === 'human' ? `you: ${turn.words}` : 'agent:'))
      const armed = pressedOf(kind, over)
      expect(said(paneOf(armed)), name).toEqual(thread)
      for (const [what, change, taken] of [['an agent turn', { windowTurns: NOTED }, ['agent:']], ['an update', { windowChanged: true }, []]] as [string, Partial<Item>, string[]][]) {
        const tree = paneOf({ ...armed, ...change })
        // The thread, the answer once, then the turns the window took.
        expect(said(tree), `${name}, ${what}`).toEqual([...thread, `you: ${kind.answer ?? 'pressed done'}`, ...taken])
        // The control is the collapsed one: the mark, the answer and the undo button alone.
        expect(nodes(tree, 'Button').map(b => b.key), `${name}, ${what}`).toEqual(['undo-1'])
        expect(shown(rowWith(tree, 'undo-1')), `${name}, ${what}`).toBe(kind.collapsed)
        // And the rows asked are the rows drawn.
        expect(paneRows({ ...armed, ...change }), `${name}, ${what}`).toBe(drawnRows(tree))
      }
    }
  }
})

test('a decision whose answer is none of its options draws the collapsed control and asks for the rows it draws', () => {
  const decision = PANE_KINDS.find(kind => kind.over.options !== undefined) as PaneKind
  const stale = { ...openOf(decision, {}), ...waiting('Use oracle') }
  const tree = paneOf(stale)
  expect(paneHeader(stale)).toBe('#1 non-blocking, done-waiting: Pick a db')
  expect(said(tree)).toEqual(['you: Use oracle'])
  expect(nodes(tree, 'Button').map(b => b.key)).toEqual(['undo-1'])
  expect(paneRows(stale)).toBe(drawnRows(tree))
})

test('a surface whose table has no Input draws the armed pane\'s undo button in the place the field would be', () => {
  for (const kind of PANE_KINDS) {
    const tree = pane(table, handlers, { items: [pressedOf(kind, {})], next: 2, term: null }, { ...view(), selected: 1 }) as Node
    const controls = kind.over.options !== undefined ? ['answer-1-0', 'answer-1-1', 'answer-1-2'] : kind.other !== undefined ? ['yes-1', 'no-1'] : [kind.key]
    expect(nodes(tree, 'Button').map(b => b.key), kind.name).toEqual([...controls, 'undo-1'])
    expect(nodes((tree.children as Node[]).at(-1), 'Button').map(b => b.key), kind.name).toEqual(['undo-1'])
  }
})

// The pane's drawing of a typed reply's window while it is unchanged: the open item's rows and controls where they were, every control dimmed, and in the row the reply field had `[send now]`, the undo
// button and the reply's text. `REPLY_KINDS` are the kinds a reply is made on (a yes/no's two are one: a reply carries no mark), and `repliedOf` the item replied to at 0 with `text`, its window 5 s.
const REPLY = 'Use sqlite for now'
const LONG_REPLY = 'x'.repeat(200)
const REPLY_KINDS = PANE_KINDS.filter(kind => kind.answer !== 'no')
const repliedOf = (kind: PaneKind, shape: Partial<Item>, text: string, blocking = false): Item => ({ ...openOf(kind, shape, blocking), ...waiting(text, true) })
// The controls of an item's answers, each pressed in a drawing: their keys and labels in drawing order, and what each press says to the done handler.
const CONTROL_KEY = /^(done|yes|no|answer)-1(-\d+)?$/
const pressControls = (draw: (press: Handlers) => Node): { keys: string[]; labels: unknown[]; calls: string[] } => {
  const calls: string[] = []
  const controls = nodes(draw({ ...handlers, done: (id, answer) => void calls.push(`done ${id} ${answer}`) }), 'Button').filter(b => CONTROL_KEY.test(String(b.key)))
  for (const control of controls) (control.onPress as () => void)()
  return { keys: controls.map(b => String(b.key)), labels: controls.map(b => b.label), calls }
}

test('the pane asks for exactly the rows of the open item while its reply window is unchanged, and draws them, whatever the reply\'s length and whether or not the table has an Input: a to-do, a labelled to-do, a yes/no and a three-option decision, bare, with a brief and with a thread of two turns', () => {
  for (const kind of REPLY_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      for (const text of [REPLY, LONG_REPLY]) {
        const name = `${kind.name}, ${shape}, a reply of ${text.length} characters`
        const open = openOf(kind, over)
        const replied = repliedOf(kind, over, text)
        expect(paneRows(replied), name).toBe(paneRows(open))
        // What is asked is what is drawn, with the field's table and without it.
        expect(drawnRows(paneOf(replied)), name).toBe(paneRows(open))
        expect(drawnRows(pane(table, handlers, { items: [replied], next: 2, term: null }, { ...view(), selected: 1 })), name).toBe(paneRows(open))
      }
    }
  }
})

test('an unchanged reply window keeps the open item\'s keyed rows in their order and every control where it was, dimmed with no hover and each press its own, and draws in the field\'s row `[send now]`, the undo button and the reply\'s text: the buttons whole and the text cut at its end', () => {
  for (const kind of REPLY_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      for (const text of [REPLY, LONG_REPLY]) {
        const name = `${kind.name}, ${shape}, a reply of ${text.length} characters`
        const calls: string[] = []
        const press: Handlers = { ...handlers, sendNow: id => void calls.push(`send now ${id}`), undo: id => void calls.push(`undo ${id}`) }
        const open = paneOf(openOf(kind, over))
        const tree = paneOf(repliedOf(kind, over, text), press)
        // The open item's keys in their order but for the reply field, whose row `[send now]` and the undo button take: no control of the open pane is dropped, so none changes its place in the focus order,
        // which the engine keeps the pane's ring by across a redraw.
        expect(keysIn(tree), name).toEqual([...keysIn(open).filter(key => key !== 'reply-1'), 'send-1', 'undo-1'])
        expect(nodes(tree, 'Input'), name).toEqual([])
        // Every control the open item had is drawn where it was: dim with no hover, the label it had and the press it has always had, which changes nothing in a running window (done.ts).
        const was = pressControls(recorded => paneOf(openOf(kind, over), recorded))
        const now = pressControls(recorded => paneOf(repliedOf(kind, over, text), recorded))
        expect(now.keys, name).toEqual(was.keys)
        expect(now.labels, name).toEqual(was.labels)
        expect(now.calls, name).toEqual(was.calls)
        for (const control of nodes(tree, 'Button').filter(b => CONTROL_KEY.test(String(b.key)))) {
          expect([control.plain, control.dimColor, control.hover], `${name}, ${String(control.key)}`).toEqual([true, true, undefined])
        }
        if (kind.over.options !== undefined) {
          // A decision's rows keep their order, and every pointer is dim: none is chosen.
          const rows = nodes(tree, 'Box').filter(box => String(box.key).startsWith('answer-row-'))
          expect(rows.map(row => shown(row)), name).toEqual(['▸ [Use postgres (recommended)]', '▸ [Use sqlite]', '▸ [Use mysql]'])
          for (const row of rows) expect(nodes(row, 'Text')[0], name).toMatchObject({ dimColor: true, children: ['▸'] })
        } else {
          // A to-do's check or a yes/no's marks keep the columns they had.
          expect(shown(rowWith(tree, kind.key)), name).toBe(shown(rowWith(open, kind.key)))
        }
        // The last row is the field's: three parts side by side.
        const last = (tree.children as Node[]).at(-1) as Node
        const [sendBox, undoBox, textBox, ...rest] = (last.children ?? []) as Node[]
        expect(last.type, name).toBe('Box')
        expect(rest, name).toEqual([])
        // `[send now]`: the button under `send-1` holds its label as its one text, green bold and set never to wrap, in a box that does not shrink; its press sends now.
        expect(sendBox, name).toMatchObject({ type: 'Box', flexShrink: 0 })
        expect(sendBox?.children, name).toHaveLength(1)
        const send = (sendBox?.children as Node[])[0] as Node
        expect(send, name).toMatchObject({ type: 'Button', key: 'send-1', plain: true })
        expect(send.label, name).toBeUndefined()
        expect(send.children, name).toEqual([{ type: 'Text', color: 'green', bold: true, wrap: 'truncate-end', children: ['[send now]'] }])
        ;(send.onPress as () => void)()
        // The undo button after a space, whole, in a box that does not shrink either.
        expect(undoBox, name).toMatchObject({ type: 'Box', flexShrink: 0 })
        expect(shown(undoBox), name).toBe(` ${UNDO}`)
        const undoButton = nodes(undoBox, 'Button')[0] as Node
        expect(undoButton, name).toMatchObject({ key: 'undo-1', plain: true, label: UNDO })
        expect(nodes(undoBox, 'Box').find(box => (box.children ?? []).includes(undoButton)), name).toMatchObject({ flexShrink: 0 })
        ;(undoButton.onPress as () => void)()
        expect(calls, name).toEqual(['send now 1', 'undo 1'])
        // The reply's text, whole in the tree: one green bold text set to cut at its end, in the one box that shrinks.
        expect(textBox, name).toMatchObject({ type: 'Box', flexShrink: 1 })
        expect(textBox?.children, name).toEqual([{ type: 'Text', color: 'green', bold: true, wrap: 'truncate-end', children: [` ✓ replied: ${text}`] }])
      }
    }
  }
})

test('the reply window\'s header is the open header with `done` for `open`, as long as it, blocking or not, and no turn is drawn for the reply', () => {
  for (const blocking of [true, false]) {
    for (const kind of REPLY_KINDS) {
      for (const [shape, over] of PANE_SHAPES) {
        const name = `${kind.name}, ${shape}, ${blocking ? 'blocking' : 'non-blocking'}`
        const open = paneHeader(openOf(kind, over, blocking))
        const header = paneHeader(repliedOf(kind, over, REPLY, blocking))
        expect(header, name).toBe(open.replace(', open: ', ', done: '))
        expect(header.length, name).toBe(open.length)
        const thread = ((over.thread ?? []) as Turn[]).map(turn => (turn.speaker === 'human' ? `you: ${turn.words}` : 'agent:'))
        expect(said(paneOf(repliedOf(kind, over, REPLY, blocking))), name).toEqual(thread)
      }
    }
  }
})

test('a reply window an agent turn took, and one an update changed, draw the collapsed control `✓ replied: <text>` and the undo button alone, the one `you:` turn and no send now, under done-waiting; the band\'s row for an unchanged reply window says `✓ replied` with the undo button and no send now', () => {
  for (const kind of REPLY_KINDS) {
    for (const [shape, over] of PANE_SHAPES) {
      const name = `${kind.name}, ${shape}`
      const thread = ((over.thread ?? []) as Turn[]).map(turn => (turn.speaker === 'human' ? `you: ${turn.words}` : 'agent:'))
      const replied = repliedOf(kind, over, REPLY)
      for (const [what, change, taken] of [['an agent turn', { windowTurns: NOTED }, ['agent:']], ['an update', { windowChanged: true }, []]] as [string, Partial<Item>, string[]][]) {
        const changed: Item = { ...replied, ...change }
        const tree = paneOf(changed)
        // The thread, the reply once, then the turns the window took.
        expect(said(tree), `${name}, ${what}`).toEqual([...thread, `you: ${REPLY}`, ...taken])
        expect(nodes(tree, 'Button').map(b => b.key), `${name}, ${what}`).toEqual(['undo-1'])
        expect(shown(rowWith(tree, 'undo-1')), `${name}, ${what}`).toBe(`✓ replied: ${REPLY} ${UNDO}`)
        expect(paneHeader(changed), `${name}, ${what}`).toBe('#1 non-blocking, done-waiting: Pick a db')
        expect(paneRows(changed), `${name}, ${what}`).toBe(drawnRows(tree))
      }
      // The band says `✓ replied` of a reply in any window, with the undo button, and offers no send now.
      const one: Store = { items: [replied], next: 2, term: null }
      for (const [where, tree] of [['a band with no width', band(table, handlers, one, view())], ['a band of 120', drawn(one, [], 120)]] as [string, Node][]) {
        expect(buttonKeys(tree), `${name}, ${where}`).toEqual(['title-1', 'undo-1'])
        expect(texts(tree).join(''), `${name}, ${where}`).toContain('✓ replied ')
      }
      expect(shown(cellsOf(drawn(one, [], 120), 1)[2]), name).toBe(` ✓ replied ${UNDO}`)
    }
  }
})

test('the keys the ring is put on after a reply and after its undo are drawn: send now in the reply window\'s drawing, and the reply field in the drawing of the item open again', () => {
  for (const kind of REPLY_KINDS) {
    const replied = repliedOf(kind, {}, REPLY)
    expect(keysIn(paneOf(replied)), kind.name).toContain(ringKey(replied, 'pane', 'press') as string)
    expect(keysIn(paneOf(openOf(kind, {}))), kind.name).toContain(ringKey(replied, 'pane', 'undo') as string)
  }
})

// The four rows of a live capture in a human list of 70 columns (a box of 70, laid out in 69): a to-do whose title is longer than its room beside its `[✓]`, one with a
// label whose control is 28 columns, a yes/no, and a decision. They were new, so each has the unread mark.
const CAPTURED: Store = {
  items: [
    { ...at(1, false), unread: true, title: 'Review the deliberately long wrapping title of the first plain to-do item here' },
    { ...at(2, false), unread: true, title: 'Second to-do with a labelled control and a wrapping title too', doneLabel: 'Approve the migration ok' },
    { ...at(3, false), unread: true, title: 'Is the third item a yes or no question that wraps', yesno: true },
    { ...at(4, false), unread: true, title: 'Pick a decision with options that wraps as well', options: [{ label: 'Alpha', description: '', recommended: true }, { label: 'Beta', description: '', recommended: false }] },
  ],
  next: 5,
  term: 'Mr Longest Term Ever',
}

test('in the list of 70 beside the column that a live capture drew, each row is one line of the prefix, a title cut to its room and a control cell, which together are the 69 columns the list is laid out in', () => {
  // A band of 102 gives the human list a box of 70, the Claude column keeping its floor of 32 for rows of 13 columns.
  const left = columnsOf(drawn(CAPTURED, [...flight(2), ...queue(3)], 102))[0] as Node
  expect(left).toMatchObject({ width: 70, paddingRight: 1 })
  // The id and the unread mark take 5. #1, #3 and #4 have a control column of 17 (the reply's `✓ replied [↶ 5s]` and the space), leaving their titles 47; #2's
  // label of 24 columns makes it 36 (its armed control `[✓ Approve the migration ok] [↶ 5s]` and the space), leaving 28.
  const want: [number, number, number][] = [[1, 17, 47], [2, 36, 28], [3, 17, 47], [4, 17, 47]]
  for (const [id, control, room] of want) {
    const [prefix, title, controlCell] = cellsOf(left, id) as [Node, Node, Node]
    expect(displayColumns(shown(prefix)), `#${id}`).toBe(5)
    expect(controlCell.width, `#${id}`).toBe(control)
    expect(displayColumns(shown(title)), `#${id}`).toBe(room)
    expect(5 + room + control, `#${id}`).toBe(69)
  }
  expect(shown(cellsOf(left, 1)[1])).toBe('Review the deliberately long wrapping title of…')
  expect(shown(cellsOf(left, 2)[1])).toBe('Second to-do with a labelle…')
  expect(shown(cellsOf(left, 3)[1])).toBe('Is the third item a yes or no question that wr…')
  expect(shown(cellsOf(left, 4)[1])).toBe('Pick a decision with options that wraps as… […]')
  expect(shown(cellsOf(left, 2)[2])).toBe(' [✓ Approve the migration ok]')
})

test('the human rows are laid out in one column less than their box while the Claude column draws beside them, and in all of it alone: a title cut at the room beside `[✓]` is 41, 65 and 100 columns at a bodyColumns of 96, 120 and 155, and 74, 98 and 133 with no Claude items', () => {
  const store: Store = { items: [{ ...at(1, false), title: LONGER }], next: 2, term: null }
  const labelColumns = (left: Node): number => displayColumns(shown(cellsOf(left, 1)[1]))
  for (const [columns, beside, alone] of [[96, 41, 74], [120, 65, 98], [155, 100, 133]] as const) {
    // The id takes 5 and `[✓]` with the reply's `✓ replied [↶ 5s]` makes the control column 17: the title keeps the layout width less 22. The column beside the list is its floor of 32.
    expect(labelColumns(columnsOf(drawn(store, queue(1), columns))[0] as Node), `${columns} beside the column`).toBe(beside)
    expect(labelColumns(drawn(store, [], columns)), `${columns} alone`).toBe(alone)
  }
})

test('a band with no Claude view (no width to fit its rows to) draws them as it always has, one line each: no box for a title, whatever its length, and a fold that counts each row and the header as a line', () => {
  const left = band(table, handlers, CAPTURED, view()) as Node
  for (const id of [1, 2, 3, 4]) {
    expect(cellsOf(left, id)[1], `${id}`).toMatchObject({ type: 'Button', key: `title-${id}` })
    expect(rowOf(left, id).flexDirection, `${id}`).toBeUndefined()
  }
  // The header and the four rows are five lines: maxRows 5 holds them whole, and maxRows 4 folds two rows into a summary row.
  expect(nodes(band(table, handlers, CAPTURED, { ...view(), maxRows: 5 }), 'Button').some(b => b.key === 'band-more')).toBe(false)
  const four = band(table, handlers, CAPTURED, { ...view(), maxRows: 4 }) as Node
  expect((four.children as Node[]).map(row => String(row.key))).toEqual(['undefined', 'item-1', 'item-2', 'undefined'])
  expect(nodes(four, 'Button').find(b => b.key === 'band-more')?.label).toBe('+2 more […]')
})

// The pane docked: the band is the transcript's column, and both lists draw from 52 columns.
const docked = (store: Store, todo: TodoItem[], columns = 52, maxRows = 50): Node => drawn(store, todo, columns, maxRows, true)
const isFolded = (left: Node): boolean => nodes((left.children as Node[]).slice(-1)[0], 'Button').some(b => b.key === 'band-more')

test('beside the docked pane a band of 52 is two boxes, the human list 20 wide and the Claude column 32, and a band of 51 is the human list alone, as it is drawn with the pane not docked', () => {
  const tree = docked(humans(2), flight(1))
  expect(tree).toMatchObject({ type: 'Box', flexDirection: 'row', width: 52 })
  const [left, right] = columnsOf(tree) as [Node, Node]
  expect(left).toMatchObject({ width: 20, paddingRight: 1 })
  expect(right).toMatchObject({ width: 32, paddingLeft: 1 })
  expect(lineTexts(right)[0]).toBe('Agent TODO 1 active, 0 queued')
  sameTree(docked(humans(2), flight(1), 51), drawn(humans(2), flight(1), 51))
  expect(JSON.stringify(docked(humans(2), flight(1), 51))).not.toContain('Agent TODO')
  // Not docked, a band of 60 draws the human list alone, full width.
  const alone = drawn(humans(2), flight(1), 60)
  expect(JSON.stringify(alone)).not.toContain('Agent TODO')
  expect(alone.width).toBeUndefined()
})

test('with the pane docked and a band of 100 the tree is the one drawn at 100 with the pane not docked', () => {
  for (const store of [humans(3), humans(12, true)]) sameTree(docked(store, [...flight(2), ...queue(2)], 100, 12), drawn(store, [...flight(2), ...queue(2)], 100, 12))
})

test('beside the dock with no human items an item in flight draws the Claude column alone, 32 wide at the band\'s right edge, with nothing to its left', () => {
  for (const columns of [52, 51]) {
    const tree = docked(humans(0), flight(1), columns)
    expect(tree).toMatchObject({ type: 'Box', flexDirection: 'row', justifyContent: 'flex-end', width: columns })
    expect(columnsOf(tree)).toHaveLength(1)
    expect(columnsOf(tree)[0]).toMatchObject({ width: 32 })
    expect(JSON.stringify(tree)).not.toContain('Human TODO')
  }
})

test('every row of the Claude list\'s state table, drawn at a band of 52 and of 51 with the pane docked, holds what the row says with 52 as the two-list width', () => {
  // Row 1: no human items and no step in the agent's list: nothing draws.
  expect(bandDraws(0, [])).toBe(false)
  for (const columns of [52, 51]) {
    const both = columns === 52
    const where = (row: number): string => `row ${row}, ${columns}`
    // Row 2: no human items and a step in the agent's list, in flight or queued only: the column alone, at the right edge.
    for (const todo of [[...flight(1), ...queue(2)], queue(2)]) {
      expect(bandDraws(0, todo), where(2)).toBe(true)
      expect(columnsOf(docked(humans(0), todo, columns)), where(2)).toHaveLength(1)
      sameTree(docked(humans(0), todo, columns), drawn(humans(0), todo, columns), where(2))
    }
    // Row 3: the human list alone, full width.
    sameTree(docked(humans(2), [], columns), drawn(humans(2), [], columns), where(3))
    expect(JSON.stringify(docked(humans(2), [], columns)), where(3)).not.toContain('Agent TODO')
    // Rows 4 and 5: both lists, the column's queued rows down to the human list's height, the last a `+N queued` row when they do not all fit. The human list of two
    // items in 19 columns is a squeezed header of two lines and two rows: 4 lines.
    const wantRows: [number, TodoItem[], string[]][] = [
      [4, queue(5), ['Agent TODO 0 active, 5 queued', '○ q1 · eta q1', '○ q2 · eta q2', '+3 queued']],
      [5, [...flight(1), ...queue(5)], ['Agent TODO 1 active, 5 queued', '◐ f1 · eta f1', '○ q1 · eta q1', '+4 queued']],
    ]
    for (const [row, todo, want] of wantRows) {
      const tree = docked(humans(2), todo, columns)
      if (!both) {
        sameTree(tree, drawn(humans(2), todo, columns), where(row))
        continue
      }
      const [left, right] = columnsOf(tree) as [Node, Node]
      expect([left.width, right.width], where(row)).toEqual([20, 32])
      expect(lineTexts(right), where(row)).toEqual(want)
    }
    // Row 6: in flight overflowing the height: the header, every in-flight row and the queued items' one line, `+2 queued`, the header counting the queued items too.
    const overflow = docked(humans(2), [...flight(10), ...queue(2)], columns, 6)
    if (both) expect(lineTexts(columnsOf(overflow)[1] as Node), where(6)).toEqual(['Agent TODO 10 active, 2 queued', ...flight(10).map(stepLine), '+2 queued'])
    else sameTree(overflow, drawn(humans(2), [...flight(10), ...queue(2)], columns, 6), where(6))
    // Row 7: folded and overflowing: as row 6, with the human list folded into its summary row, its last.
    const taller = docked(humans(30), [...flight(12), ...queue(2)], columns, 10)
    if (both) {
      const [left, right] = columnsOf(taller) as [Node, Node]
      expect(lineTexts(right), where(7)).toEqual(['Agent TODO 12 active, 2 queued', ...flight(12).map(stepLine), '+2 queued'])
      expect(isFolded(left), where(7)).toBe(true)
      // The human list folds one row earlier, into the rows the band's window shows at its top: the header's two lines and the rows, the summary the last.
      expect(2 + (left.children as Node[]).length - 1, where(7)).toBeLessThanOrEqual(9)
    } else sameTree(taller, drawn(humans(30), [...flight(12), ...queue(2)], columns, 10), where(7))
  }
})

test('the squeezed header is two lines, the chip set to cut at its end and the count on the second line likewise: with no term stated the chip and ` 8 open ` fit the 19 columns whole, and a 20-column term\'s chip is set to cut at its end', () => {
  const header = (store: Store): Node[] => ((columnsOf(docked(store, flight(1)))[0] as Node).children as Node[])[0]?.children as Node[]
  const lines = header(humans(8))
  expect(lines).toHaveLength(2)
  const [chip, count] = lines.map(line => nodes(line, 'Text')[0] as Node)
  expect(chip).toMatchObject({ wrap: 'truncate-end', bold: true, backgroundColor: 'permission', children: [' Human TODO '] })
  expect(count).toMatchObject({ wrap: 'truncate-end', children: [' 8 open '] })
  expect(displayColumns(' Human TODO ')).toBeLessThanOrEqual(19)
  expect(displayColumns(' 8 open ')).toBeLessThanOrEqual(19)
  const termed = header({ ...humans(8, true), term: 'x'.repeat(20) })
  expect(termed).toHaveLength(2)
  expect(nodes(termed[0], 'Text')[0]).toMatchObject({ wrap: 'truncate-end', backgroundColor: 'warning', children: [` ${'x'.repeat(20)} TODO `] })
  expect(nodes(termed[1], 'Text')[0]).toMatchObject({ wrap: 'truncate-end', children: [' 8 open '] })
  // A sent item adds its count after the open one.
  const sent: Store = { ...humans(3), items: humans(3).items.map(it => (it.id === 1 ? { ...it, state: 'done-pending' as const } : it)) }
  expect(nodes(header(sent)[1], 'Text')[0]?.children).toEqual([' 2 open, 1 sent '])
})

test('beside the dock the fold counts the squeezed header as two lines and each row as one, whatever its title: at maxRows 10, twelve items fold into seven rows and the summary with one item in flight, and six rows and the summary with enough in flight to make the band taller, the summary row the last', () => {
  const store: Store = { items: Array.from({ length: 12 }, (_, k) => ({ ...at(k + 1, false), title: k % 2 === 0 ? LONGER : 'Hi' })), next: 13, term: null }
  for (const [todo, drawnRows, most] of [[flight(1), 7, 10], [flight(12), 6, 9]] as const) {
    const left = columnsOf(docked(store, todo, 52, 10))[0] as Node
    const kids = left.children as Node[]
    const where = `${todo.length} in flight`
    expect(kids[0]?.children, where).toHaveLength(2)
    expect(kids.filter(row => String(row.key).startsWith('item-')), where).toHaveLength(drawnRows)
    expect(nodes(kids[kids.length - 1], 'Button').map(b => b.key), where).toEqual(['band-more'])
    // The header's two lines and every row one line each: the human list's counted lines, within maxRows or the rows the band's window shows at its top.
    expect(2 + kids.length - 1, where).toBe(most)
  }
})

test('beside the dock the header gives up its count line when the summary row would not draw: two lines at maxRows 3, the chip alone at 2 with the summary row on its warning fill, and the chip alone with no row at 1', () => {
  const store: Store = { items: [{ ...at(1, true), title: LONG }, { ...at(2, false), title: LONG }], next: 3, term: null }
  const summary = '+1 blocking · +1 more […]'
  expect(displayColumns(summary)).toBe(25)
  for (const [maxRows, headerRows, drawsSummary] of [[3, 2, true], [2, 1, true], [1, 1, false]] as const) {
    const left = columnsOf(docked(store, flight(1), 52, maxRows))[0] as Node
    const kids = left.children as Node[]
    expect(kids[0]?.children, `${maxRows}`).toHaveLength(headerRows)
    expect(nodes(left, 'Button').filter(b => String(b.key).startsWith('title-')), `${maxRows}`).toEqual([])
    // The summary row is one line, its text cut to the 19 columns of the list.
    expect(nodes(left, 'Button').find(b => b.key === 'band-more')?.label, `${maxRows}`).toBe(drawsSummary ? '+1 blocking · +1 m…' : undefined)
    expect(kids.length, `${maxRows}`).toBe(drawsSummary ? 2 : 1)
    if (drawsSummary) expect(kids[1], `${maxRows}`).toMatchObject({ backgroundColor: 'warning' })
    // The human list's counted lines never pass maxRows.
    expect(headerRows + kids.length - 1, `${maxRows}`).toBeLessThanOrEqual(maxRows)
  }
})

test('a list drawn alone that is narrower than its chip folds as the squeezed list does: at 11 columns and maxRows 2 the header is the chip alone and the summary row takes the line that frees, and at maxRows 3 the header is two lines and the summary row', () => {
  const store: Store = { items: [at(1, false), at(2, false), at(3, false)], next: 4, term: null }
  for (const [maxRows, headerRows] of [[2, 1], [3, 2]] as const) {
    const tree = band(table, handlers, store, { ...view(), maxRows, claude: { items: [], columns: 11 } })
    const kids = (tree as Node).children as Node[]
    expect(kids[0]?.children, `${maxRows}`).toHaveLength(headerRows)
    expect(kids.length, `${maxRows}`).toBe(2)
    expect(nodes(tree, 'Button').map(b => b.key), `${maxRows}`).toEqual(['band-more'])
    expect(headerRows + kids.length - 1, `${maxRows}`).toBeLessThanOrEqual(maxRows)
  }
})

test('beside the dock, pressing a plain to-do\'s control, undoing it and letting its window end each leave the same human rows folded and the same control cells, at every maxRows', () => {
  const rowsFolded = (state: Partial<Item>, maxRows: number): { keys: string[]; folded: string } => {
    const items = Array.from({ length: 8 }, (_, k) => ({ ...at(k + 1, false), title: 'A to-do whose title is longer than the list beside the column', ...(k === 2 ? state : {}) }))
    const left = columnsOf(docked({ items, next: 9, term: null }, queue(1), 52, maxRows))[0] as Node
    const cellWidths = nodes(left, 'Box').filter(b => String(b.key).startsWith('item-')).map(row => (row.children as Node[])[2]?.width)
    return { keys: nodes(left, 'Button').map(b => String(b.key)), folded: JSON.stringify([nodes(left, 'Button').filter(b => b.key === 'band-more').map(b => b.label), cellWidths]) }
  }
  // The list is squeezed, so the pressed row is at the third rung: its pressed control is the undo button alone, under its own key where the open control's was, and the sent row
  // keeps both keys.
  const swapped = (keys: string[], to: string[]): string[] => keys.flatMap(key => (key === 'done-3' ? to : [key]))
  let folds = 0
  for (let maxRows = 1; maxRows <= 40; maxRows++) {
    const open = rowsFolded({}, maxRows)
    const pressed = rowsFolded({ state: 'done-waiting', pressedAt: 0, answer: null }, maxRows)
    const sent = rowsFolded({ state: 'done-pending', answer: null }, maxRows)
    expect(pressed.folded, `pressed, maxRows ${maxRows}`).toBe(open.folded)
    expect(sent.folded, `sent, maxRows ${maxRows}`).toBe(open.folded)
    expect(pressed.keys, `pressed, maxRows ${maxRows}`).toEqual(swapped(open.keys, ['undo-3']))
    expect(sent.keys, `sent, maxRows ${maxRows}`).toEqual(swapped(open.keys, ['done-3', 'undo-3']))
    if (open.keys.includes('band-more')) folds++
  }
  // The sweep crosses rows folded and rows whole: the squeezed header's two lines and the 8 rows fit from a maxRows of 10; from 2 to 9 they fold into the
  // summary row, and at 1 the chip draws alone with no row at all, so no summary either.
  expect(folds).toBe(8)
})

test('with the 3-second window and the id #12, beside the column a plain to-do and a decision pressed keep their title 4 columns in a squeezed list of 20 and 16 in one of 32, each title cut with an ellipsis, and the fold counts each row as one line', () => {
  const three: View = { ...view(), windowMs: 3000 }
  const rows: [string, Partial<Item>][] = [['a plain to-do', waiting(null)], ['a decision', { options: choicesOf(OPTION), ...waiting(OPTION) }]]
  for (const [list, room] of [[20, 4], [32, 16]] as const) {
    for (const [name, over] of rows) {
      const store: Store = { items: [{ ...at(12, false), title: LONG, ...over }], next: 13, term: null }
      const left = columnsOf(band(table, handlers, store, { ...three, maxRows: 1000, claude: { items: queue(1), columns: list + 32, isDocked: true } }))[0] as Node
      const [, title, control] = cellsOf(left, 12) as [Node, Node, Node]
      const where = `${name}, list of ${list}`
      expect(displayColumns(shown(title)), where).toBe(room)
      expect(shown(title), where).toContain('…')
      // A decision's title keeps its marker whole after the cut once the room holds it.
      expect(shown(title).endsWith(over.options === undefined || room < 5 ? '…' : '… […]'), where).toBe(true)
      expect([control.width, shown(control)], where).toEqual([9, ' ✓ [↶ 3s]'])
      // A squeezed row draws today's pressed text, its undo button under its own key and no armed button.
      expect(nodes(control, 'Button').map(b => b.key), where).toEqual(['undo-12'])
    }
  }
  // Twelve such rows at maxRows 10 are the header's two lines, seven rows and the summary, whatever their titles.
  const many: Store = { items: Array.from({ length: 12 }, (_, k) => ({ ...at(k + 1, false), title: LONGER })), next: 13, term: null }
  const left = columnsOf(docked(many, flight(1), 52, 10))[0] as Node
  expect((left.children as Node[]).length - 1 + 2).toBe(10)
})

test('in a squeezed list of 20 a title with a word longer than the list, a title with wide characters, a labelled to-do and a decision pressed with a reply each draw on one line, and the summary row draws on one line cut to 19 ending in an ellipsis', () => {
  const rows: [string, Item][] = [
    ['a word longer than the list', { ...at(12, false), title: 'Fix abcdefghijklmnopqrstuvwxyz now' }],
    ['wide characters', { ...at(12, false), title: '部署新版本到生产环境' }],
    ['a labelled to-do', { ...at(12, false), title: 'Pick a db', doneLabel: 'Go with sqlite' }],
    ['a decision pressed with a reply', { ...at(12, false), title: 'Pick a store', options: choicesOf('Use sqlite'), ...waiting('Not yet', true) }],
  ]
  for (const [name, row] of rows) {
    const { left, layout } = humanList({ items: [row], next: 13, term: null }, 20, SQUEEZED)
    const cells = cellsOf(left, 12)
    expect(rowOf(left, 12).flexDirection, name).toBeUndefined()
    expect(cells.map(cell => cell.type), name).toEqual(['Box', 'Box', 'Box'])
    const [prefix, title, control] = cells as [Node, Node, Node]
    expect(displayColumns(shown(prefix)) + displayColumns(shown(title)) + Number(control.width), name).toBeLessThanOrEqual(layout)
    expect(nodes(left, 'Button').filter(b => nodes(b, 'Text').length > 0), name).toEqual([])
  }
  const store: Store = { items: [{ ...at(1, true), title: LONG }, { ...at(2, false), title: LONG }], next: 3, term: null }
  const left = columnsOf(docked(store, flight(1), 52, 3))[0] as Node
  const more = nodes(left, 'Button').find(b => b.key === 'band-more')
  expect(more?.label).toBe('+1 blocking · +1 m…')
  expect(displayColumns(String(more?.label))).toBe(19)
  expect(nodes(more, 'Text')).toEqual([])
})

// A yes/no's armed control as it is drawn: the pressed mark, the other mark's cells blank (the mark and the space between the two, 4 columns), a space, then the undo button.
const ARMED_YES_TEXT = `[✓]${' '.repeat(4)} ${UNDO}`
const ARMED_LABELLED_TEXT = `[✓ ${LABEL}] ${UNDO}`

test('beside the dock, below 96 columns the human list is squeezed and from 96 it is not: a pressed labelled to-do\'s and yes/no\'s control shows its mark and undo at 95 and its armed control at 96, under a header that is the squeezed one at 95 and the usual one at 96', () => {
  const labelled: Item = { ...at(1, false), doneLabel: LABEL, ...waiting(LABEL) }
  const yes = yesNo({ id: 2, blocking: false, ...waiting('yes') })
  const store: Store = { items: [labelled, yes], next: 3, term: null }
  const left = (columns: number): Node => columnsOf(docked(store, queue(1), columns))[0] as Node
  const control = (columns: number, id: number): string => shown(cellsOf(left(columns), id).slice(-1)[0])
  expect(left(95)).toMatchObject({ width: 63 })
  expect(control(95, 1)).toBe(` ✓ ${UNDO}`)
  expect(control(95, 2)).toBe(` ✓ ${UNDO}`)
  expect(((left(95).children as Node[])[0] as Node).flexDirection).toBe('column')
  expect(left(96)).toMatchObject({ width: 64 })
  expect(control(96, 1)).toBe(` ${ARMED_LABELLED_TEXT}`)
  expect(control(96, 2)).toBe(` ${ARMED_YES_TEXT}`)
  expect(((left(96).children as Node[])[0] as Node).flexDirection).toBeUndefined()
  // The squeezed list has the undo button alone under its key, and the list that is not squeezed the pressed button under the open key and the undo button after it.
  expect(nodes(cellsOf(left(95), 1).slice(-1)[0], 'Button').map(b => b.key)).toEqual(['undo-1'])
  expect(nodes(cellsOf(left(96), 1).slice(-1)[0], 'Button').map(b => b.key)).toEqual(['done-1', 'undo-1'])
  expect(nodes(cellsOf(left(96), 2).slice(-1)[0], 'Button').map(b => b.key)).toEqual(['yes-2', 'undo-2'])
})

test('with the pane not docked a band of 120 draws a pressed labelled to-do\'s control and a yes/no\'s as the armed controls', () => {
  const labelled: Item = { ...at(1, false), doneLabel: LABEL, ...waiting(LABEL) }
  const yes = yesNo({ id: 2, blocking: false, ...waiting('yes') })
  const left = columnsOf(drawn({ items: [labelled, yes], next: 3, term: null }, queue(1), 120))[0] as Node
  expect(shown(cellsOf(left, 1).slice(-1)[0])).toBe(` ${ARMED_LABELLED_TEXT}`)
  expect(shown(cellsOf(left, 2).slice(-1)[0])).toBe(` ${ARMED_YES_TEXT}`)
})

test('a human list with no Claude items is never squeezed, docked or not, at any width: its rows keep the ladder from the first rung, and a reply reads `✓ replied`', () => {
  const replied: Item = { ...at(1, false), ...waiting('Not yet', true) }
  const store: Store = { items: [replied], next: 2, term: null }
  for (const columns of [52, 56, 70, 95, 96]) {
    for (const isDocked of [true, false]) {
      expect(JSON.stringify(drawn(store, [], columns, 50, isDocked)), `${columns}, ${isDocked}`).toContain('✓ replied ')
      sameTree(drawn(store, [], columns, 50, isDocked), drawn(store, [], columns))
    }
  }
})

// The Claude column's press targets: the counts in its header and its `+N queued` row, each a button in a row of its own. Its heading is text and each step's row is a glyph text beside a
// title text and, where the step's ETA is drawn, a tail text, with no address, press or hover: no pane shows a Claude item by itself.
const claudeLines = (right: Node): Node[] => right.children as Node[]
const withClaude = (human: Store, todo: TodoItem[], press: Handlers = handlers, columns = 120): Node =>
  band(table, press, human, { ...view(), maxRows: 50, claude: { items: todo, columns } }) as Node

test('the Claude column is a row of the heading as text and the counts as a plain button, then a row of a glyph text, a title text and an ETA tail text for each step, and +N queued as a dim plain button in a row of its own', () => {
  const right = columnsOf(withClaude(humans(4), [...flight(1), ...queue(5)]))[1] as Node
  const lines = claudeLines(right)
  expect(lineTexts(right)).toEqual(['Agent TODO 1 active, 5 queued', '◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2', '+3 queued'])
  expect(lines.map(line => line.type)).toEqual(['Box', 'Box', 'Box', 'Box', 'Box'])
  // The heading keeps its space and is text; the counts are the button, addressed `claude-header`.
  expect((lines[0]?.children as Node[]).map(part => [part.type, shown(part)])).toEqual([['Text', 'Agent TODO '], ['Button', '1 active, 5 queued']])
  // The rows are the three texts and nothing else: no key, press or hover, and the dim and the colours are the state's alone.
  expect(lines.slice(1, 4)).toStrictEqual([flyingRow(' f1', ' · eta f1'), queuedRow(' q1', ' · eta q1'), queuedRow(' q2', ' · eta q2')])
  expect(nodes(right, 'Button').map(button => [button.key, button.label, button.plain, button.dimColor])).toEqual([
    ['claude-header', '1 active, 5 queued', true, undefined],
    ['claude-queued', '+3 queued', true, true],
  ])
  expect((lines[4]?.children as Node[]).map(part => part.key)).toEqual(['claude-queued'])
  expect(JSON.stringify(right)).not.toContain('claude-row')
})

test('a press on the counts and on +N queued runs the one handler for the Claude column, and no other; nothing else in the column takes a press or a hover', () => {
  const calls: string[] = []
  const press: Handlers = {
    pick: () => void calls.push('pick'),
    done: () => void calls.push('done'),
    sendNow: () => void calls.push('send now'),
    undo: () => void calls.push('undo'),
    more: () => void calls.push('more'),
    reply: () => void calls.push('reply'),
    copy: () => void calls.push('copy'),
    backlog: () => void calls.push('backlog'),
    stamp: () => void calls.push('stamp'),
  }
  const right = columnsOf(withClaude(humans(4), [...flight(1), ...queue(5)], press))[1] as Node
  for (const button of nodes(right, 'Button')) (button.onPress as () => void)()
  expect(calls).toEqual(['backlog', 'backlog'])
  for (const node of [...nodes(right, 'Box'), ...nodes(right, 'Text')]) expect([node.onPress, node.hover], JSON.stringify(node)).toEqual([undefined, undefined])
})

test('the column drawn alone is the same: the counts as a button, each in-flight row as a glyph text, a title text and an ETA tail text, and +3 queued as a button', () => {
  const column = columnsOf(withClaude(humans(0), [...flight(2), ...queue(3)]))[0] as Node
  expect(claudeLines(column).map(line => [line.type, shown(line)])).toEqual([
    ['Box', 'Agent TODO 2 active, 3 queued'],
    ['Box', '◐ f1 · eta f1'],
    ['Box', '◐ f2 · eta f2'],
    ['Box', '+3 queued'],
  ])
  expect(claudeLines(column).slice(1, 3)).toStrictEqual([flyingRow(' f1', ' · eta f1'), flyingRow(' f2', ' · eta f2')])
  expect(nodes(column, 'Button').map(button => [button.key, button.label])).toEqual([['claude-header', '2 active, 3 queued'], ['claude-queued', '+3 queued']])
})

test('in a queued-only column drawn alone, at 120 and at 12, the +N queued button runs the backlog handler', () => {
  for (const columns of [120, 12]) {
    const calls: string[] = []
    const press: Handlers = { ...handlers, backlog: () => void calls.push('backlog') }
    const column = columnsOf(withClaude(humans(0), queue(3), press, columns))[0] as Node
    const queued = nodes(column, 'Button').filter(button => button.key === 'claude-queued')
    expect(queued, `${columns}`).toHaveLength(1)
    for (const button of queued) (button.onPress as () => void)()
    expect(calls, `${columns}`).toEqual(['backlog'])
  }
})

test('in a column of 20 layout columns a row of 60 columns is cut within the 20, its glyph whole, its title ending in an ellipsis and its ETA tail cut to the room left, no wide character split; the header and +N queued are cut the same way, +N queued dim, and a row that fits is whole', () => {
  expect(displayColumns('漢')).toBe(2)
  const todo: TodoItem[] = [
    { title: 'x'.repeat(58), state: 'in_flight', eta: 'no ETA' },
    { title: '漢'.repeat(29), state: 'in_flight', eta: 'no ETA' },
    { title: 'short', state: 'in_flight', eta: 'no ETA' },
    ...queue(4),
  ]
  // The human list is 6 lines: the column's header and three in-flight rows leave room for one queued row and `+3 queued`.
  const column = claudeColumn(table, handlers, todo, { box: 20, layout: 20 }, 6) as Node
  expect(lineTexts(column)).toEqual([
    'Agent TODO 3 active…',
    `◐ ${'x'.repeat(9)}… · no E…`,
    `◐ ${'漢'.repeat(4)}… · no E…`,
    '◐ short · no ETA',
    '○ q1 · eta q1',
    '+3 queued',
  ])
  expect(lineTexts(column).map(line => displayColumns(line)).every(columns => columns <= 20)).toBe(true)
  expect(claudeLines(column).map(line => line.type)).toEqual(['Box', 'Box', 'Box', 'Box', 'Box', 'Box'])
  expect(nodes(column, 'Button').map(button => [button.key, button.dimColor])).toEqual([['claude-header', undefined], ['claude-queued', true]])
  // `+3 queued` is cut like the rest where the column is narrower than it, and stays a dim button; the header is then the cut heading as text alone.
  const narrow = claudeColumn(table, handlers, [...flight(1), ...queue(3)], { box: 6, layout: 6 }, 3) as Node
  expect(claudeLines(narrow).map(line => [line.type, shown(line)])).toEqual([['Box', 'Agent…'], ['Box', '◐ f1'], ['Box', '+3 qu…']])
  expect(nodes(narrow, 'Button').map(button => [button.key, button.label, button.dimColor])).toEqual([['claude-queued', '+3 qu…', true]])
})

test('at a layout width of 55 a step with an ETA is its glyph, its title and its ETA tail, in flight or queued; a 70-character title with `~10 min` is cut to 44 columns before its tail', () => {
  const long = 'x'.repeat(70)
  const todo: TodoItem[] = [
    { title: 'Run the tests', state: 'in_flight', eta: '~10 min' },
    { title: long, state: 'in_flight', eta: '~10 min' },
    { title: 'Write the README', state: 'queued', eta: 'after tests' },
  ]
  // A band of 120 is a column of 56, laid out in 55 beside the human list. Its header and two in-flight rows leave room beside six human items for the queued row.
  const right = columnsOf(drawn(humans(6), todo, 120))[1] as Node
  expect(Number(right.width) - Number(right.paddingLeft)).toBe(55)
  // The glyph, the title's 44 columns (its space among them) and the tail's 10 are the 55.
  expect(claudeLines(right).slice(1)).toStrictEqual([
    flyingRow(' Run the tests', ' · ~10 min'),
    flyingRow(` ${'x'.repeat(42)}…`, ' · ~10 min'),
    queuedRow(' Write the README', ' · after tests'),
  ])
  expect(lineTexts(right).slice(1)).toEqual(['◐ Run the tests · ~10 min', `◐ ${'x'.repeat(42)}… · ~10 min`, '○ Write the README · after tests'])
})

test('a step row with an ETA is never wider than the layout width, at every width from 1 to 60: the tail is the pane\'s tail rule for the head, the title is cut in the room the glyph and the tail leave, 11 columns or more wherever both are drawn and the title is cut, and where the tail keeps no character of the ETA the row is the glyph and the title cut at the width less the glyph\'s', () => {
  // The in-flight row and the first queued row, of a list with two queued steps: where the header has no press (a layout of 12 or less) the last queued line is `+N queued`, so a lone queued step would not be a row.
  const rowsAt = (layout: number, todo: TodoItem[]): Node[] => claudeLines(claudeColumn(table, handlers, todo, { box: layout, layout }, 20) as Node).slice(1, 3)
  const titles = ['f1', '漢', 'x'.repeat(80), '漢'.repeat(40), 'a漢b'.repeat(8)]
  const etas = ['~10 min', 'z'.repeat(30), '漢'.repeat(30), 'no ETA']
  for (let layout = 1; layout <= 60; layout++) {
    for (const title of titles) {
      for (const eta of etas) {
        const steps = (['in_flight', 'queued'] as const).map((state): TodoItem => ({ title, state, eta }))
        const rows = rowsAt(layout, [...steps, ...queue(1)])
        steps.forEach((step, k) => {
          const where = `${layout}, ${step.state}, ${title}, ${eta}`
          const row = rows[k] as Node
          const glyph = displayColumns(GLYPH[step.state])
          const whole = ` ${title}`
          const tail = backlogTail(`${GLYPH[step.state]}${whole}`, etaTail(step), layout)
          const room = layout - glyph - displayColumns(tail)
          const cut = cutToColumns(whole, room)
          // The glyph is always drawn whole, then the title where its cut keeps a column, then the tail where the rule keeps a character of the ETA.
          expect(row.children, where).toStrictEqual([glyphText(step.state), ...(cut === '' ? [] : [titleText(step.state, cut)]), ...(tail === '' ? [] : [tailText(tail)])])
          expect(displayColumns(shown(row)), where).toBeLessThanOrEqual(layout)
          if (tail !== '' && cut !== whole) expect(room, where).toBeGreaterThanOrEqual(11)
          expect(displayColumns(cut), where).toBeLessThanOrEqual(room)
          if (cut !== whole) expect(displayColumns(cut), where).toBeGreaterThanOrEqual(displayColumns(title) === title.length ? room : room - 1)
          // Where the tail keeps no character of the ETA the row is the one drawn before it had tails: the line cut at the width, and at 1 the glyph alone.
          if (tail === '') expect(shown(row), where).toBe(layout === 1 ? GLYPH[step.state] : cutToColumns(`${GLYPH[step.state]}${whole}`, layout))
        })
      }
    }
  }
  // At layout 2 the in-flight row `f1` and the first queued row read their glyph and an ellipsis.
  expect(rowsAt(2, [...flight(1), ...queue(2)]).map(row => shown(row))).toEqual(['◐…', '○…'])
})

// The backlog pane: the Claude list whole, read-only. The header is one line the engine cuts at its end, and under it the stamp's row: the stamp's live text, or a blank row where the list has no
// stamp or the body is too narrow for the whole text. Each item is one row of three parts: its glyph, which does not shrink, its title, which gives
// way and which the engine cuts at its end in the room the glyph and the tail leave, and the item's ETA tail, dim and never shrunk.
const BLANK_ROW = { type: 'Box', height: 1 }
test('the backlog view is a header line with the counts in the long form, the stamp row, and then every item, in-flight first and each group in written order: each a row of the glyph in a box that does not shrink, the space and the whole title in a box that gives way, set to cut at its end, and a dim part that does not shrink, holding its tail', () => {
  const todo: TodoItem[] = [
    { title: 'Queued first', state: 'queued', eta: 'no ETA' },
    { title: 'x'.repeat(80), state: 'in_flight', eta: '~10 min' },
    { title: 'Queued second', state: 'queued', eta: 'no ETA' },
    { title: '漢'.repeat(40), state: 'in_flight', eta: 'no ETA' },
  ]
  const row = (state: 'in_flight' | 'queued', title: string, tail: string) => ({
    type: 'Box',
    children: [
      { type: 'Box', flexShrink: 0, children: [glyphText(state)] },
      { type: 'Box', flexShrink: 1, children: [{ type: 'Text', ...(state === 'queued' ? { dimColor: true } : {}), wrap: 'truncate-end', children: [` ${title}`] }] },
      { type: 'Box', flexShrink: 0, children: [{ type: 'Text', dimColor: true, children: [tail] }] },
    ],
  })
  expect((backlogPane(table, handlers, todo, 120) as Node).children).toStrictEqual([
    { type: 'Text', wrap: 'truncate-end', children: ['Agent TODO 2 in flight, 2 queued'] },
    BLANK_ROW,
    row('in_flight', 'x'.repeat(80), ' · ~10 min'),
    row('in_flight', '漢'.repeat(40), ' · no ETA'),
    row('queued', 'Queued first', ' · no ETA'),
    row('queued', 'Queued second', ' · no ETA'),
  ])
})

// A backlog row's parts side by side: the glyph's box, the title's box and the ETA tail's box, which is left out where no ETA character fits.
const rowParts = (row: Node): { glyph: Node; title: Node; tail: Node | undefined } => {
  const [glyph, title, tail] = row.children as Node[]
  return { glyph: glyph as Node, title: title as Node, tail }
}

test('the last part of each backlog row is its entry\'s ETA tail, dim in both states, and an item stored with no ETA ends its row with ` · no ETA`', () => {
  const todo: TodoItem[] = [
    { title: 'Run the tests', state: 'in_flight', eta: '~10 min' },
    { title: 'Ship it', state: 'queued', eta: 'z'.repeat(30) },
    { title: 'Wait', state: 'queued', eta: 'no ETA' },
  ]
  const rows = (backlogPane(table, handlers, todo, 120) as Node).children?.slice(2) as Node[]
  expect(rows.map(row => nodes(rowParts(row).tail, 'Text').map(text => [shown(text), text.dimColor]))).toEqual(todo.map(it => [[etaTail(it), true]]))
  expect(rows.map(row => shown(row))).toEqual(['◐ Run the tests · ~10 min', `○ Ship it · ${'z'.repeat(30)}`, '○ Wait · no ETA'])
})

test('a backlog row\'s tail is cut to the room the body leaves beside the head\'s minimum and left out where no ETA character fits, while the head stays whole', () => {
  const cjk = '漢'.repeat(30)
  const todo: TodoItem[] = [
    { title: 'x'.repeat(80), state: 'in_flight', eta: cjk },
    { title: 'x'.repeat(80), state: 'queued', eta: '~10 min' },
  ]
  const tails = (body: number): string[][] => ((backlogPane(table, handlers, todo, body) as Node).children?.slice(2) as Node[]).map(row => nodes(rowParts(row).tail, 'Text').map(text => shown(text)))
  expect(tails(48)).toEqual([[` · ${'漢'.repeat(16)}…`], [' · ~10 min']])
  expect(tails(97)).toEqual([[etaTail(todo[0] as TodoItem)], [' · ~10 min']])
  expect(tails(14)).toEqual([[], []])
  const heads = ((backlogPane(table, handlers, todo, 14) as Node).children?.slice(2) as Node[]).map(row => shown(rowParts(row).glyph) + shown(rowParts(row).title))
  expect(heads).toEqual([`◐ ${'x'.repeat(80)}`, `○ ${'x'.repeat(80)}`])
})

test('a backlog row whose head is under the 12-column minimum keeps its tail beside the head\'s own columns: the head handed to the tail rule is the glyph, a space and the title', () => {
  // `◐ Wait` is 6 columns, so a body of 12 leaves the tail 6, ` · ~1…`; handed the title alone, 4 columns, the tail would keep 8.
  const todo: TodoItem[] = [{ title: 'Wait', state: 'in_flight', eta: '~10 min' }, { title: 'Wait', state: 'queued', eta: '~10 min' }]
  const rows = (backlogPane(table, handlers, todo, 12) as Node).children?.slice(2) as Node[]
  expect(rows.map(row => nodes(rowParts(row).tail, 'Text').map(text => shown(text)))).toEqual([[' · ~1…'], [' · ~1…']])
})

test('a step has the same style in the column and in the pane: the glyph in the state\'s colour and not dim, an in-flight title with no colour and no dim and a queued title dim with no colour, and the ETA tail dim with no colour in both states; no node of a step row takes a press, has an address or has a hover', () => {
  const todo = [...flight(1), ...queue(1)]
  const inColumn = claudeLines(claudeColumn(table, handlers, todo, { box: 40, layout: 40 }, 10) as Node).slice(1)
  const inPane = (backlogPane(table, handlers, todo, 80) as Node).children?.slice(2) as Node[]
  // A row's glyph and title by their props alone: the cut text and the pane's wrap are not the style.
  const styleOf = (row: Node) => [rowParts(row).glyph, rowParts(row).title].flatMap(part => nodes(part, 'Text')).map(({ children, wrap, ...style }) => style)
  const flying = [{ type: 'Text', color: 'suggestion' }, { type: 'Text' }]
  const queued = [{ type: 'Text', color: 'planMode' }, { type: 'Text', dimColor: true }]
  const tail = { type: 'Text', dimColor: true }
  expect(inPane.map(styleOf)).toStrictEqual([flying, queued])
  expect(inPane.map(row => nodes(rowParts(row).tail, 'Text').map(({ children, ...style }) => style))).toStrictEqual([[tail], [tail]])
  expect(inColumn.map(row => nodes(row, 'Text').map(({ children, ...style }) => style))).toStrictEqual([[...flying, tail], [...queued, tail]])
  for (const row of [...inColumn, ...inPane]) for (const node of [...nodes(row, 'Box'), ...nodes(row, 'Text')]) expect([node.key, node.onPress, node.hover], JSON.stringify(node)).toEqual([undefined, undefined, undefined])
})

test('the backlog view asks for one row for its header, one for its stamp and one for each item, as many as it draws, stamped or not: 3, 5 and 14 rows for lists of 1, 3 and 12 items', () => {
  for (const [items, rows] of [[1, 3], [3, 5], [12, 14]] as const) {
    const todo = [...flight(Math.ceil(items / 2)), ...queue(Math.floor(items / 2))]
    expect(todo).toHaveLength(items)
    expect(backlogRows(todo), `${items} items`).toBe(rows)
    expect((backlogPane(table, handlers, todo, 120) as Node).children, `${items} items, unstamped`).toHaveLength(rows)
    expect((backlogPane(table, handlers, todo, 120, '', { stamp: STAMP_NOW, now: STAMP_NOW }) as Node).children, `${items} items, stamped`).toHaveLength(rows)
  }
})

test('the backlog view drawn from an empty list is its header line and its blank stamp row, and asks for those two rows', () => {
  const tree = backlogPane(table, handlers, [], 120) as Node
  expect((tree.children as Node[]).map(line => [line.type, line.wrap, shown(line)])).toEqual([['Text', 'truncate-end', 'Agent TODO 0 in flight, 0 queued'], ['Box', undefined, '']])
  expect(backlogRows([])).toBe(2)
})

test('the backlog view\'s header line is the heading of the name stated and the counts in the long form, set to cut at its end, and its rows are the ones it draws with no name', () => {
  const todo = [...flight(2), ...queue(2)]
  const tree = backlogPane(table, handlers, todo, 120, 'Ada') as Node
  expect((tree.children as Node[])[0]).toStrictEqual({ type: 'Text', wrap: 'truncate-end', children: ['Ada TODO 2 in flight, 2 queued'] })
  sameTree((tree.children as Node[]).slice(1), ((backlogPane(table, handlers, todo, 120) as Node).children as Node[]).slice(1))
  expect(shown((backlogPane(table, handlers, [], 120, 'Ada: backend') as Node).children?.[0])).toBe('Ada: backend TODO 0 in flight, 0 queued')
  expect(backlogRows(todo)).toBe(6)
})

test('the backlog view cuts the name first at its body width: a name of 60 columns is `xxxxxxxxxxxxxxxxxxxx…` in 48 with the counts whole, and once it is an ellipsis the line is `… TODO <counts>` cut at the width, never wider than it', () => {
  const todo = [...flight(2), ...queue(2)]
  const name = 'x'.repeat(60)
  const header = (body: number): string => shown((backlogPane(table, handlers, todo, body, name) as Node).children?.[0])
  expect(header(48)).toBe(`${'x'.repeat(20)}… TODO 2 in flight, 2 queued`)
  expect(header(28)).toBe('… TODO 2 in flight, 2 queued')
  expect(header(27)).toBe('… TODO 2 in flight, 2 queu…')
  expect(header(7)).toBe('… TODO…')
  expect(header(1)).toBe('…')
  // Whole where the 87 columns of the line fit.
  for (const body of [87, 100, 120]) expect(header(body), `${body}`).toBe(`${name} TODO 2 in flight, 2 queued`)
  for (let body = 1; body <= 120; body++) expect(displayColumns(header(body)), `${body}`).toBeLessThanOrEqual(body)
})

test('with the name stated the backlog view\'s header line is cut to the width a wide or a joined name leaves, whole sequences only', () => {
  const todo = [...flight(2), ...queue(2)]
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
  for (const name of ['漢'.repeat(30), family.repeat(8)]) {
    for (let body = 1; body <= 80; body++) {
      const line = shown((backlogPane(table, handlers, todo, body, name) as Node).children?.[0])
      expect(displayColumns(line), `${JSON.stringify(name)} in ${body}`).toBeLessThanOrEqual(body)
      expect(line.includes('\u{200d}…') || line.includes('\u{200d} '), `${JSON.stringify(name)} in ${body}`).toBe(false)
    }
  }
})

test('the backlog view draws no control that could change the Claude list: no field or markdown, and no button but the stamp\'s, which asks the agent a question and is there only where the list is stamped', () => {
  const tree = backlogPane(table, handlers, [...flight(2), ...queue(2)], 120)
  expect(nodes(tree, 'Button')).toEqual([])
  expect(nodes(tree, 'Input')).toEqual([])
  expect(nodes(backlogPane(withInput, handlers, [...flight(2), ...queue(2)], 120), 'Input')).toEqual([])
  expect(nodes(tree, 'Markdown')).toEqual([])
  const stamped = backlogPane(withInput, handlers, [...flight(2), ...queue(2)], 120, '', { stamp: STAMP_NOW, now: STAMP_NOW })
  expect(nodes(stamped, 'Button').map(b => b.key)).toEqual(['backlog-stamp'])
  expect(nodes(stamped, 'Input')).toEqual([])
  expect(nodes(stamped, 'Markdown')).toEqual([])
})

test('the item pane given the Claude list\'s selection draws no human item', () => {
  const three: Store = { items: [1, 3, 5].map(id => ({ ...item, id, title: `t${id}`, detail: `brief ${id}` })), next: 6, term: null }
  const tree = pane(table, handlers, three, { ...view(), selected: 'claude-todo' })
  expect(nodes(tree, 'Markdown')).toEqual([])
  expect(nodes(tree, 'Button')).toEqual([])
})

// The stamp in the human list's header. The count text is the counts and, after them, the stamp's live text (stamp.ts): ` 3 open, 1 sent · updated 3m ago `. A stamp is drawn whole or
// not at all, and `drawnStamps` is what the band's hook asks the refresh with: the next time the text of each stamp the band drew whole changes.
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// A time on the local calendar, as the stamp module's own tests build theirs, so the dated texts hold in any time zone.
const STAMP_NOW = new Date(2026, 11, 7, 12, 0).getTime()

// The view the band is drawn with at `now`: `todo` is the Claude list beside it (none: the human list alone), and `stamp` the time of its last update (left out: never stamped).
const viewAt = (now: number, columns: number, over: { todo?: TodoItem[]; maxRows?: number; isDocked?: boolean; stamp?: number } = {}): View => ({
  ...view(),
  now,
  maxRows: over.maxRows ?? 50,
  claude: { items: over.todo ?? [], columns, isDocked: over.isDocked ?? false, ...(over.stamp === undefined ? {} : { stamp: over.stamp }) },
})
const stampedList = (n: number, stamp: number | undefined, over: Partial<Store> = {}): Store => ({ ...humans(n), ...(stamp === undefined ? {} : { stamp }), ...over })
const drawnAt = (store: Store, v: View): Node => band(table, handlers, store, v) as Node

// The header's cells as the text each draws: the chip, and the count where the header draws one. The header is the box whose child box holds the chip, a bold text on a fill.
const isChip = (n: Node): boolean => n.type === 'Text' && n.bold === true && n.backgroundColor !== undefined
const headerOf = (tree: Node): Node => {
  const found = nodes(tree, 'Box').find(box => ((box.children ?? []) as Node[]).some(child => child.type === 'Box' && ((child.children ?? []) as Node[]).some(isChip)))
  if (found === undefined) throw new Error('the tree draws no header')
  return found
}
const headerCells = (tree: Node): string[] => ((headerOf(tree).children ?? []) as Node[]).map(shown)
const itemRows = (tree: Node): number => nodes(tree, 'Box').filter(box => String(box.key).startsWith('item-')).length

test('a stamped list\'s header has the stamp after its counts, whole, at 96 and at 140 columns, alone and beside the Claude column: ` 1 open · updated just now ` right after an add, the sent count before the stamp', () => {
  const sent = stampedList(2, STAMP_NOW)
  sent.items[1] = { ...(sent.items[1] as Item), state: 'done-pending' }
  for (const columns of [96, 140]) {
    for (const todo of [[], flight(1)]) {
      const where = `${columns} columns, ${todo.length === 0 ? 'alone' : 'beside the column'}`
      expect(headerCells(drawnAt(stampedList(1, STAMP_NOW), viewAt(STAMP_NOW, columns, { todo }))), where).toEqual([' Human TODO ', ' 1 open · updated just now '])
      expect(headerCells(drawnAt(sent, viewAt(STAMP_NOW, columns, { todo }))), where).toEqual([' Human TODO ', ' 1 open, 1 sent · updated just now '])
      // The text is the stamp module's at the time the draw read.
      expect(headerCells(drawnAt(stampedList(1, STAMP_NOW), viewAt(STAMP_NOW + 5 * MINUTE, columns, { todo })))[1], where).toBe(' 1 open · updated 5m ago ')
    }
  }
})

test('a stamp of 0 is a stamp: the header draws it, and asks for its change a minute after it', () => {
  const store = stampedList(1, 0)
  const v = viewAt(30_000, 120)
  expect(headerCells(drawnAt(store, v))[1]).toBe(' 1 open · updated just now ')
  expect(drawnStamps(store, v)).toEqual([60_000])
})

test('an unstamped list draws its header as it always did, in every shape of it, and asks for no redraw: the counts alone', () => {
  const shapes: [string, Store, View][] = [
    ['plain, alone', humans(8), viewAt(STAMP_NOW, 140)],
    ['plain, beside the column', humans(8), viewAt(STAMP_NOW, 96, { todo: flight(1) })],
    ['stacked, squeezed', humans(8), viewAt(STAMP_NOW, 60, { todo: flight(1), isDocked: true })],
    ['stacked, narrower than its chip', { ...humans(8), term: 'x'.repeat(20) }, viewAt(STAMP_NOW, 26)],
    ['no width to lay out in', humans(8), { ...view(), now: STAMP_NOW }],
  ]
  for (const [name, store, v] of shapes) {
    const cells = headerCells(drawnAt(store, v))
    expect(cells[1], name).toBe(' 8 open ')
    expect(drawnStamps(store, v), name).toEqual([])
    expect(JSON.stringify(drawnAt(store, v)), name).not.toContain('updated')
  }
})

test('the band asks for the stamp it drew whole and for none it did not: the plain header at every width, a band with no width, and not the Claude column drawn alone with no human item', () => {
  const store = stampedList(3, STAMP_NOW)
  const due = STAMP_NOW + MINUTE
  const full = ' 3 open · updated just now '
  // A plain header wraps its count, so it draws the stamp whole at any width its chip fits.
  for (let columns = 13; columns <= 140; columns++) {
    const v = viewAt(STAMP_NOW, columns)
    expect(headerCells(drawnAt(store, v))[1], `${columns}`).toBe(full)
    expect(drawnStamps(store, v), `${columns}`).toEqual([due])
  }
  for (const columns of [96, 120, 140]) expect(drawnStamps(store, viewAt(STAMP_NOW, columns, { todo: flight(2) })), `${columns} beside the column`).toEqual([due])
  const unsized: View = { ...view(), now: STAMP_NOW }
  expect(headerCells(drawnAt(store, unsized))[1]).toBe(full)
  expect(drawnStamps(store, unsized)).toEqual([due])
  // No human item: the band is the Claude column alone, which draws no header and no stamp.
  const empty = stampedList(0, STAMP_NOW)
  const alone = viewAt(STAMP_NOW, 120, { todo: flight(2) })
  expect(JSON.stringify(drawnAt(empty, alone))).not.toContain('updated')
  expect(drawnStamps(empty, alone)).toEqual([])
})

test('the header takes the lines the stamped count wraps to beside its chip, and the fold takes them from the rows: ` review TODO ` and ` 8 open · updated just now ` fill a list of 40 exactly, and in 39 columns the first text wraps', () => {
  const MAX_ROWS = 6
  // The count's text and its lines at each age, in a list of 40 (the text of `just now` fills it) and in one of 39 (it does not). The dated text of 48 hours is the longest and wraps in both.
  const wanted: [number, string, number, number][] = [
    [0, ' 8 open · updated just now ', 1, 2],
    [MINUTE, ' 8 open · updated 1m ago ', 1, 1],
    [10 * MINUTE, ' 8 open · updated 10m ago ', 1, 1],
    [HOUR, ' 8 open · updated 1h ago ', 1, 1],
    [48 * HOUR, ' 8 open · updated Dec 5 12:00 ', 2, 2],
  ]
  for (const [age, text, at40, at39] of wanted) {
    for (const [columns, lines] of [[40, at40], [39, at39]] as const) {
      const where = `age ${age / MINUTE} min, ${columns} columns`
      const tree = drawnAt(stampedList(8, STAMP_NOW - age, { term: 'review' }), viewAt(STAMP_NOW, columns, { maxRows: MAX_ROWS }))
      const [chip, count] = headerCells(tree) as [string, string]
      expect(chip, where).toBe(' review TODO ')
      expect(count, where).toBe(text)
      // The header's lines are the count's wrapped lines (layout.ts), and the rows are what the fold leaves of the band's height: one fewer than the room for the summary row.
      expect(headerLines(chip, count, columns), where).toBe(lines)
      expect(itemRows(tree), where).toBe(MAX_ROWS - 1 - lines)
    }
  }
})

test('between two change times of the stamp the band is the same tree, and at each the header\'s text is the next: 107 changes in the first 48 hours, drawn where the text wraps at one of them and where it fills the line', () => {
  for (const columns of [39, 40, 96]) {
    const store = stampedList(8, STAMP_NOW, { term: 'review' })
    const at = (now: number): Node => drawnAt(store, viewAt(now, columns, { maxRows: 6 }))
    let now = STAMP_NOW
    let changes = 0
    for (;;) {
      const next = stampChange(STAMP_NOW, now)
      if (next === null || next > STAMP_NOW + 48 * HOUR) break
      const first = at(now)
      expect(JSON.stringify(at(next - 1)), `${columns}, ${now - STAMP_NOW} ms in`).toBe(JSON.stringify(first))
      expect(headerCells(at(next))[1], `${columns}, at ${next - STAMP_NOW} ms`).not.toBe(headerCells(first)[1])
      expect(drawnStamps(store, viewAt(now, columns)), `${columns}, ${now - STAMP_NOW} ms in`).toEqual([next])
      now = next
      changes++
    }
    expect(changes, `${columns}`).toBe(107)
  }
})

// One age in each tier of the stamp's text: just now, minutes of one and two digits, hours of one and two, the date with a one-digit and a two-digit day, and a date of an earlier year.
const TIER_AGES = [0, MINUTE, 10 * MINUTE, HOUR, 10 * HOUR, 47 * HOUR, 3 * DAY, 20 * DAY, 400 * DAY]

test('a stacked header draws the stamp whole or not at all: at every layout width from 20 to 40, in a squeezed list beside the docked pane and in a list narrower than its 20-column term\'s chip, for every tier of the stamp, its count line holds the whole stamp when that fits the width and the counts alone when it does not, and the band asks for the stamp only when it drew it', () => {
  let wholes = 0
  let nones = 0
  for (const age of TIER_AGES) {
    const stamp = STAMP_NOW - age
    const full = ` 8 open · ${liveStamp(stamp, STAMP_NOW)} `
    const change = stampChange(stamp, STAMP_NOW)
    for (let width = 20; width <= 40; width++) {
      // The squeezed list's box is the band less the column's 32, and its layout width the box less the empty column it keeps.
      const cases: [string, Store, View][] = [['squeezed', stampedList(8, stamp), viewAt(STAMP_NOW, width + 33, { todo: flight(1), isDocked: true })]]
      if (width <= 27) cases.push(['narrower than its chip', stampedList(8, stamp, { term: 'x'.repeat(20) }), viewAt(STAMP_NOW, width)])
      for (const [kind, store, v] of cases) {
        const where = `${kind}, ${full.trim()}, ${width} columns`
        const tree = drawnAt(store, v)
        expect(headerOf(tree).flexDirection, where).toBe('column')
        const cells = headerCells(tree)
        expect(cells, where).toHaveLength(2)
        const fits = displayColumns(full) <= width
        expect(cells[1], where).toBe(fits ? full : ' 8 open ')
        expect(drawnStamps(store, v), where).toEqual(fits && change !== null ? [change] : [])
        if (fits) wholes++
        else nones++
      }
    }
  }
  // Both branches ran: the stamp fits some widths and tiers and not others.
  expect(wholes).toBeGreaterThan(50)
  expect(nones).toBeGreaterThan(50)
})

test('a stacked header with no line for its count is the chip alone and draws no stamp, and the band asks for none: at maxRows 2 beside the docked pane, in a list wide enough for the whole stamp', () => {
  const store = stampedList(8, STAMP_NOW)
  const squeezedAt = (maxRows: number): View => viewAt(STAMP_NOW, 40 + 33, { todo: flight(1), isDocked: true, maxRows })
  const cramped = drawnAt(store, squeezedAt(2))
  expect(headerCells(cramped)).toEqual([' Human TODO '])
  expect(JSON.stringify(cramped)).not.toContain('updated')
  expect(drawnStamps(store, squeezedAt(2))).toEqual([])
  // With the room for its count line, the same list, width and clock draw the stamp, and ask for it.
  expect(headerCells(drawnAt(store, squeezedAt(10)))).toEqual([' Human TODO ', ' 8 open · updated just now '])
  expect(drawnStamps(store, squeezedAt(10))).toEqual([STAMP_NOW + MINUTE])
})

test('the band asks for exactly the stamps it draws whole: in every combination of width, height, dock, Claude list, term and age of a sweep, any trace of the stamp in the header is the whole of it, and the ask follows', () => {
  let drew = 0
  let left = 0
  for (const term of [null, 'x'.repeat(20)]) {
    for (const columns of [10, 12, 19, 20, 27, 28, 39, 40, 52, 53, 60, 63, 64, 95, 96, 140]) {
      for (const isDocked of [false, true]) {
        for (const todo of [[], flight(1), [...flight(3), ...queue(2)]]) {
          for (const maxRows of [1, 2, 3, 6, 50]) {
            for (const age of [0, 10 * MINUTE, 5 * HOUR, 3 * DAY]) {
              const stamp = STAMP_NOW - age
              const store = stampedList(8, stamp, { term })
              const v = viewAt(STAMP_NOW, columns, { todo, maxRows, isDocked })
              const where = `${term === null ? 'default' : 'long'} term, ${columns} columns, docked ${isDocked}, ${todo.length} steps, ${maxRows} rows, age ${age / MINUTE} min`
              const cells = headerCells(drawnAt(store, v))
              const text = liveStamp(stamp, STAMP_NOW)
              const hasWhole = cells.some(cell => cell.includes(text))
              expect(cells.some(cell => /updated|·/.test(cell)), where).toBe(hasWhole)
              const change = stampChange(stamp, STAMP_NOW)
              expect(drawnStamps(store, v), where).toEqual(hasWhole && change !== null ? [change] : [])
              if (hasWhole) drew++
              else left++
            }
          }
        }
      }
    }
  }
  expect(drew).toBeGreaterThan(100)
  expect(left).toBeGreaterThan(100)
})

test('the band\'s lines are its header\'s and its rows, as the fold counts them, with the stamp: at 96 and 140 columns the header stays one line, and 8 items fill every maxRows from 3 to 9', () => {
  for (const columns of [96, 140]) {
    for (const todo of [[], flight(1)]) {
      for (let maxRows = 3; maxRows <= 10; maxRows++) {
        const where = `${columns} columns, ${todo.length} steps, ${maxRows} rows`
        const tree = drawnAt(stampedList(8, STAMP_NOW), viewAt(STAMP_NOW, columns, { todo, maxRows }))
        const humanList = todo.length === 0 ? tree : (columnsOf(tree)[0] as Node)
        const rows = (humanList.children as Node[]).slice(1)
        // The header is one line, the rows are the items and the summary row, and together they are the band's height or, with room to spare, the header and the 8 items.
        expect(1 + rows.length, where).toBe(Math.min(maxRows, 9))
      }
    }
  }
})

// The Agent TODO's stamp: the time of the agent's last write of the list (`view.claude.stamp`), drawn on a line of its own under the Claude column's header and under the backlog pane's header, as
// the stamp module's live text, dim, in a plain button whose press asks the agent whether the list is current (`Handlers.stamp`). Each is drawn whole or not at all, and the column counts its line in its
// fold count only while it draws it (layout.ts).
// The column of a band of `humanCount` human items (none: the column alone) beside the Claude list `todo` stamped at `stamp` (undefined: never stamped), read at `now`.
const columnAt = (humanCount: number, columns: number, todo: TodoItem[], stamp: number | undefined, over: { now?: number; maxRows?: number; isDocked?: boolean } = {}): Node => {
  const tree = drawnAt(humans(humanCount), viewAt(over.now ?? STAMP_NOW, columns, { todo, stamp, maxRows: over.maxRows, isDocked: over.isDocked }))
  return columnsOf(tree)[humanCount === 0 ? 0 : 1] as Node
}
// Five human items are a human list of 6 lines, tall enough for the column below to draw every row of the lists these tests use.
const TALL = 5

test('a stamped Agent TODO\'s column draws its header, then the stamp whole on a line of its own, a dim button, then its rows: at 96 and at 140 columns, beside the human list and alone', () => {
  const todo = [...flight(1), ...queue(2)]
  for (const columns of [96, 140]) {
    for (const humanCount of [0, TALL]) {
      const where = `${columns} columns, ${humanCount === 0 ? 'alone' : 'beside the human list'}`
      const column = columnAt(humanCount, columns, todo, STAMP_NOW)
      // A column drawn alone has no human list's height to fill, so its queued steps are the one line that sums them up.
      const queued = humanCount === 0 ? ['+2 queued'] : ['○ q1 · eta q1', '○ q2 · eta q2']
      expect(lineTexts(column), where).toEqual(['Agent TODO 1 active, 2 queued', 'updated just now', '◐ f1 · eta f1', ...queued])
      // The line is a row of its own, which takes no press, holding the stamp's text as one plain, dim button that sets no colour: a button in a row is sized to its text, as `+N queued` is.
      const line = column.children?.[1] as Node
      expect(Object.keys(line), where).toEqual(['type', 'children'])
      expect(line.type, where).toBe('Box')
      expect(line.children, where).toHaveLength(1)
      const button = (line.children as Node[])[0] as Node
      expect(Object.keys(button).sort(), where).toEqual(['dimColor', 'key', 'label', 'onPress', 'plain', 'type'])
      expect([button.type, button.key, button.plain, button.dimColor, button.label], where).toEqual(['Button', 'claude-stamp', true, true, 'updated just now'])
      // The text is the stamp module's at the time the draw read.
      expect(lineTexts(columnAt(humanCount, columns, todo, STAMP_NOW, { now: STAMP_NOW + 5 * MINUTE }))[1], where).toBe('updated 5m ago')
      expect(lineTexts(columnAt(humanCount, columns, todo, STAMP_NOW, { now: STAMP_NOW + 3 * HOUR }))[1], where).toBe('updated 3h ago')
    }
  }
})

// A band drawn with handlers that record which one a press called, and the Claude column in it.
const recordingBand = (humanCount: number, columns: number, todo: TodoItem[], stamp: number | undefined, calls: string[]): Node => {
  const h: Handlers = { ...handlers, backlog: () => void calls.push('backlog'), stamp: () => void calls.push('stamp') }
  return columnsOf(band(table, h, humans(humanCount), viewAt(STAMP_NOW, columns, { todo, stamp })) as Node)[humanCount === 0 ? 0 : 1] as Node
}
// Presses the button keyed `key` in a drawn tree; a button that is not there fails the test, instead of a press that does nothing.
const pressed = (tree: unknown, key: string): void => {
  const target = nodes(tree, 'Button').find(b => b.key === key)
  if (target === undefined) throw new Error(`no button keyed ${key}`)
  ;(target.onPress as () => void)()
}

test('a press on the column\'s stamp line calls the stamp handler and no other, at 96 and at 140 columns, beside the human list and alone; the counts and +N queued still open the backlog and never ask', () => {
  const todo = [...flight(1), ...queue(5)]
  for (const columns of [96, 140]) {
    for (const humanCount of [0, TALL]) {
      const where = `${columns} columns, ${humanCount === 0 ? 'alone' : 'beside the human list'}`
      const calls: string[] = []
      const column = recordingBand(humanCount, columns, todo, STAMP_NOW, calls)
      // The column's buttons, in drawing order: the counts in the header, the stamp's line, and the queued steps' line.
      expect(nodes(column, 'Button').map(b => b.key), where).toEqual(['claude-header', 'claude-stamp', 'claude-queued'])
      pressed(column, 'claude-stamp')
      expect(calls, where).toEqual(['stamp'])
      pressed(column, 'claude-header')
      pressed(column, 'claude-queued')
      expect(calls, where).toEqual(['stamp', 'backlog', 'backlog'])
      // The engine gives a box no press: nothing but the buttons holds one.
      expect(nodes(column, 'Box').filter(box => box.onPress !== undefined), where).toEqual([])
    }
  }
})

test('an unstamped Agent TODO draws no stamp button, and nor does a stamped one whose column is too narrow for the whole text: alone in a band of 15 columns it has none, and from the 16 columns `updated just now` takes it has one', () => {
  const todo = [...flight(1), ...queue(2)]
  for (const columns of [96, 140]) {
    for (const humanCount of [0, TALL]) {
      const where = `${columns} columns, ${humanCount === 0 ? 'alone' : 'beside the human list'}`
      expect(nodes(recordingBand(humanCount, columns, todo, undefined, []), 'Button').map(b => b.key), where).not.toContain('claude-stamp')
    }
  }
  for (const [columns, isDrawn] of [[11, false], [15, false], [16, true]] as const) {
    const column = recordingBand(0, columns, todo, STAMP_NOW, [])
    expect(nodes(column, 'Button').some(b => b.key === 'claude-stamp'), `${columns} columns`).toBe(isDrawn)
  }
})

test('the stamp button is drawn with the text the line draws, at every tier of the stamp, and keeps its key as the text changes: the engine finds a button again by its key after a redraw', () => {
  for (const age of TIER_AGES) {
    const text = liveStamp(STAMP_NOW - age, STAMP_NOW)
    const button = nodes(recordingBand(TALL, 96, flight(1), STAMP_NOW - age, []), 'Button').find(b => b.key === 'claude-stamp')
    expect(button?.label, text).toBe(text)
  }
})

test('at the 32-column floor every live text the stamp has draws whole on the line: one age in each tier, in the 31 columns the column lays out in beside the human list and in the 32 it has alone', () => {
  for (const age of TIER_AGES) {
    const text = liveStamp(STAMP_NOW - age, STAMP_NOW)
    for (const humanCount of [0, TALL]) {
      const where = `${text}, ${humanCount === 0 ? 'alone' : 'beside the human list'}`
      const column = columnAt(humanCount, 96, flight(1), STAMP_NOW - age)
      const layout = Number(column.width) - Number(column.paddingLeft ?? 0)
      expect(layout, where).toBe(humanCount === 0 ? 32 : 31)
      expect(displayColumns(text), where).toBeLessThanOrEqual(layout)
      expect(lineTexts(column)[1], where).toBe(text)
    }
  }
})

test('an unstamped Agent TODO draws its column exactly as it always did, with no stamp line and no blank row, and a stamp of 0 is a stamp that draws', () => {
  const todo = [...flight(1), ...queue(1)]
  for (const columns of [96, 140]) {
    for (const humanCount of [0, TALL]) {
      const where = `${columns} columns, ${humanCount === 0 ? 'alone' : 'beside the human list'}`
      const plain = columnAt(humanCount, columns, todo, undefined)
      expect(lineTexts(plain), where).toEqual(['Agent TODO 1 active, 1 queued', '◐ f1 · eta f1', '○ q1 · eta q1'])
      sameTree(plain, columnsOf(drawn(humans(humanCount), todo, columns))[humanCount === 0 ? 0 : 1], where)
      expect(JSON.stringify(plain), where).not.toContain('updated')
    }
  }
  // 0 is a stamp, and 30 seconds on it reads just now.
  for (const humanCount of [0, TALL]) expect(lineTexts(columnAt(humanCount, 120, todo, 0, { now: 30_000 }))[1], `${humanCount} human`).toBe('updated just now')
})

test('the column draws the stamp line as it is handed it: a text is the second line, none is no line, and the rows below it follow the queued rows\' room', () => {
  const todo = [...flight(1), ...queue(4)]
  const width = { box: 40, layout: 40 }
  const lines = (stamp: string | null): string[] => lineTexts(claudeColumn(table, handlers, todo, width, 6, '', stamp) as Node)
  // At a height of 6 the header, the in-flight row and the four queued rows fill it; with the stamp line the queued rows have one row less, so the last is the summary of two.
  expect(lines(null)).toEqual(['Agent TODO 1 active, 4 queued', '◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2', '○ q3 · eta q3', '○ q4 · eta q4'])
  expect(lines('updated just now')).toEqual(['Agent TODO 1 active, 4 queued', 'updated just now', '◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2', '+2 queued'])
  expect(lines(null)).toEqual(lineTexts(claudeColumn(table, handlers, todo, width, 6) as Node))
})

test('the column\'s lines are its fold count: alone, a stamped column is its fold count, one more than the same list unstamped; beside a human list it is the fold count at least and the larger of the fold count and the human list\'s lines at most', () => {
  const lists: [string, TodoItem[]][] = [['in flight only', flight(3)], ['queued only', queue(4)], ['both', [...flight(2), ...queue(3)]]]
  for (const [name, todo] of lists) {
    for (const columns of [96, 140]) {
      const alone = columnAt(0, columns, todo, STAMP_NOW)
      expect(alone.children, `${name}, ${columns}, alone`).toHaveLength(foldCount(todo, true))
      expect(foldCount(todo, true), name).toBe(foldCount(todo, false) + 1)
      expect(columnAt(0, columns, todo, undefined).children, `${name}, ${columns}, alone, unstamped`).toHaveLength(foldCount(todo, false))
      for (const humanCount of [1, 2, 3, 5, 9]) {
        const where = `${name}, ${columns}, ${humanCount} human`
        const view = viewAt(STAMP_NOW, columns, { todo, stamp: STAMP_NOW })
        const tree = drawnAt(humans(humanCount), view)
        const [left, right] = columnsOf(tree) as [Node, Node]
        expect(right.children?.length, where).toBeGreaterThanOrEqual(foldCount(todo, true))
        expect(right.children?.length, where).toBeLessThanOrEqual(Math.max(foldCount(todo, true), left.children?.length ?? 0))
      }
    }
  }
})

test('beside a human list of height h a stamped column shows one queued row fewer than the same list unstamped, never fewer than its queued line, and the same in-flight rows', () => {
  const todo = [...flight(1), ...queue(5)]
  // Five human items are a list of 6 lines: the column's header and the in-flight row leave 4 rows for the queued steps, and the stamp line takes one.
  expect(lineTexts(columnAt(TALL, 120, todo, undefined)).slice(1)).toEqual(['◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2', '○ q3 · eta q3', '+2 queued'])
  expect(lineTexts(columnAt(TALL, 120, todo, STAMP_NOW)).slice(2)).toEqual(['◐ f1 · eta f1', '○ q1 · eta q1', '○ q2 · eta q2', '+3 queued'])
  // One human item is a list of 2 lines, so the column keeps the one queued line, stamped or not.
  expect(lineTexts(columnAt(1, 120, todo, undefined)).slice(1)).toEqual(['◐ f1 · eta f1', '+5 queued'])
  expect(lineTexts(columnAt(1, 120, todo, STAMP_NOW)).slice(2)).toEqual(['◐ f1 · eta f1', '+5 queued'])
})

test('a stamped column taller than the band folds the human list one row earlier than an unstamped one: its fold count is one more', () => {
  // The column of 9 in-flight steps is 10 lines unstamped, which fills maxRows 10, and 11 stamped, which is taller than the band.
  const todo = flight(9)
  const human = (stamp: number | undefined): Node => {
    const tree = drawnAt(humans(20), viewAt(STAMP_NOW, 120, { todo, maxRows: 10, stamp }))
    return columnsOf(tree)[0] as Node
  }
  expect(human(undefined).children).toHaveLength(10)
  expect(human(STAMP_NOW).children).toHaveLength(9)
})

test('the band asks for the column\'s stamp as it asks for the human list\'s: its next change, in the same call, when the column draws it whole, and for none when the Claude list is unstamped or its column is not drawn', () => {
  const todo = flight(1)
  const stamp = STAMP_NOW - 30_000
  const store = stampedList(3, STAMP_NOW)
  const humanChange = STAMP_NOW + MINUTE
  const columnChange = stamp + MINUTE
  for (const columns of [96, 140]) {
    expect(drawnStamps(store, viewAt(STAMP_NOW, columns, { todo, stamp })), `${columns}, both stamped`).toEqual([humanChange, columnChange])
    expect(drawnStamps(humans(3), viewAt(STAMP_NOW, columns, { todo, stamp })), `${columns}, the human list unstamped`).toEqual([columnChange])
    expect(drawnStamps(humans(0), viewAt(STAMP_NOW, columns, { todo, stamp })), `${columns}, the column alone`).toEqual([columnChange])
    expect(drawnStamps(store, viewAt(STAMP_NOW, columns, { todo })), `${columns}, the Claude list unstamped`).toEqual([humanChange])
  }
  // Under 96 columns beside the human list the column is not drawn, so its stamp is not asked for; alone, the column draws at any width its stamp fits.
  expect(drawnStamps(store, viewAt(STAMP_NOW, 90, { todo, stamp }))).toEqual([humanChange])
  expect(drawnStamps(humans(0), viewAt(STAMP_NOW, 90, { todo, stamp }))).toEqual([columnChange])
  // A stamp of 0 is asked for too, and a stamp that never changes again asks for nothing.
  expect(drawnStamps(humans(0), viewAt(30_000, 120, { todo, stamp: 0 }))).toEqual([60_000])
  expect(drawnStamps(humans(0), viewAt(STAMP_NOW, 120, { todo, stamp: STAMP_NOW - 400 * DAY }))).toEqual([])
})

test('a column narrower than the whole stamp draws no stamp line and counts none: alone in a band of 11 or 15 columns, and from the 16 columns `updated just now` takes, the line is there', () => {
  const todo = flight(1)
  for (const [columns, isDrawn] of [[11, false], [15, false], [16, true], [31, true], [32, true]] as const) {
    const where = `${columns} columns`
    const column = columnAt(0, columns, todo, STAMP_NOW)
    expect(JSON.stringify(column).includes('updated'), where).toBe(isDrawn)
    expect(column.children, where).toHaveLength(foldCount(todo, isDrawn))
    // At 11 nothing of the stamp is on screen, not a part of it.
    if (!isDrawn) expect(JSON.stringify(column), where).not.toMatch(/upda|just now/)
    expect(drawnStamps(humans(0), viewAt(STAMP_NOW, columns, { todo, stamp: STAMP_NOW })), where).toEqual(isDrawn ? [STAMP_NOW + MINUTE] : [])
  }
})

test('the band asks for exactly the Claude stamps it draws whole: in every combination of width, human list, dock, list and age of a sweep, any trace of the stamp in the tree is the whole of it, and the ask follows', () => {
  let drew = 0
  let left = 0
  for (const columns of [10, 11, 15, 16, 31, 32, 51, 52, 60, 95, 96, 140]) {
    for (const humanCount of [0, 1, TALL]) {
      for (const isDocked of [false, true]) {
        for (const todo of [flight(1), [...flight(3), ...queue(2)]]) {
          for (const maxRows of [3, 50]) {
            for (const age of TIER_AGES) {
              const stamp = STAMP_NOW - age
              const v = viewAt(STAMP_NOW, columns, { todo, maxRows, isDocked, stamp })
              const where = `${columns} columns, ${humanCount} human, docked ${isDocked}, ${todo.length} steps, ${maxRows} rows, age ${age / MINUTE} min`
              const tree = drawnAt(humans(humanCount), v)
              const json = JSON.stringify(tree)
              const hasWhole = json.includes(liveStamp(stamp, STAMP_NOW))
              expect(/updated|just now/.test(json), where).toBe(hasWhole)
              const change = stampChange(stamp, STAMP_NOW)
              expect(drawnStamps(humans(humanCount), v), where).toEqual(hasWhole && change !== null ? [change] : [])
              if (hasWhole) drew++
              else left++
            }
          }
        }
      }
    }
  }
  expect(drew).toBeGreaterThan(100)
  expect(left).toBeGreaterThan(100)
})

// The backlog pane's stamp row: the second line of the pane, between the header and the items.
const stampRowOf = (tree: unknown): Node => (tree as Node).children?.[1] as Node

test('the backlog view draws the stamp row under its header, the stamp\'s live text as a plain, dim button in a row of its own, then the items: header, stamp, rows', () => {
  const todo = [...flight(1), ...queue(1)]
  for (const [age, text] of [[0, 'updated just now'], [5 * MINUTE, 'updated 5m ago'], [3 * HOUR, 'updated 3h ago']] as const) {
    const tree = backlogPane(table, handlers, todo, 120, '', { stamp: STAMP_NOW - age, now: STAMP_NOW }) as Node
    expect((tree.children as Node[]).map(row => shown(row)), text).toEqual(['Agent TODO 1 in flight, 1 queued', text, '◐ f1 · eta f1', '○ q1 · eta q1'])
    // The row takes no press and sets no width: a button in a row is sized to its text, as the column's stamp line is.
    const row = stampRowOf(tree)
    expect(Object.keys(row), text).toEqual(['type', 'children'])
    expect(row.type, text).toBe('Box')
    expect(row.children, text).toHaveLength(1)
    const button = (row.children as Node[])[0] as Node
    expect(Object.keys(button).sort(), text).toEqual(['dimColor', 'key', 'label', 'onPress', 'plain', 'type'])
    expect([button.type, button.key, button.plain, button.dimColor, button.label], text).toEqual(['Button', 'backlog-stamp', true, true, text])
  }
})

test('a press on the backlog\'s stamp row calls the stamp handler and no other, and it is the one button the pane draws: an unstamped list or a body too narrow for the text draws none', () => {
  const todo = [...flight(2), ...queue(2)]
  const calls: string[] = []
  const h: Handlers = { ...handlers, backlog: () => void calls.push('backlog'), stamp: () => void calls.push('stamp') }
  for (const body of [96, 120, 140]) {
    const stamped = backlogPane(table, h, todo, body, 'Ada', { stamp: STAMP_NOW, now: STAMP_NOW })
    expect(nodes(stamped, 'Button').map(b => b.key), `${body}`).toEqual(['backlog-stamp'])
    pressed(stamped, 'backlog-stamp')
    expect(calls, `${body}`).toEqual(['stamp'])
    calls.length = 0
  }
  expect(nodes(backlogPane(table, h, todo, 120, 'Ada'), 'Button')).toEqual([])
  expect(nodes(backlogPane(table, h, todo, 15, '', { stamp: STAMP_NOW, now: STAMP_NOW }), 'Button')).toEqual([])
  expect(nodes(backlogPane(table, h, todo, 16, '', { stamp: STAMP_NOW, now: STAMP_NOW }), 'Button').map(b => b.key)).toEqual(['backlog-stamp'])
  // Drawing a button presses none.
  expect(calls).toEqual([])
})

test('the backlog view\'s stamp row is blank for a list with no stamp, and a stamp of 0 draws', () => {
  const todo = flight(1)
  expect(stampRowOf(backlogPane(table, handlers, todo, 120))).toStrictEqual(BLANK_ROW)
  expect(stampRowOf(backlogPane(table, handlers, todo, 120, '', undefined))).toStrictEqual(BLANK_ROW)
  expect(shown(stampRowOf(backlogPane(table, handlers, todo, 120, '', { stamp: 0, now: 30_000 })))).toBe('updated just now')
  // A name that heads the list changes nothing below its header.
  expect(shown(stampRowOf(backlogPane(table, handlers, todo, 120, 'Ada', { stamp: STAMP_NOW, now: STAMP_NOW })))).toBe('updated just now')
})

test('a body narrower than the stamp text leaves the stamp row blank with no character of the stamp, and the pane asks for no redraw for it; a body that holds the text draws it and asks for its next change, at every tier', () => {
  let wholes = 0
  let blanks = 0
  for (const age of TIER_AGES) {
    const stamp = STAMP_NOW - age
    const stamped = { stamp, now: STAMP_NOW }
    const text = liveStamp(stamp, STAMP_NOW)
    const change = stampChange(stamp, STAMP_NOW)
    for (let body = 1; body <= 40; body++) {
      const where = `${text}, a body of ${body}`
      const row = stampRowOf(backlogPane(table, handlers, flight(1), body, '', stamped))
      const fits = displayColumns(text) <= body
      expect(shown(row), where).toBe(fits ? text : '')
      if (!fits) expect(row, where).toStrictEqual(BLANK_ROW)
      expect(backlogStamps(stamped, body), where).toEqual(fits && change !== null ? [change] : [])
      if (fits) wholes++
      else blanks++
    }
  }
  expect(wholes).toBeGreaterThan(50)
  expect(blanks).toBeGreaterThan(50)
  // No stamp, no ask.
  expect(backlogStamps(undefined, 120)).toEqual([])
})

test('the pane\'s rows are the same lines whether the list is stamped or not: the header and the items are what they were, only the second line differs', () => {
  const todo = [...flight(2), ...queue(2)]
  const plain = (backlogPane(table, handlers, todo, 120, 'Ada') as Node).children as Node[]
  const stamped = (backlogPane(table, handlers, todo, 120, 'Ada', { stamp: STAMP_NOW, now: STAMP_NOW }) as Node).children as Node[]
  expect(stamped).toHaveLength(plain.length)
  sameTree([stamped[0], ...stamped.slice(2)], [plain[0], ...plain.slice(2)])
  expect(shown(stamped[1])).toBe('updated just now')
  expect(shown(plain[1])).toBe('')
})
