import { describe, expect, test } from 'claude-code/testing'
import { ROLE_CORPUS } from './corpus'
import { apiErrorLine, fakeEngine, never, settled } from './fakes'
import { PAGE_BYTES, pageFrom } from './record'
import { MARK_CLASS, ROLE_PHRASES, WORD_CLASS, keep } from './standing'
import { NO_FAULT, PROMPT_CHARS, SCAN_TIMEOUT_MS, TAIL_BYTES, digestBlocks, digestOf, faultIn, lineCommand, lookupOf, parsePrompts, parseSearch, perlClassOf, promptsCommand, readFault, readPrompts, refusalFault, renderSearch, reviewerTranscriptPath, searchCommand } from './transcript'

describe('searchCommand', () => {
  test('the term reaches perl as its own argument, matched as quoted text, and no shell runs', () => {
    const argv = searchCommand('/t.jsonl', 'a.*(b)')
    expect(argv.slice(-2)).toEqual(['/t.jsonl', 'a.*(b)'])
    expect(argv[0]).toBe('perl')
    expect(argv).not.toContain('sh')
    expect(argv[3]).toContain('my $re = qr/\\Q$term\\E/i;')
  })

  test('the script prints the window of the digest around the match, as a JSON string, never the whole digest', () => {
    expect(searchCommand('/t.jsonl', 'x')[3]).toContain('print join("\\t", $n, $from, length($digest) - $to, $json->encode(substr($digest, $from, $to - $from))), "\\n";')
  })

  test('the script bounds the window at 100 characters either side of the match', () => {
    const script = searchCommand('/t.jsonl', 'x')[3] ?? ''
    expect(script).toContain('my $from = $at > 100 ? $at - 100 : 0;')
    expect(script).toContain('my $to = $end + 100 < length($digest) ? $end + 100 : length($digest);')
  })

  test('the script skips rows that carry no text before they count or take one of the ten shown, and reads a row whose JSON has white space around the colon of its type', () => {
    const script = searchCommand('/t.jsonl', 'x')[3] ?? ''
    const typed = script.indexOf('next unless $line =~ /"type"\\s*:\\s*"(?:user|assistant)"/;')
    expect(typed).toBeGreaterThan(-1)
    expect(typed).toBeLessThan(script.indexOf('next unless $digest =~ $re;'))
    expect(typed).toBeLessThan(script.indexOf('$total++;'))
  })

  test('the script stops showing at the cap, and counts every matching line', () => {
    const script = searchCommand('/t.jsonl', 'x')[3] ?? ''
    expect(script).toContain('next if $shown >= 10;')
    expect(script).toContain('$total++;')
  })
})

describe('the search matches the text a digest reads', () => {
  test('the script decodes each line and matches on the pieces digestOf joins, never on the raw line', () => {
    const script = searchCommand('/t.jsonl', 'x')[3] ?? ''
    expect(script).toContain('use JSON::PP;')
    expect(script).toContain('my $digest = join("\\n", pieces($row));')
    expect(script).not.toContain('next unless $line =~ $re;')
  })

  test('a tool input is sorted by key in the search, as the digest shows it', () => {
    expect(searchCommand('/t.jsonl', 'x')[3]).toContain('my $canon = JSON::PP->new->allow_nonref->canonical;')
  })
})

describe('lineCommand', () => {
  test('sed prints the line and quits, so it does not read the transcript on past it, in a form BSD sed accepts too', () => {
    expect(lineCommand('/t.jsonl', 4)).toEqual(['sed', '-n', '4{p;q;}', '/t.jsonl'])
  })
})

describe('lookupOf', () => {
  test('a search needs a term of one to 200 characters, and no line or page', () => {
    expect(lookupOf({ search: 'a', line: 1 })).toEqual({ refusal: 'give search or line, not both' })
    expect(lookupOf({})).toEqual({ refusal: 'give search, a term to find, or line, a line number from 1' })
    expect(lookupOf({ search: '' })).toEqual({ refusal: 'search must be a term of one or more characters' })
    expect(lookupOf({ search: 'x'.repeat(201) })).toEqual({ refusal: 'search must be at most 200 characters' })
    expect(lookupOf({ search: 'x'.repeat(200) })).toEqual({ lookup: { kind: 'search', term: 'x'.repeat(200) } })
    expect(lookupOf({ search: 'x', full: true })).toEqual({ refusal: 'full and from belong to a line lookup, not a search' })
  })

  test('a search term with a NUL is refused, since no process can take it as an argument', () => {
    expect(lookupOf({ search: 'a\0b' })).toEqual({ refusal: 'search must not contain a NUL character' })
  })

  test('a line lookup is the bounded digest of page 1 unless full is true', () => {
    expect(lookupOf({ line: 4 })).toEqual({ lookup: { kind: 'line', line: 4, full: false, from: 1 } })
    expect(lookupOf({ line: 4, full: true, from: 2 })).toEqual({ lookup: { kind: 'line', line: 4, full: true, from: 2 } })
  })

  test('a page needs full, a page is a whole number from 1, and full is true or false', () => {
    expect(lookupOf({ line: 4, from: 2 })).toEqual({ refusal: 'from pages a whole line, so it needs full: true' })
    expect(lookupOf({ line: 4, full: true, from: 0 })).toEqual({ refusal: 'from must be a whole entry number, 1 or more' })
    expect(lookupOf({ line: 4, full: 'yes' })).toEqual({ refusal: 'full must be true or false' })
    expect(lookupOf({ line: 0 })).toEqual({ refusal: 'give search, a term to find, or line, a line number from 1' })
    expect(lookupOf({ line: 1.5 })).toEqual({ refusal: 'give search, a term to find, or line, a line number from 1' })
  })
})

describe('parseSearch and renderSearch', () => {
  test('a snippet is read from its JSON string, so a tab or a newline in it reads back whole, and the count row is the last one read', () => {
    expect(parseSearch('3\t5\t6\t"a\\tb\\nc"\ntotal\t1\n')).toEqual({ total: 1, hits: [{ line: 3, before: 5, after: 6, snippet: 'a\tb\nc' }] })
  })

  test('the output a quoted term draws reads back as the text its line shows', () => {
    expect(parseSearch('1\t0\t0\t"USER: Please say \\"hi\\" to the parser."\ntotal\t1\n')).toEqual({ total: 1, hits: [{ line: 1, before: 0, after: 0, snippet: 'USER: Please say "hi" to the parser.' }] })
  })

  test('a hit whose snippet is not a JSON string is not a search result', () => {
    expect(parseSearch('3\t5\t6\tsnip\ntotal\t1\n')).toBeNull()
    expect(parseSearch('3\t5\t6\t42\ntotal\t1\n')).toBeNull()
  })

  test('output with no count is not a search result', () => {
    expect(parseSearch('3\t5\t6\tsnip\n')).toBeNull()
  })

  test('no match says so, and one match reads as one line, with no marker where nothing was cut', () => {
    expect(renderSearch('zz', { total: 0, hits: [] })).toBe('No line of the session transcript matches "zz".')
    expect(renderSearch('x', { total: 1, hits: [{ line: 2, before: 0, after: 0, snippet: 'x' }] })).toBe('1 line matches "x":\nline 2: x')
  })

  test('a cut is named by its side: the count before the snippet, or the count after it', () => {
    expect(renderSearch('x', { total: 1, hits: [{ line: 2, before: 5, after: 0, snippet: 'x' }] })).toBe('1 line matches "x":\nline 2: …+5 characters before x')
    expect(renderSearch('x', { total: 1, hits: [{ line: 2, before: 0, after: 7, snippet: 'x' }] })).toBe('1 line matches "x":\nline 2: x …+7 characters after')
  })
})

describe('digestOf', () => {
  test('a prompt the user typed is USER, and an assistant text and a tool call, and a tool result each carry their label', () => {
    expect(digestOf(JSON.stringify({ type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: 'fix it' } }))).toBe('USER: fix it')
    expect(digestOf(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'on it' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'p.ts' } }] } })))
      .toBe('ASSISTANT: on it\nTOOL Edit({"file_path":"p.ts"})')
    expect(digestOf(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'edited' }] } }))).toBe('TOOL RESULT: edited')
    expect(digestOf(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'no such file' }] }] } }))).toBe('TOOL RESULT (ERROR): no such file')
  })

  test('a tool input reads with its keys sorted at every depth, the one spelling the search reads too', () => {
    const input = { old_string: 'a', file_path: 'p.ts', opts: { z: 1, a: [{ y: 2, x: 3 }] } }
    expect(digestOf(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input }] } })))
      .toBe('TOOL Edit({"file_path":"p.ts","old_string":"a","opts":{"a":[{"x":3,"y":2}],"z":1}})')
  })

  test('a tool result row, shaped as the engine writes it, is a TOOL RESULT and never USER', () => {
    const row = { type: 'user', sourceToolAssistantUUID: 'a1', toolUseResult: { type: 'text' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '1\t# Coding Principles' }] } }
    expect(digestOf(JSON.stringify(row))).toBe('TOOL RESULT: 1\t# Coding Principles')
  })

  test('the plugin\'s submitted note is PROMPT (plugin), not USER', () => {
    const row = { type: 'user', origin: { kind: 'plugin', name: 'auditor' }, promptSource: 'system', message: { role: 'user', content: 'The auditor plugin sent a message:\nauditor, review 1:\nThe conventions say to read the testing guard rules.' } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (plugin): The auditor plugin sent a message:\nauditor, review 1:\nThe conventions say to read the testing guard rules.')
  })

  test('another session\'s message is PROMPT (peer), not USER', () => {
    const row = { type: 'user', isMeta: true, origin: { kind: 'peer', from: 'auditor-reviewer', name: 'auditor-reviewer', handback: true }, promptSource: 'system', message: { role: 'user', content: 'Another Claude session sent a message:\n<agent-message from="auditor-reviewer">\n[Subagent hand-back] The report follows.' } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (peer): Another Claude session sent a message:\n<agent-message from="auditor-reviewer">\n[Subagent hand-back] The report follows.')
  })

  test('a task notification is PROMPT (task-notification), not USER', () => {
    const row = { type: 'user', origin: { kind: 'task-notification', producer: 'session-task', runId: '0mvi9eu9d-4f09ba3d' }, promptSource: 'system', message: { role: 'user', content: '<task-notification>\n<task-id>a4c46e195360a6c37</task-id>\n<status>completed</status>\n<summary>Agent "auditor review" finished</summary>' } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (task-notification): <task-notification>\n<task-id>a4c46e195360a6c37</task-id>\n<status>completed</status>\n<summary>Agent "auditor review" finished</summary>')
  })

  test('the coordinator\'s message is PROMPT (coordinator), not USER', () => {
    const row = { type: 'user', isMeta: true, origin: { kind: 'coordinator' }, promptSource: 'system', message: { role: 'user', content: 'The coordinator sent a message while you were working:\nRe-validation request.' } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (coordinator): The coordinator sent a message while you were working:\nRe-validation request.')
  })

  test('an interrupt marker, which has no origin, is PROMPT (unknown origin), not USER', () => {
    const row = { type: 'user', interruptedMessageId: 'm1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (unknown origin): [Request interrupted by user]')
  })

  test('a system-injected row with no origin is PROMPT (unknown origin), not USER', () => {
    const row = { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>\nYour final report is delivered through SubagentHandback.\n</system-reminder>' } }
    expect(digestOf(JSON.stringify(row))).toBe('PROMPT (unknown origin): <system-reminder>\nYour final report is delivered through SubagentHandback.\n</system-reminder>')
  })

  test('a row with no text says so, and a line that is not JSON has no digest', () => {
    expect(digestOf(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }] } }))).toBe('(no text in this row)')
    expect(digestOf('not json')).toBeNull()
  })
})

describe('digestBlocks', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length
  // The widest title the lookup gives a page: a line number of twelve digits.
  const TITLE = 'Line 999999999999 of the session transcript'

  test('a digest that fits one chunk is one entry, numbered 1', () => {
    expect(digestBlocks('USER: fix it')).toEqual(['[1] USER: fix it\n\n'])
  })

  test('a digest of 4-byte characters is cut into chunks that each fit one page whole: none is clipped, and no surrogate pair is split', () => {
    // 16,000 four-byte characters: every chunk but the last is a full one.
    const digest = '😀'.repeat(16_000)
    const blocks = digestBlocks(digest)
    expect(blocks.length).toBeGreaterThan(3)
    const chunks: string[] = []
    for (const [i, block] of blocks.entries()) {
      const page = pageFrom(TITLE, blocks, i + 1)
      expect(page).toMatchObject({ first: i + 1, last: i + 1 })
      expect(page?.text.endsWith(block)).toBe(true)
      expect(bytes(page?.text ?? '')).toBeLessThanOrEqual(PAGE_BYTES)
      const chunk = block.slice(`[${i + 1}] `.length, -2)
      expect(Array.from(chunk).every(char => char === '😀')).toBe(true)
      chunks.push(chunk)
    }
    expect(chunks.join('')).toBe(digest)
  })

  test('a full chunk fills its page to within the 200 bytes kept for framing', () => {
    const blocks = digestBlocks('😀'.repeat(16_000))
    for (let n = 1; n < blocks.length; n++) expect(PAGE_BYTES - bytes(pageFrom(TITLE, blocks, n)?.text ?? '')).toBeLessThan(200)
  })
})

describe('promptsCommand', () => {
  const script = (): string => promptsCommand('/t.jsonl')[2] ?? ''

  // The first command of a process is the one that sweeps the classes (`perlClassOf`), so this test, which does nothing else, is the first to build the script and gives the time of the sweep.
  test('the script holds the word class and the mark class swept from the regexes of standing.ts, as ranges of escapes', () => {
    expect(script()).toContain('my $in_word = qr/[\\x{30}-\\x{39}\\x{41}-\\x{5a}\\x{5f}\\x{61}-\\x{7a}\\x{aa}\\x{ba}\\x{c0}-\\x{d6}')
    expect(script()).toContain('my $in_mark = qr/[\\x{300}-\\x{36f}')
  })

  test('the file reaches perl as its own argument, and no shell runs', () => {
    const argv = promptsCommand('/t.jsonl')
    expect(argv[0]).toBe('perl')
    expect(argv.slice(-2)).toEqual(['--', '/t.jsonl'])
    expect(argv).not.toContain('sh')
  })

  test('a path with no file prints nothing and exits 0, before the script opens a file', () => {
    expect(script()).toContain('exit 0 unless -e $file;')
    expect(script().indexOf('exit 0 unless -e $file;')).toBeLessThan(script().indexOf('open(my $fh'))
  })

  test('a line that holds no user kind is skipped before it is decoded, and a row whose JSON has white space around the colon of its kind is not', () => {
    const skip = 'next unless $line =~ /"kind"\\s*:\\s*"(?:human|composer|bridge|sdk)"/;'
    expect(script()).toContain(skip)
    expect(script().indexOf(skip)).toBeLessThan(script().indexOf('$json->decode($line)'))
  })

  test('the user kinds are the ones the search labels USER', () => {
    const kinds = 'qw(human composer bridge sdk)'
    expect(searchCommand('/t.jsonl', 'x')[3]).toContain(kinds)
    expect(script()).toContain(kinds)
  })

  test('a prompt is the text of a user row, by the origin the row carries, which is a string or the text blocks of an array', () => {
    expect(script()).toContain("if ($type eq 'user') {")
    expect(script()).toContain("return '' unless is_user($row->{origin})")
    expect(script()).toContain('return prompt_text(is_record($row->{message}) ? $row->{message}{content} : undef);')
    expect(script()).toContain(`return join("\\n", map { text_of($_->{text}) } grep { is_record($_) && text_of($_->{type}) eq 'text' } @$content);`)
  })

  test('a prompt is also the text of the attachment of a queued command, by the origin the attachment carries', () => {
    expect(script()).toContain("return '' unless $type eq 'attachment' && is_record($attachment) && text_of($attachment->{type}) eq 'queued_command';")
    expect(script()).toContain("return '' unless is_user($attachment->{origin})")
    expect(script()).toContain('return prompt_text($attachment->{prompt});')
  })

  test('a row marked meta, where its type carries the mark, and a compaction summary are left out', () => {
    expect(script()).toContain("return '' unless is_user($row->{origin}) && !is_true($row->{isMeta}) && !is_true($row->{isCompactSummary});")
    expect(script()).toContain("return '' unless is_user($attachment->{origin}) && !is_true($attachment->{isMeta});")
  })

  test('a text that opens with a slash command\'s or a local command\'s record is left out', () => {
    expect(script()).toContain("next if $text eq '' || $text =~ /^<(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/;")
  })

  test('each prompt is printed as its original length and its first 8,000 characters as a JSON string, the newest first', () => {
    expect(PROMPT_CHARS).toBe(8_000)
    expect(script()).toContain('my $clip = substr($text, 0, 8000);')
    expect(script()).toContain('push @prompts, join("\\t", length($text), $json->encode($clip));')
    expect(script()).toContain('print "$_\\n" for reverse @prompts;')
  })
})

// The classes of perl are swept from the classes of the regexes of standing.ts, and read back here as regexes of the engine: each `\x{h}` escape of perl is the `\u{h}` of a regex with the `u` flag.
describe('the classes of perl', () => {
  const classOf = (body: string): RegExp => new RegExp(`^[${body}]$`, 'u')
  const readBack = (perl: string): RegExp => classOf(perl.replace(/\\x\{([0-9a-f]+)\}/g, '\\u{$1}'))

  for (const [what, source] of [['the word class', WORD_CLASS], ['the mark class', MARK_CLASS]] as const) {
    test(`${what} of perl holds the code points the class of the regex holds, each of the 1,114,112 of them`, () => {
      const swept = readBack(perlClassOf(source))
      const own = classOf(source)
      let held = 0
      let differing = 0
      for (let point = 0; point <= 0x10ffff; point++) {
        const char = String.fromCodePoint(point)
        const inside = own.test(char)
        if (inside) held++
        if (swept.test(char) !== inside) differing++
      }
      expect(differing).toBe(0)
      // A class that held nothing would equal an empty sweep.
      expect(held).toBeGreaterThan(1000)
    })
  }

  test('a class is written as ranges in order, a lone code point as itself, and its first and last code points of all are held', () => {
    expect(perlClassOf('a-cx\\u{e9}')).toBe('\\x{61}-\\x{63}\\x{78}\\x{e9}')
    expect(perlClassOf('\\u{0}-\\u{2}')).toBe('\\x{0}-\\x{2}')
    expect(perlClassOf('\\u{10fffe}-\\u{10ffff}')).toBe('\\x{10fffe}-\\x{10ffff}')
  })
})

// The scan finds the first prompt that states a role, which the quotes keep through every prompt after it, so that an output the engine cut still holds it. The matcher is the word-edge rule of standing.ts carried to perl: the phrases spelled from ROLE_PHRASES, the right edge a lookahead over the swept classes, the left edge a walk back over the marks.
describe('the first role prompt', () => {
  const script = (): string => promptsCommand('/t.jsonl')[2] ?? ''

  // The role phrases of standing.ts as the script spells them: each letter in both cases, and a character outside ASCII as an escape, so that the text of the script is ASCII.
  const SPELLED = [
    '[yY][oO][uU] [aA][rR][eE] [tT][hH][eE]',
    "[yY][oO][uU]['\\x{2019}][rR][eE] [tT][hH][eE]",
    '[yY][oO][uU] [aA][rR][eE] [nN][oO][wW]',
    '[yY][oO][uU][rR] [rR][oO][lL][eE]',
    '[yY][oO][uU][rR] [jJ][oO][bB] [iI][sS]',
    '[aA][cC][tT] [aA][sS]',
  ]

  test('the matcher is the role phrases of standing.ts, each letter in both cases, followed by the right edge of a word', () => {
    expect(ROLE_PHRASES).toHaveLength(SPELLED.length)
    expect(script()).toContain(`my $role = qr/(?:${SPELLED.join('|')})(?!$in_word|$in_mark)/;`)
  })

  test('no standing phrase is in the matcher: only a role is looked for', () => {
    for (const spelled of ['[fF][rR][oO][mM] [nN][oO][wW]', '[gG][oO][iI][nN][gG] [fF][oO][rR][wW][aA][rR][dD]', '[sS][tT][aA][nN][dD][iI][nN][gG]']) expect(script()).not.toContain(spelled)
  })

  test('the left edge is read by a walk back over the marks with no bound on their number, since a lookbehind of perl holds at most 255 characters', () => {
    expect(script()).not.toContain('(?<')
    expect(script()).toContain(
      [
        'sub stands_alone {',
        '  my ($text, $at) = @_;',
        '  while ($at > 0) {',
        '    my $char = substr($text, --$at, 1);',
        '    return 0 if $char =~ $in_word;',
        '    return 1 unless $char =~ $in_mark;',
        '  }',
        '  return 1;',
        '}',
      ].join('\n'),
    )
  })

  test('a phrase that does not stand alone does not end the search: the next start follows its first character', () => {
    expect(script()).toContain(
      [
        'sub is_role {',
        '  my ($text) = @_;',
        '  while ($text =~ /$role/g) {',
        '    my $at = $-[0];',
        '    return 1 if stands_alone($text, $at);',
        '    pos($text) = $at + 1;',
        '  }',
        '  return 0;',
        '}',
      ].join('\n'),
    )
  })

  test('the matcher reads the text the scan prints, the first 8,000 characters, of the prompts the scan keeps', () => {
    const text = script()
    expect(text).toContain('$role_at = @prompts if !defined $role_at && is_role($clip);')
    expect(text.indexOf("next if $text eq '' ||")).toBeLessThan(text.indexOf('my $clip = substr($text, 0, 8000);'))
    expect(text.indexOf('my $clip = substr($text, 0, 8000);')).toBeLessThan(text.indexOf('$role_at = @prompts'))
    expect(text.indexOf('$role_at = @prompts')).toBeLessThan(text.indexOf('push @prompts, '))
  })

  test('the first role prompt is printed before the rows: `role`, a tab, how many prompts are newer than it, a tab and its own row', () => {
    const text = script()
    expect(text).toContain(`print join("\\t", 'role', $#prompts - $role_at, $prompts[$role_at]), "\\n" if defined $role_at;`)
    expect(text.indexOf("'role', $#prompts - $role_at")).toBeLessThan(text.indexOf('print "$_\\n" for reverse @prompts;'))
  })
})

describe('the role corpus', () => {
  // The text the scan prints of a prompt: its first PROMPT_CHARS characters.
  const seenBy = (text: string): string => Array.from(text).slice(0, PROMPT_CHARS).join('')

  test('each case gives the verdict the corpus says, by the matcher of standing.ts over the text the scan prints', () => {
    const wrong = ROLE_CORPUS.filter(c => keep([], seenBy(c.text)).some(quote => quote.role) !== c.role).map(c => c.name)
    expect(wrong).toEqual([])
  })

  test('each case has a name of its own, and each verdict has many cases', () => {
    expect(new Set(ROLE_CORPUS.map(c => c.name)).size).toBe(ROLE_CORPUS.length)
    expect(ROLE_CORPUS.filter(c => c.role).length).toBeGreaterThan(40)
    expect(ROLE_CORPUS.filter(c => !c.role).length).toBeGreaterThan(40)
  })

  test('the corpus holds runs of marks before a phrase on both sides of the 255 characters that perl bounds a lookbehind at', () => {
    const names = ROLE_CORPUS.map(c => c.name)
    for (const count of ['254', '255', '256', '300', '1,000']) for (const after of ['a letter', 'a space']) expect(names).toContain(`${count} marks after ${after}`)
  })

  test('the corpus holds texts longer than the 8,000 characters the scan prints, whose verdict is that of the characters it prints', () => {
    const longer = ROLE_CORPUS.filter(c => Array.from(c.text).length > PROMPT_CHARS)
    expect(longer.map(c => c.role)).toEqual([true, true, false, false, true])
  })
})

describe('parsePrompts', () => {
  const row = (length: number, text: string): string => `${length}\t${JSON.stringify(text)}\n`

  test('a row is the prompt\'s original length, a tab and its text as a JSON string; the script prints the newest first and the prompts come back oldest first', () => {
    expect(parsePrompts(`${row(30, 'third')}${row(12, 'second')}${row(10_000, 'first')}`, false)).toEqual([{ text: 'first', length: 10_000 }, { text: 'second', length: 12 }, { text: 'third', length: 30 }])
  })

  test('a tab, a newline, a quote and a line separator in a text read back whole', () => {
    const text = `a\tb\nc "d"${String.fromCharCode(0x2028)}e`
    expect(parsePrompts(row(Array.from(text).length, text), false)).toEqual([{ text, length: Array.from(text).length }])
  })

  test('no output is no prompts, cut or not', () => {
    expect(parsePrompts('', false)).toEqual([])
    expect(parsePrompts('', true)).toEqual([])
  })

  test('a row that does not read leaves no output to use: a length that is no whole number, no tab, a text that is no JSON string', () => {
    for (const bad of ['x\t"a"\n', '-1\t"a"\n', '1.5\t"a"\n', '\t"a"\n', '3 "a"\n', '3\ta\n', '3\t42\n', '3\t"a\n', 'total\t0\n']) expect(parsePrompts(bad, false)).toBeNull()
    expect(parsePrompts(`${row(1, 'ok')}x\t"a"\n`, false)).toBeNull()
    expect(parsePrompts(`${row(1, 'ok')}x\t"a"\n`, true)).toBeNull()
  })

  test('output whose last row has no line end is not whole, unless the engine cut it, and then that row is read, as its text is whole', () => {
    const unended = `${row(5, 'newer')}${row(5, 'older').slice(0, -1)}`
    expect(parsePrompts(unended, false)).toBeNull()
    expect(parsePrompts(unended, true)).toEqual([{ text: 'older', length: 5 }, { text: 'newer', length: 5 }])
  })

  test('output the engine cut at any length of its last row reads that row from the end of its text on, and drops the part of it before: a quote inside the text does not end it', () => {
    const text = 'say "hi" \\ and\ttab'
    const last = row(Array.from(text).length, text)
    const wrong: number[] = []
    for (let at = 0; at <= last.length; at++) {
      const read = parsePrompts(`${row(5, 'newer')}${last.slice(0, at)}`, true)
      const wanted = at < last.length - 1 ? [{ text: 'newer', length: 5 }] : [{ text, length: Array.from(text).length }, { text: 'newer', length: 5 }]
      if (JSON.stringify(read) !== JSON.stringify(wanted)) wrong.push(at)
    }
    expect(wrong).toEqual([])
  })

  test('output the engine cut keeps its whole rows, the newest, and leaves the part of a row at its end', () => {
    expect(parsePrompts(`${row(5, 'newest')}${row(5, 'newer')}6\t"ol`, true)).toEqual([{ text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
    expect(parsePrompts(row(5, 'newest'), true)).toEqual([{ text: 'newest', length: 5 }])
  })

  // The row that opens the output where a prompt states a role: `role`, a tab, how many prompts are newer than it, a tab, and the prompt's own row.
  const roleRow = (newer: number, length: number, text: string): string => `role\t${newer}\t${row(length, text)}`

  test('a role row opens the output, and the prompt it names, which the rows hold, is read once, in its place', () => {
    expect(parsePrompts(`${roleRow(1, 5, 'older')}${row(5, 'newer')}${row(5, 'older')}`, false)).toEqual([{ text: 'older', length: 5 }, { text: 'newer', length: 5 }])
  })

  test('output the engine cut that left the role prompt out of its rows gives it first, as the oldest, before the rows that were whole', () => {
    expect(parsePrompts(`${roleRow(9, 12, 'first role')}${row(5, 'newest')}${row(5, 'newer')}6\t"ol`, true)).toEqual([{ text: 'first role', length: 12 }, { text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
  })

  test('a role prompt whose row is the one the cut broke is out of the rows, and one whose row is whole is not', () => {
    expect(parsePrompts(`${roleRow(2, 6, 'broken')}${row(5, 'newest')}${row(5, 'newer')}6\t"bro`, true)).toEqual([{ text: 'broken', length: 6 }, { text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
    expect(parsePrompts(`${roleRow(1, 5, 'newer')}${row(5, 'newest')}${row(5, 'newer')}6\t"bro`, true)).toEqual([{ text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
  })

  test('a cut right after the role row gives the role prompt alone, and a cut inside it gives none', () => {
    expect(parsePrompts(roleRow(3, 4, 'role'), true)).toEqual([{ text: 'role', length: 4 }])
    expect(parsePrompts(`${roleRow(3, 4, 'role')}2\t"`, true)).toEqual([{ text: 'role', length: 4 }])
    expect(parsePrompts('role\t3\t4\t"ro', true)).toEqual([])
  })

  test('a role row that does not read leaves no output to use: a count that is no whole number, a row that is no row, or a role row that is not the first', () => {
    for (const bad of ['role\t\t5\t"a"\n', 'role\tx\t5\t"a"\n', 'role\t-1\t5\t"a"\n', 'role\t1.5\t5\t"a"\n', 'role\t1\n', 'role\t1\t5\n', 'role\t1\tx\t"a"\n', 'role\t1\t5\ta\n', 'role\t1\t5\t"a\n']) expect(parsePrompts(bad, false)).toBeNull()
    expect(parsePrompts(`${row(1, 'ok')}${roleRow(0, 1, 'ok')}`, false)).toBeNull()
  })
})

describe('readPrompts', () => {
  const PATH = '/t/s/0c1d2e3f.jsonl'
  const row = (length: number, text: string): string => `${length}\t${JSON.stringify(text)}\n`
  const ran = (stdout: string, over: Record<string, unknown> = {}) => ({ exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...over })

  // A fake engine whose host command answers as `answer` says (it may throw), recording each command with its options, and whose clock moves 40 ms at each read.
  const scanning = (answer: () => unknown) => {
    const fake = fakeEngine()
    const runs: { argv: readonly string[]; init: unknown }[] = []
    fake.$.process = {
      run: async (argv: readonly string[], init: unknown) => {
        runs.push({ argv, init })
        return answer()
      },
    }
    let now = 1000
    fake.$.clock.now = async () => (now += 40)
    return { ...fake, runs }
  }
  const failures = (fake: { logs: string[] }): string[] => fake.logs.filter(line => line.includes('transcript prompt scan failed'))

  test('the scan is one perl command on the transcript, under a timeout of 15 seconds', async () => {
    const fake = scanning(() => ran(''))
    await readPrompts(fake.$, PATH)
    expect(SCAN_TIMEOUT_MS).toBe(15_000)
    expect(fake.runs).toEqual([{ argv: promptsCommand(PATH), init: { timeoutMs: 15_000 } }])
  })

  test('it gives the prompts the script printed, oldest first, with their original lengths, and logs how many and how long the scan took', async () => {
    const fake = scanning(() => ran(`${row(12, 'newer')}${row(10_000, 'older')}`))
    expect(await readPrompts(fake.$, PATH)).toEqual([{ text: 'older', length: 10_000 }, { text: 'newer', length: 12 }])
    expect(fake.logs).toEqual(['auditor: read back 2 prompts from the session transcript in 40 ms'])
  })

  test('no output with exit 0 is no prompts and no failure', async () => {
    const fake = scanning(() => ran(''))
    expect(await readPrompts(fake.$, PATH)).toEqual([])
    expect(failures(fake)).toEqual([])
    expect(fake.logs).toEqual(['auditor: read back 0 prompts from the session transcript in 40 ms'])
  })

  test('a command that rejects, as one the engine gave up on at its timeout does, is recorded once and gives none', async () => {
    const fake = scanning(() => {
      throw new Error('timed out after 15000 ms')
    })
    expect(await readPrompts(fake.$, PATH)).toBeUndefined()
    expect(failures(fake)).toHaveLength(1)
    expect(failures(fake)[0]).toContain('timed out after 15000 ms')
  })

  test('a command that exits with a status is recorded with it and with what it wrote to stderr, and its output is not used', async () => {
    const fake = scanning(() => ran(row(5, 'kept?'), { exitCode: 2, stderr: "Can't locate JSON/PP.pm in @INC\n" }))
    expect(await readPrompts(fake.$, PATH)).toBeUndefined()
    expect(failures(fake)).toHaveLength(1)
    expect(failures(fake)[0]).toContain("exit status 2: Can't locate JSON/PP.pm in @INC")
  })

  test('a command that exits with a status and writes nothing to stderr is recorded with the status alone', async () => {
    const fake = scanning(() => ran('', { exitCode: 255 }))
    expect(await readPrompts(fake.$, PATH)).toBeUndefined()
    expect(failures(fake)[0]).toContain('exit status 255')
    expect(failures(fake)[0]).not.toContain('exit status 255:')
  })

  test('output that does not read is recorded, and none of it is used', async () => {
    const fake = scanning(() => ran(`${row(5, 'fine')}total\t0\n`))
    expect(await readPrompts(fake.$, PATH)).toBeUndefined()
    expect(failures(fake)).toHaveLength(1)
    expect(failures(fake)[0]).toContain('output that does not read')
  })

  test('output the engine cut gives its whole rows, the newest prompts, and the cut is logged', async () => {
    const fake = scanning(() => ran(`${row(5, 'newest')}${row(5, 'newer')}6\t"ol`, { isStdoutTruncated: true }))
    expect(await readPrompts(fake.$, PATH)).toEqual([{ text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
    expect(failures(fake)).toEqual([])
    expect(fake.logs.filter(line => line.includes('cut'))).toEqual(["auditor: the transcript scan's output was cut by the engine, so its oldest prompts are missing"])
  })

  test('output the engine cut that dropped the first role prompt with the oldest rows gives that prompt first, and the cut is logged', async () => {
    const fake = scanning(() => ran(`role\t9\t${row(12, 'first role')}${row(5, 'newest')}${row(5, 'newer')}6\t"ol`, { isStdoutTruncated: true }))
    expect(await readPrompts(fake.$, PATH)).toEqual([{ text: 'first role', length: 12 }, { text: 'newer', length: 5 }, { text: 'newest', length: 5 }])
    expect(failures(fake)).toEqual([])
    expect(fake.logs.filter(line => line.includes('cut'))).toHaveLength(1)
  })

  test('output that is whole and opens with a role row gives each prompt once', async () => {
    const fake = scanning(() => ran(`role\t1\t${row(5, 'older')}${row(5, 'newer')}${row(5, 'older')}`))
    expect(await readPrompts(fake.$, PATH)).toEqual([{ text: 'older', length: 5 }, { text: 'newer', length: 5 }])
    expect(fake.logs).toEqual(['auditor: read back 2 prompts from the session transcript in 40 ms'])
  })

  test('a clock that fails costs the scan its time and nothing else: the failure is recorded by the bound and the prompts come back', async () => {
    const fake = scanning(() => ran(row(5, 'only')))
    fake.$.clock.now = async () => {
      throw new Error('clock gone')
    }
    expect(await readPrompts(fake.$, PATH)).toEqual([{ text: 'only', length: 5 }])
    expect(fake.logs.filter(line => line.includes('transcript scan clock read failed')).length).toBe(2)
    expect(fake.logs).toContain('auditor: read back 1 prompt from the session transcript')
    expect(failures(fake)).toEqual([])
  })
})

describe('reviewerTranscriptPath', () => {
  test('a reviewer\'s transcript is the file agent-<id>.jsonl in the subagents folder that is named like the session transcript, less its extension', () => {
    expect(reviewerTranscriptPath('/home/u/.claude/projects/-work/0c1d2e3f.jsonl', 'a1b2c3')).toBe('/home/u/.claude/projects/-work/0c1d2e3f/subagents/agent-a1b2c3.jsonl')
  })

  test('a session transcript with no .jsonl extension keeps its whole name for the folder, and only its last extension is taken', () => {
    expect(reviewerTranscriptPath('/t/session', 'a1')).toBe('/t/session/subagents/agent-a1.jsonl')
    expect(reviewerTranscriptPath('/t/a.jsonl.jsonl', 'a1')).toBe('/t/a.jsonl/subagents/agent-a1.jsonl')
  })
})

describe('refusalFault', () => {
  test('the API\'s category is the code, its explanation the text, and the class says it is a refusal', () => {
    expect(refusalFault({ category: 'cyber', explanation: 'The request was refused.' })).toEqual({ class: 'refusal', code: 'cyber', text: 'The request was refused.' })
  })

  test('a category or an explanation the API did not send, or a refusal that carries none, is null', () => {
    expect(refusalFault({ category: null, explanation: null })).toEqual({ class: 'refusal', code: null, text: null })
    expect(refusalFault(undefined)).toEqual({ class: 'refusal', code: null, text: null })
  })

  test('the explanation is clipped to 300 characters, with the count cut named after it', () => {
    expect(refusalFault({ category: 'c', explanation: 'x'.repeat(400) }).text).toBe(`${'x'.repeat(300)} …+100 characters`)
  })
})

describe('faultIn', () => {
  // The moment the dispatch of the review whose failure is read was made, and a moment after it.
  const SINCE = Date.parse('2026-12-02T10:00:00.000Z')
  const AFTER = '2026-12-02T10:00:05.000Z'
  const lines = (...rows: string[]): string => `${rows.join('\n')}\n`
  // A line of the transcript that is not an API error.
  const OTHER = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] }, timestamp: AFTER })
  const THRASH = apiErrorLine({ error: 'invalid_request', apiError: 'autocompact_thrashing', text: 'Synthetic message: the context is too large to go on.', at: AFTER })
  // The line with its message's content replaced.
  const withContent = (line: string, content: unknown): string => {
    const row = JSON.parse(line) as { message: { content: unknown } }
    row.message.content = content
    return JSON.stringify(row)
  }

  test('the last API-error line, shaped as the engine writes the autocompact thrash, gives its class, its code and its message', () => {
    expect(faultIn(lines(OTHER, THRASH), false, SINCE)).toEqual({ class: 'invalid_request', code: 'autocompact_thrashing', text: 'Synthetic message: the context is too large to go on.' })
  })

  test('a line with no finer code has a null code', () => {
    expect(faultIn(lines(apiErrorLine({ error: 'server_error', at: AFTER })), false, SINCE)).toMatchObject({ class: 'server_error', code: null })
  })

  test('a message over 300 characters is clipped to its first 300, with the count cut named after it', () => {
    expect(faultIn(lines(apiErrorLine({ text: 'x'.repeat(400), at: AFTER })), false, SINCE)?.text).toBe(`${'x'.repeat(300)} …+100 characters`)
    expect(faultIn(lines(apiErrorLine({ text: 'y'.repeat(300), at: AFTER })), false, SINCE)?.text).toBe('y'.repeat(300))
  })

  test('the message is the text of its text blocks, one to a line, a block of another kind left out; a message that is a plain string is that string; none is null', () => {
    const blocks = [{ type: 'text', text: 'first' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: 'second' }]
    expect(faultIn(lines(withContent(THRASH, blocks)), false, SINCE)?.text).toBe('first\nsecond')
    expect(faultIn(lines(withContent(THRASH, 'plain')), false, SINCE)?.text).toBe('plain')
    expect(faultIn(lines(withContent(THRASH, [])), false, SINCE)?.text).toBeNull()
    expect(faultIn(lines(withContent(THRASH, [{ type: 'text', text: '' }])), false, SINCE)?.text).toBeNull()
    expect(faultIn(lines(JSON.stringify({ isApiErrorMessage: true, error: 'x', timestamp: AFTER })), false, SINCE)?.text).toBeNull()
  })

  test('only an API-error line counts: a line of another kind, one that is not JSON and one marked otherwise are passed over', () => {
    expect(faultIn(lines(OTHER, 'not json {', JSON.stringify({ isApiErrorMessage: false, error: 'x', timestamp: AFTER }), JSON.stringify({ error: 'rate_limit', timestamp: AFTER }), '[1,2]', 'null'), false, SINCE)).toBeUndefined()
  })

  test('the last of several API-error lines is the one read', () => {
    const first = apiErrorLine({ error: 'rate_limit', apiError: 'usage_limit_reached', at: AFTER })
    expect(faultIn(lines(first, OTHER, THRASH, OTHER), false, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
  })

  test('a line written before the dispatch is passed over, and one written at its moment counts', () => {
    expect(faultIn(lines(apiErrorLine({ at: '2026-12-02T09:59:59.999Z' })), false, SINCE)).toBeUndefined()
    expect(faultIn(lines(apiErrorLine({ error: 'server_error', at: '2026-12-02T10:00:00.000Z' })), false, SINCE)).toMatchObject({ class: 'server_error' })
  })

  test('a line with no timestamp, or one that is no date, cannot be shown written after the dispatch, so it is passed over', () => {
    expect(faultIn(lines(JSON.stringify({ isApiErrorMessage: true, error: 'x' })), false, SINCE)).toBeUndefined()
    expect(faultIn(lines(JSON.stringify({ isApiErrorMessage: true, error: 'x', timestamp: 'not a date' })), false, SINCE)).toBeUndefined()
    expect(faultIn(lines(JSON.stringify({ isApiErrorMessage: true, error: 'x', timestamp: 17 })), false, SINCE)).toBeUndefined()
  })

  test('the first line of a range that began inside the file may be cut and is ignored; the first line of a whole file is read', () => {
    expect(faultIn(lines(THRASH, OTHER), true, SINCE)).toBeUndefined()
    expect(faultIn(lines(THRASH, OTHER), false, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
    expect(faultIn(lines('cut off', THRASH), true, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
  })

  test('a range with no API-error line, and an empty one, give none', () => {
    expect(faultIn(lines(OTHER, OTHER), false, SINCE)).toBeUndefined()
    expect(faultIn('', false, SINCE)).toBeUndefined()
    expect(faultIn('', true, SINCE)).toBeUndefined()
  })

  test('a class or code that is not a string, or is empty, reads as null, and a line with neither is still a line', () => {
    expect(faultIn(lines(JSON.stringify({ isApiErrorMessage: true, error: 7, apiError: '', timestamp: AFTER })), false, SINCE)).toEqual({ class: null, code: null, text: null })
  })

  test('the last line may have no line end after it', () => {
    expect(faultIn(`${OTHER}\n${THRASH}`, false, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
  })
})

describe('readFault', () => {
  const PATH = '/t/s/subagents/agent-a1.jsonl'
  const SINCE = Date.parse('2026-12-02T10:00:00.000Z')
  const THRASH = apiErrorLine({ error: 'invalid_request', apiError: 'autocompact_thrashing', at: '2026-12-02T10:00:05.000Z' })
  const NO_LINE = JSON.stringify({ type: 'assistant', message: { content: [] }, timestamp: '2026-12-02T10:00:04.000Z' })
  const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length

  // A fake engine whose file holds the next of `texts` at each try (the last again past the end), with the size its stat gives (that text's bytes, or `size` when given). Each call is recorded, and a pause does not wait.
  const fileOf = (texts: readonly string[], size?: number) => {
    const fake = fakeEngine()
    const calls = { stats: [] as string[], reads: [] as { path: string; options: unknown }[], sleeps: [] as number[] }
    let tried = 0
    const standing = (): string => texts[Math.min(tried, texts.length - 1)] ?? ''
    fake.$.fs = {
      stat: async (path: string) => {
        calls.stats.push(path)
        return { kind: 'file', size: size ?? utf8Bytes(standing()), mtimeMs: 1, isLink: false }
      },
      read: async (path: string, options: unknown) => {
        calls.reads.push({ path, options })
        const text = standing()
        tried++
        return text
      },
    }
    fake.$.clock.sleep = async (ms: number) => {
      calls.sleeps.push(ms)
    }
    return { ...fake, calls }
  }

  test('nothing read is the fault with the three keys null', () => {
    expect(NO_FAULT).toEqual({ class: null, code: null, text: null })
  })

  test('a file is asked its size, then read whole from its start when it is under 64 KB, and its first line is read', async () => {
    const text = `${THRASH}\n`
    const fake = fileOf([text])
    expect(await readFault(fake.$, PATH, SINCE)).toEqual({ class: 'invalid_request', code: 'autocompact_thrashing', text: 'Synthetic message: the request could not be completed.' })
    expect(fake.calls.stats).toEqual([PATH])
    expect(fake.calls.reads).toEqual([{ path: PATH, options: { offset: 0, length: utf8Bytes(text) } }])
    expect(fake.calls.sleeps).toEqual([])
  })

  test('a file over 64 KB is read only in its last 64 KB, by offset and length, and the first line of that range is ignored', async () => {
    expect(TAIL_BYTES).toBe(65_536)
    // The range's first line stands for a cut one: it holds a whole API-error line, which a read of the whole file would have taken.
    const fake = fileOf([`${THRASH}\n${NO_LINE}\n`], 5_000_000)
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.reads[0]).toEqual({ path: PATH, options: { offset: 5_000_000 - 65_536, length: 65_536 } })
    const kept = fileOf([`cut off\n${THRASH}\n`], 5_000_000)
    expect(await readFault(kept.$, PATH, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
  })

  test('a range with no API-error line is tried once more after a one-second pause, and the second try gives the answer', async () => {
    const fake = fileOf([`${NO_LINE}\n`, `${NO_LINE}\n${THRASH}\n`])
    expect(await readFault(fake.$, PATH, SINCE)).toMatchObject({ class: 'invalid_request', code: 'autocompact_thrashing' })
    expect(fake.calls.stats).toEqual([PATH, PATH])
    expect(fake.calls.reads.length).toBe(2)
    expect(fake.calls.sleeps).toEqual([1000])
  })

  test('a line found at the first try is answered with no pause', async () => {
    const fake = fileOf([`${THRASH}\n`])
    await readFault(fake.$, PATH, SINCE)
    expect(fake.calls.sleeps).toEqual([])
    expect(fake.calls.reads.length).toBe(1)
  })

  test('a line written before the dispatch is no line: two tries, then the null fault', async () => {
    const stale = apiErrorLine({ at: '2026-12-02T09:00:00.000Z' })
    const fake = fileOf([`${stale}\n`])
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.reads.length).toBe(2)
  })

  test('no line at the second try either gives the null fault after exactly two tries and one pause, never a third', async () => {
    const fake = fileOf([`${NO_LINE}\n`])
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.stats.length).toBe(2)
    expect(fake.calls.reads.length).toBe(2)
    expect(fake.calls.sleeps).toEqual([1000])
  })

  test('a stat that fails gives the null fault at once, with no read and no pause, and the failure is logged', async () => {
    const fake = fileOf([`${THRASH}\n`])
    fake.$.fs.stat = async () => {
      throw new Error('no such file')
    }
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.reads).toEqual([])
    expect(fake.calls.sleeps).toEqual([])
    expect(fake.logs.filter(line => line.includes('reviewer transcript size read failed')).length).toBe(1)
  })

  test('a read that fails gives the null fault at once, with no second try and no pause, and the failure is logged', async () => {
    const fake = fileOf([`${THRASH}\n`])
    fake.$.fs.read = async () => {
      throw new Error('read refused')
    }
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.stats.length).toBe(1)
    expect(fake.calls.sleeps).toEqual([])
    expect(fake.logs.filter(line => line.includes('reviewer transcript read failed')).length).toBe(1)
  })

  test('a failure at the second try gives the null fault there, though the first try read a file with no line', async () => {
    const fake = fileOf([`${NO_LINE}\n`])
    let stats = 0
    fake.$.fs.stat = async () => {
      if (++stats === 2) throw new Error('gone')
      return { kind: 'file', size: 10, mtimeMs: 1, isLink: false }
    }
    expect(await readFault(fake.$, PATH, SINCE)).toEqual(NO_FAULT)
    expect(fake.calls.sleeps).toEqual([1000])
    expect(fake.calls.reads.length).toBe(1)
  })

  test('a stat that never answers is given up at its one-second bound: the null fault, with no read and no pause', async () => {
    const fake = fileOf([`${THRASH}\n`])
    fake.$.fs.stat = () => never()
    const reading = readFault(fake.$, PATH, SINCE)
    await settled()
    expect(fake.timers.map(t => t.ms)).toEqual([1000])
    fake.timers[0]?.fire()
    expect(await reading).toEqual(NO_FAULT)
    expect(fake.calls.reads).toEqual([])
    expect(fake.calls.sleeps).toEqual([])
  })

  test('a read that never answers is given up at its one-second bound too', async () => {
    const fake = fileOf([`${THRASH}\n`])
    fake.$.fs.read = () => never()
    const reading = readFault(fake.$, PATH, SINCE)
    await settled()
    expect(fake.timers.map(t => t.ms)).toEqual([1000, 1000])
    fake.timers[1]?.fire()
    expect(await reading).toEqual(NO_FAULT)
    expect(fake.calls.sleeps).toEqual([])
  })

  test('the waits it asks for add up to 5 seconds at the most: four bounded calls, one second each, and one pause of one second', async () => {
    const fake = fileOf([`${NO_LINE}\n`])
    await readFault(fake.$, PATH, SINCE)
    expect(fake.timers.length).toBe(4)
    expect(fake.timers.every(t => t.ms === 1000 && t.cancelled)).toBe(true)
    expect(fake.timers.reduce((sum, t) => sum + t.ms, 0) + fake.calls.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(5000)
  })

  test('a pause that fails is no failed read: the second try follows at once', async () => {
    const fake = fileOf([`${NO_LINE}\n`, `${THRASH}\n`])
    fake.$.clock.sleep = async () => {
      throw new Error('clock gone')
    }
    expect(await readFault(fake.$, PATH, SINCE)).toMatchObject({ code: 'autocompact_thrashing' })
    expect(fake.logs.filter(line => line.includes('reviewer transcript retry pause failed')).length).toBe(1)
  })
})
