import { describe, expect, test } from 'claude-code/testing'
import type { Conversation } from '../types/index'
import { QUIET } from './notes'
import { BACKLOG_MARK, budgetOf, bytesOfEntries, clip, EDITED_PATHS_CAP, editedLines, entryBlock, GAP_LINE_CHARS, GAP_LINES_CAP, gapsOf, isShip, isUserKind, markedLive, markedWindow, PAGE_BYTES, pageFrom, pageOf, promptEntry, readWindow, SHIP_ENTRIES_CAP, shipLines, SINCE_MARK, SLICE_BYTES, sliceOf, splitPages, toolLine, windowOf, withEntriesFirst, withEntry, withGapLines } from './record'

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

describe('withEntriesFirst', () => {
  const numbered = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => entryBlock(from + i, `entry ${from + i}`))

  test('a slice of entries 4-6 goes back ahead of its backlog and the entries since, each under the number it was recorded with', () => {
    expect(withEntriesFirst(numbered(4, 6), { blocks: numbered(7, 10) })).toEqual({ blocks: numbered(4, 10) })
    expect(withEntriesFirst(numbered(4, 6), { blocks: [] })).toEqual({ blocks: numbered(4, 6) })
  })

  test('entries a state stored before entries kept their numbers counted from 1 while review entries 1-12 were open are numbered on as 13 and 14, no number twice', () => {
    expect(withEntriesFirst(numbered(1, 12), { blocks: ['[1] TOOL Edit({}) -> ok\n\n', '[2] ASSISTANT: later\n\n'] })).toEqual({ blocks: [...numbered(1, 12), '[13] TOOL Edit({}) -> ok\n\n', '[14] ASSISTANT: later\n\n'] })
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
  type Call = Parameters<typeof toolLine>[0]
  const result = (n: number, text: string, over: Partial<Call> = {}) => entryBlock(n, toolLine({ tool: 'Bash', input: { command: 'run' }, text, isError: false, ...over }))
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
