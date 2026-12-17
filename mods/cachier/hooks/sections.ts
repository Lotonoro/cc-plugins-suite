// The sections `/cachier status` answers with: Cache, Keepalive, This session, Advice and Settings, opened on the main screen by Fullscreen. A pure builder: the command gathers the figures
// and sentences into a snapshot, and this turns them into sections, laid out unwrapped with its size for the pane and wrapped at 48 columns for the status answer. It
// takes no engine handle, so it is tested without one. It knows no state's words: the Keepalive part brings its state as a string beside the
// tone to draw it in, and the other parts bring finished lines, the This session fallback included, each as plain text or as the pieces to draw in tones.
// It imports the pie's tone and piece types, and the constructor of a labelled line, which forms each Settings row's label, and nothing else.
import { labelled, type Run, type Tone } from './countdown'

// The width a line is wrapped at, counting its indent.
export const WRAP = 48

// A setting the status answer names: its value, where the value came from when that is knowable, and what changes it.
export type Setting = { name: string; value: string; source: string | null; change: string }

// A line of a section: plain text, or the pieces of its text, each drawn in a tone in the pane. The producer of a line gives the pieces, and decides
// whether the line exists; a line given as plain text carries no pieces and is drawn as it reads.
export type Line = string | Run[]

// A part that carries a state, written beside its title in its tone, and its lines.
export type Stated = { state: string; tone: Tone; lines: Line[] }

// The figures and sentences of each section; a section with none is absent, unless it carries a state. Settings are kept as values, so their
// lines are formed here. `fullscreen` is filled by the status command's gather alone, on the main screen, so the pane's snapshot never has it.
export type Snapshot = {
  fullscreen?: Stated
  cache: Line[]
  keepalive: Stated
  session: Line[]
  advice: Line[]
  settings: Setting[]
}

// A section's state is written on its heading beside the title, in its tone, so the two are one value: a section with no state has no tone. A
// section that carries a state is never left out. `tone` is the tone the status answer draws the section's heading and first line in, whole: the
// Fullscreen section's alone, so it stands out; every other row of the answer is drawn as its text reads.
export type Section = { title: 'Fullscreen' | 'Cache' | 'Keepalive' | 'This session' | 'Advice' | 'Settings'; state: Run | null; lines: Line[]; tone?: Tone }

// One row of the status answer's 48-column layout. A section's heading row carries the heading mark, so a drawing bolds it without reading its
// text; no other row is marked. Each row's indent is in its text, and `wrapped` is the field only this layout's rows have, so a pane row is
// not accepted where an answer row is expected. A row the answer draws in a tone carries its whole text as its one run; the others carry none.
export type AnswerRow = { text: string; heading?: boolean; wrapped: true; runs?: Run[] }

// One row of the pane's layout: a heading, a line (a whole sentence or figure, which the drawing indents) or a blank between sections. The
// row states its kind, so a drawing reads no text to tell them apart, and carries no indent. `kind` is the field only this layout's rows
// have, so an answer row is not accepted where a pane row is expected. A row whose pieces are drawn in tones carries them as `runs`, so a
// drawing reads no text to find them either; the others carry none and are drawn as their text.
export type PaneRow = { kind: 'heading' | 'line' | 'blank'; text: string; runs?: Run[] }

// The rows and columns the pane asks for.
export type PaneSize = { rows: number; columns: number }

// A setting as a line: its name and colon as the dim label, then its value, its source in brackets when there is one, and its change.
const settingLine = (s: Setting): Line => labelled(`${s.name}:`, ` ${s.value}${s.source === null ? '' : ` (${s.source})`} · ${s.change}`)

// The Fullscreen section, its heading and first line drawn in its state's tone in the answer.
const fullscreenOf = (part: Stated): Section => ({ title: 'Fullscreen', state: { text: part.state, tone: part.tone }, lines: part.lines, tone: part.tone })

// The sections, in order, each with its lines. A section with no line and no state is left out.
export const sectionsOf = (snap: Snapshot): Section[] =>
  [
    ...(snap.fullscreen === undefined ? [] : [fullscreenOf(snap.fullscreen)]),
    { title: 'Cache' as const, state: null, lines: snap.cache },
    { title: 'Keepalive' as const, state: { text: snap.keepalive.state, tone: snap.keepalive.tone }, lines: snap.keepalive.lines },
    { title: 'This session' as const, state: null, lines: snap.session },
    { title: 'Advice' as const, state: null, lines: snap.advice },
    { title: 'Settings' as const, state: null, lines: snap.settings.map(settingLine) },
  ].filter((section) => section.state !== null || section.lines.length > 0)

// The space a sentence joins the words of an unbreakable span with, such as a command: the wrap keeps the span on one row and prints each
// as a plain space, so the answer's text carries none.
export const SPAN_SPACE = '\u00a0'

// A command or a setup token is one span: the wrap keeps it whole on a row, and the answer and the pane print each space in it as a plain one.
export const spanOf = (text: string): string => text.split(' ').join(SPAN_SPACE)

// A text as the answer and the pane print it: each mark of a span a plain space.
const plainSpaces = (text: string): string => text.split(SPAN_SPACE).join(' ')

// A sentence wrapped at the width: the first line indented two, each continuation four, no word broken and no span broken.
export const wrapLine = (text: string, width = WRAP, first = '  ', rest = '    '): string[] => {
  const lines: string[] = []
  let line = first
  for (const span of text.split(' ')) {
    const word = plainSpaces(span)
    const empty = line.trim() === ''
    if (!empty && line.length + 1 + word.length > width) {
      lines.push(line)
      line = `${rest}${word}`
    } else {
      line = empty ? `${line}${word}` : `${line} ${word}`
    }
  }
  lines.push(line)
  return lines
}

// A heading's pieces: the title, with the two-space gap before a state untoned, then the state in its tone. The heading's text is these joined,
// so the text and the pieces cannot disagree.
const headingRunsOf = (section: Section): Run[] =>
  section.state === null ? [{ text: section.title, tone: 'quiet' }] : [{ text: `${section.title}  `, tone: 'quiet' }, section.state]

const headingOf = (section: Section): string => headingRunsOf(section).map((run) => run.text).join('')

// A line's text, in one place: itself, or its pieces joined. It keeps the marks of its spans, which the wrap reads so a span stays whole. The producers' tests
// read a labelled line through it.
export const plainOf = (line: Line): string => (typeof line === 'string' ? line : line.map((run) => run.text).join(''))

// An answer row of a text, drawn whole in the tone when one is given.
const answerRow = (text: string, tone: Tone | undefined): AnswerRow => ({ text, wrapped: true, ...(tone === undefined ? {} : { runs: [{ text, tone }] }) })

// The sections as the status answer's rows: each section's heading row, its lines wrapped beneath it, and one blank row between sections. A
// section's tone takes its heading row and the rows of its first line.
const answerRowsOf = (sections: Section[]): AnswerRow[] =>
  sections.flatMap((section, i) => [
    ...(i === 0 ? [] : [answerRow('', undefined)]),
    { ...answerRow(headingOf(section), section.tone), heading: true },
    ...section.lines.flatMap((line, j) => wrapLine(plainOf(line)).map((text) => answerRow(text, j === 0 ? section.tone : undefined))),
  ])

// The answer as rows.
export const layoutOf = (snap: Snapshot): AnswerRow[] => answerRowsOf(sectionsOf(snap))

// The answer's rows read back from its text, as the command output row carries it, which holds the text alone: where the text opens with the
// Fullscreen section's rows, those rows with their runs, then each other row as it reads. Null where it does not, so the engine draws the text.
export const tonedRowsOf = (text: string, fullscreen: Stated): AnswerRow[] | null => {
  const lead = answerRowsOf([fullscreenOf(fullscreen)])
  const texts = text.split('\n')
  if (lead.some((row, i) => texts[i] !== row.text)) return null
  return [...lead, ...texts.slice(lead.length).map((row) => answerRow(row, undefined))]
}

// The pane's rows: a heading per section, each line whole with its spans printed as plain spaces, and one blank row between sections; and the
// size the pane asks for, the count and longest row of the same sections wrapped at `WRAP`, so it depends on the content alone. A heading that
// carries a state, and a line given as pieces, also carry their pieces as runs, which the text of the answer and the size do not read.
export const paneLayoutOf = (snap: Snapshot): { rows: PaneRow[]; size: PaneSize } => {
  const sections = sectionsOf(snap)
  const rows = sections.flatMap((section, i): PaneRow[] => [
    ...(i === 0 ? [] : [{ kind: 'blank' as const, text: '' }]),
    { kind: 'heading' as const, text: headingOf(section), ...(section.state === null ? {} : { runs: headingRunsOf(section) }) },
    ...section.lines.map((line): PaneRow => ({
      kind: 'line',
      text: plainSpaces(plainOf(line)),
      ...(typeof line === 'string' ? {} : { runs: line.map((run) => ({ ...run, text: plainSpaces(run.text) })) }),
    })),
  ])
  const wrapped = answerRowsOf(sections)
  return { rows, size: { rows: wrapped.length, columns: Math.max(0, ...wrapped.map((row) => row.text.length)) } }
}

// The answer: the rows of the layout, joined.
export const answerOf = (snap: Snapshot): string => layoutOf(snap).map((row) => row.text).join('\n')
