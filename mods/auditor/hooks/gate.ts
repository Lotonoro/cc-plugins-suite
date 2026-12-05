import type { Conversation, FailCause, OpenReview } from '../types/index'

// The dispatch gate: whether a worker turn's end sends a review to the reviewer and, when it does not, the first condition that holds it. Pure, conversation in and verdict out, so the dispatch, `/auditor state` and any other reader of the gate share one answer.

// The gate's answer: `dispatch`, or the first condition that holds it, in the gate's order. A review open and held notes carry the number and the count that name them.
export type GateVerdict =
  | { kind: 'dispatch' }
  | { kind: 'off' }
  | { kind: 'review open'; number: number }
  | { kind: 'nothing recorded' }
  | { kind: 'interrupt mark' }
  | { kind: 'held notes'; count: number }
  | { kind: 'failing' }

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

// Why the reviewer is failing, if it is: the cause itself, or the unknown cause for a state stored before causes existed (`true`).
export const causeOf = (c: Conversation): FailCause | undefined => (c.failing === true ? 'unknown' : c.failing || undefined)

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
