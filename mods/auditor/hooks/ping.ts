import type { CoreEngineInterface } from 'claude-code'
import type { Blocker, Blocking, Conversation, StopVerdict, TodoEntry } from '../types/index'
import { PLUGIN, within } from './boundary'
import { clip, promptEntry, withEntry } from './record'
import { refusalOf } from './stop'
import type { Beneath, Reading, Stopped } from './stop'

// The ping: at the main agent's Stop, with entries still open on its own TODO list and nothing in flight to wake it, the Stop's result carries a short text asking it to carry on, to mark the entries done, or to say what it waits on. This module is the reading of human-plugin's two lists, the ping's text and its write, over plain values; whether the Stop may ping is the Stop's guard verdict (`stop.ts`). The Stop hook in register.ts reads the stall fact and runs the one state change the write goes into. The state reads take `$` as an argument and are function declarations, since a hooks module's `$` is followed past an import only into one.

// human-plugin owns the agent's TODO list and the human list and is the only plugin that writes them. The references are literal here, where the engine's scan of the state calls reads them.
const TODO = { plugin: 'human-plugin', key: 'todo' } as const
const LIST = { plugin: 'human-plugin', key: 'list' } as const

// How many entries the text names, and the longest title it shows whole: the limit the owner's own tool holds a title to when it is written, applied again since a stored title is read as it stands.
const NAMED = 5
const TITLE_CHARS = 80

// How many blocking items a reading names, in the order stored; the rest are counted.
const BLOCKERS = 10

// One read of human-plugin's state: the value as the owner stored it, not trusted since the owner may move its format and undefined where it never wrote one, or that the read did not answer.
export type Read = { ok: true; value: unknown } | { ok: false }

// The two reads, each its own outcome.
export type Lists = { todo: Read; list: Read }

// A bounded read's outcome (`within`): the value stored at the key, or that the read threw or did not answer.
const outcomeOf = (got: { value: { value: unknown } } | undefined): Read => (got === undefined ? { ok: false } : { ok: true, value: got.value.value })

// Both lists in one wait, since the Stop's review waits behind them. Each read is bounded (`within`), and one that threw or did not answer is recorded under its own name and is a failed read; the other read is kept as it answered.
export async function readLists($: Pick<CoreEngineInterface, 'state' | 'clock' | 'ui'>): Promise<Lists> {
  const [todo, list] = await Promise.all([
    within($, 'read of human-plugin\'s "todo" state', () => $.state.get(TODO)),
    within($, 'read of human-plugin\'s "list" state', () => $.state.get(LIST)),
  ])
  return { todo: outcomeOf(todo), list: outcomeOf(list) }
}

// A TODO entry as its owner reads one: a title that is text and a state of queued or in flight. Any other is skipped.
const entryOf = (raw: unknown): TodoEntry | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const { title, state } = raw as Record<string, unknown>
  return typeof title === 'string' && (state === 'queued' || state === 'in_flight') ? { title, state } : undefined
}

// The readable entries of the TODO list. A list never written (null) or emptied has none; a value that is no list, or a list whose entries none is readable, is of a shape this does not know (undefined).
const entriesOf = (raw: unknown): TodoEntry[] | undefined => {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return undefined
  const entries = raw.flatMap(entry => entryOf(entry) ?? [])
  return raw.length > 0 && entries.length === 0 ? undefined : entries
}

// Whether a stored item may be one the agent's work waits on the user for: marked blocking, and not one its owner reads as done. The owner reads `done-pending` as done, and `done-waiting` as done only while its press time is a finite number (an undo window with no press time cannot end, so it reads as open); any other state, a missing or an unknown one included, is open. Fails toward withholding the ping, as an item the owner would drop for lacking an id or a title still counts.
const mayBlock = (item: Record<string, unknown>): boolean => {
  if (item['blocking'] !== true) return false
  const { state, pressedAt } = item
  return !(state === 'done-pending' || (state === 'done-waiting' && typeof pressedAt === 'number' && Number.isFinite(pressedAt)))
}

// A number the store gives, or null where it is not a finite one.
const finiteOrNull = (raw: unknown): number | null => (typeof raw === 'number' && Number.isFinite(raw) ? raw : null)

// The stored items that may be open and blocking, by the owner's number and the time it was created, the first BLOCKERS in the order stored, and how many there are in all. A list never written is the empty store, as its owner reads it; a value that is not a store holding a list of items is of a shape this does not know (undefined); a stored entry that is not an object is no item. No title is kept.
const blockingOf = (raw: unknown): Blocking | undefined => {
  if (raw === undefined || raw === null) return { items: [], total: 0 }
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { items } = raw as { items?: unknown }
  if (!Array.isArray(items)) return undefined
  const blockers = items.flatMap((item): Blocker[] => {
    if (typeof item !== 'object' || item === null || !mayBlock(item as Record<string, unknown>)) return []
    const { id, createdAt } = item as Record<string, unknown>
    return [[finiteOrNull(id), finiteOrNull(createdAt)]]
  })
  return { items: blockers.slice(0, BLOCKERS), total: blockers.length }
}

// What the two lists say, each read's outcome on its own: the entries open on the TODO list and the items that may be open and blocking, or that a read failed, or that the list is of a shape this does not know.
export const readingOf = ({ todo, list }: Lists): Reading => ({
  todo: todo.ok ? (entriesOf(todo.value) ?? 'unknown') : 'failed',
  blocking: list.ok ? (blockingOf(list.value) ?? 'unknown') : 'failed',
})

// How an item is named in the debug line: by the owner's number, `#3`.
const named = (id: number | null): string => (id === null ? '(no id)' : `#${id}`)

const unknownShape = (key: string): string => `${PLUGIN}: no ping: human-plugin's "${key}" holds a value of a shape the ping does not know`

// The debug lines that say why the ping is withheld for the reasons that are not the ordinary ones: a value of a shape not known (naming its key), and an item that may be an open blocking one (naming those the reading kept, and counting the rest). None where either read failed: that read's own failure is recorded where it failed.
export const linesOf = ({ todo, blocking }: Reading): string[] => {
  if (todo === 'failed' || blocking === 'failed') return []
  const rest = blocking === 'unknown' ? 0 : blocking.total - blocking.items.length
  return [
    ...(todo === 'unknown' ? [unknownShape('todo')] : []),
    ...(blocking === 'unknown' ? [unknownShape('list')] : blocking.total > 0 ? [`${PLUGIN}: no ping: human-plugin's human list holds an item that may be an open blocking one: ${blocking.items.map(([id]) => named(id)).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`] : []),
  ]
}

// A title on one line, as the text shows it: a control character that is not whitespace is dropped, then each run of whitespace, line breaks included, becomes one space. The owner's tool refuses a line break in a title when it writes one, but not another control character, and a stored title is read as it stands.
const oneLine = (title: string): string => title.replace(/(?!\s)\p{Cc}/gu, '').replace(/\s+/g, ' ').trim()

// The ping's text: one paragraph that says who asks and the fact, names up to NAMED of the open entries, those in flight first, and asks for one of three ways out. It names the entries since the list lives in human-plugin's state and the agent may no longer hold their titles, it does not accuse, and it leaves "stalled" to the reviewer, so the two read apart in the record.
export const pingText = (entries: readonly TodoEntry[]): string => {
  const open = [...entries.filter(entry => entry.state === 'in_flight'), ...entries.filter(entry => entry.state === 'queued')]
  const shown = open.slice(0, NAMED).map(entry => `"${clip(oneLine(entry.title), TITLE_CHARS)}" (${entry.state})`)
  const rest = open.length - shown.length
  const count = open.length === 1 ? '1 open entry' : `${open.length} open entries`
  return `${PLUGIN}: you stopped with ${count} on your TODO list, and no background task or scheduled wake-up is in flight to wake you: ${shown.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}. If the work is not done, carry on. If it is done, mark the entries done. If you are waiting on something, say in one line what.`
}

// A decided ping: its text, the epoch it was decided under, and the Stop it rests on.
export type Ping = { text: string; epoch: number; stopped: Stopped }

// The ping's write, one transition over the conversation the change lands on. It checks again that the epoch is the one the decision was made under and that the Stop may still ping (`refusalOf`), and where either fails changes nothing and says why, so a ping and a stall note admitted at the same moment cannot both go out. A ping sets the stall guard (the prompt's one nudge), leaves no wake line and the worker not stopped, since its text continues the turn; in a turn a reviewer's task notification started it makes the turn a recorded one, its start `other`, which records and, after a failed review, dispatches at its end as any other worker turn does: at once for the first failure of a class that is retried at once, and otherwise once the class's wait has passed, never for a class that waits for the user's own prompt or the toggle (`verdictOf`); and it adds its text to the record as a plugin's prompt, so the reviewer reads the worker's reply as an answer to it.
export const withPing = (c: Conversation, ping: Ping): { next: Conversation; pinged: true } | { next: Conversation; pinged: false; refusal: StopVerdict } => {
  const refusal = refusalOf(c, ping.stopped, ping.epoch)
  if (refusal !== undefined) return { next: c, pinged: false, refusal }
  const recorded = c.turnStart === 'notice' ? { ...c, turnStart: 'other' as const } : c
  return { next: withEntry({ ...recorded, nudged: true, wake: null, stopped: false }, promptEntry('plugin', ping.text)), pinged: true }
}

// The result from beneath with the ping's text as its last context entry, every other field as it was.
export const withText = <R extends Beneath>(beneath: R, text: string): R => ({ ...beneath, additionalContext: [...(beneath.additionalContext ?? []), text] })
