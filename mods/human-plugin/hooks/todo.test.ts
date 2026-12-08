import { expect, test } from 'claude-code/testing'
import {
  ETA_MAX, GLYPH, HEADING, HEADING_TAIL, LIST_QUESTION, LIST_QUESTION_NAME, LIST_QUESTION_POINTER, LIST_TOASTS, NO_ETA, STATES, TITLE_MAX, TODO_NAME, TODO_TOOL, bandCountsText, countsText, etaTail,
  headingOf, inDisplayOrder, normalizeStamp, normalizeTodo, parseTodo, stepHead, stepParts, todoLine, todoReply,
} from './todo'
import { displayColumns } from './columns'
import { HEAD_MIN, TITLE_MIN } from './layout'
import type { TodoItem } from '../types'

const write = (entries: unknown): TodoItem[] | null => {
  const parsed = parseTodo({ entries })
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.value
}
const refusal = (raw: unknown): string => {
  const parsed = parseTodo(raw)
  if (parsed.ok) throw new Error('the input was accepted')
  return parsed.reason
}
const LIST: TodoItem[] = [
  { title: 'Write tests', state: 'queued', eta: 'after tests' },
  { title: 'Build', state: 'in_flight', eta: '~10 min' },
  { title: 'Ship', state: 'queued', eta: NO_ETA },
]
const zwj = String.fromCodePoint(0x200d)
const family = ['👨', '👩', '👧', '👦'].join(zwj)
const a = (n: number): string => 'a'.repeat(n)
// The ETA a write of an entry with `eta` stores.
const stored = (eta: string): string => {
  const item = write([{ title: 'Build', state: 'queued', eta }])?.[0]
  if (item === undefined) throw new Error('the entry was not stored')
  return item.eta
}

test('the tool is named claude_todo and its states are queued, in_flight and done', () => {
  expect(TODO_TOOL).toBe(`mcp__human-plugin__${TODO_NAME}`)
  expect(TODO_NAME).toBe('claude_todo')
  expect([...STATES]).toEqual(['queued', 'in_flight', 'done'])
  expect(TITLE_MAX).toBe(80)
})

test('a write keeps the queued and in-flight entries in the order given, and drops the done ones', () => {
  expect(
    write([
      { title: 'Shipped', state: 'done' },
      { title: 'Queued first', state: 'queued' },
      { title: 'Running', state: 'in_flight' },
      { title: 'Queued last', state: 'queued' },
    ]),
  ).toEqual([
    { title: 'Queued first', state: 'queued', eta: NO_ETA },
    { title: 'Running', state: 'in_flight', eta: NO_ETA },
    { title: 'Queued last', state: 'queued', eta: NO_ETA },
  ])
})

test('an empty array is a write of the empty list, and an input with no array is a read', () => {
  expect(write([])).toEqual([])
  expect(parseTodo({})).toEqual({ ok: true, value: null, name: null })
  expect(parseTodo({ tool: TODO_TOOL, agentId: 'sub-1' })).toEqual({ ok: true, value: null, name: null })
})

test('a title is trimmed, and a title of exactly 80 UTF-16 units is accepted', () => {
  expect(write([{ title: '  Build it  ', state: 'queued' }])).toEqual([{ title: 'Build it', state: 'queued', eta: NO_ETA }])
  const longest = 'x'.repeat(80)
  expect(write([{ title: longest, state: 'queued' }])).toEqual([{ title: longest, state: 'queued', eta: NO_ETA }])
})

test('a title of 81 UTF-16 units is refused with the limit named; a surrogate pair counts as two units', () => {
  expect(refusal({ entries: [{ title: 'x'.repeat(81), state: 'queued' }] })).toContain('80')
  expect(parseTodo({ entries: [{ title: '😀'.repeat(40), state: 'queued' }] }).ok).toBe(true)
  expect(parseTodo({ entries: [{ title: '😀'.repeat(41), state: 'queued' }] }).ok).toBe(false)
  expect(parseTodo({ entries: [{ title: `${' '.repeat(5)}${'x'.repeat(80)}${' '.repeat(5)}`, state: 'queued' }] }).ok).toBe(true)
})

test('an empty title, a title with a line break and an unknown state are each refused with a reason that names the entry', () => {
  expect(refusal({ entries: [{ title: 'Fine', state: 'queued' }, { title: '   ', state: 'queued' }] })).toBe('entry 2: the title is empty')
  // A line break is the one the repo's LINE_BREAK names (items.ts): a line feed, a carriage return, a CRLF pair, or a Unicode line or paragraph separator.
  for (const title of ['two\nlines', 'two\r\nlines', 'two\rlines', 'two\u2028lines', 'two\u2029lines']) {
    expect(refusal({ entries: [{ title, state: 'queued' }] })).toBe('entry 1: the title must be on one line')
  }
  expect(refusal({ entries: [{ title: 'Fine', state: 'blocked' }] })).toBe('entry 1: the state must be queued, in_flight or done')
  expect(refusal({ entries: [{ title: 'Fine' }] })).toBe('entry 1: the state must be queued, in_flight or done')
})

test('a title that is not text, an entry that is not an object and entries that are no array are refused', () => {
  expect(refusal({ entries: [{ title: 3, state: 'queued' }] })).toBe('entry 1: the title must be text')
  expect(refusal({ entries: ['Build'] })).toBe('entry 1 must be an object with a title and a state')
  expect(refusal({ entries: [null] })).toBe('entry 1 must be an object with a title and a state')
  expect(refusal({ entries: 'Build' })).toBe('entries must be a list of entries, each with a title and a state')
  expect(refusal({ entries: null })).toBe('entries must be a list of entries, each with a title and a state')
  expect(refusal(null)).toBe('the input must be an object')
  expect(refusal('x')).toBe('the input must be an object')
})

// The name a call states, as the check reads it: null when the call states none.
const named = (name: unknown): string | null => {
  const parsed = parseTodo({ name })
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.name
}

test('a call that gives no name states none, whether it carries entries or not', () => {
  expect(parseTodo({ entries: [] })).toEqual({ ok: true, value: [], name: null })
  expect(parseTodo({ entries: [{ title: 'Build', state: 'queued' }] })).toEqual({ ok: true, value: [{ title: 'Build', state: 'queued', eta: NO_ETA }], name: null })
})

test('a name is read on one line as an ETA is: a line break and the blanks around it become one space, it is trimmed, and runs of spaces inside it stay', () => {
  expect(named('  Ada\n Lovelace ')).toBe('Ada Lovelace')
  expect(named('Ada  Lovelace')).toBe('Ada  Lovelace')
  for (const raw of ['Ada\r\nLovelace', 'Ada\rLovelace', 'Ada\u{2028}Lovelace', 'Ada\u{2029}Lovelace', 'Ada \n\n Lovelace', '\n Ada Lovelace \n']) {
    expect(named(raw), JSON.stringify(raw)).toBe('Ada Lovelace')
  }
})

test('a name is trimmed as an ETA is, so what the one reading keeps of an ETA it keeps of a name', () => {
  for (const raw of ['  ~10 min ', 'after\ntests', 'a\r\nb', '  x  y  ']) {
    expect(named(raw), JSON.stringify(raw)).toBe(stored(raw))
  }
})

test('a blank name is a name stated as cleared: the empty text, not none', () => {
  for (const raw of ['', '   ', '\n \t', '\r\n']) expect(named(raw), JSON.stringify(raw)).toBe('')
})

test('a name has no bound: one of 200 columns, one of wide characters and one of joined sequences are kept whole', () => {
  for (const raw of ['x'.repeat(200), '漢'.repeat(100), family.repeat(10), 'Ada: backend']) expect(named(raw)).toBe(raw)
})

test('a name that is not text is refused, naming the field, with its entries: neither applies', () => {
  for (const raw of [null, 3, true, {}, ['Ada']]) {
    expect(refusal({ name: raw }), JSON.stringify(raw)).toBe('name must be text')
    expect(refusal({ name: raw, entries: [{ title: 'Build', state: 'queued' }] }), JSON.stringify(raw)).toBe('name must be text')
  }
})

test('the heading is the name and the fixed words after it, and Agent TODO where the agent stated no name or cleared it', () => {
  expect(HEADING_TAIL).toBe(' TODO')
  expect(headingOf('')).toBe(HEADING)
  expect(headingOf('Ada')).toBe('Ada TODO')
  expect(headingOf('Ada: backend')).toBe('Ada: backend TODO')
  expect(headingOf('x'.repeat(200))).toBe(`${'x'.repeat(200)} TODO`)
})

test('a stored list keeps an entry whose title is text and whose state is known, in order, and does not re-check the title', () => {
  const long = 'x'.repeat(200)
  expect(
    normalizeTodo([
      { title: 'Build', state: 'in_flight', eta: '~5 min' },
      { title: 3, state: 'queued' },
      { title: 'Ghost', state: 'done' },
      { title: 'Odd', state: 'weird' },
      'junk',
      null,
      { title: long, state: 'queued' },
    ]),
  ).toEqual([
    { title: 'Build', state: 'in_flight', eta: '~5 min' },
    { title: long, state: 'queued', eta: NO_ETA },
  ])
})

test('a stored value that is no list is a list not yet written, and an empty list is a written one', () => {
  for (const raw of [undefined, null, 'x', 3, {}]) expect(normalizeTodo(raw)).toBe(null)
  expect(normalizeTodo([])).toEqual([])
})

test('a stored stamp is a finite number, 0 included; any other value is a list never stamped', () => {
  for (const raw of [1_700_000_000_000, 0, -5, 1.5]) expect(normalizeStamp(raw)).toBe(raw)
  for (const raw of [undefined, null, '5', '', true, {}, [], Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(normalizeStamp(raw)).toBeUndefined()
})

test('the display order puts in-flight entries ahead of queued ones, each in written order, and leaves its input as it was', () => {
  expect(inDisplayOrder(LIST).map(it => it.title)).toEqual(['Build', 'Write tests', 'Ship'])
  expect(LIST.map(it => it.title)).toEqual(['Write tests', 'Build', 'Ship'])
  expect(inDisplayOrder([])).toEqual([])
})

test('the counts read N in flight, M queued, with both numbers always', () => {
  expect(countsText(LIST)).toBe('1 in flight, 2 queued')
  expect(countsText([])).toBe('0 in flight, 0 queued')
  expect(countsText([{ title: 'a', state: 'in_flight', eta: NO_ETA }, { title: 'b', state: 'in_flight', eta: NO_ETA }])).toBe('2 in flight, 0 queued')
})

test('a write and a read answer the counting line, then each entry in written order as its state, title and ETA; an empty list answers the counting line alone', () => {
  expect(todoReply(LIST)).toBe(
    ['Agent TODO: 1 in flight, 2 queued', '- queued: Write tests (ETA: after tests)', '- in_flight: Build (ETA: ~10 min)', '- queued: Ship (ETA: no ETA)'].join('\n'),
  )
  expect(todoReply([])).toBe('Agent TODO: 0 in flight, 0 queued')
})

test('the answer opens with the heading of the name it is given, and the entries follow as they do under Agent TODO; a blank name is no name', () => {
  expect(todoReply(LIST, 'Cachier')).toBe(
    ['Cachier TODO: 1 in flight, 2 queued', '- queued: Write tests (ETA: after tests)', '- in_flight: Build (ETA: ~10 min)', '- queued: Ship (ETA: no ETA)'].join('\n'),
  )
  expect(todoReply(LIST, 'Ada: backend').split('\n')[0]).toBe('Ada: backend TODO: 1 in flight, 2 queued')
  expect(todoReply([], 'Ada')).toBe('Ada TODO: 0 in flight, 0 queued')
  expect(todoReply(LIST, '')).toBe(todoReply(LIST))
})

test('the answer prints a name of 200 columns whole', () => {
  const long = 'x'.repeat(200)
  expect(todoReply([], long)).toBe(`${long} TODO: 0 in flight, 0 queued`)
})

test('the ETA is stored as written, trimmed', () => {
  expect(write([{ title: 'Build', state: 'queued', eta: '  ~10 min ' }])).toEqual([{ title: 'Build', state: 'queued', eta: '~10 min' }])
})

test('a missing, null, non-text or blank ETA is accepted and stored as no ETA', () => {
  expect(NO_ETA).toBe('no ETA')
  for (const eta of [undefined, null, 3, true, {}, '', '   ', '\n \t']) {
    expect(write([{ title: 'Build', state: 'queued', eta }])).toEqual([{ title: 'Build', state: 'queued', eta: NO_ETA }])
  }
  expect(write([{ title: 'Build', state: 'queued' }])).toEqual([{ title: 'Build', state: 'queued', eta: NO_ETA }])
})

test('an ETA of three families of four is stored as two families and the ellipsis', () => {
  expect(write([{ title: 'Build', state: 'queued', eta: family.repeat(3) }])?.[0]?.eta).toBe(`${family.repeat(2)}…`)
})

test('a line break in an ETA becomes a space', () => {
  expect(write([{ title: 'Build', state: 'queued', eta: 'after\ntests' }])?.[0]?.eta).toBe('after tests')
  expect(write([{ title: 'Build', state: 'queued', eta: 'after\r\ntests' }])?.[0]?.eta).toBe('after tests')
})

test('an ETA over 30 UTF-16 units is cut to 30, the ellipsis inside the 30; one of exactly 30 is kept', () => {
  expect(ETA_MAX).toBe(30)
  const exact = 'y'.repeat(30)
  expect(write([{ title: 'Build', state: 'queued', eta: exact }])?.[0]?.eta).toBe(exact)
  const cut = write([{ title: 'Build', state: 'queued', eta: 'y'.repeat(31) }])?.[0]?.eta
  expect(cut).toBe(`${'y'.repeat(29)}…`)
  expect(cut?.length).toBe(30)
  expect(todoReply(write([{ title: 'Build', state: 'queued', eta: 'y'.repeat(60) }]) ?? [])).toContain(`(ETA: ${'y'.repeat(29)}…)`)
})

test('an ETA a cut left split, two families then 👨 U+200D 👩 U+200D and the ellipsis, is stored as two families and the ellipsis, written or read back', () => {
  const split = `${family.repeat(2)}👨${zwj}👩${zwj}…`
  expect(split.length).toBe(29)
  expect(stored(split)).toBe(`${family.repeat(2)}…`)
  expect(normalizeTodo([{ title: 'Build', state: 'queued', eta: split }])).toEqual([{ title: 'Build', state: 'queued', eta: `${family.repeat(2)}…` }])
})

test('an ETA that ends on a dangling joiner before the ellipsis is stored cut back to the run before it', () => {
  expect(stored(`${a(20)}👨${zwj}👩${zwj}👧${zwj}…`)).toBe(`${a(20)}…`)
  expect(stored(`deploy 😀${zwj}…`)).toBe('deploy …')
})

test('an ETA that ends at a cut point is stored as given: the leftovers of a cut inside a sequence, and every ending that is whole', () => {
  for (const eta of [`${a(21)}👨${zwj}👩${zwj}👧…`, `${a(27)}👨…`, `${a(24)}👨${zwj}👩…`, 'after tests…', '~10 min', '…', `${family.repeat(2)}…`]) {
    expect(stored(eta)).toBe(eta)
  }
})

test('each ETA the cut stores is stored unchanged when written again', () => {
  const x = (n: number): string => 'x'.repeat(n)
  const kiss = String.fromCodePoint(0x1f468, 0x1f3fb, 0x200d, 0x2764, 0xfe0f, 0x200d, 0x1f48b, 0x200d, 0x1f468, 0x1f3fb)
  const keycap = String.fromCodePoint(0x31, 0xfe0f, 0x20e3)
  const chain = ['😀', '😀', '😀'].join(zwj)
  const acute = String.fromCodePoint(0x301)
  const thai = String.fromCodePoint(0xe01, 0xe48)
  for (const eta of [
    family.repeat(3),
    `${a(20)}${kiss}b`,
    `${a(14)}${kiss}bc`,
    `${x(27)}🇺🇸y`,
    `${x(28)}${keycap}y`,
    `${a(25)}${chain}b`,
    `${a(21)}${chain}bc`,
    `${x(28)}e${acute}y`,
    `${x(28)}${thai}y`,
    acute.repeat(31),
    `${acute.repeat(30)}abc`,
  ]) {
    const once = stored(eta)
    expect(stored(once)).toBe(once)
  }
})

test('a stored entry with no ETA, or one that is not text, reads back as no ETA; a stored one is normalised as a write would', () => {
  expect(normalizeTodo([{ title: 'Old', state: 'queued' }, { title: 'Odd', state: 'queued', eta: 5 }, { title: 'Two', state: 'queued', eta: 'a\nb' }])).toEqual([
    { title: 'Old', state: 'queued', eta: NO_ETA },
    { title: 'Odd', state: 'queued', eta: NO_ETA },
    { title: 'Two', state: 'queued', eta: 'a b' },
  ])
})

test('an entry\'s ETA tail, what follows its title where a person reads the list, is a middle dot between spaces and then its stored ETA, no ETA included', () => {
  expect(LIST.map(it => etaTail(it))).toEqual([' · after tests', ' · ~10 min', ' · no ETA'])
})

test('a step\'s row is made of three parts in the order it is drawn, its glyph, its title part (a space and the title) and its ETA tail, and its head is the glyph and the title part', () => {
  for (const item of LIST) {
    expect(stepParts(item), item.title).toEqual({ glyph: GLYPH[item.state], title: ` ${item.title}`, tail: etaTail(item) })
    expect(stepHead(item), item.title).toBe(`${GLYPH[item.state]} ${item.title}`)
  }
  // The title part is the title with a space before it, whatever the title is, and the tail is the ETA stored.
  expect(stepParts({ title: 'Wait', state: 'queued', eta: '~10 min' })).toEqual({ glyph: '○', title: ' Wait', tail: ' · ~10 min' })
  expect(stepParts({ title: '漢字', state: 'in_flight', eta: NO_ETA })).toEqual({ glyph: '◐', title: ' 漢字', tail: ' · no ETA' })
})

test('the head of a step with no title is its glyph and the space before the title, two columns in either state, which is the head width the backlog tail\'s minimum is made from', () => {
  for (const state of ['in_flight', 'queued'] as const) {
    const head = stepHead({ title: '', state, eta: NO_ETA })
    expect(head, state).toBe(`${GLYPH[state]} `)
    expect(displayColumns(head), state).toBe(displayColumns(GLYPH[state]) + displayColumns(' '))
    expect(displayColumns(head), state).toBe(2)
    expect(HEAD_MIN, state).toBe(displayColumns(head) + TITLE_MIN)
  }
})

const call = (input: unknown, output: unknown, isRunning = false, isErrored = false) => todoLine({ input, output, isRunning, isErrored })

test('the transcript line says the list is being written while a write runs, and being read while a read runs, and names no heading', () => {
  expect(call({ entries: [{ title: 'Build', state: 'queued' }] }, undefined, true)).toBe('human-plugin: writing the list…')
  expect(call({}, undefined, true)).toBe('human-plugin: reading the list…')
  expect(call({ entries: [] }, undefined, true)).toBe('human-plugin: writing the list…')
})

test('a running call that states a name is read by its entries alone: a name-only call is a read, a call with entries a write', () => {
  expect(call({ name: 'Ada' }, undefined, true)).toBe('human-plugin: reading the list…')
  expect(call({ name: '' }, undefined, true)).toBe('human-plugin: reading the list…')
  expect(call({ name: 'Ada', entries: [{ title: 'Build', state: 'queued' }] }, undefined, true)).toBe('human-plugin: writing the list…')
})

test('the transcript line gives the counts once a call succeeds, for a write and for a read alike', () => {
  expect(call({ entries: LIST }, todoReply(LIST))).toBe('human-plugin: Agent TODO 1 in flight, 2 queued')
  expect(call({}, todoReply(LIST))).toBe('human-plugin: Agent TODO 1 in flight, 2 queued')
  expect(call({ entries: [] }, todoReply([]))).toBe('human-plugin: Agent TODO 0 in flight, 0 queued')
})

test('the transcript line reads back the heading an answer was written under, with its counts: an answer headed Claude TODO: gives Claude TODO and its counts', () => {
  expect(call({ entries: LIST }, 'Claude TODO: 1 in flight, 2 queued')).toBe('human-plugin: Claude TODO 1 in flight, 2 queued')
  expect(call({ entries: [] }, 'Claude TODO: 1 in flight, 0 queued')).toBe('human-plugin: Claude TODO 1 in flight, 0 queued')
})

test('the transcript line of a finished call reads the heading its answer opened with, the name a call stated included: a name holding a colon reads whole, and a run of spaces in it is one', () => {
  expect(call({ name: 'Ada', entries: LIST }, todoReply(LIST, 'Ada'))).toBe('human-plugin: Ada TODO 1 in flight, 2 queued')
  expect(call({ name: 'Ada' }, todoReply(LIST, 'Ada'))).toBe('human-plugin: Ada TODO 1 in flight, 2 queued')
  expect(call({ name: 'Ada: backend', entries: LIST }, todoReply(LIST, 'Ada: backend'))).toBe('human-plugin: Ada: backend TODO 1 in flight, 2 queued')
  expect(call({ name: 'Ada  backend', entries: LIST }, todoReply(LIST, 'Ada  backend'))).toBe('human-plugin: Ada backend TODO 1 in flight, 2 queued')
  expect(call({ name: '', entries: [] }, todoReply([], ''))).toBe('human-plugin: Agent TODO 0 in flight, 0 queued')
})

test('the transcript line gives the reason for a name that is not text, running or finished', () => {
  expect(call({ name: 3 }, undefined, true)).toBe('human-plugin: name must be text')
  expect(call({ name: 3 }, 'ignored', false, true)).toBe('human-plugin: name must be text')
})

test('the transcript line gives the check\'s reason for an input the check refuses, and the reply of an errored or refused call, or failed when it has none', () => {
  expect(call({ entries: [{ title: '', state: 'queued' }] }, 'ignored', false, true)).toBe('human-plugin: entry 1: the title is empty')
  expect(call({ entries: [{ title: '', state: 'queued' }] }, undefined, true)).toBe('human-plugin: entry 1: the title is empty')
  expect(call({ entries: [] }, 'claude_todo: only the main agent keeps the Claude TODO list', false, true)).toBe('human-plugin: claude_todo: only the main agent keeps the Claude TODO list')
  expect(call({ entries: [] }, '', false, true)).toBe('human-plugin: failed')
  expect(call({ entries: [] }, undefined, false, true)).toBe('human-plugin: failed')
})

test('the transcript line is one line, whatever the title or the reply holds', () => {
  expect(call({ entries: [] }, 'one\ntwo   three', false, true)).toBe('human-plugin: one two three')
})

test('each state has one glyph: a half-filled circle in flight, an empty one queued, and done has none', () => {
  expect(GLYPH).toEqual({ in_flight: '◐', queued: '○' })
  expect(HEADING).toBe('Agent TODO')
})

test('the band\'s short counts word the same counts as the long form: active for in flight', () => {
  expect(bandCountsText(LIST)).toBe('1 active, 2 queued')
  expect(bandCountsText([])).toBe('0 active, 0 queued')
  expect(bandCountsText([{ title: 'a', state: 'in_flight', eta: NO_ETA }, { title: 'b', state: 'in_flight', eta: NO_ETA }])).toBe('2 active, 0 queued')
  expect(`${HEADING} ${bandCountsText(LIST)}`).toBe('Agent TODO 1 active, 2 queued')
})

// The question a press of the Agent TODO's stamp puts to the agent, and the line that points to it once its row is in the conversation and no request has carried it. The plugin's own
// words, said to an agent: they name the list as the steering section does, not by the heading.
test('the question asks the agent whether its Claude TODO list is current, names the tool, and says what to do either way: write it whole again, unchanged when it is current, reading it first when unsure', () => {
  expect(LIST_QUESTION).toContain('Claude TODO list')
  expect(LIST_QUESTION).toContain(TODO_NAME)
  expect(LIST_QUESTION).toContain('up to date')
  expect(LIST_QUESTION).toContain('write the whole list again')
  expect(LIST_QUESTION).toContain('If it is current, write it again unchanged')
  expect(LIST_QUESTION).toContain('read it first with a claude_todo call that gives no entries')
})

test('the question is the plugin\'s own message, and pastes in no entry and no time: it holds no digit, so it holds no item number, count or clock time', () => {
  expect(LIST_QUESTION.startsWith('human-plugin: ')).toBe(true)
  expect(LIST_QUESTION).not.toMatch(/\d/)
  expect(LIST_QUESTION_POINTER.startsWith('human-plugin: ')).toBe(true)
  expect(LIST_QUESTION_POINTER).not.toMatch(/\d/)
})

test('the question and its pointer line start no line a replay reads as a done notice or the answer on one, and none starts as the human\'s own words', () => {
  for (const text of [LIST_QUESTION, LIST_QUESTION_POINTER]) {
    for (const line of text.split('\n')) {
      expect(line).not.toMatch(/^#\d+ is done:/)
      expect(line).not.toMatch(/^The human (chose|answered|replied|pressed)/)
      expect(line).not.toMatch(/^The human /)
    }
  }
})

test('the pointer line says the question was asked while the agent worked and is above, and the entry\'s name is no item\'s number', () => {
  expect(LIST_QUESTION_POINTER).toContain('Claude TODO list')
  expect(LIST_QUESTION_POINTER).toContain('while you worked')
  expect(LIST_QUESTION_POINTER).toContain('above')
  expect(LIST_QUESTION_NAME).toBe('the list question')
})

// What a press of the stamp toasts, by what the press did: the toast is all the person sees of a press that sends nothing, so each says what was asked and where the question stands.
test('the four toasts of a press say what was asked and where the question stands: asked, asked during a walk, already asked and held, already asked and not yet read', () => {
  expect(Object.keys(LIST_TOASTS)).toEqual(['asked', 'walk', 'held', 'waiting'])
  for (const toast of Object.values(LIST_TOASTS)) {
    expect(toast).toContain('Claude whether its list is current')
    expect(toast).not.toMatch(/[\r\n]/)
  }
  expect(LIST_TOASTS.asked).toBe('asked Claude whether its list is current')
  expect(LIST_TOASTS.walk).toBe('asked Claude whether its list is current; it goes when the walk ends')
  expect(LIST_TOASTS.held).toBe('already asked Claude whether its list is current; it goes with your next message')
  expect(LIST_TOASTS.waiting).toBe('already asked Claude whether its list is current; it has not read the question yet')
  expect(new Set(Object.values(LIST_TOASTS)).size).toBe(4)
})
