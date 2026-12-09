import { describe, expect, test } from 'claude-code/testing'
import type { Conversation } from '../types/index'
import { QUIET } from './notes'
import { BACKLOG_MARK, BRIEF_COPY_BYTES, budgetOf, bytesOfEntries, clip, droppedLines, droppedOf, EDITED_PATHS_CAP, editedLines, ENTRY_BYTES, entryBlock, GAP_LINE_CHARS, GAP_LINES_CAP, gapsOf, isShip, isUserKind, keptTail, keptTailBytes, LAST_MESSAGE_CHARS, liveTitle, markBlock, markedLive, markedWindow, PAGE_BYTES, pageFrom, pageOf, promptEntry, RECORD_CHARS, rangeOf, readWindow, recordTitle, SHIP_ENTRIES_CAP, shipLines, SINCE_MARK, SLICE_BYTES, sliceOf, splitPages, toolLine, windowOf, withEntriesFirst, withEntry, withGapLines } from './record'

describe('clip', () => {
  test('text within the bound is returned as it is, with no marker', () => {
    expect(clip('abc', 3)).toBe('abc')
  })

  test('a cut text is its first characters, then the count cut', () => {
    expect(clip('abcd', 3)).toBe('abc …+1 characters')
  })

  test('a surrogate pair is one character for the bound and for the count', () => {
    expect(clip('😀😀😀', 2)).toBe('😀😀 …+1 characters')
  })
})

describe('markedWindow', () => {
  test('a window cut on neither side is the window alone', () => {
    expect(markedWindow(0, 'abc', 0)).toBe('abc')
  })

  test('a side that was cut states its count, named by that side, and the other side states nothing', () => {
    expect(markedWindow(5, 'abc', 0)).toBe('…+5 characters before abc')
    expect(markedWindow(0, 'abc', 7)).toBe('abc …+7 characters after')
  })

  test('both sides state theirs, the count before ahead of the window and the count after behind it, with no thousands separator', () => {
    expect(markedWindow(1100, 'abc', 600)).toBe('…+1100 characters before abc …+600 characters after')
    expect(markedWindow(12_345, 'abc', 1_000_000)).toBe('…+12345 characters before abc …+1000000 characters after')
  })

  test('a window that starts or ends with words that read as a mark carries both marks, a count of 0 for a side that cut nothing, so that its own words are not taken for a mark', () => {
    expect(markedWindow(0, '…+3 characters before abc', 0)).toBe('…+0 characters before …+3 characters before abc …+0 characters after')
    expect(markedWindow(5, 'abc …+3 characters after', 0)).toBe('…+5 characters before abc …+3 characters after …+0 characters after')
  })

  test('a window that starts with words that read as a mark, and cut on both sides, is marked as any other window is', () => {
    expect(markedWindow(1100, '…+3 characters before abc', 600)).toBe('…+1100 characters before …+3 characters before abc …+600 characters after')
  })
})

describe('readWindow', () => {
  test('a text with no mark is its window, with nothing cut on either side', () => {
    expect(readWindow('abc')).toEqual({ before: 0, window: 'abc', after: 0 })
  })

  test('each side that carries a mark gives its count, and the window is what lies between them', () => {
    expect(readWindow(markedWindow(1100, 'abc def', 600))).toEqual({ before: 1100, window: 'abc def', after: 600 })
    expect(readWindow(markedWindow(5, 'abc', 0))).toEqual({ before: 5, window: 'abc', after: 0 })
    expect(readWindow(markedWindow(0, 'abc', 7))).toEqual({ before: 0, window: 'abc', after: 7 })
  })

  test('a window whose own words read as a mark is read whole, between marks of a count of 0', () => {
    const window = '…+3 characters before abc …+4 characters after'
    expect(readWindow(markedWindow(0, window, 0))).toEqual({ before: 0, window, after: 0 })
  })
})

describe('windowOf', () => {
  test('a marked window gives back the window alone, whichever sides were cut', () => {
    for (const [before, after] of [[0, 0], [5, 0], [0, 7], [1100, 600]] as const) expect(windowOf(markedWindow(before, 'abc', after))).toBe('abc')
  })

  test('a window that starts or ends with words that read as a mark is given back whole, whichever sides were cut', () => {
    for (const window of ['…+3 characters before abc', 'abc …+3 characters after', '…+3 characters before abc …+4 characters after', '…+3 characters before']) {
      for (const [before, after] of [[0, 0], [5, 0], [0, 7], [1100, 600]] as const) expect(windowOf(markedWindow(before, window, after))).toBe(window)
    }
  })

  test('a window is given back as it was marked, whatever pieces of marks its words are made of', () => {
    const pieces = ['…+3 characters before ', ' …+4 characters after', 'abc', ' ', '…+', '5', ' characters', ' before', ' after']
    const windows = ['', ...pieces, ...pieces.flatMap(a => pieces.map(b => a + b)), ...pieces.flatMap(a => pieces.flatMap(b => pieces.map(c => a + b + c)))]
    for (const window of windows) {
      for (const [before, after] of [[0, 0], [5, 0], [0, 7], [1100, 600]] as const) expect(windowOf(markedWindow(before, window, after))).toBe(window)
    }
  })
})

describe('toolLine', () => {
  test('a worker call shows its tool, its input and its result', () => {
    expect(toolLine({ tool: 'Grep', input: { pattern: 'x' }, text: '3 matches', isError: false })).toBe('TOOL Grep({"pattern":"x"}) -> 3 matches')
  })

  test('a successful edit shows its path ahead of the rest of its input', () => {
    expect(toolLine({ tool: 'Edit', input: { file_path: 'p.ts', old_string: 'a', new_string: 'b' }, text: 'edited', isError: false })).toBe('TOOL Edit(file_path="p.ts" {"old_string":"a","new_string":"b"}) -> edited')
    expect(toolLine({ tool: 'Write', input: { file_path: 'p.ts' }, text: 'ok', isError: false })).toBe('TOOL Write(file_path="p.ts" {}) -> ok')
    expect(toolLine({ tool: 'NotebookEdit', input: { notebook_path: 'n.ipynb', new_source: 'x' }, agent: 'sub1', text: 'ok', isError: false })).toBe('TOOL [agent sub1] NotebookEdit(notebook_path="n.ipynb" {"new_source":"x"}) -> ok')
  })

  test('the path of an edit whose input is long is kept whole, and the rest is clipped to 300 characters', () => {
    const path = `${'d/'.repeat(200)}p.ts`
    const line = toolLine({ tool: 'Edit', input: { file_path: path, old_string: 'x'.repeat(5000) }, text: 'ok', isError: false })
    const rest = JSON.stringify({ old_string: 'x'.repeat(5000) })
    expect(line).toBe(`TOOL Edit(file_path=${JSON.stringify(path)} ${rest.slice(0, 300)} …+${rest.length - 300} characters) -> ok`)
  })

  test('a failed edit, or one with no usable path, shows its input as any other call does', () => {
    expect(toolLine({ tool: 'Edit', input: { file_path: 'p.ts' }, text: 'no match', isError: true })).toBe('TOOL Edit({"file_path":"p.ts"}) -> ERROR no match')
    expect(toolLine({ tool: 'Edit', input: { file_path: 3 }, text: 'ok', isError: false })).toBe('TOOL Edit({"file_path":3}) -> ok')
    expect(toolLine({ tool: 'Edit', input: { file_path: '' }, text: 'ok', isError: false })).toBe('TOOL Edit({"file_path":""}) -> ok')
    expect(toolLine({ tool: 'Edit', input: 'p.ts', text: 'ok', isError: false })).toBe('TOOL Edit("p.ts") -> ok')
  })

  test('a call a subagent made names the agent it ran in', () => {
    expect(toolLine({ tool: 'Grep', input: { pattern: 'x' }, agent: 'sub1 (Explore, scan)', text: '3 matches', isError: false })).toBe('TOOL [agent sub1 (Explore, scan)] Grep({"pattern":"x"}) -> 3 matches')
  })

  test('an error result is marked as one', () => {
    expect(toolLine({ tool: 'Bash', input: { command: 'ls' }, text: 'no such file', isError: true })).toBe('TOOL Bash({"command":"ls"}) -> ERROR no such file')
  })

  test('input is clipped to 300 characters and the result to 500, each with the count of characters cut', () => {
    const line = toolLine({ tool: 'Write', input: { content: 'x'.repeat(5000) }, text: 'y'.repeat(5000), isError: false })
    expect(line).toBe(`TOOL Write(${JSON.stringify({ content: 'x'.repeat(5000) }).slice(0, 300)} …+4714 characters) -> ${'y'.repeat(500)} …+4500 characters`)
  })

  test('an astral character counts as one character, so the cut keeps it whole and the count is in characters', () => {
    // The text is 509 characters: the 500-character cut keeps the emoji whole, and the 9 characters after it are counted.
    const line = toolLine({ tool: 'Bash', input: { command: 'ls' }, text: 'y'.repeat(498) + '😀' + 'z'.repeat(10), isError: false })
    expect(line).toBe(`TOOL Bash({"command":"ls"}) -> ${'y'.repeat(498)}😀z …+9 characters`)
    // The input's emoji is the 299th character of its JSON; the 300-character cut keeps the closing quote and counts the brace after it.
    const input = toolLine({ tool: 'Write', input: { c: 'x'.repeat(292) + '😀' }, text: 'ok', isError: false })
    expect(input).toBe(`TOOL Write({"c":"${'x'.repeat(292)}😀" …+1 characters) -> ok`)
    expect(input).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  test('a multi-byte result is clipped by characters, so the count is characters, not UTF-8 bytes', () => {
    // 600 é are 1,200 bytes: the cut keeps 500 characters and counts the 100 after them.
    const line = toolLine({ tool: 'Bash', input: { command: 'ls' }, text: 'é'.repeat(600), isError: false })
    expect(line).toBe(`TOOL Bash({"command":"ls"}) -> ${'é'.repeat(500)} …+100 characters`)
  })

  test('input of exactly 300 characters is shown whole, with no ellipsis', () => {
    const input = { c: 'x'.repeat(292) }
    expect(JSON.stringify(input).length).toBe(300)
    const line = toolLine({ tool: 'Write', input, text: 'ok', isError: false })
    expect(line).toBe(`TOOL Write(${JSON.stringify(input)}) -> ok`)
    expect(line.includes('…')).toBe(false)
  })
})

describe('entryBlock', () => {
  test('an entry is numbered and ends in a blank line, so the next entry starts a new block', () => {
    expect(entryBlock(3, 'USER: fix')).toBe('[3] USER: fix\n\n')
  })

  test('a multi-line entry keeps its lines whole inside its block', () => {
    expect(entryBlock(1, 'ASSISTANT: a\nb')).toBe('[1] ASSISTANT: a\nb\n\n')
  })
})

describe('isUserKind', () => {
  test('a prompt typed at the terminal, sent from a Remote Control client or run headless is the user\'s own', () => {
    for (const kind of ['composer', 'bridge', 'sdk']) expect(isUserKind(kind)).toBe(true)
  })

  test('a plugin\'s, a peer\'s, a notification\'s or an unknown kind of prompt is not', () => {
    for (const kind of ['plugin', 'peer', 'task-notification', 'cron', '']) expect(isUserKind(kind)).toBe(false)
  })
})

describe('promptEntry', () => {
  test('the user\'s own prompt is labelled USER', () => {
    expect(promptEntry('composer', 'fix the parser')).toBe('USER: fix the parser')
    expect(promptEntry('bridge', 'carry on')).toBe('USER: carry on')
  })

  test('any other prompt names its kind, so the reviewer does not read it as the user\'s', () => {
    expect(promptEntry('plugin', 'auditor: check this')).toBe('PROMPT (plugin): auditor: check this')
    expect(promptEntry('peer', 'helper done')).toBe('PROMPT (peer): helper done')
  })
})

describe('withEntry', () => {
  // The conversation the entry is added to: only the fields the entry reads.
  const recording = (over: Partial<Conversation> = {}): Conversation => ({ off: false, turnStart: 'user', record: { blocks: ['[1] USER: first\n\n'] }, ...over }) as unknown as Conversation

  test('an entry joins the record as the next numbered block', () => {
    expect(withEntry(recording(), 'ASSISTANT: second').record.blocks).toEqual(['[1] USER: first\n\n', '[2] ASSISTANT: second\n\n'])
  })

  test('a turn that no prompt has started, or any other turn, records', () => {
    expect(withEntry(recording({ turnStart: null }), 'x').record.blocks.length).toBe(2)
    expect(withEntry(recording({ turnStart: 'other' }), 'x').record.blocks.length).toBe(2)
  })

  test('a switched-off reviewer records nothing', () => {
    const c = recording({ off: true })
    expect(withEntry(c, 'x')).toBe(c)
  })

  test('a turn a reviewer\'s task notification started records nothing', () => {
    const c = recording({ turnStart: 'notice' })
    expect(withEntry(c, 'x')).toBe(c)
  })

  const numbered = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => entryBlock(from + i, `entry ${from + i}`))
  // A conversation whose review `slice` is open, its backlog and the entries since in `record`.
  const reviewing = (slice: string[], record: string[] = []): Conversation => recording({ record: { blocks: record }, review: { number: 1, record: slice, dispatchedAt: 0, nothingWakes: false } })

  test('entries recorded while a review of entries 1-12 is open are numbered after them: 13 and 14', () => {
    const c = withEntry(withEntry(reviewing(numbered(1, 12)), 'a'), 'b')
    expect(c.record.blocks).toEqual(['[13] a\n\n', '[14] b\n\n'])
  })

  test('an entry recorded while entries 81-120 wait behind the open slice of entries 41-80 is numbered 121', () => {
    expect(withEntry(reviewing(numbered(41, 80), numbered(81, 120)), 'x').record.blocks.at(-1)).toBe('[121] x\n\n')
  })

  test('with no review open, an entry is numbered after the record it joins, and an empty record starts again at 1', () => {
    expect(withEntry(recording({ record: { blocks: numbered(13, 14) } }), 'x').record.blocks.at(-1)).toBe('[15] x\n\n')
    expect(withEntry(recording({ record: { blocks: [] } }), 'x').record.blocks).toEqual(['[1] x\n\n'])
  })
})

describe('the titles of the lists', () => {
  test('a review\'s own record is titled by its number, and the live list by its number and by whether a backlog waits', () => {
    expect(recordTitle(7)).toBe('Record of auditor review 7')
    expect(liveTitle(7, 0)).toBe('Live entries recorded after auditor review 7 was dispatched')
    expect(liveTitle(7, 3)).toBe('Backlog and live entries of auditor review 7')
  })
})

describe('the cap on an entry', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length
  const recording = (blocks: string[]): Conversation => ({ off: false, turnStart: 'user', record: { blocks } }) as unknown as Conversation
  // The entry `body` as the record stores it: the block after the one earlier entry the record holds, which is entry 1.
  const stored = (body: string): string => withEntry(recording([entryBlock(1, 'USER: first')]), body).record.blocks[1] ?? ''
  // The body that makes entry 2's block exactly `size` bytes.
  const bodyOf = (size: number): string => 'x'.repeat(size - bytes(entryBlock(2, '')))
  // The most digits a number in a page's header has, and the entry number the next entry takes after the record's one.
  const WIDEST = 999_999_999_999_999

  test('an entry whose block is exactly the cap is stored whole, and one byte more is cut to fit it', () => {
    expect(stored(bodyOf(ENTRY_BYTES))).toBe(entryBlock(2, bodyOf(ENTRY_BYTES)))
    const over = stored(bodyOf(ENTRY_BYTES + 1))
    expect(bytes(over)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(over).toMatch(/^\[2\] x+ …\+\d+ characters\n\n$/)
  })

  test('an entry of 1,000,000 characters is stored as one block ending in the cut mark, and the mark counts the characters cut', () => {
    const body = `USER: ${'p'.repeat(1_000_000)}`
    const block = stored(body)
    const [, kept, cut] = /^(\[2\] USER: p+) …\+(\d+) characters\n\n$/.exec(block) ?? []
    expect(bytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(Array.from(kept ?? '').length + Number(cut)).toBe(Array.from(`[2] ${body}`).length)
  })

  test('a multi-byte character the cut falls inside is dropped whole, never kept as half of one', () => {
    const block = stored(`ASSISTANT: ${'😀'.repeat(10_000)}`)
    expect(bytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(block.includes(String.fromCharCode(0xfffd))).toBe(false)
    expect(block).toMatch(/^\[2\] ASSISTANT: (?:😀)+ …\+\d+ characters\n\n$/u)
  })

  const NOTE = '[gap line held in the cut text: '
  // A peer's hand-back of 20,000 characters that hold no gap line, then the lines `tail`, as the record stores it: entry 2.
  const handBack = (tail: string): string => stored(promptEntry('peer', `[Subagent hand-back] scratch-tester done\n${'y'.repeat(20_000)}\n${tail}`))

  test('a hand-back the cut takes gap lines from ends in the note a cut result ends in: the first of them, and the count of the rest', () => {
    const block = handBack('smoke run skipped: microphone permission denied\nby design: no device\ncaveat: unit only')
    expect(bytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(block).toMatch(/^\[2\] PROMPT \(peer\): \[Subagent hand-back\] scratch-tester done\ny+ …\+\d+ characters\n/)
    expect(block.endsWith(`\n${NOTE}smoke run skipped: microphone permission denied (+2 more there)]\n\n`)).toBe(true)
  })

  test('the gap lines of a cut hand-back are the lines its shown part holds, then the one its note names with the count of those left', () => {
    const block = stored(promptEntry('peer', `[Subagent hand-back] scratch-tester done\nskipped: seen\n${'y'.repeat(20_000)}\nby design: gone\ncaveat: gone too`))
    expect(gapsOf([block])).toEqual([
      { entry: 2, line: 'skipped: seen' },
      { entry: 2, line: 'by design: gone', more: 1 },
    ])
  })

  test('a hand-back whose cut takes no gap line away ends in the cut mark alone, and the gap line its shown part holds is read as it was', () => {
    const block = stored(promptEntry('peer', `[Subagent hand-back] scratch-tester done\nskipped: seen\n${'y'.repeat(20_000)}`))
    expect(block).toMatch(/ …\+\d+ characters\n\n$/)
    expect(block).not.toContain(NOTE)
    expect(gapsOf([block])).toEqual([{ entry: 2, line: 'skipped: seen' }])
  })

  test('the note of the widest gap line, in four-byte characters, and the block it ends still fit the cap', () => {
    const wide = `skipped ${'😀'.repeat(300)}`
    const block = handBack(`${wide}\n${wide}`)
    expect(bytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    const [gap, ...rest] = gapsOf([block])
    expect(rest).toEqual([])
    expect(Array.from(gap?.line ?? '').length).toBeLessThanOrEqual(GAP_LINE_CHARS)
    expect(gap?.line.startsWith('skipped 😀')).toBe(true)
    expect(gap?.more).toBe(1)
  })

  test('the line a note names is the hand-back\'s own, with no part of its entry\'s number or label ahead of it', () => {
    // A hand-back of one line, which the cut falls in, with a gap phrase past the cut.
    const block = stored(promptEntry('peer', `[Subagent hand-back] ${'y'.repeat(20_000)} skipped by design`))
    const [gap, ...rest] = gapsOf([block])
    expect(rest).toEqual([])
    expect(gap?.line.startsWith('[Subagent hand-back] yyy')).toBe(true)
    expect(gap?.more).toBe(0)
  })

  test('an entry that is no hand-back ends in the cut mark alone, whatever its cut text holds, and nothing reads a gap line from it', () => {
    const tail = `${'y'.repeat(20_000)}\nskipped: gone`
    for (const body of [`USER: ${tail}`, `ASSISTANT: ${tail}`, promptEntry('peer', `a helper said ${tail}`), promptEntry('plugin', `[Subagent hand-back] ${tail}`)]) {
      const block = stored(body)
      expect(block).toMatch(/ …\+\d+ characters\n\n$/)
      expect(block).not.toContain(NOTE)
      expect(gapsOf([block])).toEqual([])
    }
  })

  test('a record that ships lists the gap lines a cut hand-back holds in its cut text, as held in the cut text', () => {
    const ship = entryBlock(3, toolLine({ tool: 'Bash', input: { command: 'git push' }, text: 'ok', isError: false }))
    expect(shipLines([handBack('smoke run skipped: microphone permission denied\nby design: no device'), ship], [])).toContain('- entry 2, held in the cut text: smoke run skipped: microphone permission denied (+1 more there)')
  })

  test('a cut entry is served whole by every list, whatever the list\'s title and the numbers in its header: it is never cut a second time', () => {
    const filler = entryBlock(WIDEST - 2, 'USER: filler')
    const big = withEntry(recording([filler]), `USER: ${'é'.repeat(100_000)}`).record.blocks[1] ?? ''
    // Entries behind the big one, so that its page names a next page: the widest header a page has.
    const after = entryBlock(WIDEST, `ASSISTANT: ${'a'.repeat(1000)}`)
    expect(big.startsWith(`[${WIDEST - 1}] USER: `)).toBe(true)
    expect(bytes(big)).toBeGreaterThan(ENTRY_BYTES - 4)
    // The live list marks the entries after the backlog `after dispatch`, the longest word it adds.
    const marked = markedLive([filler, big, after], 1)
    const lists = [
      { title: recordTitle(WIDEST), blocks: [filler, big, after], shown: big },
      { title: liveTitle(WIDEST, 0), blocks: [filler, big, after], shown: big },
      { title: liveTitle(WIDEST, 1), blocks: marked, shown: marked[1] ?? '' },
    ]
    for (const { title, blocks, shown } of lists) {
      const page = pageFrom(title, blocks, WIDEST - 1)
      expect(page?.first).toBe(WIDEST - 1)
      expect(page?.last).toBe(WIDEST - 1)
      expect(page?.text.endsWith(shown)).toBe(true)
      expect(page?.text).toContain(`next page: from=${WIDEST}\n`)
      expect(bytes(page?.text ?? '')).toBeLessThanOrEqual(PAGE_BYTES)
    }
  })
})

describe('withEntriesFirst', () => {
  const numbered = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => entryBlock(from + i, `entry ${from + i}`))

  test('a slice of entries 4-6 goes back ahead of its backlog and the entries since, each under the number it was recorded with', () => {
    expect(withEntriesFirst(numbered(4, 6), { blocks: numbered(7, 10) })).toEqual({ blocks: numbered(4, 10) })
    expect(withEntriesFirst(numbered(4, 6), { blocks: [] })).toEqual({ blocks: numbered(4, 6) })
  })

  test('entries a state stored before entries kept their numbers counted from 1 while review entries 1-12 were open are numbered on as 13 and 14, no number twice', () => {
    expect(withEntriesFirst(numbered(1, 12), { blocks: ['[1] TOOL Edit({}) -> ok\n\n', '[2] ASSISTANT: later\n\n'] })).toEqual({ blocks: [...numbered(1, 12), '[13] TOOL Edit({}) -> ok\n\n', '[14] ASSISTANT: later\n\n'] })
  })

  test('a mark of dropped entries in such a record is numbered on with them, and still stands for its entries, now under their new numbers', () => {
    const counts = { users: 1, ships: 0, gaps: 2, subagents: 0 }
    const back = withEntriesFirst(numbered(1, 12), { blocks: [markBlock({ first: 1, last: 3, entries: 3, ...counts }), entryBlock(4, 'ASSISTANT: a'), entryBlock(5, 'ASSISTANT: b')] }).blocks
    expect(back).toEqual([...numbered(1, 12), markBlock({ first: 13, last: 15, entries: 3, ...counts }), entryBlock(16, 'ASSISTANT: a'), entryBlock(17, 'ASSISTANT: b')])
    expect(droppedOf(back[12] ?? '')).toEqual({ first: 13, last: 15, entries: 3, ...counts })
  })

  test('a mark that stands for more entries than the review holds is numbered on too: such a record is told by the entry its first block starts at, which for a mark is its first, not its last', () => {
    const counts = { users: 1, ships: 0, gaps: 2, subagents: 0 }
    const back = withEntriesFirst(numbered(1, 12), { blocks: [markBlock({ first: 1, last: 20, entries: 20, ...counts }), entryBlock(21, 'ASSISTANT: a')] }).blocks
    expect(back).toEqual([...numbered(1, 12), markBlock({ first: 13, last: 32, entries: 20, ...counts }), entryBlock(33, 'ASSISTANT: a')])
  })
})

// The helpers of the tests of the record's budget.
type Call = Parameters<typeof toolLine>[0]
const jsonOf = (blocks: readonly string[]): number => JSON.stringify({ blocks }).length
const numbersOf = (blocks: readonly string[]): number[] => blocks.map(block => Number(/^\[(\d+)[ \]]/.exec(block)?.[1]))
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)
// Where two lists of blocks first differ: the index of the first block that is not the same, the length of the shorter where one is a head of the other, and -1 where they are the same. A failure names a place, where a million characters would be printed whole.
const firstDifference = (actual: readonly string[], expected: readonly string[]): number => {
  const at = actual.findIndex((block, i) => block !== expected[i])
  return at >= 0 ? at : actual.length === expected.length ? -1 : Math.min(actual.length, expected.length)
}
// The body of entry n, an assistant entry, that makes its block's JSON text exactly `size` characters, and that block.
const bodyOf = (n: number, size: number): string => `ASSISTANT: ${'x'.repeat(size - JSON.stringify(entryBlock(n, 'ASSISTANT: ')).length)}`
const sizedBlock = (n: number, size: number): string => entryBlock(n, bodyOf(n, size))
// `head`, then blocks numbered from `from` of 10,000 characters, the last of the size that brings the record's JSON text to exactly `total` characters.
const filled = (head: readonly string[], from: number, total: number): string[] => {
  const blocks = [...head]
  let used = jsonOf(blocks)
  const add = (size: number) => {
    used += size + (blocks.length === 0 ? 0 : 1)
    blocks.push(sizedBlock(from + blocks.length - head.length, size))
  }
  while (total - used - 1 >= 20_000) add(10_000)
  add(total - used - 1)
  if (jsonOf(blocks) !== total) throw new Error(`the record's JSON text is ${jsonOf(blocks)} characters, not ${total}`)
  return blocks
}
// The conversation an entry is added to: only the fields `withEntry` reads, and, with `review`, an open review.
const holding = (blocks: string[], review?: { record?: string[]; backlog?: number }): Conversation =>
  ({ off: false, turnStart: 'user', record: { blocks }, ...(review === undefined ? {} : { review: { number: 1, record: [], dispatchedAt: 0, nothingWakes: false, ...review } }) }) as unknown as Conversation
// The dropped entries a record's first block, a mark, stands for.
const markOf = (blocks: readonly string[]) => droppedOf(blocks[0] ?? '')
const marksIn = (blocks: readonly string[]) => blocks.filter(block => droppedOf(block) !== undefined)

describe('the record held to its budget where an entry is recorded', () => {
  // The largest block a tool call records: its input and its result at their clips, and the note of the gap lines the result clip cut away.
  const LARGEST = toolLine({ tool: 'Bash', input: { command: 'c'.repeat(2000) }, text: `${'skipped '.repeat(100)}\n`.repeat(3), isError: false })
  const call: Call = { tool: 'Bash', input: { command: 'run' }, text: 'ok', isError: false }
  const NEXT = 'ASSISTANT: done'

  test('the budget is a million characters of JSON text, and a tool entry of the largest size is a thousand or so of them', () => {
    expect(RECORD_CHARS).toBe(1_000_000)
    expect(LARGEST.length).toBeGreaterThan(1000)
    expect(LARGEST.length).toBeLessThan(1500)
  })

  test('a record of 4,756 entries of the largest tool-entry size is cut to the budget by the next entry: the oldest are one mark, the newest are kept as they were, and the entry is numbered one past the newest', () => {
    const blocks = range(1, 4756).map(n => entryBlock(n, LARGEST))
    const { record } = withEntry(holding(blocks), NEXT)
    const dropped = markOf(record.blocks)
    const last = dropped?.last ?? 0
    expect(jsonOf(record.blocks)).toBeLessThanOrEqual(RECORD_CHARS)
    expect(jsonOf(record.blocks)).toBeGreaterThan(RECORD_CHARS - 5000)
    expect(marksIn(record.blocks)).toHaveLength(1)
    expect(dropped).toMatchObject({ first: 1, entries: last })
    expect(record.blocks[0]).toMatch(new RegExp(`^\\[${last}\\] DROPPED entries 1-${last}, ${last} in all, `))
    expect(firstDifference(record.blocks.slice(1), [...blocks.slice(last), '[4757] ASSISTANT: done\n\n'])).toBe(-1)
    expect(numbersOf(record.blocks)).toEqual(range(last, 4757))
  })

  test('a record whose text, with the new entry, is exactly the budget is kept as it is, and one character more drops its oldest entries into a mark', () => {
    // 100 entries numbered from 101, so the entry that follows is 3 digits too: 200.
    const entry = bodyOf(200, 5000)
    const fit = filled([], 101, RECORD_CHARS - JSON.stringify(entryBlock(200, entry)).length - 1)
    expect(numbersOf(fit)).toEqual(range(101, 199))
    const kept = withEntry(holding(fit), entry).record.blocks
    expect(firstDifference(kept, [...fit, entryBlock(200, entry)])).toBe(-1)
    expect(jsonOf(kept)).toBe(RECORD_CHARS)
    const over = withEntry(holding(filled([], 101, RECORD_CHARS - JSON.stringify(entryBlock(200, entry)).length)), entry).record.blocks
    expect(jsonOf(over)).toBeLessThanOrEqual(RECORD_CHARS)
    expect(markOf(over)).toMatchObject({ first: 101 })
    expect(over.at(-1) === entryBlock(200, entry)).toBe(true)
  })

  test('a record within the budget takes an entry as it always did: no mark, every block as it was', () => {
    const blocks = range(1, 50).map(n => entryBlock(n, LARGEST))
    const { record } = withEntry(holding(blocks), NEXT)
    expect(firstDifference(record.blocks, [...blocks, '[51] ASSISTANT: done\n\n'])).toBe(-1)
    expect(marksIn(record.blocks)).toEqual([])
  })

  // Entry i of a mixed record, and what it counts as: the user's prompt, a shipping call, a call with a gap line, a worker subagent's call, or a plain entry.
  const kindOf = (i: number): 'user' | 'ship' | 'gap' | 'subagent' | 'plain' => (i % 50 === 1 ? 'user' : i % 40 === 0 ? 'ship' : i % 7 === 0 ? 'gap' : i % 9 === 4 ? 'subagent' : 'plain')
  const mixed = (i: number): string => {
    switch (kindOf(i)) {
      case 'user': return entryBlock(i, `USER: do ${i}`)
      case 'ship': return entryBlock(i, toolLine({ ...call, input: { command: 'git push origin main' } }))
      case 'gap': return entryBlock(i, toolLine({ ...call, text: `${i} skipped` }))
      case 'subagent': return entryBlock(i, toolLine({ ...call, agent: 'sub1 (Explore, scan)' }))
      default: return entryBlock(i, `ASSISTANT: ${'a'.repeat(1000)}`)
    }
  }
  const counted = (to: number) => {
    const kinds = range(1, to).map(kindOf)
    return { users: kinds.filter(k => k === 'user').length, ships: kinds.filter(k => k === 'ship').length, gaps: kinds.filter(k => k === 'gap').length, subagents: kinds.filter(k => k === 'subagent').length }
  }
  const push = (c: Conversation): Conversation => withEntry(c, `ASSISTANT: ${'y'.repeat(15_000)}`)

  test('entries past the budget again leave one mark, from the first mark\'s first entry to the newest dropped, its counts the sums', () => {
    const once = push(holding(range(1, 2500).map(mixed)))
    let again = once
    for (let i = 0; i < 8; i++) again = push(again)
    const first = markOf(once.record.blocks)
    const dropped = markOf(again.record.blocks)
    expect(marksIn(again.record.blocks)).toHaveLength(1)
    expect(first?.last).toBeGreaterThan(500)
    expect(dropped?.last).toBeGreaterThan(first?.last ?? 0)
    expect(dropped?.last).toBeLessThan(2000)
    expect(dropped).toEqual({ first: 1, last: dropped?.last, entries: dropped?.last, ...counted(dropped?.last ?? 0) })
    expect(dropped?.users).toBeGreaterThan(first?.users ?? 0)
    expect(jsonOf(again.record.blocks)).toBeLessThanOrEqual(RECORD_CHARS)
  })

  test('a dropped range of one user prompt, two shipping calls, three calls with gap lines and four worker subagent calls is counted as 1, 2, 3 and 4, and the mark says the subagent calls cannot be searched and the rest can', () => {
    const special = [
      entryBlock(1, 'USER: fix the parser'),
      entryBlock(2, toolLine({ ...call, input: { command: 'git push origin main' } })),
      entryBlock(3, toolLine({ ...call, input: { command: 'gh pr merge 7' } })),
      entryBlock(4, toolLine({ ...call, text: '3 skipped' })),
      entryBlock(5, toolLine({ ...call, text: 'permission denied' })),
      entryBlock(6, toolLine({ ...call, text: 'not measured' })),
      ...range(7, 10).map(n => entryBlock(n, toolLine({ tool: 'Read', input: { file_path: 'a.ts' }, text: 'ok', isError: false, agent: 'sub1 (Explore, scan)' }))),
      entryBlock(11, 'ASSISTANT: fine'),
    ]
    const { record } = withEntry(holding(filled(special, 12, RECORD_CHARS - 50)), `ASSISTANT: ${'y'.repeat(10_000)}`)
    const dropped = markOf(record.blocks)
    expect(dropped).toMatchObject({ first: 1, entries: dropped?.last, users: 1, ships: 2, gaps: 3, subagents: 4 })
    expect(dropped?.last).toBeGreaterThanOrEqual(11)
    expect(record.blocks[0]).toBe(`[${dropped?.last}] DROPPED entries 1-${dropped?.last}, ${dropped?.last} in all, cut from the record to hold it to its budget. Of them, user prompts: 1; entries that shipped: 2; entries with gap lines: 3; worker subagent calls: 4. The worker subagent calls are not covered by the session transcript, so the transcript tool cannot search them; the rest can be searched in the session transcript with the transcript tool.\n\n`)
  })

  test('a mark is read back as the counts it was written from, and a block that is no mark is read as none', () => {
    const counts = { first: 12, last: 4755, entries: 4744, users: 5, ships: 6, gaps: 7, subagents: 8 }
    expect(droppedOf(markBlock(counts))).toEqual(counts)
    expect(numbersOf([markBlock(counts)])).toEqual([4755])
    for (const body of ['USER: DROPPED entries 1-5, 5 in all', 'TOOL Bash({}) -> DROPPED entries 1-5, 5 in all', 'ASSISTANT: ok', 'DROPPED entries 1-5, 5 in all']) expect(droppedOf(entryBlock(7, body))).toBeUndefined()
  })

  test('a user prompt that carries the words of a mark is no mark: the mark is told from an entry by the word its body opens with', () => {
    const body = markBlock({ first: 1, last: 5, entries: 5, users: 0, ships: 0, gaps: 0, subagents: 0 }).replace(/^\[5\] /, '').replace(/\n\n$/, '')
    const { record } = withEntry(holding([entryBlock(1, 'USER: a')]), `USER: ${body}`)
    expect(marksIn(record.blocks)).toEqual([])
  })
})

describe('the backlog of an open review follows the entries dropped from the record', () => {
  // The body of the entry that follows `blocks`, whose block is `size` JSON characters.
  const next = (blocks: readonly string[], size: number): string => bodyOf((numbersOf(blocks).at(-1) ?? 0) + 1, size)
  const live = (c: Conversation): string[] => markedLive(c.record.blocks, c.review?.backlog ?? 0)
  const NO_COUNTS = { users: 0, ships: 0, gaps: 0, subagents: 0 }

  test('with 10 blocks of backlog and no mark, a drop of 4 blocks leaves 7: the mark and the 6 backlog blocks after it', () => {
    const blocks = filled(range(1, 10).map(n => sizedBlock(n, 5000)), 11, RECORD_CHARS - 50)
    const c = withEntry(holding(blocks, { backlog: 10 }), next(blocks, 15_000))
    expect(markOf(c.record.blocks)).toMatchObject({ first: 1, last: 4, entries: 4 })
    expect(numbersOf(c.record.blocks).slice(0, 8)).toEqual([4, 5, 6, 7, 8, 9, 10, 11])
    expect(c.review?.backlog).toBe(7)
    const marked = live(c)
    expect(marked.slice(0, 7).every(block => block.includes(` ${BACKLOG_MARK}] `))).toBe(true)
    expect(marked[7]).toMatch(new RegExp(`^\\[11 ${SINCE_MARK}\\] `))
  })

  test('with 10 blocks of backlog, a drop of 12 blocks leaves 1: the mark, which stands for the whole backlog and the entries since that went with it', () => {
    const blocks = filled(range(1, 12).map(n => sizedBlock(n, 1340)), 13, RECORD_CHARS - 50)
    const c = withEntry(holding(blocks, { backlog: 10 }), next(blocks, 15_000))
    expect(markOf(c.record.blocks)).toMatchObject({ first: 1, last: 12, entries: 12 })
    expect(c.review?.backlog).toBe(1)
    const marked = live(c)
    expect(marked[0]).toMatch(new RegExp(`^\\[12 ${BACKLOG_MARK}\\] DROPPED `))
    expect(marked[1]).toMatch(new RegExp(`^\\[13 ${SINCE_MARK}\\] `))
  })

  test('with 10 blocks of backlog, the first of them a mark, a drop of 3 blocks, the mark counted, leaves 8', () => {
    const old = { first: 1, last: 4, entries: 4, ...NO_COUNTS }
    const head = [markBlock(old), ...range(5, 13).map(n => sizedBlock(n, n < 7 ? 7000 : 5000))]
    const blocks = filled(head, 14, RECORD_CHARS - 50)
    const c = withEntry(holding(blocks, { backlog: 10 }), next(blocks, 9_000))
    expect(markOf(c.record.blocks)).toEqual({ first: 1, last: 6, entries: 6, ...NO_COUNTS })
    expect(marksIn(c.record.blocks)).toHaveLength(1)
    expect(c.review?.backlog).toBe(8)
    const marked = live(c)
    expect(marked.filter(block => block.includes(` ${BACKLOG_MARK}] `))).toHaveLength(8)
    expect(marked[8]).toMatch(new RegExp(`^\\[14 ${SINCE_MARK}\\] `))
  })

  test('with no backlog the backlog stays none, absent from the review as before, and the mark stands among the entries since the dispatch', () => {
    const blocks = filled([], 1, RECORD_CHARS - 50)
    const c = withEntry(holding(blocks, {}), next(blocks, 15_000))
    expect(markOf(c.record.blocks)).toBeDefined()
    expect(Object.keys(c.review ?? {})).not.toContain('backlog')
    expect(firstDifference(live(c), c.record.blocks)).toBe(-1)
  })

  test('the slice of an open review is left as it is, and a record with no review open gains none', () => {
    const blocks = filled([], 21, RECORD_CHARS - 50)
    const slice = range(1, 20).map(n => sizedBlock(n, 1000))
    const open = withEntry(holding(blocks, { record: slice, backlog: 0 }), next(blocks, 15_000))
    expect(markOf(open.record.blocks)).toBeDefined()
    expect(open.review?.record).toBe(slice)
    expect(Object.keys(withEntry(holding(blocks), next(blocks, 15_000)))).not.toContain('review')
  })
})

describe('a failed review\'s slice put back into a record held to its budget', () => {
  // A record that was cut once: a mark for entries 7-3000, then entries 3001 on, 5,000 characters under the budget.
  const old = { first: 7, last: 3000, entries: 2994, users: 40, ships: 3, gaps: 20, subagents: 2 }
  const record = { blocks: filled([markBlock(old)], 3001, RECORD_CHARS - 5000) }
  const slice = [entryBlock(5, 'USER: a'), entryBlock(6, 'ASSISTANT: b')]

  test('goes back ahead of the mark, in number order, with nothing dropped while the record stays within the budget', () => {
    const back = withEntriesFirst(slice, record)
    expect(firstDifference(back.blocks, [...slice, ...record.blocks])).toBe(-1)
    expect(droppedOf(back.blocks[2] ?? '')).toEqual(old)
    expect(numbersOf(back.blocks).every((n, i, all) => i === 0 || n > (all[i - 1] ?? 0))).toBe(true)
  })

  test('is dropped whole into one merged mark by the next entry that passes the budget, the entries behind the mark unchanged', () => {
    const back = withEntriesFirst(slice, record)
    const later = withEntry(holding(back.blocks), `ASSISTANT: ${'z'.repeat(15_000)}`).record.blocks
    const dropped = markOf(later)
    const kept = later.slice(1, -1)
    expect(marksIn(later)).toHaveLength(1)
    expect(dropped).toEqual({ first: 5, last: dropped?.last, entries: (dropped?.last ?? 0) - 4, users: old.users + 1, ships: old.ships, gaps: old.gaps, subagents: old.subagents })
    expect(dropped?.last).toBeGreaterThan(old.last)
    expect(kept.length).toBeGreaterThan(0)
    expect(firstDifference(kept, record.blocks.slice(record.blocks.length - kept.length))).toBe(-1)
    expect(jsonOf(later)).toBeLessThanOrEqual(RECORD_CHARS)
  })

  test('with no mark in the record, and the slice and the record together over the budget, drops the oldest entries into one mark at the head, the rest in number order', () => {
    const behind = filled([], 21, RECORD_CHARS - 5000)
    const ahead = range(1, 20).map(n => sizedBlock(n, 10_000))
    const back = withEntriesFirst(ahead, { blocks: behind }).blocks
    const dropped = markOf(back)
    const kept = back.slice(1)
    expect(jsonOf(back)).toBeLessThanOrEqual(RECORD_CHARS)
    expect(marksIn(back)).toHaveLength(1)
    expect(dropped).toMatchObject({ first: 1, entries: dropped?.last })
    expect(firstDifference(kept, [...ahead, ...behind].slice(dropped?.last))).toBe(-1)
    expect(numbersOf(back)).toEqual([dropped?.last ?? 0, ...range((dropped?.last ?? 0) + 1, numbersOf(behind).at(-1) ?? 0)])
  })

  test('that opens with a mark, put back ahead of a record that holds one, leaves one mark that stands for both and for the entries between', () => {
    const older = { first: 1, last: 4, entries: 4, users: 1, ships: 0, gaps: 2, subagents: 0 }
    const newer = { first: 7, last: 99, entries: 93, users: 3, ships: 1, gaps: 0, subagents: 5 }
    const slice = [markBlock(older), entryBlock(5, 'USER: a'), entryBlock(6, 'TOOL Bash({}) -> ok')]
    const back = withEntriesFirst(slice, { blocks: [markBlock(newer), entryBlock(100, 'ASSISTANT: later')] }).blocks
    expect(back).toHaveLength(2)
    expect(markOf(back)).toEqual({ first: 1, last: 99, entries: 99, users: 5, ships: 1, gaps: 2, subagents: 5 })
    expect(back[1]).toBe(entryBlock(100, 'ASSISTANT: later'))
  })

  test('within the budget, with no mark in either, is put back as it always was', () => {
    const record = { blocks: range(7, 10).map(n => entryBlock(n, `entry ${n}`)) }
    expect(withEntriesFirst(range(4, 6).map(n => entryBlock(n, `entry ${n}`)), record).blocks).toEqual(range(4, 10).map(n => entryBlock(n, `entry ${n}`)))
  })
})

describe('a mark is no entry to the scans of the record', () => {
  const mark = markBlock({ first: 1, last: 40, entries: 40, users: 2, ships: 3, gaps: 4, subagents: 5 })
  const call: Call = { tool: 'Bash', input: { command: 'run' }, text: 'ok', isError: false }

  test('its text holds a phrase the gap-line scan looks for, and still adds no gap line to a brief, names no edited path and no ship entry', () => {
    expect(mark).toContain('not covered')
    expect(gapsOf([mark])).toEqual([])
    expect(editedLines([mark])).toEqual([])
    expect(shipLines([mark], [])).toEqual([])
    const conversation = { off: false, gapLines: [] } as unknown as Conversation
    expect(withGapLines(conversation, 3, [mark])).toBe(conversation)
  })

  test('beside entries that ship, edit and hold gap lines, a slice\'s mark adds nothing to what the scans find in them', () => {
    const slice = [mark, entryBlock(41, toolLine({ ...call, input: { command: 'git push origin main' } })), entryBlock(42, toolLine({ tool: 'Edit', input: { file_path: 'a.ts', old_string: 'a' }, text: 'ok', isError: false })), entryBlock(43, toolLine({ ...call, text: '7 skipped' }))]
    const only = slice.slice(1)
    expect(gapsOf(slice)).toEqual(gapsOf(only))
    expect(editedLines(slice)).toEqual(editedLines(only))
    expect(shipLines(slice, [])).toEqual(shipLines(only, []))
    expect(gapsOf(slice)).toEqual([{ entry: 43, line: '7 skipped' }])
    expect(shipLines(slice, [])[0]).toContain(': 41.')
  })

  test('merged into a later mark it is not counted as an entry: its counts are added as they stand, and the entries it stood for are counted once', () => {
    const blocks = filled([mark, ...range(41, 60).map(n => sizedBlock(n, 1000))], 61, RECORD_CHARS - 50)
    const { record } = withEntry(holding(blocks), `ASSISTANT: ${'y'.repeat(15_000)}`)
    const dropped = markOf(record.blocks)
    expect(marksIn(record.blocks)).toHaveLength(1)
    expect(dropped).toEqual({ first: 1, last: dropped?.last, entries: dropped?.last, users: 2, ships: 3, gaps: 4, subagents: 5 })
    expect(dropped?.last).toBeGreaterThan(40)
  })
})

describe('droppedLines', () => {
  const TOOL = 'mcp__auditor__transcript'
  const mark = markBlock({ first: 3, last: 4757, entries: 4755, users: 12, ships: 3, gaps: 40, subagents: 2100 })

  test('a slice that holds a mark has one line naming the range dropped, how many entries, and the tool that searches them', () => {
    for (const slice of [[mark, entryBlock(4758, 'USER: a')], [entryBlock(5, 'USER: a'), mark, entryBlock(4758, 'USER: b')]]) {
      const lines = droppedLines(slice, TOOL)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('3-4757')
      expect(lines[0]).toContain('4755')
      expect(lines[0]).toContain(TOOL)
      expect(lines[0]).toContain('2100')
    }
  })

  test('a slice that holds none has no such line', () => {
    expect(droppedLines([entryBlock(1, 'USER: a'), entryBlock(2, 'USER: DROPPED entries 1-2')], TOOL)).toEqual([])
    expect(droppedLines([], TOOL)).toEqual([])
  })

  test('a slice that opens with a mark names the mark\'s number as its first entry, and the line gives the full range', () => {
    expect(rangeOf([mark, entryBlock(4758, 'USER: a'), entryBlock(4800, 'USER: b')])).toBe('4757-4800')
  })
})

describe('keptTail', () => {
  const text = (length: number): string => 'h'.repeat(length - 100) + 't'.repeat(100)
  const wholeAndCounted = (length: number): void => {
    const kept = keptTail(text(length), LAST_MESSAGE_CHARS)
    const mark = /^…\+(\d+) characters before /.exec(kept)
    expect(Array.from(kept).length).toBe(LAST_MESSAGE_CHARS)
    expect(kept.endsWith('t'.repeat(100))).toBe(true)
    expect(Number(mark?.[1]) + Array.from(kept.slice(mark?.[0].length)).length).toBe(length)
  }
  // `source` kept to `max` code points or fewer: the mark before the window counts what the cut took, no mark after it counts anything, and the window is the end of `source`.
  const heldAndCounted = (source: string, max: number): string => {
    const kept = keptTail(source, max)
    const { before, window, after } = readWindow(kept)
    expect(Array.from(kept).length).toBeLessThanOrEqual(max)
    expect(after).toBe(0)
    expect(source.endsWith(window)).toBe(true)
    expect(before + Array.from(window).length).toBe(Array.from(source).length)
    return kept
  }
  // `source` held and counted as `heldAndCounted` has it, with the longest tail that fits: the tail one code point longer, behind the mark that counts what it cuts, would be over `max`. No longer tail fits either, for the marked text of a longer tail is never shorter: it gains the code point, loses at most a digit of the count, and has the mark after it wherever a shorter tail has one.
  const longestHeld = (source: string, max: number): void => {
    const { before } = readWindow(heldAndCounted(source, max))
    expect(Array.from(markedWindow(before - 1, Array.from(source).slice(before - 1).join(''), 0)).length).toBeGreaterThan(max)
  }
  // `source` with the words of a cut mark written over the start of the tail `keptTail` keeps of it, so that the tail starts as a mark does and the text is as long as it was. A tail too short for the words is left as it was.
  const startingAsMark = (source: string, max: number): string => {
    const words = Array.from('…+4 characters before ')
    const chars = Array.from(source)
    const { before } = readWindow(keptTail(source, max))
    return before + words.length > chars.length ? source : [...chars.slice(0, before), ...words, ...chars.slice(before + words.length)].join('')
  }
  // The first length whose longest kept tail states a count of `digits + 1` digits, for a tail that ends in `ending`: the longest tail the bound holds behind a count of `digits` digits, and 10^digits cut before it, a count that has one digit more.
  const gainsDigitAt = (digits: number, ending: string): number => LAST_MESSAGE_CHARS - (markedWindow(10 ** digits - 1, ending, 0).length - ending.length) + 10 ** digits

  test('the worker\'s last message is kept to its last 20,000 code points', () => {
    expect(LAST_MESSAGE_CHARS).toBe(20_000)
  })

  test('a text within the bound is returned as it is, whatever it ends in', () => {
    expect(keptTail('abc', 3)).toBe('abc')
    expect(keptTail('', LAST_MESSAGE_CHARS)).toBe('')
    expect(keptTail('x'.repeat(LAST_MESSAGE_CHARS), LAST_MESSAGE_CHARS)).toBe('x'.repeat(LAST_MESSAGE_CHARS))
    expect(keptTail('x'.repeat(100), Infinity)).toBe('x'.repeat(100))
  })

  test('a longer text keeps its last characters behind a mark that counts those cut, and is exactly the bound long', () => {
    for (const length of [20_001, 20_050, 29_990, 100_000, 1_500_000]) wholeAndCounted(length)
  })

  test('the bound holds exactly where the count the mark states gains a digit', () => {
    // The lengths either side of each boundary: a count of six digits wants a text of a million characters, so two only.
    for (const [digits, reach] of [[4, 5], [5, 5], [6, 2]] as const) {
      const at = gainsDigitAt(digits, '')
      for (let length = at - reach; length <= at + reach; length++) wholeAndCounted(length)
    }
  })

  test('a text already cut to the bound is kept as it is, so a second cut changes nothing', () => {
    const kept = keptTail(text(1_500_000), LAST_MESSAGE_CHARS)
    expect(keptTail(kept, LAST_MESSAGE_CHARS)).toBe(kept)
  })

  test('the bound counts code points, so a pair of surrogates is one character and is never split', () => {
    const kept = keptTail('😀'.repeat(30_000), LAST_MESSAGE_CHARS)
    const tail = kept.replace(/^…\+\d+ characters before /, '')
    expect(Array.from(kept).length).toBe(LAST_MESSAGE_CHARS)
    expect(tail).toBe('😀'.repeat(Array.from(tail).length))
  })

  test('a tail that ends as a cut mark does is held to the bound too, the mark it carries after counted in it', () => {
    const kept = heldAndCounted(`${'a'.repeat(LAST_MESSAGE_CHARS)} …+3 characters after`, LAST_MESSAGE_CHARS)
    expect(kept).toBe(`…+65 characters before ${'a'.repeat(19_935)} …+3 characters after …+0 characters after`)
    expect(Array.from(kept).length).toBe(LAST_MESSAGE_CHARS)
  })

  test('a tail that starts as a cut mark does is held to the bound, its words no mark before it', () => {
    const kept = heldAndCounted(`${'h'.repeat(50)}…+4 characters before ${'z'.repeat(19_955)}`, LAST_MESSAGE_CHARS)
    expect(kept).toBe(`…+50 characters before …+4 characters before ${'z'.repeat(19_955)}`)
  })

  test('a tail that starts and ends as cut marks do is held to the bound, both its marks words only', () => {
    const kept = heldAndCounted(`${'h'.repeat(50)}…+4 characters before ${'z'.repeat(19_913)} …+3 characters after`, LAST_MESSAGE_CHARS)
    expect(kept).toBe(`…+50 characters before …+4 characters before ${'z'.repeat(19_913)} …+3 characters after …+0 characters after`)
  })

  test('a tail whose words read as no mark is cut as it always was', () => {
    expect(keptTail('0123456789'.repeat(10), 40)).toBe('…+83 characters before 34567890123456789')
  })

  test('the bound holds exactly where the count the mark states gains a digit for a tail that ends as a cut mark does, too', () => {
    const ending = ' …+4 characters after'
    // The three lengths either side of each boundary; the count of six digits is the test above's.
    for (const digits of [4, 5]) {
      const at = gainsDigitAt(digits, ending)
      for (let length = at - 3; length <= at + 3; length++) {
        expect(Array.from(heldAndCounted(`${'h'.repeat(length - ending.length)}${ending}`, LAST_MESSAGE_CHARS)).length).toBe(LAST_MESSAGE_CHARS)
      }
    }
  })

  test('a bound too small for the mark to leave much of the tail is held for a tail of any kind', () => {
    for (const source of [`${'x'.repeat(100)} …+4 characters after`, `${'x'.repeat(50)}…+4 characters before ${'y'.repeat(15)}`, 'x'.repeat(200)]) heldAndCounted(source, 60)
  })

  test('a bound that leaves room for the mark keeps the longest tail that fits, however the tail starts and ends', () => {
    const sources = (length: number): string[] => [
      'x'.repeat(length),
      `${'x'.repeat(length - 21)} …+4 characters after`,
      `${'x'.repeat(length - 23)} …+123 characters after`,
    ]
    for (let max = 24; max <= 80; max++) for (const length of [99, 100, 101, 120, 150, 999]) for (const source of sources(length)) longestHeld(source, max)
    // A tail holds the words of a mark from a bound of 46, and ends in a mark as well from one of about 90.
    for (let max = 46; max <= 119; max++) for (const length of [120, 150, 999]) for (const source of sources(length)) longestHeld(startingAsMark(source, max), max)
  })

  test('a tail cut to just short of the space that opens the mark it ends as reads as no mark, so no mark follows it', () => {
    expect(keptTail(`${'h'.repeat(99)} …+4 characters after`, 44)).toBe('…+100 characters before …+4 characters after')
  })

  test('a bound with no room for even the mark that counts every character as cut keeps nothing, so nothing is claimed and the bound holds', () => {
    expect(keptTail('x'.repeat(100), 10)).toBe('')
    expect(keptTail(`${'x'.repeat(100)} …+4 characters after`, 20)).toBe('')
  })

  test('the smallest bound that holds a mark that counts the cut keeps a mark and the count it states is true, and one less keeps nothing', () => {
    const sources = (length: number): string[] => ['x'.repeat(length), `${'x'.repeat(length - 21)} …+4 characters after`]
    for (const length of [24, 99, 100, 101, 999, 1000, 1001, 12_345]) {
      const smallest = markedWindow(length, '', 0).length
      for (const source of sources(length)) {
        expect(heldAndCounted(source, smallest)).not.toBe('')
        expect(keptTail(source, smallest - 1)).toBe('')
      }
    }
  })

  test('a bound of nothing or less, or that is no number, keeps nothing, and does not throw', () => {
    // No text is within `NaN`, and no tail fits it.
    for (const max of [0, -1, -100, -Infinity, NaN]) {
      expect(keptTail('x'.repeat(100), max)).toBe('')
      expect(keptTail('', max)).toBe('')
    }
  })

  test('a bound that is not a whole number has the room its whole part has, and the count the mark states is whole', () => {
    for (const source of ['x'.repeat(100), `${'x'.repeat(100)} …+4 characters after`]) {
      for (const max of [24.5, 24.9, 25.5, 60.5, 60.99]) expect(heldAndCounted(source, max)).toBe(keptTail(source, Math.floor(max)))
    }
  })
})

describe('keptTailBytes', () => {
  const bytes = (text: string): number => new TextEncoder().encode(text).length
  const MAX = BRIEF_COPY_BYTES
  const text = (length: number): string => 'h'.repeat(length - 100) + 't'.repeat(100)
  // `source` of plain characters kept to the bound: exactly `max` bytes, the end of `source`, and a mark that counts the characters it cut.
  const filledAndCounted = (length: number): void => {
    const kept = keptTailBytes(text(length), MAX)
    const mark = /^…\+(\d+) characters before /.exec(kept)
    expect(bytes(kept)).toBe(MAX)
    expect(kept.endsWith('t'.repeat(100))).toBe(true)
    expect(Number(mark?.[1]) + Array.from(kept.slice(mark?.[0].length)).length).toBe(length)
  }
  // `source` kept to `max` bytes or fewer: the mark before the window counts the characters the cut took, no mark after it counts anything, and the window is the end of `source`.
  const heldAndCounted = (source: string, max: number): string => {
    const kept = keptTailBytes(source, max)
    const { before, window, after } = readWindow(kept)
    expect(bytes(kept)).toBeLessThanOrEqual(max)
    expect(after).toBe(0)
    expect(source.endsWith(window)).toBe(true)
    expect(before + Array.from(window).length).toBe(Array.from(source).length)
    return kept
  }
  // `source` held and counted as `heldAndCounted` has it, with the longest tail that fits: the tail one code point longer, behind the mark that counts what it cuts, would be over `max`.
  const longestHeld = (source: string, max: number): void => {
    const { before } = readWindow(heldAndCounted(source, max))
    expect(bytes(markedWindow(before - 1, Array.from(source).slice(before - 1).join(''), 0))).toBeGreaterThan(max)
  }
  // The first length of `text` whose longest kept tail states a count of `digits + 1` digits: the longest tail the bound holds behind a count of `digits` digits, and 10^digits cut before it.
  const gainsDigitAt = (digits: number): number => MAX - bytes(markedWindow(10 ** digits - 1, '', 0)) + 10 ** digits

  test('the brief copy a review keeps is held to 8,192 bytes', () => {
    expect(BRIEF_COPY_BYTES).toBe(8_192)
  })

  test('a text within the bound is returned as it is, whatever it ends in, one of exactly the bound included', () => {
    expect(keptTailBytes('abc', 3)).toBe('abc')
    expect(keptTailBytes('', MAX)).toBe('')
    expect(keptTailBytes('x'.repeat(MAX), MAX)).toBe('x'.repeat(MAX))
    expect(keptTailBytes('😀'.repeat(MAX / 4), MAX)).toBe('😀'.repeat(MAX / 4))
  })

  test('a text one byte over the bound is cut', () => {
    const kept = keptTailBytes('x'.repeat(MAX + 1), MAX)
    expect(kept.startsWith('…+')).toBe(true)
    expect(bytes(kept)).toBe(MAX)
  })

  test('a longer text keeps its last characters behind a mark that counts those cut, and is exactly the bound long', () => {
    for (const length of [MAX + 1, 8_300, 50_000, 1_500_000]) filledAndCounted(length)
  })

  test('the bound holds exactly where the count the mark states gains a digit', () => {
    // The lengths either side of each boundary: a count of six digits wants a text of a million characters, so two only.
    for (const [digits, reach] of [[2, 5], [3, 5], [4, 5], [5, 5], [6, 2]] as const) {
      const at = gainsDigitAt(digits)
      for (let length = at - reach; length <= at + reach; length++) filledAndCounted(length)
    }
  })

  test('a text already cut to the bound is kept as it is, so a second cut changes nothing', () => {
    const kept = keptTailBytes(text(1_500_000), MAX)
    expect(keptTailBytes(kept, MAX)).toBe(kept)
  })

  test('a character of two, three or four bytes is kept whole or not at all, the count is of characters, and the bound leaves less than a character unused', () => {
    for (const unit of ['é', '€', '😀', 'aé€😀']) {
      const source = unit.repeat(10_000)
      longestHeld(source, MAX)
      const kept = keptTailBytes(source, MAX)
      expect(kept.includes('�')).toBe(false)
      expect(bytes(kept)).toBeGreaterThan(MAX - 4)
    }
  })

  test('a tail that ends as a cut mark does is held to the bound too, the mark it carries after counted in it', () => {
    const kept = heldAndCounted(`${'a'.repeat(MAX)} …+3 characters after`, MAX)
    expect(kept).toBe(`…+71 characters before ${'a'.repeat(8_121)} …+3 characters after …+0 characters after`)
    expect(bytes(kept)).toBe(MAX)
  })

  test('a tail that starts as a cut mark does is held to the bound, its words no mark before it', () => {
    const kept = heldAndCounted(`${'h'.repeat(50)}…+4 characters before ${'z'.repeat(8_143)}`, MAX)
    expect(kept).toBe(`…+50 characters before …+4 characters before ${'z'.repeat(8_143)}`)
    expect(bytes(kept)).toBe(MAX)
  })

  test('a tail that starts and ends as cut marks do is held to the bound, both its marks words only', () => {
    const kept = heldAndCounted(`${'h'.repeat(50)}…+4 characters before ${'z'.repeat(8_097)} …+3 characters after`, MAX)
    expect(kept).toBe(`…+50 characters before …+4 characters before ${'z'.repeat(8_097)} …+3 characters after …+0 characters after`)
    expect(bytes(kept)).toBe(MAX)
  })

  test('a tail whose words read as no mark is cut with the mark\'s ellipsis counted as the three bytes it takes', () => {
    expect(keptTailBytes('0123456789'.repeat(10), 40)).toBe('…+85 characters before 567890123456789')
  })

  test('a bound too small for the mark to leave much of the tail is held for a tail of any kind', () => {
    for (const source of [`${'x'.repeat(100)} …+4 characters after`, `${'x'.repeat(50)}…+4 characters before ${'y'.repeat(15)}`, 'x'.repeat(200), '😀'.repeat(100)]) heldAndCounted(source, 60)
  })

  test('a bound that leaves room for the mark keeps the longest tail that fits, whatever bytes its characters take and however the tail ends', () => {
    const sources = (unit: string, length: number): string[] => [unit.repeat(length), `${unit.repeat(length)} …+4 characters after`, `${unit.repeat(length)} …+123 characters after`]
    for (let max = 30; max <= 90; max++) for (const unit of ['x', 'é', '€', '😀', 'aé€😀']) for (const length of [99, 100, 101, 150]) for (const source of sources(unit, length)) longestHeld(source, max)
  })

  test('a bound with no room for even the mark that counts every character as cut keeps nothing, and so does one that is no number', () => {
    for (const source of ['x'.repeat(100), '😀'.repeat(100), `${'x'.repeat(100)} …+4 characters after`]) {
      for (const max of [0, 20, -1, -Infinity, NaN]) expect(keptTailBytes(source, max)).toBe('')
    }
  })
})

describe('sliceOf', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length
  // The block of entry n that is exactly `size` bytes.
  const sized = (n: number, size: number): string => entryBlock(n, 'x'.repeat(size - bytes(entryBlock(n, ''))))
  const sliced = (blocks: string[]): string[][] => {
    const slices: string[][] = []
    for (let left = blocks; left.length > 0; ) {
      const { slice, rest } = sliceOf(left)
      slices.push(slice)
      left = rest
    }
    return slices
  }

  test('a review covers at most 40,000 bytes of the record', () => {
    expect(SLICE_BYTES).toBe(40_000)
  })

  test('a record within the budget is one slice, whole, with no backlog: 40,000 bytes exactly is within it', () => {
    const blocks = [sized(1, 10_000), sized(2, 10_000), sized(3, 20_000)]
    expect(sliceOf(blocks)).toEqual({ slice: blocks, rest: [] })
  })

  test('one byte over the budget leaves the last entry as the backlog', () => {
    const blocks = [sized(1, 20_000), sized(2, 20_001)]
    expect(sliceOf(blocks)).toEqual({ slice: [blocks[0]], rest: [blocks[1]] })
  })

  test('a 100,000-byte record is reviewed in slices of at most 40,000 bytes each, every entry in exactly one slice, in order', () => {
    const blocks = Array.from({ length: 100 }, (_, i) => sized(i + 1, 1000))
    const slices = sliced(blocks)
    expect(slices.map(slice => slice.length)).toEqual([40, 40, 20])
    for (const slice of slices) expect(bytes(slice.join(''))).toBeLessThanOrEqual(40_000)
    expect(slices.flat()).toEqual(blocks)
  })

  test('a slice takes the oldest entries in order and never skips one to fit a later, smaller one', () => {
    const blocks = [sized(1, 30_000), sized(2, 15_000), sized(3, 5_000), sized(4, 38_000), sized(5, 3_000)]
    expect(sliced(blocks).map(slice => slice.length)).toEqual([1, 2, 1, 1])
    expect(sliced(blocks).flat()).toEqual(blocks)
  })

  test('an entry over 40,000 bytes is a slice of its own, wherever it stands', () => {
    const [first, huge, last] = [sized(1, 100), sized(2, 45_000), sized(3, 100)]
    expect(sliced([first, huge, last])).toEqual([[first], [huge], [last]])
    expect(sliced([huge, last])).toEqual([[huge], [last]])
    expect(sliceOf([huge])).toEqual({ slice: [huge], rest: [] })
  })

  test('the budget is in bytes, not characters', () => {
    // 'é' is two bytes: 15,000 of them are 30,000 bytes, so two entries are 60,000 bytes and 30,000 characters.
    const blocks = [entryBlock(1, 'é'.repeat(15_000)), entryBlock(2, 'é'.repeat(15_000))]
    expect(sliceOf(blocks)).toEqual({ slice: [blocks[0]], rest: [blocks[1]] })
  })

  test('an empty record has no slice and no backlog', () => {
    expect(sliceOf([])).toEqual({ slice: [], rest: [] })
  })

  test('a budget given is the slice\'s limit instead of 40,000 bytes: the entries up to it, in order, and the rest as the backlog', () => {
    const blocks = Array.from({ length: 8 }, (_, i) => sized(i + 1, 10_000))
    expect(sliceOf(blocks, 20_000)).toEqual({ slice: blocks.slice(0, 2), rest: blocks.slice(2) })
    expect(sliceOf(blocks, 25_000)).toEqual({ slice: blocks.slice(0, 2), rest: blocks.slice(2) })
    expect(sliceOf(blocks, 10_000)).toEqual({ slice: blocks.slice(0, 1), rest: blocks.slice(1) })
    expect(sliceOf(blocks, 80_000)).toEqual({ slice: blocks, rest: [] })
    expect(sliceOf(blocks, SLICE_BYTES)).toEqual(sliceOf(blocks))
  })

  test('a budget smaller than the first entry, or none at all, still gives one entry', () => {
    const blocks = [sized(1, 10_000), sized(2, 10_000)]
    expect(sliceOf(blocks, 5_000)).toEqual({ slice: [blocks[0]], rest: [blocks[1]] })
    expect(sliceOf(blocks, 0)).toEqual({ slice: [blocks[0]], rest: [blocks[1]] })
  })
})

describe('bytesOfEntries', () => {
  test('the entries\' UTF-8 bytes, which is what a slice\'s budget counts', () => {
    expect(bytesOfEntries([])).toBe(0)
    expect(bytesOfEntries(['ab', 'é', '😀'])).toBe(2 + 2 + 4)
    expect(bytesOfEntries(['x'.repeat(10_000), 'y'.repeat(10_000)])).toBe(20_000)
  })
})

describe('budgetOf', () => {
  test('a conversation that has no failed slice has the whole budget', () => {
    expect(budgetOf({})).toBe(SLICE_BYTES)
  })

  test('a failed slice\'s retry has half its bytes, rounded down', () => {
    expect(budgetOf({ failedBytes: SLICE_BYTES })).toBe(20_000)
    expect(budgetOf({ failedBytes: 25_001 })).toBe(12_500)
    expect(budgetOf({ failedBytes: 1 })).toBe(0)
  })
})

describe('markedLive', () => {
  const blocks = ['[81] USER: a\n\n', '[82] TOOL Edit({}) -> ok\n\n', '[83] ASSISTANT: b\n\n']

  test('with a backlog, each entry keeps its number and its text, and its number carries its mark: the backlog first, then the entries after the dispatch', () => {
    expect(BACKLOG_MARK).toBe('backlog')
    expect(SINCE_MARK).toBe('after dispatch')
    expect(markedLive(blocks, 2)).toEqual(['[81 backlog] USER: a\n\n', '[82 backlog] TOOL Edit({}) -> ok\n\n', '[83 after dispatch] ASSISTANT: b\n\n'])
  })

  test('a backlog that is the whole list marks every entry as backlog', () => {
    expect(markedLive(blocks, 3).every(block => block.includes(' backlog] '))).toBe(true)
  })

  test('with no backlog the entries are as recorded, with no mark', () => {
    expect(markedLive(blocks, 0)).toEqual(blocks)
  })

  test('a marked list is paged by the numbers its entries carry: from names a recorded number, and the next page names the one after the last', () => {
    const marked = markedLive(blocks, 2)
    expect(pageFrom('Live', marked, 82)).toEqual({ first: 82, last: 83, text: `Live: entries 82-83 of 83\n\n${marked.slice(1).join('')}` })
    expect(pageFrom('Live', marked, 1)).toMatchObject({ first: 81, last: 83 })
    expect(pageFrom('Live', marked, 84)).toBeUndefined()
  })
})

describe('splitPages', () => {
  const header = (first: number, last: number) => `E${first}-${last}\n`
  const bytes = (text: string) => new TextEncoder().encode(text).length

  test('blocks that fit stay in one page, header first', () => {
    expect(splitPages(['a\n', 'b\n'], header, 100)).toEqual([{ first: 1, last: 2, text: 'E1-2\na\nb\n' }])
  })

  test('no blocks, no pages', () => {
    expect(splitPages([], header, 100)).toEqual([])
  })

  test('a page is closed before the block that would carry it, header included, past the limit', () => {
    // 'E1-2\n' (5) + 'aaaa' (4) + 'bbbb' (4) = 13 bytes: one over 12, so 'bbbb' opens page 2.
    expect(splitPages(['aaaa', 'bbbb'], header, 12)).toEqual([
      { first: 1, last: 1, text: 'E1-1\naaaa' },
      { first: 2, last: 2, text: 'E2-2\nbbbb' },
    ])
    // At exactly the limit, the block stays.
    expect(splitPages(['aaaa', 'bbb'], header, 12)).toEqual([{ first: 1, last: 2, text: 'E1-2\naaaabbb' }])
  })

  test('the limit is in bytes: multi-byte blocks split where characters alone would fit', () => {
    // 'éé' is 2 characters, 4 bytes.
    const pages = splitPages(['éé', 'éé'], header, 12)
    expect(pages.map(p => [p.first, p.last])).toEqual([[1, 1], [2, 2]])
    for (const p of pages) expect(bytes(p.text)).toBeLessThanOrEqual(12)
  })

  test('every block is whole in exactly one page, in order', () => {
    const blocks = Array.from({ length: 50 }, (_, i) => entryBlock(i + 1, 'x'.repeat(i % 7)))
    const pages = splitPages(blocks, header, 60)
    expect(pages.map(p => p.text.slice(header(p.first, p.last).length)).join('')).toBe(blocks.join(''))
    expect(pages.map(p => p.first)).toEqual([1, ...pages.slice(0, -1).map(p => p.last + 1)])
    for (const p of pages) expect(bytes(p.text)).toBeLessThanOrEqual(60)
  })

  test('a block too big for a page alone is clipped to fit, marked, and never splits a character', () => {
    const [page, ...rest] = splitPages(['é'.repeat(200)], header, 100)
    expect(rest).toEqual([])
    expect(bytes(page?.text ?? '')).toBeLessThanOrEqual(100)
    // 37 é fill the 74 bytes left after the 19-byte mark and the blank line; the 163 characters after them are counted.
    expect(page?.text).toBe(`E1-1\n${'é'.repeat(37)} …+163 characters\n\n`)
  })

  test('a first block that exactly fills the page is kept whole, not clipped', () => {
    const block = 'a'.repeat(12 - header(1, 1).length)
    const [page, ...rest] = splitPages([block], header, 12)
    expect(rest).toEqual([])
    expect(page?.text).toBe(header(1, 1) + block)
  })

  test('a limit too small for the cut mark keeps nothing of the block, and no page passes its limit', () => {
    const block = 'é'.repeat(200)
    // The mark that counts 200 characters and the blank line after it take 21 bytes, and the header 5: a limit of 26 holds the mark alone, and one byte less holds nothing of the block.
    expect(splitPages([block], header, 26)).toEqual([{ first: 1, last: 1, text: 'E1-1\n …+200 characters\n\n' }])
    expect(splitPages([block], header, 25)).toEqual([{ first: 1, last: 1, text: 'E1-1\n' }])
    for (let limit = header(1, 1).length; limit <= 60; limit++) expect(bytes(splitPages([block], header, limit)[0]?.text ?? '')).toBeLessThanOrEqual(limit)
  })
})

describe('pageFrom', () => {
  // 'é' is two bytes: a 7,000-character entry is 14,000 bytes, so each of these entries is a page of its own.
  const big = (n: number) => entryBlock(n, 'é'.repeat(7000))
  const small = (n: number) => entryBlock(n, `entry ${n}`)

  test('entries that fit one page are one page, numbered from the first, and it names no next page', () => {
    const blocks = [small(1), small(2), small(3)]
    expect(pageFrom('List', blocks, 1)).toEqual({ first: 1, last: 3, text: `List: entries 1-3 of 3\n\n${blocks.join('')}` })
  })

  test('a page that starts at `from` is numbered as the whole list numbers it, and names the next page', () => {
    const blocks = [big(1), big(2), big(3), big(4)]
    expect(pageFrom('List', blocks, 2)).toEqual({ first: 2, last: 2, text: `List: entries 2-2 of 4\nnext page: from=3\n\n${blocks[1]}` })
  })

  test('a page that ends the list is numbered to its last entry, so the entry after it is one past the list', () => {
    const blocks = [big(1), small(2), small(3)]
    expect(pageFrom('List', blocks, 1)).toMatchObject({ first: 1, last: 3 })
    expect(pageFrom('List', blocks, 2)).toMatchObject({ first: 2, last: 3 })
  })

  test('a walk that resumes at the entry after each page covers every entry once, in order', () => {
    const blocks = [big(1), big(2), small(3), big(4), small(5), small(6)]
    const walked: number[][] = []
    for (let from = 1; from <= blocks.length; ) {
      const page = pageFrom('List', blocks, from)
      walked.push([page?.first ?? 0, page?.last ?? 0])
      from = (page?.last ?? blocks.length) + 1
    }
    expect(walked).toEqual([[1, 1], [2, 3], [4, 6]])
  })

  test('a `from` past the last entry, or a list with no entries, has no page', () => {
    expect(pageFrom('List', [small(1)], 2)).toBeUndefined()
    expect(pageFrom('List', [], 1)).toBeUndefined()
  })

  test('a slice of entries 41-80 is paged as 41-80: each header names recorded numbers, the total is the list\'s last number, and the next `from` is a recorded number', () => {
    const blocks = [big(41), big(42), big(43), big(44)]
    expect(pageFrom('List', blocks, 41)).toEqual({ first: 41, last: 41, text: `List: entries 41-41 of 44\nnext page: from=42\n\n${blocks[0]}` })
    expect(pageFrom('List', blocks, 44)).toEqual({ first: 44, last: 44, text: `List: entries 44-44 of 44\n\n${blocks[3]}` })
    const all = Array.from({ length: 40 }, (_, i) => small(41 + i))
    expect(pageFrom('List', all, 41)).toEqual({ first: 41, last: 80, text: `List: entries 41-80 of 80\n\n${all.join('')}` })
  })

  test('a `from` is a recorded number: one inside the list begins at that entry, one below the first begins at the first, and one past the last has no page', () => {
    const blocks = [small(41), small(42), small(43)]
    expect(pageFrom('List', blocks, 42)).toMatchObject({ first: 42, last: 43 })
    expect(pageFrom('List', blocks, 1)).toMatchObject({ first: 41, last: 43 })
    expect(pageFrom('List', blocks, 43)).toMatchObject({ first: 43, last: 43 })
    expect(pageFrom('List', blocks, 44)).toBeUndefined()
  })

  test('a walk that resumes at the entry after each page covers every entry of a list numbered from 41 once, in order', () => {
    const blocks = [big(41), big(42), small(43), big(44), small(45), small(46)]
    const walked: number[][] = []
    for (let from = 41; from <= 46; ) {
      const page = pageFrom('List', blocks, from)
      walked.push([page?.first ?? 0, page?.last ?? 0])
      from = (page?.last ?? 46) + 1
    }
    expect(walked).toEqual([[41, 41], [42, 43], [44, 46]])
  })
})

describe('pageOf', () => {
  test('is the text of the page `pageFrom` finds, and empty where it finds none', () => {
    const blocks = [entryBlock(1, 'a'), entryBlock(2, 'b')]
    expect(pageOf('List', blocks, 2)).toBe(pageFrom('List', blocks, 2)?.text)
    expect(pageOf('List', blocks, 2)).toBe('List: entries 2-2 of 2\n\n[2] b\n\n')
    expect(pageOf('List', blocks, 3)).toBe('')
  })
})

describe('the page size', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length

  test('a page is at most 16,000 bytes', () => {
    expect(PAGE_BYTES).toBe(16_000)
  })

  test('a page of exactly 16,000 bytes, header included, keeps its entry whole, and one byte more clips the entry with the count of characters cut', () => {
    // A one-entry list titled `List` has a 24-byte header, and the entry's number and blank line take 6 more.
    const fits = entryBlock(1, 'a'.repeat(15_970))
    expect(bytes(pageOf('List', [fits], 1))).toBe(16_000)
    expect(pageOf('List', [fits], 1)).toBe(`List: entries 1-1 of 1\n\n${fits}`)
    const body = 'a'.repeat(15_971)
    const page = pageOf('List', [entryBlock(1, body)], 1)
    expect(bytes(page)).toBeLessThanOrEqual(16_000)
    const [, kept, cut] = /^List: entries 1-1 of 1\n\n\[1\] (a*) …\+(\d+) characters\n\n$/.exec(page) ?? []
    expect((kept ?? '').length + Number(cut)).toBe(body.length)
  })

  test('no page of a list of entries of every size, some over a page alone, exceeds 16,000 bytes, and the walk ends at the last entry', () => {
    // Entry n holds (n - 1) * 997 % 12,000 two-byte characters: from none to 23,928 bytes.
    const blocks = Array.from({ length: 60 }, (_, i) => entryBlock(i + 1, 'é'.repeat((i * 997) % 12_000)))
    expect(blocks.some(block => bytes(block) > 16_000)).toBe(true)
    const pages: number[] = []
    for (let from = 1; from <= blocks.length; ) {
      const page = pageFrom('List', blocks, from)
      expect(page).toBeDefined()
      if (page === undefined) break
      expect(bytes(page.text)).toBeLessThanOrEqual(16_000)
      pages.push(page.last)
      from = page.last + 1
    }
    expect(pages.length).toBeGreaterThan(5)
    expect(pages[pages.length - 1]).toBe(60)
  })
})

describe('editedLines', () => {
  const ok = (n: number, tool: string, path: string, agent?: string) => entryBlock(n, toolLine({ tool, input: tool === 'NotebookEdit' ? { notebook_path: path } : { file_path: path }, agent, text: 'ok', isError: false }))

  test('lists each path edited once, in first-edit order, whichever edit tool or agent made it', () => {
    const blocks = [
      entryBlock(1, 'USER: fix'),
      ok(2, 'Edit', 'a.ts'),
      ok(3, 'Write', 'b.ts', 'sub1 (Explore, scan)'),
      ok(4, 'Edit', 'a.ts'),
      ok(5, 'NotebookEdit', 'n.ipynb'),
      ok(6, 'Write', 'b.ts'),
    ]
    expect(editedLines(blocks)).toEqual(['Paths the record edits, first edit first: "a.ts", "b.ts", "n.ipynb".'])
  })

  test('a failed edit, a read and a record with no successful edit add nothing', () => {
    const failed = entryBlock(2, toolLine({ tool: 'Edit', input: { file_path: 'x.ts' }, text: 'no match', isError: true }))
    const read = entryBlock(3, toolLine({ tool: 'Read', input: { file_path: 'r.ts' }, text: 'ok', isError: false }))
    const bash = entryBlock(4, toolLine({ tool: 'Bash', input: { command: 'echo a > w.ts' }, text: '', isError: false }))
    expect(editedLines([entryBlock(1, 'USER: fix'), failed, read, bash])).toEqual([])
    expect(editedLines([])).toEqual([])
    expect(editedLines([entryBlock(1, 'USER: fix'), failed, ok(5, 'Edit', 'a.ts')])).toEqual(['Paths the record edits, first edit first: "a.ts".'])
  })

  test('an entry that only looks like an edit line adds nothing', () => {
    const quoted = [
      entryBlock(1, 'USER: TOOL Edit(file_path="u.ts" {}) -> ok'),
      entryBlock(2, 'ASSISTANT: ran\nTOOL Edit(file_path="a.ts" {}) -> ok'),
      entryBlock(3, toolLine({ tool: 'Bash', input: { command: 'TOOL Edit(file_path="b.ts" {})' }, text: 'TOOL Edit(file_path="c.ts" {})', isError: false })),
      entryBlock(4, toolLine({ tool: 'Bash', input: { command: 'x' }, agent: 'sub1', text: 'ok', isError: false }).replace('Bash', 'Edit')),
    ]
    expect(editedLines(quoted)).toEqual([])
  })

  test('a path with a quote, a comma or a line break is listed as one quoted string', () => {
    const odd = 'a "b",\nc.ts'
    expect(editedLines([ok(1, 'Edit', odd)])).toEqual([`Paths the record edits, first edit first: ${JSON.stringify(odd)}.`])
  })

  test('the list stops at the cap and says how many paths it left out', () => {
    const blocks = Array.from({ length: EDITED_PATHS_CAP + 1 }, (_, i) => ok(i + 1, 'Edit', `f${i + 1}.ts`))
    const [line] = editedLines(blocks)
    expect(EDITED_PATHS_CAP).toBe(20)
    expect(line).toBe(`Paths the record edits, first edit first: ${Array.from({ length: 20 }, (_, i) => `"f${i + 1}.ts"`).join(', ')}. 1 more left out.`)
    expect(editedLines(blocks.slice(0, 20))[0]).not.toContain('left out')
    expect(editedLines([...blocks, ...blocks, ok(99, 'Edit', 'last.ts')])[0]).toMatch(/\. 2 more left out\.$/)
  })

  test('a block still holds its path after a renumbering', () => {
    expect(editedLines([ok(1, 'Edit', 'a.ts').replace(/^\[\d+\] /, '[57] ')])).toEqual(['Paths the record edits, first edit first: "a.ts".'])
  })
})

describe('isShip', () => {
  test('a gh pr merge, git push or git merge, alone or among other commands, ships', () => {
    for (const command of ['gh pr merge 26 --merge', 'git push origin x', 'git merge main', 'git push', 'cd ~/repo && gh pr merge 9', 'make test; git push', 'false || git push', 'make test\ngit push', 'make test | git push', 'git  push', '\tgit push', 'git push && echo done', 'echo done && gh pr merge 3 --squash', 'make\r\ngit push\r\n']) {
      expect(isShip(command)).toBe(true)
    }
  })

  test('a git -C <dir> and environment assignments may come before the words', () => {
    for (const command of ['git -C repo merge main', 'git -C repo push', 'git -C "my repo" push origin x', 'FOO=1 git push', 'A=1 B="two words" gh pr merge 9', 'FOO=1 git -C repo push', 'git -C a -C b push', 'cd x && FOO=1 gh pr merge 9']) {
      expect(isShip(command)).toBe(true)
    }
  })

  test('a command that only names a ship does not ship', () => {
    for (const command of ['echo "git push"', "echo 'gh pr merge 9'", 'echo git push', 'git merge-base a b', 'git commit -m "git push now"', 'git commit -m "tidy && git push"', 'git commit -m "tidy; git push"', 'git log --grep="gh pr merge"', 'grep -r "git merge" .', 'cat notes.md | grep git push', 'git status', 'git pull', 'git -C repo status', 'gh pr view 9', 'gh pr merge-queue', '# git push', 'echo "say \\"hi\\" && git push"', 'echo "git push', '', ' ; && | ']) {
      expect(isShip(command)).toBe(false)
    }
  })

  test('git and gh options before the subcommand, command prefixes, subshells, a background & and a continued line are read past', () => {
    for (const command of ['git -c core.hooksPath=/dev/null push', 'git --no-pager push', 'git --git-dir .git push', 'git --git-dir=.git merge main', 'gh -R owner/repo pr merge 9', 'gh --repo owner/repo pr merge 9', '(cd repo && git push)', '{ git push; }', 'env FOO=1 git push', 'command git push', 'time git push', 'if git push; then echo ok; fi', 'sleep 1 & git push', 'git \\\n  push origin x', 'git push 2>&1 | tail -5']) {
      expect(isShip(command)).toBe(true)
    }
    for (const command of ['git -c push.default=x status', 'gh -R push pr view 9', 'git --git-dir push status', 'echo "(git push)"', 'git commit -m "a & git push"']) {
      expect(isShip(command)).toBe(false)
    }
  })

  test('the options and operands of sudo, env, nice and timeout are read past, and a value they take is no command', () => {
    for (const command of ['sudo git push', 'sudo -u deploy git push', 'sudo -E -H -u deploy -g staff git push origin x', 'sudo --user deploy git push', 'sudo --user=deploy git merge main', 'sudo -n -- git push', 'sudo FOO=1 gh pr merge 9', 'env -i git push', 'env -i FOO=1 git push', 'env -u HOME git push', 'env -C repo git push', 'env --unset HOME gh pr merge 9', 'nice git push', 'nice -n 10 git push', 'nice -n -5 gh pr merge 9', 'nice -10 git merge main', 'timeout 60 git push', 'timeout -k 5 60 git push', 'timeout --foreground -s TERM 30s git merge main', 'timeout --signal=KILL 1m gh pr merge 9', 'sudo -u deploy timeout 60 nice -n 5 env -i GIT_TERMINAL_PROMPT=0 git push', 'time sudo -u deploy git push', 'cd repo && timeout 60 git push']) {
      expect(isShip(command)).toBe(true)
    }
    for (const command of ['sudo -u git push', 'sudo --user git merge main', 'sudo -g git push', 'env -u git push', 'nice -n 5 echo git push', 'timeout 60 git status', 'timeout 60 echo git push', 'nice -n 10 git push --dry-run', 'sudo -u deploy git push -h', 'timeout 60', 'sudo -u deploy', 'nice -n', 'env -i']) {
      expect(isShip(command)).toBe(false)
    }
  })

  test('a shell handed its command as a string, and xargs, are not read past: a ship named in text the shell only quotes, or built from input, is not found', () => {
    for (const command of ['bash -c "git push"', "bash -c 'gh pr merge 9'", 'bash -lc "cd repo && git push origin x"', 'sh -c "git merge main"', 'sudo bash -c "git push"', 'xargs git push', 'echo origin | xargs git push', 'echo origin | xargs -n1 git push', 'timeout 60 xargs git push']) {
      expect(isShip(command)).toBe(false)
    }
  })

  test('a comment and a here-document body are no commands, and a quote in either opens nothing', () => {
    for (const command of ["# don't push yet\ngit push origin main", "cat > notes.md <<'EOF'\nWe don't push yet\nEOF\ngit push", 'cat <<A <<B\nx\nA\ny\nB\ngit push', 'cat<<EOF\nx\nEOF\ngit push', 'cat <<<"x"\ngit push', 'echo a#b && git push']) {
      expect(isShip(command)).toBe(true)
    }
    for (const command of ['git status # then git push', 'cat > s.sh <<EOF\ngit push\nEOF', 'cat > s.sh <<-EOF\n\tgit push\n\tEOF\ngit status', 'cat <<"EOF"\ngh pr merge 9\nEOF']) {
      expect(isShip(command)).toBe(false)
    }
  })

  test('a << inside an arithmetic expression is a shift, and opens no here-document', () => {
    for (const command of ['echo $((1<<2))\ngit push', 'echo $(( 1 << n ))\ngit push', '(( x = 1 << 3 ))\ngit push', 'echo $((1<<2)); cat <<EOF\nx\nEOF\ngit push']) {
      expect(isShip(command)).toBe(true)
    }
    expect(isShip('echo $((1<<2)); cat <<EOF\ngit push\nEOF')).toBe(false)
  })

  test('a git merge that gives up a merge in progress does not ship', () => {
    for (const command of ['git merge --abort', 'git merge --quit', 'git -C repo merge --abort']) expect(isShip(command)).toBe(false)
    expect(isShip('git merge --continue')).toBe(true)
  })

  test('a git push that only reports, and a call for usage, do not ship', () => {
    for (const command of ['git push --dry-run', 'git push -n origin x', 'git -C repo push --dry-run origin x', 'gh pr merge --help', 'gh pr merge -h', 'git push --help', 'git merge -h', 'git --help push', 'cd repo && git push --dry-run']) {
      expect(isShip(command)).toBe(false)
    }
    for (const command of ['git push --force-with-lease', 'git push -u origin x', 'git merge -n main', 'git push --dry-run; git push', 'gh pr merge 9 --body "see -h"']) {
      expect(isShip(command)).toBe(true)
    }
  })

  test('a separator inside quotes does not split the command, and one outside them does', () => {
    expect(isShip('echo "a ; b" && git push')).toBe(true)
    expect(isShip('echo "a ; git push"')).toBe(false)
    expect(isShip("echo 'a && gh pr merge 9'")).toBe(false)
    expect(isShip('echo "a" ; git push')).toBe(true)
  })

  test('a command substitution is read as commands of its own, so a quote in its body opens or closes nothing outside it', () => {
    for (const command of [`git commit -m "$(cat <<'EOF'\nfix the 5" screen\nEOF\n)" && git push`, `git commit -m "$(cat <<'EOF'\nmsg (x) ) done\nEOF\n)"; git push`, 'echo "$(git push)"', 'echo "$(echo (a) ; git push)"', 'echo `git push`', 'echo "`git push`"']) {
      expect(isShip(command)).toBe(true)
    }
    for (const command of [`git commit -m "$(cat <<'EOF'\nsay "a\ngit push\nb" ok\nEOF\n)"`, 'echo "$((1+2)) git push"', 'echo "\\$(git push)"', "echo '$(git push)'", "echo '`git push`'"]) {
      expect(isShip(command)).toBe(false)
    }
  })
})

describe('toolLine, a call that ships', () => {
  const bash = (command: string, over: Partial<Parameters<typeof toolLine>[0]> = {}) => toolLine({ tool: 'Bash', input: { command }, text: 'ok', isError: false, ...over })

  test('carries a SHIP mark ahead of its input', () => {
    expect(bash('gh pr merge 26 --merge', { text: 'Merged' })).toBe('TOOL Bash(SHIP {"command":"gh pr merge 26 --merge"}) -> Merged')
    expect(bash('git push origin x', { agent: 'sub1 (Explore, scan)' })).toBe('TOOL [agent sub1 (Explore, scan)] Bash(SHIP {"command":"git push origin x"}) -> ok')
  })

  test('a ship that failed is marked too: the mark says what the call was, not how it ended', () => {
    expect(bash('git push', { text: 'rejected', isError: true })).toBe('TOOL Bash(SHIP {"command":"git push"}) -> ERROR rejected')
  })

  test('a call that ships nothing, and a tool other than Bash, carry no mark', () => {
    expect(bash('git status')).toBe('TOOL Bash({"command":"git status"}) -> ok')
    expect(toolLine({ tool: 'Write', input: { file_path: 'a.sh', content: 'git push' }, text: 'ok', isError: false })).not.toContain('SHIP')
    expect(toolLine({ tool: 'Agent', input: { command: 'git push', prompt: 'gh pr merge 9' }, text: 'ok', isError: false })).not.toContain('SHIP')
  })

  test('a Bash input with no command string carries no mark', () => {
    expect(toolLine({ tool: 'Bash', input: { command: 5 }, text: 'ok', isError: false })).toBe('TOOL Bash({"command":5}) -> ok')
    expect(toolLine({ tool: 'Bash', input: 'git push', text: 'ok', isError: false })).toBe('TOOL Bash("git push") -> ok')
  })

  test('a compound command over 800 characters is marked whichever part ships, though its recorded input is clipped at 300', () => {
    // The command is 850 characters; `part` starts at `index`, after a command that ships nothing, and a last command ships nothing either.
    const command = (index: number, part: string): string => {
      const head = `echo ${'x'.repeat(index - 9)} && `
      return `${head}${part} && echo ${'z'.repeat(850 - head.length - part.length - 9)}`
    }
    for (const [index, part] of [[320, 'gh pr merge 26 --merge'], [339, 'git push origin x'], [774, 'git merge main']] as const) {
      const text = command(index, part)
      expect(text.length).toBe(850)
      expect(text.indexOf(part)).toBe(index)
      const line = bash(text)
      expect(line.startsWith('TOOL Bash(SHIP {"command":"echo xxx')).toBe(true)
      expect(line).toContain(' …+')
      expect(line).not.toContain(part)
    }
    expect(bash(command(320, 'git status'))).not.toContain('SHIP')
  })
})

describe('toolLine, a gap line in the cut text', () => {
  const FILLER = 'y'.repeat(600)
  const NOTE = '[gap line held in the cut text: '
  const run = (text: string, over: Partial<Parameters<typeof toolLine>[0]> = {}) => toolLine({ tool: 'Bash', input: { command: 'run' }, text, isError: false, ...over })

  test('a gap line the result clip cut away is named on its entry as held in the cut text', () => {
    const text = `${FILLER}\nsmoke run skipped: microphone permission denied\nOK (2 tests)`
    const cut = Array.from(text).length - 500
    expect(run(text)).toBe(`TOOL Bash({"command":"run"}) -> ${'y'.repeat(500)} …+${cut} characters\n${NOTE}smoke run skipped: microphone permission denied]`)
  })

  test('a result with more such lines names the first and counts the rest', () => {
    expect(run(`${FILLER}\nskipped: a\nok\nby design: b\ncaveat: c`).endsWith(`\n${NOTE}skipped: a (+2 more there)]`)).toBe(true)
  })

  test('a call that failed is scanned too', () => {
    expect(run(`${FILLER}\nPermission denied`, { isError: true }).endsWith(`\n${NOTE}Permission denied]`)).toBe(true)
  })

  test('a gap line the clip leaves whole is not named, though the result is cut', () => {
    expect(run(`skipped: a\n${FILLER}`)).toBe(`TOOL Bash({"command":"run"}) -> skipped: a\n${'y'.repeat(489)} …+111 characters`)
  })

  test('a phrase the clip cuts through is named, since the shown text no longer holds it', () => {
    // The phrase starts at character 495 of 512, so the clip keeps `permi`.
    const text = `${'y'.repeat(394)}\n${'z'.repeat(100)}permission denied`
    const line = run(text)
    expect(line).toContain(`${'z'.repeat(100)}permi …+`)
    expect(line.endsWith(`\n${NOTE}${'z'.repeat(100)}permission denied]`)).toBe(true)
  })

  test('a result the clip leaves whole has no note, whatever it holds', () => {
    expect(run('skipped: a\nby design')).toBe('TOOL Bash({"command":"run"}) -> skipped: a\nby design')
    const exact = `${'y'.repeat(492)}\nskipped`
    expect(Array.from(exact).length).toBe(500)
    expect(run(exact)).toBe(`TOOL Bash({"command":"run"}) -> ${exact}`)
  })

  test('a gap line over 200 characters is named cut to 200 characters, the cut mark included', () => {
    const note = run(`${FILLER}\nskipped ${'x'.repeat(300)}`).split('\n').at(-1) ?? ''
    const named = note.slice(NOTE.length, -1)
    expect(Array.from(named).length).toBeLessThanOrEqual(GAP_LINE_CHARS)
    expect(named.startsWith('skipped xxx')).toBe(true)
    expect(named).toMatch(/ …\+\d+ characters$/)
  })

  test('a line is named without the white space around it', () => {
    expect(run(`${FILLER}\n   \tskipped: a  \r`).endsWith(`\n${NOTE}skipped: a]`)).toBe(true)
  })

  test('a tool whose result is source text is not scanned: a read, an edit, a search', () => {
    const inputs: Record<string, unknown> = { Read: { file_path: 'a.ts' }, Edit: { file_path: 'a.ts', old_string: 'a' }, Write: { file_path: 'a.ts' }, NotebookEdit: { notebook_path: 'n.ipynb' }, Grep: { pattern: 'x' }, Glob: { pattern: '*.ts' } }
    for (const [tool, input] of Object.entries(inputs)) {
      expect(toolLine({ tool, input, text: `${FILLER}\ncaveat: the tests were skipped`, isError: false })).not.toContain('gap line')
      expect(toolLine({ tool, input, text: `${FILLER}\ncaveat: the tests were skipped`, isError: true })).not.toContain('gap line')
    }
  })
})

describe('gapsOf', () => {
  const result =(n: number, text: string, over: Partial<Call> = {}) => entryBlock(n, toolLine({ tool: 'Bash', input: { command: 'run' }, text, isError: false, ...over }))
  const PHRASES = ['permission denied', 'was denied', 'has been denied', 'not granted', 'by design', 'caveat', 'skipped', 'did not cover', "didn't cover", 'not covered', 'not measured']

  test('a line of a tool result that holds one of the phrases is a gap line, whatever its case or place in the line', () => {
    for (const phrase of PHRASES) {
      expect(gapsOf([result(1, `2 tests ran, ${phrase} here`)])).toEqual([{ entry: 1, line: `2 tests ran, ${phrase} here` }])
      expect(gapsOf([result(1, phrase.toUpperCase())])).toEqual([{ entry: 1, line: phrase.toUpperCase() }])
    }
    expect(gapsOf([result(1, 'we didn’t cover it')])).toEqual([{ entry: 1, line: 'we didn’t cover it' }])
  })

  test('words that only may mean a gap are not phrases', () => {
    for (const text of ['access denied', 'skip', 'fallback taken', 'permission granted', 'covered', 'designed', 'measured']) expect(gapsOf([result(1, text)])).toEqual([])
  })

  test('a tally of none skipped is not a gap line, and a tally of some is', () => {
    for (const text of ['5 passed, 0 skipped', 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 0', 'skipped 0 tests', 'Failed:     0, Passed:    12, Skipped:     0, Total:    12', '0  skipped', 'Executed 12 tests, with 0 tests skipped and 0 failures', 'OK (skipped=0)', 'Skipped : 0']) expect(gapsOf([result(1, text)])).toEqual([])
    for (const text of ['5 passed, 10 skipped', 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 2', 'skipped: a', 'with 10 tests skipped', 'OK (skipped=3)']) expect(gapsOf([result(1, text)])).toEqual([{ entry: 1, line: text }])
  })

  test('a count written before the word is its own whatever follows it, and a zero after the word is none where a decimal starts', () => {
    for (const text of ['3 skipped 0 failed', '12 tests skipped 0 failed', '10 skipped 0 failed', 'Passed: 4, 2 skipped 0 failed', 'skipped 0.5s', 'Skipped: 0.25', 'smoke run skipped 0.5 s of silence']) expect(gapsOf([result(1, text)])).toEqual([{ entry: 1, line: text }])
    for (const text of ['0 skipped 3 failed', '0 tests skipped 3 failed', 'Skipped: 0.', 'skipped 0, 5 passed']) expect(gapsOf([result(1, text)])).toEqual([])
  })

  test('a tally of none skipped that follows another column\'s number is none skipped, with or without a colon or an equals sign', () => {
    for (const text of ['Passed: 4 Skipped: 0 Failed: 0', 'passed 12  skipped=0', 'Passed: 4 tests Skipped : 0']) expect(gapsOf([result(1, text)])).toEqual([])
    for (const text of ['Passed: 4 Skipped: 2 Failed: 0', 'passed 12  skipped=3']) expect(gapsOf([result(1, text)])).toEqual([{ entry: 1, line: text }])
  })

  test('over the tallies of pytest, jest, node test and TAP, and of columns that put the label or the count first, with a colon or an equals sign after every label, after some of them or after none: a line that counts something skipped is a gap line, and one that counts none is not', () => {
    // The runner or the shape of the line, the line, and whether it is a gap line.
    const lines: [string, string, boolean][] = [
      ['pytest', '=========== 1 failed, 2 passed, 3 skipped in 0.12s ===========', true],
      ['pytest', '====== 2 passed, 1 skipped, 1 warning in 0.34s ======', true],
      ['pytest', 'SKIPPED [1] tests/test_net.py:12: no network', true],
      ['jest', 'Tests:       1 skipped, 2 passed, 3 total', true],
      ['jest', 'Test Suites: 1 skipped, 2 passed, 3 of 4 total', true],
      ['jest', 'Tests:       0 skipped, 2 passed, 2 total', false],
      ['node test', 'ℹ skipped 0', false],
      ['node test', 'ℹ skipped 1', true],
      ['TAP', '# skipped 0', false],
      ['TAP', '# skipped 2', true],
      ['colons', 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 0', false],
      ['colons', 'Passed: 4 Skipped: 0 Failed: 0', false],
      ['colons', 'Passed: 4 Skipped: 2 Failed: 0', true],
      ['equals signs', 'passed 12  skipped=0', false],
      ['equals signs', 'OK (skipped=3)', true],
      ['labels, no colons', 'Passed 4 Skipped 0 Failed 0', false],
      ['labels, no colons', 'passed 12  skipped\t0', false],
      ['labels, no colons', 'ok 5 skipped 0 failed 0', false],
      ['labels, no colons', 'Failed 1 Skipped 0', false],
      ['labels, no colons', 'Passed 4 Failed 1 Skipped 0', false],
      ['labels, no colons', 'Passed 4 Skipped 2 Failed 0', true],
      ['labels, no colons', 'Passed 4 Failed 1 Skipped 2', true],
      ['mixed separators', 'Passed: 4 Skipped 0 Failed 0', false],
      ['mixed separators', 'Passed 4 Skipped: 0 Failed 0', false],
      ['mixed separators', 'Passed: 4 Skipped 0 Failed: 0', false],
      ['mixed separators', 'Passed 4 Skipped=0 Failed 0', false],
      ['mixed separators', 'Passed: 4 Skipped=0', false],
      ['mixed separators', 'Passed=4 Skipped 0 Failed 0', false],
      ['mixed separators', 'passed=12 skipped 0', false],
      ['mixed separators', 'Passed:4 Skipped 0', false],
      ['mixed separators', 'Passed : 4 Skipped 0', false],
      ['mixed separators', 'Passed: 4 Failed 1 Skipped 0', false],
      ['mixed separators', 'Passed 4 Failed: 1 Skipped 0', false],
      ['mixed separators', 'Passed: 4 Failed: 1 Skipped 0', false],
      ['mixed separators', 'ok: 5 skipped 0 failed 0', false],
      ['mixed separators', 'Passed: 4 Skipped 2 Failed 0', true],
      ['mixed separators', 'Passed 4 Skipped: 2 Failed 0', true],
      ['mixed separators', 'Passed 4 Skipped=2 Failed 0', true],
      ['mixed separators', 'Passed=4 Skipped 2 Failed 0', true],
      ['mixed separators', 'passed=12 skipped 3', true],
      ['mixed separators', 'Passed: 4 Failed 1 Skipped 2', true],
      ['mixed separators', 'Passed 4 Failed: 1 Skipped 2', true],
      ['a zero of another column', 'Passed: 4 Failed: 0 Skipped: 2', true],
      ['a zero of another column', 'Passed 4 Failed 0 Skipped 2', true],
      ['a zero of another column', 'Passed: 4 Failed 0 Skipped=2', true],
      ['a zero of another column', 'Failed: 0 Skipped: 2', true],
      ['a zero of another column', 'Passed: 4 Failed: 0 Skipped: 0', false],
      ['a zero of another column', 'Passed 4 Failed 0 Skipped 0', false],
      ['counts first, no commas', '3 skipped 0 failed', true],
      ['counts first, no commas', '12 tests skipped 0 failed', true],
      ['counts first, no commas', '5 passed 3 skipped 0 failed', true],
      ['counts first, no commas', 'PASS     <100ms  2 Passed   1 Skipped   0 Failed   com.example.FooTest', true],
      ['counts first, no commas', 'PASS     <100ms  3 Passed   0 Skipped   0 Failed   com.example.FooTest', false],
      ['decimals', 'skipped 0.5s', true],
      ['decimals', 'Skipped: 0.25', true],
    ]
    for (const [shape, text, gap] of lines) expect({ shape, text, found: gapsOf([result(1, text)]) }).toEqual({ shape, text, found: gap ? [{ entry: 1, line: text }] : [] })
  })

  test('a chain of label counts that a count precedes, or that starts at a label other than passed, failed or ok, is read as counts before the word, and its line is listed', () => {
    expect(gapsOf([result(1, 'Total 5 Passed 4 Skipped 0 Failed 1')])).toEqual([{ entry: 1, line: 'Total 5 Passed 4 Skipped 0 Failed 1' }])
  })

  test('a long run of blanks after the word is read in linear time, whether a separator, a zero or nothing follows the blanks', () => {
    const blanks = ' '.repeat(100_000)
    const from = Date.now()
    for (const tail of ['', `:${blanks}`, 'x', '0']) gapsOf([result(1, `skipped${blanks}${tail}`)])
    expect(Date.now() - from).toBeLessThan(500)
  })

  test('only the lines that hold a phrase are listed, trimmed and in order, each with the number of its entry', () => {
    const blocks = [result(2, 'ok\n  step skipped \nfine'), result(5, 'microphone: Permission denied\n\nOK (2 tests)\nby design')]
    expect(gapsOf(blocks)).toEqual([
      { entry: 2, line: 'step skipped' },
      { entry: 5, line: 'microphone: Permission denied' },
      { entry: 5, line: 'by design' },
    ])
  })

  test('an entry keeps the number its own block carries, wherever the block stands in the list', () => {
    expect(gapsOf([result(7, 'skipped'), result(9, 'caveat')]).map(g => g.entry)).toEqual([7, 9])
    expect(gapsOf([result(1, 'skipped').replace(/^\[\d+\] /, '[41] ')]).map(g => g.entry)).toEqual([41])
  })

  test('an error result is scanned, and the line keeps its ERROR label', () => {
    expect(gapsOf([result(1, 'Permission denied', { isError: true })])).toEqual([{ entry: 1, line: 'ERROR Permission denied' }])
  })

  test('the input of a call, and the agent it ran in, are not scanned', () => {
    expect(gapsOf([result(1, 'ok', { input: { command: 'grep -i caveat notes.md; echo skipped' } })])).toEqual([])
    expect(gapsOf([result(1, 'ok', { agent: 'skipped-1 (by design, caveat)' })])).toEqual([])
  })

  test('an input that holds the arrow of an entry may put the rest of the input in the part that is scanned, and the result is still found', () => {
    const lines = gapsOf([result(1, 'permission denied', { input: { command: 'echo "f(x) -> y"' } })])
    expect(lines.length).toBe(1)
    expect(lines[0]?.line.endsWith('permission denied')).toBe(true)
  })

  test('a subagent\'s result is scanned, and its label is not part of the line', () => {
    expect(gapsOf([result(1, 'skipped it', { agent: 'sub1 (Explore, scan)' })])).toEqual([{ entry: 1, line: 'skipped it' }])
  })

  test('a result of a tool that reads or edits source is not scanned', () => {
    const text = 'caveat: skipped by design'
    const read = entryBlock(1, toolLine({ tool: 'Read', input: { file_path: 'a.ts' }, text, isError: false }))
    const edit = entryBlock(2, toolLine({ tool: 'Edit', input: { file_path: 'a.ts', old_string: 'a' }, text, isError: false }))
    const failedEdit = entryBlock(3, toolLine({ tool: 'Edit', input: { file_path: 'a.ts' }, text, isError: true }))
    const others = ['Write', 'NotebookEdit', 'Grep', 'Glob'].map((tool, i) => entryBlock(4 + i, toolLine({ tool, input: { file_path: 'a.ts', notebook_path: 'n.ipynb', pattern: 'x' }, text, isError: false })))
    expect(gapsOf([read, edit, failedEdit, ...others])).toEqual([])
  })

  test('a result of any other tool is scanned, a shell, an agent and an MCP tool among them', () => {
    const blocks = ['Bash', 'Agent', 'mcp__server__run-it'].map((tool, i) => entryBlock(i + 1, toolLine({ tool, input: {}, text: 'step skipped', isError: false })))
    expect(gapsOf(blocks).map(g => g.entry)).toEqual([1, 2, 3])
  })

  test('a peer\'s hand-back is scanned, bare or in an agent message\'s envelope, and no other prompt is', () => {
    const body = 'microphone: Permission denied\nOK (2 tests)'
    const bare = entryBlock(1, promptEntry('peer', `[Subagent hand-back] scratch-tester done\n${body}`))
    const wrapped = entryBlock(2, promptEntry('peer', `<agent-message from="scratch-tester">\n[Subagent hand-back] scratch-tester done\n${body}`))
    expect(gapsOf([bare, wrapped])).toEqual([{ entry: 1, line: 'microphone: Permission denied' }, { entry: 2, line: 'microphone: Permission denied' }])
    const text = '[Subagent hand-back] scratch-tester done\nskipped by design'
    const note = entryBlock(3, promptEntry('peer', '<agent-message from="auditor-reviewer">\nauditor, review 3:\nthe step was skipped'))
    const others = [entryBlock(4, promptEntry('composer', text)), entryBlock(5, promptEntry('plugin', text)), entryBlock(6, promptEntry('task-notification', text)), entryBlock(7, 'ASSISTANT: caveat'), entryBlock(8, 'INTERRUPTED: skipped'), entryBlock(9, promptEntry('peer', 'a helper said skipped'))]
    expect(gapsOf([note, ...others])).toEqual([])
  })

  test('an entry that only looks like a tool call or a hand-back is not scanned', () => {
    const quoted = [
      entryBlock(1, 'USER: TOOL Bash({}) -> skipped'),
      entryBlock(2, 'ASSISTANT: ran\nTOOL Bash({}) -> caveat'),
      entryBlock(3, 'USER: [Subagent hand-back] x\nskipped'),
      entryBlock(4, 'ASSISTANT: PROMPT (peer): [Subagent hand-back] x\nskipped'),
    ]
    expect(gapsOf(quoted)).toEqual([])
  })

  test('a gap line over 200 characters is cut to 200 characters, the cut mark included', () => {
    const [gap, ...rest] = gapsOf([result(1, `skipped ${'x'.repeat(300)}`)])
    expect(rest).toEqual([])
    expect(Array.from(gap?.line ?? '').length).toBeLessThanOrEqual(GAP_LINE_CHARS)
    expect(gap?.line.startsWith('skipped xxx')).toBe(true)
    expect(gap?.line).toMatch(/ …\+\d+ characters$/)
    expect(GAP_LINE_CHARS).toBe(200)
    // A line of exactly 200 characters is whole.
    const whole = `skipped ${'x'.repeat(192)}`
    expect(gapsOf([result(1, whole)])).toEqual([{ entry: 1, line: whole }])
  })

  test('a gap line the result clip already cut keeps one cut mark, counting every character cut from where it stops to the result\'s end', () => {
    // The result is 2 + 618 characters; its clip shows the first 500, so the gap line's 498 shown characters end in the clip's mark for 120.
    const [gap, ...rest] = gapsOf([result(1, `a\npermission denied ${'y'.repeat(600)}`)])
    expect(rest).toEqual([])
    const line = gap?.line ?? ''
    expect(Array.from(line).length).toBeLessThanOrEqual(GAP_LINE_CHARS)
    expect(line.match(/…/g)?.length).toBe(1)
    const kept = line.replace(/ …\+\d+ characters$/, '')
    expect(line).toBe(`${kept} …+${618 - Array.from(kept).length} characters`)
  })

  test('a gap line the clip cut away is read from the note on its entry, once, with the count of those left', () => {
    const entry = (n: number, text: string) => result(n, text)
    expect(gapsOf([entry(4, `${'y'.repeat(600)}\nsmoke run skipped\nok`)])).toEqual([{ entry: 4, line: 'smoke run skipped', more: 0 }])
    expect(gapsOf([entry(4, `skipped: seen\n${'y'.repeat(600)}\nby design: a\ncaveat: b\nnot covered`)])).toEqual([
      { entry: 4, line: 'skipped: seen' },
      { entry: 4, line: 'by design: a', more: 2 },
    ])
  })

  test('no blocks, and blocks with no gap line, give none', () => {
    expect(gapsOf([])).toEqual([])
    expect(gapsOf([result(1, 'all passed'), entryBlock(2, 'USER: go on')])).toEqual([])
  })
})

describe('shipLines', () => {
  const ship = (n: number, command = 'gh pr merge 9', over: Partial<Parameters<typeof toolLine>[0]> = {}) => entryBlock(n, toolLine({ tool: 'Bash', input: { command }, text: 'Merged', isError: false, ...over }))
  const gap = (n: number, text: string) => entryBlock(n, toolLine({ tool: 'Bash', input: { command: 'run' }, text, isError: false }))
  const SHIPS = (list: string) => `Entries that ship (gh pr merge, git push or git merge), marked SHIP in the record: ${list}.`
  const JUDGE = `Before you answer \`${QUIET}\`, judge each gap line below against scan (e) of the Process audit. The plugin found them by their words alone: dismiss one that is not a pass that measured nothing.`

  test('a record that ships gives the ship entries, the instruction, this record\'s gap lines and the kept ones, each under its own heading', () => {
    const blocks = [entryBlock(1, 'USER: merge it'), gap(2, 'microphone: Permission denied\nOK (2 tests)'), ship(3), ship(4, 'cd ~/repo && git push', { agent: 'sub1' })]
    expect(shipLines(blocks, [{ review: 1, line: 'by design' }, { review: 4, line: 'caveat: unit only' }])).toEqual([
      SHIPS('3, 4'),
      JUDGE,
      'Gap lines in this record, newest last:',
      '- entry 2: microphone: Permission denied',
      'Gap lines kept from earlier records, newest last:',
      '- review 1: by design',
      '- review 4: caveat: unit only',
    ])
  })

  test('a gap line held in the cut text says so, with the count of those left', () => {
    const blocks = [gap(1, `${'y'.repeat(600)}\nskipped: a\nby design: b`), ship(2)]
    expect(shipLines(blocks, [])).toContain('- entry 1, held in the cut text: skipped: a (+1 more there)')
    expect(shipLines([gap(1, `${'y'.repeat(600)}\nskipped: a`), ship(2)], [])).toContain('- entry 1, held in the cut text: skipped: a')
  })

  test('a record that ships with no gap line anywhere says none was found', () => {
    expect(shipLines([entryBlock(1, 'USER: go'), ship(2)], [])).toEqual([SHIPS('2'), 'No gap line was found in this record, and none is kept from earlier ones.'])
  })

  test('only the earlier lines, or only this record\'s, are listed under their own heading', () => {
    expect(shipLines([ship(1)], [{ review: 2, line: 'caveat' }])).toEqual([SHIPS('1'), JUDGE, 'Gap lines kept from earlier records, newest last:', '- review 2: caveat'])
    expect(shipLines([gap(1, 'caveat'), ship(2)], [])).toEqual([SHIPS('2'), JUDGE, 'Gap lines in this record, newest last:', '- entry 1: caveat'])
  })

  test('a record that ships nothing gives no section, whatever it and the kept list hold', () => {
    expect(shipLines([gap(1, 'skipped'), entryBlock(2, 'ASSISTANT: git push is next')], [{ review: 1, line: 'caveat' }])).toEqual([])
    expect(shipLines([], [])).toEqual([])
  })

  test('an entry that only looks like a ship is not one', () => {
    const quoted = [
      entryBlock(1, 'USER: TOOL Bash(SHIP {"command":"git push"}) -> ok'),
      entryBlock(2, 'ASSISTANT: ran\nTOOL Bash(SHIP {"command":"git push"}) -> ok'),
      entryBlock(3, toolLine({ tool: 'Bash', input: { command: 'echo "TOOL Bash(SHIP {})"' }, text: 'TOOL Bash(SHIP {}) -> ok', isError: false })),
      entryBlock(4, toolLine({ tool: 'Write', input: { file_path: 'a.ts' }, text: 'ok', isError: false }).replace('Write', 'Bash(SHIP')),
    ]
    expect(shipLines(quoted, [{ review: 1, line: 'caveat' }])).toEqual([])
  })

  test('the entry numbers are the blocks\' own, and the ship entries stop at the cap with the count of those left out', () => {
    expect(SHIP_ENTRIES_CAP).toBe(20)
    const blocks = Array.from({ length: SHIP_ENTRIES_CAP + 1 }, (_, i) => ship(i + 5, 'git push'))
    expect(shipLines(blocks, [])[0]).toBe(SHIPS(`${Array.from({ length: 20 }, (_, i) => i + 5).join(', ')}. 1 more left out`))
    expect(shipLines(blocks.slice(0, 20), [])[0]).not.toContain('left out')
  })

  test('this record\'s gap lines stop at the newest ten, with the count of the earlier ones left out', () => {
    expect(GAP_LINES_CAP).toBe(10)
    const blocks = [...Array.from({ length: 12 }, (_, i) => gap(i + 1, `skipped ${i + 1}`)), ship(13)]
    const lines = shipLines(blocks, [])
    expect(lines[2]).toBe('Gap lines in this record, newest last (2 earlier left out):')
    expect(lines.slice(3)).toEqual(Array.from({ length: 10 }, (_, i) => `- entry ${i + 3}: skipped ${i + 3}`))
  })

  test('a line this record holds more than once is listed once, as its newest copy, so repeats do not crowd out the other lines', () => {
    const blocks = [gap(1, 'caveat: unit only'), gap(2, 'find: x: Permission denied\n'.repeat(15)), gap(3, 'find: x: Permission denied'), ship(4)]
    expect(shipLines(blocks, []).slice(2)).toEqual(['Gap lines in this record, newest last:', '- entry 1: caveat: unit only', '- entry 3: find: x: Permission denied'])
  })
})

describe('withGapLines', () => {
  const holding = (over: Partial<Conversation> = {}): Conversation => ({ off: false, gapLines: [], ...over }) as unknown as Conversation
  const gap = (n: number, text: string) => entryBlock(n, toolLine({ tool: 'Bash', input: { command: 'run' }, text, isError: false }))

  test('the lines of a record join the list under its review\'s number, newest last', () => {
    const c = holding({ gapLines: [{ review: 1, line: 'caveat' }] })
    expect(withGapLines(c, 2, [gap(1, 'skipped: a'), entryBlock(2, 'USER: go'), gap(3, 'by design\nok\nnot covered')]).gapLines).toEqual([
      { review: 1, line: 'caveat' },
      { review: 2, line: 'skipped: a' },
      { review: 2, line: 'by design' },
      { review: 2, line: 'not covered' },
    ])
  })

  test('a line already in the list is kept once, as the newest copy under the newer review', () => {
    const c = holding({ gapLines: [{ review: 1, line: 'skipped: a' }, { review: 1, line: 'caveat' }] })
    expect(withGapLines(c, 2, [gap(1, 'skipped: a')]).gapLines).toEqual([{ review: 1, line: 'caveat' }, { review: 2, line: 'skipped: a' }])
  })

  test('a line a record holds twice is added once', () => {
    expect(withGapLines(holding(), 3, [gap(1, 'skipped: a'), gap(2, 'by design\nskipped: a')]).gapLines).toEqual([{ review: 3, line: 'by design' }, { review: 3, line: 'skipped: a' }])
  })

  test('the list keeps the ten newest lines', () => {
    expect(GAP_LINES_CAP).toBe(10)
    let c = holding()
    for (let review = 1; review <= 11; review++) c = withGapLines(c, review, [gap(1, `skipped ${review}`)])
    expect(c.gapLines.map(g => g.line)).toEqual(Array.from({ length: 10 }, (_, i) => `skipped ${i + 2}`))
    expect(c.gapLines.map(g => g.review)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(withGapLines(holding(), 1, Array.from({ length: 12 }, (_, i) => gap(i + 1, `caveat ${i + 1}`))).gapLines.map(g => g.line)).toEqual(Array.from({ length: 10 }, (_, i) => `caveat ${i + 3}`))
  })

  test('each line is at most 200 characters', () => {
    const { gapLines } = withGapLines(holding(), 1, [gap(1, `skipped ${'x'.repeat(300)}`)])
    expect(gapLines.length).toBe(1)
    for (const g of gapLines) expect(Array.from(g.line).length).toBeLessThanOrEqual(GAP_LINE_CHARS)
  })

  test('a gap line held in the cut text joins the list as its note names it', () => {
    expect(withGapLines(holding(), 4, [gap(1, `${'y'.repeat(600)}\nsmoke run skipped`)]).gapLines).toEqual([{ review: 4, line: 'smoke run skipped' }])
  })

  test('a gap line held in the cut text keeps the count of those cut away beside it, and a later brief lists it', () => {
    const { gapLines } = withGapLines(holding(), 4, [gap(1, `${'y'.repeat(600)}\nsmoke run skipped\nby design: b\ncaveat: c`)])
    expect(gapLines).toEqual([{ review: 4, line: 'smoke run skipped', more: 2 }])
    expect(shipLines([entryBlock(1, toolLine({ tool: 'Bash', input: { command: 'git push' }, text: 'ok', isError: false }))], gapLines)).toContain('- review 4: smoke run skipped (+2 more there)')
  })

  test('a record with no gap line leaves the conversation as it is', () => {
    const c = holding({ gapLines: [{ review: 1, line: 'caveat' }] })
    expect(withGapLines(c, 2, [gap(1, 'all passed'), entryBlock(2, 'USER: go')])).toBe(c)
  })

  test('a switched-off auditor keeps nothing', () => {
    const c = holding({ off: true })
    expect(withGapLines(c, 1, [gap(1, 'skipped')])).toBe(c)
  })
})
