import { describe, expect, test } from 'claude-code/testing'
import { debugLine, faultBudget, faultLines, LINE_BUDGET, lineOf, report, spendLine, WRITERS } from './debuglog'

// The engine's debug log as the helpers write it: each line's text and the sink it went to, in order.
const world = () => {
  const logs: { text: string; to: string | undefined }[] = []
  const $ = { ui: { log: (text: string, options?: { to?: string }) => void logs.push({ text, to: options?.to }) } }
  return { $: $ as any, logs }
}
type Logs = ReturnType<typeof world>['logs']

const MARKER = 'cachier faults '
const muted = (writer: string) => ({ writer, ended: 'muted', lines: 20 })
// The `cachier faults` lines written so far, as their objects.
const mutedOf = (logs: Logs) => logs.filter((l) => l.text.startsWith(MARKER)).map((l) => JSON.parse(l.text.slice(MARKER.length)))
// The lines that are no `cachier faults` line: the reports and the notes, as their texts.
const writtenOf = (logs: Logs) => logs.filter((l) => !l.text.startsWith(MARKER)).map((l) => l.text)
const fault = (n: number) => new Error(`fault ${n}`)
// The numbers of the faults the report lines carry, in order.
const numbersOf = (logs: Logs) => writtenOf(logs).map((text) => Number(/fault (\d+)/.exec(text)![1]))

// The writer names the debug log's budgets are kept under, one for each operation that can fail.
const TABLE = [
  'stamp lookup',
  'transcript size',
  'cache read',
  'status draw',
  'keepalive tick',
  'keepalive write',
  'session',
  'refresh',
  'transcript learn',
  'live touch',
  'stats write',
  'cold mark',
  'tally write',
  'judged write',
  'prompt pause',
  'auto switch',
  'pause store',
  'night step',
  'press',
  'command',
  'pane read',
  'pane draw',
  'pane open',
  'price check',
  'price store',
  'price page',
  'price overrides',
  'price cue',
]

describe('a name\'s budget: 20 reports are written, the 21st is the muted line, and nothing follows', () => {
  test('25 reports under one name write 20 report lines, then one muted line for that name, then nothing', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    for (let n = 1; n <= 25; n++) report($, budget, 'stats write', fault(n))
    expect(logs).toHaveLength(21)
    expect(logs.every((l) => l.to === 'debug')).toBe(true)
    expect(numbersOf(logs)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(logs[20]!.text.startsWith(MARKER)).toBe(true)
    expect(mutedOf(logs)).toEqual([muted('stats write')])
  })

  test('the report is `cachier: ` and the stack of an error, and the text of anything else', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    const err = fault(1)
    report($, budget, 'press', err)
    report($, budget, 'press', 'plain text')
    report($, budget, 'press', 42)
    expect(logs.map((l) => l.text)).toEqual([`cachier: ${err.stack ?? err.message}`, 'cachier: plain text', 'cachier: 42'])
  })

  test('spending one name to its mute leaves every other name its own 20 lines and its own muted line', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    for (let n = 1; n <= 30; n++) report($, budget, 'stats write', fault(n))
    expect(logs).toHaveLength(21)
    for (let n = 1; n <= 25; n++) report($, budget, 'pane read', fault(100 + n))
    expect(logs).toHaveLength(42)
    expect(mutedOf(logs)).toEqual([muted('stats write'), muted('pane read')])
    expect(numbersOf(logs)).toEqual([...Array.from({ length: 20 }, (_, i) => i + 1), ...Array.from({ length: 20 }, (_, i) => 101 + i)])
  })

  test('two budgets made one after the other are independent: a name muted in the first writes 20 lines and its muted line in the second', () => {
    const { $, logs } = world()
    const first = faultBudget()
    for (let n = 1; n <= 25; n++) report($, first, 'cache read', fault(n))
    expect(logs).toHaveLength(21)
    const second = faultBudget()
    for (let n = 1; n <= 25; n++) report($, second, 'cache read', fault(n))
    expect(logs).toHaveLength(42)
    expect(mutedOf(logs)).toEqual([muted('cache read'), muted('cache read')])
  })

  test('the code names exactly the writers of the table: each spent 21 times writes one muted line naming it, and the load writes 28 × 21 lines at most', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    expect(TABLE).toHaveLength(28)
    for (const writer of WRITERS) for (let n = 1; n <= LINE_BUDGET + 5; n++) report($, budget, writer, fault(n))
    expect(mutedOf(logs).map((m) => m.writer).sort()).toEqual([...TABLE].sort())
    expect(logs).toHaveLength(28 * (LINE_BUDGET + 1))
  })
})

describe('a note pass: a list of lines is one write of its name\'s budget, however many lines it holds', () => {
  const notes = (n: number) => Array.from({ length: 5 }, (_, i) => `cachier: price overrides skipped rates m${n}-${i}: reason`)

  test('a pass that writes five lines spends one write: 20 passes write 100 lines, and the 21st pass writes the muted line in their place', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    for (let pass = 1; pass <= 20; pass++) faultLines($, budget, 'price overrides', notes(pass))
    expect(logs).toHaveLength(100)
    expect(mutedOf(logs)).toEqual([])
    faultLines($, budget, 'price overrides', notes(21))
    faultLines($, budget, 'price overrides', notes(22))
    expect(logs).toHaveLength(101)
    expect(mutedOf(logs)).toEqual([muted('price overrides')])
    expect(writtenOf(logs)).toEqual(Array.from({ length: 20 }, (_, i) => notes(i + 1)).flat())
  })

  test('a pass that writes a changed skip list and a changed warning list spends one write', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    const skips = ['cachier: price overrides skipped rates a: no rate', 'cachier: price overrides skipped rates b: no rate']
    const warnings = ['cachier: price overrides warning: unknown section x ignored']
    for (let pass = 1; pass <= 20; pass++) faultLines($, budget, 'price overrides', [...skips, ...warnings])
    expect(logs).toHaveLength(60)
    faultLines($, budget, 'price overrides', [...skips, ...warnings])
    expect(logs).toHaveLength(61)
    expect(mutedOf(logs)).toEqual([muted('price overrides')])
  })

  test('a pass that writes no line spends no write', () => {
    const { $, logs } = world()
    const budget = faultBudget()
    for (let pass = 1; pass <= 30; pass++) faultLines($, budget, 'price overrides', [])
    expect(logs).toEqual([])
    for (let pass = 1; pass <= 20; pass++) faultLines($, budget, 'price overrides', notes(pass).slice(0, 1))
    expect(logs).toHaveLength(20)
    expect(mutedOf(logs)).toEqual([])
  })
})

describe('the debug line and the spend rule every budget counts by', () => {
  test('a debug line is its marker and one JSON object, written to the debug log outside any budget', () => {
    const { $, logs } = world()
    for (let n = 1; n <= 50; n++) debugLine($, 'cachier ping', { n })
    expect(logs).toHaveLength(50)
    expect(logs.every((l) => l.to === 'debug')).toBe(true)
    expect(logs[0]!.text).toBe('cachier ping {"n":1}')
    expect(lineOf('cachier ping', { n: 1 })).toBe(logs[0]!.text)
  })

  test('a budget of writes is spent one at a time: the writes up to the budget write their lines, the next writes the muted line under the marker, and later ones write nothing', () => {
    const { $, logs } = world()
    let spent: number | undefined
    for (let n = 1; n <= 25; n++) spent = spendLine($, spent, 'cachier stamps', { ended: 'muted', lines: LINE_BUDGET }, [lineOf('cachier stamps', { n })])
    expect(spent).toBe(LINE_BUDGET + 1)
    expect(logs.map((l) => l.text)).toEqual([...Array.from({ length: 20 }, (_, i) => `cachier stamps {"n":${i + 1}}`), 'cachier stamps {"ended":"muted","lines":20}'])
  })
})

describe('the type check holds the budget to its names', () => {
  test('a report or a note pass with no name, a name outside the set, or no budget is a type error', () => {
    const { $ } = world()
    const budget = faultBudget()
    // Never called: the type check is the test, and each directive fails the check if its line stops being an error. The missing name or budget is passed as undefined, so a
    // parameter made optional, which would let it be left out, fails the check here, and so does a name set opened to any string.
    const refused = () => {
      // @ts-expect-error a report names its writer
      report($, budget, undefined, fault(1))
      // @ts-expect-error the name is one of the set
      report($, budget, 'no such writer', fault(1))
      // @ts-expect-error a report spends a budget it is handed
      report($, undefined, 'stats write', fault(1))
      // @ts-expect-error a note pass names its writer
      faultLines($, budget, undefined, [])
      // @ts-expect-error the name is one of the set
      faultLines($, budget, 'no such writer', [])
      // @ts-expect-error a note pass spends a budget it is handed
      faultLines($, undefined, 'price overrides', [])
    }
    expect(refused).toBeInstanceOf(Function)
  })
})
