import type { Conversation, GapLine, TurnRecord } from '../types/index'
import { QUIET } from './notes'
import { hasHandBackFrame } from './reviewer'

// One tool call of the worker's loops as the turn record shows it: the input and the result are clipped, so a record stays small whatever the call did.

const INPUT_CHARS = 300
const RESULT_CHARS = 500

// How many edited paths a brief lists; any more are counted, not named.
export const EDITED_PATHS_CAP = 20

// How many ship entries a brief names; any more are counted, not named.
export const SHIP_ENTRIES_CAP = 20

// How many characters a gap line keeps, the cut mark included, and how many gap lines a brief lists from the record it covers and the list kept across records holds: the newest.
export const GAP_LINE_CHARS = 200
export const GAP_LINES_CAP = 10

// The input key that holds the path each edit tool writes (the engine's typed tool inputs: claude-code-tools/index.d.ts).
const EDIT_PATH_KEYS: ReadonlyMap<string, string> = new Map([
  ['Edit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
])

// The marker that states how many characters a clip cut, after the kept text.
export const cutMark = (cut: number): string => ` …+${cut} characters`

// The marks `markedWindow` puts on a side that cut something, as `readWindow` takes them off; the group is the count.
const BEFORE_MARK = /^…\+(\d+) characters before /
const AFTER_MARK = / …\+(\d+) characters after$/

// A window of a longer text with the characters cut on each side counted, a side named by its word so that a count before the window and one after it are not read for each other. A side that cut nothing carries no mark, unless the text would then read back as another window, because the window's own words start or end as a mark does: both sides then carry theirs, a count of 0 for a side that cut nothing, so that the window's own words are never taken for a mark.
export const markedWindow = (before: number, window: string, after: number): string => {
  const marked = (both: boolean): string => `${both || before > 0 ? `…+${before} characters before ` : ''}${window}${both || after > 0 ? ` …+${after} characters after` : ''}`
  const plain = marked(false)
  return windowOf(plain) === window ? plain : marked(true)
}

// The window a `markedWindow` text holds, its side marks taken off, with the counts of the characters cut before and after it that they state; a side with no mark cut nothing.
export const readWindow = (text: string): { before: number; window: string; after: number } => {
  const lead = BEFORE_MARK.exec(text)
  const rest = lead === null ? text : text.slice(lead[0].length)
  const tail = AFTER_MARK.exec(rest)
  return { before: Number(lead?.[1] ?? 0), window: tail === null ? rest : rest.slice(0, tail.index), after: Number(tail?.[1] ?? 0) }
}

// The window a `markedWindow` text holds, its side marks taken off, so one window cut at different counts reads as one.
export const windowOf = (text: string): string => readWindow(text).window

// The mod's one clipping rule: the first `max` characters, then the count cut; an uncut text carries no marker. Code points, so a cut never splits a surrogate pair.
export const clip = (text: string, max: number): string => {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}${cutMark(chars.length - max)}`
}

// `text` in at most `max` characters, the cut mark included: the kept text gives up the room the mark takes, sized for the longest count it could state.
const fitted = (text: string, max: number): string => {
  const length = Array.from(text).length
  return length <= max ? text : clip(text, max - cutMark(length).length)
}

// `agent` is the subagent's label, already spelled (its id, and its type and name where known); absent for the main loop.
export type ToolRecord = { tool: string; input: unknown; agent?: string; text: string; isError: boolean }

// What a Bash call that ships carries ahead of its clipped input, and the commands that ship, named for the brief.
const SHIP_MARK = 'SHIP'
const SHIP_NAMES = 'gh pr merge, git push or git merge'
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

// The words that may open a command ahead of the one it runs: a group, a negation, a keyword of a compound command, or a prefix that runs the rest.
const COMMAND_PREFIXES: ReadonlySet<string> = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'command', 'builtin', 'exec', 'env', 'nohup', 'sudo'])
// The options of git, and of gh, that come before the subcommand and take the next word as their value when written without `=`.
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'])
const GH_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-R', '--repo'])
// The options that make a `git push` only report what it would push.
const PUSH_TRIALS: ReadonlySet<string> = new Set(['--dry-run', '-n'])
// The options that make a `git merge` give up the merge in progress rather than make one.
const MERGE_STOPS: ReadonlySet<string> = new Set(['--abort', '--quit'])
// The options that make git or gh print a command's usage rather than run it.
const HELP_OPTIONS: ReadonlySet<string> = new Set(['--help', '-h'])

// A here-document's delimiter, the quotes and backslashes the shell drops dropped, and whether `<<-` strips its body's leading tabs.
type HereDoc = { delimiter: string; tabs: boolean }

// The here-document a `<<` at `at` opens: its delimiter word, read past any `-` and blanks, and the index of the delimiter's last character.
const hereDocAt = (line: string, at: number): { doc: HereDoc; end: number } => {
  let j = at + 2
  const tabs = line.charAt(j) === '-'
  if (tabs) j++
  while (line.charAt(j) === ' ' || line.charAt(j) === '\t') j++
  let delimiter = ''
  let quote: string | undefined
  for (; j < line.length; j++) {
    const ch = line.charAt(j)
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else delimiter += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/[\s;|&()<>]/.test(ch)) {
      break
    } else if (ch !== '\\') {
      delimiter += ch
    }
  }
  return { doc: { delimiter, tabs }, end: j - 1 }
}

// The index just past the bodies of `docs`, read in order from `from`, each ending at the line that is its delimiter alone; past the line's end where one never ends.
const pastHereDocs = (line: string, from: number, docs: readonly HereDoc[]): number => {
  let at = from
  for (const { delimiter, tabs } of docs) {
    while (at <= line.length) {
      const lineEnd = line.indexOf('\n', at)
      const end = lineEnd < 0 ? line.length : lineEnd
      const text = line.slice(at, end)
      at = end + 1
      if ((tabs ? text.replace(/^\t+/, '') : text) === delimiter) break
    }
  }
  return at
}

// The index of the backtick that closes the one at `at`, a backslash escaping the character after it; -1 where none does.
const closingBacktick = (line: string, at: number): number => {
  for (let j = at + 1; j < line.length; j++) {
    if (line.charAt(j) === '\\') j++
    else if (line.charAt(j) === '`') return j
  }
  return -1
}

// The commands of a shell command line, each as its words: the line is split at `&&`, `||`, `;`, `|`, `&`, `(`, `)` and line ends outside quotes, and each command at white space outside quotes, the quotes dropped. A backslash before a line end outside quotes continues the line, as the shell reads it. A `#` that opens a word outside quotes comments out the rest of its line, and a here-document's body (`<<`, `<<-`) is no command, as the shell reads them: a quote in either opens nothing. A `<<` inside `((`, an arithmetic expression, is a shift, so it opens no here-document. A command substitution, `$(…)` inside double quotes or `` `…` `` outside single ones, is read as commands of its own, so a quote in its body, as in a commit message written through `"$(cat <<'EOF' … EOF)"`, opens or closes nothing outside it.
const commandsOf = (line: string): string[][] => commandsFrom(line, 0, false).commands

// The commands of `line` from `from`, as `commandsOf` reads them. Where `nested`, the text is the body of a `$(` substitution, which the first `)` outside quotes that closes no `(` of the body ends: `end` is that `)`'s index, or the line's length where none does.
const commandsFrom = (line: string, from: number, nested: boolean): { commands: string[][]; end: number } => {
  const commands: string[][] = []
  let words: string[] = []
  let word: string | undefined
  let quote: string | undefined
  let docs: HereDoc[] = []
  // How deep the line is inside `((`, an arithmetic expression, where `<<` is a shift and opens no here-document.
  let arithmetic = 0
  // How many `(` the text has opened outside quotes and not closed.
  let depth = 0
  const add = (text: string): void => {
    word = (word ?? '') + text
  }
  const endWord = (): void => {
    if (word !== undefined) words.push(word)
    word = undefined
  }
  const endCommand = (): void => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
  }
  // The substitution at `i`, `$(` or a backtick: its commands join the line's, its text the word, and the index of its last character is returned.
  const substitution = (i: number): number => {
    if (line.charAt(i) === '`') {
      const close = closingBacktick(line, i)
      if (close < 0) {
        add('`')
        return i
      }
      commands.push(...commandsOf(line.slice(i + 1, close)))
      add(line.slice(i, close + 1))
      return close
    }
    const inner = commandsFrom(line, i + 2, true)
    commands.push(...inner.commands)
    add(line.slice(i, inner.end + 1))
    return inner.end
  }
  for (let i = from; i < line.length; i++) {
    const ch = line.charAt(i)
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else if (quote === '"' && (ch === '`' || (ch === '$' && line.charAt(i + 1) === '(' && line.charAt(i + 2) !== '('))) i = substitution(i)
      else add(ch === '\\' && quote === '"' && i + 1 < line.length ? line.charAt(++i) : ch)
    } else if (ch === '`') {
      i = substitution(i)
    } else if (ch === '"' || ch === "'") {
      quote = ch
      add('')
    } else if (ch === '\\' && i + 1 < line.length) {
      const next = line.charAt(++i)
      if (next !== '\n') add(next)
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord()
    } else if (ch === '#' && word === undefined) {
      while (i + 1 < line.length && line.charAt(i + 1) !== '\n') i++
    } else if (ch === '(' && line.charAt(i + 1) === '(') {
      endCommand()
      arithmetic++
      i++
    } else if (ch === ')' && line.charAt(i + 1) === ')' && arithmetic > 0) {
      endCommand()
      arithmetic--
      i++
    } else if (ch === '<' && line.charAt(i + 1) === '<' && line.charAt(i + 2) !== '<' && line.charAt(i - 1) !== '<' && arithmetic === 0) {
      endWord()
      const { doc, end } = hereDocAt(line, i)
      if (doc.delimiter !== '') docs = [...docs, doc]
      i = end
    } else if (ch === '\n' && docs.length > 0) {
      endCommand()
      i = pastHereDocs(line, i + 1, docs) - 1
      docs = []
    } else if (ch === ')' && nested && depth === 0) {
      endCommand()
      return { commands, end: i }
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      if (ch === '(') depth++
      else if (ch === ')' && depth > 0) depth--
      endCommand()
    } else {
      add(ch)
    }
  }
  endCommand()
  return { commands, end: line.length }
}

// The index of the first word at or after `at` that is not an option, an option in `valued` written without `=` taking the word after it.
const pastOptions = (words: readonly string[], at: number, valued: ReadonlySet<string>): number => {
  while (words[at]?.startsWith('-') === true) at += valued.has(words[at] ?? '') ? 2 : 1
  return at
}

// Whether one command's words ship: `gh pr merge`, or `git push` or `git merge`, once any options before the subcommand are passed, after any environment assignments and command prefixes (`COMMAND_PREFIXES`). A call for usage (`HELP_OPTIONS`), a `git push` that only reports (`PUSH_TRIALS`) and a `git merge` that gives up a merge (`MERGE_STOPS`) ship nothing.
const ships = (words: readonly string[]): boolean => {
  let at = words.findIndex(word => !ENV_ASSIGNMENT.test(word) && !COMMAND_PREFIXES.has(word))
  if (at < 0 || words.slice(at + 1).some(word => HELP_OPTIONS.has(word))) return false
  if (words[at] === 'gh') {
    at = pastOptions(words, at + 1, GH_VALUE_OPTIONS)
    return words[at] === 'pr' && words[at + 1] === 'merge'
  }
  if (words[at] !== 'git') return false
  at = pastOptions(words, at + 1, GIT_VALUE_OPTIONS)
  const stops = words[at] === 'push' ? PUSH_TRIALS : words[at] === 'merge' ? MERGE_STOPS : undefined
  return stops !== undefined && !words.slice(at + 1).some(word => stops.has(word))
}

// Whether a shell command ships: one of its commands is a `gh pr merge`, a `git push` or a `git merge`. Its words are read as the shell splits them, so a command that only names a ship inside quotes, as `echo "git push"` or a commit message does, ships nothing, and `git merge-base` is another command.
export const isShip = (command: string): boolean => commandsOf(command).some(ships)

// What makes a line a gap line: one of these phrases, in any case. They name a check that was refused, held back or left out, the engine's own refusal of a call (`Permission to use … has been denied`) among them; bare `denied`, `skip` or `fallback` would hit code and ordinary prose in every record, and a tally of none skipped (`0 skipped`, `0 tests skipped`, `Skipped: 0`, `skipped=0`, or padded into columns as `Skipped:     0`), which many test runners print on every run, skipped nothing.
const GAP_PHRASE = /permission denied|was denied|has been denied|not granted|by design|caveat|(?<!\b0\s+(?:tests?\s+)?)skipped(?!\s*[:=]?\s*0\b)|did not cover|didn['’]t cover|not covered|not measured/i

// The tools whose result is source text, where these words are the code's own: the edit tools, and the reads and searches of files. Their results hold no gap lines.
const SOURCE_TOOLS: ReadonlySet<string> = new Set([...EDIT_PATH_KEYS.keys(), 'Read', 'Grep', 'Glob'])

// The gap lines of a result that its clip cuts away: those the shown part, its first RESULT_CHARS characters, does not hold as gap lines, a phrase the clip cuts through included.
const cutGapLines = (text: string): string[] => {
  const chars = Array.from(text)
  if (chars.length <= RESULT_CHARS) return []
  const shown = chars.slice(0, RESULT_CHARS).join('').split('\n')
  return text.split('\n').filter((line, i) => GAP_PHRASE.test(line) && !GAP_PHRASE.test(shown[i] ?? ''))
}

// The note an entry ends in when its result clip cut gap lines away, which no reader of the entry could otherwise see: the first, trimmed and cut to GAP_LINE_CHARS, and the count of those cut beside it. `CUT_NOTE` reads it back, so the two are one format.
const cutNote = (tool: string, text: string): string => {
  const [first, ...more] = SOURCE_TOOLS.has(tool) ? [] : cutGapLines(text)
  return first === undefined ? '' : `\n[gap line held in the cut text: ${fitted(first.trim(), GAP_LINE_CHARS)}${more.length > 0 ? ` (+${more.length} more there)` : ''}]`
}

// A successful edit shows its path ahead of the clipped rest of its input, so no clip cuts the path off, and `editedLines` reads the path from that layout alone. A failed edit, or one with no usable path, shows its whole input like any other call. A Bash call that ships carries `SHIP` ahead of its input, found on the whole command before the input is clipped, so the mark travels with the entry wherever the entry goes. A result whose clip cuts gap lines away ends in a note that names the first (`cutNote`).
export const toolLine = (call: ToolRecord): string => {
  const who = call.agent === undefined ? '' : `[agent ${call.agent}] `
  const key = EDIT_PATH_KEYS.get(call.tool)
  const fields = typeof call.input === 'object' && call.input !== null ? (call.input as Record<string, unknown>) : undefined
  const path = key === undefined ? undefined : fields?.[key]
  if (key !== undefined && fields !== undefined && typeof path === 'string' && path !== '' && !call.isError) {
    const { [key]: _path, ...rest } = fields
    return `TOOL ${who}${call.tool}(${key}=${JSON.stringify(path)} ${clip(JSON.stringify(rest), INPUT_CHARS)}) -> ${clip(call.text, RESULT_CHARS)}`
  }
  const command = call.tool === 'Bash' ? fields?.['command'] : undefined
  const mark = typeof command === 'string' && isShip(command) ? `${SHIP_MARK} ` : ''
  const input = clip(JSON.stringify(call.input) ?? '', INPUT_CHARS)
  return `TOOL ${who}${call.tool}(${mark}${input}) -> ${call.isError ? 'ERROR ' : ''}${clip(call.text, RESULT_CHARS)}${cutNote(call.tool, call.text)}`
}

const EDIT_LINE = new RegExp(`^\\[\\d+\\] TOOL (?:\\[agent [^\\n]*?\\] )?(?:${[...EDIT_PATH_KEYS].map(([tool, key]) => `${tool}\\(${key}`).join('|')})=("(?:[^"\\\\\\n]|\\\\.)*") \\{`)

// The brief's line naming the paths the record edits: each path a successful Edit, Write or NotebookEdit call wrote, once, in first-edit order, at most EDITED_PATHS_CAP of them with a count of those left out. None for a record with no such call. A Bash write is not found: its paths are in shell text.
export const editedLines = (blocks: readonly string[]): string[] => {
  const paths = new Set<string>()
  for (const block of blocks) {
    const quoted = EDIT_LINE.exec(block)?.[1]
    if (quoted !== undefined) paths.add(JSON.parse(quoted) as string)
  }
  if (paths.size === 0) return []
  const left = paths.size - EDITED_PATHS_CAP
  return [`Paths the record edits, first edit first: ${[...paths].slice(0, EDITED_PATHS_CAP).map(path => JSON.stringify(path)).join(', ')}.${left > 0 ? ` ${left} more left out.` : ''}`]
}

// A gap line of a record: the number of its entry and the line, trimmed and cut to GAP_LINE_CHARS. `more` is set on the line an entry's note names as held in the cut text, and counts the gap lines cut away beside it.
export type Gap = { entry: number; line: string; more?: number }

const ENTRY_START = /^\[(\d+)\] /
const TOOL_ENTRY = /^TOOL (?:\[agent [^\n]*?\] )?([^\s(]+)\(/
const SHIP_ENTRY = new RegExp(`^\\[(\\d+)\\] TOOL (?:\\[agent [^\\n]*?\\] )?Bash\\(${SHIP_MARK} `)
// Where a result starts in a tool entry, and the note `cutNote` writes in its last line.
const ARROW = ') -> '
const CUT_NOTE = /\n\[gap line held in the cut text: ([^\n]*?)(?: \(\+(\d+) more there\))?\]$/

// The cut mark the result clip ends a cut result in, with the count of the characters it cut from there to the result's end.
const CUT_MARK_END = / …\+(\d+) characters$/

// A gap line in at most GAP_LINE_CHARS characters, the cut mark included. The last shown line of a cut result already ends in the result clip's mark: a line too long for both keeps one mark, which counts every character cut from where the line now stops to the result's end.
const fittedGap = (line: string): string => {
  const cut = CUT_MARK_END.exec(line)
  if (cut === null || Array.from(line).length <= GAP_LINE_CHARS) return fitted(line, GAP_LINE_CHARS)
  const kept = Array.from(line.slice(0, cut.index))
  const total = kept.length + Number(cut[1])
  const keep = GAP_LINE_CHARS - cutMark(total).length
  return `${kept.slice(0, keep).join('')}${cutMark(total - keep)}`
}

const gapLinesOf = (text: string): string[] => text.split('\n').filter(line => GAP_PHRASE.test(line)).map(line => fittedGap(line.trim()))

// The gap lines of one entry's body: the result of a call that does not read or edit source, and a peer's hand-back, whoever's. A result is read from the first arrow on, so an input that holds an arrow puts its rest in what is scanned; the result is never missed. The input, the agent's label, and every other entry, the worker's own words among them, are not scanned.
const gapsIn = (entry: number, body: string): Gap[] => {
  const tool = TOOL_ENTRY.exec(body)?.[1]
  if (tool !== undefined) {
    const arrow = body.indexOf(ARROW)
    if (SOURCE_TOOLS.has(tool) || arrow < 0) return []
    const result = body.slice(arrow + ARROW.length)
    const note = CUT_NOTE.exec(result)
    const seen = gapLinesOf(note === null ? result : result.slice(0, note.index)).map(line => ({ entry, line }))
    return note === null ? seen : [...seen, { entry, line: note[1] ?? '', more: note[2] === undefined ? 0 : Number(note[2]) }]
  }
  const label = promptLabel('peer')
  const hand = body.startsWith(label) ? body.slice(label.length) : undefined
  return hand !== undefined && hasHandBackFrame(hand) ? gapLinesOf(hand).map(line => ({ entry, line })) : []
}

// The gap lines of a record, in entry order, each with the number its own block carries: the lines that hold one of the phrases, in a tool result or a peer's hand-back. A gap line the result clip cut away is read from the note its entry ends in.
export const gapsOf = (blocks: readonly string[]): Gap[] =>
  blocks.flatMap(block => {
    const start = ENTRY_START.exec(block)
    return start === null ? [] : gapsIn(Number(start[1]), block.slice(start[0].length).replace(/\n\n$/, ''))
  })

// The numbers of the entries that ship, which carry the SHIP mark.
const shipEntries = (blocks: readonly string[]): number[] =>
  blocks.flatMap(block => {
    const start = SHIP_ENTRY.exec(block)
    return start === null ? [] : [Number(start[1])]
  })

// Gap lines in order with each line once, as its newest copy, so a line repeated many times takes no more of a cap than one.
const newestOnce = <T extends { line: string }>(gaps: readonly T[]): T[] => {
  const newest = new Map<string, T>()
  for (const gap of gaps) {
    newest.delete(gap.line)
    newest.set(gap.line, gap)
  }
  return [...newest.values()]
}

// The brief's section for a record that ships: the entries that ship, at most SHIP_ENTRIES_CAP of them with a count of those left out, then the instruction to judge each gap line against scan (e) of the Process audit before answering with nothing to note, then the gap lines of this record, each once (`newestOnce`), the newest GAP_LINES_CAP with their entry numbers, and the lines kept from earlier records with their review numbers. Where none was found, it says so. None for a record that ships nothing, whatever gap lines it and the list hold.
export const shipLines = (blocks: readonly string[], kept: readonly GapLine[]): string[] => {
  const entries = shipEntries(blocks)
  if (entries.length === 0) return []
  const found = newestOnce(gapsOf(blocks))
  const shown = found.slice(-GAP_LINES_CAP)
  const left = entries.length - SHIP_ENTRIES_CAP
  return [
    `Entries that ship (${SHIP_NAMES}), marked ${SHIP_MARK} in the record: ${entries.slice(0, SHIP_ENTRIES_CAP).join(', ')}.${left > 0 ? ` ${left} more left out.` : ''}`,
    found.length + kept.length === 0
      ? 'No gap line was found in this record, and none is kept from earlier ones.'
      : `Before you answer \`${QUIET}\`, judge each gap line below against scan (e) of the Process audit. The plugin found them by their words alone: dismiss one that is not a pass that measured nothing.`,
    ...(shown.length === 0 ? [] : [`Gap lines in this record, newest last${found.length > shown.length ? ` (${found.length - shown.length} earlier left out)` : ''}:`, ...shown.map(g => `- entry ${g.entry}${g.more === undefined ? '' : ', held in the cut text'}: ${g.line}${g.more === undefined || g.more === 0 ? '' : ` (+${g.more} more there)`}`)]),
    ...(kept.length === 0 ? [] : ['Gap lines kept from earlier records, newest last:', ...kept.map(g => `- review ${g.review}: ${g.line}${g.more === undefined ? '' : ` (+${g.more} more there)`}`)]),
  ]
}

// The conversation with the gap lines of a completed review's record added to the list kept for the records after it: under the review's number, with the count of those cut away beside a line its entry's note names, newest last, each line once (`newestOnce`), and the newest GAP_LINES_CAP of them. Nothing is kept while the auditor is off.
export const withGapLines = (c: Conversation, review: number, blocks: readonly string[]): Conversation => {
  const found = gapsOf(blocks)
  if (c.off || found.length === 0) return c
  const added: GapLine[] = found.map(({ line, more }) => ({ review, line, ...(more === undefined || more === 0 ? {} : { more }) }))
  return { ...c, gapLines: newestOnce([...c.gapLines, ...added]).slice(-GAP_LINES_CAP) }
}

// One entry of the turn record as a block of its own: its number, its text, then a blank line, so the next entry starts a new block.
export const entryBlock = (n: number, body: string): string => `[${n}] ${body}\n\n`

// The number an entry block carries, its leading `[n] ` or, in a list `markedLive` marked, `[n mark] `.
const NUMBER_START = /^\[(\d+)[ \]]/
const numberOf = (block: string | undefined): number => Number(NUMBER_START.exec(block ?? '')?.[1])

// The numbers of the first and last entry `blocks` holds, as `41-80`.
export const rangeOf = (blocks: readonly string[]): string => `${numberOf(blocks[0])}-${numberOf(blocks.at(-1))}`

// The number the next entry takes: one past the highest the record and the open review's slice hold. An entry keeps its number wherever it goes, so one recorded while a review is open, or while a backlog waits, comes after every entry the review and the backlog hold, and a slice that goes back to the record never meets an entry of its own number. Entries are recorded in number order, so the highest is the record's last, or the slice's where the record is empty; where both are empty the record starts again at 1.
const nextNumber = (c: Conversation): number => {
  const last = c.record.blocks.at(-1) ?? c.review?.record.at(-1)
  return last === undefined ? 1 : numberOf(last) + 1
}

// Appends one entry to the record, in the order the entries happen, under the next number (`nextNumber`); a switched-off reviewer records nothing, and neither does a turn a reviewer's task notification started.
export const withEntry = (c: Conversation, body: string): Conversation =>
  c.off || c.turnStart === 'notice' ? c : { ...c, record: { blocks: [...c.record.blocks, entryBlock(nextNumber(c), body)] } }

// The entries of a review that ended without an answer, put back at the front of the record, ahead of its backlog and the entries recorded since. Entries keep their numbers, which are all below those of the entries behind them, so the record is in order with no number twice. A state stored while a review was open, before entries kept their numbers, counted the entries recorded since from 1: those are numbered on after the review's, in order.
export const withEntriesFirst = (entries: readonly string[], record: TurnRecord): TurnRecord => {
  const last = numberOf(entries.at(-1))
  const behind = record.blocks.length === 0 || numberOf(record.blocks[0]) > last ? record.blocks : record.blocks.map((block, i) => block.replace(ENTRY_START, `[${last + i + 1}] `))
  return { blocks: [...entries, ...behind] }
}

// Whether a prompt is the user's own: typed at the terminal, sent from a Remote Control client, or a headless run's.
export const isUserKind = (kind: string): boolean => kind === 'composer' || kind === 'bridge' || kind === 'sdk'

// The label that opens the entry of a prompt of this kind, the user's own aside.
const promptLabel = (kind: string): string => `PROMPT (${kind}): `

// A prompt's entry: the user's own is labelled `USER:`, any other names its kind, since the reviewer attributes only a `USER:` line to the user.
export const promptEntry = (kind: string, text: string): string => (isUserKind(kind) ? `USER: ${text}` : `${promptLabel(kind)}${text}`)

// The most UTF-8 bytes a page holds, header included. The record's text runs 1.95 bytes per token or more, so a page is at most about 8,200 tokens: a fifth of the roughly 39,000 a fresh reviewer has before it compacts (at 66,095 tokens at the lowest, from a start of about 27,000), so a page never fills that room alone and a re-read after a compaction refills little of it. The engine hands a tool result over whole up to 50,000 characters (above it, it saves the result to a file in the user's configuration directory): a limit, not a target.
export const PAGE_BYTES = 16_000

const encoder = new TextEncoder()
const bytesOf = (text: string): number => encoder.encode(text).length

// The block cut to `room` bytes: its text kept, the characters cut counted, then its blank line. A multi-byte character the cut splits is dropped whole.
const clipBlock = (block: string, room: number): string => {
  const body = block.replace(/\n\n$/, '')
  // The mark is sized for the longest count the body could state, so the block fits whatever the count's digits.
  const reserve = bytesOf(cutMark(Array.from(body).length)) + bytesOf('\n\n')
  const head = new TextDecoder().decode(encoder.encode(body).slice(0, Math.max(0, room - reserve))).replace(/\uFFFD+$/, '')
  return `${head}${cutMark(Array.from(body).length - Array.from(head).length)}\n\n`
}

// The most UTF-8 bytes of record one review covers, which is what a reviewer kept between reviews has room for (`ROTATE_AT` in register.ts): at most about 20,500 tokens, since the record's text runs 1.95 bytes per token or more.
export const SLICE_BYTES = 40_000

// The UTF-8 bytes of the entries `blocks`, which is what a slice's budget counts.
export const bytesOfEntries = (blocks: readonly string[]): number => blocks.reduce((size, block) => size + bytesOf(block), 0)

// The most bytes the next slice may take: SLICE_BYTES, or, while a failed review's slice is being retried, half of the failed slice's bytes (`failedBytes`), so a slice that overflowed its reviewer is retried smaller; a completed review clears it.
export const budgetOf = (c: Pick<Conversation, 'failedBytes'>): number => (c.failedBytes === undefined ? SLICE_BYTES : Math.floor(c.failedBytes / 2))

// The oldest entries of `blocks`, in order, up to `budget` bytes and at least one, and the rest, the backlog. An entry is never skipped to fit a later one, and one over the budget is a slice of its own.
export const sliceOf = (blocks: readonly string[], budget = SLICE_BYTES): { slice: string[]; rest: string[] } => {
  let size = 0
  let count = 0
  for (const block of blocks) {
    size += bytesOf(block)
    if (count > 0 && size > budget) break
    count++
  }
  return { slice: blocks.slice(0, count), rest: blocks.slice(count) }
}

// What the live list marks its entries with while a backlog waits: BACKLOG_MARK for an entry recorded before the review was dispatched, which the next review covers, and SINCE_MARK for one recorded after it.
export const BACKLOG_MARK = 'backlog'
export const SINCE_MARK = 'after dispatch'

// The live blocks as the entries tool serves them while a backlog waits: the first `backlog` entries are marked BACKLOG_MARK and the rest SINCE_MARK, each mark inside the brackets after the entry's number, the entry's text untouched. With no backlog every entry is the worker's work since the dispatch, and none is marked.
export const markedLive = (blocks: readonly string[], backlog: number): string[] =>
  backlog === 0 ? [...blocks] : blocks.map((block, i) => block.replace(ENTRY_START, (_start, n: string) => `[${n} ${i < backlog ? BACKLOG_MARK : SINCE_MARK}] `))

// One page: the numbers of its first and last entries, and its text, header first.
export type Page = { first: number; last: number; text: string }

// Entry blocks in pages of at most `limit` bytes each, header included, every block whole in exactly one page unless it alone exceeds the limit, when it is clipped to fit. The header and the pages name positions, the first block being 1; the numbers the blocks carry are the caller's to give (`pageFrom`).
export const splitPages = (blocks: readonly string[], header: (first: number, last: number) => string, limit: number): Page[] => {
  const pages: Page[] = []
  let first = 1
  let body: string[] = []
  let size = 0
  for (const [i, block] of blocks.entries()) {
    const n = i + 1
    if (body.length > 0 && bytesOf(header(first, n)) + size + bytesOf(block) > limit) {
      pages.push({ first, last: n - 1, text: header(first, n - 1) + body.join('') })
      first = n
      body = []
      size = 0
    }
    const room = limit - bytesOf(header(first, n))
    const kept = bytesOf(block) > room ? clipBlock(block, room) : block
    body.push(kept)
    size += bytesOf(kept)
  }
  if (body.length > 0) pages.push({ first, last: blocks.length, text: header(first, blocks.length) + body.join('') })
  return pages
}

// The first page of the entries from entry number `from` on: the numbers of its first and last entries, and its text, which is the tool result: a header naming the list, the entries it holds and the list's last entry number, then a line for the next page's `from` while entries remain. The entries carry the numbers they were recorded under, and `from` and the header name those: a list that starts at entry 41 is paged as 41-80, and a `from` below its first entry gives its first page. Undefined where no entry is numbered `from` or more.
export const pageFrom = (title: string, blocks: readonly string[], from: number): Page | undefined => {
  const at = blocks.findIndex(block => numberOf(block) >= from)
  if (at < 0) return undefined
  const held = blocks.slice(at)
  const total = numberOf(blocks.at(-1))
  // The number the entry at `position` of `held` carries.
  const nth = (position: number): number => numberOf(held[position - 1])
  const header = (first: number, last: number): string => `${title}: entries ${nth(first)}-${nth(last)} of ${total}\n${nth(last) < total ? `next page: from=${nth(last) + 1}\n` : ''}\n`
  const [page] = splitPages(held, header, PAGE_BYTES)
  return page === undefined ? undefined : { first: nth(page.first), last: nth(page.last), text: page.text }
}

// The text of that page, empty where there is none. The caller checks `from` is within the entries.
export const pageOf = (title: string, blocks: readonly string[], from: number): string => pageFrom(title, blocks, from)?.text ?? ''
