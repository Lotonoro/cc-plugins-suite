import type { Item, ItemOption, ItemState, Selection, Store, Turn } from '../types'
import { displayColumns } from './columns'
import { REASK, answered, archive, cancelWindow, labelOf, optionText, orderedOptions, reopen, turnsOf, withSection } from './done'

export const PLUGIN = 'human-plugin'
export const TOOL = 'mcp__human-plugin__human_items'
export const EMPTY: Store = { items: [], next: 1, term: null }

const STATES: readonly ItemState[] = ['open', 'done-waiting', 'done-pending']

// Text of only spaces is no detail or note: it is stored cleared, a detail as '' and a note as null, the value listText and the pane read
// as no note. Stored text (normalizeItem) and text the tool is given (parseInput) are both stored this way.
const detailOf = (raw: string): string => (raw.trim() === '' ? '' : raw)
const noteOf = (raw: string): string | null => (raw.trim() === '' ? null : raw)

// One option as stored. An entry with no label is no option, and is dropped.
const optionOf = (raw: unknown): ItemOption | null => {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.label !== 'string' || r.label === '') return null
  return { label: r.label, description: typeof r.description === 'string' ? r.description : '', recommended: r.recommended === true }
}

// One turn as stored. A turn with no known speaker, or no words, is malformed and is dropped.
const turnOf = (raw: unknown): Turn | null => {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const speaker = r.speaker
  if ((speaker !== 'human' && speaker !== 'agent') || typeof r.words !== 'string' || r.words.trim() === '') return null
  return { speaker, words: r.words }
}

// A stored list of turns, its malformed turns dropped. A value that is no list is an empty one.
const turnsStored = (raw: unknown): Turn[] => (Array.isArray(raw) ? raw.map(turnOf).filter((turn): turn is Turn => turn !== null) : [])

// One item as stored, with every field the current release reads filled in: a list an older release wrote lacks the fields added
// since, and a field of the wrong type takes its default. Null when the item has no id (a whole number from 1) or no title.
export const normalizeItem = (raw: unknown): Item | null => {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'number' || !Number.isInteger(r.id) || r.id < 1 || typeof r.title !== 'string') return null
  const pressedAt = typeof r.pressedAt === 'number' && Number.isFinite(r.pressedAt) ? r.pressedAt : null
  const stored = STATES.find(s => s === r.state) ?? 'open'
  const item: Item = {
    id: r.id,
    title: r.title,
    detail: typeof r.detail === 'string' ? detailOf(r.detail) : '',
    blocking: r.blocking === true,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
    state: stored,
    pressedAt,
    note: typeof r.note === 'string' ? noteOf(r.note) : null,
    agent: typeof r.agent === 'string' ? r.agent : null,
    unread: r.unread === true,
    posed: r.posed === true,
    options: Array.isArray(r.options) ? r.options.map(optionOf).filter((o): o is ItemOption => o !== null) : [],
    yesno: r.yesno === true,
    answer: typeof r.answer === 'string' ? r.answer : null,
    replied: r.replied === true,
    doneLabel: typeof r.doneLabel === 'string' ? r.doneLabel : null,
    thread: turnsStored(r.thread),
    windowTurns: stored === 'done-waiting' ? turnsStored(r.windowTurns) : [],
    windowChanged: stored === 'done-waiting' && r.windowChanged === true,
    reasks: typeof r.reasks === 'number' && Number.isInteger(r.reasks) && r.reasks >= 0 ? r.reasks : 0,
  }
  // An undo window with no press time cannot end, so the item was never pressed: it is open, and its window's turns are given to it as a
  // cancelled window gives them (cancelWindow).
  return stored === 'done-waiting' && pressedAt === null ? cancelWindow(item) : item
}

// The term as stored: text, a blank text as the cleared term (''). Any other value is no term (null), so a list an older release wrote has none.
const termStored = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null
  return raw.trim() === '' ? '' : raw
}

// The later of two stamps, an absent one counting as none.
export const laterStamp = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.max(a, b))

// The list with the stamp `stamp`, or with none when it is undefined: the field is left out, never set to undefined, since the state holds JSON.
export const withStamp = (store: Store, stamp: number | undefined): Store => {
  const { items, next, term } = store
  return stamp === undefined ? { items, next, term } : { items, next, term, stamp }
}

// The whole list as stored: its items normalized (the garbage ones dropped), the id counter kept at least one above the highest
// id, so an id is never handed out twice, the term as stored, and the stamp when it is a finite number, 0 included: any other value reads as a list never stamped.
export const normalizeStore = (raw: unknown): Store => {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const items = Array.isArray(r.items) ? r.items.map(normalizeItem).filter((it): it is Item => it !== null) : []
  const highest = items.reduce((max, it) => Math.max(max, it.id), 0)
  const saved = typeof r.next === 'number' && Number.isInteger(r.next) && r.next >= 1 ? r.next : 1
  return withStamp({ items, next: Math.max(saved, highest + 1), term: termStored(r.term) }, typeof r.stamp === 'number' && Number.isFinite(r.stamp) ? r.stamp : undefined)
}

// Two values of the list's JSON have the same content when they are equal field by field, at any depth, whatever order the keys came in; a field that is undefined is no field.
const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, k) => sameValue(value, b[k]))
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  const keys = Object.keys(x).filter(key => x[key] !== undefined)
  return keys.length === Object.keys(y).filter(key => y[key] !== undefined).length && keys.every(key => sameValue(x[key], y[key]))
}

// What an item's content is, the one rule of the list: the item as the person can read it, so two items have the same content when they are equal under sameValue with the two marks that
// only record what the person has seen, `unread` and `posed`, cleared. The list's stamp (shared.ts) moves only on a write that changes content; the pane's guards (pane.ts) read an item
// still as printed or shown by the same rule. A new mark of that kind is cleared here, once.
export const sameItem = (a: Item, b: Item): boolean => sameValue({ ...a, unread: false, posed: false }, { ...b, unread: false, posed: false })

// Two lists of items have the same content when they are as long and their items pair off in order, each pair by sameItem. The term and the id counter are no item's.
export const sameItems = (a: readonly Item[], b: readonly Item[]): boolean => a.length === b.length && a.every((it, k) => sameItem(it, b[k] as Item))

// The ranking, the one order of the list: an item no walk has shown above one a walk has (`posed`), then a blocking item above a non-blocking one, then the
// oldest filed first. So the tiers run unposed blocking, unposed non-blocking, posed blocking, posed non-blocking, and an item a walk skipped, or closed, is asked
// again after the ones it has not shown. The band, `/todo`, the phone block, the walk and the pane's picks (selectedItem, nextItem) all rank by it, each time over the
// whole current list, so none keeps a position. An item's number comes from a counter that only goes up and is carried across /clear (clearAll, carryNext), so number
// order is filing order; the filing time is 0 for an item an older release wrote, so it breaks no tie.
export const rankOrder = (a: Item, b: Item): number => Number(a.posed) - Number(b.posed) || Number(b.blocking) - Number(a.blocking) || a.id - b.id

// The open items of a list in the ranking: what `/todo`, the phone block and the walk take, and what the pane's next item is the first of.
export const openRanked = (items: readonly Item[]): Item[] => items.filter(it => it.state === 'open').sort(rankOrder)

// A term as the input check reads it: one line, or the reason it is refused. A blank term is `ok` with the empty text, which clears the term.
type TermCheck = { ok: true; value: string } | { ok: false; reason: string }

// `term` is the term the call states for the human (add and update only): undefined when it states none.
export type ToolInput =
  | { action: 'add'; title: string; detail: string; blocking: boolean; options: ItemOption[]; yesno: boolean; doneLabel: string | null; term?: TermCheck }
  | { action: 'update'; id: number; title?: string; detail?: string; blocking?: boolean; note?: string | null; options?: ItemOption[]; doneLabel?: string | null; term?: TermCheck }
  | { action: 'append'; id: number; text: string }
  | { action: 'remove'; id: number }
  | { action: 'list' }

type UpdateInput = Extract<ToolInput, { action: 'update' }>

export type Parsed = { ok: true; value: ToolInput } | { ok: false; reason: string }

// The options of a decision, as AskUserQuestion takes them: 2 to 4, each with a one-line label, at most one recommended.
// Undefined when none were given.
const parseOptions = (raw: unknown): { ok: true; value: ItemOption[] | undefined } | { ok: false; reason: string } => {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 4) return { ok: false, reason: 'options must be a list of 2 to 4 options' }
  const options: ItemOption[] = []
  for (const o of raw) {
    const r = typeof o === 'object' && o !== null ? (o as Record<string, unknown>) : {}
    const label = typeof r.label === 'string' ? r.label.trim() : ''
    if (label === '' || label.includes('\n')) return { ok: false, reason: 'each option needs a label on one line' }
    if (r.description !== undefined && typeof r.description !== 'string') return { ok: false, reason: 'option description must be text' }
    if (r.recommended !== undefined && typeof r.recommended !== 'boolean') return { ok: false, reason: 'option recommended must be true or false' }
    options.push({ label, description: typeof r.description === 'string' ? r.description : '', recommended: r.recommended === true })
  }
  if (options.filter(o => o.recommended).length > 1) return { ok: false, reason: 'at most one option is recommended' }
  if (new Set(options.map(o => o.label)).size !== options.length) return { ok: false, reason: 'option labels must differ' }
  return { ok: true, value: options }
}

// The longest label a to-do's ✓ may carry, in display columns: a few words, so the drawn `[✓ label]` does not crowd the title out of a
// narrow band. A wide character (CJK, emoji) takes two columns. The band's cap on an answer's text is this constant too, so a label the tool accepts
// is never cut in a list wide enough for the full row.
export const DONE_MAX = 24

// The longest term the agent gives for the human, in display columns: the short word the band's chip names the human by.
const TERM_MAX = 20

// A label or a term as one line: whitespace collapsed to single spaces and trimmed, so a line break is drawn as a space. Refused, with
// `refusal` as the reason, when it is over `max` columns.
const lineOf = (raw: string, max: number, refusal: string): { ok: true; value: string } | { ok: false; reason: string } => {
  const line = raw.replace(/\s+/g, ' ').trim()
  return displayColumns(line) > max ? { ok: false, reason: refusal } : { ok: true, value: line }
}

// The label a plain to-do's ✓ carries: what a press means, one line (whitespace is drawn as a space). Undefined when none was given, and
// null when an update's `done: ''` clears it. A yes/no or a decision says what each press means in its own buttons, so it takes none.
const parseDone = (raw: unknown, decision: boolean, clear: boolean): { ok: true; value: string | null | undefined } | { ok: false; reason: string } => {
  if (raw === undefined) return { ok: true, value: undefined }
  if (decision) return { ok: false, reason: 'done is for a to-do: a yes/no or a decision already says what each press means' }
  if (typeof raw !== 'string') return { ok: false, reason: 'done must be text' }
  const label = lineOf(raw, DONE_MAX, `done must be at most ${DONE_MAX} columns: name what a press does in a few words`)
  if (!label.ok) return label
  if (label.value === '') return clear ? { ok: true, value: null } : { ok: false, reason: 'done needs a label, e.g. "Go with sqlite"' }
  return { ok: true, value: label.value }
}

// The term the call states for the human, as the input check reads it: one line, at most TERM_MAX columns, '' when blank. Undefined when none
// is given. A refused term is returned, not acted on here: whether it refuses the call depends on the caller, and withTerm decides that.
const parseTerm = (raw: unknown): TermCheck | undefined => {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') return { ok: false, reason: 'term must be text' }
  return lineOf(raw, TERM_MAX, `term must be at most ${TERM_MAX} columns: give the short word or name you use for the human`)
}

// The model's tool input is external data: it is checked here once, and the rest of the mod sees only ToolInput.
export const parseInput = (raw: unknown): Parsed => {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'the input must be an object' }
  const r = raw as Record<string, unknown>
  const id = r.id
  const isId = typeof id === 'number' && Number.isInteger(id) && id >= 1
  const text = (v: unknown) => (typeof v === 'string' ? v : undefined)
  switch (r.action) {
    case 'add': {
      const title = text(r.title)?.trim() ?? ''
      if (title === '') return { ok: false, reason: 'add needs a title' }
      if (r.detail !== undefined && text(r.detail) === undefined) return { ok: false, reason: 'detail must be text' }
      if (r.blocking !== undefined && typeof r.blocking !== 'boolean') return { ok: false, reason: 'blocking must be true or false' }
      if (r.yesno !== undefined && typeof r.yesno !== 'boolean') return { ok: false, reason: 'yesno must be true or false' }
      if (r.yesno === true && r.options !== undefined) return { ok: false, reason: 'a yes/no question takes no options' }
      const options = parseOptions(r.options)
      if (!options.ok) return options
      const done = parseDone(r.done, r.yesno === true || options.value !== undefined, false)
      if (!done.ok) return done
      return {
        ok: true,
        value: {
          action: 'add',
          title,
          detail: detailOf(text(r.detail) ?? ''),
          blocking: r.blocking === true,
          options: options.value ?? [],
          yesno: r.yesno === true,
          doneLabel: done.value ?? null,
          term: parseTerm(r.term),
        },
      }
    }
    case 'update': {
      if (!isId) return { ok: false, reason: 'update needs the item id (a whole number from 1)' }
      const value: UpdateInput = { action: 'update', id: id as number }
      if (r.title !== undefined) {
        const title = text(r.title)
        if (title === undefined) return { ok: false, reason: 'title must be text' }
        if (title.trim() === '') return { ok: false, reason: 'title is empty' }
        value.title = title.trim()
      }
      if (r.detail !== undefined) {
        const detail = text(r.detail)
        if (detail === undefined) return { ok: false, reason: 'detail must be text' }
        value.detail = detailOf(detail)
      }
      if (r.blocking !== undefined) {
        if (typeof r.blocking !== 'boolean') return { ok: false, reason: 'blocking must be true or false' }
        value.blocking = r.blocking
      }
      if (r.note !== undefined) {
        const note = text(r.note)
        if (note === undefined) return { ok: false, reason: 'note must be text' }
        // A blank note clears the note, as a blank done label clears the label (parseDone).
        value.note = noteOf(note)
      }
      if (r.options !== undefined) {
        const options = parseOptions(r.options)
        if (!options.ok) return options
        value.options = options.value
      }
      const done = parseDone(r.done, r.options !== undefined, true)
      if (!done.ok) return done
      if (done.value !== undefined) value.doneLabel = done.value
      const term = parseTerm(r.term)
      if (term !== undefined) value.term = term
      if (value.title === undefined && value.detail === undefined && value.blocking === undefined && value.note === undefined && value.options === undefined && value.doneLabel === undefined && value.term === undefined) {
        return { ok: false, reason: 'update changes nothing: give a title, detail, blocking, note, options, done or term' }
      }
      return { ok: true, value }
    }
    case 'append': {
      if (!isId) return { ok: false, reason: 'append needs the item id (a whole number from 1)' }
      const text = typeof r.text === 'string' ? r.text.trim() : ''
      if (text === '') return { ok: false, reason: 'append needs text' }
      return { ok: true, value: { action: 'append', id: id as number, text } }
    }
    case 'remove':
      return isId ? { ok: true, value: { action: 'remove', id: id as number } } : { ok: false, reason: 'remove needs the item id (a whole number from 1)' }
    case 'list':
      return { ok: true, value: { action: 'list' } }
    default:
      return { ok: false, reason: 'action must be add, update, append, remove or list' }
  }
}

// Who asks: null for the main agent, else the subagent's id.
export type Ctx = { agent: string | null; now: number }

// `changed` names the item an append or an update changed, whether that change reopened it, and whether it promoted it, marking an
// open item blocking (null for any other call, and for an update that changed nothing): the pane, the chime and any later consumer
// learn of a reopen or a promotion here and not by diffing lists.
export type Outcome =
  | { deny: string }
  | { store: Store; reply: string; added: Item | null; changed: { id: number; reopened: boolean; promoted: boolean } | null }

// An outcome that is not denied.
type Applied = Extract<Outcome, { store: Store }>

// The fields an agent's change writes, each as the text it compares by: the detail, the note and each option's description by their
// trimmed text, so a whitespace-only edit is no change, and a field a change empties as ''. `unchanged` is every field equal. A change `sets` a field that differs
// and is not emptied, and `asks` when it sets any: a title, a blocking mark, options, or text in the detail, note or done label. All three read
// this one list, so a field added to it is compared by every reader.
type Field = (it: Item) => string
const TITLE: Field = it => it.title
const DETAIL: Field = it => it.detail.trim()
const FIELDS: readonly Field[] = [
  TITLE,
  DETAIL,
  it => String(it.blocking),
  it => (it.note ?? '').trim(),
  it => JSON.stringify(it.options.map(o => ({ ...o, description: o.description.trim() }))),
  it => it.doneLabel ?? '',
]
const unchanged = (before: Item, after: Item): boolean => FIELDS.every(field => field(before) === field(after))
const sets = (field: Field, before: Item, after: Item): boolean => field(after) !== field(before) && field(after) !== ''
const asks = (before: Item, after: Item): boolean => FIELDS.some(field => sets(field, before, after))

// What a change from `before` to `after` sets in the title and in the detail, and in no other field: the one reading of it, for the buttons note, which asks whether either is set, and for a
// re-ask, which is a change that sets both. The rule above applies to each, so a whitespace-only edit of the detail, and a detail the change clears, are no change to it.
const titleAndDetail = (before: Item, after: Item): { title: boolean; detail: boolean } => ({
  title: sets(TITLE, before, after),
  detail: sets(DETAIL, before, after),
})

// A re-ask's step on the item it lands on, after the reopen and the window mark any asking change makes: the item reads as a freshly filed one with its new title and detail. The thread and the turns an
// undo window took go, and an answer in the window stays there (its notice is still owed); the item is unread, as a filing is, in whatever state it was; and the count the walk's guard reads
// (done.ts) goes up by one. Its filing time stays.
const asReasked = (store: Store, id: number): Store => ({
  ...store,
  items: store.items.map(it => (it.id === id ? { ...it, thread: [], windowTurns: [], unread: true, reasks: it.reasks + 1 } : it)),
})

// An agent's change to `target`, written as `after`. One that leaves the item as it was is no change. One that asks the human something
// (asks) puts a sent item back to open, with its reply field (done.ts); an item in its undo window keeps the window, and reopens when it ends. Whatever it changes,
// and whatever the item's state, it leaves the item unposed: its new content is new to the person. A re-ask, a change that sets both the title and the detail (titleAndDetail), then
// starts the item's exchange over (asReasked), the same in every state and after the reopen, so the outcome says what the reopen said. A change that sets one of the two, or none, or
// clears the detail, keeps the exchange.
const change = (store: Store, target: Item, after: Item, reply: string): Applied => {
  if (unchanged(target, after)) return { store, reply: `no change to #${target.id}`, added: null, changed: null }
  const asked = asks(target, after)
  const set = titleAndDetail(target, after)
  const unposed = { ...after, posed: false }
  const marked = asked && target.state === 'done-waiting' ? { ...unposed, windowChanged: true } : unposed
  const written = { ...store, items: store.items.map(it => (it.id === target.id ? marked : it)) }
  const out = asked ? reopen(written, target.id) : { store: written, reopened: false }
  const promoted = target.state === 'open' && !target.blocking && after.blocking
  const settled = set.title && set.detail ? asReasked(out.store, target.id) : out.store
  return { store: settled, reply, added: null, changed: { id: target.id, reopened: out.reopened, promoted } }
}

// A note a reply ends with, after the item's outcome: the buttons note, then the term note. An outcome holds no opening parenthesis, so outcomeOf can cut every note off.
const replyNote = (text: string): string => ` (${text})`

// An option as the buttons note names it: its text as the pane's button writes it (optionText, done.ts) in brackets, a line break written as a space so the reply stays one line.
const buttonOf = (option: ItemOption): string => `[${optionText(option).split(LINE_BREAK).join(' ')}]`

// The note a call to a sent decision ends its outcome with when it leaves the buttons as they were: the buttons in the pane's order, then the re-ask sentence (done.ts). The agent that
// has just reframed the ask learns, in the result of that call, that the human still sees the old buttons. A sent item is one the agent has not responded to, so this is its first
// call after the human's answer, and the call leaves the item open (reopen, appendTurn): no later call finds it sent until the human answers again. An append leaves the buttons as
// they were; an update does when it asks through the title or the detail and its options are the stored ones. Each reads the rule above (titleAndDetail, unchanged) over the item with only
// those fields applied, so the trim and clear conventions stay in FIELDS. The note informs and refuses nothing: the call is applied as it was made. The empty text is no note.
const buttonsNote = (target: Item, input: Extract<ToolInput, { action: 'append' | 'update' }>): string => {
  if (target.state !== 'done-pending' || target.options.length === 0) return ''
  if (input.action === 'update') {
    const withTitleAndDetail = { ...target, title: input.title ?? target.title, detail: input.detail ?? target.detail }
    const withOptions = { ...target, options: input.options ?? target.options }
    const set = titleAndDetail(target, withTitleAndDetail)
    if (!(set.title || set.detail) || !unchanged(target, withOptions)) return ''
  }
  return replyNote(`its buttons are still ${orderedOptions(target).map(buttonOf).join(' ')}. ${REASK}`)
}

// An agent addition to an item the human has answered is a turn after the answer, not a change to the brief. A sent answer is archived first, so
// the turn follows it, and the item reopens; an answer in its undo window keeps the window, and the turn waits in it for the window's end (done.ts).
// A turn outside a window is unread, as a reopen is: the person may have read the item since its last turn. The turn leaves the item unposed, in a window or not, as
// every change does (change). The reply carries the buttons note, when the call earns it.
const appendTurn = (store: Store, target: Item, input: Extract<ToolInput, { action: 'append' }>): Outcome => {
  const turn: Turn = { speaker: 'agent', words: input.text }
  const base = target.state === 'done-pending' ? archive(target) : target
  const added = target.state === 'done-waiting' ? { ...base, windowTurns: [...base.windowTurns, turn] } : { ...base, unread: true, thread: [...base.thread, turn] }
  const after = { ...added, posed: false }
  return {
    store: { ...store, items: store.items.map(it => (it.id === target.id ? after : it)) },
    reply: `appended to #${target.id}${buttonsNote(target, input)}`,
    added: null,
    changed: { id: target.id, reopened: target.state === 'done-pending', promoted: false },
  }
}

// The term a call leaves on the list, as the call states it. A subagent's term is not used, valid or not, and the reply says so. The main
// agent's term replaces the list's, a blank one clearing it; a term it states that is refused refuses the whole call, so nothing is applied.
// A call with no term leaves the list's as it is. The reply names what became of the term, after the item's outcome and its buttons note.
const withTerm = (out: Applied, term: TermCheck | undefined, ctx: Ctx): Outcome => {
  if (term === undefined) return out
  if (ctx.agent !== null) return { ...out, reply: `${out.reply}${replyNote('term not used: only the main agent sets it')}` }
  if (!term.ok) return { deny: term.reason }
  const note = term.value === '' ? replyNote('term cleared') : replyNote(`term set to "${term.value}"`)
  return { ...out, store: { ...out.store, term: term.value }, reply: `${out.reply}${note}` }
}

// The item's outcome in a reply: the reply without the notes that follow it, the buttons note and the term note (the transcript row, ui.ts, draws the outcome alone).
export const outcomeOf = (reply: string): string => {
  const at = reply.indexOf(' (')
  return at === -1 ? reply : reply.slice(0, at)
}

export const act = (store: Store, input: ToolInput, ctx: Ctx): Outcome => {
  if (input.action === 'list') return { store, reply: listText(store.items), added: null, changed: null }
  if (input.action === 'add') {
    // The keys come in the order normalizeItem writes them, so the item as built and as stored read as the same JSON text.
    const item: Item = {
      id: store.next,
      title: input.title,
      detail: input.detail,
      blocking: input.blocking,
      createdAt: ctx.now,
      state: 'open',
      pressedAt: null,
      note: null,
      agent: ctx.agent,
      unread: true,
      posed: false,
      options: input.options,
      yesno: input.yesno,
      answer: null,
      replied: false,
      doneLabel: input.doneLabel,
      thread: [],
      windowTurns: [],
      windowChanged: false,
      reasks: 0,
    }
    return withTerm({ store: { items: [...store.items, item], next: store.next + 1, term: store.term }, reply: `added #${item.id}`, added: item, changed: null }, input.term, ctx)
  }
  const target = store.items.find(it => it.id === input.id)
  if (target === undefined) return { deny: `no item #${input.id}` }
  if (input.action === 'append') {
    if (answered(target)) return appendTurn(store, target, input)
    const detail = withSection(target.detail, input.text)
    return change(store, target, { ...target, detail }, `appended to #${target.id}`)
  }
  if (input.action === 'remove') {
    if (ctx.agent !== null && target.agent !== ctx.agent) {
      const who = target.agent === null ? 'the main agent' : 'another agent'
      return { deny: `#${target.id} was filed by ${who}; only ${target.agent === null ? 'it' : 'that agent'} can remove it` }
    }
    return { store: { ...store, items: store.items.filter(it => it.id !== target.id) }, reply: `removed #${target.id}`, added: null, changed: null }
  }
  if (input.options !== undefined && target.yesno) return { deny: `#${target.id} is a yes/no question: it takes no options` }
  if (input.doneLabel !== undefined && (target.yesno || target.options.length > 0)) {
    return { deny: `#${target.id} is a yes/no question or a decision: its buttons say what a press means, so it takes no done label` }
  }
  if (input.options !== undefined && target.doneLabel !== null) {
    return { deny: `#${target.id} has a done label: it is a to-do, which takes no options; clear the label first with done: ''` }
  }
  return withTerm(change(store, target, {
    ...target,
    title: input.title ?? target.title,
    detail: input.detail ?? target.detail,
    blocking: input.blocking ?? target.blocking,
    note: input.note !== undefined ? input.note : target.note,
    options: input.options ?? target.options,
    doneLabel: input.doneLabel !== undefined ? input.doneLabel : target.doneLabel,
  }, `updated #${target.id}${buttonsNote(target, input)}`), input.term, ctx)
}

// The item the pane shows: the selected one, or with no selection the first of the whole list in the ranking, the band's first row. A selection
// that names the Claude list names no human item, and neither does one whose item is gone; the pane moves on when its item is removed or its answer is sent (nextItem), and
// that move writes the selection, so the lookup stays exact.
export const selectedItem = (items: readonly Item[], selected: Selection): Item | undefined =>
  selected === null ? [...items].sort(rankOrder)[0] : items.find(it => it.id === selected)

// The item the pane moves to when the one it shows is removed or its answer is sent: the first open item in the ranking, the first of `/todo`'s open items. A removed
// item is gone from the list and a sent one is not open, so neither needs excluding. Undefined when none is open.
export const nextItem = (items: readonly Item[]): Item | undefined => openRanked(items)[0]

// The list with the item `id` marked posed: a walk has shown the person its question. Whether the walk may mark it, its session still its own and the item still as
// shown, is the guard of pane.ts's markPosed.
export const poseItem = (store: Store, id: number): Store => ({ ...store, items: store.items.map(it => (it.id === id ? { ...it, posed: true } : it)) })

// Empties the list and keeps the id counter: an id is never handed out twice, even across /clear. The term goes with the items, and so does the stamp.
export const clearAll = (store: Store): Store => ({ items: [], next: store.next, term: null })

// Carries the id counter a /clear saved in the plugin store into the new session. The store is the plugin's own JSON, so
// anything but a whole number from 1 is no saved counter; the counter never goes down.
export const carryNext = (store: Store, saved: unknown): Store => {
  const next = typeof saved === 'number' && Number.isInteger(saved) && saved >= 1 ? saved : 1
  return { ...store, next: Math.max(store.next, next) }
}

// Joins the list rebuilt from a transcript with the list as it stands. The transcript decides every item whose id it
// handed out (`known`, on any branch): kept as replayed, or gone if the replay dropped it. An item it does not know was
// added after the transcript was read, and stays. The counter never goes down. A term the main agent stated live is kept, a cleared one ('')
// included; the rebuilt term fills only a list on which none was stated (null). The stamp is the later of the two, a stamp absent from both left out: the replay's is the time of a
// transcript row (replay.ts), the live one the clock of a write, and the time of the rebuild itself is neither.
export const mergeRestored = (live: Store, replayed: Store, known: readonly number[]): Store => {
  const decided = new Set([...known, ...replayed.items.map(it => it.id)])
  const added = live.items.filter(it => !decided.has(it.id))
  return withStamp({ items: [...replayed.items, ...added], next: Math.max(live.next, replayed.next), term: live.term ?? replayed.term }, laterStamp(live.stamp, replayed.stamp))
}

// A line break as the tool row's `^` takes one: a carriage return, a line feed, a Unicode line or paragraph separator, or a CRLF pair as one.
export const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/

// An entry's text as `list` prints it: its first line as it is, and every later line indented, so no later line of an entry reads as an item's
// header in the tool row's count (ui.ts). Each break is printed as a line feed.
const entryLines = (text: string): string[] => {
  const [first = '', ...rest] = text.split(LINE_BREAK)
  return [first, ...rest.map(line => `  ${line}`)]
}

// An option as `list` prints it under its item's header: its text (done.ts), then its description when it has one.
const optionLine = (option: ItemOption): string => `  option: ${optionText(option)}${option.description.trim() === '' ? '' : ` — ${option.description}`}`

export const listText = (items: readonly Item[]): string => {
  if (items.length === 0) return 'no items'
  return items
    .map(it => {
      const detail = it.detail === '' ? '' : ` - ${it.detail}`
      const note = it.note === null ? '' : ` (note: ${it.note})`
      const header = `#${it.id} ${it.blocking ? 'blocking' : 'non-blocking'}, ${it.state}: ${it.title}${detail}${note}`
      // After the header come the options, in the pane's order, then the turns, each labelled with who spoke. The lines of each entry after its first are indented as the
      // header's later lines are.
      const entries = [header, ...orderedOptions(it).map(optionLine), ...turnsOf(it).map(turn => `  ${labelOf(turn)}: ${turn.words}`)]
      return entries.flatMap(entry => entryLines(entry)).join('\n')
    })
    .join('\n')
}
