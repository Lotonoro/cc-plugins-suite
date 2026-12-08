import { atom, read, update, type EngineInterface } from 'claude-code'
import type { TodoItem } from '../types'
import { cutLine, oneLine, repairCut } from './cut'
import { LINE_BREAK } from './items'
import { resetCount } from './reminder'
import type { ToolCall } from './ui'

export const TODO_NAME = 'claude_todo'
export const TODO_TOOL = `mcp__human-plugin__${TODO_NAME}`

// The states an entry may be written with. `done` is accepted and never stored: a finished step leaves the list at once.
export const STATES = ['queued', 'in_flight', 'done'] as const
type WrittenState = (typeof STATES)[number]
const isState = (raw: unknown): raw is WrittenState => STATES.some(state => state === raw)
const STATE_LIST = `${STATES.slice(0, -1).join(', ')} or ${STATES[STATES.length - 1]}`

// The longest title, in UTF-16 units: the unit the length of a JavaScript string is, and the one /todo's bounds are counted in.
export const TITLE_MAX = 80

// The longest ETA, in UTF-16 units, and the text an entry holds when it is given none. An ETA is never refused: etaOf stores what it can.
export const ETA_MAX = 30
export const NO_ETA = 'no ETA'

// The ETA to store for any value a call or a stored list gives: its text trimmed and on one line, cut to ETA_MAX, and, where it ends in the ellipsis, ended at a cut point
// (repairCut), which mends an ETA an older cut stored ending on a dangling joiner, alone or followed by code points that draw nothing, before the ellipsis. A leftover that
// ends at a cut point, such as a family of three left of a family of four, cannot be told from the same text written whole and stays. NO_ETA when it is no text or blank.
// The list is normalized through this on every read, so the repair shows from the next read and is stored at the next write or rebuild.
export const etaOf = (raw: unknown): string => {
  const eta = typeof raw === 'string' ? repairCut(cutLine(raw.trim(), ETA_MAX)) : ''
  return eta === '' ? NO_ETA : eta
}

// A list's heading is a name and the fixed words after it, `<name> TODO`. A list whose agent has stated no name is headed by the plugin's own word for it, `Agent`, and the same words.
// Every view that names the list takes its heading from here (headingOf).
export const HEADING_TAIL = ' TODO'
export const HEADING = `Agent${HEADING_TAIL}`

// The heading the list is drawn, printed and answered under: the name the agent stated and the fixed words after it, or the default where it stated none or cleared it (the empty text).
export const headingOf = (name: string): string => (name === '' ? HEADING : `${name}${HEADING_TAIL}`)

// The list lives in $.state under its own key (a hot reload keeps it), and is null until it is first written in a session: that tells a list
// not written yet from an emptied one (fillTodo). The reference is declared here, with literal plugin and key, where the engine's scan of the
// state calls can read it, and every helper that takes $ is a function declaration (see shared.ts).
const TODO = { plugin: 'human-plugin', key: 'todo' } as const
const todo = atom(TODO, null as TodoItem[] | null)

// The name the agent states for the list lives under a key of its own, beside the list's: null until a call states one in a session, and the empty text once a call clears it.
// None stated and cleared both draw the default heading; the two differ only for a rebuild, which sets a name only where none was stated (fillName).
const STATED = { plugin: 'human-plugin', key: 'todoName' } as const
const stated = atom(STATED, null as string | null)

// A stored name, or null when none was stated.
const normalizeName = (raw: unknown): string | null => (typeof raw === 'string' ? raw : null)

// The time of the call that last wrote the list, in epoch milliseconds, under a key of its own beside the list's: the list's key holds an array, which the auditor's ping reads. A call that gives entries
// is a write, one identical to the stored list included; a read, a call that states a name alone and a refused call write nothing, so they stamp nothing. The list is unstamped while the key holds no
// number: null until a write or a rebuild's fill gives it one, and again after a /clear. 0 is a real stamp (the tests' clock reads it), so every reader tests for a number and never for truthiness.
const STAMP = { plugin: 'human-plugin', key: 'todoStamp' } as const
const stamped = atom(STAMP, null as number | null)

// A stored stamp, or undefined when the value is no finite number: the list is then unstamped.
export const normalizeStamp = (raw: unknown): number | undefined => (typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined)

// A stored list, or null when none was written. A stored entry is kept when its title is text and its state is known; its title's length is not
// re-checked, so a hand-edited list can hold a longer one. Its ETA is read as a write's is, so an entry stored before the field gets NO_ETA.
export const normalizeTodo = (raw: unknown): TodoItem[] | null => {
  if (!Array.isArray(raw)) return null
  return raw.flatMap((entry: unknown): TodoItem[] => {
    if (typeof entry !== 'object' || entry === null) return []
    const { title, state, eta } = entry as Record<string, unknown>
    return typeof title === 'string' && (state === 'queued' || state === 'in_flight') ? [{ title, state, eta: etaOf(eta) }] : []
  })
}

export async function readTodo($: EngineInterface): Promise<TodoItem[]> {
  return normalizeTodo(await read($, todo)) ?? []
}

// The list's stamp as stored: the time of the call that last wrote it, or undefined while the list is unstamped (the key holds no number, 0 being one).
export async function readTodoStamp($: EngineInterface): Promise<number | undefined> {
  return normalizeStamp(await read($, stamped))
}

// A write stores the list, then its stamp, then starts the reminder's count over. The clock is read first, so a clock that cannot be read fails the call before anything is stored. A stamp that cannot be
// stored fails the call with the list new under the old stamp, and the agent's retry of the same write stores the list again and stamps it.
export async function writeTodo($: EngineInterface, items: TodoItem[]): Promise<void> {
  const now = await $.clock.now()
  await $.state.set(TODO, items)
  await $.state.set(STAMP, now)
  await resetCount($)
}

// A rebuild fills the list only while nothing has written it in this session: a write made live is newer than any the transcript can hold. A list it filled gets the time the transcript gave (`at`: the row time
// of its last live write, undefined when it holds no write or the row has no time), after the list and only while no stamp is written. A live write stamps after its list, so the fill's stamp either lands first and is
// replaced by the live one, or finds the live stamp and leaves it. A list the fill did not fill is left as it is, a written one that has no stamp included.
export async function fillTodo($: EngineInterface, items: TodoItem[], at: number | undefined): Promise<void> {
  let filled = false
  await update($, todo, raw => {
    const stored = normalizeTodo(raw)
    filled = stored === null
    return stored ?? items
  })
  if (filled && at !== undefined) await update($, stamped, raw => normalizeStamp(raw) ?? at)
}

// The name the heading is drawn from, as stored: the empty text where the agent has stated none or has cleared it.
export async function readName($: EngineInterface): Promise<string> {
  return normalizeName(await read($, stated)) ?? ''
}

// A call states a name, as parseTodo read it: the empty text clears it. The list is not written, so the reminder's count is not started over.
export async function writeName($: EngineInterface, name: string): Promise<void> {
  await $.state.set(STATED, name)
}

// A rebuild sets the name only while none was stated in this session: a name or a clear stated live is newer than any the transcript can hold.
export async function fillName($: EngineInterface, name: string): Promise<void> {
  await update($, stated, raw => normalizeName(raw) ?? name)
}

// A /clear: the list is written empty and unstamped, and the name is cleared (session.end), the name attempted whichever write before it throws. The engine resets the state at a /clear, so the name
// is read as none in the next conversation either way, and the rebuild's generation check is what keeps the old conversation's name out of it (rebuild.ts). Both points that store
// the list start the reminder's count over (reminder.ts).
export async function emptyTodo($: EngineInterface): Promise<void> {
  try {
    await $.state.set(TODO, [])
    await $.state.set(STAMP, null)
    await resetCount($)
  } finally {
    await $.state.set(STATED, '')
  }
}

// What a call gives: the whole list to store (the done entries already gone, the rest in the order given), or null for a call that gives no array and only reads; and the
// name it states, or null where it states none. A name that is blank is the empty text, which clears the name.
export type TodoParsed = { ok: true; value: TodoItem[] | null; name: string | null } | { ok: false; reason: string }

const SHAPE = 'each with a title and a state'

// The model's tool input is external data: it is checked here once, and the rest of the mod sees only a list and a name. A refusal names the entry, or the name. The name is read on
// one line as an ETA is (etaOf): a line break and the blanks around it become one space and it is trimmed, the runs of spaces inside it kept. It has no bound: it is cut where it is drawn.
export const parseTodo = (raw: unknown): TodoParsed => {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'the input must be an object' }
  const { entries, name: given } = raw as Record<string, unknown>
  if (given !== undefined && typeof given !== 'string') return { ok: false, reason: 'name must be text' }
  const name = given === undefined ? null : oneLine(given.trim())
  if (entries === undefined) return { ok: true, value: null, name }
  if (!Array.isArray(entries)) return { ok: false, reason: `entries must be a list of entries, ${SHAPE}` }
  const kept: TodoItem[] = []
  for (let k = 0; k < entries.length; k++) {
    const at = `entry ${k + 1}`
    const entry: unknown = entries[k]
    if (typeof entry !== 'object' || entry === null) return { ok: false, reason: `${at} must be an object with a title and a state` }
    const { title: given, state, eta } = entry as Record<string, unknown>
    if (typeof given !== 'string') return { ok: false, reason: `${at}: the title must be text` }
    const title = given.trim()
    if (title === '') return { ok: false, reason: `${at}: the title is empty` }
    if (LINE_BREAK.test(title)) return { ok: false, reason: `${at}: the title must be on one line` }
    if (title.length > TITLE_MAX) return { ok: false, reason: `${at}: the title is over ${TITLE_MAX} characters` }
    if (!isState(state)) return { ok: false, reason: `${at}: the state must be ${STATE_LIST}` }
    if (state !== 'done') kept.push({ title, state, eta: etaOf(eta) })
  }
  return { ok: true, value: kept, name }
}

// The order the list is drawn and printed in: in-flight entries first, then queued ones, each in written order. The stored order is the written
// one alone.
export const inDisplayOrder = (items: readonly TodoItem[]): TodoItem[] => [
  ...items.filter(it => it.state === 'in_flight'),
  ...items.filter(it => it.state === 'queued'),
]

// What follows a title where a person reads the list (`/claude-todo`, and the backlog pane): a middle dot between spaces, then the entry's stored ETA. Both views take the tail from
// here, so its format is set once. The agent's own answer labels the ETA instead (todoReply), so the model does not read the separator as part of a title it restates.
const SEPARATOR = ' · '
export const etaTail = (item: TodoItem): string => `${SEPARATOR}${item.eta}`

// The glyph each state is drawn with, wherever the list is shown. A done entry is never stored, so done has none.
export const GLYPH = { in_flight: '◐', queued: '○' } as const satisfies Record<TodoItem['state'], string>

// A step's row as the column and the pane draw it, in the order they draw it: its glyph, its title part (a space and the title) and its ETA tail. The column, the pane and the width rule,
// which measures it, all take its text from here, so the format of a row is set once. The glyph and the title part are the row's head (stepHead).
export type StepParts = { glyph: string; title: string; tail: string }
export const stepParts = (item: TodoItem): StepParts => ({ glyph: GLYPH[item.state], title: ` ${item.title}`, tail: etaTail(item) })

// A step's head, the row before its ETA tail: the glyph and the title part.
export const stepHead = (item: TodoItem): string => {
  const { glyph, title } = stepParts(item)
  return `${glyph}${title}`
}

const countOf = (items: readonly TodoItem[], state: TodoItem['state']): number => items.filter(it => it.state === state).length

export const countsText = (items: readonly TodoItem[]): string => `${countOf(items, 'in_flight')} in flight, ${countOf(items, 'queued')} queued`

// The same counts in the band's short form, which names the in-flight state "active" (the column's header is too narrow for the long form).
export const bandCountsText = (items: readonly TodoItem[]): string => `${countOf(items, 'in_flight')} active, ${countOf(items, 'queued')} queued`

// The tool's answer, to a write and to a read alike: a line that counts the list under its heading (headingOf `name`), then every entry in written order with its state, its title and
// its ETA as stored, so the agent sees a default or a cut it was given and its next write can restate the list. The name is printed whole.
export const todoReply = (items: readonly TodoItem[], name = ''): string =>
  [`${headingOf(name)}: ${countsText(items)}`, ...items.map(it => `- ${it.state}: ${it.title} (ETA: ${it.eta})`)].join('\n')

// The counts a successful call's reply opens with, as the transcript row says them: the heading the reply was written under, then its counts. The split is at the
// colon right before the counts, not the first colon, so a heading that holds a colon of its own stays whole.
const COUNTED_HEAD = /^(.+): (\d+ in flight, \d+ queued)$/
const countsOf = (reply: string): string => {
  const head = reply.split('\n')[0] ?? ''
  const counted = COUNTED_HEAD.exec(head)
  return counted ? `${counted[1]} ${counted[2]}` : head
}

// The one line a call to the tool draws in the transcript, from its input and its reply, as toolLine does for the human list's tool. A running call names no heading, since the call
// that may rename the list is still running; a finished one reads the heading its answer opened with.
export const todoLine = (call: ToolCall): string => {
  const reply = typeof call.output === 'string' ? call.output : ''
  const parsed = parseTodo(call.input)
  const text = !parsed.ok
    ? parsed.reason
    : call.isErrored
      ? reply || 'failed'
      : call.isRunning
        ? `${parsed.value === null ? 'reading' : 'writing'} the list…`
        : countsOf(reply) || 'failed'
  return `human-plugin: ${text}`.replace(/\s+/g, ' ')
}

// Said to an agent, so it names the list as the steering section does, not by the heading.
export const SUBAGENT_REFUSAL = 'only the main agent keeps the Claude TODO list'

// The question a press of the list's stamp puts to the agent, whether the list is current (deliver.ts builds the entry the queue carries, turns.ts). The plugin's own message, said to an agent, so it names the
// list as the steering section does, not by the heading. It asks for a write whichever way the answer goes, since the write is what moves the stamp: the whole list again, changed where a step has moved and
// unchanged where none has. No entry and no time is pasted in: the agent can read the list, and a time would be stale by the time the question is read. No line of it starts as a done notice or as the human's
// answer on one, so a transcript that holds it rebuilds nothing from it (replay.ts).
export const LIST_QUESTION =
  'human-plugin: the human pressed the update time of your Claude TODO list, asking whether it is up to date. ' +
  `If any step has been done, started, added or re-estimated since you last wrote it, write the whole list again with ${TODO_NAME}, an ETA on every entry. ` +
  `If it is current, write it again unchanged. If you are unsure, read it first with a ${TODO_NAME} call that gives no entries.`

// The line a turn's end submits in the question's place once its row is in the conversation and no request has carried it, as `pointerText` stands for a done notice's row (done.ts).
export const LIST_QUESTION_POINTER = 'human-plugin: the human asked whether your Claude TODO list is up to date while you worked; the question is above.'

// What the question's entry is called in debug lines, and what the queue knows it by (turns.ts, undelivered).
export const LIST_QUESTION_NAME = 'the list question'

// What a press of the stamp toasts, by what the press did (deliver.ts): the question was asked, asked while a walk holds what goes to the agent, or not asked again since it is held for the human's next prompt or
// has not been read yet. A press that sends nothing shows the person nothing else, so each toast names the question and says where it stands, and none says the list was updated: the press writes nothing.
export const LIST_TOASTS = {
  asked: 'asked Claude whether its list is current',
  walk: 'asked Claude whether its list is current; it goes when the walk ends',
  held: 'already asked Claude whether its list is current; it goes with your next message',
  waiting: 'already asked Claude whether its list is current; it has not read the question yet',
} as const
