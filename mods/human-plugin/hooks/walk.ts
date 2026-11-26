import type { EngineInterface, Timer } from 'claude-code'
import type { Item } from '../types'
import { ALREADY_ASKING, NOTHING_OPEN, answerLine, openOf, outcomeLine, readAnswer, skippedLine, walkDialog, walkEnd, walkSummary, type Dialog, type DoRun, type Reason } from './commands'
import { release } from './deliver'
import { findOpen, messageOf, type NotOpen } from './done'
import { markPosed, markRead } from './pane'
import { inBackground, readList } from './shared'
import { setWalkAsking } from './turns'
import { TICK_MS, pressShown } from './windows'

// The walk behind `/todo answer` and `/do`: it asks about each open item in one dialog, writes each answer the person gives through the path `/todo <n> <form>` takes (a
// guarded write, windows.ts), and ends with the text the command returns (commands.ts words every line). It runs inside the command's hook, so the plugin's own
// `tool.call` hook sees each dialog's result before the dialog returns, which is how a walk tells an answer a person gave from one the engine made for them. The
// engine refuses a submit made while that hook is in flight, so the notices of the answers wait, and a timer the walk arms at its end, once the hook has
// settled, submits them as one prompt (the release, deliver.ts). The state is the module's, and none of it is in `$.state`: a reload drops a walk and its
// pending release (an accepted cost: the notices are in the saved state, and the reload's restore submits them).
// `/do <n>` is the same walk over the one item its number names: both run through one frame (frame, below).

// The walk that is asking, if one is. A walk takes the flag in the step it starts, before it awaits anything, so two walks cannot both start, whichever commands start them. The flag
// is also the walk's tie to its session: a walk whose flag is no longer its own has lost its session (endWalk), and asks and writes nothing more. Only the walk
// that took the flag clears it, so a walk that settles late leaves a newer walk's flag in place. The same step tells the turn-state module a walk is asking, so
// no submit is tried for a notice meanwhile (turns.ts). That hold goes on past the walk's end, until the release the walk arms ends it (armRelease); a session's
// end resets that module.
let walking: symbol | null = null

// The latest release a walk's end armed. It stays here once its timer has fired, until a session's end or a newer walk's arm takes its place, so that a release
// whose list read is in flight can tell it has been replaced (armRelease). At most one timer is pending, and its release carries every walk's notices.
let releasing: Timer | null = null

// What the observer saw of the plugin's own call: the question as the call carried it, and whether the result carried `afkTimeoutMs`, which only a dialog the
// engine resolved for an absent person carries.
type Seen = { question: string; afk: boolean }
// The dialog the walk has open: its item, its question, and the record the observer made of its call. A new object is made for each ask, which clears the record.
type Asking = { id: number; question: string; seen: Seen | null }
let asking: Asking | null = null

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

// The question a raw AskUserQuestion call asks, or null when the call has no first question as text: a hook's call is not checked against the tool's typing.
function questionOf(call: unknown): string | null {
  if (!isRecord(call) || !Array.isArray(call.questions)) return null
  const first: unknown = call.questions[0]
  return isRecord(first) && typeof first.question === 'string' ? first.question : null
}

// The plugin's own AskUserQuestion call, as the tool.call hook sees it once the dialog has been answered: the call and its result, both raw. While a walk is asking
// it records the question the call carried and whether the result carries `afkTimeoutMs`, and writes the record's debug line. A call it can make no record of
// leaves none, which the walk reads as an answer it cannot confirm.
export function observeAsked($: EngineInterface, call: unknown, result: unknown): void {
  const current = asking
  if (current === null) return
  const question = questionOf(call)
  if (question === null) return
  const afk = isRecord(result) && isRecord(result.result) && result.result.afkTimeoutMs !== undefined
  current.seen = { question, afk }
  $.ui.log(`human-plugin: walk record for #${current.id}: afkTimeoutMs ${afk ? 'present' : 'absent'}`, { to: 'debug' })
}

// A session's end: the walk that is asking belongs to the session that ended, so its flag is released and its record dropped, and the release a walk's end armed is
// cancelled (a release that has begun finds it is no longer the latest, and takes nothing). Its open dialog may still return; the walk then finds the flag is not its
// own, and asks and writes nothing more.
export function endWalk(): void {
  walking = null
  asking = null
  const pending = releasing
  releasing = null
  pending?.cancel()
}

// A walk's end, once its end text is composed: arms the release to run one tick period (windows.ts) later, a wait after which a submit from a timer armed in a
// command hook enters, in place of any earlier one that has not run, so one release is pending. A release takes nothing when it finds a newer walk asking, or that
// it is no longer the latest (a session's end or a newer walk's arm replaced it), and the newer walk's own end releases what is owed. An arm that fails is logged as
// one row, and the hold ends here: the owed notices wait for the next turn to start, a notice offered after the walk takes the idle path, and an earlier release
// the arm took away is not restored.
function armRelease($: EngineInterface): void {
  const earlier = releasing
  releasing = null
  try {
    earlier?.cancel()
    const timer = $.clock.after(TICK_MS, () => inBackground($, release($, () => walking !== null || releasing !== timer)))
    releasing = timer
  } catch (err) {
    $.ui.log(`human-plugin: the notices the walk left could not be released at its end, so they wait for the next turn: ${messageOf(err)}`)
    setWalkAsking(false)
  }
}

// Whether the walk `me` still owns its session: its flag is its own until the session ends (endWalk). It is the one test a walk makes of that: before each
// question, after each dialog, and, handed to a guarded write (the posed mark's, the answer's), inside the list update that carries it.
const owns = (me: symbol): boolean => walking === me

// How far a walk has got: the items it has asked about (an item is asked at most once per walk), the answers it has written, and the outcome line of the last
// item that no question has shown yet.
type Progress = { asked: Set<number>; sent: number; pending: string | null }

// What the dialog gave back: the text it resolved with, or the message it was rejected with (a dismissal, an expiry or a refusal alike).
type Returned = { kind: 'text'; text: string } | { kind: 'rejected'; message: string }

// What a pass returns, beside a reason and null, when the item the ask names is not open: the not-open decision's outcome (done.ts), which the frame words as
// `/todo <n> <form>` words it.
type Refusal = { kind: 'refused'; outcome: NotOpen }

// How the walk's ask line ends: what became of the answer.
type Outcome = 'written' | 'refused as changed' | 'left the list' | 'skipped' | 'stopped' | 'closed' | 'not written' | 'session ended'

// The record the observer made of the dialog's call: none, one for the question the walk asked, or one for another question.
const recordState = (slot: Asking): 'matched' | 'missing' | 'other question' =>
  slot.seen === null ? 'missing' : slot.seen.question === slot.question ? 'matched' : 'other question'

// What the dialog gave back, for the ask line: the label it resolved with, a count of the characters of any other text (a reply's own text is never logged), or
// the rejection's message.
const returnedText = (returned: Returned, labels: readonly string[]): string => {
  if (returned.kind === 'rejected') return `rejected: ${returned.message}`
  if (labels.includes(returned.text)) return `label "${returned.text}"`
  return returned.text.trim() === '' ? 'blank' : `text of ${returned.text.length} characters`
}

// An item that is shown is read: its unread mark goes, as `/todo <n>` clears it, and only while the item is still the one shown. A mark that cannot be cleared is
// logged, and the walk goes on: the question is what the person asked for.
async function clearMark($: EngineInterface, item: Item): Promise<void> {
  try {
    await markRead($, item.id, item)
  } catch (err) {
    $.ui.log(`human-plugin: the unread mark of #${item.id} was not cleared: ${String(err)}`)
  }
}

// An item whose question was shown is posed, and only while this walk still owns its session and the item is still as shown (pane.ts). A mark that cannot be written is
// logged, and the walk goes on, as with the unread mark: the item stays unposed, which is the direction that asks it again.
async function markShown($: EngineInterface, item: Item, me: symbol): Promise<void> {
  try {
    await markPosed($, item, () => owns(me))
  } catch (err) {
    $.ui.log(`human-plugin: the posed mark of #${item.id} was not set: ${String(err)}`)
  }
}

// One question: the dialog is asked, and what it gave back is read in this order. A walk that lost its session ends. Unless the result carries `afkTimeoutMs`, which
// only a dialog the engine resolved for an absent person has, the item is then marked posed, whatever the dialog gave back: the person saw the question, and the mark is
// written before the answer is read or written, while the item is open and as shown. A rejected dialog ends the walk, whatever the observer saw of it: a close, an
// expiry that rejects and an engine refusal cannot be told apart, and read alike. An answer the observer saw no result for, or only one for another question, ends the
// walk as one that cannot be confirmed as the person's, and so does one whose result carries `afkTimeoutMs`. Only then is the answer read against the item: Stop ends
// the walk, Skip goes on, and any other answer is written through the guarded write, which is handed the walk's test of its session and writes nothing once it fails,
// so a session that ends after the test above and before the write's list update ends the walk the same way. Every ask leaves its line in the debug log, a throw
// included. Returns the reason the walk ended, or null once the item is dealt with: the walk goes on with the next item, and the ask about one item ends.
async function askOne($: EngineInterface, windowMs: number, me: symbol, progress: Progress, item: Item, dialog: Dialog): Promise<Reason | null> {
  const slot: Asking = { id: item.id, question: dialog.question, seen: null }
  asking = slot
  let returned: Returned
  try {
    returned = { kind: 'text', text: await $.ui.ask(dialog.question, { options: dialog.options, header: dialog.header }) }
  } catch (err) {
    returned = { kind: 'rejected', message: err instanceof Error ? err.message : String(err) }
  } finally {
    if (asking === slot) asking = null
  }
  const state = recordState(slot)
  let outcome: Outcome = 'not written'
  // The walk lost its session: nothing more is asked or written, and the ask line says so.
  const sessionEnded = (): Reason => {
    outcome = 'session ended'
    return { kind: 'session' }
  }
  // The item is passed over, by Skip or by blank text: nothing is written for it, and its outcome line opens the next question.
  const skipped = (): null => {
    outcome = 'skipped'
    progress.pending = skippedLine(item)
    return null
  }
  try {
    if (!owns(me)) return sessionEnded()
    if (slot.seen?.afk !== true) await markShown($, item, me)
    if (returned.kind === 'rejected') {
      outcome = 'closed'
      return { kind: 'closed', id: item.id }
    }
    if (state !== 'matched') return { kind: 'unconfirmed', id: item.id }
    if (slot.seen?.afk === true) return { kind: 'auto', id: item.id }
    const reading = readAnswer(item, returned.text)
    if (reading.kind === 'stop') {
      outcome = 'stopped'
      return { kind: 'stop' }
    }
    if (reading.kind === 'skip') return skipped()
    const written = await pressShown($, item, reading.form, windowMs, () => owns(me))
    if (written.kind === 'session') return sessionEnded()
    progress.pending = outcomeLine(item, written)
    if (written.kind === 'applied') progress.sent++
    outcome = written.kind === 'applied' ? 'written' : written.kind === 'changed' ? 'refused as changed' : 'left the list'
    return null
  } finally {
    $.ui.log(`human-plugin: walk ask #${item.id}: ${returnedText(returned, dialog.options)}; record ${state}; ${outcome}`, { to: 'debug' })
  }
}

// The walk's loop, for the whole walk and, when `run` is the ask about one item (`/do <n>`), for that one item. Before each question the list is read again, and
// the first open item in the ranking that this walk has not asked about is asked: an item filed meanwhile is asked in its place, one removed is not, and none is
// asked twice. The set of items asked is no position: it is what ends the walk, for Skip leaves an item open and still first in the ranking, and without the set it
// would be asked again at once. The first question opens with the summary, each later one with the outcome line of the item before it. Returns why the walk ended,
// the refusal of an item that is not open, or null when nothing was open to ask about.
// The ask about one item is one pass of the same loop, with its own item and question: the item is the one its number names on the list just read, which the not-open
// decision (done.ts) looks up in place of the ranking, and an item that is not open ends the pass with that decision's refusal. The question has no summary, no lead and
// no count of items. The pass ends after the ask, with the reason that it asked only about the item unless the ask ended on another, and no list is read again for it.
async function askEach($: EngineInterface, windowMs: number, me: symbol, progress: Progress, run: DoRun | undefined): Promise<Reason | Refusal | null> {
  const only = run?.kind === 'one' ? run.digits : null
  for (;;) {
    const store = await readList($)
    if (!owns(me)) return { kind: 'session' }
    let item: Item
    let dialog: Dialog
    if (only !== null) {
      const found = findOpen(store, only)
      if (found.kind === 'not open') return { kind: 'refused', outcome: found.outcome }
      item = found.item
      dialog = walkDialog(item, 1, null, [])
    } else {
      const open = openOf(store.items)
      const rest = open.filter(it => !progress.asked.has(it.id))
      const next = rest[0]
      if (next === undefined) return progress.asked.size === 0 ? null : { kind: 'every' }
      const lead = progress.asked.size === 0 ? walkSummary(open) : progress.pending === null ? [] : [progress.pending]
      progress.asked.add(next.id)
      item = next
      dialog = walkDialog(item, progress.asked.size, progress.asked.size + rest.length - 1, lead)
    }
    progress.pending = null
    await clearMark($, item)
    if (!owns(me)) return { kind: 'session' }
    const ended = await askOne($, windowMs, me, progress, item, dialog)
    if (ended !== null) return ended
    if (only !== null) return { kind: 'only', id: item.id }
  }
}

// A throw inside the walk, logged with its stack.
function logWalkError($: EngineInterface, err: unknown): void {
  $.ui.log(`human-plugin: the walk stopped on an error: ${messageOf(err)}`)
}

// The command's output, for the whole walk and for the ask about one item alike (`run` is `/do`'s, absent for `/todo answer`'s: the whole walk). A walk already asking
// ends it at once and asks nothing, whatever kind of walk it is, and so does nothing open, for the whole walk, and an item that is not open, for the ask about one item,
// whose output is the line `/todo <n> <form>` gives for that state, with no count since nothing was asked. Otherwise the walk asks about each open item, or the one
// item, and returns its end text: the outcome no question showed, why it ended, and what it sent and what it left open. A throw ends it with the error reason and the
// same counts, and the error is logged with its stack. So does a throw from the read of the list for those counts, which leaves the end text the count of what was
// sent alone, since what is still open is unknown. The answers already written stay written, whatever ends the walk. A walk that still owns its session when it ends,
// whatever ended it, arms the release; one told that a walk is already asking, and one that lost its session, arm nothing and clear nothing.
async function frame($: EngineInterface, windowMs: number, run?: DoRun): Promise<string> {
  if (walking !== null) return ALREADY_ASKING
  const me = Symbol('walk')
  walking = me
  setWalkAsking(true)
  try {
    const progress: Progress = { asked: new Set(), sent: 0, pending: null }
    let ended: Reason | Refusal | null
    try {
      ended = await askEach($, windowMs, me, progress, run)
    } catch (err) {
      logWalkError($, err)
      ended = { kind: 'error' }
    }
    if (ended === null) return NOTHING_OPEN
    if (ended.kind === 'refused') return answerLine(ended.outcome)
    let reason: Reason = ended
    let open: number | null = null
    try {
      open = openOf((await readList($)).items).length
    } catch (err) {
      logWalkError($, err)
      reason = { kind: 'error' }
    }
    return walkEnd(progress.pending, reason, progress.sent, open)
  } finally {
    if (owns(me)) {
      walking = null
      armRelease($)
    }
  }
}

// `/todo answer`: the whole walk.
export function walk($: EngineInterface, windowMs: number): Promise<string> {
  return frame($, windowMs)
}

// `/do`: what its argument asked for as commands.ts parsed it, the whole walk or the ask about one item.
export function walkDo($: EngineInterface, windowMs: number, run: DoRun): Promise<string> {
  return frame($, windowMs, run)
}
