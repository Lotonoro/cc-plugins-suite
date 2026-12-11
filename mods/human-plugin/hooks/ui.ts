import type { ButtonProps, BoxProps, ElementConstructor, InputProps, MarkdownProps, RenderElement, TextProps, UiCopyArgs } from 'claude-code'
import type { Item, Selection, Store, TodoItem, Turn } from '../types'
import { displayColumns } from './columns'
import { oneLine } from './cut'
import { labelOf, optionText, orderedOptions, replyText, turnsOf, windowUnchanged } from './done'
import { briefParts } from './fences'
import { outcomeOf, parseInput, selectedItem, type ToolInput } from './items'
import {
  backlogTail,
  bandRows,
  bandWidths,
  claudeRows,
  columnHeader,
  cutToColumns,
  foldCount,
  headerLines,
  humanFoldRows,
  isChipShort,
  isSqueezed,
  nameFirstHeader,
  rowLayout,
  squeezedFold,
  type Answer,
  type BandRow,
  type BandWidths,
  type Control,
  type ListWidth,
  type RowTexts,
} from './layout'
import { liveStamp, stampChange } from './stamp'
import { tablesAsLists } from './tables'
import { HEADING, HEADING_TAIL, bandCountsText, countsText, inDisplayOrder, stepHead, stepParts } from './todo'

// The elements the band and the pane are built from, as the surface's table hands them out. The constructors take the
// props with `children`, as JSX would pass them; the mod has no JSX factory in an imported module.
export type Table = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
  Markdown: ElementConstructor<MarkdownProps>
  // The one-line field, which the terminal and desktop tables have and the mobile table lacks: the pane draws its reply field only where it exists.
  Input?: ElementConstructor<InputProps>
}

// What a press asks for; the handlers are the plugin's own and do the work.
export type Handlers = {
  // A band item's title: opens the pane on the item, or closes the pane when it shows it. The band tells the press nothing of what the pane shows: the press is decided from
  // pane.ts's own records of the pane (pickItem), since a second press can land before the band draws again.
  pick: (id: number) => void
  // A done press (`answer` null), a labelled to-do's press (`answer`: its label), the press of an option (`answer`: its label), or a yes or no (`answer`: `yes` or `no`). It opens an item's undo
  // window; it does nothing to an item that has one. `squeezed`: an open control of the band tells its press whether its row is laid out at the third rung (layout.ts), the one thing about how the
  // pressed row is drawn that the item does not carry: the press puts the ring where that row draws a button (ringKey).
  done: (id: number, answer: string | null, squeezed?: boolean) => void
  // The armed control's pressed button, a second press on a window that is still unchanged, or a typed reply's send now: sends the answer at once, unless the press came too soon after the first to be told
  // from a double click.
  sendNow: (id: number) => void
  // The undo button of a running window: cancels it. Nothing else does.
  undo: (id: number) => void
  // The band's summary row: opens the pane on `id`, the first item the band folds.
  more: (id: number) => void
  // A reply the pane's field sent: `text` is trimmed and not empty. It is sent like a done press with that text as its answer, and the ring is put where the pane then draws its send now.
  reply: (id: number, text: string) => void
  // A brief's copy button: puts `text`, one fenced block's lines, on the clipboard of the surface pressed on.
  copy: (text: string, surface: UiCopyArgs['surface']) => void
  // A press on the Claude column, on the counts in its header or on its `+N queued` row alike (the stamp's line takes its own press, `stamp`, and nothing else in the column takes one): opens the pane on the
  // Claude list, or closes the pane when it shows it.
  backlog: () => void
  // A press on the Agent TODO's stamp line, in the column or in the pane on the Claude list alike: asks the agent whether its list is current (deliver.ts). It changes neither list.
  stamp: () => void
}

// What the band draws with: the rows the surface has, the time now, and the undo window's length. `selected`: what the pane shows, if anything (an item, the Claude list, or
// none, which counts the first item as shown), which the pane's draw alone reads. `openItem`: the item whose title press would close the pane (pane.ts), which the band's row draws the open mark for;
// left out, or naming no row the band draws (an item the list lacks, or one folded into the summary row), no row is marked. `claude`: the Claude list and the columns the band is laid out in, which the Claude column is drawn from. It also gives the human
// list its width, which its rows are laid out and cut in; without it the band has no width to fit its rows to, and draws each whole, nothing cut.
// `isDocked`: whether this plugin's pane is docked on the band's surface (pane.ts), which narrows the width the two lists need. `name`: the name the agent stated for the Claude list, which heads its column;
// left out, or the empty text, where it stated none or cleared it. `stamp`: the time of the agent's last write of the Claude list (todo.ts), which the column draws on a line under its header as its live text;
// left out where the list has none, and then the column has no such line.
export type View = {
  maxRows: number
  now: number
  windowMs: number
  selected?: Selection
  openItem?: number
  claude?: { items: readonly TodoItem[]; columns: number; isDocked?: boolean; name?: string; stamp?: number }
}

const CHECK = { color: 'green' }

// The pressed button of an armed control, whose press sends the answer at once (Handlers.sendNow): plain, with no label of its own, holding the control's text as one green bold text. It is drawn
// under the key the open control's button had, so the ring that was on that button stays on this one. A reply's send now (replyRow) is one too, under its own key. `wrap`: how the text breaks,
// which the engine leaves to its default where it is not given.
const pressedButton = (t: Table, h: Handlers, id: number, key: string, text: string, wrap?: TextProps['wrap']): RenderElement =>
  t.Button({ key, plain: true, onPress: () => h.sendNow(id), children: [t.Text({ ...CHECK, bold: true, wrap, children: [text] })] })

// The answers a decision offers, recommended first: one row each, a ▸ in the inline-code colour then the option's text (optionText, done.ts) in brackets, which takes that colour and
// bold under the pointer. No description is drawn: the brief above the controls explains the options. `chosen`: the place, in this order, of the option a press chose while its window is unchanged
// (chosenOption), which the armed drawing tells by its row and no turn: every row stays where it was, the chosen row's pointer is a green bold ✓ and its button, under its own key, is the pressed
// button, and every other row is dim, its button with no hover and its press what it was. A reply's window chooses none (-1), so every row is dim. The text breaks as the open label does, so no row moves.
const answers = (t: Table, h: Handlers, item: Item, chosen: number | null): RenderElement =>
  t.Box({
    flexDirection: 'column',
    children: orderedOptions(item).map((option, i) => {
      const key = `answer-${item.id}-${i}`
      const label = `[${optionText(option)}]`
      const press = (): void => h.done(item.id, option.label)
      const row = (pointer: RenderElement, button: RenderElement): RenderElement =>
        t.Box({ key: `answer-row-${item.id}-${i}`, children: [t.Box({ flexShrink: 0, children: [pointer, t.Text({ children: [' '] })] }), button] })
      if (chosen === null) return row(t.Text({ color: 'suggestion', children: ['▸'] }), t.Button({ key, plain: true, label, hover: { color: 'suggestion', bold: true }, onPress: press }))
      if (i === chosen) return row(t.Text({ ...CHECK, bold: true, children: ['✓'] }), pressedButton(t, h, item.id, key, label))
      return row(t.Text({ dimColor: true, children: ['▸'] }), t.Button({ key, plain: true, dimColor: true, label, onPress: press }))
    }),
  })

// The texts a band row is drawn from. The drawing (doneControl, itemRow) and the row layout (rowTexts, layout.ts) take them from here, so a
// label that changes moves the drawing and the widths the layout measures together.
const SENT_MARK = '✓'
const SENT_WORD = 'sent'
const SENT = `${SENT_MARK} ${SENT_WORD}`
const YES = '[✓]'
const NO = '[✗]'
// A decision with options is marked `[…]` after its title: its answers are in the pane alone. A row with its buttons on the line (a to-do's `[✓]`, a yes/no's
// marks) needs no marker, and its title still opens the pane.
const DECISION_MARKER = ' […]'
const undoLabel = (seconds: number): string => `[↶ ${seconds}s]`

// The unread mark and the id before a title: the unread dot, or a blank, in the first of the two columns before the id, and a space in the second. The row of the item the pane is open on
// draws the open mark in the first column instead (itemRow), which is one column as the dot is, so the prefix measures the same with it. They are whole in every row: the title is cut, never they.
const UNREAD_DOT = '•'
const OPEN_MARK = '▸'
const idOf = (item: Item): string => ` #${item.id} `
const prefixOf = (item: Item): string => `${item.unread ? UNREAD_DOT : ' '}${idOf(item)}`

// The open control as three parts, the answer between the other two being the text the layout cuts: none for a decision, whose answers are in the pane
// alone; a labelled to-do's press sends its label as the answer, what the press means as the agent reads it (done.ts), and the label is the answer here.
const openControl = (item: Item): Control =>
  item.options.length > 0
    ? { before: '', answer: '', after: '' }
    : item.yesno
      ? { before: `${YES} ${NO}`, answer: '', after: '' }
      : item.doneLabel === null
        ? { before: YES, answer: '', after: '' }
        : { before: '[✓ ', answer: item.doneLabel, after: ']' }

// A control as text, its answer cut or whole.
const textOf = (one: Control, answer = one.answer): string => `${one.before}${answer}${one.after}`

// The mark a pressed control opens with. A reply is a check whatever its text, even a yes/no's `no`.
const markOf = (item: Item): string => (!item.replied && item.yesno && item.answer === 'no' ? '✗' : '✓')

// Which of a yes/no's two marks a press was made on: the no, when its answer was pressed no, else the first, the yes, which a reply on it is read as too, whatever the reply's text.
const markWord = (item: Item): 'yes' | 'no' => (!item.replied && item.answer === 'no' ? 'no' : 'yes')

// The key the control of a pressed item's mark is drawn under, which a sent row keeps and an armed control's pressed button holds: the open control's key where the press was made on
// it, that is a yes/no's mark and a to-do's check. Every other pressed item has the done button's, a reply on a yes/no included (it is not pressed on a mark), and so has a labelled
// to-do whose label reads `yes`: the key follows the item's kind and never its answer's text.
const markKey = (item: Item): string => (item.yesno && !item.replied ? `${markWord(item)}-${item.id}` : `done-${item.id}`)

// A place where the ring can be put, and why: the mod's own draws, the band and the pane, and what the person did there. The key comes from here, beside the drawing that names every key,
// so that the writes which place the ring name none (windows.ts).
export type Site = 'band' | 'pane'
export type Role = 'undo' | 'press'

// The states of an item's done control: its press sent and awaiting the agent, its undo window running, or neither (open).
const isSent = (item: Item): boolean => item.state === 'done-pending'
const isPressed = (item: Item): item is Item & { pressedAt: number } => item.state === 'done-waiting' && item.pressedAt !== null

// The place, in the order the pane draws a decision's options (orderedOptions), of the option the item's answer names: -1 for an answer that names none, which a reply, no answer and an option the
// item no longer has are.
const chosenOption = (item: Item): number => (item.replied || item.answer === null ? -1 : orderedOptions(item).findIndex(option => option.label === item.answer))

// Whether a pressed item is drawn armed (armedWords, answers and replyRow, drawn by doneControl and paneDetail): its window is unchanged (windowUnchanged). In the band that is a press on a to-do or a
// yes/no, in a row laid out at the first two rungs (`squeezed`: it is at the third); the band's row for a reply is never armed. In the pane it is any kind, a decision whose answer is one of its options
// included, and a reply of any kind, which has no control chosen; the pane has no rungs. The drawing and the press's ring key (ringKey) read this one rule.
const drawsArmed = (item: Item, inPane: boolean, squeezed: boolean): boolean =>
  isPressed(item) && windowUnchanged(item) && (inPane ? item.replied || item.options.length === 0 || chosenOption(item) >= 0 : !item.replied && item.options.length === 0 && !squeezed)

// The key of the control a pressed item's answer came from, as the pane draws it: a decision's option by its place in the drawn order, a yes/no's mark it was pressed on, a to-do's check, and for a reply
// the field it was typed in, which the pane draws again once the item is open. None for an answer the options no longer hold, which came from no button.
const answerKey = (item: Item): string | null => {
  if (item.replied) return `reply-${item.id}`
  if (item.options.length === 0) return markKey(item)
  const chosen = chosenOption(item)
  return chosen < 0 ? null : `answer-${item.id}-${chosen}`
}

// The key the ring goes to after a press the pane draws armed: the key the press was made on, which the armed drawing keeps (answerKey), and after a typed reply's Enter the reply's send now button, so
// that a second Enter sends it, as a second Enter on an armed button does, and one Tab reaches the undo button. This is the one place that choice is made.
const pressedKey = (item: Item): string | null => (item.replied ? `send-${item.id}` : answerKey(item))

// The key the ring is put on after the person's `role` in `site`, given the item as it stood in its window, or none. The call is made in the press or undo handler, before the engine redraws, so it
// resolves its key against the drawing then current. The band keeps its ring by key across the redraw and the pane by place in the focus order, so the pane's armed drawing keeps every control of the
// open one at its place (armedWords, answers, replyRow): a ring put on a key in either of the two drawings is on that control in the other. After an undo the item is open again, and the ring goes to the
// control its answer came from. In the band that is a to-do's check, a yes/no's mark it was pressed on, or its first mark for a reply on it; a decision has no control there, so it has no key. In the
// pane it is the control as the pane draws it (answerKey): for a reply, its field. After a press the ring goes where the press leaves the draw it came from. Where that draw is armed the pane puts the ring on
// the armed control (pressedKey), the pressed button keeping the key the press was made on; the band keeps its ring on that key by itself, so there is none. Where it is not armed (`squeezed`: the band's row
// is at the third rung; or its window is changed, or, in the band, it was replied to), that key is drawn no more, and the ring goes to the undo button, the one control the draw then has.
export const ringKey = (item: Item, site: Site, role: Role, squeezed = false): string | null => {
  if (site === 'pane') return role === 'undo' ? answerKey(item) : drawsArmed(item, true, false) ? pressedKey(item) : `undo-${item.id}`
  if (item.options.length > 0) return null
  if (role === 'press') return drawsArmed(item, false, squeezed) ? null : `undo-${item.id}`
  return item.yesno ? `${markWord(item)}-${item.id}` : `done-${item.id}`
}

// A pressed control in the band as three parts: its mark, the answer's text, and the undo button after a space. A reply is named, not quoted: it can be
// long, so the pane draws it whole (`saying`).
const pressedControl = (item: Item, undo: string): Control => {
  const answer = item.replied || item.answer === null ? '' : item.answer
  return { before: `${markOf(item)} ${item.replied ? 'replied ' : ''}`, answer, after: answer === '' ? undo : ` ${undo}` }
}
const sameSaying = (a: Control, b: Control): boolean => a.before === b.before && a.answer === b.answer

// A reply as the pane names it: its mark, then its text whole.
const repliedText = (item: Item): string => `${markOf(item)} replied: ${item.answer ?? ''}`

// What a pressed control says before its undo button where its answer is not cut (the pane, and a band with no width): its mark, then the answer's text.
// `inPane`: the pane names a reply's text whole.
const saying = (item: Item, inPane: boolean): string => {
  if (inPane && item.replied) return `${repliedText(item)} `
  const { before, answer } = pressedControl(item, '')
  return answer === '' ? before : `${before}${answer} `
}

// The answers a press can carry for the item's kind: a decision's options, a yes/no's two, a labelled to-do's label, or none for a plain to-do.
const answersOf = (item: Item): (string | null)[] => (item.options.length > 0 ? item.options.map(option => option.label) : item.yesno ? ['yes', 'no'] : [item.doneLabel])

// The blank cells that stand where text of the same width was, so the control after them starts on the same column.
const blankOf = (text: string): string => ' '.repeat(displayColumns(text))

// The armed controls an item can draw while its window is unchanged, each its pressed button as the open control draws it and the undo button after a space (armedWords draws them): a to-do's
// check, with its label cut as the open control's is, and a yes/no's mark pressed, the other mark's cells blank (it and the space between the two marks), so the undo button starts on the
// same column whichever mark was pressed. A decision has none: its answers are in the pane.
const armedControls = (item: Item, undo: string): Control[] => {
  const after = ` ${undo}`
  if (item.options.length > 0) return []
  if (item.yesno) return [{ before: `${YES}${blankOf(` ${NO}`)}`, answer: '', after }, { before: `${blankOf(`${YES} `)}${NO}`, answer: '', after }]
  const open = openControl(item)
  return [{ ...open, after: `${open.after}${after}` }]
}

// What a pressed control can say in the band: one control for each answer the item's kind carries, the reply's, and the item's own now (an answer its kind no
// longer offers, when the item changed under a running window), each listed once; then the armed controls of the item's kind, which the row's width must hold as well.
const pressedControls = (item: Item, undo: string): Control[] => {
  const all = [...answersOf(item).map(answer => pressedControl({ ...item, answer, replied: false }, undo)), pressedControl({ ...item, replied: true }, undo), pressedControl(item, undo)]
  return [...all.filter((one, k) => all.findIndex(other => sameSaying(other, one)) === k), ...armedControls(item, undo)]
}

// The texts of an item's band row for the row layout, built from the drawing's own: the title on one line, by done.ts's join of line breaks, a decision's marker
// after it, and the undo button at its widest, the first second of a window of `windowMs`, when it counts the whole of it. The pressed controls end with the armed ones, so the row
// reserves the room the widest state needs, and a press, an undo or a window's end moves nothing.
export const rowTexts = (item: Item, windowMs: number): RowTexts => {
  const undo = undoLabel(Math.ceil(windowMs / 1000))
  return {
    prefix: prefixOf(item),
    title: oneLine(item.title),
    marker: item.options.length > 0 ? DECISION_MARKER : '',
    open: openControl(item),
    pressed: pressedControls(item, undo),
    squeezed: `✓ ${undo}`,
    sent: SENT,
  }
}

// How a row laid out in its list draws its controls (layout.ts): whether a pressed control is squeezed to its mark and its undo button, and the answer, cut
// and boxed, that the open control and the item's own pressed control hold.
type Fit = { squeezed: boolean; open: Answer; pressed: Answer }

// The open control of a to-do or a yes/no as its buttons: a to-do's check, its label cut as the layout cut it (`fit`), or a yes/no's two marks, yes then no, each drawn as the done check is. The row's
// `fit` says whether it is at the third rung, which the press passes on (Handlers.done). `dim`: the buttons as a reply's window leaves them in the pane, with no hover and their press what it was, which
// changes nothing in a running window (done.ts).
const openButtons = (t: Table, h: Handlers, item: Item, fit: Fit | null, dim: boolean): RenderElement => {
  const squeezed = fit?.squeezed === true
  const style = dim ? { dimColor: true } : {}
  if (!item.yesno) return t.Button({ key: `done-${item.id}`, plain: true, ...style, label: textOf(openControl(item), fit?.open.text), onPress: () => h.done(item.id, item.doneLabel, squeezed) })
  return t.Box({
    children: [
      t.Button({ key: `yes-${item.id}`, plain: true, ...style, label: YES, onPress: () => h.done(item.id, 'yes', squeezed) }),
      t.Text({ children: [' '] }),
      t.Button({ key: `no-${item.id}`, plain: true, ...style, label: NO, onPress: () => h.done(item.id, 'no', squeezed) }),
    ],
  })
}

// A pressed control's words before its undo button. Laid out, the answer is its cut text in a box of its width and the mark is alone before it, so the undo button
// follows on one column whatever the answer; otherwise (the pane, a band with no width) the words are one text with the answer whole.
const pressedWords = (t: Table, item: Item, inPane: boolean, fit: Fit | null): RenderElement[] => {
  const style = { ...CHECK, bold: true }
  if (fit === null || inPane) return [t.Text({ ...style, children: [saying(item, inPane)] })]
  if (fit.squeezed) return [t.Text({ ...style, children: [`${markOf(item)} `] })]
  const { before, answer } = pressedControl(item, '')
  if (answer === '') return [t.Text({ ...style, children: [before] })]
  return [t.Text({ ...style, children: [before] }), t.Box({ width: fit.pressed.box, flexShrink: 0, children: [t.Text({ ...style, children: [fit.pressed.text] })] }), t.Text({ children: [' '] })]
}

// The armed control's words, what follows them left to the caller: the pressed button, which keeps the key the open control's button had and sends the answer at once, drawn as the open control's
// text (a to-do's check with its label as the layout cut it, or a yes/no's mark pressed) in one green bold text that never wraps, in a box as wide as that text. A yes/no's other mark is, in the band,
// blank cells of its width, so whatever follows keeps its column whichever mark was pressed; in the pane (`inPane`) it stays a dim button under its open key with no hover and its press what it
// was, so every control keeps the place it had in the focus order, which the pane keeps its ring by. The one text a button holds is the pressed one: the terminal wraps a cut text set in a button,
// and this text is already the layout's cut (the pane's is the label whole), so it never has to cut it again.
const armedWords = (t: Table, h: Handlers, item: Item, fit: Fit | null, inPane: boolean): RenderElement[] => {
  const no = markWord(item) === 'no'
  const text = item.yesno ? (no ? NO : YES) : textOf(openControl(item), fit?.open.text)
  const pressed = t.Box({ width: displayColumns(text), flexShrink: 0, children: [pressedButton(t, h, item.id, markKey(item), text, 'truncate-end')] })
  if (!item.yesno) return [pressed]
  if (!inPane) return no ? [t.Text({ children: [blankOf(`${YES} `)] }), pressed] : [pressed, t.Text({ children: [blankOf(` ${NO}`)] })]
  const word = no ? 'yes' : 'no'
  const other = t.Button({ key: `${word}-${item.id}`, plain: true, dimColor: true, label: no ? YES : NO, onPress: () => h.done(item.id, word) })
  return no ? [other, t.Text({ children: [' '] }), pressed] : [pressed, t.Text({ children: [' '] }), other]
}

// The undo button of a running window, in a box that keeps its width beside an answer.
const undoButton = (t: Table, h: Handlers, item: Item & { pressedAt: number }, view: View): RenderElement => {
  const left = Math.max(0, Math.ceil((item.pressedAt + view.windowMs - view.now) / 1000))
  return t.Box({ flexShrink: 0, children: [t.Button({ key: `undo-${item.id}`, plain: true, label: undoLabel(left), onPress: () => h.undo(item.id) })] })
}

// A sent item's control: its check and `sent`, two inert buttons, so that each key a ring can be on when the window ends stays drawn and the ring stays in the row: the check under the key
// the pressed control's button had (markKey), and `sent` under the undo button's.
const sentControl = (t: Table, item: Item): RenderElement =>
  t.Box({
    children: [
      t.Button({ key: markKey(item), plain: true, dimColor: true, label: SENT_MARK, onPress: () => undefined }),
      t.Text({ children: [' '] }),
      t.Button({ key: `undo-${item.id}`, plain: true, dimColor: true, label: SENT_WORD, onPress: () => undefined }),
    ],
  })

// The done control: a press on an open item starts the undo window. While it runs the control is the item's pressed words and its undo button, the only thing that cancels it; and, for a
// to-do or a yes/no whose window is unchanged (windowUnchanged), drawn in the band at the first two rungs of its row (the armed control), the pressed button keeps its key and a second press on
// it sends the answer at once. In the pane the armed control is every kind's, a decision's included: the pressed control and every other control the open one had, each where it was (the other
// options of a decision and the other mark of a yes/no dim, with their presses what they were), and the undo button is drawn apart, in the row the reply field had (paneDetail). A reply's
// unchanged window is armed in the pane with no control chosen: every control the open item had is dim, and the row the reply field had holds send now and the undo button (replyRow). A decision with
// options has its answers in the pane only: in the band, answering means opening the item. A yes/no question has its yes and no marks in the band too. Null when there is no control.
// A sent item keeps both buttons its window had, inert, so the window's ending moves no other button in the focus ring. The
// labels are drawn plain: the terminal would wrap a non-plain label in brackets of its own, as `[ [✓] ]`, in the pane too. The pane's
// controls sit bare, as the band's do. `fit`: how a row laid out in its list draws them, null for the pane and for a band with no width, which draw every
// answer whole.
const doneControl = (t: Table, h: Handlers, item: Item, view: View, inPane: boolean, fit: Fit | null = null): RenderElement | null => {
  if (isSent(item)) return sentControl(t, item)
  if (isPressed(item)) {
    const armed = drawsArmed(item, inPane, fit?.squeezed === true)
    if (armed && inPane) {
      if (item.options.length > 0) return answers(t, h, item, chosenOption(item))
      return item.replied ? openButtons(t, h, item, null, true) : t.Box({ children: armedWords(t, h, item, null, true) })
    }
    return t.Box({
      children: [...(armed ? [...armedWords(t, h, item, fit, false), t.Text({ children: [' '] })] : pressedWords(t, item, inPane, fit)), undoButton(t, h, item, view)],
    })
  }
  if (item.options.length > 0) return inPane ? answers(t, h, item, null) : null
  return openButtons(t, h, item, fit, false)
}

// The one rule for a blank brief: whitespace alone is no brief, in the title, the pane's rows and the pane's draw.
const hasBrief = (item: Item): boolean => item.detail.trim() !== ''

// A band row. `width`: the columns the row is laid out in (layout.ts), null for a
// band with no width. `squeezed`: whether its list is a squeezed one (isSqueezed), whose rows start the ladder at its last stage. A laid-out row is one line of three
// cells: its prefix, its title's button in a box that shrinks, its label the title cut to the room, and the control's cell, as wide as the row's widest state needs and
// never shrunk, with the state's control at its start. A row too narrow for them leaves out the control's cell, then the prefix (rowLayout), and the open mark with it. The titles and the answers are the strings the layout cut, drawn bare, so the terminal never wraps them.
// The row of the item the pane is open on has the open mark in the unread dot's column, winning it, as a text of its own so the id keeps its style: bold for a blocking item, dim otherwise.
const itemRow = (t: Table, h: Handlers, item: Item, view: View, width: number | null, squeezed: boolean): RenderElement => {
  const texts = rowTexts(item, view.windowMs)
  const style = { bold: item.blocking, dimColor: !item.blocking }
  const prefix = t.Box({
    flexShrink: 0,
    children: view.openItem === item.id ? [t.Text({ color: 'suggestion', children: [OPEN_MARK] }), t.Text({ ...style, children: [idOf(item)] })] : [t.Text({ ...style, children: [texts.prefix] })],
  })
  const title = (label: string): RenderElement => t.Button({ key: `title-${item.id}`, plain: true, label, onPress: () => h.pick(item.id) })
  if (width === null) {
    const control = doneControl(t, h, item, view, false)
    return t.Box({
      key: `item-${item.id}`,
      children: [prefix, title(`${texts.title}${texts.marker}`), ...(control === null ? [] : [t.Box({ flexShrink: 0, children: [t.Text({ children: [' '] }), control] })])],
    })
  }
  const laid = rowLayout(texts, width, squeezed)
  // The item's own pressed control is one of those the layout measured (pressedControls lists it).
  const own = laid.pressed[texts.pressed.findIndex(one => sameSaying(one, pressedControl(item, '')))] as Answer
  const control = doneControl(t, h, item, view, false, { squeezed: laid.rung === 3, open: laid.open, pressed: own })
  return t.Box({
    key: `item-${item.id}`,
    children: [
      ...(laid.drawsPrefix ? [prefix] : []),
      t.Box({ flexShrink: 1, children: [title(laid.title)] }),
      ...(laid.drawsControl ? [t.Box({ width: laid.control, flexShrink: 0, children: control === null ? [] : [t.Text({ children: [' '] }), control] })] : []),
    ],
  })
}

// The summary row's text: what the band leaves out. Blocking items that did not fit are named apart from the rest.
const summaryText = (row: { blocking: number; more: number }): string =>
  `${[row.blocking > 0 ? `+${row.blocking} blocking` : '', row.more > 0 ? `+${row.more} more` : ''].filter(part => part !== '').join(' · ')} […]`

// The summary row: a button that opens the pane on the first folded item, its label cut at the list's layout width `width` (null for a band with no width). The
// row is set in a warning box while a blocking item is folded: they are the asks the band could not show.
const summaryRow = (t: Table, h: Handlers, row: { blocking: number; more: number; first: Item }, width: number | null): RenderElement =>
  t.Box({
    backgroundColor: row.blocking > 0 ? 'warning' : undefined,
    children: [
      t.Button({
        key: 'band-more',
        plain: true,
        dimColor: row.blocking === 0,
        label: width === null ? summaryText(row) : cutToColumns(summaryText(row), width),
        onPress: () => h.more(row.first.id),
      }),
    ],
  })

// A call to the mod's own tool, as its transcript row carries it.
export type ToolCall = { input: unknown; output?: unknown; isRunning: boolean; isErrored: boolean }

const doing = (input: ToolInput): string => {
  switch (input.action) {
    case 'add':
      return `adding "${input.title}"`
    case 'update':
      return `updating #${input.id}`
    case 'append':
      return `appending to #${input.id}`
    case 'remove':
      return `removing #${input.id}`
    case 'list':
      return 'listing'
  }
}

// A finished call's row: the outcome of its reply, without the notes after it (outcomeOf, items.ts), then an add's title; a list's row counts the items it found open.
const done = (input: ToolInput, reply: string): string => {
  switch (input.action) {
    case 'add':
      return `${outcomeOf(reply)} ${input.title}${input.blocking ? ' (blocking)' : ''}`
    case 'list':
      // One header line per item (`#N blocking, state: title`), so an open item is a line with `open:`; a detail's own lines are not items.
      return `listed ${(reply.match(/^#\d+ (non-)?blocking, open: /gm) ?? []).length} open`
    default:
      return outcomeOf(reply)
  }
}

// The one line a call to the mod's tool draws in the transcript, from its input and its reply. It replaces the engine's row,
// which draws the raw arguments (a brief in full) and names the tool as an MCP server. A line break in a title is drawn as a space.
export const toolLine = (call: ToolCall): string => {
  const reply = typeof call.output === 'string' ? call.output : ''
  const parsed = parseInput(call.input)
  const text = !parsed.ok
    ? parsed.reason
    : call.isErrored
      ? reply || 'failed'
      : call.isRunning
        ? `${doing(parsed.value)}…`
        : done(parsed.value, reply)
  return `human-plugin: ${text}`.replace(/\s+/g, ' ')
}

// The chip names the term the agent states for the human, followed by TODO; it reads Human TODO until one is stated, and again once the agent clears it (the term '').
const chipText = (term: string | null): string => (term === null || term === '' ? 'Human TODO' : `${term} TODO`)

// The columns a list's box keeps empty inside its width: its box less its layout width (layout.ts).
const marginOf = (width: ListWidth): number => width.box - width.layout

// How a Claude TODO step draws in each state, in the column and the pane alike: the props of its glyph's Text, of its title's Text and of its ETA tail's Text. The glyph takes the state's
// colour and is never dim. An in-flight title takes the normal colour, which is no props, and a queued title is dim. The tail is dim with no colour in both states, so it never reads as a
// second state mark. Typed over every state, so a state with no style does not compile.
// A queued glyph is `planMode` because it must draw unlike both `suggestion` and the dim title: on the dark theme `remember` draws as `suggestion` and `inactive` as the dim title.
const STEP_STYLE: Record<TodoItem['state'], { glyph: TextProps; title: TextProps; tail: TextProps }> = {
  in_flight: { glyph: { color: 'suggestion' }, title: {}, tail: { dimColor: true } },
  queued: { glyph: { color: 'planMode' }, title: { dimColor: true }, tail: { dimColor: true } },
}

// A step's glyph as a Text in its state's colour.
const stepGlyph = (t: Table, item: TodoItem): RenderElement => t.Text({ ...STEP_STYLE[item.state].glyph, children: [stepParts(item).glyph] })

// A step's title part, as its row draws it, and its ETA tail cut (backlogTail) to the room `width` leaves beside the head (stepHead). Both come from the step's parts (stepParts), which the band's
// width rule measures from too, so the column's row (stepRow) and the pane's (backlogItem) draw what the rule fitted the column to. The tail is empty where that room keeps none of the ETA, and the
// cut is the same for every ETA, `no ETA` included.
const stepTexts = (item: TodoItem, width: number): { title: string; tail: string } => {
  const { title, tail } = stepParts(item)
  return { title, tail: backlogTail(stepHead(item), tail, width) }
}

// A step's row in the column: its glyph, its title part and its ETA tail (stepParts) side by side, each a Text in its state's style (STEP_STYLE). The tail is cut by the pane's rule (stepTexts) at the
// layout width `room`, and it is drawn for every step where the room keeps a character of it. The title
// Text holds the space and the title, handed cut at `room` less the glyph's columns and the tail's, so the glyph is never cut and an ellipsis is the title's or, once the title is down to
// 11 columns, the tail's. Where the room leaves the title no column, the row is the glyph alone.
const stepRow = (t: Table, item: TodoItem, room: number): RenderElement => {
  const { title, tail } = stepTexts(item, room)
  const fitted = cutToColumns(title, room - displayColumns(stepParts(item).glyph) - displayColumns(tail))
  return t.Box({
    children: [
      stepGlyph(t, item),
      ...(fitted === '' ? [] : [t.Text({ ...STEP_STYLE[item.state].title, children: [fitted] })]),
      ...(tail === '' ? [] : [t.Text({ ...STEP_STYLE[item.state].tail, children: [tail] })]),
    ],
  })
}

// The Agent TODO's stamp line, in the column and in the pane alike: the stamp's live text as one plain, dim button whose press asks the agent whether its list is current (`Handlers.stamp`), in a row Box of its own, which
// sizes the button to its text (the engine gives a box no press). `key`: the button's address, which the column and the pane each keep to themselves. The text is handed whole: a stamp is drawn whole or not at all
// (stampFits), so the button has no text to wrap.
const stampLine = (t: Table, h: Handlers, key: string, text: string): RenderElement =>
  t.Box({ children: [t.Button({ key, plain: true, dimColor: true, label: text, onPress: () => h.stamp() })] })

// The Claude column: its header with the counts in the short form (columnHeader cuts its two parts), then its rows (see claudeRows), each within the column's layout width, inside
// the box's padding: the header's parts and `+N queued` cut at it, a step's row by stepRow. `height`: the human list's lines, which the queued rows fill down to; the queued steps keep
// one line however small it is. Three things in it take a press (the engine gives a box no press), each a plain button in a row Box of its own: the counts, after the heading word,
// which is text, and the dim `+N queued` row, which open the backlog, and the dim stamp's line, which asks the agent whether its list is current (stampLine). A column too narrow for the counts has no press in its header (columnHeader), and claudeRows is told so: the queued line is then
// `+N queued`, the only press left but the stamp's. In a row a button is sized to its text, where the column's stretch would give it the whole line, blank tail included; and under the pointer a plain
// button inverts, so those three reverse their colours and nothing else in the column does. The item rows (stepRow) are a glyph Text, a title Text and, for every step, a tail Text wherever the room keeps a character of it,
// side by side, with no address, press or hover: no pane shows one Claude item alone, so a row offers nothing to press. Text and button alike wrap their text rather than cutting it, so
// each is handed its text cut already. The heading is the default one with no `name`, cut as columnHeader cuts it; a name the agent stated is the heading's cuttable part, which gives way first (nameFirstHeader).
// `stamp`: the text of the stamp's line, drawn dim under the header, or null for no line. The text is the whole of a live text (stamp.ts) that fits the layout width, or there is no line (columnStamp), so the
// column holds no cut stamp; the line is one of the column's top lines, which the queued rows' room counts (claudeRows, columnTop).
export const claudeColumn = (t: Table, h: Handlers, todo: readonly TodoItem[], width: ListWidth, height: number, name = '', stamp: string | null = null): RenderElement => {
  const counts = bandCountsText(todo)
  const header = name === '' ? columnHeader(HEADING, counts, width.layout) : nameFirstHeader(name, HEADING_TAIL, counts, width.layout)
  const hasPress = header.counts !== ''
  const button = (key: string, label: string, isDim: boolean): RenderElement => t.Button({ key, plain: true, ...(isDim ? { dimColor: true } : {}), label, onPress: () => h.backlog() })
  return t.Box({
    flexDirection: 'column',
    width: width.box,
    ...(marginOf(width) > 0 ? { paddingLeft: marginOf(width) } : {}),
    children: [
      t.Box({ children: [t.Text({ children: [header.heading] }), ...(hasPress ? [button('claude-header', header.counts, false)] : [])] }),
      ...(stamp === null ? [] : [stampLine(t, h, 'claude-stamp', stamp)]),
      ...claudeRows(todo, height, hasPress, stamp !== null).map(row =>
        row.kind === 'item'
          ? stepRow(t, row.item, width.layout)
          : t.Box({ children: [button('claude-queued', cutToColumns(`+${row.count} queued`, width.layout), true)] }),
      ),
    ],
  })
}

// The header's two cells: the chip, the line that asks for the person's attention (filled `warning` while the agent is stuck on an open blocking
// item, `permission` otherwise), and the count after it in plain text: the open items, and the sent ones by their own count (`counts`, which the stamp follows).
const headerTexts = (store: Store): { chip: string; counts: string } => {
  const pending = store.items.filter(it => it.state === 'done-pending').length
  return { chip: ` ${chipText(store.term)} `, counts: ` ${store.items.filter(it => it.state === 'open').length} open${pending > 0 ? `, ${pending} sent` : ''}` }
}

// The one rule for whether a stamp's text is drawn whole: its display columns against the room it is given. A stamp is drawn whole or not at all, so no stale part of an age (` … updated 3m a`)
// stays on screen with no redraw behind it.
export const stampFits = (text: string, room: number): boolean => displayColumns(text) <= room

// The header of a list that is not squeezed and holds its chip: the chip, then the count, which wraps word by word in the columns the chip leaves (headerLines).
type Fill = 'warning' | 'permission'
const plainHeader = (t: Table, chip: string, count: string, fill: Fill): RenderElement =>
  t.Box({
    children: [
      t.Box({ flexShrink: 0, children: [t.Text({ bold: true, color: 'inverseText', backgroundColor: fill, children: [chip] })] }),
      t.Text({ children: [count] }),
    ],
  })

// The stacked header, of a squeezed list or one narrower than its chip (isChipShort): the chip on a line of its own and the count under it, which the fold gives up when it has no line for it (`lines` 1). Each line is set to
// cut at its end at the list's layout width, so neither wraps into a line the fold has not counted.
const squeezedHeader = (t: Table, chip: string, count: string, fill: Fill, lines: number): RenderElement =>
  t.Box({
    flexDirection: 'column',
    children: [
      t.Box({ children: [t.Text({ bold: true, color: 'inverseText', backgroundColor: fill, wrap: 'truncate-end', children: [chip] })] }),
      ...(lines > 1 ? [t.Box({ children: [t.Text({ wrap: 'truncate-end', children: [count] })] })] : []),
    ],
  })

// The Claude column's stamp line: the live text (stamp.ts) of the Claude list's stamp, with the stamp, where the column is drawn and the whole text fits its layout width; else none, and the column's fold
// count then counts none. The column is never narrower than its floor of 32 columns but alone in a band of fewer, where it is the band's width and a text may not fit: the line is then left out, as
// every stamp is drawn whole or not at all.
type ColumnStamp = { stamp: number; text: string }
const columnStamp = (view: View, claude: ListWidth | null): ColumnStamp | null => {
  const stamp = view.claude?.stamp
  if (stamp === undefined || claude === null) return null
  const text = liveStamp(stamp, view.now)
  return stampFits(text, claude.layout) ? { stamp, text } : null
}

// What the human list's header and rows are, from the store and the view alone: the widths, the header's chip and count text, its lines (`top`) and the rows under it, the stamp the header
// draws, if it draws one (`stamp`: the stamp itself, null where there is none or it is left out), and the Claude column's stamp line (`column`, columnStamp). The band draws from this, and so does
// `drawnStamps`, so what the band asks the refresh for is what it drew.
// A stamp follows the counts after a ` · ` and is drawn whole or not at all (stampFits). A plain header wraps its count over as many lines as it needs, so it draws the stamp whole and the
// fold counts the lines the longer text takes. A stacked header (a squeezed list, or one narrower than its chip) draws it on the count's line only when the fold leaves it that line (`top` 2) and the
// whole text fits the list's layout width, where the count would otherwise be cut; else the line holds the counts alone. A band with no human list (a Claude column alone) draws no header.
type HeaderPlan = {
  widths: BandWidths
  fit: number | null
  chip: string
  count: string
  stamp: number | null
  column: ColumnStamp | null
  squeezed: boolean
  stacked: boolean
  top: number
  rows: BandRow[]
}
const headerPlan = (store: Store, view: View): HeaderPlan => {
  const todo = view.claude?.items ?? []
  const widths: BandWidths = view.claude === undefined ? { human: null, claude: null } : bandWidths(view.claude.columns, store.items.length, todo, view.claude.isDocked)
  // The columns the human rows are laid out in; null for a band with no width to lay them out in, which draws them whole.
  const fit = widths.human === null ? null : widths.human.layout
  const column = columnStamp(view, widths.claude)
  // The column's fold count (its top lines, every in-flight row and its queued line) can make the band taller than `maxRows` beside the human list.
  const columnLines = widths.human !== null && widths.claude !== null ? foldCount(todo, column !== null) : 0
  const { chip, counts } = headerTexts(store)
  const squeezed = isSqueezed(widths)
  const stacked = squeezed || isChipShort(widths, chip)
  const room = humanFoldRows(view.maxRows, columnLines)
  const hasHeader = widths.claude === null || widths.human !== null
  const stamp = hasHeader && store.stamp !== undefined ? store.stamp : null
  const bare = `${counts} `
  const stamped = stamp === null ? null : `${counts} · ${liveStamp(stamp, view.now)} `
  const plan = { widths, fit, chip, column, squeezed, stacked }
  if (!stacked) {
    // The header's lines, and the rows that fit under it: the lines its count wraps to.
    const count = stamped ?? bare
    const top = fit === null ? 1 : headerLines(chip, count, fit)
    return { ...plan, count, stamp, top, rows: bandRows(store.items, Math.max(0, room - top)) }
  }
  // A list with the stacked header folds the header and the rows together.
  const { top, rows } = squeezedFold(store.items, room)
  const whole = stamped !== null && top > 1 && fit !== null && stampFits(stamped, fit) ? stamped : null
  return { ...plan, count: whole ?? bare, stamp: whole === null ? null : stamp, top, rows }
}

// The next time the text of each stamp the band draws whole changes (stamp.ts), for the band's hook to ask the refresh for: the human list's stamp, then the Claude column's. None for a stamp that is
// not drawn or that never changes again.
export const drawnStamps = (store: Store, view: View): number[] => {
  const { stamp, column } = headerPlan(store, view)
  return [stamp, column?.stamp ?? null].flatMap(at => {
    const change = at === null ? null : stampChange(at, view.now)
    return change === null ? [] : [change]
  })
}

// The band above the prompt: a header with the count, then the rows that fit. When items are folded, the summary row is the way into
// the pane for them. The pane is also opened by a title, and closed by its own close or a press on the item it shows. On a band wide
// enough, and with a Claude list to show, the Claude column is drawn beside the human list at the band's right edge (layout.ts). The human list's
// rows are laid out and cut in its layout width, each one line, so the fold counts a line a row and the header's lines; the Claude column fills down to the same count, but is never
// fewer lines than its fold count (layout.ts).
// A squeezed human list (isSqueezed) and one narrower than its chip (isChipShort) have the two-line header of squeezedHeader, which squeezedFold counts; a squeezed list's rows start the ladder at its last stage.
export const band = (t: Table, h: Handlers, store: Store, view: View): RenderElement => {
  const open = store.items.filter(it => it.state === 'open')
  const todo = view.claude?.items ?? []
  const { widths, fit, chip, count, column, squeezed, stacked, top, rows } = headerPlan(store, view)
  const fill = open.some(it => it.blocking) ? 'warning' : 'permission'
  const header = stacked ? squeezedHeader(t, chip, count, fill, top) : plainHeader(t, chip, count, fill)
  const body = rows.map(row => (row.kind === 'item' ? itemRow(t, h, row.item, view, fit, squeezed) : summaryRow(t, h, row, fit)))
  if (view.claude === undefined || widths.claude === null) return t.Box({ flexDirection: 'column', children: [header, ...body] })
  // Two boxes at the band's width, the Claude column last: alone it is as wide as its rows need and stays at the band's right edge, with nothing drawn to its left.
  const humanList =
    widths.human === null
      ? []
      : [
          t.Box({
            flexDirection: 'column',
            width: widths.human.box,
            ...(marginOf(widths.human) > 0 ? { paddingRight: marginOf(widths.human) } : {}),
            children: [header, ...body],
          }),
        ]
  return t.Box({
    flexDirection: 'row',
    justifyContent: 'flex-end',
    width: view.claude.columns,
    children: [...humanList, claudeColumn(t, h, todo, widths.claude, widths.human === null ? 0 : top + rows.length, view.claude.name, column?.text ?? null)],
  })
}

// The rows of a text: one a line.
const lines = (text: string): number => text.split('\n').length

// A Markdown text's rows: one a line, and one more for each heading, which the surface sets off with a blank row. Measured live at 100
// columns: a 25-line brief with a `# Brief` heading drew 26 rows. Wrapped lines are not counted (no width here).
const markdownRows = (text: string): number => lines(text) + text.split('\n').filter(line => /^#{1,6}\s/.test(line)).length

// A brief's rows as briefOf draws it: each prose part is Markdown with its tables as lists, and each code block is its lines (code has no
// heading rows) with the row of its copy button under it.
const briefRows = (markdown: string): number =>
  briefParts(markdown).reduce((rows, part) => rows + (part.kind === 'prose' ? markdownRows(tablesAsLists(part.text)) : lines(part.text) + 1), 0)

// The last four turns of a thread are drawn whole, and each older one as one dim line (threadOf).
const WHOLE_TURNS = 4
const isFolded = (turns: Turn[], k: number): boolean => k < turns.length - WHOLE_TURNS

// A whole human turn is its label and words in one text; a whole agent turn is its label row and its words drawn as a brief.
const wholeRows = (turn: Turn): number => (turn.speaker === 'human' ? lines(turn.words) : 1 + briefRows(turn.words))
const threadRows = (turns: Turn[]): number => turns.reduce((rows, turn, k) => rows + (isFolded(turns, k) ? 1 : wholeRows(turn)), 0)

// The turns the pane draws for an item: its exchange (turnsOf), but for the armed drawing, which tells the answer by its control (a reply's by its row, replyRow) and so draws no turn for it, the thread
// alone: an unchanged window has taken no turn of the agent's.
const paneTurns = (item: Item, armed: boolean): Turn[] => (armed ? item.thread : turnsOf(item))

// The controls as doneControl draws them in the pane: one row for each answer a decision offers while it is open or armed, else one row.
const controlRows = (item: Item, armed: boolean): number => ((item.state === 'open' || armed) && item.options.length > 0 ? item.options.length : 1)

// The rows the pane asks for, as it draws them: the header (a row for each line of its title), the note, the brief, the thread, the controls,
// and the reply field's row while the item is open, which the undo button has while it is drawn armed (a reply's send now, undo button and text have it in one row). For text that does not wrap, the request equals the drawn rows: a line that soft-wraps is
// asked as one row, and the pane scrolls. The engine grants what the layout spares, so this is a request. The armed drawing keeps every row the open item had, so it asks for the same rows.
export const paneRows = (shown: Item | undefined): number => {
  if (shown === undefined) return 1
  const armed = drawsArmed(shown, true, false)
  return (
    lines(shown.title) +
    (shown.note === null ? 0 : lines(shown.note)) +
    (hasBrief(shown) ? briefRows(shown.detail) : 0) +
    threadRows(paneTurns(shown, armed)) +
    controlRows(shown, armed) +
    (shown.state === 'open' || armed ? 1 : 0)
  )
}

// The pane: the shown item alone, its header, its note, its whole detail (markdown, a decision brief is written in it), its thread, and last
// its controls. No other item is drawn, so a removal moves no button under the pointer; the pane moves to the next item when its item is
// removed or its answer is sent, and closes when none is left (pane.ts). A tall pane scrolls by the person's keys once it has the keyboard.
export const pane = (t: Table, h: Handlers, store: Store, view: View): RenderElement => {
  const shown = selectedItem(store.items, view.selected ?? null)
  if (shown !== undefined) return paneDetail(t, h, shown, view)
  // An empty list has nothing to show. A pane whose selected item has just been removed draws nothing until the tool call moves it on.
  return store.items.length === 0 ? t.Text({ dimColor: true, children: ['Nothing to do for you.'] }) : t.Box({ children: [] })
}

// The rows the backlog asks for: its header line, its stamp's row and one for each item. The stamp's row is asked for whether the list is stamped or not (an unstamped list leaves it blank,
// backlogPane), so the request is the same for a list with and without a stamp, and the pane's records of what it asked (pane.ts) hold no stamp.
export const backlogRows = (todo: readonly TodoItem[]): number => 2 + todo.length

// One backlog item's row: its glyph in a box that does not shrink, then its whole title as one text set to cut at its end, in a box that shrinks, then its ETA tail, dim, in a box that
// does not. The three take their state's style (STEP_STYLE). The title and the tail come from stepTexts, the tail cut beforehand to the room `body` leaves beside the head's minimum and
// left out when that room keeps none of the ETA, so the tail never outgrows the body: the engine cuts the title, by the measure it draws by, in the room the glyph and the tail leave,
// and the row stays one line.
const backlogItem = (t: Table, item: TodoItem, body: number): RenderElement => {
  const { title, tail } = stepTexts(item, body)
  return t.Box({
    children: [
      t.Box({ flexShrink: 0, children: [stepGlyph(t, item)] }),
      t.Box({ flexShrink: 1, children: [t.Text({ ...STEP_STYLE[item.state].title, wrap: 'truncate-end', children: [title] })] }),
      ...(tail === '' ? [] : [t.Box({ flexShrink: 0, children: [t.Text({ ...STEP_STYLE[item.state].tail, children: [tail] })] })]),
    ],
  })
}

// The backlog's header line: the heading and the counts in the long form. The default heading's line is left whole for the engine to cut at its end; a name the agent stated is cut
// first here, at the body's width, as the column cuts it (nameFirstHeader), so the counts are the last of the line to go. The pane has no press in its header, so the two parts are one line.
const backlogHeader = (todo: readonly TodoItem[], body: number, name: string): string => {
  const counts = countsText(todo)
  if (name === '') return `${HEADING} ${counts}`
  const header = nameFirstHeader(name, HEADING_TAIL, counts, body)
  return `${header.heading}${header.counts}`
}

// The backlog's stamp row: the live text (stamp.ts) of the Claude list's stamp, at the time `stamped.now`, when the list has a stamp and the whole text fits the pane's `body` columns; else none, which
// leaves the row blank, so no part of a text is drawn. The pane's draw and the redraw asked for it (backlogStamps) both read this, so a text is on screen only where its redraw is asked for. This is
// the band's rule (stampFits), for the pane's width.
type Stamped = { stamp: number; now: number }
const backlogStamp = (stamped: Stamped | undefined, body: number): string | null => {
  if (stamped === undefined) return null
  const text = liveStamp(stamped.stamp, stamped.now)
  return stampFits(text, body) ? text : null
}

// The next time the backlog's stamp row changes its text (stamp.ts), for the pane's hook to ask the refresh for, as the band's hook does with `drawnStamps`: none for a row that draws no stamp, or one
// that never changes again.
export const backlogStamps = (stamped: Stamped | undefined, body: number): number[] => {
  const change = stamped === undefined || backlogStamp(stamped, body) === null ? null : stampChange(stamped.stamp, stamped.now)
  return change === null ? [] : [change]
}

// The backlog: the whole Claude list, read-only, in the pane that shows a human item otherwise. A header line with the counts in the long form (backlogHeader), then the stamp's row (backlogStamp: the live
// text as a dim button that asks the agent whether the list is current (stampLine), or a blank row), then the in-flight items and the queued ones, each in the agent's written order and each one row (backlogItem) in a
// `body`-column pane. The header is set to cut at its end and the engine cuts it, at the body's edge by the measure it draws by, so it does not wrap; the stamp is drawn whole or not at all, so its button has nothing to cut.
// The stamp's button is the one press the pane has, and it changes nothing in either list: the human never changes this one. `stamped`: the list's stamp and the time now, where it has a stamp.
export const backlogPane = (t: Table, h: Handlers, todo: readonly TodoItem[], body: number, name = '', stamped?: Stamped): RenderElement => {
  const stamp = backlogStamp(stamped, body)
  return t.Box({
    flexDirection: 'column',
    children: [
      t.Text({ wrap: 'truncate-end', children: [backlogHeader(todo, body, name)] }),
      stamp === null ? t.Box({ height: 1 }) : stampLine(t, h, 'backlog-stamp', stamp),
      ...inDisplayOrder(todo).map(item => backlogItem(t, item, body)),
    ],
  })
}

// The reply field under an open item's controls: one line, Enter sends the text trimmed, and a blank one is nothing. Not drawn where the
// surface's table has no Input, nor for an item whose press is in its window or sent.
const replyField = (t: Table, h: Handlers, item: Item): RenderElement | null =>
  t.Input === undefined || item.state !== 'open'
    ? null
    : t.Input({
        key: `reply-${item.id}`,
        placeholder: 'Reply…',
        submitLabel: 'send',
        onSubmit: value => {
          const text = replyText(value)
          if (text !== null) h.reply(item.id, text)
        },
      })

// Markdown drawn as a brief is: cut at its fenced code blocks, each followed by a copy button that puts exactly its lines on the clipboard,
// with nothing the screen draws around them. A text without code is one markdown element, as before. `id` names its elements, so each is
// unique in the pane.
const briefOf = (t: Table, h: Handlers, id: string, markdown: string): RenderElement[] =>
  briefParts(markdown).flatMap((part, k) =>
    part.kind === 'prose'
      ? [t.Markdown({ key: `detail-${id}-${k}`, text: tablesAsLists(part.text) })]
      : [
          t.Markdown({ key: `detail-${id}-${k}`, text: part.text }),
          t.Button({ key: `copy-${id}-${k}`, plain: true, label: '[copy]', onPress: press => h.copy(part.body, press.surface) }),
        ],
  )

// One turn's drawing: an older turn is one dim line cut at the pane's width; a whole human turn is its label and words; a whole agent turn is
// its label and its words drawn as a brief.
const turnBody = (t: Table, h: Handlers, id: string, turn: Turn, folded: boolean): RenderElement[] => {
  if (folded) return [t.Text({ dimColor: true, wrap: 'truncate-end', children: [`${labelOf(turn)}: ${oneLine(turn.words)}`] })]
  if (turn.speaker === 'human') return [t.Text({ wrap: 'wrap', children: [`${labelOf(turn)}: ${turn.words}`] })]
  return [t.Text({ children: [`${labelOf(turn)}:`] }), ...briefOf(t, h, id, turn.words)]
}

// The thread as the pane draws it: each turn a keyed row, the last four whole and each older one as one dim line, so every turn stays listed and
// the reply field stays near the newest. `turns`: the turns to draw (paneTurns). The answer, while its undo window runs or once sent and awaiting the agent, is the newest human turn (turnsOf),
// but for the armed drawing, which draws none for it.
const threadOf = (t: Table, h: Handlers, item: Item, turns: Turn[]): RenderElement[] =>
  turns.map((turn, k) => {
    const id = `turn-${item.id}-${k}`
    return t.Box({ key: id, flexDirection: 'column', children: turnBody(t, h, id, turn, isFolded(turns, k)) })
  })

// The word the header gives the state of an item whose press is drawn armed, in place of its stored one (`done-waiting`): as long as `open`, so the header wraps to the rows it had while the item
// was open, whatever the width.
const ARMED_STATE = 'done'

// A typed reply's window in the row the reply field had, which the pane draws one row of whatever the reply's length: send now, the undo button after a space, and the reply's text. Send now is the
// pressed button of an armed control (pressedButton), under its own key, and its label is the one green bold text the button holds. The two buttons sit in boxes that do not shrink, so they are
// whole beside any text; the text, the only trace on screen of what send now sends (the field is gone, and the armed drawing tells no turn for the reply), is one green bold text set to cut at its end, in
// the one box that shrinks, so the engine cuts it in the room the buttons leave. The tree carries it whole.
const SEND_NOW = '[send now]'
const replyRow = (t: Table, h: Handlers, item: Item & { pressedAt: number }, view: View): RenderElement =>
  t.Box({
    children: [
      t.Box({ flexShrink: 0, children: [pressedButton(t, h, item.id, `send-${item.id}`, SEND_NOW, 'truncate-end')] }),
      t.Box({ flexShrink: 0, children: [t.Text({ children: [' '] }), undoButton(t, h, item, view)] }),
      t.Box({ flexShrink: 1, children: [t.Text({ ...CHECK, bold: true, wrap: 'truncate-end', children: [` ${repliedText(item)}`] })] }),
    ],
  })

const paneDetail = (t: Table, h: Handlers, item: Item, view: View): RenderElement => {
  const armed = drawsArmed(item, true, false)
  const control = doneControl(t, h, item, view, true)
  // The reply field's row is the undo button's while the press is drawn armed, and a reply's send now and undo button, which leaves the item's other rows where the open item had them.
  const field = armed && isPressed(item) ? (item.replied ? replyRow(t, h, item, view) : undoButton(t, h, item, view)) : replyField(t, h, item)
  return t.Box({
    key: `pane-${item.id}`,
    // No frame of its own: the pane draws one already, and a second one inside it added two rows and a second column of border
    // characters on screen. Copying a few lines whole is the copy button's (briefOf).
    flexDirection: 'column',
    children: [
      t.Text({ bold: item.blocking, wrap: 'wrap', children: [`#${item.id} ${item.blocking ? 'blocking' : 'non-blocking'}, ${armed ? ARMED_STATE : item.state}: ${item.title}`] }),
      ...(item.note === null ? [] : [t.Text({ dimColor: true, wrap: 'wrap', children: [`note: ${item.note}`] })]),
      ...(hasBrief(item) ? briefOf(t, h, String(item.id), item.detail) : []),
      // The thread and the controls come after the brief, at the bottom of the item, where people look for them: the newest turn sits above
      // the controls and the reply field. The pane is focused and scrolls, so a long brief is scrolled past to reach them.
      ...threadOf(t, h, item, paneTurns(item, armed)),
      ...(control === null ? [] : [control]),
      ...(field === null ? [] : [field]),
    ],
  })
}
