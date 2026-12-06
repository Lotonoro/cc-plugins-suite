import { describe, expect, test } from 'claude-code/testing'
import type { Conversation } from '../types/index'
import { clip, EDITED_PATHS_CAP, editedLines, entryBlock, isUserKind, PAGE_BYTES, pageFrom, pageOf, promptEntry, splitPages, toolLine, withEntry } from './record'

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
