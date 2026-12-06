import type { Conversation, FailCause, Fault, GateVerdict, OpenReview } from '../types/index'
import { bytesOfEntries, clip } from './record'

// The dispatch gate: whether a worker turn's end sends a review to the reviewer and, when it does not, the first condition that holds it. Pure, conversation in and verdict out, so the dispatch, `/auditor state` and any other reader of the gate share one answer.

// The gate's verdict on a conversation at the clock's time `now`: `dispatch`, or the first condition that holds it, in the order the type lists them. A review is dispatched only with the auditor on, no review open and entries to cover. After an Esc, while the interrupt mark is set or a note is held, none is: the engine refuses every message from the session to an agent until the user types again, and the user's next plain prompt clears both. After a failed review the next dispatch is its retry, which waits by the class of the latest failure and the failures in a row (`waitAfter`), whatever started the turn; a turn the user's own prompt started dispatches whatever the wait. `atSettle`: a reviewer's settle asks, which is no turn's end, so the start the worker's last turn left lifts no wait.
export const verdictOf = (c: Conversation, now: number, atSettle = false): GateVerdict => {
  if (c.off) return { kind: 'off' }
  if (c.review !== undefined) return { kind: 'review open', number: c.review.number }
  if (c.record.blocks.length === 0) return { kind: 'nothing recorded' }
  if (c.interrupted) return { kind: 'interrupt mark' }
  if (c.pendingNotes.length > 0) return { kind: 'held notes', count: c.pendingNotes.length }
  return retryVerdictOf(c, now, atSettle)
}

// Why the reviewer is failing, if it is: the cause itself, the unknown cause for a state stored before causes existed (`true`), or the engine-error cause for one stored before the causes were classed (`no answer`), so a stored failure always reads as a defined cause.
export const causeOf = (c: Conversation): FailCause | undefined => (c.failing === true ? 'unknown' : c.failing === 'no answer' ? 'engine error' : c.failing || undefined)

const MINUTE = 60_000

// How a class of failure is retried: `atOnce`, whether the run's first failure is retried at the next dispatch point; `wait`, the wait after the failure the waits begin at (the second where the first is retried at once, else the first), doubled by each failure after it; `cap`, the longest wait. A class that is `never` retried waits for the user's own prompt or the toggle.
type Retry = { atOnce: boolean; wait: number; cap: number } | 'never'

const TRANSIENT: Retry = { atOnce: true, wait: 10 * MINUTE, cap: 60 * MINUTE }

// One row per class, so a class added to `FailCause` fails the type check until it has its wait here, as `CAUSE_WORDS` in button.ts does for its words. A usage limit clears in hours and a stuck class never clears on its own, so retrying either at once spends a review for nothing.
const RETRIES: Record<FailCause, Retry> = {
  refused: TRANSIENT,
  'context overflow': TRANSIENT,
  'usage limit': { atOnce: false, wait: 60 * MINUTE, cap: 240 * MINUTE },
  stuck: 'never',
  'engine error': TRANSIENT,
  'empty answer': TRANSIENT,
  'not dispatched': TRANSIENT,
  'no start': TRANSIENT,
  'no finish': TRANSIENT,
  unknown: TRANSIENT,
}

// The wait after the latest of `failures` failures in a row, in milliseconds, counted from that failure: none for the first of a class retried at once, otherwise the class's wait doubled by each failure after the one it begins at, and never over the class's longest. Undefined for a class that is never retried.
const waitAfter = (cause: FailCause, failures: number): number | undefined => {
  const retry = RETRIES[cause]
  if (retry === 'never') return undefined
  const begins = retry.atOnce ? 2 : 1
  return failures < begins ? 0 : Math.min(retry.wait * 2 ** (failures - begins), retry.cap)
}

// The gate's last condition. It dispatches for a conversation that is not failing, for a turn the user's own prompt started (not at a reviewer's settle, `atSettle`, which ends no turn), for a failure stored before failures were counted unless its class never clears on its own (a first failure, retried at once) and for a failure whose wait has passed since its latest failure (`waitAfter`; none for the first failure of a class retried at once). A failure that will not clear on its own is `stuck`, and any other failure is held as a `backoff` until the time of its next try.
const retryVerdictOf = (c: Conversation, now: number, atSettle: boolean): GateVerdict => {
  const cause = causeOf(c)
  if (cause === undefined || (c.turnStart === 'user' && !atSettle)) return { kind: 'dispatch' }
  if (c.failures === undefined || c.failedAt === undefined) return RETRIES[cause] === 'never' ? { kind: 'stuck' } : { kind: 'dispatch' }
  const wait = waitAfter(cause, c.failures)
  if (wait === undefined) return { kind: 'stuck' }
  const next = c.failedAt + wait
  return wait === 0 || now >= next ? { kind: 'dispatch' } : { kind: 'backoff', next }
}

// The conversation after a review failed at the clock's time `at` as `cause`, `fault` being what its reviewer left of why (none clears an earlier failure's), and `slice` its entries where they came back to the record. The run has one failure more, its first failure's time stays and the latest is `at`, and the bytes of the slice that failed are kept for the next slice to take half of (`budgetOf` in record.ts); a failure with no slice leaves them as they were. A failure stored before failures were counted is the run's first, so this is its second, and its time is not known: the run's first failure's time is this one's.
export const withFailure = (c: Conversation, cause: FailCause, fault: Fault | undefined, at: number, slice: readonly string[] | undefined): Conversation => ({
  ...c,
  failing: cause,
  fault,
  failures: (c.failures ?? (causeOf(c) === undefined ? 0 : 1)) + 1,
  failingSince: c.failingSince ?? at,
  failedAt: at,
  ...(slice === undefined ? {} : { failedBytes: bytesOfEntries(slice) }),
})

// The conversation after a failure run ends: not failing, with the run's cause, reading, count, times and slice size gone. A completed review, the toggle's switch on and a /clear (`session.end` resets everything it does not carry) end it.
export const withoutFailure = (c: Conversation): Conversation => ({ ...c, failing: undefined, fault: undefined, failures: undefined, failingSince: undefined, failedAt: undefined, failedBytes: undefined })

// A verdict in words: `dispatch`, or `holds:` and the condition; a backoff names the time of the next try, marked where the clock could not be read, so the wait may be over (`clockRead`).
const verdictWords = (v: GateVerdict, clockRead: boolean): string => {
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
    case 'backoff':
      return `holds: backoff after a failed review, next try ${stampOf(v.next)}${clockRead ? '' : ' (clock unread)'}`
    case 'stuck':
      return "holds: failed review that will not clear on its own, waits for the user's own prompt or the toggle"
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

// What `/auditor state` prints, a line each: the gate's verdict, then every field the gate and its callers read (the open review's number and its age, the record's entry count, the interrupt mark, the held notes' count, the failure and its cause, what started the turn, whether the worker is mid-turn), then the dispatch count, the epoch, the date and time of the last completed review and the session id. A failure's wait is in the verdict, as the time of the next try. A `now` or `sessionId` the caller could not read is undefined, and prints as unread: a wait is then judged at the moment of the failure, and a verdict that holds for it says the clock was unread.
export const printGate = (c: Conversation, now: number | undefined, sessionId: string | undefined): string =>
  [
    `gate: ${verdictWords(verdictOf(c, now ?? c.failedAt ?? 0), now !== undefined)}`,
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

// Whether two verdicts are one answer: the same kind and, for the kinds that carry one, the same number, count or time of the next try.
const sameVerdict = (a: GateVerdict, b: GateVerdict): boolean => {
  switch (a.kind) {
    case 'review open':
      return b.kind === 'review open' && a.number === b.number
    case 'held notes':
      return b.kind === 'held notes' && a.count === b.count
    case 'backoff':
      return b.kind === 'backoff' && a.next === b.next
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
