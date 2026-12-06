// The reviewers' lookup into the session transcript, and the read of a reviewer's own transcript for the error its turn ended on. The lookup's parts are pure and its host commands run in register.ts; the read of the reviewer's transcript (`readFault`) makes the engine's own file calls itself, bounded.
import type { CoreEngineInterface } from 'claude-code'
import type { Fault } from '../types/index'
import { recordFailed, within } from './boundary'
import { PAGE_BYTES, clip, entryBlock } from './record'

// The longest search term, in characters: it is one argument of a host command, and a longer one is not a detail to look up.
export const SEARCH_TERM_CHARS = 200
// The matching lines a search shows; the rest are counted, so one search's answer stays small.
const MATCH_CAP = 10
// The characters a snippet keeps before its match and after it: a window around the match, since a line's opening is metadata.
const LEAD_CHARS = 100
const TAIL_CHARS = 100
// The characters of a line's digest a bounded read keeps: enough for a typical reply or tool result, small for the reviewer's context.
export const DIGEST_CHARS = 2000
// The bytes a page keeps for what is not the chunk: its header, which names a line number of up to 12 digits, and the chunk's entry number and blank line, entry numbers being up to 8 digits.
const FRAMING_BYTES = 200
// Page entries are runs of this many characters: the most that fit one page whole at 4 UTF-8 bytes each beside that framing, so no chunk of a digest is clipped.
const CHUNK_CHARS = Math.floor((PAGE_BYTES - FRAMING_BYTES) / 4)

// Prints each matching user or assistant line's number, the characters cut before and after its window and the window as a JSON string, then the count of matching lines in all. A line matches on the text digestOf reads from it, labels and tool calls included and metadata left out. The helpers mirror digestOf's pieces in this file; JSON::PP keeps no key order, so tool inputs are sorted here, as canonicalJson sorts them.
const SEARCH_SCRIPT = `use strict; use warnings;
use JSON::PP;
my ($file, $term) = @ARGV;
my $re = qr/\\Q$term\\E/i;
my $json = JSON::PP->new->allow_nonref;
my $canon = JSON::PP->new->allow_nonref->canonical;
open(my $fh, '<:encoding(UTF-8)', $file) or die "cannot open\\n";
binmode(STDOUT, ':encoding(UTF-8)');

sub text_of { my ($v) = @_; return defined $v && !ref $v ? $v : '' }
sub is_record { my ($v) = @_; return ref $v eq 'HASH' }
sub is_true { my ($v) = @_; return ref $v && JSON::PP::is_bool($v) && $v ? 1 : 0 }
sub user_label {
  my ($row) = @_;
  my $kind = is_record($row->{origin}) ? text_of($row->{origin}{kind}) : '';
  return 'PROMPT (unknown origin)' if $kind eq '';
  return grep({ $_ eq $kind } qw(human composer bridge sdk)) ? 'USER' : "PROMPT ($kind)";
}
sub result_text {
  my ($content) = @_;
  return text_of($content) unless ref $content eq 'ARRAY';
  return join("\\n", map { text_of($_->{text}) } grep { is_record($_) && text_of($_->{type}) eq 'text' } @$content);
}
sub pieces {
  my ($row) = @_;
  my $type = text_of($row->{type});
  return () unless $type eq 'user' || $type eq 'assistant';
  my $label = $type eq 'assistant' ? 'ASSISTANT' : user_label($row);
  my $content = is_record($row->{message}) ? $row->{message}{content} : undef;
  return ($label . ": $content") if defined $content && !ref $content;
  return () unless ref $content eq 'ARRAY';
  my @pieces;
  for my $block (grep { is_record($_) } @$content) {
    my $kind = text_of($block->{type});
    if ($kind eq 'text') { my $text = text_of($block->{text}); push @pieces, $label . ": $text" }
    elsif ($kind eq 'tool_use') { push @pieces, 'TOOL ' . text_of($block->{name}) . '(' . (exists $block->{input} ? $canon->encode($block->{input}) : '') . ')' }
    elsif ($kind eq 'tool_result') { push @pieces, 'TOOL RESULT' . (is_true($block->{is_error}) ? ' (ERROR)' : '') . ': ' . result_text($block->{content}) }
  }
  return @pieces;
}
my ($n, $total, $shown) = (0, 0, 0);
while (defined(my $line = <$fh>)) {
  $n++;
  chomp $line;
  next unless $line =~ /"type":"(?:user|assistant)"/;
  my $row = eval { $json->decode($line) };
  next unless is_record($row);
  my $digest = join("\\n", pieces($row));
  next if $digest eq '';
  next unless $digest =~ $re;
  $total++;
  next if $shown >= ${MATCH_CAP};
  $shown++;
  my ($at, $end) = ($-[0], $+[0]);
  my $from = $at > ${LEAD_CHARS} ? $at - ${LEAD_CHARS} : 0;
  my $to = $end + ${TAIL_CHARS} < length($digest) ? $end + ${TAIL_CHARS} : length($digest);
  print join("\\t", $n, $from, length($digest) - $to, $json->encode(substr($digest, $from, $to - $from))), "\\n";
}
print join("\\t", 'total', $total), "\\n";
`

// The term is one argument, never a regex or a shell word: perl quotes it with \Q, and no shell reads it.
// A lookup decodes every user and assistant line of a long transcript, which can outlast process.run's default 30 seconds.
export const LOOKUP_TIMEOUT_MS = 120_000

export const searchCommand = (file: string, term: string): string[] => ['perl', '-CA', '-e', SEARCH_SCRIPT, '--', file, term]

// sed quits after the line, so a long transcript is not read on past it. The `;` before `}` is for BSD sed (macOS), which rejects `{p;q}` with "extra characters at the end of q command".
export const lineCommand = (file: string, line: number): string[] => ['sed', '-n', `${line}{p;q;}`, file]

type Lookup = { kind: 'search'; term: string } | { kind: 'line'; line: number; full: boolean; from: number }

// The call's input as a lookup, or the refusal that says why it is not one.
export const lookupOf = (input: Record<string, unknown>): { lookup: Lookup } | { refusal: string } => {
  const { search, line, full, from } = input
  if (search !== undefined && line !== undefined) return { refusal: 'give search or line, not both' }
  if (search !== undefined) {
    if (typeof search !== 'string' || search === '') return { refusal: 'search must be a term of one or more characters' }
    // spawn cannot pass a NUL in an argument, so the term is refused before any process runs.
    if (search.includes('\0')) return { refusal: 'search must not contain a NUL character' }
    if (Array.from(search).length > SEARCH_TERM_CHARS) return { refusal: `search must be at most ${SEARCH_TERM_CHARS} characters` }
    if (full !== undefined || from !== undefined) return { refusal: 'full and from belong to a line lookup, not a search' }
    return { lookup: { kind: 'search', term: search } }
  }
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) return { refusal: 'give search, a term to find, or line, a line number from 1' }
  if (full !== undefined && typeof full !== 'boolean') return { refusal: 'full must be true or false' }
  const page = from ?? 1
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return { refusal: 'from must be a whole entry number, 1 or more' }
  if (from !== undefined && full !== true) return { refusal: 'from pages a whole line, so it needs full: true' }
  return { lookup: { kind: 'line', line, full: full === true, from: page } }
}

type Hit = { line: number; before: number; after: number; snippet: string }
type Found = { total: number; hits: Hit[] }

// One hit row's fields: its line number, the characters cut before and after its window, and the window as a JSON string. A row that does not read is null, which lookUp logs.
const hitOf = ([line, before, after, snippet]: string[]): Hit | null => {
  const hit = { line: Number(line), before: Number(before), after: Number(after) }
  if (![hit.line, hit.before, hit.after].every(Number.isInteger)) return null
  let text: unknown
  try {
    text = JSON.parse(snippet ?? '')
  } catch {
    return null
  }
  return typeof text === 'string' ? { ...hit, snippet: text } : null
}

// The search's output read back: its hits in order and its count of matching lines, or null when it has no count or a hit row does not read.
export const parseSearch = (stdout: string): Found | null => {
  const hits: Hit[] = []
  let total: number | undefined
  for (const row of stdout.split('\n')) {
    const fields = row.split('\t')
    if (fields[0] === 'total' && fields.length === 2) total = Number(fields[1])
    else if (fields.length === 4) {
      const hit = hitOf(fields)
      if (hit === null) return null
      hits.push(hit)
    }
  }
  if (total === undefined || !Number.isInteger(total)) return null
  return { total, hits }
}

// Each cut is named by its side, so a count before the snippet and one after it cannot be misread.
const hitLine = (h: Hit): string => `line ${h.line}: ${h.before > 0 ? `…+${h.before} characters before ` : ''}${h.snippet}${h.after > 0 ? ` …+${h.after} characters after` : ''}`

// The answer to a search: the count of matching lines, a note of the rest when more match than are shown, then each shown match.
export const renderSearch = (term: string, found: Found): string => {
  if (found.total === 0) return `No line of the session transcript matches "${term}".`
  const shown = found.hits.slice(0, MATCH_CAP)
  const count = found.total === 1 ? '1 line matches' : `${found.total} lines match`
  const note = found.total > shown.length ? `; the first ${shown.length} are shown` : ''
  return [`${count} "${term}"${note}:`, ...shown.map(hitLine)].join('\n')
}

const NO_TEXT = '(no text in this row)'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const textOf = (v: unknown): string => (typeof v === 'string' ? v : '')

// A JSON value with its object keys sorted at every depth: how a tool input reads in a digest and in the search alike.
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

// A tool result's text: its content as a string, or the text of its content blocks.
const resultText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(isRecord).filter(b => b['type'] === 'text').map(b => textOf(b['text'])).join('\n')
}

// The origin kinds whose text is the user's own words: register.ts's promptEntry set, plus human, the transcript's kind for a typed prompt.
const USER_KINDS = ['human', 'composer', 'bridge', 'sdk']

// A user row's label from its origin, as the record labels the same prompt; a row with no origin is unclassified, never the user's.
const userLabel = (row: Record<string, unknown>): string => {
  const kind = isRecord(row['origin']) ? textOf(row['origin']['kind']) : ''
  if (kind === '') return 'PROMPT (unknown origin)'
  return USER_KINDS.includes(kind) ? 'USER' : `PROMPT (${kind})`
}

// One row's pieces: a user's or assistant's text, a tool call's name and input, a tool result's text; thinking and metadata are not shown.
const piecesOf = (row: Record<string, unknown>): string[] => {
  if (row['type'] !== 'assistant' && row['type'] !== 'user') return []
  const label = row['type'] === 'assistant' ? 'ASSISTANT' : userLabel(row)
  const message: Record<string, unknown> = isRecord(row['message']) ? row['message'] : {}
  const content = message['content']
  if (typeof content === 'string') return [`${label}: ${content}`]
  if (!Array.isArray(content)) return []
  return content.filter(isRecord).flatMap(block => {
    if (block['type'] === 'text') return [`${label}: ${textOf(block['text'])}`]
    if (block['type'] === 'tool_use') return [`TOOL ${textOf(block['name'])}(${block['input'] === undefined ? '' : canonicalJson(block['input'])})`]
    if (block['type'] === 'tool_result') return [`TOOL RESULT${block['is_error'] === true ? ' (ERROR)' : ''}: ${resultText(block['content'])}`]
    return []
  })
}

// A transcript line's digest, or null when the line is not JSON, which the caller refuses.
export const digestOf = (raw: string): string | null => {
  let row: unknown
  try {
    row = JSON.parse(raw)
  } catch {
    return null
  }
  const pieces = isRecord(row) ? piecesOf(row) : []
  return pieces.length === 0 ? NO_TEXT : pieces.join('\n')
}

// A whole digest as page entries: its characters in runs of CHUNK_CHARS, each an entry block numbered from 1.
export const digestBlocks = (digest: string): string[] => {
  const chars = Array.from(digest)
  const blocks: string[] = []
  for (let i = 0; i < chars.length; i += CHUNK_CHARS) blocks.push(entryBlock(blocks.length + 1, chars.slice(i, i + CHUNK_CHARS).join('')))
  return blocks
}

// A reviewer whose turn ends on an error leaves the reason in its own transcript, not in the turn end: the engine writes the error as the last line, an assistant line marked `isApiErrorMessage` that carries its class in `error`, a finer code in `apiError` for some, and its message as text. The file's place and the line's keys were read on disk (engines 2.1.308 to 2.1.332): they are the engine's own and no typed contract, so a change of either costs the reading and never the failure, which is recorded with no code.

// How many characters of an error's message, or of a refusal's explanation, are kept: the first, then the count cut.
export const FAULT_TEXT_CHARS = 300
// How much of the file's end is read: the error is the last line written, and a reviewer's transcript runs to megabytes.
export const TAIL_BYTES = 65_536
// The pause before the second try: the engine may write the error line after the turn end reaches the hook.
const RETRY_PAUSE_MS = 1000

// What nothing read gives: the three keys null.
export const NO_FAULT: Fault = { class: null, code: null, text: null }

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

// The reviewer's own transcript, from the session transcript's path: the file `agent-<agent id>.jsonl` in the folder named like the session transcript, less its `.jsonl`, under `subagents`.
export const reviewerTranscriptPath = (sessionTranscript: string, agentId: string): string => `${sessionTranscript.replace(/\.jsonl$/, '')}/subagents/agent-${agentId}.jsonl`

// A refusal's fault: the class `refusal`, the API's category as the code and its explanation, clipped, as the text; each null where the API sent none.
export const refusalFault = (refusal: { category: string | null; explanation: string | null } | undefined): Fault => {
  const explanation = nonEmpty(refusal?.explanation)
  return { class: 'refusal', code: nonEmpty(refusal?.category), text: explanation === null ? null : clip(explanation, FAULT_TEXT_CHARS) }
}

// What a line is, if it is an API-error line written at or after `since`, the clock time of the review's dispatch: a line the engine wrote before it is an earlier failure's, and one with no readable time cannot be shown written after it.
const faultOfLine = (line: string, since: number): Fault | undefined => {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(row) || row['isApiErrorMessage'] !== true) return undefined
  const at = typeof row['timestamp'] === 'string' ? Date.parse(row['timestamp']) : Number.NaN
  if (!(at >= since)) return undefined
  const message = isRecord(row['message']) ? resultText(row['message']['content']) : ''
  return { class: nonEmpty(row['error']), code: nonEmpty(row['apiError']), text: message === '' ? null : clip(message, FAULT_TEXT_CHARS) }
}

// The last API-error line of a range of the file that was written at or after `since`, as a fault; undefined where there is none. `cut`: the range began inside the file, so its first line may be part of a line and is ignored.
export const faultIn = (range: string, cut: boolean, since: number): Fault | undefined => {
  const lines = range.split('\n')
  for (let i = lines.length - 1; i >= (cut ? 1 : 0); i--) {
    const fault = faultOfLine(lines[i] ?? '', since)
    if (fault !== undefined) return fault
  }
  return undefined
}

// One try's read: the file's size, then its last TAIL_BYTES, or all of it where it is smaller, each call under the plugin's one-second bound; undefined where a call failed or did not answer in time, which `within` records. The `$`-taking functions here are declarations, as the engine follows `$` past an import only into one.
async function tailOf($: Pick<CoreEngineInterface, 'fs' | 'clock' | 'ui'>, path: string): Promise<{ text: string; cut: boolean } | undefined> {
  const stat = await within($, 'reviewer transcript size read', () => $.fs.stat(path))
  if (stat === undefined) return undefined
  const from = Math.max(0, stat.value.size - TAIL_BYTES)
  const read = await within($, 'reviewer transcript read', () => $.fs.read(path, { offset: from, length: stat.value.size - from }))
  return read === undefined ? undefined : { text: read.value, cut: from > 0 }
}

// The pause between the two tries. It is a `$.clock` wait, which the hook's own time counts where its other `$` calls are free (`HookBudget`), so the settle spends one second of the hook's ten here at the most. One that fails is recorded and no read has failed: the second try follows at once.
async function pause($: Pick<CoreEngineInterface, 'clock' | 'ui'>): Promise<void> {
  try {
    await $.clock.sleep(RETRY_PAUSE_MS)
  } catch (err) {
    recordFailed($, 'reviewer transcript retry pause', err)
  }
}

// The fault a reviewer's error turn end left in its transcript at `path`, for the review dispatched at `since`: the last API-error line of the file's last TAIL_BYTES written after the dispatch. None found is tried once more after RETRY_PAUSE_MS, and none then, or a call that fails or does not answer in time, gives NO_FAULT, never a third try. A try is at most one size read and one read, each bounded at one second, so the wait is at most 5 seconds.
export async function readFault($: Pick<CoreEngineInterface, 'fs' | 'clock' | 'ui'>, path: string, since: number): Promise<Fault> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt === 2) await pause($)
    const tail = await tailOf($, path)
    if (tail === undefined) return NO_FAULT
    const found = faultIn(tail.text, tail.cut, since)
    if (found !== undefined) return found
  }
  return NO_FAULT
}
