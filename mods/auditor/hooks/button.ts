import type { BoxProps, ButtonProps, ElementConstructor, RenderElement, TextProps } from 'claude-code'
import type { FailCause, Fault, LastReview } from '../types/index'
import { idOf, isFable } from './models'
import type { Choices, ModelIds } from './models'
import { faultKey } from './notes'
import { centsOf, entryOf, percentOf, shareOf, wholeOf } from './pricing'

// The button's words and drawing: the footer label, the hover popup's rows as an ordered list, and `/auditor`'s answer, all from the same plain figures so they cannot drift apart.

// The elements the button is built from, as the surface's table hands them out.
type Table = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
}

// What the words read: the toggle's state, the tally in dollars, the models left out of it for want of a price, in the order met (empty while every figure was priced), the session's total from the ledger (undefined when unknown), the words that name the model the next review runs on (its name, or its choice as spelled), the reviews completed and notes given with the last review, the cause of the failure (set exactly while the state is failing) with what its reviewer's transcript or refusal said where it said anything (`fault`), and the count of notes held for the next prompt.
export type Figures = {
  state: 'on' | 'off' | 'failing'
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
}

// One popup row: a stable key, so a test or a later row finds it by key and order, and its words.
export type Row = { key: string; text: string }

// The label: the state, then the dollars in parentheses where there are figures to show, with the share, or with the word `partial` in its place while some model is unpriced. Off shows none, and nothing spent shows none, whether or not a model is unpriced.
export const labelOf = (f: Figures): string => {
  if (f.state === 'off' || f.spent === 0) return `auditor ${f.state}`
  if (f.unpriced.length > 0) return `auditor ${f.state} (${wholeOf(f.spent)}, partial)`
  const share = shareOf(f.spent, f.total)
  return `auditor ${f.state} (${wholeOf(f.spent)}${share === undefined ? '' : `, ${percentOf(share)}`})`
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

// The reviews row: how many reviews completed and notes were given, and how the last review closed, at an absolute time since the popup is not redrawn while it is open.
const reviewsRow = (f: Figures): string => {
  if (f.reviews === 0 || f.last === undefined) return 'no reviews yet'
  return [plural(f.reviews, 'review'), f.notes === 0 ? 'no notes' : plural(f.notes, 'note'), `last at ${clockOf(f.last.at)}, ${f.last.note ? 'note sent' : 'quiet'}`].join(' · ')
}

// The state row, or none: the failure with its cause, the notes held for the next prompt, or both in one row.
const stateRow = (f: Figures): string | undefined => {
  const failing = f.state === 'failing' && f.cause !== undefined ? `failing: ${CAUSE_WORDS[f.cause](f.fault)}` : undefined
  if (f.held === 0) return failing
  return failing === undefined ? `${plural(f.held, 'note')} held for your next prompt` : `${failing} · ${plural(f.held, 'note')} held`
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

// What `/auditor` answers: the label the footer would draw, then the popup's rows.
export const answerOf = (f: Figures): string => [labelOf(f), ...rowsOf(f).map(row => row.text)].join('\n')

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
