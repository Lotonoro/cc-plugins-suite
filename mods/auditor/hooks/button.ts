import type { BoxProps, ButtonProps, ElementConstructor, RenderElement, TextProps } from 'claude-code'
import type { FailCause, Fault, GateVerdict, LastReview, Silence } from '../types/index'
import { idOf, isFable } from './models'
import type { Choices, ModelIds } from './models'
import { faultKey } from './notes'
import { centsOf, entryOf, percentOf, shareOf, wholeOf } from './pricing'

// The button's words and drawing: the footer label, the hover popup's rows as an ordered list, and `/auditor`'s answer, all from the same plain figures so they cannot drift apart; and the words a silence is told in by a toast and a push, which name its cause as the failing row does.

// The elements the button is built from, as the surface's table hands them out.
type Table = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
}

// What the words read: the toggle's state (`held` is on and not failing, with the gate holding entries a while and no review at work on them), the tally in dollars, the models left out of it for want of a price, in the order met (empty while every figure was priced), the session's total from the ledger (undefined when unknown), the words that name the model the next review runs on (its name, or its choice as spelled), the reviews completed and notes given with the last review, the cause of the failure (set exactly while the state is failing) with what its reviewer's transcript or refusal said where it said anything (`fault`), and the count of notes held for the next prompt.
// Then the clock's time the words are judged at (`now`, undefined where it could not be read: no age shows, and a time shows with its date, since whether it is today's is not known), the time the state's age counts from (`since`: the run's first failure while failing, the latest dispatch while held or the user's Esc where it holds the gate and came after the dispatch, otherwise undefined, as it is where the stored state holds none), and the gate's verdict at `now` (undefined where `now` is), which the state row's reason and what it waits for are read from.
export type Figures = {
  state: 'on' | 'off' | 'failing' | 'held'
  spent: number
  unpriced: readonly string[]
  total: number | undefined
  model: string
  reviews: number
  notes: number
  last: LastReview | undefined
  cause: FailCause | undefined
  fault: Fault | undefined
  held: number
  now: number | undefined
  since: number | undefined
  verdict: GateVerdict | undefined
}

// One popup row: a stable key, so a test or a later row finds it by key and order, and its words.
export type Row = { key: string; text: string }

const AGE_UNITS = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000]] as const

// How long it has been since `since`, at the clock's time `now`, in the largest whole unit it fills (`12m`, `3h`, `2d`). None under a minute, nor where either time is unknown or the time is after the clock's.
const ageOf = (since: number | undefined, now: number | undefined): string | undefined => {
  if (since === undefined || now === undefined) return undefined
  const ms = now - since
  const unit = AGE_UNITS.find(([, size]) => ms >= size)
  return unit === undefined ? undefined : `${Math.floor(ms / unit[1])}${unit[0]}`
}

// The label's state words: the state, and for the two states a time counts from, the age since it (`failing 2d`).
const stateWords = (f: Figures): string => {
  const age = f.state === 'failing' || f.state === 'held' ? ageOf(f.since, f.now) : undefined
  return age === undefined ? `auditor ${f.state}` : `auditor ${f.state} ${age}`
}

// The label: the state with its age, then the dollars in parentheses where there are figures to show, with the share, or with the word `partial` in its place while some model is unpriced. Off shows none, and nothing spent shows none, whether or not a model is unpriced.
export const labelOf = (f: Figures): string => {
  const state = stateWords(f)
  if (f.state === 'off' || f.spent === 0) return state
  if (f.unpriced.length > 0) return `${state} (${wholeOf(f.spent)}, partial)`
  const share = shareOf(f.spent, f.total)
  return `${state} (${wholeOf(f.spent)}${share === undefined ? '' : `, ${percentOf(share)}`})`
}

// What the cost row says its dollars are priced at.
const PRICES = 'API list prices'

// The cost row's words. While some model is unpriced the row names every one, in the order met, and has no session total or share: as `cost unknown` where no priced spend counted, else after the tally as the last clause, `partial`, so a row cut at its end keeps the dollars.
const costRow = (f: Figures): string => {
  if (f.state === 'off') return 'off: no reviews, no figures until switched on'
  const tally = `auditor ${centsOf(f.spent)} since on`
  if (f.unpriced.length > 0) {
    const missing = `no price for ${f.unpriced.join(', ')}`
    return f.spent === 0 ? `cost unknown: ${missing}` : [tally, PRICES, `partial: ${missing}`].join(' · ')
  }
  // The share of nothing spent is not shown, as in the label.
  const share = f.spent === 0 ? undefined : shareOf(f.spent, f.total)
  const session = share === undefined || f.total === undefined ? [] : [`session ${centsOf(f.total)}`, percentOf(share)]
  return [tally, ...session, PRICES].join(' · ')
}

// The failing row's cause wording, one per cause, from what the failure's fault says where its words name it: the refusal's category, the code or class an error will not clear on, or the code an engine error gave. A place that sets `failing` with a cause of its own adds its row here, and a cause added or renamed fails the type check until this table has it.
const CAUSE_WORDS: Record<FailCause, (fault: Fault | undefined) => string> = {
  refused: fault => (fault?.code ? `the model refused the review (${fault.code})` : 'the model refused the review'),
  'context overflow': () => 'the review ran out of reviewer context',
  'usage limit': () => 'the review hit the usage limit',
  stuck: fault => {
    const key = faultKey(fault)
    return key === null ? 'the review hit an error that will not clear on its own' : `the review hit ${key}, which will not clear on its own`
  },
  'engine error': fault => {
    const key = faultKey(fault)
    return key === null ? 'the review stopped on an engine error, no code' : `the review stopped on an engine error: ${key}`
  },
  'empty answer': () => 'the review ended with an empty answer',
  'not dispatched': () => 'a review could not be handed to a reviewer',
  'no start': () => 'the reviewer did not start in 10 minutes',
  'no finish': () => 'the reviewer did not finish in 10 minutes',
  unknown: () => 'cause unknown; see the debug log',
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

// The host's local time of day, as HH:MM.
const clockOf = (at: number): string => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// A time as the rows show it: the local time of day (`clockOf`), with the date before it (`Dec 2 08:29`) unless it falls on the local day of the clock's time `now`. With `now` unread whether it does is not known, so the date shows.
const timeOf = (at: number, now: number | undefined): string => {
  const d = new Date(at)
  const today = now === undefined ? undefined : new Date(now)
  const isToday = today !== undefined && d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return isToday ? clockOf(at) : `${MONTHS[d.getMonth()] ?? ''} ${d.getDate()} ${clockOf(at)}`
}

// The reviews row: how many reviews completed and notes were given, and how the last review closed, at an absolute time (with its date where it is not today's) since the popup is not redrawn while it is open.
const reviewsRow = (f: Figures): string => {
  if (f.reviews === 0 || f.last === undefined) return 'no reviews yet'
  return [plural(f.reviews, 'review'), f.notes === 0 ? 'no notes' : plural(f.notes, 'note'), `last at ${timeOf(f.last.at, f.now)}, ${f.last.note ? 'note sent' : 'quiet'}`].join(' · ')
}

// What the gate waits for at a verdict: the time of the next try (`at`), or the user's next prompt, which lifts the stuck failure, the interrupt mark and held notes alike. None for any other verdict, the next dispatch point of which is the worker's next turn end.
type Wait = { at: number } | 'prompt'
const waitOf = (v: GateVerdict | undefined): Wait | undefined => {
  if (v === undefined) return undefined
  switch (v.kind) {
    case 'backoff':
      return { at: v.next }
    case 'stuck':
    case 'interrupt mark':
    case 'held notes':
      return 'prompt'
    default:
      return undefined
  }
}

// Why a held gate holds, in words, where the verdict names a reason of its own: the interrupt mark (the Esc), or a review open past its bound with the time it was dispatched at. Held notes speak for themselves, in the notes' own words, which every state shows.
const heldWords = (f: Figures): string | undefined => {
  const v = f.verdict
  if (v?.kind === 'interrupt mark') return 'held after your Esc'
  if (v?.kind !== 'review open') return undefined
  return f.since === undefined ? `held: review ${v.number} open` : `held: review ${v.number} open since ${timeOf(f.since, f.now)}`
}

// The state row, or none. It opens with today's words in today's order: the failure with its cause, or why a held gate holds, then the notes held for the next prompt (`N notes held` after a failure, which says no more; `N notes held for your next prompt` otherwise), or the notes alone. After them, in a failing or held state, come the time the state began (the run's first failure, or the latest dispatch or the Esc after it; not repeated where a review open since that time says it) and what the gate waits for: `next try <time>`, or `waits for your prompt` (not repeated where the notes' own words say it). A row cut at its end cuts these first.
const stateRow = (f: Figures): string | undefined => {
  const failing = f.state === 'failing' && f.cause !== undefined ? `failing: ${CAUSE_WORDS[f.cause](f.fault)}` : undefined
  const why = failing ?? (f.state === 'held' ? heldWords(f) : undefined)
  const notes = f.held === 0 ? undefined : failing === undefined ? `${plural(f.held, 'note')} held for your next prompt` : `${plural(f.held, 'note')} held`
  const tells = failing !== undefined || f.state === 'held'
  const wait = tells ? waitOf(f.verdict) : undefined
  const since = tells && f.since !== undefined && !(f.state === 'held' && f.verdict?.kind === 'review open') ? [`since ${timeOf(f.since, f.now)}`] : []
  const waits = wait === undefined ? [] : wait === 'prompt' ? (notes !== undefined && failing === undefined ? [] : ['waits for your prompt']) : [`next try ${timeOf(wait.at, f.now)}`]
  const row = [why, notes, ...since, ...waits].filter((clause): clause is string => clause !== undefined)
  return row.length === 0 ? undefined : row.join(' · ')
}

// The popup's rows, in order: the cost row, the model row, the reviews row, the press row, then at most one state row; five at the most. Off shows the cost row, the model row and the press row alone.
export const rowsOf = (f: Figures): Row[] => {
  const cost: Row = { key: 'cost', text: costRow(f) }
  const model: Row = { key: 'model', text: `reviewer model: ${f.model}` }
  const press: Row = { key: 'press', text: f.state === 'off' ? 'click to switch on' : 'click to switch off' }
  if (f.state === 'off') return [cost, model, press]
  const state = stateRow(f)
  return [cost, model, { key: 'reviews', text: reviewsRow(f) }, press, ...(state === undefined ? [] : [{ key: 'state', text: state }])]
}

// The words the footer draws: the label, then the popup's rows, one to a line. Two figures draw the same footer exactly when these are equal.
export const footerWordsOf = (f: Figures): string => [labelOf(f), ...rowsOf(f).map(row => row.text)].join('\n')

// The line `/auditor` adds under the footer's words, if any: what lifts the state. Off is lifted by switching on, and where the gate waits (`waitOf`) by the time of its next try or by the user's next prompt. A state nothing waits on has none.
const liftOf = (f: Figures): string | undefined => {
  if (f.state === 'off') return 'lifted by: /auditor on'
  const wait = waitOf(f.verdict)
  if (wait === undefined) return undefined
  return wait === 'prompt' ? 'lifted by: your next prompt' : `lifted by: the next try, at ${timeOf(wait.at, f.now)}`
}

// What `/auditor` answers: the footer's words, then the line that says what lifts the state.
export const answerOf = (f: Figures): string => [footerWordsOf(f), liftOf(f)].filter((line): line is string => line !== undefined).join('\n')

// The words a silence is told in, by a toast and a push, with its times judged against the clock's time `now` (`timeOf`: a time that is not today's carries its date). They say what began, since when and what lifts it, in at most 180 characters for a review number of two digits and dated times, so a push keeps them whole (`PUSH_CHARS` in register.ts cuts the words of a fault of unusual length). A failing run's cause is worded as the failing row words it. One text for each kind of silence: a kind added to `Silence` fails the type check until it has its words here.
export const silenceWords = (s: Silence, now: number): string => {
  switch (s.kind) {
    case 'waiting':
      return `auditor: reviews failing since ${timeOf(s.since, now)}: ${CAUSE_WORDS[s.cause](s.fault)}. Next try ${timeOf(s.next, now)}, or at your next prompt.`
    case 'usage limit':
      return `auditor: reviews paused: review ${s.review} hit the usage limit. Next try ${timeOf(s.next, now)}, or at your next prompt.`
    case 'stuck':
      return `auditor: reviews stopped: review ${s.review} hit ${faultKey(s.fault) ?? 'an error'}, which will not clear on its own. Type a prompt or switch the auditor off and on.`
    case 'esc':
      return `auditor: no review since ${timeOf(s.since, now)}: held after your Esc. Your next prompt resumes reviews.`
    case 'notes':
      return `auditor: no review since ${timeOf(s.since, now)}: ${s.count} ${s.count === 1 ? 'note waits' : 'notes wait'} for your next prompt.`
    case 'open':
      return `auditor: no review since ${timeOf(s.since, now)}: review ${s.review} has been open since ${timeOf(s.since, now)}.`
  }
}

// What `/auditor model` shows of one choice: its name, and what is worth marking beside it.
export type ChoiceFigure = { name: string; isCurrent: boolean; isDefault: boolean; isFable: boolean; costUnknown: boolean }

// What `/auditor model` answers from: the model the reviewer runs on, and the choices with their marks.
export type ModelFigures = { current: string; choices: readonly ChoiceFigure[] }

// The marks of each choice. A choice is checked at the id the chain gives it (`idOf`), so one whose id is outside the price table reads "cost unknown", and an alias with no id yet reads none until its first review resolves one: the default never warns in a fresh install.
export const modelFiguresOf = (current: string, choices: Choices, ids: ModelIds): ModelFigures => ({
  current,
  choices: choices.list.map(name => {
    const id = idOf(name, ids)
    return { name, isCurrent: name === current, isDefault: name === choices.defaultChoice, isFable: isFable(name), costUnknown: id !== undefined && entryOf(id) === undefined }
  }),
})

const marksOf = (c: ChoiceFigure): string => {
  const marks = [c.isCurrent ? 'current' : '', c.isDefault ? 'default' : '', c.isFable ? 'Fable' : '', c.costUnknown ? 'cost unknown' : ''].filter(mark => mark !== '')
  return marks.length === 0 ? '' : ` (${marks.join(', ')})`
}

// What `/auditor model` answers: a note on what the command did when it did something, the model the reviewer runs on, then every choice with its marks.
export const modelAnswerOf = (f: ModelFigures, note?: string): string =>
  [...(note === undefined ? [] : [note]), `Reviewer model: ${f.current}`, 'Choices:', ...f.choices.map(c => `  ${c.name}${marksOf(c)}`), 'Set one with /auditor model <name>.'].join('\n')

// The button and, beside it in a keyed box, its popup: a dim column of rows one row above the button, out of the flow, its right edge on the box's, shown only while the box is hovered (as cachier's footer popup does), so showing it moves nothing on the footer line.
export const buttonOf = (t: Table, key: string, f: Figures, onPress: () => void): RenderElement => {
  const popup = t.Box({
    position: 'absolute',
    bottom: 1,
    right: 0,
    flexShrink: 0,
    flexDirection: 'column',
    display: 'none',
    hover: { display: 'flex' },
    children: rowsOf(f).map(row => t.Box({ key: row.key, children: [t.Text({ dimColor: true, wrap: 'truncate-end', children: [row.text] })] })),
  })
  return t.Box({ key: 'auditor-box', flexDirection: 'row', children: [t.Button({ key, plain: true, dimColor: true, label: labelOf(f), onPress }), popup] })
}
