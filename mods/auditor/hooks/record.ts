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
const COMMAND_PREFIXES: ReadonlySet<string> = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'command', 'builtin', 'exec', 'nohup'])
// The prefixes that take options and operands of their own ahead of the command they run: for each, the options that take the next word as their value when written without `=`, and the operands that follow its options. A shell handed its command as a string (`bash -c "git push"`) and `xargs` are left unread, since a ship marked on text the call never ran misleads the reviewer, where a ship missed only leaves its mark off, and the record only advises.
const PREFIX_ARGUMENTS: ReadonlyMap<string, { valued: ReadonlySet<string>; operands: number }> = new Map([
  ['sudo', { valued: new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-p', '--prompt', '-R', '--chroot', '-r', '--role', '-T', '--command-timeout', '-t', '--type', '-U', '--other-user']), operands: 0 }],
  ['env', { valued: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P']), operands: 0 }],
  ['nice', { valued: new Set(['-n', '--adjustment']), operands: 0 }],
  ['timeout', { valued: new Set(['-k', '--kill-after', '-s', '--signal']), operands: 1 }],
])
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

// The index of the word that opens the command `words` run: past environment assignments, the words of `COMMAND_PREFIXES`, and each prefix of `PREFIX_ARGUMENTS` with its options and operands. `words.length` or more where no command follows.
const commandAt = (words: readonly string[]): number => {
  let at = 0
  while (at < words.length) {
    const word = words[at] ?? ''
    const prefix = PREFIX_ARGUMENTS.get(word)
    if (prefix !== undefined) at = pastOptions(words, at + 1, prefix.valued) + prefix.operands
    else if (ENV_ASSIGNMENT.test(word) || COMMAND_PREFIXES.has(word)) at++
    else break
  }
  return at
}

// Whether one command's words ship: `gh pr merge`, or `git push` or `git merge`, once any options before the subcommand are passed, after any environment assignments and command prefixes (`COMMAND_PREFIXES`, `PREFIX_ARGUMENTS`). A call for usage (`HELP_OPTIONS`), a `git push` that only reports (`PUSH_TRIALS`) and a `git merge` that gives up a merge (`MERGE_STOPS`) ship nothing.
const ships = (words: readonly string[]): boolean => {
  let at = commandAt(words)
  if (at >= words.length || words.slice(at + 1).some(word => HELP_OPTIONS.has(word))) return false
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

// What makes a line a gap line: one of these phrases, in any case. They name a check that was refused, held back or left out, the engine's own refusal of a call (`Permission to use … has been denied`) among them; bare `denied`, `skip` or `fallback` would hit code and ordinary prose in every record, and a tally of none skipped (`0 skipped`, `0 tests skipped`, `Skipped: 0`, `skipped=0`, or padded into columns as `Skipped:     0`), which many test runners print on every run, skipped nothing. A count written before the word is its own, whatever follows it (`3 skipped 0 failed`), so a zero before it is none skipped, except where it belongs to another column (`Passed 4 Failed 0 Skipped 2` counts two skipped): the count of a label before it, `passed`, `failed` or `ok`, singly or in a run of them, with a `:` or an `=` between a label and its count or with none, label by label (`Passed 4 Failed 1 Skipped 0`, `Passed: 4 Failed 1 Skipped 0`), unless a count stands ahead of the run, which makes its first label that count's unit (`2 Passed 1 Skipped 0 Failed` counts one skipped, and `Total 5 Passed 4 Skipped 0` is listed); or the number ahead of a word that a `:` or `=` follows, which is a label itself (`Passed: 4 Skipped: 0`). A line listed in error is dismissed by the reviewer, and one missed is never seen. A zero after the word that starts a decimal (`skipped 0.5s`) is no tally. The blanks and the separator after the word are read as `\s*(?:[:=]\s*)?`, not as `\s*[:=]?\s*`, whose two `\s*` backtrack in time that grows with the square of a run of blanks.
const GAP_PHRASE = /permission denied|was denied|has been denied|not granted|by design|caveat|(?<!(?<!(?<!\d\s*)(?:\b(?:passed|failed|ok)(?:\s*[:=]\s*|\s+)\d+\s+)*\b(?:passed|failed|ok)(?:\s*[:=]\s*|\s+))\b0\s+(?:tests?\s+)?)skipped(?:(?<=\d\s+(?:tests?\s+)?skipped)(?<!(?<!\d\s*)(?:\b(?:passed|failed|ok)(?:\s*[:=]\s*|\s+)\d+\s+)+(?:tests?\s+)?skipped)(?!\s*[:=])|(?!\s*(?:[:=]\s*)?0\b(?!\.\d)))|did not cover|didn['’]t cover|not covered|not measured/i

// The tools whose result is source text, where these words are the code's own: the edit tools, and the reads and searches of files. Their results hold no gap lines.
const SOURCE_TOOLS: ReadonlySet<string> = new Set([...EDIT_PATH_KEYS.keys(), 'Read', 'Grep', 'Glob'])

// The gap lines of `text` that a clip cuts away, `shown` being the head of the text that it keeps: those the shown part does not hold as gap lines, a phrase the clip cuts through included.
const cutGapLines = (text: string, shown: string): string[] => {
  const shownLines = shown.split('\n')
  return text.split('\n').filter((line, i) => GAP_PHRASE.test(line) && !GAP_PHRASE.test(shownLines[i] ?? ''))
}

// The note that names `line`, a gap line cut away, and the `more` others cut beside it.
const noteText = (line: string, more: number): string => `\n[gap line held in the cut text: ${line}${more > 0 ? ` (+${more} more there)` : ''}]`

// The note an entry ends in when its clip cut the gap lines `cut` away, which no reader of the entry could otherwise see: the first, trimmed and cut to GAP_LINE_CHARS, and the count of those cut beside it. `CUT_NOTE` reads it back, so the two are one format.
const noteOf = (cut: readonly string[]): string => {
  const [first, ...more] = cut
  return first === undefined ? '' : noteText(fitted(first.trim(), GAP_LINE_CHARS), more.length)
}

// The note a tool entry ends in when its result clip, to RESULT_CHARS characters, cut gap lines away. A tool whose result is source text has none.
const cutNote = (tool: string, text: string): string => {
  const chars = Array.from(text)
  return SOURCE_TOOLS.has(tool) || chars.length <= RESULT_CHARS ? '' : noteOf(cutGapLines(text, chars.slice(0, RESULT_CHARS).join('')))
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
// The entries a mark of dropped entries counts apart from the rest: a user's prompt, which `promptEntry` opens with `USER:`, and a worker subagent's call, which `toolLine` gives the subagent's label.
const USER_ENTRY = /^\[\d+\] USER: /
const SUBAGENT_ENTRY = /^\[\d+\] TOOL \[agent /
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

// The text of a peer's hand-back, whoever's: what follows the label of a peer's prompt where it has a hand-back's frame. Undefined for the body of any other entry.
const handBackOf = (body: string): string | undefined => {
  const label = promptLabel('peer')
  return body.startsWith(label) && hasHandBackFrame(body.slice(label.length)) ? body.slice(label.length) : undefined
}

// The gap lines of the text of a result or a hand-back: its lines that hold one of the phrases, and the one its note names as held in the cut text, which stands for those a clip cut away.
const gapsInText = (entry: number, text: string): Gap[] => {
  const note = CUT_NOTE.exec(text)
  const seen = gapLinesOf(note === null ? text : text.slice(0, note.index)).map(line => ({ entry, line }))
  return note === null ? seen : [...seen, { entry, line: note[1] ?? '', more: note[2] === undefined ? 0 : Number(note[2]) }]
}

// The gap lines of one entry's body: the result of a call that does not read or edit source, and a peer's hand-back, whoever's. A result is read from the first arrow on, so an input that holds an arrow puts its rest in what is scanned; the result is never missed. The input, the agent's label, and every other entry, the worker's own words among them, are not scanned.
const gapsIn = (entry: number, body: string): Gap[] => {
  const tool = TOOL_ENTRY.exec(body)?.[1]
  if (tool !== undefined) {
    const arrow = body.indexOf(ARROW)
    return SOURCE_TOOLS.has(tool) || arrow < 0 ? [] : gapsInText(entry, body.slice(arrow + ARROW.length))
  }
  const hand = handBackOf(body)
  return hand === undefined ? [] : gapsInText(entry, hand)
}

// The gap lines of a record, in entry order, each with the number its own block carries: the lines that hold one of the phrases, in a tool result or a peer's hand-back. A gap line the clip of a result, or of a hand-back, cut away is read from the note its entry ends in.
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

// The backlog of an open review after a drop took `taken` blocks from the head of the record, a mark counting as one block: the blocks of it that remain, and the mark that took the others' place; where the drop took all of it, the mark alone.
const followed = (backlog: number, taken: number): number => (taken < backlog ? backlog - taken + 1 : 1)

// Appends one entry to the record, in the order the entries happen, under the next number (`nextNumber`), cut to what a page holds (`storedEntry`) and with the record held to its budget (`heldToBudget`); a switched-off reviewer records nothing, and neither does a turn a reviewer's task notification started. An open review's backlog follows the blocks the budget takes from the head.
export const withEntry = (c: Conversation, body: string): Conversation => {
  if (c.off || c.turnStart === 'notice') return c
  const { blocks, taken } = heldToBudget([...c.record.blocks, storedEntry(nextNumber(c), body)])
  const backlog = c.review?.backlog ?? 0
  return { ...c, record: { blocks }, ...(c.review === undefined || taken === 0 || backlog === 0 ? {} : { review: { ...c.review, backlog: followed(backlog, taken) } }) }
}

// The number of the first entry a block holds or stands for: its own number, or for a mark the first of its entries.
const startOf = (block: string): number => droppedOf(block)?.first ?? numberOf(block)

// A block of a record that counted from 1, numbered on after the entry `last`: its number raised by `last`, and a mark's too, in the numbers of the entries it stands for.
const renumbered =
  (last: number) =>
  (block: string): string => {
    const dropped = droppedOf(block)
    return dropped === undefined ? block.replace(ENTRY_START, (_start, n: string) => `[${last + Number(n)}] `) : markBlock({ ...dropped, first: last + dropped.first, last: last + dropped.last })
  }

// The entries of a review that ended without an answer, put back at the front of the record, ahead of its backlog and the entries recorded since, and the record held to its budget (`heldToBudget`). Entries keep their numbers, which are all below those of the entries behind them, so the record is in order with no number twice, and a mark of dropped entries stays behind the entries put back, whose numbers are lower than its own. A state stored while a review was open, before entries kept their numbers, counted the entries recorded since from 1, so its first block starts at no higher an entry than the review's last (`startOf`): those are numbered on after the review's, in order, a mark of dropped entries among them (`renumbered`).
export const withEntriesFirst = (entries: readonly string[], record: TurnRecord): TurnRecord => {
  const last = numberOf(entries.at(-1))
  const [head] = record.blocks
  const behind = head === undefined || startOf(head) > last ? record.blocks : record.blocks.map(renumbered(last))
  return { blocks: heldToBudget([...entries, ...behind]).blocks }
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

// The head of `text` that fits `room` bytes with the cut mark and the blank line after it. The mark is sized for the longest count the text could state, so the block fits whatever the count's digits. A multi-byte character the cut splits is dropped whole.
const headOf = (text: string, room: number): string => {
  const reserve = bytesOf(cutMark(Array.from(text).length)) + bytesOf('\n\n')
  return new TextDecoder().decode(encoder.encode(text).slice(0, Math.max(0, room - reserve))).replace(/\uFFFD+$/, '')
}

// The block cut to `room` bytes: its text kept, the characters cut counted, then its blank line. The empty string where `room` cannot hold even the mark that counts every character as cut: it claims nothing, and holds the bound.
const clipBlock = (block: string, room: number): string => {
  const text = block.replace(/\n\n$/, '')
  const head = headOf(text, room)
  const clipped = `${head}${cutMark(Array.from(text).length - Array.from(head).length)}\n\n`
  return bytesOf(clipped) > room ? '' : clipped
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

// The title of the list a review's own record is served as.
export const recordTitle = (review: number): string => `Record of auditor review ${review}`

// The title of the live list: with no backlog its entries are those recorded since the dispatch, otherwise the backlog comes first.
export const liveTitle = (review: number, backlog: number): string => (backlog === 0 ? `Live entries recorded after auditor review ${review} was dispatched` : `Backlog and live entries of auditor review ${review}`)

// A page's header: the list's title, the numbers of the page's first and last entries and of the list's last, then a line for the next page's `from` while entries remain.
const pageHeader = (title: string, first: number, last: number, total: number): string => `${title}: entries ${first}-${last} of ${total}\n${last < total ? `next page: from=${last + 1}\n` : ''}\n`

// The widest entry number a list's header is sized for: fifteen digits.
const LONGEST_NUMBER = 999_999_999_999_999

// The most UTF-8 bytes the block of one entry takes as the record stores it: what a page holds, less the widest header a page has (the longest title of any list, entry numbers of fifteen digits, the line that names the next page) and less the longest word `markedLive` adds to a number. A stored entry then fits the room of a page in either list, and the entries tool never cuts it a second time.
export const ENTRY_BYTES: number =
  PAGE_BYTES -
  Math.max(...[recordTitle(LONGEST_NUMBER), liveTitle(LONGEST_NUMBER, 0), liveTitle(LONGEST_NUMBER, 1)].map(title => bytesOf(pageHeader(title, LONGEST_NUMBER - 1, LONGEST_NUMBER - 1, LONGEST_NUMBER)))) -
  Math.max(bytesOf(` ${BACKLOG_MARK}`), bytesOf(` ${SINCE_MARK}`))

// The most UTF-8 bytes the note of a gap line cut away takes: a line of GAP_LINE_CHARS four-byte characters, and a count of fifteen digits.
const NOTE_BYTES = bytesOf(noteText('😀'.repeat(GAP_LINE_CHARS), LONGEST_NUMBER))

// The block of entry `n` as the record stores it: cut to ENTRY_BYTES by the clip the entries tool serves a long block with, so the characters cut are counted and the block ends in the cut mark. A peer's hand-back, whose gap lines the brief lists (`gapsOf`), is cut to leave the room of the widest note, and ends in the note of the gap lines the cut takes away, as a cut result does (`cutNote`), so a gap line past the cut is still listed.
const storedEntry = (n: number, body: string): string => {
  const block = entryBlock(n, body)
  if (bytesOf(block) <= ENTRY_BYTES) return block
  const hand = handBackOf(body)
  if (hand === undefined) return clipBlock(block, ENTRY_BYTES)
  const text = block.replace(/\n\n$/, '')
  const head = headOf(text, ENTRY_BYTES - NOTE_BYTES)
  // The gap lines are those of the hand-back's text, which the entry's number and label ahead of it are no part of.
  const ahead = text.length - hand.length
  return `${head}${cutMark(Array.from(text).length - Array.from(head).length)}${noteOf(cutGapLines(hand, head.slice(ahead)))}\n\n`
}

// The most characters of JSON text the record holds where it grows. The engine refuses a conversation of over 4,194,304 characters, and the record is the one field that grows without bound, so it is held to under a quarter of that: the rest of a conversation, estimated at about 250,000 characters in a heavy one, has the room it needs. Escapes count as they are stored: a newline or a quote is two characters, a control character six.
export const RECORD_CHARS = 1_000_000

// The characters of JSON text in a record `{"blocks":[...]}` besides its blocks, less the first block's comma, which it has none of: the text of a record is this, and for each block its own text and a comma.
const RECORD_FRAME = 12

// What a mark of dropped entries stands for: the numbers of the first and the last of its entries, how many entries there were, and how many of them were a user's prompt, shipped, held a gap line, or were a worker subagent's call. A mark among the entries it stands for is no entry of its own: it counts the entries it stood for.
export type Dropped = { first: number; last: number; entries: number; users: number; ships: number; gaps: number; subagents: number }

// The word a mark's body opens with. No entry's body opens with it (`TOOL `, `USER:`, `PROMPT (`, `ASSISTANT:`, `INTERRUPTED:`), so no scan of the record reads a mark as an entry, though its words hold a gap phrase.
const MARK_WORD = 'DROPPED'

// The mark that stands for dropped entries, as one block of the record. It is numbered with the last of them, so everything that reads a block's number reads it as the newest entry it stands for, and its body says which entries, how many, what was counted apart, and which can be searched in the session transcript.
export const markBlock = (d: Dropped): string =>
  entryBlock(
    d.last,
    `${MARK_WORD} entries ${d.first}-${d.last}, ${d.entries} in all, cut from the record to hold it to its budget. Of them, user prompts: ${d.users}; entries that shipped: ${d.ships}; entries with gap lines: ${d.gaps}; worker subagent calls: ${d.subagents}. The worker subagent calls are not covered by the session transcript, so the transcript tool cannot search them; the rest can be searched in the session transcript with the transcript tool.`,
  )

// What `markBlock` writes up to its closing sentence, the counts it states as groups.
const MARK_COUNTS = new RegExp(`^\\[\\d+\\] ${MARK_WORD} entries (\\d+)-(\\d+), (\\d+) in all, cut from the record to hold it to its budget\\. Of them, user prompts: (\\d+); entries that shipped: (\\d+); entries with gap lines: (\\d+); worker subagent calls: (\\d+)\\. `)

// What a mark stands for, read back from the block `markBlock` wrote, or undefined for a block that is no mark: one that `markBlock` would not write from the counts it states, as a user's prompt that quotes a mark is not.
export const droppedOf = (block: string): Dropped | undefined => {
  const counts = MARK_COUNTS.exec(block)
  if (counts === null) return undefined
  const read: Dropped = { first: Number(counts[1]), last: Number(counts[2]), entries: Number(counts[3]), users: Number(counts[4]), ships: Number(counts[5]), gaps: Number(counts[6]), subagents: Number(counts[7]) }
  return markBlock(read) === block ? read : undefined
}

// The most characters of JSON text a mark takes: one whose numbers have fifteen digits, as many as an entry's number has. A drop leaves room for it, so whatever mark it writes fits the budget.
const MARK_CHARS = JSON.stringify(markBlock({ first: LONGEST_NUMBER, last: LONGEST_NUMBER, entries: LONGEST_NUMBER, users: LONGEST_NUMBER, ships: LONGEST_NUMBER, gaps: LONGEST_NUMBER, subagents: LONGEST_NUMBER })).length

// What one entry adds to a mark's counts.
const countsOf = (block: string): Dropped => {
  const n = numberOf(block)
  return { first: n, last: n, entries: 1, users: USER_ENTRY.test(block) ? 1 : 0, ships: SHIP_ENTRY.test(block) ? 1 : 0, gaps: gapsOf([block]).length > 0 ? 1 : 0, subagents: SUBAGENT_ENTRY.test(block) ? 1 : 0 }
}

// The counts of the blocks a drop takes, in number order: a mark among them adds the counts it stands for, and the entries it stood for are counted once.
const droppedBy = (blocks: readonly string[]): Dropped =>
  blocks.reduce<Dropped>(
    (sum, block) => {
      const part = droppedOf(block) ?? countsOf(block)
      return { first: Math.min(sum.first, part.first), last: Math.max(sum.last, part.last), entries: sum.entries + part.entries, users: sum.users + part.users, ships: sum.ships + part.ships, gaps: sum.gaps + part.gaps, subagents: sum.subagents + part.subagents }
    },
    { first: Infinity, last: 0, entries: 0, users: 0, ships: 0, gaps: 0, subagents: 0 },
  )

const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, n) => sum + n, 0)

// The blocks of a record held to RECORD_CHARS, and how many blocks were taken from its head, a mark counted as one. A record within the budget keeps its blocks. One over it has its oldest blocks, as few as bring it within, taken into one mark at its head (`markBlock`), and its last block is always kept: it is the entry that made the record grow. (Where the last block is itself a mark, with entries put back ahead of it and none after it, the drop through to the mark takes them all and the record is that one mark: the order and the one mark hold before the last block does.) A mark among the blocks taken is merged into the new one, and a drop that would leave blocks ahead of a mark goes through to it, so the record holds at most one mark and its blocks stay in number order: the entries of a failed review put back ahead of the mark join it whole at the next drop, and two marks that a put-back brings together are merged at once.
const heldToBudget = (blocks: readonly string[]): { blocks: string[]; taken: number } => {
  const sizes = blocks.map(block => JSON.stringify(block).length + 1)
  const marks = blocks.flatMap((block, i) => (droppedOf(block) === undefined ? [] : [i]))
  const over = RECORD_FRAME + sumOf(sizes) > RECORD_CHARS
  if (!over && marks.length < 2) return { blocks: [...blocks], taken: 0 }
  // The blocks every drop takes: those up to the last mark, where one stands past the head.
  const lastMark = marks.at(-1) ?? 0
  let taken = lastMark > 0 ? lastMark + 1 : 0
  let rest = sumOf(sizes.slice(taken))
  while (over && taken < blocks.length - 1 && (taken === 0 || RECORD_FRAME + MARK_CHARS + 1 + rest > RECORD_CHARS)) {
    rest -= sizes[taken] ?? 0
    taken++
  }
  return taken === 0 ? { blocks: [...blocks], taken } : { blocks: [markBlock(droppedBy(blocks.slice(0, taken))), ...blocks.slice(taken)], taken }
}

// The brief's line for a slice that holds a mark: the range of entries dropped, how many there were, what was counted apart, and the tool that searches the session transcript for them. None for a slice with no mark.
export const droppedLines = (blocks: readonly string[], transcript: string): string[] => {
  const mark = blocks.map(block => droppedOf(block)).find(d => d !== undefined)
  if (mark === undefined) return []
  return [
    `Entries ${mark.first}-${mark.last}, ${mark.entries} in all, were dropped from the record to hold it to its budget, and the block numbered ${mark.last} stands for them (user prompts: ${mark.users}; entries that shipped: ${mark.ships}; entries with gap lines: ${mark.gaps}; worker subagent calls: ${mark.subagents}). The ${transcript} tool searches the session transcript for the ones the worker's own loop made; it cannot search the worker subagent calls.`,
  ]
}

// The most code points the worker's last message is kept to.
export const LAST_MESSAGE_CHARS = 20_000

// The longest tail of `chars`, of at most `most` code points, whose text behind the mark that counts the code points cut before it (`markedWindow`) `fits`, tried one code point shorter each time. The empty string where none fits: it claims nothing, and holds any bound.
const longestTail = (chars: readonly string[], most: number, fits: (marked: string) => boolean): string => {
  for (let kept = most; kept >= 0; kept--) {
    const marked = markedWindow(chars.length - kept, chars.slice(chars.length - kept).join(''), 0)
    if (fits(marked)) return marked
  }
  return ''
}

// The last code points of `text` that `max` has room for behind a mark that counts the characters cut before them (`markedWindow`), the mark counted in the `max`: a text within `max` is returned as it is, so one cut already is not cut again. The tail is the longest whose marked text fits. What a tail leaves of the room depends on the tail itself, on the digits of the count the mark states and on whether a mark follows it, which a tail that ends as a mark does carry (`markedWindow`), so the tails are tried from the longest the shortest mark leaves room for, one code point shorter each time, until one fits. A `max` that cannot hold even the mark that counts every character as cut keeps nothing: the empty string claims nothing, and holds the bound. A `max` with a fraction has the room of its whole part, so the count the mark states is whole.
export const keptTail = (text: string, max: number): string => {
  if (text.length <= max) return text
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return longestTail(chars, Math.max(0, Math.floor(max) - markedWindow(1, '', 0).length), marked => Array.from(marked).length <= max)
}

// The most UTF-8 bytes the copy of a brief that an open review keeps (`OpenReview.brief`) holds.
export const BRIEF_COPY_BYTES = 8_192

// `keptTail` for a bound in UTF-8 bytes: the longest tail of `text` whose marked text is within `max` bytes, the mark counted in them, and a text within `max` returned as it is. A code point is kept whole or not at all, so the room may be left short by up to three bytes.
export const keptTailBytes = (text: string, max: number): string => {
  if (bytesOf(text) <= max) return text
  const chars = Array.from(text)
  // The most code points the room the shortest mark leaves holds: each takes from one to four bytes.
  const sizeAt = (back: number): number => bytesOf(chars[chars.length - 1 - back] ?? '')
  let most = 0
  let room = max - bytesOf(markedWindow(1, '', 0))
  while (most < chars.length && sizeAt(most) <= room) room -= sizeAt(most++)
  return longestTail(chars, most, marked => bytesOf(marked) <= max)
}

// One page: the numbers of its first and last entries, and its text, header first.
export type Page = { first: number; last: number; text: string }

// Entry blocks in pages of at most `limit` bytes each, header included, every block whole in exactly one page unless it alone exceeds the limit, when it is clipped to fit (to nothing, under a limit with no room for the cut mark). The header and the pages name positions, the first block being 1; the numbers the blocks carry are the caller's to give (`pageFrom`).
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
  const header = (first: number, last: number): string => pageHeader(title, nth(first), nth(last), total)
  const [page] = splitPages(held, header, PAGE_BYTES)
  return page === undefined ? undefined : { first: nth(page.first), last: nth(page.last), text: page.text }
}

// The text of that page, empty where there is none. The caller checks `from` is within the entries.
export const pageOf = (title: string, blocks: readonly string[], from: number): string => pageFrom(title, blocks, from)?.text ?? ''
