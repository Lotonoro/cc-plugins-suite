// The debug log's one writer: every line the mod writes to it, a failure report, the line that ends a budget, an activity record or a note, is written here, so its rules sit in one file. A failure is
// reported under the name of the operation that failed (WRITERS), and each name has a budget of LINE_BUDGET writes a load, so a fault that lasts or flaps writes a finite number of lines, whatever repeats
// it. The file imports nothing of the mod's, so every module can import it. It takes lines as data, never a closure that writes them: a closure over `$` handed to a helper that also receives `$` is a shape
// the engine has not been shown to follow. Each helper that takes `$` is a function declaration that takes `$` as its own argument, since the engine follows `$` past an import only into a function
// declaration and refuses it put in an object.

import type { EngineInterface } from 'claude-code'

type Dollar = EngineInterface

// The most writes a debug budget has in a load, before its `muted` line: one transcript path's `cachier stamps` lines, and the writes under one name of `cachier faults`.
export const LINE_BUDGET = 20

// The names a failure report is written under, each the operation that failed and not the hook that asked, with what reports under it. A report names one; the type check refuses a name that is not here.
// A report for an operation that has no name here takes the name of the operation it reports, added here beside the others.
export const WRITERS = [
  // The stamp pass's lookup of the rows its messages wait on, its read of the transcript's size, and the read of the transcript for the cache.
  'stamp lookup',
  'transcript size',
  'cache read',
  // The background runner's rejection of a tick's status draw and stamp pass, and of its keepalive tick.
  'status draw',
  'keepalive tick',
  // A failed keepalive write, from any hook or from the status draw's recount.
  'keepalive write',
  // The session's keepalive reset, a default-on start, a default-auto start, and the session end's forgets.
  'session',
  // A ping's fork that threw, a ping's settle that threw, and the runner's rejection of a late reply's apply.
  'refresh',
  // A transcript learn's state work that threw, once for each run of its failures; the runner's rejection of a path learn or of a session start's learn, and the session start's restore and learn.
  'transcript learn',
  // The runner's rejection of a turn step's live touch.
  'live touch',
  // A failed stats write, whoever asked.
  'stats write',
  // A failed cold mark, and the model switch's reading of whether the switch forfeits a warm cache.
  'cold mark',
  // A failed tally write, and a failed write of the session's judged pauses.
  'tally write',
  'judged write',
  // The prompt hook's judging of the pause it ends and of the pause it starts.
  'prompt pause',
  // The reads and the comparison of the decision auto makes at a prompt, to switch keepalive on or off; a failed keepalive write in the switch reports under `keepalive write`.
  'auto switch',
  // The pause history's reads, writes and deletes, the session's pause read, and the runner's rejection of them.
  'pause store',
  // Every report in nightstep.ts, and the runner's rejection of the night step's learn, action, read and step.
  'night step',
  // A countdown press that threw, and the runner's rejection of one.
  'press',
  // The `/cachier` command hook's failure.
  'command',
  // A failed read of the engine's pane record, from the tick, the session start, a close, or the read after the mod's own open or close.
  'pane read',
  // The details pane's failed draw, and the runner's rejection of a pane toggle or of a pane that follows its draw's size.
  'pane draw',
  'pane open',
  // A price check that throws past its own handlers.
  'price check',
  // The price record's reads and writes, the stamp's included; a page fetch that failed or could not be read; the overrides file's read failure and each change of the skip or warning list; a failed cue
  // write, a cue clear that threw at session end, and a price sink that threw.
  'price store',
  'price page',
  'price overrides',
  'price cue',
] as const
export type Writer = (typeof WRITERS)[number]

// The writes each name has had this load, up to LINE_BUDGET, and one more once its `muted` line is written, which ends them. One is made per load, where the load's other state is made, and handed to every report:
// a name's budget is its own, whoever the caller is, so a load writes at most WRITERS.length × (LINE_BUDGET + 1) report writes whatever the faults do. A budget stops the writing, never the work that wrote.
export type FaultBudget = Map<Writer, number>
export const faultBudget = (): FaultBudget => new Map()

// A debug line's text: a fixed marker, then one JSON object. Without `--debug` or `--debug-file` the debug log goes nowhere.
export const lineOf = (marker: string, value: object): string => `${marker} ${JSON.stringify(value)}`

// The only write to the debug log.
function write($: Dollar, text: string) {
  $.ui.log(text, { to: 'debug' })
}

// One debug line, outside every budget: an activity record, one line for each event the user's activity or the mod's own request caused.
export function debugLine($: Dollar, marker: string, value: object) {
  write($, lineOf(marker, value))
}

// Spends one write of a debug budget that has had `spent` writes (none if undefined), and returns the writes it has then had: `texts` are written while the budget lasts, the call that would be its
// write after LINE_BUDGET writes the `muted` line under `marker` in its place, and later calls write nothing. Every debug budget counts by this one rule.
export function spendLine($: Dollar, spent: number | undefined, marker: string, muted: object, texts: readonly string[]): number {
  const writes = spent ?? 0
  if (writes > LINE_BUDGET) return writes
  if (writes === LINE_BUDGET) debugLine($, marker, muted)
  else for (const text of texts) write($, text)
  return writes + 1
}

// Writes `texts` as one write of `writer`'s budget, however many lines they are: the write that would be its 21st writes `cachier faults` with `writer`, `ended` `muted` and `lines` in their place. A list with no
// line writes nothing and spends nothing.
export function faultLines($: Dollar, budget: FaultBudget, writer: Writer, texts: readonly string[]) {
  if (texts.length === 0) return
  budget.set(writer, spendLine($, budget.get(writer), 'cachier faults', { writer, ended: 'muted', lines: LINE_BUDGET }, texts))
}

// A failure, logged with its stack under `writer`'s budget; the caller carries on without it.
export function report($: Dollar, budget: FaultBudget, writer: Writer, err: unknown) {
  faultLines($, budget, writer, [`cachier: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`])
}
