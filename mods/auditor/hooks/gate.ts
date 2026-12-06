import type { Conversation, FailCause, GateVerdict, OpenReview } from '../types/index'
import { clip } from './record'

// The dispatch gate: whether a worker turn's end sends a review to the reviewer and, when it does not, the first condition that holds it. Pure, conversation in and verdict out, so the dispatch, `/auditor state` and any other reader of the gate share one answer.

// The gate's verdict on a conversation: `dispatch`, or the first condition that holds it, in the order the type lists them. A review is dispatched only with the auditor on, no review open and entries to cover. After an Esc, while the interrupt mark is set or a note is held, none is: the engine refuses every message from the session to an agent until the user types again, and the user's next plain prompt clears both. After a failed review only a turn the user's own prompt started dispatches: a notice, a peer's message or a plugin's own prompt does not.
export const verdictOf = (c: Conversation): GateVerdict => {
  if (c.off) return { kind: 'off' }
  if (c.review !== undefined) return { kind: 'review open', number: c.review.number }
  if (c.record.blocks.length === 0) return { kind: 'nothing recorded' }
  if (c.interrupted) return { kind: 'interrupt mark' }
  if (c.pendingNotes.length > 0) return { kind: 'held notes', count: c.pendingNotes.length }
  if (c.failing && c.turnStart !== 'user') return { kind: 'failing' }
  return { kind: 'dispatch' }
}

// Why the reviewer is failing, if it is: the cause itself, the unknown cause for a state stored before causes existed (`true`), or the engine-error cause for one stored before the causes were classed (`no answer`), so a stored failure always reads as a defined cause.
export const causeOf = (c: Conversation): FailCause | undefined => (c.failing === true ? 'unknown' : c.failing === 'no answer' ? 'engine error' : c.failing || undefined)

// A verdict in words: `dispatch`, or `holds:` and the condition.
const verdictWords = (v: GateVerdict): string => {
  switch (v.kind) {
    case 'dispatch':
      return 'dispatch'
    case 'off':
      return 'holds: off'
    case 'review open':
      return `holds: review ${v.number} open`
    case 'nothing recorded':
      return 'holds: nothing recorded'
    case 'interrupt mark':
      return 'holds: interrupt mark'
    case 'held notes':
      return `holds: ${v.count} held note${v.count === 1 ? '' : 's'}`
    case 'failing':
      return "holds: failing outside a turn the user's own prompt started"
  }
}

const yesNo = (flag: boolean): string => (flag ? 'yes' : 'no')

const AGE_UNITS = [['d', 86_400_000], ['h', 3_600_000], ['min', 60_000]] as const

// An age in the largest unit it fills, whole: seconds under a minute.
const ageOf = (ms: number): string => {
  const unit = AGE_UNITS.find(([, size]) => ms >= size)
  return unit === undefined ? `${Math.floor(ms / 1000)} s` : `${Math.floor(ms / unit[1])} ${unit[0]}`
}

const two = (n: number): string => String(n).padStart(2, '0')

// The host's local date and time, as YYYY-MM-DD HH:MM.
const stampOf = (at: number): string => {
  const d = new Date(at)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

const reviewWords = (review: OpenReview | undefined, now: number | undefined): string => {
  if (review === undefined) return 'none'
  return `${review.number}, ${now === undefined ? 'age unread' : `${ageOf(Math.max(0, now - review.dispatchedAt))} old`}`
}

const failingWords = (c: Conversation): string => {
  const cause = causeOf(c)
  return cause === undefined ? 'no' : `yes, cause ${cause}`
}

// What `/auditor state` prints, a line each: the gate's verdict, then every field the gate and its callers read (the open review's number and its age, the record's entry count, the interrupt mark, the held notes' count, the failure and its cause, what started the turn, whether the worker is mid-turn), then the dispatch count, the epoch, the date and time of the last completed review and the session id. A `now` or `sessionId` the caller could not read is undefined, and prints as unread.
export const printGate = (c: Conversation, now: number | undefined, sessionId: string | undefined): string =>
  [
    `gate: ${verdictWords(verdictOf(c))}`,
    `off: ${yesNo(c.off)}`,
    `open review: ${reviewWords(c.review, now)}`,
    `record entries: ${c.record.blocks.length}`,
    `interrupt mark: ${yesNo(c.interrupted)}`,
    `held notes: ${c.pendingNotes.length}`,
    `failing: ${failingWords(c)}`,
    `turn start: ${c.turnStart ?? 'none'}`,
    `mid-turn: ${yesNo(c.midTurn)}`,
    `dispatches: ${c.dispatches}`,
    `epoch: ${c.epoch}`,
    `last completed review: ${c.last === undefined ? 'none' : stampOf(c.last.at)}`,
    `session: ${sessionId ?? 'unread'}`,
  ].join('\n')

// The events file: what the gate's attempts, the failed reviews and the dispatch errors left, as one JSON object to a line (`logEvent` in register.ts writes them), so a session that stops dispatching leaves a trace even where the engine's debug log is not kept. A line holds numbers, verdicts and the text of a failure or an error, and nothing of the record.

// How many characters of a failure's reason or an error's message a line keeps.
const EVENT_TEXT_CHARS = 300

// One line of the events file. `at` is the clock reading of the step that made it: the dispatch's own for an attempt, a lapse and a dispatch that threw while briefing a reviewer, the reviewer's turn end for a review that ended without an answer.
// `attempt`: a dispatch attempt that dispatched, or whose verdict differs from the last attempt line's. `dispatches` is the dispatch count the gate judged; `review` the number of the review it dispatched, null for a held attempt; `attempts` the attempts since the last attempt line, this one not counted.
// `failed`: a review that failed, with its number and the reason its log gives; for a dispatch that threw while briefing a reviewer, that is the error's message.
// `error`: a dispatch that threw before it had a review to fail, with the error's message. Its time is null where the clock read the dispatch was making is what failed.
export type EventLine =
  | { at: number; event: 'attempt'; dispatches: number; verdict: GateVerdict; review: number | null; attempts: number }
  | { at: number; event: 'failed'; review: number; reason: string }
  | { at: number | null; event: 'error'; message: string }

// Whether two verdicts are one answer: the same kind and, for the kinds that carry one, the same number or count.
const sameVerdict = (a: GateVerdict, b: GateVerdict): boolean => {
  switch (a.kind) {
    case 'review open':
      return b.kind === 'review open' && a.number === b.number
    case 'held notes':
      return b.kind === 'held notes' && a.count === b.count
    default:
      return a.kind === b.kind
  }
}

// One attempt at the gate, which got `verdict` on the conversation `c` at the time `at`: the line it writes, if any, and what the conversation keeps after it. An attempt writes a line when it dispatches or when its verdict is not the last attempt line's, and the line counts the attempts since that one; any other attempt writes nothing and is counted.
export const attemptOf = (c: Pick<Conversation, 'dispatches' | 'lastVerdict' | 'attempts'>, verdict: GateVerdict, at: number): { line: EventLine | undefined; kept: Pick<Conversation, 'lastVerdict' | 'attempts'> } => {
  if (verdict.kind !== 'dispatch' && c.lastVerdict !== undefined && sameVerdict(c.lastVerdict, verdict)) return { line: undefined, kept: { lastVerdict: verdict, attempts: c.attempts + 1 } }
  const review = verdict.kind === 'dispatch' ? c.dispatches + 1 : null
  return { line: { at, event: 'attempt', dispatches: c.dispatches, verdict, review, attempts: c.attempts }, kept: { lastVerdict: verdict, attempts: 0 } }
}

// A failed review's line.
export const failedLine = (at: number, review: number, reason: string): EventLine => ({ at, event: 'failed', review, reason: clip(reason, EVENT_TEXT_CHARS) })

// A dispatch error's line.
export const errorLine = (at: number | null, message: string): EventLine => ({ at, event: 'error', message: clip(message, EVENT_TEXT_CHARS) })
