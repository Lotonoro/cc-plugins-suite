import type { Conversation, GapLine } from '../types/index'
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

// The commands of a shell command line, each as its words: the line is split at `&&`, `||`, `;`, `|` and line ends outside quotes, and each command at white space outside quotes, the quotes dropped.
const commandsOf = (line: string): string[][] => {
  const commands: string[][] = []
  let words: string[] = []
  let word: string | undefined
  let quote: string | undefined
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
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i)
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else add(ch === '\\' && quote === '"' && i + 1 < line.length ? line.charAt(++i) : ch)
    } else if (ch === '"' || ch === "'") {
      quote = ch
      add('')
    } else if (ch === '\\' && i + 1 < line.length) {
      add(line.charAt(++i))
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord()
    } else if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && line.charAt(i + 1) === '&')) {
      if (ch === '&') i++
      endCommand()
    } else {
      add(ch)
    }
  }
  endCommand()
  return commands
}

// Whether one command's words ship: `gh pr merge`, or `git push` or `git merge` once any `git -C <dir>` is passed, after any environment assignments.
const ships = (words: readonly string[]): boolean => {
  let at = words.findIndex(word => !ENV_ASSIGNMENT.test(word))
  if (at < 0) return false
  if (words[at] === 'gh') return words[at + 1] === 'pr' && words[at + 2] === 'merge'
  if (words[at] !== 'git') return false
  at++
  while (words[at] === '-C' && at + 1 < words.length) at += 2
  return words[at] === 'push' || words[at] === 'merge'
}

// Whether a shell command ships: one of its commands is a `gh pr merge`, a `git push` or a `git merge`. Its words are read as the shell splits them, so a command that only names a ship inside quotes, as `echo "git push"` or a commit message does, ships nothing, and `git merge-base` is another command.
export const isShip = (command: string): boolean => commandsOf(command).some(ships)

// What makes a line a gap line: one of these phrases, in any case. They name a check that was refused, held back or left out; bare `denied`, `skip` or `fallback` would hit code and ordinary prose in every record.
const GAP_PHRASE = /permission denied|was denied|not granted|by design|caveat|skipped|did not cover|didn['’]t cover|not covered|not measured/i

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

const gapLinesOf = (text: string): string[] => text.split('\n').filter(line => GAP_PHRASE.test(line)).map(line => fitted(line.trim(), GAP_LINE_CHARS))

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

// The brief's section for a record that ships: the entries that ship, at most SHIP_ENTRIES_CAP of them with a count of those left out, then the instruction to judge each gap line against scan (e) of the Process audit before answering with nothing to note, then the gap lines of this record, the newest GAP_LINES_CAP with their entry numbers, and the lines kept from earlier records with their review numbers. Where none was found, it says so. None for a record that ships nothing, whatever gap lines it and the list hold.
export const shipLines = (blocks: readonly string[], kept: readonly GapLine[]): string[] => {
  const entries = shipEntries(blocks)
  if (entries.length === 0) return []
  const found = gapsOf(blocks)
  const shown = found.slice(-GAP_LINES_CAP)
  const left = entries.length - SHIP_ENTRIES_CAP
  return [
    `Entries that ship (${SHIP_NAMES}), marked ${SHIP_MARK} in the record: ${entries.slice(0, SHIP_ENTRIES_CAP).join(', ')}.${left > 0 ? ` ${left} more left out.` : ''}`,
    found.length + kept.length === 0
      ? 'No gap line was found in this record, and none is kept from earlier ones.'
      : `Before you answer \`${QUIET}\`, judge each gap line below against scan (e) of the Process audit. The plugin found them by their words alone: dismiss one that is not a pass that measured nothing.`,
    ...(shown.length === 0 ? [] : [`Gap lines in this record, newest last${found.length > shown.length ? ` (${found.length - shown.length} earlier left out)` : ''}:`, ...shown.map(g => `- entry ${g.entry}${g.more === undefined ? '' : ', held in the cut text'}: ${g.line}${g.more === undefined || g.more === 0 ? '' : ` (+${g.more} more there)`}`)]),
    ...(kept.length === 0 ? [] : ['Gap lines kept from earlier records, newest last:', ...kept.map(g => `- review ${g.review}: ${g.line}`)]),
  ]
}

// The conversation with the gap lines of a completed review's record added to the list kept for the records after it: under the review's number, newest last, a line already kept once, as its newest copy, and the newest GAP_LINES_CAP of them. Nothing is kept while the auditor is off.
export const withGapLines = (c: Conversation, review: number, blocks: readonly string[]): Conversation => {
  const found = gapsOf(blocks)
  if (c.off || found.length === 0) return c
  const newest = new Map<string, GapLine>()
  for (const gap of [...c.gapLines, ...found.map(({ line }) => ({ review, line }))]) {
    newest.delete(gap.line)
    newest.set(gap.line, gap)
  }
  return { ...c, gapLines: [...newest.values()].slice(-GAP_LINES_CAP) }
}

// One entry of the turn record as a block of its own: its number, its text, then a blank line, so the next entry starts a new block.
export const entryBlock = (n: number, body: string): string => `[${n}] ${body}\n\n`

// The same entry block under number n, its number being the leading `[k] ` that entryBlock wrote.
export const renumberBlock = (block: string, n: number): string => block.replace(/^\[\d+\] /, `[${n}] `)

// Appends one entry to the record, in the order the entries happen; a switched-off reviewer records nothing, and neither does a turn a reviewer's task notification started.
export const withEntry = (c: Conversation, body: string): Conversation =>
  c.off || c.turnStart === 'notice' ? c : { ...c, record: { blocks: [...c.record.blocks, entryBlock(c.record.blocks.length + 1, body)] } }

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

// One page: the numbers of its first and last entries, and its text, header first.
export type Page = { first: number; last: number; text: string }

// Entry blocks (block i is entry i + 1) in pages of at most `limit` bytes each, header included, every block whole in exactly one page unless it alone exceeds the limit, when it is clipped to fit.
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

// The first page of the entries from `from` (1-based) on: the numbers of its first and last entries as the whole list numbers them, and its text, which is the tool result: a header naming the list, the entries it holds and the total, then a line for the next page's `from` while entries remain. Undefined where `from` is past the last entry.
export const pageFrom = (title: string, blocks: readonly string[], from: number): Page | undefined => {
  const total = blocks.length
  const header = (first: number, last: number): string =>
    `${title}: entries ${first}-${last} of ${total}\n${last < total ? `next page: from=${last + 1}\n` : ''}\n`
  const [page] = splitPages(blocks.slice(from - 1), (first, last) => header(first + from - 1, last + from - 1), PAGE_BYTES)
  return page === undefined ? undefined : { first: page.first + from - 1, last: page.last + from - 1, text: page.text }
}

// The text of that page, empty where there is none. The caller checks `from` is within the entries.
export const pageOf = (title: string, blocks: readonly string[], from: number): string => pageFrom(title, blocks, from)?.text ?? ''
