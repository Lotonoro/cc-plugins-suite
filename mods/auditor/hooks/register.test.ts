import { describe, expect, test } from 'claude-code/testing'
import { LOOKUP_TIMEOUT_MS, lineCommand, promptsCommand, searchCommand } from './transcript'
import { MEMORY, MEMORY_ACTION, MEMORY_FIELD, REVIEW_ENDED, printMemory, renderMemory } from './memory'
import { followUpText } from './notes'
import { pingText } from './ping'
import { BRIEF_COPY_BYTES, droppedOf, ENTRY_BYTES, keptTailBytes, markBlock } from './record'
import { FIRST_NAMES } from './names'
import { learn } from './reviewer'
import { keep, renderStanding } from './standing'
import type { MemoryEntry } from '../types/index'
import { REVIEWER_PROMPT } from './prompt'
import { CATALOG_IDS, CATALOG_NAMES, apiErrorLine, catalogFile, fakeEngine } from './fakes'
import * as register from './register'

const ON = { options: { log: true } }
// The error the engine throws from $.tool.call where no session is bound, as the plugin sees it: a HooksError whose message the plugin's name prefixes (the debug logs of the reviewer-memory live runs show it).
const NO_SESSION_BOUND_MESSAGE = 'auditor: $.tool.call is not available in this mode: no session is bound in this process (the REPL has not mounted and no headless session is built); catch it and carry on'

const stop = { stop_hook_active: false, last_assistant_message: 'Done.', transcript_path: '/tmp/w.jsonl' }
const QUIET_STOP = { ...stop, background_tasks: [], session_crons: [] }
const STALL_NOTE = 'Stalled: you said you would update the config and ended the turn; nothing will wake you.'
// Resolves on a timer, once every microtask under way has run: a plugin's own call that is not awaited settles beside the calls around it.
const drained = (): Promise<void> => new Promise(resolve => (globalThis as unknown as { setTimeout: (run: () => void, ms: number) => void }).setTimeout(resolve, 0))

// The session is s1, and the dispatch numbers name the log files.
const DIR = '/home/test/.claude/auditor/s1'
const ENTRIES = 'mcp__auditor__entries'
const TRANSCRIPT = 'mcp__auditor__transcript'
const NO_TRANSCRIPT = 'auditor has no session transcript to look in yet, so there is nothing to find'
const REFUSED = "this tool serves only auditor's reviewers their open review's record; it is not for this agent"
const NO_REVIEW = 'auditor has no review in progress for this reviewer, so there is no record to return'
const LOG_1 = `${DIR}/0001.json`
const LOG_2 = `${DIR}/0002.json`
// The events file the gate's changes of verdict, failures and dispatch errors are kept in, beside the review logs.
const EVENTS = `${DIR}/events.jsonl`
const isEvents = (path: string): boolean => path.endsWith('/events.jsonl')
// The files written so far but the events file, which is written at every attempt whose verdict changes.
const logWrites = (seen: { writes: { path: string }[] }): { path: string }[] => seen.writes.filter(w => !isEvents(w.path))
const TEN_MINUTES = 10 * 60 * 1000
// The clock reads a Stop makes before its dispatch's while the log option and the auditor are on: its own, for the record of the Stop. A test that sets the clock for the reading its Stop's dispatch decides on sets it this many ticks short, and a test that fails or holds a read by its place in the run counts them in.
const STOP_READS = 1
// Where the engine keeps its model catalog, under the test's home.
const CATALOG_DIR = '/home/test/.claude/cache/model-catalog'

type Env = Record<string, string>
type SpawnHold = { until: Promise<void>; reached?: () => void; result?: unknown }
type Opts = {
  // What the reviewer spawn answers: the value given, or what a function given answers for the spawn's event.
  spawn?: unknown
  // The reviewer spawn throws this message rather than answering.
  spawnThrows?: string
  // The reviewer spawn throws this message after its hook learned the agent's id: the spawn hook's write is staged by applying `learn` to the first conversation read after the throw, since the test's hooks sit beneath the plugin's and cannot throw above it.
  spawnThrowsAfterLearning?: string
  spawnNoId?: boolean
  // The model each reviewer spawn resolves to, in the order the reviewers are spawned (1-based): 'm' for one not listed.
  spawnModels?: string[]
  reviewerIds?: string[]
  agents?: { id: string; name?: string; type?: string; status?: string; description?: string; teammateId?: string; spawnedBy?: string }[]
  listFails?: boolean
  // Every agent list call rejects with this message.
  listFailsWith?: string
  // The first agent list call calls reached, then waits for until before the engine answers it.
  firstListHold?: { until: Promise<void>; reached?: () => void }
  // What a tool answers, by name: `isError` fails the call and `deny` refuses it, and the record counts either as a failed call.
  tools?: Record<string, { text: string; isError?: boolean; deny?: string }>
  // A call that fails whatever its tool's answer says, picked by its input.
  failsCall?: (call: any) => boolean
  // The canned answer of every host command; the fields not given keep a clean run's values.
  run?: { stdout?: string; exitCode?: number; isStdoutTruncated?: boolean }
  // Every host command is refused with this reason, as the engine refuses one it cannot start or one that outlasts its time.
  runRefused?: string
  // Each host command calls reached, then waits for until before the engine answers it: a scan a test holds open while other events run.
  runHold?: { until: Promise<void>; reached?: () => void }
  sendFails?: string
  sendThrows?: string
  // A note's send to main, below the plugin's gate: the sends numbered in `noteFailsAt` (1-based) are refused, every one throws with `noteThrows`, and the first is held until `until` once `reached` is called.
  noteFailsAt?: number[]
  noteThrows?: boolean
  noteHold?: { until: Promise<void>; reached?: () => void }
  // The reason the engine gives for every refused send, a note's or a message to the reviewer: 'main is gone' for a note, 'refused' for a message when not given.
  refusal?: string
  // The first prompt that carries context is dropped, or throws.
  contextPrompt?: 'drop' | 'throw'
  // Every conversation write whose value satisfies this is refused.
  writeRefusedWhen?: (c: any) => boolean
  writeFails?: string
  // Each fs.exists call whose path contains this is refused, as the engine refuses a check it cannot make.
  existsFails?: string
  // Each fs.read call whose path contains this is refused, as the engine refuses a file it cannot read.
  readFails?: string
  // The reviewer transcript's `$.fs.stat` calls from the one numbered this (1-based) on, and its byte-range `$.fs.read` calls from the one numbered this on, never answer, until a test lets `seen.transcriptHold` go, which it does before it ends.
  statHangsFrom?: number
  readHangsFrom?: number
  // Each pause the plugin asks of $.clock.sleep calls reached, then waits for until before it is over; a pause not held is over at once.
  sleepHold?: { until: Promise<void>; reached?: () => void }
  // Each fs.exists call whose path contains `path` calls reached, then waits for `until` before the engine answers it.
  existsHold?: { path: string; until: Promise<void>; reached?: () => void }
  clockFails?: boolean
  // The clock read with this number (1 for the first) rejects, and the rest answer.
  clockFailsAt?: number
  stateFails?: string
  // Only the first read of the conversation is refused, and the rest answer.
  firstConversationReadFails?: boolean
  // Every read of the conversation made while this holds is refused: a failure a test arms in the middle of its run, which the first-read failure cannot be, since any earlier read consumes that one.
  conversationReadFailsWhen?: () => boolean
  // The conversation a state written before this build holds, until the plugin first writes one.
  stateSeed?: unknown
  // The first conversation read made while a reviewer spawn is in flight answers as if the spawn's entry were gone: the read the spawn hook makes for the choice, staged where no real run can take the entry away.
  spawnEntryGone?: boolean
  // The first conversation read made while `when` holds for the conversation last written calls reached, then waits for `until` before it reads.
  getHold?: { when: (c: any) => boolean; until: Promise<void>; reached?: () => void }
  // The first conversation write made while `when` holds, for the value it writes, calls `reached` with that value, then waits for `until` before it lands: a write made meanwhile moves the state's version, so the held one misses and its change runs again.
  holdWrite?: { when: (written: any) => boolean; until: Promise<void>; reached: (written: any) => void }
  // Each write whose path contains `path` calls reached, then waits for `until` before it lands.
  hold?: { path: string; until: Promise<void>; reached?: () => void }
  // Each $.session.send calls reached, then waits for `until` before the engine answers it.
  sendHold?: { until: Promise<void>; reached?: () => void }
  // Each $.tool.call of this tool rejects, with this message when given.
  toolThrows?: string
  toolThrowsMessage?: string
  // Each TaskStop call is refused with this reason, or only the first `stopRefusals` of them when that is given.
  stopRefuses?: string
  stopRefusals?: number
  // The reason each TaskStop call is refused with, by call number (1-based); a call past the end is not refused.
  stopRefusalReasons?: string[]
  // What the agent list answers, given how many TaskStop calls had been made: the way to stage a reviewer that a stop does, or does not, take off the list.
  agentsAfterStops?: (stops: number) => NonNullable<Opts['agents']>
  // The first agent list call made after a TaskStop calls reached, then waits for until before the engine answers it.
  listHold?: { until: Promise<void>; reached?: () => void }
  // The first agent list call made while `when` holds for the conversation last written rejects (`listFailsWhen`), or calls reached and then waits for until before the engine answers it (`listHoldWhen`): a way to reach the one read a step makes, whatever reads came before it.
  listFailsWhen?: (c: any) => boolean
  listHoldWhen?: { when: (c: any) => boolean; until: Promise<void>; reached?: () => void }
  // The first agent list call made while `when` holds for the conversation last written answers `agents`, whatever the engine would otherwise answer: the answer only that one read sees.
  listAnswerWhen?: { when: (c: any) => boolean; agents: unknown[] }
  // A spawn a hold covers calls its `reached`, then waits for `until` before its result lands (`result` when given, else the reviewer's id). A single hold covers the spawns numbered `from` (1-based, 1 by default) through `to` when given; an array holds the spawn numbered i + 1 by its entry i, and an undefined entry holds none.
  spawnHold?: (SpawnHold & { from?: number; to?: number }) | (SpawnHold | undefined)[]
  // From the reviewer spawn numbered `spawnThrowsFrom` (1-based) on, the spawn throws; from `spawnDeniesFrom` on, it is refused.
  spawnThrowsFrom?: number
  spawnDeniesFrom?: number
  // The reason a denied reviewer spawn gives: 'spawn refused' when not given.
  spawnDenyReason?: string
  // Once the reviewer spawn numbered `writesFailFromSpawn` (1-based) has been made, every conversation write is refused.
  writesFailFromSpawn?: number
  // With `listFailsAt`, the agent list call with that number (1 for the first) rejects and the rest answer.
  listFailsAt?: number
  // Every agent list call made after a TaskStop rejects.
  listFailsAfterStop?: boolean
  // Each session id read calls reached, then waits for `until` before the engine answers it; a hold covers the reads numbered `from` (1-based, 1 by default) through `to` when given.
  sessionIdHold?: { until: Promise<void>; reached?: () => void; from?: number; to?: number }
  // Each $.tool.call of `tool`, in the order the calls arrive, waits for its gate in `untils` before the engine answers it.
  toolHolds?: { tool: string; untils: Promise<void>[] }
  // What the session's cost ledger answers ($.session.usage): the dollars (100 when not given), no `cost` at all, or a non-finite figure. A rejection or no answer cannot be staged here: the reader's own tests stage them.
  ledger?: number | 'absent' | 'nan'
  // The `usage` the bottom of every compaction reports, as core does when it made a summarizing request.
  compactUsage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }
  // What the plugin's own store holds when the test starts, by key (the last model set, the stored ids).
  store?: Record<string, unknown>
  // Every store read, or every store write, rejects; or every store call never answers.
  storeReadFails?: boolean
  storeWriteFails?: boolean
  storeHangs?: boolean
  // A call the plugin bounds at one second has passed its bound as soon as its timer is set: one that has not answered by then is late.
  boundsPass?: boolean
  // What the engine's model catalog directory holds, by file name: one file with the catalog `catalogFile` gives when not given, or `'none'` for a directory that is missing.
  catalog?: Record<string, string> | 'none'
  // What the availableModels setting holds: nothing when not given. The setting is read only here, never from the user's own.
  available?: unknown
  // What a hook beneath the plugin's `classic.Stop` answers, given the Stop's input; the engine's own bottom answers nothing (`{}`). It may be async, and one that throws is skipped, as the engine skips any hook that fails.
  beneath?: (e: any) => unknown
  // What human-plugin's state holds, by key: a key not given has no value, as before its owner's first write. A test sets a key on `seen.human` to change it between stops.
  human?: { todo?: unknown; list?: unknown }
  // A read of this key of human-plugin's state (`todo` or `list`) is refused.
  humanReadFails?: string
  // A read of this key of human-plugin's state calls reached, then waits for until before the engine answers it.
  humanReadHold?: { key: string; until: Promise<void>; reached?: () => void }
}

// The hold that covers the reviewer spawn numbered `n` (1-based), when one does.
const heldAt = (hold: Opts['spawnHold'], n: number): SpawnHold | undefined => {
  if (Array.isArray(hold)) return hold[n - 1]
  if (hold === undefined || n < (hold.from ?? 1) || n > (hold.to ?? Infinity)) return undefined
  return hold
}

// The running test's engine record, so a helper given only `$` reads the conversation as the plugin last wrote it. Module-level, as STEP is: the tests of a file run one at a time.
const current: { seen?: { conversation: any; spawns: any[] }; seed?: any } = {}

// The engine's answers. The reviewer spawns as agent ag1; any other subagent spawns as sub1.
// The files map backs $.fs.read and $.fs.write, so a log can be read back as the worker's plugin would see it.
const engine = (on: any, opts: Opts = {}) => {
  const env: Env = { HOME: '/home/test' }
  const tools = opts.tools ?? {}
  const files: Record<string, string> = {}
  const seen = {
    spawns: [] as any[], sends: [] as any[], notes: [] as any[], prompts: [] as string[], contexts: [] as any[], toasts: [] as string[],
    conversation: undefined as any,
    registered: [] as any[], commands: [] as any[], registeredTools: [] as any[], runs: [] as any[], logs: [] as any[], reads: [] as string[], writes: [] as { path: string; text: string }[], appends: [] as any[], received: [] as any[], toolCalls: [] as any[], compactions: [] as any[],
    files, clock: 1000,
    // Each timer the plugin set with $.clock.after, in order: the wait asked and the call that makes it fire. None fires unless a test fires it.
    timers: [] as { ms: number; fire: () => void }[],
    // Each period of a $.clock.every the plugin set, in the order the engine asked them: the wait asked and the call that ends it, which runs the plugin's callback; the engine asks the next period once a callback has run. None ends unless a test ends it (`minutePasses`).
    ticks: [] as { ms: number; fire: () => void }[],
    // The event of each $.ui.invalidate call the plugin made, in order.
    invalidations: [] as string[],
    flights: [] as string[][], clockHold: undefined as { until: Promise<void>; reached: () => void } | undefined, clockCalls: 0, stripBriefs: false,
    session: 's1',
    listCalls: 0, conversations: [] as any[],
    // How many agent list calls had been made when each reviewer spawn reached the engine.
    listCallsAtSpawn: [] as number[],
    // Each TaskStop call, with how many agents had been spawned when it was made.
    stops: [] as { task_id: string; spawns: number }[],
    // The number of files written when each TaskStop call was made, in the order the stops were made: the events file's writes are not counted, since it is written at every attempt.
    stopWrites: [] as number[],
    // The conversation writes attempted so far, and the attempt number (1-based) that is refused.
    stateWriteAttempts: 0,
    stateWritesFailAt: undefined as number | undefined,
    // The conversation reads made so far, and the read number (1-based) that is refused.
    conversationReads: 0,
    conversationReadFailsAt: undefined as number | undefined,
    // Whether the engine has emptied the conversation (`emptyConversation`): its reads answer no value, at the version the state stands at, until the plugin's next landed write.
    conversationEmptied: false,
    // The cost ledger reads made so far.
    ledgerReads: 0,
    // The plugin's own store: what it holds, the keys read, and the writes made, in order.
    store: { ...opts.store } as Record<string, unknown>,
    storeReads: [] as string[],
    storeWrites: [] as { key: string; value: unknown }[],
    storeHold: gate(),
    // The directories the plugin listed to find the model catalog.
    catalogLists: [] as string[],
    // What human-plugin's state holds (`Opts['human']`), and the keys of it the plugin has read, in order.
    human: { ...opts.human } as { todo?: unknown; list?: unknown },
    humanReads: [] as string[],
    // The reads of the availableModels setting made so far.
    settingsReads: 0,
    // The paths `$.fs.stat` was asked about; the reads that asked for a byte range, which are the reviewer transcript's (the plugin's own file reads are in `reads`), with the range each asked for; the pauses `$.clock.sleep` was asked for, in milliseconds; and the gate that holds the calls `statHangsFrom` and `readHangsFrom` name.
    stats: [] as string[],
    rangeReads: [] as { path: string; offset?: number; length?: number }[],
    sleeps: [] as number[],
    transcriptHold: gate(),
  }
  current.seen = seen
  current.seed = opts.stateSeed
  // The reviewer's spawns take the ids in reviewerIds in order, then ag1.
  let reviewerSpawns = 0
  const learnedOnThrow: { pending?: (c: any) => any } = {}
  const reviewerId = (): string => opts.reviewerIds?.[reviewerSpawns++] ?? 'ag1'
  on('classic.Stop', async (_$: any, e: any) => (await opts.beneath?.(e)) ?? {})
  on('classic.PostToolBatch', () => ({}))
  on('classic.SessionStart', () => ({}))
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }))
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_$: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.version', () => ({ value: { version: '2.1.293', base: '2.1.293', builtAt: '2026-10-01T00:00:00Z' } }))
  on('env.get', (_$: any, e: any) => ({ value: env[e.name] }))
  // The plugin's own store, in memory as the engine keeps one: a value reads back as JSON. A failed call is a denial: a hook that throws is skipped, and the call would reach the engine's own store. A call held (`storeHangs`) waits for the test to let its store go, which a test does before it ends.
  on('store.get', async (_$: any, e: any) => {
    seen.storeReads.push(e.key)
    if (opts.storeHangs === true) await seen.storeHold.until
    if (opts.storeReadFails === true) return { deny: 'store unreadable' }
    return { value: seen.store[e.key] }
  })
  on('store.set', async (_$: any, e: any) => {
    if (opts.storeHangs === true) await seen.storeHold.until
    if (opts.storeWriteFails === true) return { deny: 'store full' }
    seen.storeWrites.push({ key: e.key, value: structuredClone(e.value) })
    seen.store[e.key] = structuredClone(e.value)
    return { value: undefined }
  })
  on('clock.now', async () => {
    if (opts.clockFails === true) throw new Error('clock unavailable')
    seen.clockCalls++
    if (seen.clockCalls === opts.clockFailsAt) throw new Error('clock unavailable')
    seen.clockHold?.reached()
    if (seen.clockHold !== undefined) await seen.clockHold.until
    return { value: seen.clock++ }
  })
  let sessionIdCalls = 0
  on('session.id', async () => {
    sessionIdCalls++
    const hold = opts.sessionIdHold
    if (hold !== undefined && sessionIdCalls >= (hold.from ?? 1) && sessionIdCalls <= (hold.to ?? Infinity)) {
      hold.reached?.()
      await hold.until
    }
    return { value: seen.session }
  })
  let listHeld = false
  let firstListHeld = false
  let listFailedWhen = false
  let listHeldWhen = false
  let listAnsweredWhen = false
  on('agent.list', () => {
    seen.listCalls++
    if (opts.listFailsWith !== undefined) throw new Error(opts.listFailsWith)
    if (seen.listCalls === opts.listFailsAt) throw new Error('agent list unavailable')
    if (opts.listFails === true || (opts.listFailsAfterStop === true && seen.stops.length > 0)) throw new Error('agent list unavailable')
    if (opts.listFailsWhen !== undefined && !listFailedWhen && opts.listFailsWhen(seen.conversation)) {
      listFailedWhen = true
      throw new Error('agent list unavailable')
    }
    if (opts.listAnswerWhen !== undefined && !listAnsweredWhen && opts.listAnswerWhen.when(seen.conversation)) {
      listAnsweredWhen = true
      return { value: opts.listAnswerWhen.agents }
    }
    const answer = { value: opts.agentsAfterStops?.(seen.stops.length) ?? opts.agents ?? [] }
    if (opts.listHoldWhen !== undefined && !listHeldWhen && opts.listHoldWhen.when(seen.conversation)) {
      listHeldWhen = true
      opts.listHoldWhen.reached?.()
      return opts.listHoldWhen.until.then(() => answer)
    }
    if (opts.firstListHold !== undefined && !firstListHeld) {
      firstListHeld = true
      opts.firstListHold.reached?.()
      return opts.firstListHold.until.then(() => answer)
    }
    if (opts.listHold === undefined || listHeld || seen.stops.length === 0) return answer
    listHeld = true
    opts.listHold.reached?.()
    return opts.listHold.until.then(() => answer)
  })
  // The model catalog the engine caches, and the setting that filters it: both answer from the test, so no read reaches the user's own files. A read of the catalog is recorded apart from the plugin's own file reads.
  const catalog = opts.catalog === 'none' ? undefined : (opts.catalog ?? { 'a-cc.json': catalogFile() })
  on('fs.list', (_$: any, e: any) => {
    seen.catalogLists.push(e.path)
    if (catalog === undefined || e.path !== CATALOG_DIR) return { deny: 'no such directory' }
    return { value: Object.entries(catalog).map(([name, text]) => ({ name, kind: 'file', size: text.length, mtimeMs: 1, isLink: false })) }
  })
  on('settings.read', () => {
    seen.settingsReads++
    return { value: opts.available === undefined ? {} : { availableModels: opts.available } }
  })
  on('fs.read', async (_$: any, e: any) => {
    if (e.path.startsWith(`${CATALOG_DIR}/`)) {
      const text = catalog?.[e.path.slice(CATALOG_DIR.length + 1)]
      return text === undefined ? { deny: 'no such file' } : { value: text }
    }
    const ranged = e.offset !== undefined || e.length !== undefined
    if (ranged) {
      seen.rangeReads.push({ path: e.path, offset: e.offset, length: e.length })
      if (opts.readHangsFrom !== undefined && seen.rangeReads.length >= opts.readHangsFrom) await seen.transcriptHold.until
    } else seen.reads.push(e.path)
    if (opts.readFails !== undefined && e.path.includes(opts.readFails)) return { deny: 'read refused' }
    if (!(e.path in files)) return { deny: 'no such file' }
    return { value: ranged ? byteRange(files[e.path] ?? '', e.offset ?? 0, e.length) : files[e.path] }
  })
  // A path that was written is a file whose size is its text's bytes, and one that was not leads nowhere, which the engine refuses.
  on('fs.stat', async (_$: any, e: any) => {
    seen.stats.push(e.path)
    if (opts.statHangsFrom !== undefined && seen.stats.length >= opts.statHangsFrom) await seen.transcriptHold.until
    return e.path in files ? { value: { kind: 'file', size: sliceBytes(files[e.path] ?? ''), mtimeMs: 1, isLink: false } } : { deny: 'no such file' }
  })
  // A pause is recorded and over at once, unless a test holds it.
  on('clock.sleep', async (_$: any, e: any) => {
    seen.sleeps.push(e.ms)
    if (opts.sleepHold !== undefined) {
      opts.sleepHold.reached?.()
      await opts.sleepHold.until
    }
    return { value: undefined }
  })
  on('fs.write', async (_$: any, e: any) => {
    if (opts.writeFails !== undefined && e.path.includes(opts.writeFails)) throw new Error('disk full')
    if (opts.hold !== undefined && e.path.includes(opts.hold.path)) {
      opts.hold.reached?.()
      await opts.hold.until
    }
    seen.writes.push({ path: e.path, text: e.text })
    files[e.path] = e.text
    return { value: undefined }
  })
  // What exists is what was written: a check answers from the files map, as a read does.
  on('fs.exists', async (_$: any, e: any) => {
    if (opts.existsHold !== undefined && e.path.includes(opts.existsHold.path)) {
      opts.existsHold.reached?.()
      await opts.existsHold.until
    }
    if (opts.existsFails !== undefined && e.path.includes(opts.existsFails)) return { deny: 'exists refused' }
    return { value: e.path in files }
  })
  // Every append is recorded, so a test can show the plugin appends no row.
  on('session.append', async (_$: any, e: any, next: any) => {
    seen.appends.push(structuredClone(e.message))
    return next(e)
  })
  // The bottom of the delivery chain: a delivery that reaches it is queued as it arrived, and recorded.
  on('session.receive', (_$: any, e: any) => (seen.received.push(e), { text: e.text }))
  on('ui.toast', (_$: any, e: any) => (seen.toasts.push(e.text), { value: undefined }))
  on('ui.log', (_$: any, e: any) => (seen.logs.push(e), { value: undefined }))
  let toolHeldCalls = 0
  on('tool.call', async (_$: any, e: any) => {
    seen.toolCalls.push(e)
    if (opts.toolHolds !== undefined && opts.toolHolds.tool === e.tool) await opts.toolHolds.untils[toolHeldCalls++]
    if (e.tool === 'TaskStop') {
      seen.stops.push({ task_id: e.task_id, spawns: seen.spawns.length })
      seen.stopWrites.push(logWrites(seen).length)
    }
    if (e.tool === 'TaskStop' && opts.stopRefuses !== undefined && seen.stops.length <= (opts.stopRefusals ?? Infinity)) return { deny: opts.stopRefuses }
    if (e.tool === 'TaskStop' && opts.stopRefusalReasons?.[seen.stops.length - 1] !== undefined) return { deny: opts.stopRefusalReasons[seen.stops.length - 1] }
    if (e.tool === opts.toolThrows) return Promise.reject(new Error(opts.toolThrowsMessage ?? 'tool unavailable'))
    const answer = tools[e.tool] ?? { text: `ran ${e.tool}` }
    return answer.deny === undefined ? { ref: 1, result: null, text: answer.text, isError: answer.isError || opts.failsCall?.(e) === true } : { deny: answer.deny }
  })
  let getHeld = false
  let entryTaken = false
  on('state.get', async (_$: any, e: any, next: any) => {
    // human-plugin's keys answer from the test, by plugin and key; the plugin's own conversation is the rest.
    if (e.plugin === 'human-plugin') {
      seen.humanReads.push(e.key)
      const hold = opts.humanReadHold
      if (hold !== undefined && e.key === hold.key) {
        hold.reached?.()
        await hold.until
      }
      if (e.key === opts.humanReadFails) return { deny: 'state unavailable' }
      return { value: { value: seen.human[e.key as 'todo' | 'list'] } }
    }
    const own = e.plugin === 'auditor' && e.key === 'conversation'
    if (own) seen.conversationReads++
    if (own && ((opts.firstConversationReadFails === true && seen.conversationReads === 1) || seen.conversationReads === seen.conversationReadFailsAt)) return { deny: 'state unavailable' }
    if (own && opts.conversationReadFailsWhen?.() === true) return { deny: 'state unavailable' }
    if (own && learnedOnThrow.pending !== undefined && seen.conversation !== undefined) {
      const answer = await next(e)
      const learns = learnedOnThrow.pending
      learnedOnThrow.pending = undefined
      return { ...answer, value: { ...answer.value, value: learns(answer.value.value) } }
    }
    if (own && opts.spawnEntryGone === true && !entryTaken && (seen.conversation?.spawnsInFlight?.length ?? 0) > 0) {
      entryTaken = true
      const answer = await next(e)
      return { ...answer, value: { ...answer.value, value: { ...answer.value.value, spawnsInFlight: [] } } }
    }
    if (own && opts.getHold !== undefined && !getHeld && opts.getHold.when(seen.conversation)) {
      getHeld = true
      opts.getHold.reached?.()
      await opts.getHold.until
    }
    if (own && seen.conversationEmptied) {
      const answer = await next(e)
      return { ...answer, value: { ...answer.value, value: undefined } }
    }
    return opts.stateFails !== undefined && e.plugin === 'auditor' && e.key === opts.stateFails ? { deny: 'state unavailable' } : opts.stateSeed !== undefined && own && seen.conversation === undefined ? { value: { value: opts.stateSeed } } : next(e)
  })
  // The conversation as the plugin last wrote it; stripBriefs writes it as a state from before briefsInFlight existed.
  let writeHeld = false
  on('state.set', async (_$: any, e: any, next: any) => {
    if (e.key === 'conversation' && opts.holdWrite !== undefined && !writeHeld && opts.holdWrite.when(e.value)) {
      writeHeld = true
      opts.holdWrite.reached(e.value)
      await opts.holdWrite.until
    }
    if (e.key === 'conversation') seen.stateWriteAttempts++
    if (e.key === 'conversation' && opts.writesFailFromSpawn !== undefined && seen.spawns.filter(sp => typeOf(sp) === 'auditor:reviewer').length >= opts.writesFailFromSpawn) return { deny: 'state write unavailable' }
    if (e.key === 'conversation' && seen.stateWriteAttempts === seen.stateWritesFailAt) return { deny: 'state write unavailable' }
    if (e.key === 'conversation' && opts.writeRefusedWhen?.(e.value) === true) return { deny: 'state write unavailable' }
    if (e.key === 'conversation') {
      seen.conversation = e.value
      seen.conversations.push(e.value)
      seen.conversationEmptied = false
    }
    return next(seen.stripBriefs && e.key === 'conversation' ? { ...e, value: { ...e.value, briefsInFlight: undefined } } : e)
  })
  on('process.run', (_$: any, e: any) => {
    seen.runs.push(e)
    const answer = opts.runRefused === undefined ? { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...opts.run } } : { deny: opts.runRefused }
    if (opts.runHold === undefined) return answer
    opts.runHold.reached?.()
    return opts.runHold.until.then(() => answer)
  })
  on('agent.register', (_$: any, e: any) => (seen.registered.push(e), { value: { agent: e.name } }))
  on('command.register', (_$: any, e: any) => (seen.commands.push(e), { value: { command: e.name } }))
  on('tool.register', (_$: any, e: any) => (seen.registeredTools.push(e), { value: { tool: `mcp__auditor__${e.name}` } }))
  on('agent.spawn', async (_$: any, e: any) => {
    seen.spawns.push(e)
    seen.flights.push([...(seen.conversation?.briefsInFlight ?? [])])
    const type = e.subagent_type ?? e.subagentType
    if (type === 'auditor:reviewer') {
      seen.listCallsAtSpawn.push(seen.listCalls)
      if (opts.spawnThrows !== undefined) throw new Error(opts.spawnThrows)
      if (opts.spawnThrowsAfterLearning !== undefined) {
        const id = reviewerId()
        learnedOnThrow.pending = c => learn(c, e.prompt, id, 'm', e.name)
        throw new Error(opts.spawnThrowsAfterLearning)
      }
      const reviewersSpawned = seen.spawns.filter(s => typeOf(s) === 'auditor:reviewer').length
      if (opts.spawnThrowsFrom !== undefined && reviewersSpawned >= opts.spawnThrowsFrom) throw new Error('spawn down')
      if (opts.spawnDeniesFrom !== undefined && reviewersSpawned >= opts.spawnDeniesFrom) return { deny: opts.spawnDenyReason ?? 'spawn refused' }
      const hold = heldAt(opts.spawnHold, reviewersSpawned)
      if (hold !== undefined) {
        hold.reached?.()
        await hold.until
        if (hold.result !== undefined) return hold.result
      }
      const answered = typeof opts.spawn === 'function' ? opts.spawn(e) : opts.spawn
      return answered ?? (opts.spawnNoId === true ? { model: 'm' } : { model: opts.spawnModels?.[reviewersSpawned - 1] ?? 'm', agentId: reviewerId() })
    }
    return { model: 'm', agentId: 'sub1' }
  })
  // A send to the main conversation is a reviewer's note, kept apart from the briefs in `notes`; the note options shape its answer.
  on('session.send', async (_$: any, e: any) => {
    if (e.to === 'main') {
      seen.notes.push(e)
      const n = seen.notes.length
      if (opts.noteHold !== undefined && n === 1) {
        opts.noteHold.reached?.()
        await opts.noteHold.until
      }
      if (opts.noteThrows === true) throw new Error('note send threw')
      return opts.noteFailsAt?.includes(n) === true ? { isDelivered: false, reason: opts.refusal ?? 'main is gone' } : { isDelivered: true }
    }
    seen.sends.push(e)
    seen.flights.push([...(seen.conversation?.briefsInFlight ?? [])])
    if (opts.sendHold !== undefined) {
      opts.sendHold.reached?.()
      await opts.sendHold.until
    }
    return e.to === opts.sendThrows ? Promise.reject(new Error('send threw')) : e.to === opts.sendFails ? { isDelivered: false, reason: opts.refusal ?? 'refused' } : { isDelivered: true }
  })
  let contextRefused = false
  on('prompt.submit', async (_$: any, e: any) => {
    // The first prompt that carries context is dropped, or throws, as another plugin's hook below the auditor's might.
    if (e.context !== undefined && opts.contextPrompt !== undefined && !contextRefused) {
      contextRefused = true
      if (opts.contextPrompt === 'throw') throw new Error('prompt hook failed')
      return { drop: 'another hook dropped it' }
    }
    seen.prompts.push(e.text)
    seen.contexts.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('turn.step', async function* (_$: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: STEP, toolUses: [], stopReason: 'end_turn', usage: STEP_USAGE }
  })
  // The bottom of a compaction: each one that reaches it is recorded, and answered with the messages it was given, since a compaction leaves at least one.
  on('session.compact', (_$: any, e: any) => (seen.compactions.push(e), { messages: e.messages, usage: opts.compactUsage }))
  // A timer the plugin sets fires only when a test fires it (the ledger reader's one-second bound is staged in its own tests).
  on('clock.after', async (_$: any, e: any) => {
    const fired = gate()
    seen.timers.push({ ms: e.ms, fire: fired.open })
    if (opts.boundsPass === true && e.ms === 1000) fired.open()
    await fired.until
    return { value: undefined }
  })
  // A repeating timer: each period is one dispatch, which ends when a test ends it, and the engine asks the next once the plugin's callback has run.
  on('clock.every', async (_$: any, e: any) => {
    const fired = gate()
    seen.ticks.push({ ms: e.ms, fire: fired.open })
    await fired.until
    return { value: undefined }
  })
  // Each redraw the plugin asks for is recorded; the kit answers it beneath, and a mounted drawing follows it.
  on('ui.invalidate', (_$: any, e: any, next: any) => {
    seen.invalidations.push(e.event)
    return next(e)
  })
  // The ledger: the figures the status line totals, with the context and rate-limit fields the call always carries.
  on('session.usage', () => {
    seen.ledgerReads++
    const ledger = opts.ledger ?? 100
    const base = { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] }
    return { value: ledger === 'absent' ? base : { ...base, cost: { usd: ledger === 'nan' ? Number.NaN : ledger } } }
  })
  return seen
}

// The bytes of `text` from `offset`, at most `length` of them (the rest where it is not given), as the engine's range read answers: a character the range cuts reads U+FFFD at the edge.
const byteRange = (text: string, offset: number, length?: number): string => {
  const bytes = new TextEncoder().encode(text)
  return new TextDecoder().decode(bytes.subarray(offset, length === undefined ? undefined : offset + length))
}

// What the engine does to the conversation at a /clear, between the session's end and the new session's start (measured on engine 2.1.311): the state is scoped to the session id in force, so the new session reads it unset, while a variable of the hooks module written at the end is still there. The kit keeps the state, so a test says when. A write by the test's own `$` cannot stand in for it: `$.state.set` is raised by the value's owner alone, and it would count among the plugin's writes.
const emptyConversation = (seen: { conversationEmptied: boolean }): void => {
  seen.conversationEmptied = true
}

// A /clear as 2.1.311 runs one: the session ends with reason clear (`endOfClear`), the engine empties the conversation state, and the new session starts with source clear (`startOf`). `cleared` runs the three in order, so a test that goes through it checks what the /clear carries and not a state the engine would have emptied.
const endOfClear = ($: any) => $.session.end({ reason: 'clear', sessionId: 's1' } as any)
const startOf = ($: any, source: string, path = '/tmp/w.jsonl') => $.classic.SessionStart({ source, transcript_path: path } as any)
const cleared = async ($: any, seen: ReturnType<typeof engine>) => {
  await endOfClear($)
  emptyConversation(seen)
  await startOf($, 'clear')
}

// The writes into a record or live directory: no entry is written to a file, so there are none.
const entryWrites = (seen: { writes: { path: string }[] }) => seen.writes.filter(w => /\/(record|live)\//.test(w.path))

// The entries as a page carries them, each as its own block, the first under the number `first`: an entry keeps the number it was recorded under, so the entries recorded while a review is open follow those the review holds.
const BLOCKS_FROM = (first: number, ...entries: string[]) => entries.map((entry, i) => `[${first + i}] ${entry}\n\n`).join('')
const BLOCKS = (...entries: string[]) => BLOCKS_FROM(1, ...entries)

// The one page of review n's record that holds every entry given, the first numbered `first`.
const RECORD_FROM = (n: number, first: number, ...entries: string[]) => `Record of auditor review ${n}: entries ${first}-${first + entries.length - 1} of ${first + entries.length - 1}\n\n${BLOCKS_FROM(first, ...entries)}`
const RECORD_OF = (n: number, ...entries: string[]) => RECORD_FROM(n, 1, ...entries)

// The one page of the live entries after review n's dispatch that holds every entry given, the first numbered `first`.
const LIVE_FROM = (n: number, first: number, ...entries: string[]) => `Live entries recorded after auditor review ${n} was dispatched: entries ${first}-${first + entries.length - 1} of ${first + entries.length - 1}\n\n${BLOCKS_FROM(first, ...entries)}`
const LIVE_OF = (n: number, ...entries: string[]) => LIVE_FROM(n, 1, ...entries)

// The live answer while no entry has been recorded since review n's dispatch.
const NONE_SINCE = (n: number) => `No entries have been recorded since auditor review ${n} was dispatched.`

// The reviewer's tool, called as the reviewer (ag1) unless told otherwise: the text it answers with.
const entriesOf = async ($: any, args: { which: 'record' | 'live'; from?: number }, agentId = 'ag1') => (await $.tool.call({ tool: ENTRIES, agentId, ...args })).result

// A promise and the call that resolves it, for a write or spawn a test holds open.
const gate = () => {
  let open = (): void => undefined
  const until = new Promise<void>(resolve => { open = resolve })
  return { until, open }
}

// A reviewer spawn held open from the spawn numbered `from` on: `hold` is the engine option, `reached` resolves once the spawn is under way, and `land` lets its result, with the id, land.
const heldSpawn = (from = 1) => {
  const release = gate()
  const reached = gate()
  return { hold: { from, until: release.until, reached: reached.open }, reached: reached.until, land: release.open }
}

// A review's log file, parsed; undefined when no file was written.
const logOf = (seen: { files: Record<string, string> }, path: string): any => (path in seen.files ? JSON.parse(seen.files[path] ?? 'null') : undefined)

// The debug lines logged so far that contain `text`.
const debugLines = (seen: { logs: { text: string }[] }, text: string): string[] => seen.logs.map(line => line.text).filter(line => line.includes(text))

// The one debug line a lapse writes: the review, its cause and its age in seconds; the reviewer the state held, with its status in the agent list (`held` reads `none` for no reviewer); the turn ends counted on the review by reason, and the agent of the latest; the reviewer its brief reached; and the plugin spawns the state did not know, with their label.
const lapseLine = (p: { review: number; cause: 'no start' | 'no finish'; seconds: number; held?: string; former?: number; letGo?: number; last?: string; briefed?: string; unknown: number | 'unread' }): string =>
  `auditor: review ${p.review} lapsed (${p.cause}) after ${p.seconds} s; held reviewer ${p.held ?? 'none'}; turn ends counted on it: former reviewer ${p.former ?? 0}, let go during its settle ${p.letGo ?? 0}, last counted agent ${p.last ?? 'none'}; briefed reviewer ${p.briefed ?? 'none'}; unknown plugin spawns, possibly another conversation's: ${p.unknown}`
const lapseLines = (seen: { logs: { text: string }[] }): string[] => debugLines(seen, ' lapsed (')

// The lines logged to the transcript so far, as text.
const transcriptLines = (seen: { logs: { text: string; to: string }[] }): string[] => seen.logs.filter(line => line.to === 'transcript').map(line => line.text)

// The debug lines that say the engine refused a conversation write for its size. The test engine the testing module provides refuses a value over 4,194,304 characters itself, in the live engine's words (`$.state.set: the value is N characters, over the 4194304 limit`); the harness below adds no check of its own, and the plugin logs the refusal where it catches it.
const refusedForSize = (seen: { logs: { text: string }[] }): string[] => debugLines(seen, 'characters, over the')

// Every name a reviewer can be spawned under: `auditor-` and a first name of the list.
const DRAWN_NAMES: string[] = FIRST_NAMES.map(first => `auditor-${first}`)

// The names the reviewer spawns of the running test were given, in the order they were spawned. The draw's random number is the engine's own, which a test cannot fix, so a test that needs a reviewer's name reads it off its spawn.
const spawnedNames = (): string[] => (current.seen?.spawns ?? []).filter(s => typeOf(s) === 'auditor:reviewer').map(s => s.name)

// The name the latest reviewer spawn was given; a test that has spawned none gives the name it means.
const drawnName = (): string => {
  const name = spawnedNames().at(-1)
  if (typeof name !== 'string') throw new Error('no reviewer has been spawned, so none has a drawn name: give the name')
  return name
}

// The reviewer spawns of the running test are `count`, each under a name of the list that no other took.
const expectDrawnApart = (count: number): void => {
  const names = spawnedNames()
  expect(names.length).toBe(count)
  expect(new Set(names).size).toBe(count)
  for (const name of names) expect(DRAWN_NAMES).toContain(name)
}

// A reviewer's final report as it arrives at prompt.submit in a session without agent teams: the hand-back marker opening the first line, which names the reviewer.
const HANDBACK = (body: string, name = drawnName()) => ({
  text: `[Subagent hand-back] ${name} done\n${body}`,
  wait: false,
  origin: { kind: 'peer' as const },
})

// The reviewer's turn ending, with its answer.
const TURN_END = (agentId: string, answer = '', usage?: unknown) => ({ answer, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', agentId, usage }) as any

// The report a hand-back carries: the lines after its marker's line.
const REPORT = (hand: { text: string }): string => {
  const lines = hand.text.split('\n')
  return lines.slice(lines.findIndex(line => line.includes('[Subagent hand-back]')) + 1).join('\n')
}

// A note as the reviewer sends it: its first line names its review.
const FRAMED = (number: number, text: string): string => `auditor, review ${number}:\n${text}`

// The engine's stamp on a send from the model inside an agent this plugin spawned.
const REVIEWER_ORIGIN = { kind: 'plugin' as const, name: 'auditor' }

// A reviewer's SendMessage, as its session.send arrives: to main, its text the review line for `number`, then the body.
const SEND = (number: number, body: string, agentId = 'ag1', to = 'main') => ({ to, text: FRAMED(number, body), origin: REVIEWER_ORIGIN, agentId }) as any

// The texts that reached the bottom of the send chain for the main conversation: the notes the gate let through.
const toMain = (seen: { notes: { text: string }[] }): string[] => seen.notes.map(s => s.text)

// A delivered note arriving at the worker, as Task 1 measured it: a peer prompt carrying the reviewer's agent message.
const ARRIVED = (number: number, body: string, from = drawnName()) => ({ text: `<agent-message from="${from}">\n${FRAMED(number, body)}\n</agent-message>`, wait: false, origin: { kind: 'peer' as const }, isMeta: true }) as any

// The review number a reviewer sends its note under: its open review's while it is the stored reviewer, else 0, a number no review has, as a former reviewer's older number is refused.
const sendNumber = (agentId: string): number => {
  const c = current.seen?.conversation ?? current.seed
  return c?.reviewer?.id === agentId ? (c?.review?.number ?? 0) : 0
}

// A reviewer sends `body` as its note to main with SendMessage, under `number` when given; resolves to the send's result.
const noteSent = async ($: any, body: string, agentId = 'ag1', number?: number) => $.session.send(SEND(number ?? sendNumber(agentId), body, agentId))

// Whether an answer is a note: neither empty nor the quiet status.
const isNote = (answer: string): boolean => answer.trim() !== '' && answer.trim() !== 'Nothing to note.'

const ESCALATED_TOAST = 'auditor: the reviewer escalated a disagreement; see its note to the worker'

// The words a run's second failure with the engine-error class is told in, for a test whose clock is the engine's own: its two times of day are the host's time zone's.
const FAILING_TOLD = /^auditor: reviews failing since \d\d:\d\d: the review stopped on an engine error, no code\. Next try \d\d:\d\d, or at your next prompt\.$/
// The PushNotification calls the plugin has made, as the mock recorded them.
const pushesOf = (seen: { toolCalls: any[] }): any[] => seen.toolCalls.filter(call => call.tool === 'PushNotification')

// A named agent's end-of-run status notice as the team mailbox carries it to session.receive, in the shape measured live.
const END_NOTICE = (from: string, result = 'Nothing to note.') => JSON.stringify({ type: 'idle_notification', from, timestamp: '2026-10-28T07:55:44.204Z', idleReason: 'available', result })

// What the receive hook answers for a known reviewer's end-of-run notice.
const CONSUMED = { consumed: 'auditor reviewer end-of-run notice' }

// The worker's turn ending on the main loop (no agentId), with its answer.
const mainTurnEnd = ($: any) => $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

const COMPOSER = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' }

// The live shape of a reviewer's hand-back: the spawn name alone on the envelope's first line, the hand-back wording on the next.
const LIVE_HANDBACK = (body: string, name = drawnName()) => ({
  text: `<agent-message from="${name}">\n[Subagent hand-back] ${name} done\n${body}`,
  wait: false,
  origin: { kind: 'peer' as const },
})

// A note the reviewer sent back in a hand-back.
const NOTE = () => HANDBACK('a.ts:4 swallows it.')

// A reviewer's task notification as it arrives at prompt.submit: its summary names the reviewer's description and how the task ended.
// The shape is from a live failed notice captured 2026-10-23.
const NOTICE = (summary: string) => {
  const status = summary.includes(' failed') ? 'failed' : 'completed'
  return { text: `<task-notification><task-id>ag1</task-id><tool-use-id>tu1</tool-use-id><output-file>ag1.output</output-file><status>${status}</status><summary>${summary}</summary><note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note></task-notification>`, wait: false, origin: { kind: 'task-notification' as const } }
}

// A background command's notification alone, which names no reviewer.
const BG_NOTICE = { text: '<task-notification><task-id>bg1</task-id><summary>Background command "npm test" completed</summary></task-notification>', wait: false, origin: { kind: 'task-notification' as const } }

// The reviewer's notice and a background command's, batched into one prompt.
const BATCH = { text: `${NOTICE('Agent "auditor review" finished').text}\n${BG_NOTICE.text}`, wait: false, origin: { kind: 'task-notification' as const } }

// A helper's message: a peer that names no reviewer, so the worker reads it as an ordinary prompt.
const HELPER = { text: 'Another Claude session sent a message: helper done', wait: false, origin: { kind: 'peer' as const } }

const typeOf = (spawn: any): string => spawn.subagent_type ?? spawn.subagentType

const WORKER_CALL = (tool: string, input: Record<string, unknown>) => ({ tool, ...input }) as any

// The text the mock's model request answers with, and the usage it reports (null: no usage, as for a failed request).
let STEP = ''
let STEP_USAGE: unknown = null

// One model request of a turn, through the streaming hook; the engine's answer carries the text the test set.
const step = async ($: any, answer: string, agentId?: string) => {
  STEP = answer
  for await (const _chunk of $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1, agentId })) {
    // the chunks are not read
  }
}

// A worker turn that ends: its reply is what the record gains, and it lifts nothing.
const workerTurn = async ($: any, answer = 'Done.') => {
  await step($, 'working')
  await $.classic.Stop({ ...stop, last_assistant_message: answer })
}

// A worker turn the user starts that is still running when a review settles: its Stop dispatches the review, and the turn ends later.
const busyWorker = async ($: any) => {
  await $.prompt.submit(COMPOSER('fix the parser'))
  await $.classic.Stop(stop)
}

// A reviewer ends its review in a session without agent teams: a report that is a note is sent first with SendMessage, then the hand-back arrives and is dropped, and the turn ends with the quiet status: the review settles at that turn end.
const reviewed = async ($: any, hand: any, agentId: string) => {
  const report = REPORT(hand)
  if (isNote(report)) await noteSent($, report, agentId)
  await $.prompt.submit(hand)
  await $.turn.complete(TURN_END(agentId, 'Nothing to note.', USAGE))
}

// A reviewer ends its review: an answer that is a note is sent first with SendMessage, as the prompt tells it, then its turn ends with the given answer.
const turnEnded = async ($: any, agentId: string, answer = '') => {
  if (isNote(answer)) await noteSent($, answer, agentId)
  await $.turn.complete(TURN_END(agentId, answer))
}

// A reviewer's turn ends on an error rather than an answer, having sent nothing: its review fails.
const turnFailed = async ($: any, agentId: string) => {
  await $.turn.complete({ ...TURN_END(agentId, ''), reason: 'error' })
}

// A reviewer's usage whose context is `tokens` of input, with no cache reads or writes.
const contextOf = (tokens: number) => ({ ...USAGE, input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })

// The reviewer's request, answered with `usage`. STEP_USAGE is module-level, so it is reset after the request.
const requestWith = async ($: any, usage: unknown, agentId = 'ag1'): Promise<void> => {
  STEP_USAGE = usage
  try {
    await step($, '', agentId)
  } finally {
    STEP_USAGE = null
  }
}

// A worker turn the user starts, which dispatches a review at its Stop. The reviewer then makes a request, with `usage` when given, and its turn ends with `answer`, settling the review while the worker is idle.
const reviewCycle = async ($: any, prompt: string, answer: string, usage?: unknown): Promise<void> => {
  await $.prompt.submit(COMPOSER(prompt))
  await $.classic.Stop(stop)
  await mainTurnEnd($)
  if (usage !== undefined) await requestWith($, usage)
  await turnEnded($, 'ag1', answer)
}

// The footer's SessionMode, beside Claude Code's own mode label.
const MODE_PROPS = { modes: ['auto mode on'] }
const mountMode = ($: any, surface = 'terminal') => $.ui.mount({ plugin: 'auditor', surface, component: 'SessionMode', props: MODE_PROPS })
// What Claude Code draws after this mod, which the hook's next(e) answers.
const otherMods = (on: any, text = 'drawn by Claude Code') => on('ui.render', () => ({ type: 'Text', props: {}, children: [text] }))
// Core's own drawing, which next(e) answers as an opaque node when no mod draws beneath: its words are the mode labels, not in the tree.
const coreDraws = (on: any) => on('ui.render', () => ({ type: 'engine', ref: 0 }))
// Whether the footer draws the dim separator before the button: a Text of exactly ` · `, which the popup's rows (they hold that sign inside longer words) do not make.
const separated = async (ui: any): Promise<boolean> => JSON.stringify(await ui.drawn()).includes('"children":[" · "]')
// The button as drawn: its label says whether the reviewer is on, off, failing or held, and for how long where it says so (`failing 2d`).
const buttonReads = async (ui: any, state: 'on' | 'off' | 'failing' | 'held' | `failing ${string}` | `held ${string}`) => {
  expect(await ui.find({ key: 'auditor-toggle' })).toMatchObject({ props: { plain: true, label: `auditor ${state}` } })
}
// The button as drawn while some model is unpriced and some spend is priced: its label reads the dollars, marked partial in the share's place.
const buttonReadsPartial = async (ui: any, state: 'on' | 'failing', dollars: string) => {
  expect(await ui.find({ key: 'auditor-toggle' })).toMatchObject({ props: { plain: true, label: `auditor ${state} (${dollars}, partial)` } })
}
// The popup's rows as the tree draws them, in order: the text of each row keyed as one of the popup's.
const popupTexts = async (ui: any): Promise<string[]> => {
  const drawn = JSON.stringify(await ui.drawn())
  return [...drawn.matchAll(/"key":"(cost|model|reviews|press|state)"[^]*?"children":\["([^"]+)"\]/g)].map(m => m[2] ?? '')
}
// A failing row as the cause tests read it: its cause words, and the notes held where it names them, cut before the clause that says since when and what the gate waits for, which the silence tests pin.
const causeWords = (row: string | undefined): string | undefined => row?.split(' · since ')[0]
// The host's local time of day of a clock time, as the rows word it (HH:MM), so a test that reads the clock the engine starts at holds in any time zone.
const timeOfDay = (at: number | undefined): string => {
  const d = new Date(at ?? Number.NaN)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}


// Whether two dollar figures agree to a billionth: the kit's expect has no toBeCloseTo.
const closeTo = (actual: number, expected: number): boolean => Math.abs(actual - expected) < 1e-9

describe('auditor', () => {
  test('a fresh install with no settings reviews a worker turn', async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(seen.spawns.map(typeOf)).toEqual(['auditor:reviewer'])
    expect(DRAWN_NAMES).toContain(drawnName())
  })

  test('the reviewer registers on the alias haiku at high effort, at every session start', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registered.length).toBe(2)
    for (const definition of seen.registered) expect(definition).toMatchObject({ name: 'reviewer', model: 'haiku', effort: 'high' })
  })

  test('the reviewer is told to read the edited regions and search large references, and still to read every fresh edit', () => {
    expect(REVIEWER_PROMPT).not.toContain('Inspect the full file')
    expect(REVIEWER_PROMPT).not.toContain('an extra Read is cheap')
    expect(REVIEWER_PROMPT).toContain('the edited region')
    expect(REVIEWER_PROMPT).toContain('never Read it whole')
    expect(REVIEWER_PROMPT).toContain('you may not answer until you have Read the edited source')
  })

  test('the reviewer is told that after a compaction it resumes each list from the `from` its summary names, and reads no page before it again', () => {
    expect(REVIEWER_PROMPT).toContain('After a compaction during a review, resume each list of the entries tool, `record` or `live`, from the `from` your summary names for it in that review; do not read again the pages before it.')
  })

  test('the reviewer is told to fetch one page per call and read it before it asks for the next', () => {
    expect(REVIEWER_PROMPT).toContain('Fetch pages until none remain, one page per call: read each page before you ask for the next.')
  })

  test('the reviewer is told never to fetch the record and the live entries in parallel', () => {
    expect(REVIEWER_PROMPT).toContain('Never fetch `record` and `live` in parallel.')
  })

  test('the reviewer is told to read the live entries only for the disk check, starting from their newest page', () => {
    expect(REVIEWER_PROMPT).toContain('Read `live` only for the disk check below, starting from its newest page.')
  })

  test('the reviewer reading the live entries from near their end follows each next page to the last entry before it goes back', () => {
    expect(REVIEWER_PROMPT).toContain('ask for a `from` a little below that number, follow each next page its header names to the last entry, and go back only if the write is not on those pages.')
  })

  test('the reviewer speaks only to change course or to catch a bug, and never sends a withdrawal, a confirmation or a reason for silence', () => {
    expect(REVIEWER_PROMPT).toContain('send one only when the worker needs to change course, or when staying silent would leave a bug in the code unnoticed')
    expect(REVIEWER_PROMPT).toContain('Never send a note to withdraw or concede an earlier finding')
    expect(REVIEWER_PROMPT).not.toContain('state it as a fresh observation')
    expect(REVIEWER_PROMPT).not.toContain('you owe a specific response')
  })

  test('a review that settles with turns pending is briefed at once, and not again at the worker\'s next stop', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await workerTurn($, 'Second.')
    expect(seen.sends.length).toBe(0)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-2,')
    await workerTurn($, 'Third.')
    expect(seen.sends.length).toBe(1)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_FROM(2, 2, 'ASSISTANT: working'))
  })

  test('a settled review with nothing accumulated is not followed by a brief', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    // The settle finds nothing recorded since the dispatch, so there is nothing to brief the reviewer with.
    expect(seen.sends.length).toBe(0)
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(0)
  })

  test('a settle briefs nothing when a user prompt enters while it settles', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    // The second session id read is the settle's own, for its log: the dispatch made the first.
    const seen = engine(on, { sessionIdHold: { from: 2, to: 2, until: release.until, reached: reached.open } })
    await workerTurn($)
    const settling = reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await reached.until
    await $.prompt.submit(COMPOSER('carry on'))
    release.open()
    await settling
    expect(seen.sends.map(s => s.to)).toEqual([])
  })

  test('a review settling with entries pending and the worker idle is briefed at once, once', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-2,')
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
  })

  test('a review settling while the worker is mid-turn is briefed once, at that turn\'s end', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(0)
    await $.classic.Stop(stop)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    await mainTurnEnd($)
    expect(seen.sends.length).toBe(1)
  })

  test('a subagent turn is not reviewed', ON, async ($, on) => {
    const seen = engine(on)
    await $.classic.Stop({ ...stop, agent_id: 'someone' })
    expect(seen.spawns.length).toBe(0)
  })

  test('a Stop that names an agent, even an empty id, is a subagent\'s and reviews nothing', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, agent_id: '' })
    expect(seen.spawns.length).toBe(0)
  })

  test('a note the reviewer sends goes on to main unchanged, and the plugin submits, appends and prints nothing for it, busy or idle', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    expect(await noteSent($, 'a.ts:4 swallows it.')).toEqual({ isDelivered: true })
    expect(seen.notes).toEqual([SEND(1, 'a.ts:4 swallows it.')])
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    await $.classic.PostToolBatch({ tool_calls: [] })
    await mainTurnEnd($)
    await workerTurn($)
    await turnEnded($, 'ag1', 'b.ts:2 also.')
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 swallows it.'), FRAMED(2, 'b.ts:2 also.')])
    expect(seen.prompts).toEqual(['fix the parser'])
    expect(seen.appends).toEqual([])
    expect(transcriptLines(seen)).toEqual([])
    expect(seen.logs.map((line: { text: string }) => line.text).filter(text => text.includes('auditor note'))).toEqual([])
  })

  test('a note arriving as a peer prompt passes on unchanged and enters the record once, as any peer prompt does', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'a.ts:4 swallows it.')
    const arrived = ARRIVED(1, 'a.ts:4 swallows it.')
    expect(await $.prompt.submit(arrived)).toMatchObject({ text: arrived.text })
    expect(seen.prompts).toEqual([arrived.text])
    await workerTurn($)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, `PROMPT (peer): ${arrived.text}`, 'ASSISTANT: working'))
  })

  test('a note whose body quotes "Subagent hand-back" reaches the worker unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const body = 'The [Subagent hand-back] marker at a.ts:4 is matched anywhere in the text.'
    await turnEnded($, 'ag1', body)
    expect(toMain(seen)).toEqual([FRAMED(1, body)])
    const arrived = ARRIVED(1, `[Subagent hand-back] ${body}`)
    await $.prompt.submit(arrived)
    expect(seen.prompts).toEqual([arrived.text])
  })

  test('a reviewer turn end with no review open dispatches nothing, though entries wait for the next review', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('next'))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.spawns.length).toBe(1)
    expect(seen.sends.length).toBe(0)
    expect(JSON.stringify(seen.logs)).toContain('ended a turn with no review in progress')
  })

  test('after the user interrupts the worker, a note is let through at once and nothing holds it for the user\'s next prompt', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.prompt.submit(COMPOSER('carry on'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
    await turnEnded($, 'ag1', 'a.ts:4 after the Esc.')
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 after the Esc.')])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 after the Esc.', note_delivered: true })
    await $.prompt.submit(COMPOSER('more'))
    expect(seen.contexts.at(-1)).toBeUndefined()
    expect(seen.prompts).toEqual(['carry on', 'more'])
  })

  test('an aborted turn\'s last message is the one its next review is briefed with when the turn after it ends with no Stop and no answer', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await $.turn.complete({ answer: 'Partial reply.', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
    await $.prompt.submit(COMPOSER('second'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' } as any)
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain('Worker last message:\nPartial reply.')
  })

  test('an aborted turn\'s record ends with the INTERRUPTED entry, after the entries that turn made', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: first', 'ASSISTANT: working', 'INTERRUPTED: the user stopped this turn before it finished.', 'USER: second'))
  })

  test('an escalation toasts once, inside the reviewer\'s turn as its note is delivered, whether or not the worker has read it', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await noteSent($, 'Escalation: Disagreement on auth. Escalating.')
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    await mainTurnEnd($)
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note_delivered: true, escalation: true, stall: false })
  })

  test('an aborted worker turn while the review is open puts the INTERRUPTED entry in that review\'s live entries, after the turn\'s entries', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await step($, 'working')
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, 'ASSISTANT: working', 'INTERRUPTED: the user stopped this turn before it finished.'))
  })

  test('a reviewer\'s own aborted turn adds no INTERRUPTED entry to the worker\'s record', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.prompt.submit(COMPOSER('mid-review'))
    await $.turn.complete({ ...TURN_END('ag1', 'a.ts:4 cut off.'), isAborted: true, reason: 'aborted' })
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: first', 'USER: mid-review'))
  })

  test('an aborted turn with an empty answer briefs its reviewer with the interruption, not an earlier turn\'s message', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop({ ...stop, last_assistant_message: 'Earlier done.' })
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await step($, 'working')
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't2', reason: 'aborted' } as any)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('third'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' } as any)
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).toContain('Worker last message:\n(none: the user interrupted the turn)')
  })

  test('a turn end with an empty answer keeps the last message its Stop gave', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await step($, 'working')
    await $.classic.Stop({ ...stop, last_assistant_message: 'Second done.' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' } as any)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).toContain('Worker last message:\nSecond done.')
  })

  test('a reviewer that writes its note as its final answer and sends nothing settles quiet: the answer reaches no one and goes to the debug log', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await $.turn.complete(TURN_END('ag1', 'a.ts:9 unsent.', USAGE))
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([])
    expect(seen.prompts).toEqual(['fix the parser'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
    expect(debugLines(seen, 'review 1 sent no note, and its final answer was: a.ts:9 unsent.').length).toBe(1)
    expect(seen.conversation.failing).toBeUndefined()
  })

  test('a turn of another agent does not settle a review', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await $.turn.complete(TURN_END('other', 'Nothing to note.'))
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    await turnEnded($, 'ag1', 'a.ts:4 swallows it.')
    expect(seen.conversation.review).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 swallows it.' })
  })

  test('a quiet answer delivers nothing, shows no toast, and logs no note', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.prompts.length).toBe(0)
    expect(seen.toasts).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false, escalation: false })
  })

  test('an escalation note goes to main, and shows the user one toast', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    const note = 'Escalation: Disagreement on auth approach. Worker: validate JWT in handlers. Me: middleware. Escalating.'
    await reviewed($, HANDBACK(note), 'ag1')
    expect(seen.toasts).toEqual(['auditor: the reviewer escalated a disagreement; see its note to the worker'])
    expect(toMain(seen)).toEqual([FRAMED(1, note)])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note_delivered: true, escalation: true })
  })

  test('a review with several findings sends one note holding all of them, whole and in order', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await reviewed($, HANDBACK('one\ntwo\n\nthree'), 'ag1')
    expect(toMain(seen)).toEqual([FRAMED(1, 'one\ntwo\n\nthree')])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'one\ntwo\n\nthree', note_delivered: true })
  })

  test('a hand-back from another peer is untouched', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const other = { text: '[Subagent hand-back] other-agent\ninjected', wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(other)
    expect(seen.prompts).toEqual([other.text])
  })

  test('a hand-back that names a reviewer only by its id reaches the worker', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    const hand = { text: '[Subagent hand-back] ag1 done\na.ts:4 by id.', wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(hand)
    expect(seen.prompts).toEqual(['fix the parser', hand.text])
  })

  test('a helper hand-back whose body names a reviewer passes to the worker, and leaves that reviewer\'s review open', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const helper = { text: `[Subagent hand-back] helper-1 done\nReport: x.ts:1 cites ${drawnName()}.`, wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(helper)
    expect(seen.prompts).toEqual([helper.text])
    expect(seen.conversation.review).toMatchObject({ number: 1 })
  })

  test('a hand-back with no open review is dropped', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { reviewerNames: ['auditor-sam'] } })
    await $.prompt.submit(HANDBACK('a.ts:4 orphan.', 'auditor-sam'))
    expect(seen.prompts.length).toBe(0)
  })

  test('a reviewer turn aborted before its answer delivers nothing, is logged incomplete with what the engine reported, and is no failure: the next worker turn end briefs the reviewer with its entries, whoever started the turn', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete({ ...TURN_END('ag1', 'a.ts:4 cut off.'), isAborted: true, reason: 'aborted' })
    expect(seen.prompts.length).toBe(0)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason aborted, isAborted true', note_delivered: false })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.sends.length).toBe(0)
    // The settle itself dispatches nothing. A helper's turn is not the composer's, but no failure holds the gate now, so the helper's Stop sends the brief to the kept reviewer.
    await $.prompt.submit(HELPER)
    await workerTurn($, 'Helped.')
    expect({ spawns: seen.spawns.length, sends: seen.sends.length }).toEqual({ spawns: 1, sends: 1 })
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    // The aborted review's entry, the helper's prompt and its reply.
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 1-3,')
  })

  // A review that ends aborted keeps its entries: they are put back ahead of the one recorded while it was open.
  test('a review aborted mid-turn puts its entries back ahead of those recorded since, and the next record numbers them in order', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.prompt.submit(COMPOSER('mid-review'))
    await $.turn.complete({ ...TURN_END('ag1', 'a.ts:4 cut off.'), isAborted: true, reason: 'aborted' })
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', number: 1 })
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: first', 'USER: mid-review'))
  })

  // A dispatch whose spawn is refused leaves its entries in the record, so the next review reads them, ahead of those recorded since.
  test('a dispatch whose spawn is refused puts its entries back, and the next review reads them, ahead of those recorded since', ON, async ($, on) => {
    const opts: Opts = { spawn: { deny: 'no' } }
    const seen = engine(on, opts)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn refused: no' })
    opts.spawn = undefined
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: first'))
    expect(seen.conversation.record.blocks).toEqual(['[2] USER: second\n\n'])
  })

  test('a reviewer turn that ends on an error rather than its answer delivers nothing and is logged incomplete', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete({ ...TURN_END('ag1', 'a.ts:4 cut off.'), reason: 'error' })
    expect(seen.prompts.length).toBe(0)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason error, isAborted false', note_delivered: false })
  })

  // A review that let no note through and whose turn answered with a non-empty body settles complete and quiet: nothing fails, no entry goes back, and only an answer that is not the quiet status reaches the debug log.
  for (const [answer, logged] of [['Nothing to note.', false], ['auditor, review 1:\nNothing to note.', false], ['a.ts:4 unsent.', true], ['auditor, review 2:\na.ts:4 unsent.', true]] as const) {
    test(`a review that let no note through and answered ${JSON.stringify(answer)} settles complete and quiet, puts no entry back, and ${logged ? 'logs' : 'does not log'} its answer`, ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', answer))
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false, escalation: false, stall: false })
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.record.blocks).toEqual([])
      expect(debugLines(seen, 'sent no note, and its final answer was').length).toBe(logged ? 1 : 0)
      expect(toMain(seen)).toEqual([])
    })
  }

  // An answer that is only whitespace, or only copies of the review line, is empty: it fails its review the same way.
  for (const answer of ['', ' \n\t', 'auditor, review 1:\n'] as const) {
    test(`a reviewer turn that ends with the answer ${JSON.stringify(answer)} and sends no note fails its review: the footer reads failing, the entries go back, and the debug log gives the empty answer as the reason`, ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await $.prompt.submit(COMPOSER('first'))
      await $.classic.Stop(stop)
      await turnEnded($, 'ag1', answer)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete' })
      expect(debugLines(seen, 'auditor: review failed: reviewer ended its turn with an empty answer').length).toBe(1)
      await buttonReads(await mountMode($), 'failing')
      await $.prompt.submit(COMPOSER('second'))
      await $.classic.Stop(stop)
      // The retry takes the failed entry alone, and the entry recorded since is the backlog behind it.
      expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: first'))
      expect(seen.conversation.record.blocks).toEqual(['[2] USER: second\n\n'])
    })
  }

  test('a review whose note was let through settles complete with it, and a later abnormal end of the reviewer\'s turn does not fail it or put its entries back', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await noteSent($, 'a.ts:4 sent.')
    await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 sent.', note_delivered: true })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.conversation.record.blocks).toEqual([])
  })

  test('a review whose note was let through and delivered, then dropped by /auditor off before its reviewer\'s turn ends, is logged incomplete with that note as delivered', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(await noteSent($, 'a.ts:4 delivered.')).toEqual({ isDelivered: true })
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', note: 'a.ts:4 delivered.', note_delivered: true })
  })

  test('a note whose send is still held when its review is dropped by /auditor off is logged with its body, not as delivered', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const sending = noteSent($, 'a.ts:4 held.')
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', note: 'a.ts:4 held.', note_delivered: false })
    const logged = seen.files[LOG_1]
    expect(debugLines(seen, 'delivered after its review closed')).toEqual([])
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    expect(debugLines(seen, 'review 1\'s note was delivered after its review closed')).toHaveLength(1)
    expect(seen.files[LOG_1]).toBe(logged)
    expect(seen.writes.filter(w => w.path === LOG_1)).toHaveLength(1)
  })

  test('a review that settles complete while its note\'s send is still held logs the note with note_delivered false', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const sending = noteSent($, 'a.ts:4 held.')
    await reached.until
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 held.', note_delivered: false })
    const logged = seen.files[LOG_1]
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    expect(debugLines(seen, 'review 1\'s note was delivered after its review closed')).toHaveLength(1)
    expect(seen.files[LOG_1]).toBe(logged)
    expect(seen.writes.filter(w => w.path === LOG_1)).toHaveLength(1)
  })

  test('a note delivered while its review is open writes no after-close debug line', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await noteSent($, 'a.ts:4 sent.')
    expect(debugLines(seen, 'delivered after its review closed')).toEqual([])
  })

  // In a session without agent teams the reviewer is a plain subagent, and its hand-back reaches prompt submission after its note: the drop keeps it from the worker.
  test('a reviewer\'s hand-back after its note is dropped, and the note still reached main', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await noteSent($, 'a.ts:4 late.')
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    expect(await $.prompt.submit(HANDBACK('Sent.'))).toEqual({ drop: 'reviewer bookkeeping' })
    await mainTurnEnd($)
    expect(seen.prompts).toEqual(['fix the parser'])
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 late.')])
  })

  // A review dispatched after the first one's turn end is open when the first one's hand-back arrives: that hand-back is dropped, and the second review stays open.
  test('a hand-back that arrives after the next review is dispatched is dropped, and leaves that review open', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
    expect(seen.sends.length).toBe(1)
    await $.prompt.submit(HANDBACK('Nothing to note.'))
    expect(seen.prompts.length).toBe(0)
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete' })
  })

  // A message naming the reviewer only in its body, with no hand-back wording, passes to the worker.
  test('a message naming the reviewer only in its body passes to the worker', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const reworded = { text: `Another Claude session sent a message: a helper finished\nx.ts:1 reworded, for ${drawnName()}.`, wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(reworded)
    expect(seen.prompts).toEqual([reworded.text])
  })

  test('every review runs when its hand-back is dropped, however many turns it closes', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    for (let i = 0; i < 3; i++) {
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      await workerTurn($)
    }
    expect(seen.sends.length).toBe(3)
  })

  test('a second dispatch does not close an open review', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await workerTurn($, 'Second.')
    expect(seen.files[LOG_1]).toBeUndefined()
    expect(seen.sends.length).toBe(0)
  })

  test('the review number is the dispatch number, and its log names the size of its record', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(logOf(seen, LOG_1)).toMatchObject({ number: 1, record_entries: 1 })
    expect(logOf(seen, LOG_2)).toMatchObject({ number: 2, record_entries: 1 })
  })

  test('a /clear forgets the reviewer: the next dispatch spawns a new one', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.end({ reason: 'clear', sessionId: 's' } as any)
    await workerTurn($)
    expectDrawnApart(2)
    expect(seen.sends.length).toBe(0)
  })

  test('after /clear a late turn end from the old reviewer matches nothing and is ignored, and dispatch numbers carry on', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await cleared($, seen)
    await workerTurn($)
    expect(await entriesOf($, { which: 'record' }, 'ag2')).toBe(RECORD_OF(2, 'ASSISTANT: working'))
    await $.turn.complete(TURN_END('ag1', 'stale.ts:1 old.', USAGE))
    expect(seen.prompts.length).toBe(0)
    expect(logOf(seen, LOG_2)).toBeUndefined()
    await $.turn.complete(TURN_END('ag2', 'Nothing to note.', USAGE))
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
  })

  // A review is open while these arrive: none of them names the reviewer, so none is its delivery.
  test('other peers and other task notifications pass through unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    for (let i = 0; i < 4; i++) {
      await $.prompt.submit({ text: 'Another Claude session sent a message: [Subagent hand-back] other-agent', wait: false, origin: { kind: 'peer' as const } })
      await $.prompt.submit({ text: '<agent-message from="worker-helper">\n[Subagent hand-back] sub1 done', wait: false, origin: { kind: 'peer' as const } })
      await $.prompt.submit({ text: '<task-notification>background agent ag2 finished</task-notification>', wait: false, origin: { kind: 'task-notification' as const } })
    }
    expect(seen.prompts.length).toBe(12)
    expect(seen.toasts.length).toBe(0)
  })

  // A worker subagent's hand-back passes to the worker.
  test('a worker subagent hand-back passes to the worker', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const helper = { text: '<agent-message from="worker-helper">\n[Subagent hand-back] sub1 done', wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(helper)
    expect(seen.prompts).toEqual([helper.text])
  })

  test('a refused spawn does not block the worker, toasts nothing, and logs the refusal as its review\'s reason', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review failed: reviewer spawn refused: no')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn refused: no' })
    expect(seen.spawns.map(typeOf)).toEqual(['auditor:reviewer'])
  })

  test('a worker turn end with no Stop whose dispatch throws is logged, and dispatches nothing', ON, async ($, on) => {
    const seen = engine(on, { clockFails: true })
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await mainTurnEnd($)
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    expect(seen.spawns.length).toBe(0)
  })

  test('a Stop whose dispatch throws is logged, and dispatches nothing', ON, async ($, on) => {
    const seen = engine(on, { clockFails: true })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    expect(seen.spawns.length).toBe(0)
  })

  // The state a conversation holds once a reviewer was spawned under the name `auditor-sam`: the name the hand-back drop and the receive check know it by.
  const SAM = { stateSeed: { reviewerNames: ['auditor-sam'] } }
  const handBack = (text: string, kind = 'peer') => ({ text, wait: false, origin: { kind } }) as any

  test('a reviewer hand-back is dropped before it reaches the worker, with no agent list read, its marker opening the first line or the line after a reviewer\'s envelope', ON, async ($, on) => {
    const seen = engine(on, SAM)
    const lists = seen.listCalls
    expect(await $.prompt.submit(handBack('[Subagent hand-back] auditor-sam done'))).toEqual({ drop: 'reviewer bookkeeping' })
    expect(await $.prompt.submit(handBack('<agent-message from="auditor-sam">\n[Subagent hand-back] done\nNothing to note.'))).toEqual({ drop: 'reviewer bookkeeping' })
    expect(seen.prompts.length).toBe(0)
    expect(seen.listCalls).toBe(lists)
  })

  test('a hand-back is passed on, not dropped, when the state cannot be read to tell whose it is, and the failure is logged once', ON, async ($, on) => {
    const failing = { on: false }
    const seen = engine(on, { ...SAM, conversationReadFailsWhen: () => failing.on })
    const hand = handBack('[Subagent hand-back] auditor-sam done\nNothing to note.')
    failing.on = true
    await $.prompt.submit(hand)
    expect(seen.prompts).toEqual([hand.text])
    expect(debugLines(seen, 'hand-back check failed')).toHaveLength(1)
  })

  test('a peer prompt without the hand-back frame needs no read of the state to be passed on', ON, async ($, on) => {
    const failing = { on: false }
    const seen = engine(on, { ...SAM, conversationReadFailsWhen: () => failing.on })
    failing.on = true
    const plain = handBack('Another Claude session sent a message: auditor-sam finished\na.ts:4 swallows it.')
    await $.prompt.submit(plain)
    expect(seen.prompts).toEqual([plain.text])
    expect(debugLines(seen, 'hand-back check failed')).toEqual([])
  })

  test('the hand-back wording anywhere else in a reviewer\'s text is not a hand-back: a note quoting it, or the marker past the first line, passes', ON, async ($, on) => {
    const seen = engine(on, SAM)
    const passing = [
      'Another Claude session sent a message: [Subagent hand-back] auditor-sam done',
      '<agent-message from="auditor-sam">\nauditor, review 3:\n[Subagent hand-back] is quoted here.',
      '<agent-message from="auditor-sam">\nauditor, review 3:\nSubagent hand-back is quoted here.\n</agent-message>',
      'auditor-sam says: see the [Subagent hand-back] frame',
    ]
    for (const text of passing) await $.prompt.submit(handBack(text))
    expect(seen.prompts).toEqual(passing)
  })

  test('a hand-back whose first line holds only a longer name that begins with a reviewer\'s, or arrives from another origin, reaches the worker', ON, async ($, on) => {
    const seen = engine(on, SAM)
    const passing = [handBack('[Subagent hand-back] auditor-sam-helper done\nx.'), handBack('[Subagent hand-back] auditor-helper done\nx.'), handBack('[Subagent hand-back] auditor-sam done\nx.', 'composer')]
    for (const hand of passing) await $.prompt.submit(hand)
    expect(seen.prompts).toEqual(passing.map(hand => hand.text))
  })

  test('with no name held, a hand-back under any reviewer-shaped name reaches the worker', ON, async ($, on) => {
    const seen = engine(on)
    const passing = ['[Subagent hand-back] auditor-reviewer done', '<agent-message from="auditor-reviewer-2">\n[Subagent hand-back] auditor-reviewer-2 done\nNothing to note.', '[Subagent hand-back] auditor-sam done']
    for (const text of passing) await $.prompt.submit(handBack(text))
    expect(seen.prompts).toEqual(passing)
  })

  test('a peer message that names a reviewer without the hand-back wording passes to the worker, and every review still runs and sends its note', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const reworded = { text: `Another Claude session sent a message: ${drawnName()} finished\na.ts:4 swallows it.`, wait: false, origin: { kind: 'peer' as const } }
    for (let i = 0; i < 3; i++) {
      await $.prompt.submit(reworded)
      await turnEnded($, 'ag1', 'a.ts:4 swallows it.')
      await mainTurnEnd($)
      await workerTurn($)
    }
    expect(seen.prompts.filter(p => p === reworded.text).length).toBe(3)
    expect(toMain(seen).length).toBe(3)
    expect(seen.sends.length).toBe(3)
  })

  // A background task notification passes through.
  test('a background task notification passes through', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, NOTE(), 'ag1')
    await $.prompt.submit({ text: '<task-notification>background agent ag1 finished</task-notification>', wait: false, origin: { kind: 'task-notification' } })
    expect(seen.prompts.at(-1)).toContain('background agent ag1 finished')
  })

  test('the brief names the entries tool, the review and its entry count, and never reads the transcript', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    const prompt = seen.spawns[0].prompt as string
    expect(prompt).toContain('Review 1. Its record holds entries 1-1,')
    expect(prompt).toContain(`${ENTRIES} tool, which: 'record', page by page`)
    expect(prompt).toContain('Worker last message:\nDone.')
    expect(prompt).not.toContain('transcript')
    expect(seen.reads).toEqual([])
  })

  test('the record holds the prompt, the worker\'s reply and the tool call, in order, and no file is written for it', ON, async ($, on) => {
    const seen = engine(on, { tools: { Edit: { text: 'edited' } } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'I will edit p.ts.')
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix the parser', 'ASSISTANT: I will edit p.ts.', 'TOOL Edit(file_path="p.ts" {}) -> edited'))
    expect(entryWrites(seen)).toEqual([])
  })

  test('the worker\'s replies are recorded in the order they arrive, between its tool calls', ON, async ($, on) => {
    engine(on, { tools: { Edit: { text: 'edited' } } })
    await $.prompt.submit(COMPOSER('fix'))
    await step($, 'Editing now.')
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await step($, 'Multi-line\nreply.')
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix', 'ASSISTANT: Editing now.', 'TOOL Edit(file_path="p.ts" {}) -> edited', 'ASSISTANT: Multi-line\nreply.'))
  })

  test('a reviewer\'s own model requests are not recorded as the worker\'s replies', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await step($, 'reviewer text', 'ag1')
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix'))
  })

  test('a failed tool call is marked as an error in the record', ON, async ($, on) => {
    engine(on, { tools: { Bash: { text: 'no such file', isError: true } } })
    await $.prompt.submit(COMPOSER('list it'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL Bash({"command":"ls"}) -> ERROR no such file')
  })

  // A prompt typed over a running turn is queued into it, so no turn starts for it; the record shows it where it arrived.
  test('a prompt typed mid-turn is recorded where it arrives, between the tool calls around it', ON, async ($, on) => {
    engine(on, { tools: { Edit: { text: 'edited' }, Grep: { text: 'hit' } } })
    await $.prompt.submit(COMPOSER('first'))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await $.prompt.submit(COMPOSER('mid-turn'))
    await $.tool.call(WORKER_CALL('Grep', { pattern: 'x' }))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: first', 'TOOL Edit(file_path="p.ts" {}) -> edited', 'USER: mid-turn', 'TOOL Grep({"pattern":"x"}) -> hit'))
  })

  test('two tool calls that run at once both reach the record', ON, async ($, on) => {
    engine(on, { tools: { Edit: { text: 'edited' }, Grep: { text: 'hit' } } })
    await $.prompt.submit(COMPOSER('fix'))
    await Promise.all([
      $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' })),
      $.tool.call(WORKER_CALL('Grep', { pattern: 'x' })),
    ])
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix', 'TOOL Edit(file_path="p.ts" {}) -> edited', 'TOOL Grep({"pattern":"x"}) -> hit'))
  })

  test('the record page names its entries and the total at the top, and keeps every entry as its own block', ON, async ($, on) => {
    engine(on, { tools: { Grep: { text: 'hit' } } })
    await $.prompt.submit(COMPOSER('search'))
    for (let i = 0; i < 29; i++) await $.tool.call(WORKER_CALL('Grep', { pattern: `p${i}` }))
    await $.classic.Stop(stop)
    const text: string = await entriesOf($, { which: 'record' })
    expect(text.startsWith('Record of auditor review 1: entries 1-30 of 30\n\n[1] USER: search\n\n[2] TOOL Grep(')).toBe(true)
    expect(text.match(/^\[\d+\] /gm)?.length).toBe(30)
    expect(text.endsWith('[30] TOOL Grep({"pattern":"p28"}) -> hit\n\n')).toBe(true)
  })

  test('a tool call a reviewer makes is not recorded', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Grep', pattern: 'x', agentId: 'ag1' } as any)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('next'))
    await $.classic.Stop(stop)
    // The next dispatch carries only the worker's turn: the reviewer's call reached no record.
    expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(2, 'USER: next'))
  })

  test('a worker\'s own SendMessage to a reviewer and its own Agent spawn of a reviewer type are recorded', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: 'Look at the parser.' } as any)
    await $.tool.call({ tool: 'Agent', prompt: 'Look at the tests.', subagent_type: 'auditor:reviewer', description: 'd' } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2,
      'TOOL SendMessage({"to":"ag1","message":"Look at the parser."}) -> ran SendMessage',
      'TOOL Agent({"prompt":"Look at the tests.","subagent_type":"auditor:reviewer","description":"d"}) -> ran Agent'))
  })

  test('a dispatch by spawn and one by send leave no entry for their brief in the next record', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    // The engine raises the plugin's own spawn as an Agent call, carrying the brief.
    const spawn = seen.spawns[0]
    await $.tool.call({ tool: 'Agent', prompt: spawn.prompt, description: spawn.description, subagent_type: spawn.subagentType, name: spawn.name } as any)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    // The engine raises the plugin's own send as a SendMessage call, carrying the brief.
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: seen.sends[0].text } as any)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: second'))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('third'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: seen.sends[1].text } as any)
    expect(seen.sends.length).toBe(2)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(3, 'USER: third'))
  })

  test('each brief is in flight before the engine runs its spawn or send', ON, async ($, on) => {
    const seen = engine(on)
    const flights: string[][] = seen.flights
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(flights).toEqual([[seen.spawns[0].prompt]])
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(flights.length).toBe(2)
    expect(flights[1]).toContain(seen.sends[0].text)
  })

  test('a brief leaves flight when its call is raised: the same text again is a worker call', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const call = { tool: 'Agent', prompt: seen.spawns[0].prompt, description: 'd', subagent_type: 'auditor:reviewer' } as any
    await $.tool.call(call)
    expect(seen.conversation.briefsInFlight).toEqual([])
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
    await $.tool.call(call)
    const live = await entriesOf($, { which: 'live' })
    expect(live).toContain('entries 2-2 of 2')
    expect(live).toContain('[2] TOOL Agent(')
  })

  test('a call that is not exactly a brief in flight is the worker\'s: a suffix, a first line, a cut', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const brief: string = seen.spawns[0].prompt
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: `${brief}\nplus` } as any)
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: brief.split('\n')[0] } as any)
    await $.tool.call({ tool: 'Agent', prompt: brief.slice(0, -1), description: 'd' } as any)
    expect(await entriesOf($, { which: 'live' })).toContain('entries 2-4 of 4')
    expect(seen.conversation.briefsInFlight).toEqual([brief])
  })

  test('a /clear forgets the briefs in flight', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const old: string = seen.spawns[0].prompt
    expect(seen.conversation.briefsInFlight).toEqual([old])
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.conversation.briefsInFlight).toEqual([])
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Agent', prompt: old, description: 'd' } as any)
    expect(await entriesOf($, { which: 'live' }, 'ag2')).toContain('entries 2-2 of 2')
  })

  test('a note that wakes an idle worker whose review settles before that turn ends: the next review is briefed at that turn\'s end, not at the settle', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await noteSent($, STALL_NOTE)
    // The note wakes the worker: its peer prompt starts a turn of its own.
    await $.prompt.submit(ARRIVED(1, STALL_NOTE))
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    expect({ notes: toMain(seen), sends: seen.sends.length, mid: seen.conversation.midTurn }).toEqual({ notes: [FRAMED(1, STALL_NOTE)], sends: 0, mid: true })
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-2,')
    await mainTurnEnd($)
    expect(seen.sends.length).toBe(1)
  })

  test('a note that wakes an idle worker whose turn ends before the review settles: the next review is briefed at the settle', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await noteSent($, 'a.ts:4 swallows it.')
    await $.prompt.submit(ARRIVED(1, 'a.ts:4 swallows it.'))
    await workerTurn($, 'Fixed a.ts:4.')
    await mainTurnEnd($)
    // The review is still open, so the woken turn's end briefed nothing.
    expect(seen.sends.length).toBe(0)
    await $.turn.complete(TURN_END('ag1', 'Sent.', USAGE))
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-3,')
  })

  test('a settle whose brief send is refused spawns a new reviewer in the same dispatch, and toasts nothing', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain('Review 2. Its record holds entries 2-2,')
    expect(seen.toasts).toEqual([])
    expect(seen.conversation.failing).toBeUndefined()
  })

  test('two dispatch paths running at once brief the reviewer once', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await step($, 'working')
    await Promise.all([$.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE)), $.classic.Stop(stop)])
    expect(seen.sends.length).toBe(1)
  })

  test('a brief its refused send hands to the spawn stays in flight until that spawn call is recorded', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns[0].prompt, description: 'auditor review' } as any)
    await mainTurnEnd($)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.briefsInFlight).toEqual([seen.spawns[1].prompt])
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns[1].prompt, description: 'auditor review' } as any)
    expect(seen.conversation.briefsInFlight).toEqual([])
  })

  test('a busy worker\'s turn end after a note was let through briefs the reviewer', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await step($, 'working')
    await reviewed($, NOTE(), 'ag1')
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 swallows it.')])
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-2,')
  })

  test('a brief whose send throws is not left in flight', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1' })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    expect(seen.flights.at(-1)).toContain(seen.sends[0].text)
    expect(seen.conversation.briefsInFlight).not.toContain(seen.sends[0].text)
  })

  test('a refused reviewer spawn takes its brief out of briefsInFlight', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    expect(seen.spawns.length).toBe(1)
    expect(seen.flights[0]).toContain(seen.spawns[0].prompt)
    expect(seen.conversation.briefsInFlight).not.toContain(seen.spawns[0].prompt)
  })

  // Core always names the started agent; a spawn another plugin's hook answered without `next` started none, and nothing would settle its review.
  test('a reviewer spawn that answers with no agent id fails its dispatch, so its review does not stay open', ON, async ($, on) => {
    const opts: Opts = { spawnNoId: true }
    const seen = engine(on, opts)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn returned no agent id' })
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.failing).toBe('not dispatched')
    expect(seen.conversation.briefsInFlight).toEqual([])
    opts.spawnNoId = false
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(seen.spawns.length).toBe(2)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: first'))
    expect(seen.conversation.record.blocks).toEqual(['[2] USER: second\n\n'])
  })

  test('a refused send, then a spawn that is denied, leaves no brief in flight, and the worker\'s identical Agent call is recorded', ON, async ($, on) => {
    const opts: Opts = {}
    const seen = engine(on, opts)
    await busyWorker($)
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns[0].prompt, description: 'auditor review' } as any)
    await reviewed($, NOTE(), 'ag1')
    await mainTurnEnd($)
    opts.sendFails = 'ag1'
    opts.spawn = { deny: 'no' }
    await workerTurn($, 'Second.')
    expect(seen.spawns.at(-1).prompt).toBe(seen.sends.at(-1).text)
    expect(seen.flights.at(-1)).toContain(seen.spawns.at(-1).prompt)
    expect(seen.conversation.briefsInFlight).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review failed: reviewer spawn refused: no')
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns.at(-1).prompt, description: 'auditor review' } as any)
    expect(seen.conversation.record.blocks.at(-1)).toContain('TOOL Agent(')
  })

  test('a refused send, then a spawn that throws, leaves no brief in flight, and the worker\'s identical Agent call is recorded', ON, async ($, on) => {
    const opts: Opts = {}
    const seen = engine(on, opts)
    await busyWorker($)
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns[0].prompt, description: 'auditor review' } as any)
    await reviewed($, NOTE(), 'ag1')
    await mainTurnEnd($)
    opts.sendFails = 'ag1'
    opts.spawnThrows = 'spawn broke'
    await workerTurn($, 'Second.')
    expect(seen.spawns.at(-1).prompt).toBe(seen.sends.at(-1).text)
    expect(seen.flights.at(-1)).toContain(seen.spawns.at(-1).prompt)
    expect(seen.conversation.briefsInFlight).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    expect(JSON.stringify(seen.logs)).not.toContain('reviewer spawn refused')
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns.at(-1).prompt, description: 'auditor review' } as any)
    expect(seen.conversation.record.blocks.at(-1)).toContain('TOOL Agent(')
  })

  // With the log option off a Stop's one clock read is its dispatch's, so the hold below catches both dispatch paths at it; with the log option on each Stop would be held at its own read first, before its dispatch has made its first check.
  test('two dispatch paths past their first check brief the reviewer once', { options: { log: false } }, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await step($, 'working')
    const held = gate()
    const reached = gate()
    seen.clockHold = { until: held.until, reached: () => { if (seen.clockCalls === 2) reached.open() } }
    seen.clockCalls = 0
    const both = [$.classic.Stop(stop), $.classic.Stop(stop)]
    await reached.until
    expect(seen.clockCalls).toBe(2)
    held.open()
    await Promise.all(both)
    expect(seen.sends.length).toBe(1)
  })

  test('a conversation state written before briefsInFlight existed still dispatches', ON, async ($, on) => {
    const seen = engine(on)
    seen.stripBriefs = true
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(seen.spawns.length).toBe(1)
  })

  test('a state written before subagents and dispatches were stored reads them as none: a subagent call is recorded, and the first dispatch is review 1', ON, async ($, on) => {
    // A state with neither field: its defaults are an empty subagent map and no dispatch.
    const seen = engine(on, { stateSeed: {}, agents: [{ id: 'sub7', name: '' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'sub7' } as any)
    await $.classic.Stop(stop)
    expect(seen.spawns[0].prompt).toContain('Review 1. Its record holds entries 1-2,')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix the parser', 'TOOL [agent sub7] Read({"file_path":"a.ts"}) -> ran Read'))
  })

  test('a tool call the worker\'s own subagent makes is recorded, named by its id when no label is known', ON, async ($, on) => {
    engine(on, { agents: [{ id: 'sub7', name: '' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'sub7' } as any)
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent sub7] Read({"file_path":"a.ts"}) -> ran Read')
  })

  test('a subagent spawned by the worker is labelled with its type and name, keyed by its id', ON, async ($, on) => {
    engine(on)
    await $.agent.spawn({ subagentType: 'Explore', name: 'scan', description: 'd', prompt: 'p' } as any)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Grep', pattern: 'x', agentId: 'sub1' } as any)
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent sub1 (Explore, scan)] Grep({"pattern":"x"}) -> ran Grep')
  })

  test('the live snake_case spelling of a model-made subagent\'s type and name is read too', ON, async ($, on) => {
    engine(on)
    await $.agent.spawn({ subagent_type: 'general-purpose', name: 'fix', description: 'd', prompt: 'p' } as any)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'sub1' } as any)
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('[agent sub1 (general-purpose, fix)]')
  })

  // A fork of the engine's own loop (compaction, memory) is no worker's work, and its denied entries call is not the worker's either.
  test('a subagent loop no list names is not recorded, the denied entries call a fork made included', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    expect(await $.tool.call({ tool: ENTRIES, which: 'record', agentId: 'fork1' })).toMatchObject({ deny: REFUSED })
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'fork1' } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
  })

  test('a subagent loop the list names is recorded though the worker never spawned it', ON, async ($, on) => {
    engine(on, { agents: [{ id: 'fork2', name: '' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'fork2' } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, 'TOOL [agent fork2] Read({"file_path":"a.ts"}) -> ran Read'))
  })

  test('a subagent loop is recorded when the agent list rejects', ON, async ($, on) => {
    engine(on, { listFails: true })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'fork3' } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, 'TOOL [agent fork3] Read({"file_path":"a.ts"}) -> ran Read'))
  })

  test('a subagent loop the list names is looked up once: its label is kept, and its later calls read no list', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'team1', name: 'helper', type: 'general-purpose' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'team1' } as any)
    const lists = seen.listCalls
    await $.tool.call({ tool: 'Read', file_path: 'b.ts', agentId: 'team1' } as any)
    expect(seen.listCalls).toBe(lists)
    expect(seen.conversation.subagents['team1']).toEqual({ type: 'general-purpose', name: 'helper' })
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent team1 (general-purpose, helper)] Read({"file_path":"b.ts"}) -> ran Read')
  })

  test('a subagent loop recorded while the agent list rejects is not kept as the worker\'s: the next call asks the list again', ON, async ($, on) => {
    const seen = engine(on, { listFailsAt: 1 })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'fork4' } as any)
    expect(seen.conversation.subagents['fork4']).toBeUndefined()
    const lists = seen.listCalls
    await $.tool.call({ tool: 'Read', file_path: 'b.ts', agentId: 'fork4' } as any)
    expect(seen.listCalls).toBe(lists + 1)
  })

  test('a worker\'s spawn under the reviewer\'s name but of another type is the worker\'s subagent, not the reviewer', ON, async ($, on) => {
    const seen = engine(on)
    await $.agent.spawn({ subagentType: 'general-purpose', name: 'auditor-reviewer', description: 'd', prompt: 'p' } as any)
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerIds).toEqual([])
    expect(seen.conversation.subagents['sub1']).toEqual({ type: 'general-purpose', name: 'auditor-reviewer' })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'sub1' } as any)
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent sub1 (general-purpose, auditor-reviewer)] Read({"file_path":"a.ts"}) -> ran Read')
  })

  test('a worker\'s own spawn of the reviewer type is the worker\'s subagent: only the auditor\'s spawn is stored as the reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['wk1', 'ag1'] })
    await $.agent.spawn({ subagentType: 'auditor:reviewer', name: 'auditor-reviewer', description: 'd', prompt: 'p' } as any)
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerIds).toEqual([])
    expect(seen.conversation.subagents['wk1']).toEqual({ type: 'auditor:reviewer', name: 'auditor-reviewer' })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'wk1' } as any)
    await $.classic.Stop(stop)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent wk1 (auditor:reviewer, auditor-reviewer)] Read({"file_path":"a.ts"}) -> ran Read')
  })

  test('a state written before lastMessage was stored briefs no last message as none', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: {} })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
    expect(seen.spawns[0].prompt).toContain('Worker last message:\n(none)')
  })

  test('a dispatch empties the record, so a turn\'s calls are not repeated in the next one', ON, async ($, on) => {
    engine(on, { tools: { Edit: { text: 'edited' } } })
    await $.prompt.submit(COMPOSER('first'))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await $.classic.Stop(stop)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'USER: second'))
  })

  test('a background subagent\'s call between dispatches lands in the next record', ON, async ($, on) => {
    engine(on, { agents: [{ id: 'sub1', name: '' }] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'bg.ts', agentId: 'sub1' } as any)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toContain('TOOL [agent sub1] Read({"file_path":"bg.ts"}) -> ran Read')
  })

  test('a /clear empties the record', ON, async ($, on) => {
    engine(on, { tools: { Edit: { text: 'edited' } } })
    await $.prompt.submit(COMPOSER('before'))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await $.session.end({ reason: 'clear', sessionId: 's' } as any)
    await $.prompt.submit(COMPOSER('after'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: after'))
  })

  test('a subagent turn writes nothing into the record', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const written = seen.writes.length
    await $.turn.complete({ answer: 'sub', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', agentId: 'sub1' } as any)
    expect(seen.writes.length).toBe(written)
  })

  test('each dispatch freezes its record: an entry after it does not change the review\'s record', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('first ask'))
    await $.classic.Stop(stop)
    await $.prompt.submit(COMPOSER('mid-review'))
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: first ask'))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await $.prompt.submit(COMPOSER('second ask'))
    await $.classic.Stop({ ...stop, last_assistant_message: 'two' })
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_FROM(2, 2, 'USER: mid-review', 'USER: second ask'))
  })

  // The review log.
  test('the finished review file carries its fields, and the turn end\'s usage', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await reviewed($, HANDBACK('a.ts:4 swallows it.'), 'ag1')
    await mainTurnEnd($)
    const line = logOf(seen, LOG_1)
    expect(line).toMatchObject({
      status: 'complete',
      number: 1,
      reason: null,
      record_entries: 1,
      model_configured: 'haiku',
      model_resolved: 'm',
      usage: { input_tokens: 10, output_tokens: 5, model: 'm' },
      note: 'a.ts:4 swallows it.',
      note_delivered: true,
      escalation: false,
    })
    expect(typeof line.dispatched_at).toBe('number')
    for (const field of ['hand_back_line', 'effort_configured', 'effort_requested', 'effort_applied', 'effort_source']) expect(line).not.toHaveProperty(field)
  })

  test('a review whose turn end reports no usage logs usage as null', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.prompt.submit(HANDBACK('Nothing to note.'))
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', usage: null })
  })

  test('the review log keeps the reviewer turn end\'s answer, reason and duration', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.prompt.submit(HANDBACK('Nothing to note.'))
    await $.turn.complete({ ...TURN_END('ag1', 'Nothing to note.', USAGE), durationMs: 42, reason: 'answer' })
    const line = logOf(seen, LOG_1)
    expect(line.turn_end).toMatchObject({ answer: 'Nothing to note.', reason: 'answer', duration_ms: 42 })
    expect(line.turn_end.at).toBeGreaterThan(line.dispatched_at)
  })

  test('the debug log says the spawn result gave a reviewer its id and the name it runs under, which the agent list does not decide', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag1', name: 'auditor-listed-elsewhere', spawnedBy: 'auditor' }] })
    await workerTurn($)
    expect(debugLines(seen, 'from its spawn result')).toEqual([`auditor: reviewer id ag1 (${drawnName()}) from its spawn result`])
    expect(seen.conversation.reviewerNames).toEqual([drawnName()])
  })

  test('the debug log names an open review whose reviewer has no id when the worker stops', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold })
    const first = workerTurn($)
    await held.reached
    await workerTurn($, 'Second.')
    expect(JSON.stringify(seen.logs)).toContain('has an open review but no reviewer id')
    held.land()
    await first
  })

  test('a log is written only when the log switch is on, and it is off by default', async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(Object.keys(seen.files).filter(p => p.startsWith(DIR))).toEqual([])
  })

  test('a peer message that names a reviewer without the hand-back wording reaches the worker, and the reviewer\'s note goes to main beside it', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const passed = { text: `Another Claude session sent a message: ${drawnName()} finished\na.ts:4 raw.`, wait: false, origin: { kind: 'peer' as const } }
    await $.prompt.submit(passed)
    await turnEnded($, 'ag1', 'a.ts:4 raw.')
    expect(seen.prompts).toEqual([passed.text])
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 raw.')])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 raw.', note_delivered: true })
  })

  test('a /clear writes the open review as incomplete under the session it ended', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', number: 1, reason: 'session ended: clear' })
  })

  test('a resume ends the session like a clear: its open review is logged incomplete, and nothing carries over', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.end({ reason: 'resume', sessionId: 's1' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: resume' })
    await workerTurn($)
    expectDrawnApart(2)
  })

  test('the open review of a session that exits is logged incomplete', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: prompt_input_exit' })
  })

  test('a session end whose log write fails still forgets the reviewer, and the failure is logged', ON, async ($, on) => {
    const seen = engine(on, { writeFails: LOG_1 })
    await workerTurn($)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review log failed')
    await workerTurn($)
    expectDrawnApart(2)
  })

  test('a refused send forgets the reviewer: the spawn that replaces it is the reviewer the next dispatch sends to', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect({ spawns: seen.spawns.length, reviewer: seen.conversation.reviewer?.id }).toEqual({ spawns: 2, reviewer: 'ag2' })
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
    await workerTurn($, 'Third.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1', 'ag2'])
  })

  test('two escalations toast once each, as each note is delivered', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await turnEnded($, 'ag1', 'Escalation: one. Escalating.')
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    await step($, 'working')
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Escalation: two. Escalating.')
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([FRAMED(1, 'Escalation: one. Escalating.'), FRAMED(2, 'Escalation: two. Escalating.')])
    expect(seen.toasts).toEqual([ESCALATED_TOAST, ESCALATED_TOAST])
  })

  test('the review log names the Claude Code version, and a log that cannot be written does not stop the reviewer', ON, async ($, on) => {
    const seen = engine(on, { writeFails: LOG_1 })
    await busyWorker($)
    await reviewed($, HANDBACK('a.ts:1 x.'), 'ag1')
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:1 x.')])
    expect(seen.toasts).toEqual([])
    expect(debugLines(seen, 'auditor: review log failed').length).toBe(1)
    await workerTurn($, 'Second.')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', claude_code_version: '2.1.293' })
  })

  // A restart empties the conversation, so the run after it numbers its reviews from 1 again under the session id the earlier run logged under.
  for (const [label, held, name] of [
    ['no log holds the name', [], '0003.json'],
    ['0003.json is taken', ['0003.json'], '0003-2.json'],
    ['0003.json and 0003-2.json are taken', ['0003.json', '0003-2.json'], '0003-3.json'],
  ] as const) {
    test(`review 3's log is written as ${name} where ${label}, and the files already there are left as they were`, ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 2 } })
      for (const file of held) seen.files[`${DIR}/${file}`] = `the log of an earlier run: ${file}`
      await workerTurn($)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(logOf(seen, `${DIR}/${name}`)).toMatchObject({ status: 'complete', number: 3 })
      for (const file of held) expect(seen.files[`${DIR}/${file}`]).toBe(`the log of an earlier run: ${file}`)
      expect(Object.keys(seen.files).filter(path => path.startsWith(DIR) && !isEvents(path)).sort()).toEqual([...held, name].map(file => `${DIR}/${file}`).sort())
    })
  }

  test('a restart that numbers the reviews from 1 again leaves the earlier run\'s log as it was', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    const earlier = seen.files[LOG_1]
    emptyConversation(seen)
    await workerTurn($, 'Second.')
    await reviewed($, HANDBACK('a.ts:4 swallows it.'), 'ag1')
    expect(seen.files[LOG_1]).toBe(earlier)
    expect(logOf(seen, `${DIR}/0001-2.json`)).toMatchObject({ status: 'complete', number: 1, note: 'a.ts:4 swallows it.' })
  })

  test('a log whose existence check fails is still written under its plain name, and the failure is logged', ON, async ($, on) => {
    const seen = engine(on, { existsFails: LOG_1 })
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', number: 1 })
    expect(debugLines(seen, 'auditor: review log existence check failed')).toHaveLength(1)
    expect(seen.toasts).toEqual([])
  })

  test('a log whose existence check does not answer within a second is still written under its plain name, and the late check is logged', ON, async ($, on) => {
    const held = gate()
    const reached = gate()
    const seen = engine(on, { existsHold: { path: LOG_1, until: held.until, reached: reached.open } })
    await workerTurn($)
    const before = seen.timers.length
    const settling = reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await reached.until
    await drained()
    expect(logOf(seen, LOG_1)).toBeUndefined()
    for (const bound of seen.timers.slice(before).filter(timer => timer.ms === 1000)) bound.fire()
    await settling
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', number: 1 })
    expect(debugLines(seen, 'auditor: review log existence check failed: Error: no answer within 1000 ms')).toHaveLength(1)
    held.open()
    await drained()
  })

  test('a subagent spawn whose bookkeeping fails still spawns, and the failure is logged', ON, async ($, on) => {
    const seen = engine(on, { stateFails: 'conversation' })
    const started = await $.agent.spawn({ subagentType: 'Explore', name: 'scan', description: 'd', prompt: 'p' } as any)
    expect(started).toMatchObject({ agentId: 'sub1' })
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('subagent bookkeeping failed')
  })

  // The shape measured live in a session without agent teams: the reviewer's envelope, then the hand-back marker on the next line.
  test('a live-shaped reviewer hand-back is dropped at the prompt, and starts no worker turn', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(await $.prompt.submit(LIVE_HANDBACK('Nothing to note.'))).toEqual({ drop: 'reviewer bookkeeping' })
    expect(seen.prompts).toEqual([])
    expect(seen.conversation.midTurn).toBe(false)
  })

  test('a reviewer turn end that cannot be settled is logged, and the worker\'s turn goes on', ON, async ($, on) => {
    const seen = engine(on, { stateFails: 'conversation' })
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    expect(seen.toasts).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('review settlement failed')
  })

  test('a review settling between the worker\'s Stop and its turn end is briefed at that turn end, once', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await step($, 'working')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(0)
    await mainTurnEnd($)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain('Review 2. Its record holds entries 2-2,')
  })

  test('a Stop that briefed the reviewer is followed by one brief only at the worker\'s turn end', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect({ spawns: seen.spawns.length, sends: seen.sends.length }).toEqual({ spawns: 1, sends: 0 })
  })

  test('the registered prompt sends a note to main with SendMessage, opening with its review line, and sends nothing for a quiet review', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    expect(prompt).toContain('sends its note with SendMessage, `to: "main"`, as one message whose first line is the review\'s own line from the brief, `auditor, review N:`')
    expect(prompt).toContain('When nothing deviates, send nothing.')
    expect(prompt).toContain('exactly `Nothing to note.` for a review that sent nothing')
    expect(prompt).toContain('opens with `Escalation:`')
    // The line is named in the Output protocol, as the notes' heading and in echo recognition; each must match the plugin's.
    expect(prompt.split('`auditor, review N:`').length - 1).toBe(3)
  })

  test('the registered prompt describes no delivery by submitted prompt, appended row or held note, and no final answer as the note', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    for (const gone of ['Your final answer is your note', 'send corrections in your final answer', 'Your answer reaches the worker whole', 'as the prompt of a turn of its own', 'at its next tool call', 'beside the user\'s next prompt', 'the note waits for the user', 'since your note was submitted', 'as a row added', 'as prompts headed']) expect(prompt).not.toContain(gone)
    expect(prompt).toContain('A note written in your final answer instead of sent reaches no one.')
    expect(prompt).toContain('appear in the worker\'s record as peer prompts carrying your agent message')
  })

  test('the registered prompt recognises both shapes of an earlier note: a peer prompt with its envelope, and a held note as the plugin\'s own prompt without one', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    expect(prompt).toContain('a note held after the user interrupted appears as the plugin\'s own prompt, with no agent-message envelope')
    expect(prompt).toContain('Either opens with `auditor, review N:`, after any envelope.')
    expect(prompt).not.toContain('its first line `auditor, review N:`')
    expect(prompt).toContain('Your notes reach the worker opening with that line, inside the agent message that carries them from you or, for a note held after the user interrupted, with no envelope.')
  })

  test('the registered prompt names the entries tool it registers, and keeps the live-entries rule for a missing write', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    expect(prompt).toContain(`\`mcp__auditor__${seen.registeredTools[0].name}\``)
    expect(prompt).toContain('Before a finding claims that a file on disk has no matching write, or does not match what the worker reported, fetch the live entries')
    expect(prompt).toContain('a write there is the worker\'s later work')
    expect(prompt).toContain('plus the live entries before any missing-write claim')
    expect(prompt).not.toContain('Each file opens')
    expect(prompt).not.toContain('4 MiB')
    expect(prompt).not.toContain('live file')
  })

  test('the registered prompt sends the reviewer to the transcript tool it registers for anything older than its record, by a specific search and a bounded line', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    const tool = seen.registeredTools[1]
    expect(prompt).toContain(`\`mcp__auditor__${tool.name}\``)
    // The inputs the prompt names are the ones the tool takes.
    for (const input of ['search', 'line', 'full', 'from']) {
      expect(prompt).toContain(`\`${input}`)
      expect(tool.inputSchema.properties[input]).toBeDefined()
    }
    expect(prompt).toContain('The record covers only the entries since your previous review')
    expect(prompt).toContain('above all a rule or instruction the user stated many turns ago')
    expect(prompt).toContain('Search it before concluding that a step an earlier instruction plausibly governs breaks no rule: a commit, push, deletion or dispatch, a file or command outside the task the user or the plan set, or a claim of done.')
    // The gate before alleging what the user said is stated once, in the allegation paragraph.
    expect(prompt).not.toContain('the user never said something')
    expect(prompt).toContain('a specific term, such as a phrase from the rule, a file name or a command, not a broad word')
    expect(prompt).toContain('the first ten matching lines come back')
    expect(prompt).toContain('with the characters cut before and after it, and the answer says how many match in all')
    expect(prompt).toContain('read only the lines you need with `line`, one at a time')
    expect(prompt).toContain('ending in `…+N characters` when cut')
    expect(prompt).toContain('Ask for the whole digest with `full: true` only when the bounded part cannot settle the question; it comes in pages, and each page\'s header names the `from` of the next.')
    expect(prompt).toContain('never with Glob, Read or Grep on a transcript file')
    expect(prompt).toContain('so search the session transcript for a user statement or approval from before it')
    expect(prompt).toContain('plus the transcript searches an earlier rule or user statement needs')
    expect(prompt).not.toContain('must not be searched for')
  })

  test('the registered prompt says what the transcript lacks, what a no-match rules out and whose words a line holds, and counts the transcript as evidence', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    expect(prompt).toContain('The transcript holds the worker\'s own conversation since the last `/clear`: not its subagents\' calls, which only this review\'s record shows, and nothing from before a `/clear`, so a search that finds nothing is not proof.')
    expect(prompt).toContain('A search matches exact text, so a no-match rules out only that wording: try the step\'s own command, file name or a single distinctive word before concluding.')
    expect(prompt).toContain('A snippet does not show who wrote its line, so attribute a statement to the user only from its line\'s digest. A line labelled `USER:` is the user\'s.')
    expect(prompt).toContain('A line labelled `PROMPT (...)`, such as an earlier reviewer\'s note, another agent\'s message or a task notification, is not the user\'s by its label, but it can relay a decision the user made')
    expect(prompt).toContain('already visible in the record, the transcript or on disk')
    expect(prompt).toContain('when you can quote the record, transcript or file text that makes it true')
    expect(prompt).toContain('read the cut text in the transcript when it holds the call. A claim that depends on text neither shows is interpretation-dependent')
    expect(prompt).not.toContain('Anything older than the record is in the session transcript')
  })

  test('the registered prompt names the transcript tool by its exact name, and the reviewer is given that tool', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registered[0].prompt).toContain('`mcp__auditor__transcript`')
    expect(seen.registered[0].tools).toContain(TRANSCRIPT)
  })

})

describe('the stall nudge', () => {
  const NOTHING = 'Nothing will wake the worker: no background task or scheduled wake-up is in flight.'
  // Stop's task list says a subagent or teammate is running, but the agent list is what says whether it works.
  const SUBAGENT = { id: 'sub9', type: 'subagent', status: 'running', description: 'Find the bug' }
  const SHELL = { id: 'sh1', type: 'shell', status: 'running', description: 'npm test' }
  const CRON = { id: 'c1', schedule: '0 9 * * 1-5', recurring: true, prompt: 'check the build' }
  const WORKING_SUB = { id: 'sub9', type: 'general-purpose', status: 'running', description: 'Find the bug' }
  const TEAMMATE = { id: 't1', teammateId: 'helper@team', type: 'teammate', name: 'helper', status: 'idle', description: 'Fix the lexer' }

  test('a stop with nothing in flight briefs the review that nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a stop with a working subagent, a shell and a scheduled wake-up in flight says what will wake the worker', ON, async ($, on) => {
    const seen = engine(on, { agents: [WORKING_SUB] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [SHELL], session_crons: [CRON] })
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: subagent "Find the bug", shell "npm test"; 1 scheduled wake-up(s).')
    expect(seen.spawns[0].prompt).not.toContain(NOTHING)
  })

  test('a stop whose task list shows a subagent the agent list does not show as working says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [SUBAGENT], session_crons: [] })
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a working teammate and a pending subagent wake the worker, and a task type not yet seen counts too', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ ...WORKING_SUB, status: 'pending' }, { ...TEAMMATE, status: 'running' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [{ id: 'x1', type: 'mcp', status: 'running', description: 'lookup' }], session_crons: [] })
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: subagent "Find the bug", teammate "Fix the lexer", mcp "lookup".')
  })

  test('an agent the list shows as idle, completed, failed or killed wakes nothing, and neither do the reviewer\'s current and retired agents', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: { reviewerIds: ['ag1', 'old1'] },
      agents: [
        { id: 'ag1', name: 'auditor-reviewer', type: 'general-purpose', status: 'running', description: 'auditor review' },
        { id: 'old1', name: 'auditor-reviewer-2', type: 'general-purpose', status: 'running', description: 'auditor review' },
        { ...TEAMMATE, status: 'idle' },
        { id: 's2', type: 'general-purpose', status: 'completed', description: 'done' },
        { id: 's3', type: 'general-purpose', status: 'failed', description: 'broke' },
        { id: 's4', type: 'general-purpose', status: 'killed', description: 'stopped' },
      ],
    })
    await $.prompt.submit(COMPOSER('fix the parser'))
    // The engine lists every agent the session spawned as running in Stop's tasks, idle or not: the agent list tells them apart.
    await $.classic.Stop({
      ...stop,
      background_tasks: [
        { id: 't1', type: 'teammate', status: 'running', description: 'Fix the lexer' },
        { id: 's2', type: 'subagent', status: 'running', description: 'done' },
        { id: 's3', type: 'subagent', status: 'running', description: 'broke' },
        { id: 's4', type: 'subagent', status: 'running', description: 'stopped' },
        { id: 'ag1', type: 'subagent', status: 'running', description: 'auditor review' },
      ],
      session_crons: [],
    })
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a reviewer this plugin spawned whose id is not stored yet wakes nothing, since the list names it as this plugin\'s spawn', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag7', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'running', description: 'auditor review', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('an idle agent\'s task under a label other than teammate or subagent is still set aside by its id', ON, async ($, on) => {
    const seen = engine(on, { agents: [TEAMMATE] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [{ id: 't1', type: 'in_process_teammate', status: 'running', description: 'Fix the lexer' }], session_crons: [] })
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a subagent or teammate the list shows as waiting, on its own background work, wakes the worker', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 's5', type: 'general-purpose', status: 'waiting', description: 'Run the suite' }, { ...TEAMMATE, status: 'waiting', description: 'Wait for CI' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: subagent "Run the suite", teammate "Wait for CI".')
  })

  test('a stop right after the worker messaged an idle teammate names it as a waker, whatever its status', ON, async ($, on) => {
    const seen = engine(on, { agents: [TEAMMATE, { id: 's2', name: 'scan', type: 'general-purpose', status: 'completed', description: 'Scan the docs' }] })
    await $.prompt.submit(COMPOSER('ask the helper'))
    await $.tool.call({ tool: 'SendMessage', to: 'helper', message: 'Look at the lexer.' } as any)
    await $.tool.call({ tool: 'SendMessage', to: 'scan', message: 'Also the docs.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: teammate "Fix the lexer", subagent "Scan the docs".')
  })

  test('a teammate messaged by its listed name with its ref appended wakes the worker', ON, async ($, on) => {
    const seen = engine(on, { agents: [TEAMMATE] })
    await $.prompt.submit(COMPOSER('ask the helper'))
    await $.tool.call({ tool: 'SendMessage', to: 'helper [t1]', message: 'Look at the lexer.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: teammate "Fix the lexer".')
  })

  test('a SendMessage that failed wakes no one, so its idle recipient is not in flight', ON, async ($, on) => {
    const seen = engine(on, { agents: [TEAMMATE], tools: { SendMessage: { text: 'no such recipient', isError: true } } })
    await $.prompt.submit(COMPOSER('ask the helper'))
    await $.tool.call({ tool: 'SendMessage', to: 'helper', message: 'Look at the lexer.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a turn whose main loop broadcasts states no stall fact, and the stall note its review sends is refused', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('tell the team to stop'))
    await $.tool.call({ tool: 'SendMessage', to: '*', message: 'Stop for the day.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
    await mainTurnEnd($)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain('did not say nothing will wake the worker')
    expect(toMain(seen)).toEqual([])
  })

  test('the turn after a broadcast, which sends none, says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('tell the team to stop'))
    await $.tool.call({ tool: 'SendMessage', to: '*', message: 'Stop for the day.' } as any)
    await $.classic.Stop(QUIET_STOP)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('thanks'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('a broadcast that failed wakes no one, so its turn still says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on, { tools: { SendMessage: { text: 'no such recipient', isError: true } } })
    await $.prompt.submit(COMPOSER('tell the team to stop'))
    await $.tool.call({ tool: 'SendMessage', to: '*', message: 'Stop for the day.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a broadcast the engine refused wakes no one, so its turn still says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on, { tools: { SendMessage: { text: 'refused', deny: 'SendMessage is not allowed' } } })
    await $.prompt.submit(COMPOSER('tell the team to stop'))
    await $.tool.call({ tool: 'SendMessage', to: '*', message: 'Stop for the day.' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a broadcast from a listed subagent of the worker withholds nothing, so its turn says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'sub7', name: 'helper', type: 'general-purpose', status: 'completed', description: 'Scan the docs' }] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call({ tool: 'SendMessage', to: '*', message: 'Stop for the day.', agentId: 'sub7' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a teammate the worker messaged in an earlier turn does not wake it in a later one', ON, async ($, on) => {
    const seen = engine(on, { agents: [TEAMMATE] })
    await $.prompt.submit(COMPOSER('ask the helper'))
    await $.tool.call({ tool: 'SendMessage', to: 'helper', message: 'Look at the lexer.' } as any)
    await $.classic.Stop(QUIET_STOP)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('thanks'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('a stop at which the agent list cannot be read gives no wake line', ON, async ($, on) => {
    const seen = engine(on, { listFails: true })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [SHELL], session_crons: [] })
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
  })

  test('scheduled wake-ups alone are counted, and say they will wake the worker', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [], session_crons: [CRON, CRON] })
    expect(seen.spawns[0].prompt).toContain('Will wake the worker: 2 scheduled wake-up(s).')
  })

  test('a stop that omits its task and cron lists states no stall fact: absent is unknown, not empty', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
  })

  test('the reviewer\'s own task is not in flight: a stop with only it running says nothing will wake the worker', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('again'))
    await $.classic.Stop({ ...stop, background_tasks: [{ id: 'ag1', type: 'subagent', status: 'running', description: 'auditor review' }], session_crons: [] })
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('a turn whose last tool call asked the user states no stall fact', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('pick one'))
    await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker:')
  })

  test('a turn whose last tool call filed a human-plugin item for the user states no stall fact', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('file it'))
    await $.tool.call({ tool: 'mcp__human-plugin__human_items', action: 'add', title: 'Decide X' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker:')
  })

  test('a human-plugin call that is not an add, made after an ask, leaves the stall fact in place', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('file it'))
    await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
    await $.tool.call({ tool: 'mcp__human-plugin__human_items', action: 'update', title: 'Decide X' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
  })

  test('a subagent\'s tool call after the worker\'s question keeps the guard: the stop states no stall fact', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'sub7', name: 'helper' }] })
    await $.prompt.submit(COMPOSER('pick one'))
    await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'sub7' } as any)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
  })

  test('an ask in one turn does not guard the next turn, which ends with no tool call', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('pick one'))
    await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
    await $.classic.Stop(QUIET_STOP)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('next'))
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('an aborted turn\'s brief states no stall fact, though the Stop before it stated one', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(QUIET_STOP)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't2', reason: 'aborted' } as any)
    await $.prompt.submit(COMPOSER('third'))
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' } as any)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).not.toContain('wake the worker:')
  })

  test('a delivered stall note sets the once-per-stall guard at its send: the next stop, with no prompt from the user, states no stall fact', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await noteSent($, STALL_NOTE)
    expect(seen.conversation.nudged).toBe(true)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).not.toContain('wake the worker:')
  })

  test('a busy worker\'s stall note sets the once-per-stall guard too', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('carry on'))
    await $.classic.Stop(QUIET_STOP)
    await turnEnded($, 'ag1', STALL_NOTE)
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).not.toContain('wake the worker:')
  })

  test('a stall note from a review dispatched before the user\'s latest prompt does not set the guard: the next stop states its stall fact', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('the config too'))
    await turnEnded($, 'ag1', STALL_NOTE)
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
    expect(seen.conversation.nudged).toBe(false)
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('a stall note from a review dispatched after the user\'s latest prompt sets the guard: the next stop states no stall fact', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(QUIET_STOP)
    await turnEnded($, 'ag1', STALL_NOTE)
    await mainTurnEnd($)
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends.length).toBe(2)
    expect(seen.sends[0].text).toContain(NOTHING)
    expect(seen.sends[1].text).not.toContain('wake the worker')
  })

  test('a stall note from a review whose brief stated no stall fact is refused: it reaches no one, and the guard is not set', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain('did not say nothing will wake the worker')
    expect(toMain(seen)).toEqual([])
    expect(seen.conversation.nudged).toBe(false)
    expect(debugLines(seen, 'a reviewer send (review 1) was refused: this review\'s brief did not say nothing will wake the worker').length).toBe(1)
  })

  test('a reviewer that always sends a stall note is held to one: the second idle stop, with no prompt from the user, says nothing of waking, so its stall note is refused', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await turnEnded($, 'ag1', STALL_NOTE)
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends[0].text).not.toContain('wake the worker')
    await turnEnded($, 'ag1', STALL_NOTE)
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
  })

  test('a note that is not a stall leaves the next stop\'s stall fact in place', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await turnEnded($, 'ag1', 'a.ts:4 swallows it.')
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('the user\'s next prompt re-arms the stall fact after a stall note', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await turnEnded($, 'ag1', STALL_NOTE)
    await $.prompt.submit(COMPOSER('the config too'))
    await step($, 'working')
    await $.classic.Stop(QUIET_STOP)
    expect(seen.sends[0].text).toContain(NOTHING)
  })

  test('a /clear re-arms the stall fact: the new conversation\'s first stop states it', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await turnEnded($, 'ag1', STALL_NOTE)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await $.prompt.submit(HELPER)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain(NOTHING)
  })

  test('a /clear carries the dispatch count into the prompt mark, so no review dispatched before it is after the user\'s latest prompt', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await cleared($, seen)
    expect(seen.conversation.dispatches).toBe(1)
    expect(seen.conversation.dispatchesAtPrompt).toBe(1)
  })

  test('the reviewer prompt makes the two stall cases findings under a brief that says nothing will wake the worker, and names the marker', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    const STALL_EXCEPTION = `**The stall exception.** When the brief says nothing will wake the worker, two cases are findings even though no rule broke: the worker's last turn ended on an open commitment with no tool call after it ("next I'll update the config", then nothing), or it says it is waiting on work the brief shows is not in flight. Nothing else will resume the worker, so your note is what does. Open its text after the review line with \`Stalled:\` and say plainly what is left undone: \`Stalled: you said you would update the config and ended the turn; nothing will wake you.\` or \`Stalled: you are waiting on the test run, but nothing is in flight.\` These are not stalls: a turn that ends by asking the user something or handing them a decision, a turn whose last message reports the work done and announces nothing more (a report that ends on a next step not taken, such as \`Next: …\`, is still a stall), and a turn whose closing line the user asked for word for word. If the brief has no line about waking, there is no stall exception.`
    expect(prompt).toContain(STALL_EXCEPTION)
    expect(prompt).toContain('An open commitment is not a finding.')
  })
})

describe('the ping at a stop', () => {
  // human-plugin's TODO list as its owner stores it: one entry the worker is on, one it has yet to start.
  const OPEN: { title: string; state: 'queued' | 'in_flight' }[] = [{ title: 'Fix the parser', state: 'in_flight' }, { title: 'Update the config', state: 'queued' }]
  const PINGED = pingText(OPEN)
  // An item of human-plugin's human list as its owner stores one, and the store holding the items given.
  const item = (over: Record<string, unknown> = {}) => ({ id: 3, title: 'Pick one', blocking: true, state: 'open', pressedAt: null, ...over })
  const listing = (...items: unknown[]) => ({ items, next: 10, term: null })
  const SHELL = { id: 'sh1', type: 'shell', status: 'running', description: 'npm test' }
  const CRON = { id: 'c1', schedule: '0 9 * * 1-5', recurring: true, prompt: 'check the build' }
  const WORKING_SUB = { id: 'sub9', type: 'general-purpose', status: 'running', description: 'Find the bug' }
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const STOPPED_TEAMMATE = 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.'
  const NUDGE_SENT = 'a nudge already went out to the worker this prompt'
  const NOTHING_WAKES = 'Nothing will wake the worker: no background task or scheduled wake-up is in flight.'
  // The Stop after the continuation a ping caused: `stop_hook_active` set, the worker's reply its last message.
  const CONTINUED = { ...QUIET_STOP, stop_hook_active: true, last_assistant_message: 'Carried on.' }
  // The worker's reply and its Stop, with nothing in flight unless `input` says otherwise: what the Stop answers.
  const stopped = async ($: any, input: Record<string, unknown> = QUIET_STOP) => {
    await step($, 'working')
    return $.classic.Stop(input)
  }
  // The worker answers the ping and stops again.
  const continued = async ($: any) => {
    await step($, 'carrying on')
    return $.classic.Stop(CONTINUED)
  }
  // A hook beneath that lets the user's own prompt in the first time it runs, and answers `answer`.
  const typing = ($: any, answer: Record<string, unknown> = {}) => {
    let typed = false
    return async () => {
      if (!typed) {
        typed = true
        await $.prompt.submit(COMPOSER('and the config too'))
      }
      return answer
    }
  }
  const switchOff = ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)
  const switchOn = ($: any) => $.command.run({ command: 'auditor', args: 'on' } as any)
  // The keys of human-plugin's state the plugin read, sorted: both lists, once each, or none.
  const BOTH_LISTS = ['list', 'todo']
  const listsRead = (seen: { humanReads: string[] }) => [...seen.humanReads].sort()

  test('a stop of the user\'s turn with entries open on the TODO list and nothing in flight returns the ping as the last context entry, and dispatches no review', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    const result = await stopped($)
    expect(result).toEqual({ additionalContext: [PINGED] })
    expect(PINGED.startsWith('auditor: ')).toBe(true)
    expect(PINGED).toContain('"Fix the parser" (in_flight), "Update the config" (queued)')
    expect(seen.spawns).toEqual([])
    expect(seen.conversation).toMatchObject({ nudged: true, wake: null, lastMessage: 'Done.', transcript: '/tmp/w.jsonl' })
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(debugLines(seen, 'pinged the worker')).toEqual(['auditor: pinged the worker: nothing in flight to wake it; TODO entries open: 2'])
  })

  for (const [how, prompt] of [['another prompt', HELPER], ['a reviewer\'s task notification', NOTICE('Agent "auditor review" finished')]] as const) {
    test(`a turn ${how} started is pinged too`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN } })
      await $.prompt.submit(prompt)
      expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
      expect(seen.conversation.nudged).toBe(true)
      expect(seen.spawns).toEqual([])
    })
  }

  test('one entry on the TODO list, with the human list never written, is pinged', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: [{ title: 'Fix the parser', state: 'queued' }] } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({ additionalContext: [pingText([{ title: 'Fix the parser', state: 'queued' }])] })
    expect(seen.humanReads).toContain('list')
  })

  test('the context entries the hooks beneath returned come first, in order, then the ping, and every other field is as they returned it', ON, async ($, on) => {
    engine(on, { human: { todo: OPEN }, beneath: () => ({ additionalContext: ['first', 'second'], stopReason: 'kept' }) })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({ additionalContext: ['first', 'second', PINGED], stopReason: 'kept' })
  })

  test('a stop at which the auditor is off adds no ping and reads neither list', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await switchOff($)
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({})
    expect(seen.humanReads).toEqual([])
    expect(seen.spawns).toEqual([])
  })

  test('a subagent\'s stop adds no ping and does nothing else', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await $.classic.Stop({ ...QUIET_STOP, agent_id: 'sub1' } as any)).toEqual({})
    expect(seen.humanReads).toEqual([])
    expect(seen.conversation.nudged).toBe(false)
    expect(seen.spawns).toEqual([])
  })

  test('a stop that follows a continuation (stop_hook_active) adds no ping, and its review is dispatched as before', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($, { ...QUIET_STOP, stop_hook_active: true })).toEqual({})
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(seen.conversation.nudged).toBe(false)
    expect(seen.spawns.length).toBe(1)
  })

  for (const [what, call] of [
    ['a question put to the user', { tool: 'AskUserQuestion', questions: [] }],
    ['an item filed for the user', { tool: 'mcp__human-plugin__human_items', action: 'add', title: 'Decide X' }],
    ['a broadcast to the team', { tool: 'SendMessage', to: '*', message: 'Stop for the day.' }],
  ] as const) {
    test(`a turn whose ${what === 'a broadcast to the team' ? 'main loop sent' : 'last tool call was'} ${what} adds no ping, and its review carries no wake line`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN } })
      await $.prompt.submit(COMPOSER('pick one'))
      await $.tool.call(call as any)
      expect(await stopped($)).toEqual({})
      expect(listsRead(seen)).toEqual(BOTH_LISTS)
      expect(seen.conversation.nudged).toBe(false)
      expect(seen.spawns.length).toBe(1)
      expect(seen.spawns[0].prompt).not.toContain('wake the worker')
    })
  }

  for (const [what, input, agents] of [
    ['a background task', { ...stop, background_tasks: [SHELL], session_crons: [] }, []],
    ['a scheduled wake-up', { ...stop, background_tasks: [], session_crons: [CRON] }, []],
    ['a working agent', QUIET_STOP, [WORKING_SUB]],
  ] as const) {
    test(`${what} in flight adds no ping, and the review says what will wake the worker`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN }, agents: [...agents] })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($, input)).toEqual({})
      expect(listsRead(seen)).toEqual(BOTH_LISTS)
      expect(seen.conversation.nudged).toBe(false)
      expect(seen.spawns[0].prompt).toContain('Will wake the worker:')
    })
  }

  for (const [why, input, opts] of [
    ['a stop that omits its task list', { ...stop, session_crons: [] }, {}],
    ['a stop that omits its cron list', { ...stop, background_tasks: [] }, {}],
    ['a stop whose agent list cannot be read', QUIET_STOP, { listFails: true }],
  ] as const) {
    test(`${why} adds no ping: nothing is known to be in flight or not`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN }, ...opts })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($, input)).toEqual({})
      expect(listsRead(seen)).toEqual(BOTH_LISTS)
      expect(seen.spawns.length).toBe(1)
      expect(seen.spawns[0].prompt).not.toContain('wake the worker')
    })
  }

  const UNKNOWN_TODO = 'auditor: no ping: human-plugin\'s "todo" holds a value of a shape the ping does not know'
  const UNKNOWN_LIST = 'auditor: no ping: human-plugin\'s "list" holds a value of a shape the ping does not know'
  for (const [why, todo, named] of [
    ['empty', [], false],
    ['absent', undefined, false],
    ['null', null, false],
    ['of a shape its owner does not write', 'oops', true],
    ['holding no entry that is queued or in flight', [{ title: 'Fix the parser', state: 'done' }], true],
  ] as const) {
    test(`a TODO list that is ${why} adds no ping${named ? ', and one debug line names it' : ''}, and the review is dispatched as before`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({})
      expect(debugLines(seen, 'a shape the ping does not know')).toEqual(named ? [UNKNOWN_TODO] : [])
      expect(seen.conversation.nudged).toBe(false)
      expect(seen.spawns.length).toBe(1)
    })
  }

  const BLOCKING = 'auditor: no ping: human-plugin\'s human list holds an item that may be an open blocking one: #3'
  for (const [why, over] of [
    ['open', {}],
    ['of no stored state', { state: undefined }],
    ['of a state its owner does not know', { state: 'archived' }],
    ['done-waiting with no numeric press time', { state: 'done-waiting', pressedAt: null }],
  ] as const) {
    test(`a blocking item that is ${why} withholds the ping, and one debug line names it`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN, list: listing(item(over)) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({})
      expect(debugLines(seen, 'may be an open blocking one')).toEqual([BLOCKING])
      expect(seen.conversation.nudged).toBe(false)
      expect(seen.spawns.length).toBe(1)
    })
  }

  for (const [why, over] of [
    ['done-pending', { state: 'done-pending' }],
    ['done-waiting with a numeric press time', { state: 'done-waiting', pressedAt: 1700 }],
    ['open but not blocking', { blocking: false }],
  ] as const) {
    test(`a blocking item that is ${why} does not withhold the ping`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN, list: listing(item(over)) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
      expect(debugLines(seen, 'may be an open blocking one')).toEqual([])
    })
  }

  test('a human list of a shape its owner does not write adds no ping, and one debug line names the key', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN, list: 'oops' } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({})
    expect(debugLines(seen, 'a shape the ping does not know')).toEqual(['auditor: no ping: human-plugin\'s "list" holds a value of a shape the ping does not know'])
    expect(seen.spawns.length).toBe(1)
  })

  for (const key of ['todo', 'list']) {
    test(`a read of human-plugin's "${key}" that throws adds no ping, and one debug line names it`, ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN }, humanReadFails: key })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({})
      expect(debugLines(seen, 'read of human-plugin').length).toBe(1)
      expect(debugLines(seen, `read of human-plugin's "${key}" state failed`).length).toBe(1)
      expect(seen.conversation.nudged).toBe(false)
      expect(seen.spawns.length).toBe(1)
    })
  }

  test('a read that does not answer within a second adds no ping, and one debug line names it as late', ON, async ($, on) => {
    const held = gate()
    const reached = gate()
    const seen = engine(on, { human: { todo: OPEN }, humanReadHold: { key: 'todo', until: held.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'working')
    const before = seen.timers.length
    const stopping = $.classic.Stop(QUIET_STOP)
    await reached.until
    await drained()
    const bounds = seen.timers.slice(before).filter(timer => timer.ms === 1000)
    expect(bounds.length > 0).toBe(true)
    for (const bound of bounds) bound.fire()
    expect(await stopping).toEqual({})
    held.open()
    await drained()
    const lines = debugLines(seen, 'read of human-plugin')
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('"todo"')
    expect(lines[0]).toContain('no answer within 1000 ms')
    expect(seen.spawns.length).toBe(1)
  })

  test('a stop whose prompt count cannot be read adds no ping and stores its stall fact withheld, and the review is dispatched', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'working')
    seen.conversationReadFailsAt = seen.conversationReads + 1
    expect(await $.classic.Stop(QUIET_STOP)).toEqual({})
    expect(debugLines(seen, 'prompt count read failed').length).toBe(1)
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(seen.conversation).toMatchObject({ nudged: false, wake: null })
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
  })

  test('after a ping the continuation\'s stop adds none, nor does a later stop of the same prompt, and a review dispatched in the prompt carries no wake line', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    expect(await continued($)).toEqual({})
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
    await mainTurnEnd($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(await stopped($)).toEqual({})
    // Each of the three stops read both lists.
    expect(seen.humanReads.length).toBe(6)
  })

  test('the user\'s next own prompt re-arms the ping', ON, async ($, on) => {
    engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await stopped($)
    await continued($)
    await mainTurnEnd($)
    expect(await stopped($)).toEqual({})
    await $.prompt.submit(COMPOSER('and the config too'))
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
  })

  test('a toggle off and on re-arms the ping', ON, async ($, on) => {
    engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await stopped($)
    await continued($)
    expect(await stopped($)).toEqual({})
    await switchOff($)
    await switchOn($)
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
  })

  test('a stall note delivered earlier in the prompt withholds the ping', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await noteSent($, STALL_NOTE)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    seen.human.todo = OPEN
    const reads = seen.humanReads.length
    expect(await stopped($)).toEqual({})
    expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
    expect(seen.humanReads.length).toBe(reads + 2)
  })

  test('a stall note held for the user\'s next prompt withholds the ping', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await noteSent($, STALL_NOTE)
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: STALL_NOTE }])
    seen.human.todo = OPEN
    const reads = seen.humanReads.length
    expect(await stopped($)).toEqual({})
    expect(seen.humanReads.length).toBe(reads + 2)
  })

  test('a stall note admitted with its send in flight withholds the ping, and once delivered it is the prompt\'s one nudge', ON, async ($, on) => {
    const sending = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: sending.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    const note = noteSent($, STALL_NOTE)
    await reached.until
    expect(seen.conversation).toMatchObject({ nudged: false, review: { number: 1, note: STALL_NOTE } })
    seen.human.todo = OPEN
    const reads = seen.humanReads.length
    expect(await stopped($)).toEqual({})
    expect(seen.conversation.nudged).toBe(false)
    sending.open()
    expect(await note).toEqual({ isDelivered: true })
    expect(seen.conversation.nudged).toBe(true)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(await stopped($)).toEqual({})
    expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
    // Each of the two stops read both lists.
    expect(seen.humanReads.length).toBe(reads + 4)
  })

  test('a stall note admitted for a review dispatched before the user\'s last prompt, its send in flight, does not withhold the ping', ON, async ($, on) => {
    const sending = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: sending.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    const note = noteSent($, STALL_NOTE)
    await reached.until
    expect(seen.conversation.review).toMatchObject({ number: 1, note: STALL_NOTE })
    await $.prompt.submit(COMPOSER('second'))
    seen.human.todo = OPEN
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    sending.open()
    await note
  })

  test('a hook beneath that lets the user\'s own prompt in before it returns: no ping, no guard and no entry of the ping\'s; the review carries no wake line and has its stall note refused; the next qualifying stop of the new prompt pings', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, beneath: typing($) })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({})
    expect(seen.conversation).toMatchObject({ nudged: false, wake: null, prompts: 2 })
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).not.toContain('wake the worker')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix the parser', 'ASSISTANT: working', 'USER: and the config too'))
    await mainTurnEnd($)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain('did not say nothing will wake the worker')
    expect(toMain(seen)).toEqual([])
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
  })

  test('a stop the user\'s own prompt overtook while the hooks beneath ran does not mark the worker stopped: the last slice dispatched at the settle carries no wake line and no worker last message', ON, async ($, on) => {
    const seen = engine(on, { beneath: typing($) })
    await recordPrompts($, 1, 6, 12_000)
    await stopped($)
    expect(seen.conversation.prompts).toBe(7)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    const brief = seen.sends[0].text
    expect(holds(brief)).toEqual([4, 8])
    expect(brief.split('\n')[0]).toBe("A slice of the worker's record waits for review.")
    expect(brief).not.toContain('Worker last message:')
    expect(seen.conversation.review.nothingWakes).toBe(false)
  })

  test('a stop that pings does not mark the worker stopped, its turn goes on: the last slice dispatched at the settle that follows carries no wake line and no worker last message', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 6, 12_000)
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('and the config too'))
    seen.human.todo = OPEN
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    const brief = seen.sends[0].text
    expect(holds(brief)).toEqual([4, 9])
    expect(brief.split('\n')[0]).toBe("A slice of the worker's record waits for review.")
    expect(brief).not.toContain('Worker last message:')
    expect(seen.conversation.review.nothingWakes).toBe(false)
  })

  test('a switch of the toggle, either way, and a /clear each leave the worker not stopped', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await stopped($)
    expect(seen.conversation.stopped).toBe(true)
    await switchOff($)
    expect(seen.conversation.stopped).toBe(false)
    await $.prompt.submit(COMPOSER('and the config too'))
    await stopped($)
    expect(seen.conversation.stopped).toBe(true)
    await switchOn($)
    expect(seen.conversation.stopped).toBe(false)
    await $.prompt.submit(COMPOSER('and the tests too'))
    await stopped($)
    expect(seen.conversation.stopped).toBe(true)
    await cleared($, seen)
    expect(seen.conversation.stopped).toBe(false)
  })

  test('a state stored without the prompt marker reads it as the start value: a qualifying stop pings', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, stateSeed: { dispatches: 0 } })
    expect(await $.classic.Stop(QUIET_STOP)).toEqual({ additionalContext: [PINGED] })
    expect(seen.conversation).toMatchObject({ nudged: true, prompts: 0 })
  })

  test('a state stored without the prompt marker, and the user\'s own prompt submitted by a hook beneath during the stop: no ping', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, stateSeed: { dispatches: 0 }, beneath: typing($) })
    expect(await $.classic.Stop(QUIET_STOP)).toEqual({})
    expect(seen.conversation).toMatchObject({ nudged: false, wake: null, prompts: 1 })
  })

  test('a hook beneath that holds its answer holds the stop\'s review too: none is dispatched until it answers', ON, async ($, on) => {
    const answer = gate()
    const reached = gate()
    const seen = engine(on, {
      beneath: async () => {
        reached.open()
        await answer.until
        return {}
      },
    })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'working')
    const stopping = $.classic.Stop(QUIET_STOP)
    await reached.until
    await drained()
    expect(seen.spawns).toEqual([])
    answer.open()
    await stopping
    expect(seen.spawns.length).toBe(1)
  })

  test('a block from beneath is returned unchanged: no ping, no guard, and the review is dispatched as before', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, beneath: () => ({ block: 'keep going' }) })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({ block: 'keep going' })
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(seen.conversation.nudged).toBe(false)
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain(NOTHING_WAKES)
  })

  test('a session stop from beneath, with no block, is returned unchanged: no ping, no guard, and the review is dispatched as before', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, beneath: () => ({ preventContinuation: true, stopReason: 'done for the day' }) })
    await $.prompt.submit(COMPOSER('fix the parser'))
    expect(await stopped($)).toEqual({ preventContinuation: true, stopReason: 'done for the day' })
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(seen.conversation.nudged).toBe(false)
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain(NOTHING_WAKES)
  })

  // The test engine allows one hook under the plugin's `classic.Stop` and skips it when it throws, so nothing is left to answer and `next(e)` rejects.
  test('a hook beneath that throws, with nothing else beneath to answer, leaves next(e) rejecting: the stop adds no ping, still stores and dispatches, and the rejection reaches the caller', ON, async ($, on) => {
    const seen = engine(on, {
      human: { todo: OPEN },
      beneath: () => {
        throw new Error('beneath failed')
      },
    })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'working')
    let caught: unknown
    try {
      await $.classic.Stop(QUIET_STOP)
    } catch (err) {
      caught = err
    }
    expect(String(caught)).toContain('no implementation for classic.Stop')
    expect(listsRead(seen)).toEqual(BOTH_LISTS)
    expect(seen.conversation).toMatchObject({ nudged: false, lastMessage: 'Done.' })
    expect(seen.spawns.length).toBe(1)
  })

  // The same rejection, staged on a hand-made `$` and `next` with the Stop hook taken from the registry, so the error that reaches the caller is the one `next(e)` rejected with.
  test('when the hooks beneath reject, the stop adds no ping, stores and dispatches as it would with none, and the rejection reaches the caller', async () => {
    const hooks: Record<string, any> = {}
    register.register(((name: string, ...rest: unknown[]) => {
      hooks[name] = rest[rest.length - 1]
    }) as any, {})
    const logs: string[] = []
    const reads: string[] = []
    const dispatched = { at: 0 }
    let stored: any
    let version = 0
    const $ = {
      state: {
        get: async (ref: { plugin: string; key: string }) => {
          reads.push(`${ref.plugin}.${ref.key}`)
          return { value: stored, version }
        },
        set: async (_ref: unknown, value: unknown, options?: { ifVersion?: number }) => {
          if (options?.ifVersion !== undefined && options.ifVersion !== version) return { isSet: false, version }
          stored = value
          return { isSet: true, version: ++version }
        },
      },
      agent: { list: async () => [] },
      session: { id: async () => 's1' },
      // The dispatch's clock call, made once it has read the session id: reaching it is the dispatch beginning, and it fails there.
      clock: {
        now: async () => {
          dispatched.at++
          throw new Error('the dispatch began')
        },
        after: () => ({ cancel: () => undefined }),
      },
      ui: { log: (text: string) => void logs.push(text) },
    } as any
    const rejection = new Error('a hook beneath rejected')
    let caught: unknown
    try {
      await hooks['classic.Stop']($, QUIET_STOP, () => Promise.reject(rejection))
    } catch (err) {
      caught = err
    }
    expect(caught).toBe(rejection)
    expect(stored).toMatchObject({ lastMessage: 'Done.', transcript: '/tmp/w.jsonl', nudged: false, wake: { tasks: [], crons: 0 }, record: { blocks: [] } })
    expect(dispatched.at).toBe(1)
    expect(logs.filter(line => line.includes('review dispatch failed')).length).toBe(1)
    expect(reads.filter(read => read.startsWith('human-plugin'))).toEqual([])
  })

  test('a write of the ping that throws gives no ping, sets no guard and records nothing, and the next qualifying stop pings', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await step($, 'working')
    const before = seen.conversation.record.blocks
    seen.stateWritesFailAt = seen.stateWriteAttempts + 1
    expect(await $.classic.Stop(QUIET_STOP)).toEqual({})
    expect(seen.conversation.nudged).toBe(false)
    expect(seen.conversation.record.blocks).toEqual(before)
    expect(debugLines(seen, 'pinged the worker')).toEqual([])
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
  })

  // The ping's write is held while the state moves under it: the held write misses, and its change runs again on the state it finds.
  const heldStop = (on: any) => {
    const armed = { on: false }
    const landed = gate()
    const reached = gate()
    const seen = engine(on, { human: { todo: OPEN }, holdWrite: { when: () => armed.on, until: landed.until, reached: reached.open } })
    return {
      seen,
      stop: async ($: any, between: () => Promise<unknown>) => {
        await $.prompt.submit(COMPOSER('fix the parser'))
        await step($, 'working')
        armed.on = true
        const stopping = $.classic.Stop(QUIET_STOP)
        await reached.until
        await between()
        landed.open()
        return stopping
      },
    }
  }

  test('the auditor turned off between the decision and the write: no ping, no guard, no entry', ON, async ($, on) => {
    const run = heldStop(on)
    expect(await run.stop($, () => switchOff($))).toEqual({})
    expect(run.seen.conversation).toMatchObject({ off: true, nudged: false })
    expect(run.seen.conversation.record.blocks.join('')).not.toContain('PROMPT (plugin)')
  })

  test('the epoch moved between the decision and the write, by a toggle off and on: no ping, no guard, no entry', ON, async ($, on) => {
    const run = heldStop(on)
    expect(
      await run.stop($, async () => {
        await switchOff($)
        await switchOn($)
      }),
    ).toEqual({})
    expect(run.seen.conversation).toMatchObject({ off: false, nudged: false })
    expect(run.seen.conversation.record.blocks.join('')).not.toContain('PROMPT (plugin)')
  })

  test('the prompt marker moved between the decision and the write, by the user\'s own prompt: no ping, no guard, no entry of the ping\'s, and no wake line', ON, async ($, on) => {
    const run = heldStop(on)
    expect(await run.stop($, () => $.prompt.submit(COMPOSER('and the config too')))).toEqual({})
    expect(run.seen.conversation).toMatchObject({ nudged: false, prompts: 2 })
    expect(run.seen.spawns.length).toBe(1)
    expect(run.seen.spawns[0].prompt).not.toContain('wake the worker')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix the parser', 'ASSISTANT: working', 'USER: and the config too'))
  })

  // A stall note of a review dispatched since the user's last prompt, admitted while the ping's write is held, is the prompt's one nudge: the write is refused by its own name. With the note's send in flight its slot holds the nudge; once delivered the stall guard is set, and the stall fact the write lands on names a nudge already out, which the write's own check of the nudge is to refuse by its own name too.
  for (const [what, delivered] of [
    ['admitted with its send in flight', false],
    ['delivered', true],
  ] as const) {
    test(`a stall note ${what} between the decision and the write: no ping, and the Stop's record holds write refused: nudge committed`, ON, async ($, on) => {
      const sending = gate()
      const sendReached = gate()
      const armed = { on: false }
      const landed = gate()
      const writeReached = gate()
      const seen = engine(on, { ...(delivered ? {} : { noteHold: { until: sending.until, reached: sendReached.open } }), holdWrite: { when: () => armed.on, until: landed.until, reached: writeReached.open } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(QUIET_STOP)
      await mainTurnEnd($)
      seen.human.todo = OPEN
      await step($, 'working')
      armed.on = true
      const stopping = $.classic.Stop(QUIET_STOP)
      await writeReached.until
      const note = noteSent($, STALL_NOTE)
      if (delivered) expect(await note).toEqual({ isDelivered: true })
      else await sendReached.until
      expect(seen.conversation.nudged).toBe(delivered)
      landed.open()
      expect(await stopping).toEqual({})
      expect(seen.conversation.lastStop).toMatchObject({ verdict: 'write refused: nudge committed', todo: { queued: 1, inFlight: 1 } })
      expect(seen.conversation.record.blocks.join('')).not.toContain('PROMPT (plugin)')
      sending.open()
      expect(await note).toEqual({ isDelivered: true })
      expect(toMain(seen)).toEqual([FRAMED(1, STALL_NOTE)])
    })
  }

  test('a stall note from a review already open when the ping goes out is refused at the gate, with the reason telling the reviewer a nudge went out', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    seen.human.todo = OPEN
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain(NUDGE_SENT)
    expect(toMain(seen)).toEqual([])
    expect(seen.conversation.review.note).toBeUndefined()
    expect(debugLines(seen, `a reviewer send (review 1) was refused: ${NUDGE_SENT}`).length).toBe(1)
  })

  test('a stall note a reviewer writes as its answer, whose follow-up is refused after an Esc, is not held once a ping went out: the review settles quiet, and the debug log gives the reason', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    seen.human.todo = OPEN
    await stopped($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, STALL_NOTE)))
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
    expect(debugLines(seen, 'its note was not held').length).toBe(1)
    expect(debugLines(seen, NUDGE_SENT).length).toBe(1)
  })

  test('a pinging stop stores the last message and the transcript path, and leaves one record entry, the ping as a plugin\'s prompt; the review of the turn it continues covers that entry and the reply', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await stopped($)
    expect(seen.conversation).toMatchObject({ lastMessage: 'Done.', transcript: '/tmp/w.jsonl' })
    expect(seen.conversation.record.blocks).toEqual(['[1] USER: fix the parser\n\n', '[2] ASSISTANT: working\n\n', `[3] PROMPT (plugin): ${PINGED}\n\n`])
    expect(seen.spawns).toEqual([])
    await continued($)
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain('Review 1. Its record holds entries 1-4,')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix the parser', 'ASSISTANT: working', `PROMPT (plugin): ${PINGED}`, 'ASSISTANT: carrying on'))
  })

  test('in a turn a reviewer\'s task notification started, the ping\'s entry is the turn\'s first and its start reads other, and the turn\'s end dispatches a review covering the reply', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN } })
    await $.prompt.submit(NOTICE('Agent "auditor review" finished'))
    expect(seen.conversation.turnStart).toBe('notice')
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    expect(seen.conversation.turnStart).toBe('other')
    expect(seen.conversation.record.blocks).toEqual([`[1] PROMPT (plugin): ${PINGED}\n\n`])
    expect(seen.spawns).toEqual([])
    await continued($)
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(1)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, `PROMPT (plugin): ${PINGED}`, 'ASSISTANT: carrying on'))
  })

  // A conversation stored with a failed review standing and one entry waiting, the latest failure at the clock's time 900, as it stands while the worker was busy when the review failed.
  const FAILED = { record: { blocks: ['[1] USER: fix the parser\n\n'] }, dispatches: 1, failing: 'engine error', failingSince: 800, failedAt: 900 }

  test('with a first failure standing, the end of a notice turn that was pinged dispatches its retry, to a fresh reviewer, and the entries go with it', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, stateSeed: { ...FAILED, failures: 1 } })
    await $.prompt.submit(NOTICE('Agent "auditor review" failed: 429'))
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    await continued($)
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.review).toMatchObject({ number: 2, record: ['[1] USER: fix the parser\n\n', `[2] PROMPT (plugin): ${PINGED}\n\n`, '[3] ASSISTANT: carrying on\n\n'] })
  })

  test('with a failed review waiting out its backoff, the end of a notice turn that was pinged dispatches none, and the entries stay in the record', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, stateSeed: { ...FAILED, failures: 2 } })
    await $.prompt.submit(NOTICE('Agent "auditor review" failed: 429'))
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    await continued($)
    await mainTurnEnd($)
    expect({ spawns: seen.spawns.length, sends: seen.sends.length }).toEqual({ spawns: 0, sends: 0 })
    expect(seen.conversation.record.blocks.slice(-2)).toEqual([`[2] PROMPT (plugin): ${PINGED}\n\n`, '[3] ASSISTANT: carrying on\n\n'])
  })

  test('with a failed review whose wait has passed, the end of a notice turn that was pinged dispatches its retry', ON, async ($, on) => {
    const seen = engine(on, { human: { todo: OPEN }, stateSeed: { ...FAILED, failures: 2 } })
    seen.clock = 900 + 10 * 60_000
    await $.prompt.submit(NOTICE('Agent "auditor review" failed: 429'))
    expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
    await continued($)
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.review).toMatchObject({ number: 2 })
  })

  // The Stops the ping's guards judge, run with the log option on and off: what the worker does and the engine it runs in, what the Stop answers, whether every guard before the lists passes (`passes`), the debug lines about the lists it writes, and the verdict the Stop's record holds with the log option on (`verdict`; none where no log carries it).
  type GuardCase = { why: string; opts?: ($: any) => Opts; act: ($: any, seen: ReturnType<typeof engine>) => Promise<unknown>; result: unknown; passes: boolean; verdict?: string; lines?: string[]; off?: boolean }
  const PINGS = { additionalContext: [PINGED] }
  const submitted = ($: any) => $.prompt.submit(COMPOSER('fix the parser'))
  // A Stop after the user's prompt, with `input` as the Stop's own facts.
  const afterPrompt = (input: Record<string, unknown> = QUIET_STOP) => async ($: any) => {
    await submitted($)
    return stopped($, input)
  }
  // The Stop of a turn whose last tool call is `call`.
  const afterCall = (call: Record<string, unknown>) => async ($: any) => {
    await submitted($)
    await $.tool.call(call as any)
    return stopped($)
  }
  const GUARDS: GuardCase[] = [
    { why: 'every guard passes: the worker is pinged', act: afterPrompt(), result: PINGS, passes: true, verdict: 'pinged' },
    { why: 'a stop that follows a continuation', act: afterPrompt({ ...QUIET_STOP, stop_hook_active: true }), result: {}, passes: false, verdict: 'continuation' },
    { why: 'a stop whose last tool call asked the user', act: afterCall({ tool: 'AskUserQuestion', questions: [] }), result: {}, passes: false, verdict: 'stall fact withheld: asked the user' },
    { why: 'a stop whose main loop sent a broadcast', act: afterCall({ tool: 'SendMessage', to: '*', message: 'Stop for the day.' }), result: {}, passes: false, verdict: 'stall fact withheld: broadcast' },
    { why: 'a background task in flight', act: afterPrompt({ ...stop, background_tasks: [SHELL], session_crons: [] }), result: {}, passes: false, verdict: 'something in flight' },
    { why: 'a scheduled wake-up in flight', act: afterPrompt({ ...stop, background_tasks: [], session_crons: [CRON] }), result: {}, passes: false, verdict: 'something in flight' },
    { why: 'a working agent', opts: () => ({ agents: [WORKING_SUB] }), act: afterPrompt(), result: {}, passes: false, verdict: 'something in flight' },
    { why: 'a stop that omits its task list', act: afterPrompt({ ...stop, session_crons: [] }), result: {}, passes: false, verdict: 'stall fact withheld: task lists omitted' },
    { why: 'a stop whose agent list cannot be read', opts: () => ({ listFails: true }), act: afterPrompt(), result: {}, passes: false, verdict: 'stall fact withheld: agent list unread' },
    { why: 'a block from the hooks beneath', opts: () => ({ beneath: () => ({ block: 'keep going' }) }), act: afterPrompt(), result: { block: 'keep going' }, passes: false, verdict: 'beneath blocked' },
    { why: 'a stop of the session by the hooks beneath', opts: () => ({ beneath: () => ({ preventContinuation: true }) }), act: afterPrompt(), result: { preventContinuation: true }, passes: false, verdict: 'beneath stopped' },
    {
      why: 'hooks beneath that reject',
      opts: () => ({
        beneath: () => {
          throw new Error('beneath failed')
        },
      }),
      act: async $ => {
        await submitted($)
        return stopped($).catch(() => 'rejected')
      },
      result: 'rejected',
      passes: false,
      verdict: 'beneath rejected',
    },
    // The guards before the lists judge what the Stop's start showed, since the engine answers every `get` of one dispatch from one moment: a prompt a hook beneath lets in is not seen there, and the lists are read as at any Stop that may ping. The ping's write lands on the state as it stands and refuses it with a verdict no log carries, and that prompt keeps the Stop from being the worker's latest event, so its record is not stored either.
    { why: 'the user\'s own prompt arriving while the hooks beneath run', opts: $ => ({ beneath: typing($) }), act: afterPrompt(), result: {}, passes: true },
    // The same moment shows the Stop's guards no question put to the user while the hooks beneath run, but the ping's write lands on the state as it stands and refuses it, as it does a message that wakes an agent.
    {
      why: 'a question put to the user while the hooks beneath run',
      opts: $ => ({
        beneath: async () => {
          await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
          return {}
        },
      }),
      act: afterPrompt(),
      result: {},
      passes: true,
      verdict: 'stall fact withheld: asked the user',
    },
    {
      why: 'a prompt count that cannot be read',
      act: async ($, seen) => {
        await submitted($)
        await step($, 'working')
        seen.conversationReadFailsAt = seen.conversationReads + 1
        return $.classic.Stop(QUIET_STOP)
      },
      result: {},
      passes: false,
    },
    { why: 'the prompt\'s one nudge already out', opts: () => ({ stateSeed: { dispatches: 0, nudged: true } }), act: ($: any) => $.classic.Stop(QUIET_STOP), result: {}, passes: false, verdict: 'stall fact withheld: nudge already out' },
    { why: 'a TODO list with no entry', opts: () => ({ human: { todo: [] } }), act: afterPrompt(), result: {}, passes: true, verdict: 'no TODO entry open', lines: [] },
    { why: 'a TODO list of a shape not known', opts: () => ({ human: { todo: 'oops' } }), act: afterPrompt(), result: {}, passes: true, verdict: 'list shape unknown: TODO list', lines: [UNKNOWN_TODO] },
    { why: 'an open blocking item', opts: () => ({ human: { todo: OPEN, list: listing(item()) } }), act: afterPrompt(), result: {}, passes: true, verdict: 'withheld: open blocking item', lines: [BLOCKING] },
    { why: 'a human list that cannot be read', opts: () => ({ humanReadFails: 'list' }), act: afterPrompt(), result: {}, passes: true, verdict: 'list read failed: human list', lines: [] },
    { why: 'a TODO list that cannot be read', opts: () => ({ humanReadFails: 'todo' }), act: afterPrompt(), result: {}, passes: true, verdict: 'list read failed: TODO list', lines: [] },
    { why: 'a human list of a shape not known', opts: () => ({ human: { todo: OPEN, list: 'oops' } }), act: afterPrompt(), result: {}, passes: true, verdict: 'list shape unknown: human list', lines: [UNKNOWN_LIST] },
    { why: 'a stop that follows a continuation, with lists of a shape not known', opts: () => ({ human: { todo: 'oops', list: 'oops' } }), act: afterPrompt({ ...QUIET_STOP, stop_hook_active: true }), result: {}, passes: false, verdict: 'continuation', lines: [] },
    {
      why: 'the auditor off',
      act: async $ => {
        await switchOff($)
        return afterPrompt()($)
      },
      result: {},
      passes: false,
      off: true,
    },
  ]
  for (const [variant, options, reads, recorded] of [
    ['with the log option on', ON, (c: GuardCase) => (c.off === true ? 0 : 2), (c: GuardCase) => c.verdict],
    ['with the log option off', { options: { log: false } }, (c: GuardCase) => (c.passes ? 2 : 0), () => undefined],
  ] as const) {
    for (const c of GUARDS) {
      test(`${variant}, ${c.why}: the ping goes out on the same stops, the lists are read ${reads(c) === 0 ? 'by none' : 'by both reads'}, and the Stop's record holds ${recorded(c) ?? 'no verdict'}`, options, async ($, on) => {
        const seen = engine(on, { human: { todo: OPEN }, ...c.opts?.($) })
        expect(await c.act($, seen)).toEqual(c.result)
        expect(listsRead(seen)).toEqual(reads(c) === 0 ? [] : BOTH_LISTS)
        expect(debugLines(seen, 'pinged the worker').length).toBe(c.result === PINGS ? 1 : 0)
        if (c.lines !== undefined) expect(debugLines(seen, 'no ping: human-plugin')).toEqual(c.lines)
        expect(seen.conversation.lastStop?.verdict).toBe(recorded(c))
      })
    }
  }
})

describe('the entries tool', () => {
  const EDIT = 'TOOL Edit(file_path="p.ts" {}) -> ran Edit'
  const bytes = (text: string) => new TextEncoder().encode(text).length

  // Every page of a list, in order: each page's next-page line names the next page's from, and the last page names none. Bounded: a walk longer than the entries, or a next page that does not advance, fails here instead of hanging.
  const everyPage = async ($: any, which: 'record' | 'live', entries: number): Promise<string[]> => {
    const pages: string[] = []
    let from = 1
    while (from > 0) {
      expect(pages.length).toBeLessThan(entries)
      const text: string = await entriesOf($, { which, from })
      pages.push(text)
      const next = /next page: from=(\d+)/.exec(text)
      const following = next === null ? 0 : Number(next[1])
      expect(following === 0 || following > from).toBe(true)
      from = following
    }
    return pages
  }

  test('the entries tool is registered deferred, and the reviewer is given it, the transcript tool and the memory tool beside Read, Glob, Grep and SendMessage', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registeredTools).toMatchObject([{ name: 'entries', isDeferred: true, inputSchema: { required: ['which'] } }, { name: 'transcript', isDeferred: true }, { name: 'memory', isDeferred: true }])
    expect(seen.registered[0].tools).toEqual(['Read', 'Glob', 'Grep', 'SendMessage', ENTRIES, TRANSCRIPT, MEMORY])
  })

  test('the registered input schema pins which to record or live, and from to a whole number from 1', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registeredTools[0].inputSchema.properties.which.enum).toEqual(['record', 'live'])
    expect(seen.registeredTools[0].inputSchema.properties.from).toMatchObject({ type: 'integer', minimum: 1 })
  })

  test('the live entries hold every entry the worker recorded after the dispatch, up to the call, and none of the record\'s', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, EDIT))
    await step($, 'more')
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, EDIT, 'ASSISTANT: more'))
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix'))
  })

  // 'é' is two bytes in UTF-8: a 7,000-character entry is 14,000 bytes, so two of them overflow a 16,000-byte page, though their 14,000 characters would fit one.
  test('a record past one page splits by bytes: every entry in exactly one page, each page names the next, and the last names none', ON, async ($, on) => {
    engine(on)
    const TEXT = 'é'.repeat(7000)
    await $.prompt.submit(COMPOSER(TEXT))
    await $.prompt.submit(COMPOSER(TEXT))
    await $.classic.Stop(stop)
    const pages = await everyPage($, 'record', 2)
    expect(pages).toEqual([
      `Record of auditor review 1: entries 1-1 of 2\nnext page: from=2\n\n[1] USER: ${TEXT}\n\n`,
      `Record of auditor review 1: entries 2-2 of 2\n\n[2] USER: ${TEXT}\n\n`,
    ])
    expect(pages.every(page => bytes(page) <= 16000)).toBe(true)
  })

  test('an entry over a page alone is clipped to fit a page and marked, with nothing after it', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('é'.repeat(10000)))
    await $.classic.Stop(stop)
    const pages = await everyPage($, 'record', 1)
    expect(pages.length).toBe(1)
    expect(bytes(pages[0] ?? '')).toBeLessThanOrEqual(16000)
    expect(pages[0]).toMatch(/ …\+\d+ characters\n\n$/)
  })

  // A review's record is at most 40,000 bytes, too little for twelve entries that fill a page each; the live entries have no such bound, so twelve one-entry pages are walked there.
  test('twelve one-entry pages of live entries are walked in order, each numbered as recorded, and the walk ends', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    for (let i = 0; i < 12; i++) await $.prompt.submit(COMPOSER('é'.repeat(7000) + i))
    const pages = await everyPage($, 'live', 12)
    expect(pages.map(p => Number(/entries (\d+)-/.exec(p)?.[1]))).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
    expect(pages.every(page => /^Live entries recorded after auditor review 1 was dispatched: entries (\d+)-\1 of 13\n/.test(page))).toBe(true)
  })

  test('a from past the last entry says there are none, and a which that is neither record nor live is refused', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('one'))
    await $.prompt.submit(COMPOSER('two'))
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record', from: 3 })).toBe('Record of auditor review 1 holds entries 1-2; there are none from entry 3 on.')
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
    expect(await entriesOf($, { which: 'both' } as any)).toBe('which must be record or live')
    expect(await entriesOf($, { which: ['record'] } as any)).toBe('which must be record or live')
  })

  test('a from past the last live entry answers with the entries the list holds, which is how the reviewer finds the newest page', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop(stop)
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await step($, 'more')
    expect(await entriesOf($, { which: 'live', from: 1000000 })).toBe('Live entries recorded after auditor review 1 was dispatched holds entries 2-3; there are none from entry 1000000 on.')
  })

  test('a call with no agent id, or from an agent that is not a reviewer, is refused with the reason', ON, async ($, on) => {
    engine(on)
    await workerTurn($)
    expect(await $.tool.call({ tool: ENTRIES, which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(await $.tool.call({ tool: ENTRIES, which: 'record', agentId: 'sub1' })).toMatchObject({ deny: REFUSED })
  })

  test('a refused worker call is recorded once, as an error carrying the refusal', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('one'))
    await $.classic.Stop(stop)
    expect(await $.tool.call({ tool: ENTRIES, which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, `TOOL ${ENTRIES}({"which":"record"}) -> ERROR ${REFUSED}`))
  })

  test('a reviewer whose id is not yet stored is served, found in the agent list as this plugin\'s spawn, and its own calls are not recorded', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, EDIT))
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, EDIT))
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: fix'))
    held.land()
    await stopping
  })

  test('a reviewer whose id is not yet stored is not recorded when its first call is not the entries tool', ON, async ($, on) => {
    const held = heldSpawn()
    engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    await $.tool.call({ tool: 'Read', file_path: 'a.ts', agentId: 'ag1' } as any)
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    expect(await entriesOf($, { which: 'live' })).toBe(LIVE_FROM(1, 2, EDIT))
    held.land()
    await stopping
  })

  // A spawn this plugin made is a reviewer whatever it is called, and one it did not make is not, under the same name: a name drawn for an earlier reviewer, a rename the engine made, the one a reviewer spawned before the names were drawn carried, one no conversation ever held, or none.
  for (const name of ['auditor-sam', 'auditor-sam-2', 'auditor-reviewer', 'auditor-never-drawn', undefined]) {
    test(`a caller the agent list names as this plugin's spawn under ${name === undefined ? 'no name' : name} is adopted under that name, and another agent under it is refused`, ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name, type: 'auditor:reviewer', spawnedBy: 'auditor' }, { id: 'wk1', name, type: 'auditor:reviewer' }] })
      await $.prompt.submit(COMPOSER('fix'))
      const stopping = $.classic.Stop(stop)
      await held.reached
      expect(await $.tool.call({ tool: ENTRIES, agentId: 'wk1', which: 'record' })).toMatchObject({ deny: REFUSED })
      expect(seen.conversation.reviewer).toBeUndefined()
      expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(1, 'USER: fix'))
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      expect(seen.conversation.reviewerNames).toEqual(name === undefined ? [drawnName()] : [drawnName(), name])
      held.land()
      await stopping
    })
  }

  test('a caller the agent list names otherwise, or does not name, is refused and adopts no reviewer', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'sub9', name: 'helper' }, { id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'sub9', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'zz', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(1, 'USER: fix'))
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    held.land()
    await stopping
  })

  test('a worker subagent of another type under a reviewer\'s name is refused before any reviewer is stored, adopts no reviewer, and its call is recorded', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'sub9', name: 'auditor-reviewer', type: 'general-purpose' }, { id: 'ag1', name: 'auditor-reviewer-2', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'sub9', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerIds).not.toContain('sub9')
    expect(await entriesOf($, { which: 'live' }, 'ag1')).toBe(LIVE_FROM(1, 2, `TOOL [agent sub9 (general-purpose, auditor-reviewer)] ${ENTRIES}({"which":"record"}) -> ERROR ${REFUSED}`))
    held.land()
    await stopping
  })

  test('a worker\'s own agent of the reviewer type under a reviewer\'s name is refused before any reviewer is stored, and adopts no reviewer', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'wk9', name: 'auditor-reviewer', type: 'auditor:reviewer' }, { id: 'ag1', name: 'auditor-reviewer-2', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'wk9', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerIds).not.toContain('wk9')
    held.land()
    await stopping
  })

  test('a second agent under a reviewer\'s spawn name does not displace the stored reviewer id', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }, { id: 'ag9', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop(stop)
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag9', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', model: 'm' })
  })

  test('a failed agent list refuses the reviewer call with the reason, and logs the failure', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, listFails: true, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    const before = debugLines(seen, 'agent list failed').length
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(debugLines(seen, 'agent list failed').length).toBeGreaterThan(before)
    expect(seen.toasts).toEqual([])
    expect(seen.conversation.reviewer).toBeUndefined()
    held.land()
    await stopping
  })

  test('an invalid from is refused, not served: zero, a negative number, a fraction, a string and a boolean', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('one'))
    await $.prompt.submit(COMPOSER('two'))
    await $.classic.Stop(stop)
    for (const from of [0, -1, 1.5, '1', true] as any[]) expect(await entriesOf($, { which: 'record', from })).toBe('from must be a whole entry number, 1 or more')
  })

  test('with no open review, the tool says so for both lists', ON, async ($, on) => {
    engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(await entriesOf($, { which: 'record' })).toBe(NO_REVIEW)
    expect(await entriesOf($, { which: 'live' })).toBe(NO_REVIEW)
  })

  test('a reviewer\'s own calls are answered and never recorded', ON, async ($, on) => {
    engine(on)
    await workerTurn($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(await entriesOf($, { which: 'record' })).toBe(NO_REVIEW)
    await workerTurn($, 'Second.')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(2, 'ASSISTANT: working'))
  })

  test('entries recorded after a review settles open the next review\'s record, and the settled review\'s list is no longer served', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop(stop)
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(await entriesOf($, { which: 'live' })).toBe(NO_REVIEW)
    await step($, 'after')
    await $.classic.Stop(stop)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_FROM(2, 2, EDIT, 'ASSISTANT: after'))
  })

  test('the brief names the entries tool, the review and its entry count, and no file path', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await step($, 'ok')
    await $.classic.Stop(stop)
    const prompt = seen.spawns[0].prompt as string
    expect(prompt).toContain('Review 1. Its record holds entries 1-2,')
    expect(prompt).toContain(`${ENTRIES} tool, which: 'record'`)
    expect(prompt).toContain(`which: 'live'`)
    expect(prompt).not.toContain('/record/')
    expect(prompt).not.toContain('/live/')
    expect(prompt).not.toContain('.txt')
  })

  test('no record or live file is ever written, and the review log counts the record\'s entries', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await step($, 'ok')
    await $.classic.Stop(stop)
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(entryWrites(seen)).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', record_entries: 2 })
    expect(Object.keys(logOf(seen, LOG_1))).not.toContain('record_files')
  })
})

// The helpers of the slice tests below.
const sliceBytes = (text: string) => new TextEncoder().encode(text).length
// The text of a user prompt whose entry, its number, its label and its blank line included, is exactly `size` bytes.
const promptOf = (n: number, size: number): string => 'x'.repeat(size - sliceBytes(`[${n}] USER: `) - 2)
// `count` user prompts recorded one after another, as entries `from` on, each `size` bytes.
const recordPrompts = async ($: any, from: number, count: number, size: number) => {
  for (let n = from; n < from + count; n++) await $.prompt.submit(COMPOSER(promptOf(n, size)))
}
// The record a state stored before an entry was cut to a page's room holds, which an entry recorded now cannot: user prompts of these sizes in bytes, entries 1 on, each its block's size, and no review open.
const storedPrompts = (...sizes: number[]) => ({ record: { blocks: sizes.map((size, i) => `[${i + 1}] USER: ${promptOf(i + 1, size)}\n\n`) } })
// The first and last entry a brief says its record holds.
const holds = (brief: string): number[] => (/Its record holds entries (\d+)-(\d+)/.exec(brief)?.slice(1) ?? []).map(Number)

describe('an entry is cut to a page\'s room where it is recorded', () => {
  const HUGE = 'x'.repeat(1_000_000)

  test('a prompt of 1,000,000 characters is stored as one block ending in the cut mark, which the entries tool serves unchanged in the record list', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER(HUGE))
    expect(seen.conversation.record.blocks.length).toBe(1)
    const block: string = seen.conversation.record.blocks[0]
    expect(sliceBytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(/^\[1\] USER: x+ …\+\d+ characters\n\n$/.test(block)).toBe(true)
    await $.classic.Stop(stop)
    expect((await entriesOf($, { which: 'record' })) === `Record of auditor review 1: entries 1-1 of 1\n\n${block}`).toBe(true)
  })

  test('the same prompt recorded after a dispatch is served unchanged in the live list, marked after dispatch', ON, async ($, on) => {
    const seen = engine(on)
    // 48,000 bytes: review 1 takes entries 1-3, and entry 4 is its backlog.
    await recordPrompts($, 1, 4, 12_000)
    await $.classic.Stop(stop)
    await $.prompt.submit(COMPOSER(HUGE))
    const block: string = seen.conversation.record.blocks.at(-1)
    expect(sliceBytes(block)).toBeLessThanOrEqual(ENTRY_BYTES)
    expect(/^\[5\] USER: x+ …\+\d+ characters\n\n$/.test(block)).toBe(true)
    expect((await entriesOf($, { which: 'live', from: 5 })) === `Backlog and live entries of auditor review 1: entries 5-5 of 5\n\n${block.replace('[5] ', '[5 after dispatch] ')}`).toBe(true)
  })
})

describe('the brief of a review whose slice holds a mark', () => {
  const MARK = markBlock({ first: 3, last: 4757, entries: 4755, users: 12, ships: 3, gaps: 40, subagents: 2100 })
  const seeded = (blocks: string[]) => ({ dispatches: 56, reviewerIds: [], record: { blocks }, lastMessage: 'Done.' })

  test('has a line of its own that names the range dropped, how many entries it was and the transcript tool, and its record opens at the mark', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: seeded([MARK, '[4758] USER: fix the parser\n\n', '[4759] ASSISTANT: ok\n\n']) })
    await $.classic.Stop(stop)
    const brief: string = seen.spawns[0].prompt
    const lines = brief.split('\n').filter(line => line.includes('3-4757'))
    expect(brief).toContain('Review 57. Its record holds entries 4757-4759, everything recorded that no earlier review covered.')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('4755')
    expect(lines[0]).toContain(TRANSCRIPT)
    expect(await entriesOf($, { which: 'record' })).toBe(`Record of auditor review 57: entries 4757-4759 of 4759\n\n${MARK}[4758] USER: fix the parser\n\n[4759] ASSISTANT: ok\n\n`)
  })

  test('a brief whose slice holds no mark has no such line', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: seeded(['[1] USER: fix the parser\n\n', '[2] USER: DROPPED entries 1-1, 1 in all\n\n']) })
    await $.classic.Stop(stop)
    expect(seen.spawns[0].prompt).not.toContain('dropped from the record')
  })
})

describe('the worker\'s last message is kept to its last 20,000 code points where it is stored', () => {
  // 1,500,000 code points, the last 100 of them the ones to find again.
  const MESSAGE = `${'h'.repeat(1_499_900)}${'t'.repeat(100)}`
  // What is kept: its last 19,972 code points behind a 28-code-point mark, whose count, 1,480,028, has seven digits.
  const KEPT = `…+1480028 characters before ${MESSAGE.slice(-19_972)}`

  test('a Stop stores its last 20,000 code points, the cut mark at their head and counted among them', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop({ ...stop, last_assistant_message: MESSAGE })
    expect(Array.from(seen.conversation.lastMessage).length).toBe(20_000)
    expect(seen.conversation.lastMessage === KEPT).toBe(true)
  })

  test('a turn end that carries the same message stores the same', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.turn.complete({ answer: MESSAGE, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as any)
    expect(Array.from(seen.conversation.lastMessage).length).toBe(20_000)
    expect(seen.conversation.lastMessage === KEPT).toBe(true)
  })

  test('a Stop that carries the stored value stores it unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop({ ...stop, last_assistant_message: KEPT })
    expect(seen.conversation.lastMessage === KEPT).toBe(true)
  })

  test('a message of exactly 20,000 code points is stored as it is, at a Stop and at a turn end', ON, async ($, on) => {
    const seen = engine(on)
    const whole = `${'a'.repeat(19_990)}${'z'.repeat(10)}`
    const other = `b${'a'.repeat(19_989)}${'z'.repeat(10)}`
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop({ ...stop, last_assistant_message: whole })
    expect(seen.conversation.lastMessage === whole).toBe(true)
    await $.turn.complete({ answer: other, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as any)
    expect(seen.conversation.lastMessage === other).toBe(true)
  })

  test('the review its Stop dispatches is briefed with the kept message: at most 34,000 code points, where its slice ships nothing', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop({ ...stop, last_assistant_message: MESSAGE })
    expect(seen.spawns.length).toBe(1)
    const brief: string = seen.spawns[0].prompt
    expect(brief.endsWith(`Worker last message:\n${KEPT}`)).toBe(true)
    expect(Array.from(brief).length).toBeLessThanOrEqual(34_000)
  })

  test('under an engine that refuses a state over 4,194,304 characters, the write that adds the brief to both lists lands, and the plugin\'s own spawn call stays out of the record', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop({ ...stop, last_assistant_message: MESSAGE })
    expect(refusedForSize(seen)).toEqual([])
    expect(seen.spawns.length).toBe(1)
    const spawn = seen.spawns[0]
    expect(seen.conversation.briefsInFlight.length === 1 && seen.conversation.briefsInFlight[0] === spawn.prompt).toBe(true)
    await $.tool.call({ tool: 'Agent', prompt: spawn.prompt, description: spawn.description, subagent_type: spawn.subagentType, name: spawn.name } as any)
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
  })
})

describe('a conversation the code before the record was budgeted stored up to the engine\'s limit', () => {
  const STORED = 4_190_000
  const call = (n: number, text: string): string => `[${n}] TOOL Bash({"command":"npm test"}) -> ${text}\n\n`
  // The state as it stood after review A ended on a reviewer error and review B lapsed, both slices back in the record: every entry from the first in one record, `STORED` characters of state in all, the last block absorbing what the others leave.
  const stored = () => {
    const rest = { dispatches: 54, reviewerIds: [], failing: 'no finish', failures: 2, failingSince: 800, failedAt: 900, lastMessage: 'Done.' }
    const text = 'o'.repeat(1000)
    const sized = (blocks: string[]) => JSON.stringify({ ...rest, record: { blocks } }).length
    const perBlock = JSON.stringify(call(1234, text)).length + 1
    const entries = Math.floor((STORED - sized([])) / perBlock) - 1
    const blocks = Array.from({ length: entries }, (_, i) => call(i + 1, text))
    blocks[entries - 1] = call(entries, text + 'o'.repeat(STORED - sized(blocks)))
    return { state: { ...rest, record: { blocks } }, entries }
  }
  // Each call records a command and a result as long as an entry keeps them (300 and 500 characters), about 850 characters in all. The seeded state is 4,304 characters under the engine's limit, so eight calls take it over unless the record is held to its budget. The test engine copies the whole conversation, about a megabyte once the record is held, for every read and write of a call, so a call more than that only slows the test.
  const CALLS = 8
  const LONG_RESULT = 'r'.repeat(500)
  const recordCalls = async ($: any, count: number) => {
    for (let i = 0; i < count; i++) await $.tool.call(WORKER_CALL('Bash', { command: `ls ${i} ${'x'.repeat(400)}` }))
  }

  test('a write that takes the conversation over 4,194,304 characters is refused by the test engine in the engine\'s words, and the plugin logs the refusal where `refusedForSize` reads it', ON, async ($, on) => {
    // A field no budget of the record covers fills the state to just under the limit, so that the first entry recorded takes it over.
    const seen = engine(on, { stateSeed: { dispatches: 54, reviewerIds: [], lastMessage: 'Done.', padding: 'p'.repeat(4_194_200) } })
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    const lines = refusedForSize(seen)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.every(line => /\$\.state\.set: the value is \d+ characters, over the 4194304 limit/.test(line))).toBe(true)
  })

  test('the seeded state is 4,190,000 characters, and a worker call recorded into it leaves the record within the budget, that call\'s entry last, and nothing refused', ON, async ($, on) => {
    const { state, entries } = stored()
    expect(JSON.stringify(state).length).toBe(STORED)
    const seen = engine(on, { stateSeed: state })
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    const { blocks } = seen.conversation.record
    expect(refusedForSize(seen)).toEqual([])
    expect(JSON.stringify(seen.conversation.record).length).toBeLessThanOrEqual(1_000_000)
    expect(droppedOf(blocks[0])).toMatchObject({ first: 1 })
    expect(blocks.at(-1)).toBe(`[${entries + 1}] TOOL Bash({"command":"ls"}) -> ran Bash\n\n`)
  })

  test(`with ${CALLS} more calls recorded, each as long as an entry keeps it, and the next turn the user starts ended, the review it dispatches is briefed over a slice that opens with the mark, no write is refused, and the next review that completes clears the failure`, ON, async ($, on) => {
    const { state, entries } = stored()
    const seen = engine(on, { stateSeed: state, tools: { Bash: { text: LONG_RESULT } } })
    seen.clock = 900 + TEN_MINUTES
    await recordCalls($, CALLS)
    await $.prompt.submit(COMPOSER('go on'))
    await $.classic.Stop(stop)
    expect(refusedForSize(seen)).toEqual([])
    expect(seen.spawns.length).toBe(1)
    const brief: string = seen.spawns[0].prompt
    const dropped = droppedOf(seen.conversation.review.record[0])
    expect(dropped).toMatchObject({ first: 1, entries: dropped?.last })
    expect(brief).toContain('Review 55.')
    expect(brief.split('\n').filter(line => line.includes(`1-${dropped?.last}`) && line.includes('dropped from the record'))).toHaveLength(1)
    expect(seen.conversation.record.blocks.at(-1)).toBe(`[${entries + CALLS + 1}] USER: go on\n\n`)
    await mainTurnEnd($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(refusedForSize(seen)).toEqual([])
    expect(seen.conversation.failing).toBeUndefined()
    expect(logOf(seen, `${DIR}/0055.json`)).toMatchObject({ status: 'complete' })
  })
})

describe('a record is reviewed in slices of at most 40,000 bytes', () => {
  const STOPPED_TEAMMATE = 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.'
  const GIVEN_BACK = 'given back: the session was stopped'
  const EDIT = 'TOOL Edit(file_path="p.ts" {}) -> ran Edit'
  const numbersOf = (blocks: string[]): number[] => blocks.map(block => Number(/^\[(\d+)[ \]]/.exec(block)?.[1]))
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const compacting = (agentId: string) => ({ trigger: 'auto' as const, messages: [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }], agentId }) as any
  // Review 2 open on entries 41-80, with entries 81-120 waiting: 120 entries of exactly 1,000 bytes, review 1 having taken the first 40.
  const onSecondSlice = async ($: any, on: any) => {
    const seen = engine(on)
    await recordPrompts($, 1, 120, 1000)
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    return seen
  }
  // Nine entries of 12,000 bytes, of which review 1 holds the first three (entries 4-9 wait), and the worker's turn has ended.
  const nineEntries = async ($: any, on: any, opts: Parameters<typeof engine>[1] = {}) => {
    const seen = engine(on, opts)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    return seen
  }

  test('nine entries of 12,000 bytes are reviewed as entries 1-3, 4-6 and 7-9, each briefed when its predecessor settles, every entry in exactly one review', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 3])
    expect(numbersOf(seen.conversation.review.record)).toEqual([1, 2, 3])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(4, 9))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[0].text)).toEqual([4, 6])
    expect(numbersOf(seen.conversation.review.record)).toEqual([4, 5, 6])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(7, 9))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[1].text)).toEqual([7, 9])
    expect(numbersOf(seen.conversation.review.record)).toEqual([7, 8, 9])
    expect(seen.conversation.record.blocks).toEqual([])
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(2)
    expect(seen.spawns.length).toBe(1)
    for (const path of [LOG_1, LOG_2, `${DIR}/0003.json`]) expect(logOf(seen, path)).toMatchObject({ status: 'complete', record_entries: 3 })
  })

  test('an entry over 40,000 bytes is a review of its own, between the entries around it', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: storedPrompts(100, 45_000, 100) })
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 1])
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[0].text)).toEqual([2, 2])
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[1].text)).toEqual([3, 3])
  })

  test('a record within the budget is one review, with no backlog: the brief says its record is everything recorded that no earlier review covered', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 3, 12_000)
    await $.classic.Stop(stop)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 3])
    expect(seen.spawns[0].prompt).toContain('Its record holds entries 1-3, everything recorded that no earlier review covered.')
    expect(seen.spawns[0].prompt).toContain("Its later entries come from the same tool, which: 'live', read as they are at each call.")
    expect(seen.conversation.record.blocks).toEqual([])
  })

  test('the brief of a slice says its record is the oldest of what was recorded, how many entries wait behind it as the backlog, and that live lists the backlog first', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop(stop)
    expect(seen.spawns[0].prompt).toContain('Its record holds entries 1-3, the oldest of what was recorded that no earlier review covered; the 6 entries after them are the backlog, reviewed next.')
    expect(seen.spawns[0].prompt).not.toContain('everything recorded that no earlier review covered')
    expect(seen.spawns[0].prompt).toContain("Its later entries come from the same tool, which: 'live', read as they are at each call, after the backlog, which that list holds first.")
  })

  test('a slice is paged as its recorded entries: entries 41-80 are served from 41, a from below 41 gives the first page, and a from past 80 says what the list holds', ON, async ($, on) => {
    await onSecondSlice($, on)
    const first = await entriesOf($, { which: 'record', from: 41 })
    expect(first.startsWith('Record of auditor review 2: entries 41-55 of 80\nnext page: from=56\n\n[41] USER: ')).toBe(true)
    expect(await entriesOf($, { which: 'record' })).toBe(first)
    expect(await entriesOf($, { which: 'record', from: 1 })).toBe(first)
    expect(await entriesOf($, { which: 'record', from: 60 })).toContain('entries 60-74 of 80\nnext page: from=75\n\n[60] USER: ')
    expect((await entriesOf($, { which: 'record', from: 71 })).startsWith('Record of auditor review 2: entries 71-80 of 80\n\n[71] USER: ')).toBe(true)
    expect(await entriesOf($, { which: 'record', from: 81 })).toBe('Record of auditor review 2 holds entries 41-80; there are none from entry 81 on.')
  })

  test('an entry recorded while entries 81-120 wait behind the open slice of entries 41-80 is entry 121', ON, async ($, on) => {
    const seen = await onSecondSlice($, on)
    expect(holds(seen.sends[0].text)).toEqual([41, 80])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(81, 120))
    await step($, 'more')
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(81, 121))
    expect(seen.conversation.record.blocks.at(-1)).toBe('[121] ASSISTANT: more\n\n')
  })

  test('after the entries tool served the slice of entries 41-80 from 41, the compaction names the next from as a recorded number in 41-81, never one counted from 1', ON, async ($, on) => {
    const seen = await onSecondSlice($, on)
    await entriesOf($, { which: 'record', from: 41 })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toContain('record from=56.')
    await entriesOf($, { which: 'record', from: 71 })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[1].instructions).toContain('record from=81.')
  })

  test('with entries 2-4 waiting behind the slice of entry 1, live lists the backlog and the entries since, each marked, under the numbers they were recorded with', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: storedPrompts(39_950) })
    for (const n of [2, 3, 4]) await $.prompt.submit(COMPOSER(promptOf(n, 100)))
    await $.classic.Stop(stop)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 1])
    await step($, 'later')
    expect(numbersOf(seen.conversation.record.blocks)).toEqual([2, 3, 4, 5])
    expect(await entriesOf($, { which: 'live' })).toBe(`Backlog and live entries of auditor review 1: entries 2-5 of 5\n\n${[2, 3, 4].map(n => `[${n} backlog] USER: ${promptOf(n, 100)}\n\n`).join('')}[5 after dispatch] ASSISTANT: later\n\n`)
    expect(await entriesOf($, { which: 'live', from: 4 })).toBe(`Backlog and live entries of auditor review 1: entries 4-5 of 5\n\n[4 backlog] USER: ${promptOf(4, 100)}\n\n[5 after dispatch] ASSISTANT: later\n\n`)
    expect(await entriesOf($, { which: 'live', from: 6 })).toBe('Backlog and live entries of auditor review 1 holds entries 2-5; there are none from entry 6 on.')
  })

  test('with no backlog, live lists the entries since the dispatch unmarked, as it did, under the numbers they were recorded with', ON, async ($, on) => {
    engine(on)
    await recordPrompts($, 1, 12, 100)
    await $.classic.Stop(stop)
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
    await step($, 'later')
    expect(await entriesOf($, { which: 'live' })).toBe(`Live entries recorded after auditor review 1 was dispatched: entries 13-14 of 14\n\n[13] ${EDIT}\n\n[14] ASSISTANT: later\n\n`)
  })

  describe('entries keep their numbers when a review ends without an answer', () => {
    test('entries recorded while a review of entries 1-12 is open are 13 and 14, and when the review fails the record holds 1-14 in order, no number twice', ON, async ($, on) => {
      const seen = engine(on)
      await recordPrompts($, 1, 12, 100)
      await $.classic.Stop(stop)
      expect(holds(seen.spawns[0].prompt)).toEqual([1, 12])
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
      await step($, 'later')
      expect(numbersOf(seen.conversation.record.blocks)).toEqual([13, 14])
      await turnFailed($, 'ag1')
      expect(seen.conversation.review).toBeUndefined()
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(1, 14))
      expect(seen.conversation.record.blocks.slice(12)).toEqual([`[13] ${EDIT}\n\n`, '[14] ASSISTANT: later\n\n'])
    })

    test('entries recorded while a review of entries 1-12 is open are 13 and 14, and when the review is given back the record holds 1-14 in order, no number twice', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, sendHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await recordPrompts($, 1, 12, 100)
      const stopping = $.classic.Stop(stop)
      await reached.until
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
      await step($, 'later')
      expect(numbersOf(seen.conversation.record.blocks)).toEqual([13, 14])
      release.open()
      await stopping
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.interrupted).toBe(true)
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(1, 14))
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK, record_entries: 12 })
    })

    test('a failed slice of entries 4-6 is restored ahead of its backlog and the entries since, in order, under the numbers it was recorded with', ON, async ($, on) => {
      const seen = await nineEntries($, on)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(holds(seen.sends[0].text)).toEqual([4, 6])
      await step($, 'later')
      expect(numbersOf(seen.conversation.record.blocks)).toEqual([7, 8, 9, 10])
      const before = [...seen.conversation.review.record, ...seen.conversation.record.blocks]
      await turnFailed($, 'ag1')
      // The worker is idle, so the failure's settle dispatches the retry at once: half of the failed slice, entry 4, to a fresh reviewer; the rest of the slice, the backlog and the entries since stay in the record behind it, in order.
      expect(numbersOf(seen.conversation.review.record)).toEqual([4])
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(5, 10))
      expect([...seen.conversation.review.record, ...seen.conversation.record.blocks]).toEqual(before)
      expect(seen.sends.length).toBe(1)
      expect(seen.spawns.length).toBe(2)
    })

    test('an interrupted slice of entries 4-6 is restored ahead of its backlog and the entries since, in order, under the numbers it was recorded with, none twice, and is no failure', ON, async ($, on) => {
      const seen = await nineEntries($, on)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(holds(seen.sends[0].text)).toEqual([4, 6])
      await step($, 'later')
      expect(numbersOf(seen.conversation.record.blocks)).toEqual([7, 8, 9, 10])
      const before = [...seen.conversation.review.record, ...seen.conversation.record.blocks]
      await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.failing).toBeUndefined()
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(4, 10))
      expect(seen.conversation.record.blocks).toEqual(before)
      expect(new Set(numbersOf(seen.conversation.record.blocks)).size).toBe(7)
      expect(seen.sends.length).toBe(1)
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', record_entries: 3 })
    })

    test('a given-back slice of entries 4-6 is restored ahead of its backlog and the entries since, in order, under the numbers it was recorded with', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = await nineEntries($, on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, sendHold: { until: release.until, reached: reached.open } })
      await $.prompt.submit(HANDBACK('Nothing to note.'))
      const settling = $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
      await reached.until
      expect(holds(seen.sends[0].text)).toEqual([4, 6])
      await step($, 'later')
      expect(numbersOf(seen.conversation.record.blocks)).toEqual([7, 8, 9, 10])
      const before = [...seen.conversation.review.record, ...seen.conversation.record.blocks]
      release.open()
      await settling
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.interrupted).toBe(true)
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(4, 10))
      expect(seen.conversation.record.blocks).toEqual(before)
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK, record_entries: 3 })
      await mainTurnEnd($)
      expect(seen.sends.length).toBe(1)
      expect(seen.spawns.length).toBe(1)
    })

    test('a slice of entries 4-6 whose review lapses is given back ahead of its backlog and the entries since, and the next review covers half of it again, as entry 4, with the rest ahead of the backlog', ON, async ($, on) => {
      const seen = await nineEntries($, on)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(holds(seen.sends[0].text)).toEqual([4, 6])
      seen.clock += TEN_MINUTES + 1
      await $.prompt.submit(COMPOSER(promptOf(10, 100)))
      await $.classic.Stop(stop)
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'reviewer did not finish in 10 minutes' })
      expect(holds(seen.spawns[1].prompt)).toEqual([4, 4])
      expect(numbersOf(seen.conversation.review.record)).toEqual([4])
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(5, 10))
    })

    test('a slice of entries 4-6 whose brief cannot be delivered at the settle goes back ahead of its backlog under its numbers, and the next dispatch point, a helper\'s turn, dispatches half of it to a fresh reviewer', ON, async ($, on) => {
      const seen = await nineEntries($, on, { sendThrows: 'ag1', reviewerIds: ['ag1', 'ag2'] })
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      await drained()
      expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.failing).toBeTruthy()
      expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(4, 9))
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', record_entries: 3 })
      await $.prompt.submit(HELPER)
      await workerTurn($)
      expect(seen.spawns.length).toBe(2)
      expect(seen.sends.length).toBe(1)
      expect(holds(seen.spawns[1].prompt)).toEqual([4, 4])
    })

    test('a /clear while the slice of entries 1-3 is open and entries 4-9 wait starts the record at 1, and the late end of the cleared review gives back or dispatches nothing into it', ON, async ($, on) => {
      const seen = await nineEntries($, on, { reviewerIds: ['ag1', 'ag2'] })
      expect(numbersOf(seen.conversation.review.record)).toEqual([1, 2, 3])
      await cleared($, seen)
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.record.blocks).toEqual([])
      await $.prompt.submit(COMPOSER('fresh'))
      expect(seen.conversation.record.blocks).toEqual(['[1] USER: fresh\n\n'])
      await turnFailed($, 'ag1')
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
      await drained()
      expect(seen.conversation.record.blocks).toEqual(['[1] USER: fresh\n\n'])
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.spawns.length).toBe(1)
      expect(seen.sends).toEqual([])
    })
  })

  describe('the entries of a record within the budget keep their numbers', () => {
    test('entries 13 and 14, recorded while review 1 was open, are dispatched whole as entries 13-14, and the record starts again at 1 once it is empty with no review open', ON, async ($, on) => {
      const seen = engine(on)
      await recordPrompts($, 1, 12, 100)
      await $.classic.Stop(stop)
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'p.ts' }))
      await step($, 'later')
      await mainTurnEnd($)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(holds(seen.sends[0].text)).toEqual([13, 14])
      expect(await entriesOf($, { which: 'record' })).toBe(`Record of auditor review 2: entries 13-14 of 14\n\n[13] ${EDIT}\n\n[14] ASSISTANT: later\n\n`)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      await $.prompt.submit(COMPOSER('again'))
      expect(seen.conversation.record.blocks).toEqual(['[1] USER: again\n\n'])
    })
  })
})

describe('the next slice is dispatched when its predecessor settles, mid-turn or not', () => {
  const NOTHING = 'Nothing will wake the worker: no background task or scheduled wake-up is in flight.'
  const REFUSED_STALL = 'did not say nothing will wake the worker'
  // The opening line of a brief that does not reach the worker's latest stop: a settle may send one while the worker's turn is running and has not stopped.
  const SLICE_WAITS = "A slice of the worker's record waits for review."

  test('a complete review with a backlog waiting is followed at its settle by the next slice while the worker is mid-turn', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop(stop)
    expect(seen.conversation.midTurn).toBe(true)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(holds(seen.sends[0].text)).toEqual([4, 6])
    expect(seen.conversation.midTurn).toBe(true)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1', 'ag1'])
    expect(holds(seen.sends[1].text)).toEqual([7, 9])
  })

  test('a complete review with no backlog that settles while the worker is mid-turn leaves the entries since for the worker\'s turn end, numbered as recorded', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await step($, 'more')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends).toEqual([])
    await mainTurnEnd($)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(holds(seen.sends[0].text)).toEqual([2, 2])
  })

  test('a slice that is not the last carries no wake line and no worker last message, though the stop it was dispatched at gave both, and its Stalled note is refused', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop({ ...QUIET_STOP, last_assistant_message: 'All finished.' })
    const brief = seen.spawns[0].prompt
    expect(holds(brief)).toEqual([1, 3])
    expect(brief.split('\n')[0]).toBe(SLICE_WAITS)
    expect(brief).not.toContain('wake the worker')
    expect(brief).not.toContain('Worker last message:')
    expect(brief).not.toContain('All finished.')
    expect(seen.conversation.review.nothingWakes).toBe(false)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain(REFUSED_STALL)
    expect(toMain(seen)).toEqual([])
    expect(logOf(seen, LOG_1)).toBeUndefined()
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(logOf(seen, LOG_1)).toMatchObject({ nothing_wakes: false, stall: false })
  })

  test('a slice that is not the last carries no facts at a settle with an idle worker either, and the last slice then carries both, as a whole record does', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 9, 12_000)
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[0].text)).toEqual([4, 6])
    expect(seen.sends[0].text).not.toContain('Worker last message:')
    expect(seen.sends[0].text).not.toContain(NOTHING)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(holds(seen.sends[1].text)).toEqual([7, 9])
    expect(seen.sends[1].text).toContain(NOTHING)
    expect(seen.sends[1].text).toContain('Worker last message:\nDone.')
  })

  test('the last slice dispatched at the settle while the worker runs a turn that has not stopped carries no wake line and no worker last message, and its Stalled note is refused', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 6, 12_000)
    await $.classic.Stop({ ...QUIET_STOP, last_assistant_message: 'All finished.' })
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('and the tests too'))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    const brief = seen.sends[0].text
    expect(holds(brief)).toEqual([4, 7])
    expect(brief.split('\n')[0]).toBe(SLICE_WAITS)
    expect(brief).not.toContain('wake the worker')
    expect(brief).not.toContain('Worker last message:')
    expect(brief).not.toContain('All finished.')
    expect(seen.conversation.review.nothingWakes).toBe(false)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(false)
    expect(sent.reason).toContain(REFUSED_STALL)
    expect(toMain(seen)).toEqual([])
  })

  test('the last slice dispatched at the settle between the worker\'s Stop and its turn end carries the wake line and the worker last message, and its Stalled note is let through', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 6, 12_000)
    await $.classic.Stop({ ...QUIET_STOP, last_assistant_message: 'All finished.' })
    expect(seen.conversation.midTurn).toBe(true)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    const brief = seen.sends[0].text
    expect(holds(brief)).toEqual([4, 6])
    expect(brief.split('\n')[0]).toBe('The worker finished a turn.')
    expect(brief).toContain(NOTHING)
    expect(brief).toContain('Worker last message:\nAll finished.')
    expect(seen.conversation.review.nothingWakes).toBe(true)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(true)
    expect(toMain(seen)).toEqual([FRAMED(2, STALL_NOTE)])
    // The turn's end dispatches nothing more: review 2 is open and holds the whole record.
    await mainTurnEnd($)
    expect(seen.sends.length).toBe(1)
    expect(seen.spawns.length).toBe(1)
  })

  describe('from the state as it was stored', () => {
    // Review 1 open on entries 1-3 with entries 4-6 behind it, the worker mid-turn, and the worker's latest stop kept: the state as it stands at a settle.
    const STORED = {
      dispatches: 1,
      midTurn: true,
      lastMessage: 'All finished.',
      wake: { tasks: [], crons: 0 },
      reviewer: { id: 'ag1', model: 'm' },
      reviewerIds: ['ag1'],
      reviewerNames: ['auditor-sam'],
      review: { number: 1, record: ['[1] USER: one\n\n', '[2] USER: two\n\n', '[3] USER: three\n\n'], dispatchedAt: 1000, nothingWakes: false, backlog: 3 },
      record: { blocks: ['[4] USER: four\n\n', '[5] USER: five\n\n', '[6] USER: six\n\n'] },
    }

    for (const [what, marked, carries] of [
      ['a state stored before the stopped mark existed reads as not stopped', {}, false],
      ['a worker marked not stopped', { stopped: false }, false],
      ['a worker marked stopped', { stopped: true }, true],
    ] as const) {
      test(`${what}: the last slice dispatched at the settle ${carries ? 'carries' : 'carries no'} wake line and worker last message`, ON, async ($, on) => {
        const seen = engine(on, { stateSeed: { ...STORED, ...marked } })
        await reviewed($, HANDBACK('Nothing to note.', 'auditor-sam'), 'ag1')
        expect(seen.sends.length).toBe(1)
        const brief = seen.sends[0].text
        expect(holds(brief)).toEqual([4, 6])
        expect(brief.split('\n')[0]).toBe(carries ? 'The worker finished a turn.' : SLICE_WAITS)
        expect(brief.includes(NOTHING)).toBe(carries)
        expect(brief.includes('Worker last message:\nAll finished.')).toBe(carries)
        expect(seen.conversation.review.nothingWakes).toBe(carries)
      })
    }
  })

  test('the last slice dispatched at the settle while the worker is idle carries the wake line and the worker last message, and its Stalled note is let through', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 6, 12_000)
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.sends.length).toBe(1)
    const brief = seen.sends[0].text
    expect(holds(brief)).toEqual([4, 6])
    expect(brief.split('\n')[0]).toBe('The worker finished a turn.')
    expect(brief).toContain(NOTHING)
    expect(brief).toContain('Worker last message:\nDone.')
    expect(seen.conversation.review.nothingWakes).toBe(true)
    const sent = await noteSent($, STALL_NOTE)
    expect(sent.isDelivered).toBe(true)
    expect(toMain(seen)).toEqual([FRAMED(2, STALL_NOTE)])
  })

  test('a record within the budget dispatched at the worker\'s stop carries the wake line and the worker last message, though the worker is still mid-turn then, as it did', ON, async ($, on) => {
    const seen = engine(on)
    await recordPrompts($, 1, 3, 12_000)
    await $.classic.Stop(QUIET_STOP)
    expect(seen.conversation.midTurn).toBe(true)
    expect(seen.spawns[0].prompt).toContain(NOTHING)
    expect(seen.spawns[0].prompt).toContain('Worker last message:\nDone.')
    expect(seen.conversation.review.nothingWakes).toBe(true)
  })
})

describe('the prompt on slices of a backlog', () => {
  test('says a review may cover a slice of a backlog: the oldest entries up to 40,000 bytes, with the rest reviewed next', () => {
    expect(REVIEWER_PROMPT).toContain('**A review may cover a slice of a backlog.**')
    expect(REVIEWER_PROMPT).toContain('your review covers only its oldest entries, up to 40,000 bytes; the rest is the backlog, and it is reviewed next')
  })

  test('says entry numbers are as recorded: a slice does not start at entry 1, and `from` is a recorded number', () => {
    expect(REVIEWER_PROMPT).toContain('**Entry numbers are as recorded.**')
    expect(REVIEWER_PROMPT).toContain('so a slice does not start at entry 1')
    expect(REVIEWER_PROMPT).toContain('and `from` is a number from them, where a `from` below the first entry gives the first page')
  })

  test('says what the backlog marker in `live` means, and what the other mark does', () => {
    expect(REVIEWER_PROMPT).toContain('While a backlog waits, `live` lists it first, and each entry\'s number carries a mark: `backlog` is an entry that was already recorded when this review was dispatched and is reviewed next, `after dispatch` is the worker\'s work since.')
  })

  test('no longer says a brief always gives the worker\'s last message, or that live entries are numbered from 1', () => {
    expect(REVIEWER_PROMPT).not.toContain('the number of entries its record covers, and the worker\'s last message')
    expect(REVIEWER_PROMPT).not.toContain('Live entries are numbered from 1')
  })
})

describe('the transcript tool', () => {
  const TURN_FAILURE = 'auditor: review failed: reviewer turn ended with reason error, isAborted false'
  const TRANSCRIPT_PATH = '/home/test/.claude/projects/p/s1.jsonl'
  const NEW_PATH = '/home/test/.claude/projects/p/s2.jsonl'
  const SESSION = { ...stop, transcript_path: TRANSCRIPT_PATH }
  const DIGEST_USER = 'USER: Keep the parser pure: no I/O in parse_line.'
  const ROW_USER = JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Keep the parser pure: no I/O in parse_line.' } })
  const bytes = (text: string) => new TextEncoder().encode(text).length
  const last = (seen: any) => seen.runs[seen.runs.length - 1]
  const ask = ($: any, input: Record<string, unknown>, agentId?: string) => $.tool.call({ tool: TRANSCRIPT, agentId, ...input })
  const answer = async ($: any, input: Record<string, unknown>) => (await ask($, input, 'ag1')).result
  // The worker's turn that dispatches review 1, so the reviewer (ag1) is known.
  const reviewed = async ($: any) => {
    await $.prompt.submit(COMPOSER('fix'))
    await $.classic.Stop(SESSION)
  }

  test('the transcript tool is registered deferred, after the entries tool', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registeredTools[1]).toMatchObject({ name: 'transcript', isDeferred: true, inputSchema: { properties: { search: { type: 'string' }, line: { type: 'integer', minimum: 1 } } } })
  })

  test('a search answers each matching line with its number and a snippet, with the characters cut before and after it', ON, async ($, on) => {
    const seen = engine(on, { run: { stdout: '12\t100\t40\t"the parser pure: no I/O in parse_line"\ntotal\t1\n' } })
    await reviewed($)
    expect(await answer($, { search: 'PURE' })).toBe('1 line matches "PURE":\nline 12: …+100 characters before the parser pure: no I/O in parse_line …+40 characters after')
    expect(last(seen).argv).toEqual(searchCommand(TRANSCRIPT_PATH, 'PURE'))
    expect(seen.conversation.transcript).toBe(TRANSCRIPT_PATH)
  })

  test('a search prints the window around its match, with the count cut on each side', ON, async ($, on) => {
    // The host returns the window: 99 characters either side of the match, the rest of the 6,006-character line counted.
    engine(on, { run: { stdout: `7\t2900\t2900\t"${'y'.repeat(99)} pure ${'y'.repeat(99)}"\ntotal\t1\n` } })
    await reviewed($)
    expect(await answer($, { search: 'pure' })).toBe(`1 line matches "pure":\nline 7: …+2900 characters before ${'y'.repeat(99)} pure ${'y'.repeat(99)} …+2900 characters after`)
  })

  test('a search shows at most ten matching lines, and says how many lines match in all', ON, async ($, on) => {
    const rows = Array.from({ length: 11 }, (_, i) => `${i + 1}\t0\t0\t"pure ${i + 1}"\n`).join('')
    engine(on, { run: { stdout: `${rows}total\t25\n` } })
    await reviewed($)
    const text: string = await answer($, { search: 'pure' })
    expect(text.split('\n')).toHaveLength(11)
    expect(text.startsWith('25 lines match "pure"; the first 10 are shown:\nline 1: pure 1\n')).toBe(true)
    expect(text).not.toContain('line 11:')
  })

  test('a term with regex and shell metacharacters is searched as the one argument it is', ON, async ($, on) => {
    const term = 'a.*(b)|$(rm -rf ~) `x`'
    const seen = engine(on, { run: { stdout: 'total\t0\n' } })
    await reviewed($)
    expect(await answer($, { search: term })).toBe(`No line of the session transcript matches "${term}".`)
    expect(last(seen).argv).toEqual(searchCommand(TRANSCRIPT_PATH, term))
    expect(last(seen).argv[0]).toBe('perl')
  })

  test('a term with a NUL is refused as a plain result, and no process runs', ON, async ($, on) => {
    const seen = engine(on, { run: { stdout: 'total\t0\n' } })
    await reviewed($)
    const runs = seen.runs.length
    expect(await answer($, { search: 'a\0b' })).toBe('search must not contain a NUL character')
    expect(seen.runs.length).toBe(runs)
  })

  test('a line without full is bounded, and the cut characters are counted after the digest', ON, async ($, on) => {
    const LONG = JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'x'.repeat(2500) } })
    const seen = engine(on, { run: { stdout: `${LONG}\n` } })
    await reviewed($)
    // The digest is 2,506 characters: 2,000 are kept, and the 506 after them are counted.
    expect(await answer($, { line: 7 })).toBe(`USER: ${'x'.repeat(1994)} …+506 characters`)
    expect(last(seen).argv).toEqual(lineCommand(TRANSCRIPT_PATH, 7))
  })

  test('a line whose digest is uncut is answered whole, with no marker', ON, async ($, on) => {
    engine(on, { run: { stdout: `${ROW_USER}\n` } })
    await reviewed($)
    expect(await answer($, { line: 3 })).toBe(DIGEST_USER)
  })

  // Every page of a line's whole digest, in order, each asked for from the `from` the page before it names. Bounded: a next page that does not advance fails here instead of hanging.
  const digestPages = async ($: any, line: number): Promise<string[]> => {
    const pages: string[] = []
    for (let from = 1; from > 0; ) {
      expect(pages.length).toBeLessThan(30)
      const page: string = await answer($, { line, full: true, from })
      pages.push(page)
      const next = /next page: from=(\d+)/.exec(page)
      from = next === null ? 0 : Number(next[1])
    }
    return pages
  }

  test('a line with full returns the whole digest in pages within the page limit, each page naming the next', ON, async ($, on) => {
    const BIG = JSON.stringify({ type: 'user', message: { role: 'user', content: 'é'.repeat(25000) } })
    engine(on, { run: { stdout: `${BIG}\n` } })
    await reviewed($)
    const pages = await digestPages($, 7)
    expect(pages.length).toBeGreaterThan(1)
    expect(pages[0]?.startsWith('Line 7 of the session transcript: entries 1-')).toBe(true)
    expect(pages.every(page => bytes(page) <= 16000)).toBe(true)
    expect(pages.join('').split('é').length - 1).toBe(25000)
  })

  test('a line whose digest is four-byte characters is paged under the widest title with no chunk of it clipped', ON, async ($, on) => {
    const BIG = JSON.stringify({ type: 'user', message: { role: 'user', content: '😀'.repeat(25000) } })
    engine(on, { run: { stdout: `${BIG}\n` } })
    await reviewed($)
    const pages = await digestPages($, 999999999999)
    expect(pages.length).toBeGreaterThan(5)
    for (const page of pages) {
      expect(bytes(page)).toBeLessThanOrEqual(16000)
      expect(page).not.toMatch(/ …\+\d+ characters/)
    }
    expect(pages.join('').split('😀').length - 1).toBe(25000)
  })

  test('a line past the end of the transcript is refused as empty or past its end', ON, async ($, on) => {
    engine(on, { run: { stdout: '' } })
    await reviewed($)
    expect(await answer($, { line: 9000, full: true })).toBe('line 9000 is empty or past the end of the session transcript')
  })

  test('a line that is not JSON is refused as having no digest', ON, async ($, on) => {
    engine(on, { run: { stdout: 'not json\n' } })
    await reviewed($)
    expect(await answer($, { line: 2 })).toBe('line 2 is not valid JSON, so it has no digest')
  })

  test('a line too large to read is refused', ON, async ($, on) => {
    engine(on, { run: { stdout: '{"type":"user"', isStdoutTruncated: true } })
    await reviewed($)
    expect(await answer($, { line: 2 })).toBe('line 2 is too large to read')
  })

  test('a search and a line lookup both run under the lookup timeout', ON, async ($, on) => {
    const seen = engine(on, { run: { stdout: '' } })
    await reviewed($)
    await answer($, { search: 'pure' })
    expect(last(seen).init).toEqual({ timeoutMs: LOOKUP_TIMEOUT_MS })
    await answer($, { line: 2 })
    expect(last(seen).init).toEqual({ timeoutMs: LOOKUP_TIMEOUT_MS })
  })

  test('a lookup before any transcript path is known says so, and does not run a command', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    expect(await answer($, { search: 'pure' })).toBe(NO_TRANSCRIPT)
    expect(seen.runs).toEqual([])
  })

  test('only a reviewer is served: a worker call and another agent\'s call are refused without running a command', ON, async ($, on) => {
    const seen = engine(on)
    await reviewed($)
    expect(await ask($, { search: 'pure' })).toMatchObject({ deny: REFUSED })
    expect(await ask($, { search: 'pure' }, 'sub1')).toMatchObject({ deny: REFUSED })
    expect(seen.runs).toEqual([])
  })

  test('the transcript path is in no brief, no registered prompt and no refusal', ON, async ($, on) => {
    const seen = engine(on)
    await reviewed($)
    const refusal = await ask($, { search: 'pure' }, 'sub1')
    const shown = JSON.stringify({ registered: seen.registered, registeredTools: seen.registeredTools, spawns: seen.spawns, sends: seen.sends, refusal })
    expect(seen.spawns.length).toBe(1)
    expect(shown).not.toContain(TRANSCRIPT_PATH)
  })

  // The reviewer after the /clear is a new one: the old one's id stays a reviewer marker, and is not adopted again.
  test('a session end forgets the transcript path, and a session start that reports one again sets it', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }, { id: 'ag2', name: 'auditor-reviewer-2', type: 'auditor:reviewer', spawnedBy: 'auditor' }], run: { stdout: 'total\t0\n' } })
    await $.classic.SessionStart({ transcript_path: TRANSCRIPT_PATH } as any)
    expect(await answer($, { search: 'pure' })).toBe('No line of the session transcript matches "pure".')
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect((await ask($, { search: 'pure' }, 'ag2')).result).toBe(NO_TRANSCRIPT)
    await $.classic.SessionStart({ transcript_path: NEW_PATH } as any)
    await ask($, { search: 'pure' }, 'ag2')
    expect(last(seen).argv).toEqual(searchCommand(NEW_PATH, 'pure'))
  })

  test('after a /clear the reviewer before it is refused the transcript tool: its id still marks a reviewer, so it is not adopted again', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.classic.SessionStart({ transcript_path: TRANSCRIPT_PATH } as any)
    expect(await answer($, { search: 'pure' })).toBeDefined()
    await cleared($, seen)
    expect(await ask($, { search: 'pure' }, 'ag1')).toMatchObject({ deny: REFUSED })
  })

  // A failed review's notice starts a worker turn that records nothing, and that turn's end dispatches nothing: the failed entries wait in the record for the next turn that records, whoever started it.
  test('a failed review\'s notice dispatches nothing and the record keeps the failed entries; the next turn a peer started dispatches them again, to a fresh reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    otherMods(on)
    await workerTurn($)
    await mainTurnEnd($)
    // The notice reaches the worker before the failure is settled, so the worker is busy when it is and the settle dispatches nothing.
    await $.prompt.submit(NOTICE('Agent "auditor review" failed: 429'))
    await turnFailed($, 'ag1')
    expect(seen.toasts).toEqual([])
    expect(debugLines(seen, TURN_FAILURE).length).toBe(1)
    await buttonReads(await mountMode($), 'failing')
    for (let i = 0; i < 3; i++) {
      if (i > 0) await $.prompt.submit(NOTICE('Agent "auditor review" failed: 429'))
      await workerTurn($, 'Noticed.')
      await mainTurnEnd($)
    }
    expect({ spawns: seen.spawns.length, sends: seen.sends.length }).toEqual({ spawns: 1, sends: 0 })
    // The failed entry alone: the notices' turns recorded nothing.
    expect(seen.conversation.record.blocks.length).toBe(1)
    await $.prompt.submit(HELPER)
    await workerTurn($)
    // The failed review let its reviewer go, so the retry spawns a fresh one, though no turn of the user's has ended since; it covers half of the failed slice, and the peer's turn is the backlog.
    expect({ spawns: seen.spawns.length, sends: seen.sends.length }).toEqual({ spawns: 2, sends: 0 })
    expect(seen.spawns[1].prompt).toContain('Review 2. Its record holds entries 1-1,')
    expect(seen.conversation.record.blocks.length).toBe(2)
  })

  test('a finished notice after a successful review starts a turn that records nothing and dispatches nothing', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await mainTurnEnd($)
    await $.prompt.submit(HANDBACK('Nothing to note.'))
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    await $.prompt.submit(NOTICE('Agent "auditor review" finished'))
    await workerTurn($, 'Noticed.')
    await mainTurnEnd($)
    expect({ spawns: seen.spawns.length, sends: seen.sends.length, prompts: seen.prompts.length }).toEqual({ spawns: 1, sends: 0, prompts: 1 })
    expect(seen.conversation.record.blocks.length).toBe(0)
  })

  test('each failure of a run is logged with its reason, the run\'s second failure tells the user once by a toast and a push of the same words, and the footer reads auditor failing', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    otherMods(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    expect(seen.toasts).toEqual([])
    await $.prompt.submit(COMPOSER('retry'))
    await workerTurn($)
    expect(seen.spawns.length).toBe(2)
    // The record tool serves only an open review, so it is read while review 2 is open, before its failure.
    expect(await entriesOf($, { which: 'record' }, 'ag2')).toBe(RECORD_OF(2, 'USER: first'))
    await turnFailed($, 'ag2')
    expect(seen.toasts).toHaveLength(1)
    expect(seen.toasts[0]).toMatch(FAILING_TOLD)
    expect(pushesOf(seen)).toMatchObject([{ message: seen.toasts[0], status: 'proactive' }])
    expect(debugLines(seen, TURN_FAILURE).length).toBe(2)
    await buttonReads(await mountMode($), 'failing')
  })

  test('a successful review ends the failing run, and the next failure is logged and reads auditor failing again, though it is a new run\'s first and tells nothing', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    await $.prompt.submit(COMPOSER('retry'))
    await workerTurn($)
    await turnFailed($, 'ag1')
    // The first run's second failure told the user.
    expect(seen.toasts).toHaveLength(1)
    await $.prompt.submit(COMPOSER('again'))
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ui = await mountMode($)
    await buttonReads(ui, 'on')
    await $.prompt.submit(COMPOSER('next'))
    await workerTurn($)
    await turnFailed($, 'ag1')
    await buttonReads(ui, 'failing')
    expect(seen.toasts).toHaveLength(1)
    expect(pushesOf(seen)).toHaveLength(1)
    expect(debugLines(seen, TURN_FAILURE).length).toBe(3)
  })

  test('a batch of the reviewer\'s notice and a background command\'s is a normal turn: it is recorded, and its turn end dispatches', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(BATCH)
    await workerTurn($, 'Noticed.')
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain('Review 1. Its record holds entries 1-2,')
  })

  test('a background command\'s notice at idle is recorded, and its turn end dispatches as any worker turn does', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(BG_NOTICE)
    await workerTurn($, 'Noticed.')
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain('Review 1. Its record holds entries 1-2,')
  })

  test('a helper\'s prompt that joins a composer turn leaves it the composer\'s, so after a second failure, inside its wait, the turn\'s Stop dispatches', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2', 'ag3'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect(seen.spawns.length).toBe(2)
    await turnFailed($, 'ag2')
    expect(seen.conversation).toMatchObject({ failures: 2, turnStart: 'user' })
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect(seen.sends).toEqual([])
    expect(seen.spawns.length).toBe(3)
    expect(seen.spawns[2].prompt).toContain('Review 3. Its record holds entries 1-1,')
  })

  test('a composer prompt typed into a notice turn starts the record there, so the review covers what follows', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(NOTICE('Agent "auditor review" finished'))
    await $.prompt.submit(COMPOSER('typed mid-turn'))
    await workerTurn($, 'Done.')
    expect(seen.spawns.length).toBe(1)
    expect(seen.spawns[0].prompt).toContain('Review 1. Its record holds entries 1-2,')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: typed mid-turn', 'ASSISTANT: working'))
  })

  test('a refused send spawns a new reviewer in the same dispatch, and toasts nothing', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await $.prompt.submit(COMPOSER('second'))
    await workerTurn($)
    expect(seen.sends.length).toBe(1)
    expect(seen.spawns.length).toBe(2)
    expect(seen.toasts).toEqual([])
  })

  test('a /clear ends a failure run: the next worker turn end dispatches to a new reviewer though the wait of the run had not passed, and the next failure is logged again', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(HELPER)
    await workerTurn($)
    await turnFailed($, 'ag1')
    // The first failure is retried at the turn's end, and its failure begins the wait.
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(2)
    await turnFailed($, 'ag1')
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect(seen.spawns.length).toBe(2)
    // The run's second failure told the user, and the run's end with the /clear clears the mark, so the failure after it, a new run's first, tells nothing.
    expect(seen.toasts).toHaveLength(1)
    expect(debugLines(seen, TURN_FAILURE).length).toBe(2)
    const ui = await mountMode($)
    await buttonReads(ui, 'failing')
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await buttonReads(ui, 'on')
    await workerTurn($)
    expect(seen.spawns.length).toBe(3)
    await turnFailed($, 'ag1')
    expect(seen.toasts).toHaveLength(1)
    expect(debugLines(seen, TURN_FAILURE).length).toBe(3)
    await buttonReads(ui, 'failing')
  })
})

describe('the reviewer\'s task rows', () => {
  const TASK_ROW = (text: string, origin: { kind: 'task-notification' } | { kind: 'composer' } | { kind: 'plugin'; name: string }, task: { id?: string; status?: string } | undefined, isExpanded = false) => ({ text, origin, isExpanded, task })
  const DRAWN = 'drawn by Claude Code'
  const FINISHED = 'Agent "auditor review" finished'

  test('the reviewer\'s task row is not drawn unless the transcript is expanded, whatever its status; other rows draw', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on, DRAWN)
    await workerTurn($)
    const mount = (props: ReturnType<typeof TASK_ROW>) => $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'UserMessage', props })
    expect(await (await mount(TASK_ROW(FINISHED, { kind: 'task-notification' }, { id: 'ag1', status: 'completed' }))).find({ type: 'Text', text: DRAWN })).toBeUndefined()
    expect(await (await mount(TASK_ROW(FINISHED, { kind: 'task-notification' }, { id: 'ag1', status: 'completed' }, true))).find({ type: 'Text', text: DRAWN })).toBeDefined()
    expect(await (await mount(TASK_ROW('Agent "auditor review" failed: 429', { kind: 'task-notification' }, { id: 'ag1', status: 'failed' }))).find({ type: 'Text', text: DRAWN })).toBeUndefined()
    expect(await (await mount(TASK_ROW('Agent "auditor review" stopped', { kind: 'task-notification' }, { id: 'ag1', status: 'stopped' }))).find({ type: 'Text', text: DRAWN })).toBeUndefined()
    expect(await (await mount(TASK_ROW('Agent "bg" finished', { kind: 'task-notification' }, { id: 'bg1', status: 'completed' }))).find({ type: 'Text', text: DRAWN })).toBeDefined()
    expect(await (await mount(TASK_ROW('hello', { kind: 'composer' }, undefined))).find({ type: 'Text', text: DRAWN })).toBeDefined()
    expect(seen.spawns.length).toBe(1)
  })

  test('a prompt row of the auditor\'s own origin is drawn, expanded or not; another plugin\'s prompt row draws too', ON, async ($, on) => {
    engine(on)
    otherMods(on, DRAWN)
    const mount = (props: ReturnType<typeof TASK_ROW>) => $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'UserMessage', props })
    const NOTE_ROW = 'auditor, review 1:\na.ts:4 swallows it.'
    expect(await (await mount(TASK_ROW(NOTE_ROW, { kind: 'plugin', name: 'auditor' }, undefined))).find({ type: 'Text', text: DRAWN })).toBeDefined()
    expect(await (await mount(TASK_ROW(NOTE_ROW, { kind: 'plugin', name: 'auditor' }, undefined, true))).find({ type: 'Text', text: DRAWN })).toBeDefined()
    expect(await (await mount(TASK_ROW('#3 is done: Pick a db', { kind: 'plugin', name: 'human-plugin' }, undefined))).find({ type: 'Text', text: DRAWN })).toBeDefined()
  })

  test('a respawned reviewer\'s finished row is not drawn either: every reviewer this conversation spawned is hidden', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    otherMods(on, DRAWN)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await $.prompt.submit(COMPOSER('second'))
    await workerTurn($)
    await $.prompt.submit(COMPOSER('third'))
    await workerTurn($)
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewerIds).toEqual(['ag1', 'ag2'])
    const mount = (props: ReturnType<typeof TASK_ROW>) => $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'UserMessage', props })
    expect(await (await mount(TASK_ROW(FINISHED, { kind: 'task-notification' }, { id: 'ag1', status: 'completed' }))).find({ type: 'Text', text: DRAWN })).toBeUndefined()
    expect(await (await mount(TASK_ROW(FINISHED, { kind: 'task-notification' }, { id: 'ag2', status: 'completed' }))).find({ type: 'Text', text: DRAWN })).toBeUndefined()
    expect(await (await mount(TASK_ROW('Agent "bg" finished', { kind: 'task-notification' }, { id: 'bg1', status: 'completed' }))).find({ type: 'Text', text: DRAWN })).toBeDefined()
  })
})

describe('the session mode button', () => {
  test('the footer shows auditor on by default, on the terminal and the desktop app', ON, async ($, on) => {
    engine(on)
    otherMods(on)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await mountMode($, surface)
      await buttonReads(ui, 'on')
      await ui.unmount()
    }
  })

  test('Claude Code\'s mode labels still appear beside the button, with a dim separator', ON, async ($, on) => {
    engine(on)
    otherMods(on, 'auto mode on')
    const ui = await mountMode($)
    expect(await ui.find({ type: 'Text', text: 'auto mode on' })).toBeDefined()
    expect(await separated(ui)).toBe(true)
    await buttonReads(ui, 'on')
  })

  test('Claude Code\'s own drawing of its mode labels, with no mod beneath, is separated from the button', ON, async ($, on) => {
    engine(on)
    coreDraws(on)
    const ui = await mountMode($)
    expect(await separated(ui)).toBe(true)
    await buttonReads(ui, 'on')
  })

  test('Claude Code\'s own drawing with no mode label, and no mod beneath, leaves the button alone', ON, async ($, on) => {
    engine(on)
    coreDraws(on)
    const ui = await $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    expect(await separated(ui)).toBe(false)
    await buttonReads(ui, 'on')
  })

  test('a Markdown label drawn beneath, whose words are in its props, is separated from the button', ON, async ($, on) => {
    engine(on)
    on('ui.render', () => ({ type: 'Markdown', props: { text: '**plan** mode' } }))
    const ui = await $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    expect(await separated(ui)).toBe(true)
    await buttonReads(ui, 'on')
  })

  test('with nothing drawn beneath it, the button stands alone, with no separator leading it', ON, async ($, on) => {
    engine(on)
    otherMods(on, '')
    const ui = await $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    await buttonReads(ui, 'on')
    expect(await separated(ui)).toBe(false)
  })

  test('a label drawn beneath the button, with no mode label of Claude Code\'s own, is separated from it, never glued', ON, async ($, on) => {
    engine(on)
    otherMods(on, 'cache ▰▰▰▰▱ 3:12')
    const ui = await $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const drawn = JSON.stringify(await ui.drawn())
    expect(drawn.indexOf('"children":["cache ▰▰▰▰▱ 3:12"]')).toBeLessThan(drawn.indexOf('"children":[" · "]'))
    expect(drawn.indexOf('"children":[" · "]')).toBeLessThan(drawn.indexOf('"label":"auditor on"'))
    await buttonReads(ui, 'on')
  })

  test('pressing the button turns the reviewer off: a worker turn end dispatches nothing, and a tool call is not recorded', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await buttonReads(ui, 'off')
    await $.tool.call(WORKER_CALL('Bash', { command: 'pwd' }))
    await workerTurn($)
    expect(seen.conversation.off).toBe(true)
    expect(seen.spawns.length).toBe(0)
    expect(seen.sends.length).toBe(0)
    expect(seen.conversation.record.blocks.length).toBe(2)
  })

  test('pressing again turns the reviewer on: the next turn end dispatches a review whose record holds only the entries after the press', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('before off'))
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await buttonReads(ui, 'off')
    await $.prompt.submit(COMPOSER('while off'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    await ui.press({ key: 'auditor-toggle' })
    await buttonReads(ui, 'on')
    await $.prompt.submit(COMPOSER('after on'))
    await workerTurn($)
    expect(seen.spawns.length).toBe(1)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: after on', 'ASSISTANT: working'))
  })

  test('pressing the button off and on ends a failure run: a helper\'s turn end dispatches again though the wait of the run had not passed', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(HELPER)
    await workerTurn($)
    await turnFailed($, 'ag1')
    // The first failure is retried at the turn's end, and its failure begins the wait.
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(2)
    await turnFailed($, 'ag1')
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect({ spawns: seen.spawns.length, sends: seen.sends.length, toasts: seen.toasts.length }).toEqual({ spawns: 2, sends: 0, toasts: 1 })
    expect(seen.toasts[0]).toMatch(FAILING_TOLD)
    const ui = await mountMode($)
    await buttonReads(ui, 'failing')
    await ui.press({ key: 'auditor-toggle' })
    await buttonReads(ui, 'off')
    await ui.press({ key: 'auditor-toggle' })
    await buttonReads(ui, 'on')
    await $.prompt.submit(HELPER)
    await workerTurn($)
    // Off let the reviewer go, so the review goes to a fresh one, and the next number follows the two reviews that failed.
    expect(seen.sends.length).toBe(0)
    expect(seen.spawns.length).toBe(3)
    expect(seen.spawns[2].prompt).toContain('Review 3. Its record holds entries 1-2,')
  })

  test('a /clear keeps the reviewer off: the next worker turn end dispatches no review, and the button still reads off', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('before off'))
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await cleared($, seen)
    await $.prompt.submit(COMPOSER('after the clear'))
    await workerTurn($)
    expect(seen.spawns.length).toBe(0)
    await buttonReads(ui, 'off')
  })

  test('a review in flight when the reviewer is turned off is dropped: its late turn end settles nothing, and no review is chained after it', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await step($, 'working')
    expect(seen.spawns.length).toBe(1)
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.sends.length).toBe(0)
    expect(seen.spawns.length).toBe(1)
  })

  test('pressing the button clears the stall guard: after a stall note, the next stop states a stall fact again', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop({ ...stop, background_tasks: [], session_crons: [] })
    await mainTurnEnd($)
    await turnEnded($, 'ag1', 'Stalled: you said you would update the config and ended the turn; nothing will wake you.')
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await ui.press({ key: 'auditor-toggle' })
    expect(seen.conversation.dispatchesAtPrompt).toBe(1)
    await $.prompt.submit(HELPER)
    await $.classic.Stop({ ...stop, background_tasks: [], session_crons: [] })
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain('Nothing will wake the worker:')
  })

  test('the band above the prompt draws nothing from this mod', ON, async ($, on) => {
    engine(on)
    otherMods(on, 'human-plugin: 2 open')
    const ui = await $.ui.mount({ plugin: 'auditor', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} } })
    expect(await ui.find({ key: 'auditor-toggle' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'auditor reviewer: on' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'human-plugin: 2 open' })).toBeDefined()
  })

  test('turning the reviewer off stops a review in flight at once: the reviewer is stopped, its review is logged incomplete, and its late note reaches no one', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await busyWorker($)
    expect(seen.spawns.length).toBe(1)
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off' })
    // Its review was dropped, so the note it sends under its own number is refused.
    expect(await noteSent($, 'Escalation: a.ts:4 cut off.', 'ag1', 1)).toMatchObject({ isDelivered: false })
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([])
    expect(seen.prompts).toEqual(['fix the parser'])
    expect(seen.toasts).toEqual([])
    expect(seen.spawns.length).toBe(1)
  })

  test('/auditor off stops a review in flight the same way', ON, async ($, on) => {
    const seen = engine(on)
    await busyWorker($)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(await noteSent($, 'a.ts:4 cut off.', 'ag1', 1)).toMatchObject({ isDelivered: false })
    await mainTurnEnd($)
    expect(toMain(seen)).toEqual([])
  })

  test('a note let through before the reviewer is turned off that arrives after it reaches the worker, and the new epoch carries nothing of it', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    const sending = noteSent($, `Escalation: ${STALL_NOTE}`)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    const arrived = ARRIVED(1, `Escalation: ${STALL_NOTE}`)
    await $.prompt.submit(arrived)
    expect(seen.prompts).toEqual(['fix the parser', arrived.text])
    expect(seen.conversation).toMatchObject({ memory: [], nudged: false })
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', note: `Escalation: ${STALL_NOTE}`, note_delivered: false })
  })

  test('a note let through before a /clear that arrives after it reaches the worker, and the new conversation carries nothing of it', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const sending = noteSent($, 'a.ts:4 before the clear.')
    await reached.until
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    await $.prompt.submit(ARRIVED(1, 'a.ts:4 before the clear.'))
    expect(seen.conversation.memory).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', note: 'a.ts:4 before the clear.', note_delivered: false })
  })

  test('turning the reviewer off with no review open stops the idle reviewer and logs nothing', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete' })
  })

  test('a reviewer whose spawn lands after the reviewer is turned off is not adopted by its tool call, and is stopped', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    const ending = workerTurn($)
    await held.reached
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect((await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).deny).toBe(REFUSED)
    held.land()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
  })

  test('a reviewer whose spawn lands after the reviewer is turned off and on again is stopped, and the next review goes to a fresh one', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold })
    const ending = workerTurn($)
    await held.reached
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    held.land()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    await workerTurn($)
    expect(seen.sends.length).toBe(0)
    expect(seen.spawns.length).toBe(2)
  })

  test('after the reviewer is turned off and on, a dispatch does not wait for a spawn still in flight: the next turn end spawns its reviewer at once', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { reviewerIds: ['ag2'], spawnHold: { to: 1, until: release.until, reached: reached.open, result: { model: 'm', agentId: 'ag1' } } })
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain('Review 2.')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    release.open()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  // Two spawns in flight across a /clear: each carries the epoch it was planned in, so the first to land is judged by the epoch it was made in, not by arrival order.
  test('a /clear mid-spawn, then a second spawn that lands before the first: the second is the reviewer, the first is a former reviewer, and the next review goes to the second', ON, async ($, on) => {
    const firstLands = gate()
    const secondLands = gate()
    const firstReached = gate()
    const secondReached = gate()
    const seen = engine(on, {
      spawnHold: [
        { until: firstLands.until, reached: firstReached.open, result: { model: 'm', agentId: 'ag1' } },
        { until: secondLands.until, reached: secondReached.open, result: { model: 'm', agentId: 'ag2' } },
      ],
    })
    const first = workerTurn($)
    await firstReached.until
    await cleared($, seen)
    const second = workerTurn($, 'Second.')
    await secondReached.until
    secondLands.open()
    await second
    firstLands.open()
    await first
    await drained()
    // A spawn's result reaches its hook alone, and no entry crosses a /clear, so the first landing has no id to stop: the marker its hook left is what the new conversation holds of it.
    expect(seen.conversation.reviewerIds).toContain('ag1')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
    await workerTurn($, 'Third.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag2'])
    expect(seen.sends[0].text).toContain('Review 3.')
  })

  test('a /clear mid-spawn, then a second spawn that lands after the first: the first is a former reviewer, the second is the reviewer, and the next review goes to the second', ON, async ($, on) => {
    const firstLands = gate()
    const secondLands = gate()
    const firstReached = gate()
    const secondReached = gate()
    const seen = engine(on, {
      spawnHold: [
        { until: firstLands.until, reached: firstReached.open, result: { model: 'm', agentId: 'ag1' } },
        { until: secondLands.until, reached: secondReached.open, result: { model: 'm', agentId: 'ag2' } },
      ],
    })
    const first = workerTurn($)
    await firstReached.until
    await cleared($, seen)
    const second = workerTurn($, 'Second.')
    await secondReached.until
    firstLands.open()
    await first
    await drained()
    // A spawn's result reaches its hook alone, and no entry crosses a /clear, so this landing has no id to stop: the marker its hook left is what the new conversation holds of it, and it is not stored as the reviewer.
    expect(seen.conversation.reviewerIds).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    secondLands.open()
    await second
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
    await workerTurn($, 'Third.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag2'])
    expect(seen.sends[0].text).toContain('Review 3.')
  })

  test('a /clear mid-spawn: the spawn whose id its hook learned before the /clear, calling the entries tool before it lands, is refused, and is stopped once, by the session end', ON, async ($, on) => {
    const landing = gate()
    const reached = gate()
    // The landing's change is the first write after the hook learned the spawn's id: it is held, so the spawn is still in flight when the /clear comes.
    const seen = engine(on, {
      holdWrite: { when: () => current.seen?.conversation?.spawnsInFlight?.[0]?.id === 'ag1', until: landing.until, reached: reached.open },
      agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }],
    })
    const first = workerTurn($)
    await reached.until
    await cleared($, seen)
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toBeUndefined()
    landing.open()
    await first
    await drained()
    // The session end stopped the reviewer its hook had stood in; the landing finds no entry to take an id from, since a spawn's result reaches its hook alone, and stops nothing more.
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.spawnsInFlight).toEqual([])
  })

  test('a spawn that lands after the epoch moved, with no agent id and no review open, leaves its brief out of flight, so the worker\'s identical send is recorded', ON, async ($, on) => {
    const lands = gate()
    const reached = gate()
    const seen = engine(on, { spawnHold: { to: 1, until: lands.until, reached: reached.open, result: { model: 'm' } } })
    const ending = workerTurn($)
    await reached.until
    const brief: string = seen.spawns[0].prompt
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(seen.conversation.review).toBeUndefined()
    lands.open()
    await ending
    await drained()
    expect(seen.conversation.briefsInFlight).toEqual([])
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await $.tool.call({ tool: 'SendMessage', to: 'ag1', message: brief } as any)
    expect(seen.conversation.record.blocks.at(-1)).toContain('TOOL SendMessage(')
  })

  test('a spawn whose result names no agent, after its reviewer was adopted from the agent list, keeps that reviewer and its review open', ON, async ($, on) => {
    const lands = gate()
    const reached = gate()
    const seen = engine(on, {
      spawnHold: { to: 1, until: lands.until, reached: reached.open, result: { model: 'm' } },
      agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }],
    })
    const ending = workerTurn($)
    await reached.until
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).not.toMatchObject({ deny: REFUSED })
    lands.open()
    await ending
    await drained()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.stops).toEqual([])
  })

  test('a spawn still in flight at a /clear blocks no adoption of a later reviewer after it, and when it lands it is a former reviewer, not the reviewer', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag2', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    await cleared($, seen)
    expect(seen.conversation.spawnsInFlight).toEqual([])
    try {
      expect(await entriesOf($, { which: 'record' }, 'ag2')).toBe(NO_REVIEW)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    } finally {
      held.land()
    }
    await stopping
    await drained()
    // The landing has no entry to take an id from, since a spawn's result reaches its hook alone: it stops nothing, and the marker its hook left makes it a former reviewer.
    expect(seen.conversation.reviewerIds).toContain('ag1')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
  })

  test('a stale spawn whose agent was adopted from the agent list in the current epoch is not stopped, and stays the reviewer', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    const first = workerTurn($)
    await held.reached
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    seen.clock += TEN_MINUTES + 1
    try {
      expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(NO_REVIEW)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    } finally {
      held.land()
    }
    await first
    await drained()
    expect(seen.stops).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
  })

  test('an older spawn still in flight blocks adoption unless its hook named another id or it is past ten minutes', ON, async ($, on) => {
    const agents = [{ id: 'agY', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }]
    const older = (extra: object) => ({ epoch: 1, spawnsInFlight: [{ brief: 'b', epoch: 0, number: 1, startedAt: 1000, ...extra }] })
    const blocked = engine(on, { agents, stateSeed: older({}) })
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'agY', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(blocked.conversation?.reviewer).toBeUndefined()
  })

  test('an older spawn whose hook named another id blocks no adoption', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'agY', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }], stateSeed: { epoch: 1, spawnsInFlight: [{ brief: 'b', epoch: 0, number: 1, startedAt: 1000, id: 'agX' }] } })
    expect(await entriesOf($, { which: 'record' }, 'agY')).toBe(NO_REVIEW)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'agY' })
  })

  test('an older spawn past ten minutes blocks no adoption', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'agY', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }], stateSeed: { epoch: 1, spawnsInFlight: [{ brief: 'b', epoch: 0, number: 1, startedAt: 1000 }] } })
    seen.clock += TEN_MINUTES + 1
    expect(await entriesOf($, { which: 'record' }, 'agY')).toBe(NO_REVIEW)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'agY' })
  })

  test('a spawn held past ten minutes with no reset fails its review at the next turn end, which logs that review incomplete and dispatches a new one', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 } })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    seen.clock += TEN_MINUTES + 1
    try {
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', number: 1, reason: 'reviewer spawn did not settle in 10 minutes' })
      expect(JSON.stringify(seen.logs)).toContain('review failed: reviewer spawn did not settle in 10 minutes')
      expect(seen.spawns.filter(sp => typeOf(sp) === 'auditor:reviewer').length).toBe(2)
    } finally {
      held.land()
    }
    await stopping
    await drained()
  })



  test('a spawn given up after its review settled does not fail the auditor when it lands, while the next review is open', ON, async ($, on) => {
    const lands = gate()
    const reached = gate()
    const seen = engine(on, {
      spawnHold: { to: 1, until: lands.until, reached: reached.open, result: { model: 'm', agentId: 'ag1' } },
      reviewerIds: ['ag2'],
      sendFails: 'ag1',
      agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }],
    })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await reached.until
    await entriesOf($, { which: 'live' })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    const hand = HANDBACK('a.ts:4 swallows it.')
    await $.prompt.submit(hand)
    await $.turn.complete(TURN_END('ag1', REPORT(hand), USAGE))
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', number: 1 })
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(COMPOSER('again'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    lands.open()
    await stopping
    await drained()
    expect(seen.conversation.failing).toBeUndefined()
  })


  test('a late hook for a spawn whose review was given up stands nothing in while another reviewer spawn is in flight unnamed', ON, async ($, on) => {
    const aLands = gate()
    const aReached = gate()
    const bLands = gate()
    const bReached = gate()
    const seen = engine(on, {
      spawnHold: [
        { until: aLands.until, reached: aReached.open, result: { model: 'm', agentId: 'agA' } },
        { until: bLands.until, reached: bReached.open, result: { model: 'm', agentId: 'agB' } },
      ],
    })
    await $.prompt.submit(COMPOSER('fix'))
    const first = $.classic.Stop(stop)
    await aReached.until
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(COMPOSER('again'))
    const second = $.classic.Stop(stop)
    await bReached.until
    aLands.open()
    await first
    await drained()
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.spawnsInFlight.map((s: { id?: string }) => s.id)).toEqual([undefined])
    bLands.open()
    await second
    await drained()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'agB' })
  })

  test('a note whose send fails below the gate after its review has closed leaves the next review\'s note slot as it was', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open }, noteFailsAt: [1] })
    await workerTurn($)
    await step($, 'working')
    const sending = noteSent($, 'a.ts:4 first.')
    await reached.until
    // The slot is filled, so the turn end completes review 1 with it and the idle worker's next review goes out.
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(await noteSent($, 'b.ts:1 second.')).toEqual({ isDelivered: true })
    release.open()
    expect(await sending).toMatchObject({ isDelivered: false })
    expect(seen.conversation.review).toMatchObject({ number: 2, note: 'b.ts:1 second.' })
    expect(seen.conversation.memory).toEqual([{ number: 2, text: 'b.ts:1 second.' }])
  })

  test('a spawn that never settles, then the reviewer turned off and on: the next turn end dispatches again', ON, async ($, on) => {
    // The held spawn is let land at the end: a call left pending is aborted by the engine when the test's own 5 s run out, in whichever later test is running then, and its dispatch's failure handling writes that test's state.
    const release = gate()
    const reached = gate()
    const seen = engine(on, { spawnHold: { to: 1, until: release.until, reached: reached.open } })
    const first = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    release.open()
    await first
    await drained()
  })

  test('a spawn that lands with no agent id after the reviewer is turned off and on stops no reviewer: the next turn end\'s review reaches a live one', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { reviewerIds: ['ag2'], spawnHold: { to: 1, until: release.until, reached: reached.open, result: { model: 'm' } } })
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    release.open()
    await ending
    await drained()
    await workerTurn($, 'Third.')
    expect(seen.spawns.length).toBe(2)
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
    expect(seen.stops).toEqual([])
  })

  test('a spawn that lands after the next reviewer\'s, once the reviewer is turned off and on, does not displace that reviewer: the next turn end\'s review reaches a live one', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { reviewerIds: ['ag2'], spawnHold: { to: 1, until: release.until, reached: reached.open, result: { model: 'm', agentId: 'ag1' } } })
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    release.open()
    await ending
    await drained()
    await workerTurn($, 'Third.')
    expect(seen.spawns.length).toBe(2)
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', number: 2 })
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a note delivered while the reviewer is turned off and on again books nothing in the new epoch', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    const sending = noteSent($, STALL_NOTE)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    expect(seen.conversation).toMatchObject({ memory: [], nudged: false })
  })

  test('a brief whose send is refused after the reviewer is turned off spawns no reviewer', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendFails: 'ag1', sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    await ending
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.briefsInFlight.filter((b: string) => b.includes('Review 2.'))).toEqual([])
    expect(seen.conversation.reviewer).toBeUndefined()
  })

  test('a brief whose send is refused after the reviewer is turned off and on again spawns no reviewer for the dropped review', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendFails: 'ag1', sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    release.open()
    await ending
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.briefsInFlight.filter((b: string) => b.includes('Review 2.'))).toEqual([])
  })

  test('a brief whose send is refused after the reviewer is turned off stops that refused reviewer again, and spawns no reviewer', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendFails: 'ag1', sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    release.open()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(seen.spawns.length).toBe(1)
  })

  test('a brief delivered to the stored reviewer after the reviewer is turned off stops that reviewer again, so the brief runs no review', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ending = workerTurn($)
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    release.open()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(seen.spawns.length).toBe(1)
  })

  test('a delivered brief whose epoch re-check cannot read is logged, and its review stays open and not failing', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const opts: Opts = { sendHold: { until: release.until, reached: reached.open } }
    const seen = engine(on, opts)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const ending = workerTurn($)
    await reached.until
    opts.stateFails = 'conversation'
    release.open()
    await ending
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(seen.conversation.failing).toBeUndefined()
    expect(debugLines(seen, 'reviewer send bookkeeping failed').length).toBe(1)
  })

  test('turning the reviewer on stops nothing', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await workerTurn($)
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await ui.press({ key: 'auditor-toggle' })
    expect(seen.stops.length).toBe(1)
  })

  test('after the reviewer is turned off and on, the reviewer it let go is refused, and the fresh reviewer\'s note goes through', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    otherMods(on)
    await busyWorker($)
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    await ui.press({ key: 'auditor-toggle' })
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    await $.classic.Stop(stop)
    expect(await noteSent($, 'a.ts:4 stale.', 'ag1', 1)).toMatchObject({ isDelivered: false })
    await turnEnded($, 'ag2', 'b.ts:1 second.')
    expect(toMain(seen)).toEqual([FRAMED(2, 'b.ts:1 second.')])
  })
})

describe('the names reviewers are spawned under', () => {
  // The worker's own running agent listed under `name`: it wakes nothing a Stop does not name, and no reviewer of this plugin runs under it.
  const shownAs = (name: string, index: number) => ({ id: `sub${index}`, name, type: 'general-purpose', status: 'running' })

  // The random number of the draw is the engine's own, which a test cannot fix, so the tests that name the spawn's name leave the draw one name to take.
  test('the draw leaves out every name the agent list shows and every name this conversation used: with one name left, the spawn is under it', ON, async ($, on) => {
    const [free = '', used = '', ...shown] = DRAWN_NAMES
    const seen = engine(on, { agents: shown.map(shownAs), stateSeed: { reviewerNames: [used] } })
    await workerTurn($)
    expect(spawnedNames()).toEqual([free])
    expect(seen.conversation.reviewerNames).toEqual([used, free])
  })

  test('with every name used, the draw leaves out the names the agent list shows: with one not shown, the spawn is under it', ON, async ($, on) => {
    const [free = '', ...shown] = DRAWN_NAMES
    const seen = engine(on, { agents: shown.map(shownAs), stateSeed: { reviewerNames: DRAWN_NAMES } })
    await workerTurn($)
    expect(spawnedNames()).toEqual([free])
    expect(seen.conversation.reviewerNames).toEqual(DRAWN_NAMES)
  })

  test('with every name shown by the agent list, the spawn is still under a name of the list', ON, async ($, on) => {
    engine(on, { agents: DRAWN_NAMES.map(shownAs) })
    await workerTurn($)
    expectDrawnApart(1)
  })

  test('with the agent list unreadable the spawn is still made, under a name this conversation has not used', ON, async ($, on) => {
    const [free = '', ...used] = DRAWN_NAMES
    const seen = engine(on, { listFails: true, stateSeed: { reviewerNames: used } })
    await workerTurn($)
    expect(spawnedNames()).toEqual([free])
    expect(seen.conversation.reviewerNames).toEqual([...used, free])
  })

  test('ten reviewers spawned one after another, each after the last was let go, run under ten different names, none of them a renamed one', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: Array.from({ length: 10 }, (_, i) => `ag${i + 1}`) })
    for (let round = 0; round < 10; round++) {
      await workerTurn($)
      await $.command.run({ command: 'auditor', args: 'off' } as any)
      await $.command.run({ command: 'auditor', args: 'on' } as any)
    }
    expectDrawnApart(10)
    for (const name of spawnedNames()) expect(name).not.toMatch(/-\d+$/)
    expect(seen.conversation.reviewerNames).toEqual(spawnedNames())
  })

  test('a spawn change that runs again, after a write took the name its first run drew, spawns under its second run\'s name, and that is the one committed', ON, async ($, on) => {
    const competed = gate()
    const reached = gate()
    // Once the first run has drawn its name, the agent list shows a reviewer of this plugin under it: the competing write adopts that reviewer, which adds the name to the conversation's names.
    const agents: { id: string; name: string; type: string; spawnedBy: string }[] = []
    const first = { name: '' }
    const seen = engine(on, {
      agents,
      holdWrite: {
        when: written => written.spawnsInFlight.length > 0,
        until: competed.until,
        reached: written => {
          first.name = written.reviewerNames.at(-1)
          agents.push({ id: 'agZ', name: first.name, type: 'auditor:reviewer', spawnedBy: 'auditor' })
          reached.open()
        },
      },
    })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await reached.until
    expect(await entriesOf($, { which: 'record' }, 'agZ')).toBe(RECORD_OF(1, 'USER: fix'))
    expect(seen.conversation.reviewerNames).toEqual([first.name])
    competed.open()
    await stopping
    expect(spawnedNames()).toHaveLength(1)
    expect(drawnName()).not.toBe(first.name)
    expect(seen.conversation.reviewerNames).toEqual([first.name, drawnName()])
  })

  test('the drawn name is stored with the spawn, before any spawn hook runs, and a /clear with the spawn in flight keeps it', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    const drawn = drawnName()
    expect(seen.conversation.spawnsInFlight).toHaveLength(1)
    expect(seen.conversation.reviewerNames).toEqual([drawn])
    await cleared($, seen)
    expect(seen.conversation.reviewerNames).toEqual([drawn])
    held.land()
    await stopping
    await drained()
  })

  test('a spawn hook learns the name its result gives a teammate, the engine\'s rename of a taken name, beside the name drawn, and reads no agent list for it', ON, async ($, on) => {
    const seen = engine(on, { spawn: { model: 'm', agentId: 'ag1', teammateId: 'auditor-sam-2@team' } })
    await workerTurn($)
    expect(seen.conversation.reviewerNames).toEqual([drawnName(), 'auditor-sam-2'])
    expect(debugLines(seen, 'from its spawn result')).toEqual(['auditor: reviewer id ag1 (auditor-sam-2) from its spawn result'])
    expect(seen.listCalls).toBe(seen.listCallsAtSpawn[0])
  })

  test('a spawn hook whose result carries no teammate id learns the name the spawn was given, and reads no agent list for it', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(seen.conversation.reviewerNames).toEqual([drawnName()])
    expect(debugLines(seen, 'from its spawn result')).toEqual([`auditor: reviewer id ag1 (${drawnName()}) from its spawn result`])
    expect(seen.listCalls).toBe(seen.listCallsAtSpawn[0])
  })
})

describe('reviewer traffic', () => {
  // A delivery the team's mailbox carries from `teammate`, by default its end-of-run notice as measured live; `isVerified` says whether the harness wrote the entry.
  const MAILED = (teammate: string, isVerified: boolean, text = END_NOTICE(teammate)) => ({ text, origin: { kind: 'peer' as const, teammate, isVerified } })

  test('a delivery from the reviewer is consumed once it is spawned: the engine never sees it and no prompt is submitted', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(await $.session.receive(MAILED(drawnName(), true))).toEqual(CONSUMED)
    expect(seen.received).toEqual([])
    expect(seen.prompts).toEqual([])
  })

  test('a reviewer the engine renamed is known by the name its spawn result gives it, and still by the name it was drawn: both are consumed, and the agent list decides neither', ON, async ($, on) => {
    const seen = engine(on, { spawn: (e: any) => ({ model: 'm', agentId: 'ag1', teammateId: `${e.name}-2@team` }), agents: [{ id: 'ag1', name: 'auditor-listed-elsewhere', spawnedBy: 'auditor' }] })
    await workerTurn($)
    const drawn = drawnName()
    expect(seen.conversation.reviewerNames).toEqual([drawn, `${drawn}-2`])
    expect(debugLines(seen, 'from its spawn result')).toEqual([`auditor: reviewer id ag1 (${drawn}-2) from its spawn result`])
    for (const name of [`${drawn}-2`, drawn]) expect(await $.session.receive(MAILED(name, true))).toEqual(CONSUMED)
    const listed = MAILED('auditor-listed-elsewhere', true)
    expect(await $.session.receive(listed)).toEqual({ text: listed.text })
    expect(seen.received.map(e => e.text)).toEqual([listed.text])
  })

  test('an unverified delivery is not the reviewer\'s, though it names it: it passes on unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const unverified = MAILED(drawnName(), false)
    expect(await $.session.receive(unverified)).toEqual({ text: unverified.text })
    expect(seen.received.map(e => e.text)).toEqual([unverified.text])
  })

  test('a delivery with no teammate is not the reviewer\'s, though its body names it: it passes on unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const named = { text: `Another Claude session sent a message: ${drawnName()} finished\na.ts:4 swallows it.`, origin: { kind: 'peer' as const } }
    expect(await $.session.receive(named)).toEqual({ text: named.text })
    expect(seen.received.map(e => e.text)).toEqual([named.text])
  })

  test('a delivery from another teammate passes on unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const helper = MAILED('helper', true)
    expect(await $.session.receive(helper)).toEqual({ text: helper.text })
    expect(seen.received.map(e => e.text)).toEqual([helper.text])
  })

  test('a delivery that carries an agent id passes on unchanged, even from the reviewer', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const toAgent = { ...MAILED(drawnName(), true), agentId: 'sub1' }
    expect(await $.session.receive(toAgent)).toEqual({ text: toAgent.text })
    expect(seen.received.map(e => e.text)).toEqual([toAgent.text])
  })

  test('an end-of-run notice after its review settled is consumed and logged, and the review log records nothing for it', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const written = seen.writes.length
    const name = drawnName()
    expect(await $.session.receive(MAILED(name, true))).toEqual(CONSUMED)
    expect(seen.writes.length).toBe(written)
    expect(debugLines(seen, `consumed the end-of-run notice of reviewer ${name}`).length).toBe(1)
    expect(seen.prompts).toEqual([])
  })

  test('a known reviewer\'s verified delivery that is not its end-of-run notice is passed on and logged to the debug log', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const name = drawnName()
    for (const text of [`[Subagent hand-back] ${name} done\na.ts:4 x.`, 'a.ts:4 swallows it.', '{"type":"shutdown_request"}', '{not json']) {
      expect(await $.session.receive(MAILED(name, true, text))).toEqual({ text })
    }
    expect(seen.received.length).toBe(4)
    expect(debugLines(seen, `a delivery from reviewer ${name} that is not its end-of-run notice was passed on`).length).toBe(4)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete' })
  })

  test('no end-of-run notice of any reviewer the plugin spawned reaches the worker: a retired one\'s, a stopped one\'s, and one arriving after a /clear', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2', 'ag3'] })
    await workerTurn($)
    // The first reviewer is let go by a switch off and on, so the next review goes to a second one.
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($)
    await cleared($, seen)
    await workerTurn($)
    expectDrawnApart(3)
    for (const name of spawnedNames()) expect(await $.session.receive(MAILED(name, true))).toEqual(CONSUMED)
    expect(seen.received).toEqual([])
    expect(seen.prompts).toEqual([])
  })

  test('with a name held, its verified end-of-run notice is consumed, a notice under any other name and an unverified one pass on, and no agent list is read for any', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { reviewerNames: ['auditor-sam'] } })
    const lists = seen.listCalls
    expect(await $.session.receive(MAILED('auditor-sam', true))).toEqual(CONSUMED)
    const passing = [MAILED('auditor-helper', true), MAILED('auditor-sam-2', true), MAILED('auditor-sam', false)]
    for (const mail of passing) expect(await $.session.receive(mail)).toEqual({ text: mail.text })
    expect(seen.listCalls).toBe(lists)
    expect(seen.received.map(e => e.text)).toEqual(passing.map(mail => mail.text))
  })

  test('with no name held, a verified end-of-run notice under any reviewer-shaped name passes on', ON, async ($, on) => {
    const seen = engine(on)
    const passing = ['auditor-reviewer', 'auditor-reviewer-2', 'auditor-sam'].map(name => MAILED(name, true))
    for (const mail of passing) expect(await $.session.receive(mail)).toEqual({ text: mail.text })
    expect(seen.received.map(e => e.text)).toEqual(passing.map(mail => mail.text))
  })

  test('a reviewer spawned under a drawn name is known wherever its traffic arrives: its call before its spawn lands is adopted, its note for the open review is admitted, its hand-back is dropped and its end-of-run notice consumed', ON, async ($, on) => {
    const held = heldSpawn()
    // The agent list shows the reviewer under the name its spawn was given once the spawn is under way.
    const agents: { id: string; name: string; type: string; spawnedBy: string }[] = []
    const seen = engine(on, { spawnHold: held.hold, agents })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    agents.push({ id: 'ag1', name: drawnName(), type: 'auditor:reviewer', spawnedBy: 'auditor' })
    expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(1, 'USER: fix'))
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    held.land()
    await stopping
    expect(await noteSent($, 'a.ts:4 swallows it.')).toEqual({ isDelivered: true })
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 swallows it.')])
    expect(await $.prompt.submit(HANDBACK('Nothing to note.'))).toEqual({ drop: 'reviewer bookkeeping' })
    expect(await $.session.receive(MAILED(drawnName(), true))).toEqual(CONSUMED)
    expect(seen.received).toEqual([])
  })
})

describe('the note gate', () => {
  // A body no log line may carry.
  const SECRET = 'a.ts:4 SECRET-BODY.'
  // What a refused send shows the user: nothing, and no line.
  const showsNothing = (seen: any) => {
    expect(toMain(seen)).toEqual([])
    expect(seen.toasts).toEqual([])
    expect(seen.prompts).toEqual([])
    expect(seen.appends).toEqual([])
    expect(transcriptLines(seen)).toEqual([])
    expect(seen.logs.filter((line: { text: string }) => line.text.includes('SECRET-BODY'))).toEqual([])
  }

  test('each send the gate refuses comes back with its reason, logs the reason and its review number but never its body, and shows the user nothing', ON, async ($, on) => {
    const cases: [string, any, string, string][] = [
      ['the quiet status', SEND(1, 'Nothing to note.'), 'a quiet review sends nothing', '(review 1)'],
      ['an empty body', SEND(1, ' \n\t'), 'nothing after its review line', '(review 1)'],
      ['a whitespace-only body after the line on its first line', { ...SEND(1, ''), text: 'auditor, review 1:   ' }, 'nothing after its review line', '(review 1)'],
      ['no review line', { ...SEND(1, ''), text: SECRET }, 'auditor, review N:', 'a reviewer send was refused'],
      ['another review\'s number', SEND(2, SECRET), 'review 2 is not the open review', '(review 2)'],
      ['an address other than main', SEND(1, SECRET, 'ag1', 'team-lead'), '"main" only', '(review 1)'],
      ['a stall note from a review whose brief did not say nothing wakes the worker', SEND(1, `Stalled: ${SECRET}`), 'sends no "Stalled:" note', '(review 1)'],
    ]
    const seen = engine(on)
    await workerTurn($)
    seen.logs.length = 0
    for (const [what, send, reason, logged] of cases) {
      const sent = await $.session.send(send)
      expect({ what, isDelivered: sent.isDelivered }).toEqual({ what, isDelivered: false })
      expect(sent.reason).toContain(reason)
      expect(debugLines(seen, logged).length).toBe(1)
      seen.logs.length = 0
    }
    showsNothing(seen)
    expect(seen.conversation.review.note).toBeUndefined()
    expect(seen.spawns.length + seen.sends.length).toBe(1)
  })

  test('with no review open, a send is refused', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const sent = await $.session.send(SEND(1, SECRET))
    expect(sent).toMatchObject({ isDelivered: false })
    expect(sent.reason).toContain('no review open')
    expect(debugLines(seen, 'a reviewer send (review 1) was refused: auditor has no review open').length).toBe(1)
    showsNothing(seen)
  })

  test('a send from a reviewer switched off, forgotten on /clear, or whose review was given up is refused: its number is not the open review\'s, or none is open', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2', 'ag3'] })
    await workerTurn($)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect((await $.session.send(SEND(1, SECRET, 'ag1'))).reason).toContain('no review open')
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await workerTurn($)
    expect(seen.conversation.review).toMatchObject({ number: 3 })
    for (const [number, agentId] of [[1, 'ag1'], [2, 'ag2']] as const) expect((await $.session.send(SEND(number, SECRET, agentId))).reason).toContain(`review ${number} is not the open review`)
    expect(seen.conversation.review.note).toBeUndefined()
    expect(toMain(seen)).toEqual([])
    expect(seen.toasts).toEqual([])
  })

  test('a send from a reviewer whose spawn result has not landed is gated by the verdict: a note for another review is refused, and one for the open review is admitted', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    expect(seen.conversation.reviewer).toBeUndefined()
    expect((await $.session.send(SEND(2, SECRET, 'ag1'))).reason).toContain('review 2 is not the open review')
    expect(toMain(seen)).toEqual([])
    expect(await $.session.send(SEND(1, 'a.ts:1 idle.', 'ag1'))).toEqual({ isDelivered: true })
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:1 idle.')])
    held.land()
    await stopping
  })

  test('a second note in one review is refused, while the first is still out and after it was delivered', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const first = noteSent($, 'a.ts:4 first.')
    await reached.until
    const whileOut = await noteSent($, SECRET)
    expect(whileOut).toMatchObject({ isDelivered: false })
    expect(whileOut.reason).toContain('one note already')
    release.open()
    expect(await first).toEqual({ isDelivered: true })
    const after = await noteSent($, SECRET)
    expect(after.reason).toContain('one note already')
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 first.')])
    expect(debugLines(seen, 'a reviewer send (review 1) was refused: this review has sent its one note already').length).toBe(2)
    expect(seen.logs.filter((line: { text: string }) => line.text.includes('SECRET-BODY'))).toEqual([])
  })

  test('two notes sent at once in one review: exactly one reaches main, the other gets a refusal, and the user sees nothing of it', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const results = await Promise.all([noteSent($, 'a.ts:4 one.'), noteSent($, 'b.ts:1 two.')])
    expect(results.filter(r => r.isDelivered).length).toBe(1)
    expect(results.find(r => !r.isDelivered)?.reason).toContain('one note already')
    expect(toMain(seen).length).toBe(1)
    expect(seen.toasts).toEqual([])
    expect(seen.prompts).toEqual([])
  })

  test('a reviewer send whose state read throws is refused, nothing reaches main, and the debug log says why', ON, async ($, on) => {
    const opts: Opts = {}
    const seen = engine(on, opts)
    await workerTurn($)
    opts.stateFails = 'conversation'
    const sent = await noteSent($, SECRET, 'ag1', 1)
    expect(sent).toEqual({ isDelivered: false, reason: 'auditor could not check this message, so it was not sent' })
    expect(debugLines(seen, 'a reviewer send (review 1) was refused, since its check could not read the conversation').length).toBe(1)
    showsNothing(seen)
  })

  test('a send from the main conversation, one carrying the plugin\'s own brief, and one from a worker\'s own agent pass unchanged, and no agent list is read for any', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const lists = seen.listCalls
    const sends = [
      { to: 'helper', text: 'main conversation message', origin: { kind: 'model' as const } },
      { to: 'ag1', text: 'a brief', origin: REVIEWER_ORIGIN },
      { to: 'main', text: 'a worker subagent\'s message, with no review line', origin: { kind: 'model' as const }, agentId: 'sub1' },
      { to: 'main', text: 'another plugin\'s agent', origin: { kind: 'plugin' as const, name: 'other' }, agentId: 'ag9' },
    ]
    for (const send of sends) expect(await $.session.send(send as any)).toEqual({ isDelivered: true })
    expect(seen.listCalls).toBe(lists)
    expect([...seen.sends, ...seen.notes].slice(-sends.length).map(s => s.text)).toEqual(sends.map(s => s.text))
    expect(seen.conversation.review.note).toBeUndefined()
  })

  // A review whose brief said nothing will wake the worker, so a stall note is admitted, with an escalation sent on it that the chain below the gate then refuses or throws on.
  const unsent = async ($: any, seen: any) => {
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    const sent = await noteSent($, 'Escalation: a.ts:4 unsent.')
    expect(sent.isDelivered).toBe(false)
    expect(seen.toasts).toEqual([])
    expect(seen.toolCalls.filter((c: { tool: string }) => c.tool === 'PushNotification')).toEqual([])
    expect(seen.conversation).toMatchObject({ nudged: false, memory: [] })
    expect(seen.conversation.review.note).toBeUndefined()
  }

  test('a note the rest of the chain refuses raises no toast or push, arms no guard, enters no memory, and a resend is admitted and booked: its stall guard armed, no memory entry', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1] })
    await unsent($, seen)
    expect(debugLines(seen, 'review 1\'s note was not delivered: main is gone').length).toBe(1)
    expect(await noteSent($, STALL_NOTE)).toEqual({ isDelivered: true })
    expect(seen.conversation).toMatchObject({ nudged: true, memory: [] })
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ note: STALL_NOTE, note_delivered: true, stall: true, escalation: false })
  })

  test('a note whose send throws below the gate raises no toast or push, arms no guard, enters no memory, and is logged undelivered at the turn end', ON, async ($, on) => {
    const seen = engine(on, { noteThrows: true })
    await unsent($, seen)
    expect(debugLines(seen, 'review 1\'s note send failed').length).toBe(1)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
  })

  test('a failure writing a delivered note\'s effects is logged with its stack, and a resend in that review is refused', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    // The admission is the next conversation write, and the booking the one after it.
    seen.stateWritesFailAt = seen.stateWriteAttempts + 2
    expect(await noteSent($, 'a.ts:4 delivered.')).toEqual({ isDelivered: true })
    const failed = debugLines(seen, 'review 1\'s note booking failed')
    expect(failed.length).toBe(1)
    expect(failed[0]).toMatch(/\n\s+at /)
    expect(seen.conversation.memory).toEqual([])
    expect((await noteSent($, 'a.ts:4 again.')).reason).toContain('one note already')
    expect(toMain(seen)).toEqual([FRAMED(1, 'a.ts:4 delivered.')])
  })

  test('a delivered escalation whose booking write throws still raises the toast once and the push once, and its failure is logged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    // The admission is the next conversation write, and the booking the one after it.
    seen.stateWritesFailAt = seen.stateWriteAttempts + 2
    expect(await noteSent($, 'Escalation: auth belongs in middleware.\nWorker: handlers.')).toEqual({ isDelivered: true })
    await drained()
    const failed = debugLines(seen, 'review 1\'s note booking failed')
    expect(failed.length).toBe(1)
    expect(failed[0]).toMatch(/\n\s+at /)
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(seen.toolCalls.filter((c: { tool: string }) => c.tool === 'PushNotification').map((c: { message: string }) => c.message)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
  })

  test('a delivered escalation raises the toast once and the push once, carrying the body\'s first line', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await noteSent($, 'Escalation: auth belongs in middleware.\nWorker: handlers.')
    await drained()
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(seen.toolCalls.filter((c: { tool: string }) => c.tool === 'PushNotification').map((c: { message: string }) => c.message)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
  })

  test('an escalation admitted, then switched off before its booking, still raises the toast once and the push once, and books no memory entry or stall guard', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const sending = noteSent($, 'Escalation: auth belongs in middleware.\nWorker: handlers.')
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    expect(await sending).toEqual({ isDelivered: true })
    await drained()
    expect(toMain(seen)).toEqual([FRAMED(1, 'Escalation: auth belongs in middleware.\nWorker: handlers.')])
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(seen.toolCalls.filter((c: { tool: string }) => c.tool === 'PushNotification').map((c: { message: string }) => c.message)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
    expect(seen.conversation).toMatchObject({ memory: [], nudged: false })
  })

  test('a state stored in the older shape reads its open review with an empty slot, not delivered; its held notes ride beside the user\'s next own prompt with no toast, push or memory entry, and its interrupt mark holds a refused note until that prompt', ON, async ($, on) => {
    const seed = { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false }, pendingNotes: [{ number: 0, text: 'Escalation: an old held note.', stall: true }], interrupted: true }
    const seen = engine(on, { stateSeed: seed, noteFailsAt: [1] })
    // The stored mark holds a note refused for another reason, until the user's prompt.
    expect((await noteSent($, 'a.ts:4 fresh.', 'ag1', 1)).isDelivered).toBe(false)
    expect(seen.conversation.pendingNotes).toEqual([{ number: 0, text: 'Escalation: an old held note.', stall: true }, { number: 1, text: 'a.ts:4 fresh.' }])
    expect(seen.conversation.review).not.toHaveProperty('delivered')
    await $.prompt.submit(COMPOSER('carry on'))
    expect(seen.contexts).toEqual([[`${FRAMED(0, 'Escalation: an old held note.')}\n\n${FRAMED(1, 'a.ts:4 fresh.')}`]])
    expect(seen.conversation).toMatchObject({ pendingNotes: [], interrupted: false, nudged: false })
    // The old note raised nothing and joined no memory: only the fresh note's hold booked.
    expect(seen.toasts).toEqual([])
    expect(seen.conversation.memory).toEqual([{ number: 1, text: 'a.ts:4 fresh.' }])
  })

  test('a state stored in the older shape reads its open review as having had no follow-up yet', ON, async ($, on) => {
    const seed = { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false } }
    const seen = engine(on, { stateSeed: seed })
    await $.turn.complete(TURN_END('ag1', FRAMED(1, 'a.ts:4 swallows it.')))
    expect(seen.sends.map(s => ({ to: s.to, text: s.text }))).toEqual([{ to: 'ag1', text: followUpText(1) }])
  })
})

describe('reviewer rotation', () => {
  const FINISHED = 'The worker finished a turn.'
  // A brief that carries these entries: the memory's rendering, a blank line, then the brief's own first line.
  const REMEMBERING = (...entries: MemoryEntry[]): string => `${renderMemory(entries)}\n\n${FINISHED}`

  test('a reviewer whose last request held over 45,000 tokens of context is retired when its review settles, and the next dispatch spawns a new reviewer rather than sending to it', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    // Input, cache-read and cache-write tokens make the context: 45,001 here.
    await requestWith($, { ...USAGE, input_tokens: 10_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 5_001 })
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.map(typeOf)).toEqual(['auditor:reviewer', 'auditor:reviewer'])
    expect(seen.sends.length).toBe(0)
  })

  test('a reviewer past 45,000 tokens is retired in the same state write that closes its review, and the next dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    // The first write that finds no open review is the one that closes it: its reviewer and context are gone with it.
    const closing = seen.conversations.find((c, i) => i > 0 && seen.conversations[i - 1].review !== undefined && c.review === undefined)
    expect(closing?.reviewer).toBeUndefined()
    expect(closing?.reviewerContext).toBe(0)
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerContext).toBe(0)
    await workerTurn($, 'Second.')
    expect(seen.spawns.map(typeOf)).toEqual(['auditor:reviewer', 'auditor:reviewer'])
    expect(seen.sends.length).toBe(0)
  })

  test('a reviewer at exactly 45,000 tokens of context is kept: the next dispatch sends to it, and output tokens are not in its context', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, { ...USAGE, input_tokens: 10_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 5_000, output_tokens: 50_000 })
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(1)
  })

  test('the context is the last request\'s: a reviewer whose last request is under the limit is kept, though an earlier request was over it', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(90_000))
    await requestWith($, contextOf(1_000))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(1)
  })

  test('the very first reviewer of a conversation, with no notes delivered, is briefed with no memory heading', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(seen.spawns[0].prompt.split('\n')[0]).toBe(FINISHED)
  })

  test('a reviewer that replaces a retired one, with no notes delivered, is briefed with no memory heading', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns[1].prompt.split('\n')[0]).toBe(FINISHED)
  })

  test('a fresh reviewer is briefed with every entry of the memory, under its heading, each with its review number and text', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await reviewCycle($, 'first', 'a.ts:1 idle.')
    await reviewCycle($, 'second', 'a.ts:2 idle.', contextOf(45_001))
    // The third prompt carries the second note, so both notes are in the memory before the fresh reviewer's brief is written.
    await $.prompt.submit(COMPOSER('third'))
    await $.classic.Stop(stop)
    const lead = REMEMBERING({ number: 1, text: 'a.ts:1 idle.' }, { number: 2, text: 'a.ts:2 idle.' })
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt.slice(0, lead.length)).toBe(lead)
  })

  test('the reviewer that is kept is briefed with the whole memory too, so its re-brief carries every entry', ON, async ($, on) => {
    const seen = engine(on)
    await reviewCycle($, 'first', 'a.ts:1 idle.')
    await reviewCycle($, 'second', 'a.ts:2 idle.')
    await $.prompt.submit(COMPOSER('third'))
    await $.classic.Stop(stop)
    expect(seen.spawns.length).toBe(1)
    const lead = REMEMBERING({ number: 1, text: 'a.ts:1 idle.' }, { number: 2, text: 'a.ts:2 idle.' })
    expect(seen.sends.map(s => s.to)).toEqual(['ag1', 'ag1'])
    expect(seen.sends[0].text.startsWith(REMEMBERING({ number: 1, text: 'a.ts:1 idle.' }))).toBe(true)
    expect(seen.sends[1].text.slice(0, lead.length)).toBe(lead)
  })

  test('a brief carries a delivered note once, its body only, though the reviewer repeated the review line', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await requestWith($, contextOf(45_001))
    expect(await $.session.send({ ...SEND(1, ''), text: `${FRAMED(1, '')}\n${FRAMED(1, 'a.ts:1 idle.')}` })).toEqual({ isDelivered: true })
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    const lead = REMEMBERING({ number: 1, text: 'a.ts:1 idle.' })
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt.slice(0, lead.length)).toBe(lead)
    expect(logOf(seen, LOG_1)).toMatchObject({ note: 'a.ts:1 idle.', note_delivered: true })
  })

  test('a refused send to the stored reviewer spawns one that sends the brief as planned, memory included, and the spawn\'s Agent call is not a worker entry', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await turnEnded($, 'ag1', 'a.ts:4 idle.')
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(2)
    const lead = REMEMBERING({ number: 1, text: 'a.ts:4 idle.' })
    expect(seen.spawns[1].prompt).toBe(seen.sends[0].text)
    expect(seen.spawns[1].prompt.slice(0, lead.length)).toBe(lead)
    await $.tool.call({ tool: 'Agent', prompt: seen.spawns[1].prompt, description: 'auditor review' } as any)
    expect(await entriesOf($, { which: 'live' }, 'ag2')).toBe(NONE_SINCE(2))
  })

  test('after rotation the retired reviewer\'s entries call is refused, and the new reviewer is served the record its review was dispatched with', ON, async ($, on) => {
    engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(await entriesOf($, { which: 'record' }, 'ag2')).toBe(RECORD_OF(2, 'ASSISTANT: working'))
    // The retired reviewer's refused call is not a worker entry.
    expect(await entriesOf($, { which: 'live' }, 'ag2')).toBe(NONE_SINCE(2))
  })

  test('a new reviewer whose spawn names no id yet is adopted under its agent-list name, and an agent under that name whose id is a retired reviewer\'s is refused', ON, async ($, on) => {
    const held = heldSpawn(2)
    const seen = engine(on, { spawnHold: held.hold, reviewerIds: ['ag1', 'ag2'], agents: [{ id: 'ag1', name: 'auditor-reviewer-2', type: 'auditor:reviewer', spawnedBy: 'auditor' }, { id: 'ag2', name: 'auditor-reviewer-2', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    const second = workerTurn($, 'Second.')
    await held.reached
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).toMatchObject({ deny: REFUSED })
    expect(await entriesOf($, { which: 'record' }, 'ag2')).toBe(RECORD_OF(2, 'ASSISTANT: working'))
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.reviewerNames).toContain('auditor-reviewer-2')
    held.land()
    await second
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2', model: 'm' })
  })

  test('a reviewer adopted from the agent list and retired before its spawn result lands is not stood in again by the landing', ON, async ($, on) => {
    const held = heldSpawn(1)
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    const first = workerTurn($)
    await held.reached
    expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(1, 'ASSISTANT: working'))
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.conversation.reviewer).toBeUndefined()
    held.land()
    await first
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.reviewerIds).toEqual(['ag1'])
  })

  test('a retired reviewer\'s verified end-of-run notice is still consumed', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    const [retired = ''] = spawnedNames()
    const late = { text: END_NOTICE(retired), origin: { kind: 'peer' as const, teammate: retired, isVerified: true } }
    expect(await $.session.receive(late)).toEqual(CONSUMED)
    expect(seen.received).toEqual([])
  })

  test('a reviewer retired when its review settles with a note is stopped once, by its agent id', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, NOTE(), 'ag1')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a reviewer retired when its review settles with no note is stopped once, by its agent id', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a reviewer retired when its turn ends with no answer is stopped once, by its agent id', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await turnFailed($, 'ag1')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a reviewer retired by a failed dispatch is stopped once, by its agent id', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1', stateSeed: { reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerContext: 45_001 } })
    await workerTurn($)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a reviewer at or under the threshold is not stopped when its review settles', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_000))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.stops).toEqual([])
  })

  test('a stop the engine refuses is logged, and the next dispatch still spawns the fresh reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task' })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop')
  })

  test('a stop that returns an error is logged, and the next dispatch still spawns the fresh reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], tools: { TaskStop: { text: 'no such task', isError: true } } })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop')
  })

  test('a stop that throws is logged, and the next dispatch still spawns the fresh reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], toolThrows: 'TaskStop' })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop failed')
  })

  test('a rotation whose settle spawns the fresh reviewer makes one stop of the retired id, after that spawn; the fresh reviewer\'s later reviews make none', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    // A worker entry after the dispatch gives the settle's own dispatch a record to brief.
    await $.tool.call({ tool: 'Read', file_path: 'a.ts' } as any)
    await mainTurnEnd($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('the stop reaches no worker record and starts no worker turn', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await reviewCycle($, 'first', 'Nothing to note.', contextOf(45_001))
    expect(seen.stops.length).toBe(1)
    expect(JSON.stringify(seen.conversations)).not.toContain('TaskStop')
    // Only the user's own prompt is submitted: the stop starts no worker turn.
    expect(seen.prompts).toEqual(['first'])
  })

  test('a fresh reviewer whose agent id equals a retired one\'s gets the reviewer\'s tools and its reviews', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag1'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(RECORD_OF(2, 'ASSISTANT: working'))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete' })
  })

  test('a rotation whose settle spawns a fresh reviewer under the retired id makes no stop: the id is the current reviewer\'s', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag1'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts' } as any)
    await mainTurnEnd($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([])
  })

  test('a stop that never answers holds neither the turn end nor the next dispatch', ON, async ($, on) => {
    // The held stop is answered at the end, so no call is left pending past the test (see the spawn that never settles).
    const answer = gate()
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], toolHolds: { tool: 'TaskStop', untils: [answer.until] } })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.spawns.length).toBe(2)
    answer.open()
    await drained()
  })

  test('a retiring settle whose dispatch throws still makes one stop of the retired id', ON, async ($, on) => {
    // The clock reads, in order: the first Stop's own, the dispatch at that Stop, the dispatch at the worker's turn end, then the settle's turn end, the last.
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], clockFailsAt: 3 + STOP_READS })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts' } as any)
    await mainTurnEnd($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(JSON.stringify(seen.logs)).toContain('review settlement failed')
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
  })
  test('a rotation whose replacing spawn leaves the state unwritable: the stop\'s state read fails, is logged, and the settle carries on', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], writesFailFromSpawn: 2 })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.tool.call({ tool: 'Read', file_path: 'a.ts' } as any)
    await mainTurnEnd($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop failed')
  })
})

describe('a reviewer stop with no session bound', () => {
  // The test engine cannot stage this: a tool.call hook that throws is skipped, and the plugin then sees "no implementation for tool.call". So the stop is staged with a hand-made `$` and the error as the engine throws it.
  const NO_SESSION_BOUND = Object.assign(new Error(NO_SESSION_BOUND_MESSAGE), { name: 'HooksError' })
  const dollar = (reject: unknown) => {
    const logs: string[] = []
    const calls: unknown[] = []
    const $ = { tool: { call: (e: unknown) => (calls.push(e), Promise.reject(reject)) }, clock: { after: () => ({ cancel: () => undefined }) }, ui: { log: (text: string) => logs.push(text) } } as any
    return { $, logs, calls }
  }
  // The stop is not awaited, so its rejection is handled a few microtasks after the helper resolves.
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  test('the engine\'s no-session-bound error is logged as one plain line with no stack', async () => {
    const { $, logs, calls } = dollar(NO_SESSION_BOUND)
    await register.stopReviewer($, 'ag1', false)
    await settled()
    expect(calls).toEqual([{ tool: 'TaskStop', task_id: 'ag1' }])
    expect(logs).toEqual(['auditor: reviewer stop skipped: no session is bound in this mode'])
  })

  test('any other error is logged as a failure with its stack', async () => {
    const { $, logs } = dollar(new Error('tool unavailable'))
    await register.stopReviewer($, 'ag1', false)
    await settled()
    expect(logs.length).toBe(1)
    expect(logs[0]).toContain('auditor: reviewer stop failed')
    expect(logs[0]).toContain('tool unavailable')
    expect(logs[0]).toContain('at ')
  })
})

describe('a reviewer stop is checked against the agent list and retried once', () => {
  const listed = (status: string) => [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', status }]
  // The agent list shows ag1 as `status` until `taken` stops have been made, and not at all after.
  const staysUntil = (taken: number, status = 'idle') => (stops: number) => (stops >= taken ? [] : listed(status))
  const leftRunning = (seen: { logs: { text: string }[] }) => debugLines(seen, 'left running')
  const retried = (seen: { logs: { text: string }[] }) => debugLines(seen, 'stopping it once more')
  // A rotation: the reviewer's context passes the threshold, its review settles, and the settle stops it.
  const rotated = async ($: any): Promise<void> => {
    await workerTurn($)
    STEP_USAGE = { ...USAGE, input_tokens: 45_001 }
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await drained()
  }

  test('a stop the engine refuses is issued once more, and a retry the engine takes logs no left-running line', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task', stopRefusals: 1 })
    await rotated($)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(retried(seen).length).toBe(1)
    expect(leftRunning(seen)).toEqual([])
  })

  test('a stop the engine refuses twice logs one line naming the reviewer as left running, and issues no third stop', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task' })
    await rotated($)
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(leftRunning(seen)).toEqual(['auditor: reviewer ag1 left running: two stops did not end it'])
  })

  // The engine's own answer to a stop of an id that is no task: a reviewer already gone.
  const NO_TASK = 'No task found with ID: ag1'

  test('a stop the engine refuses with no task found is not issued again and logs no left-running line', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: NO_TASK })
    await rotated($)
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(retried(seen)).toEqual([])
    expect(leftRunning(seen)).toEqual([])
    expect(debugLines(seen, 'reviewer stop refused').length).toBe(1)
  })

  test('a stop whose error result says no task found is not issued again and logs no left-running line', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], tools: { TaskStop: { text: `<tool_use_error>${NO_TASK}</tool_use_error>`, isError: true } } })
    await rotated($)
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(retried(seen)).toEqual([])
    expect(leftRunning(seen)).toEqual([])
  })

  test('a retry the engine answers with no task found logs no left-running line', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefusalReasons: ['no such task', NO_TASK] })
    await rotated($)
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(retried(seen).length).toBe(1)
    expect(leftRunning(seen)).toEqual([])
  })

  for (const reason of ['No task found with ID: ag7', 'permission denied: No task found with ID: ag1 was not looked up', 'No task found with ID: ag1 and more']) {
    test(`a refusal that is not the no-task-found answer for this id (${reason}) is retried and then logged as left running`, ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: reason })
      await rotated($)
      await workerTurn($, 'Second.')
      await drained()
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
      expect(leftRunning(seen)).toEqual(['auditor: reviewer ag1 left running: two stops did not end it'])
    })
  }

  for (const status of ['idle', 'running', 'waiting', 'pending']) {
    test(`a stop after which the list still shows the reviewer ${status} is issued once more, and a retry the list then shows ended logs no left-running line`, ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agentsAfterStops: staysUntil(2, status) })
      await rotated($)
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
      expect(retried(seen).length).toBe(1)
      expect(leftRunning(seen)).toEqual([])
    })
  }

  test('a reviewer the list shows not ended after both stops is logged as left running once, and stopped no third time', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agentsAfterStops: () => listed('idle') })
    await rotated($)
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
    expect(leftRunning(seen)).toEqual(['auditor: reviewer ag1 left running: two stops did not end it'])
  })

  for (const status of ['killed', 'completed', 'failed']) {
    test(`a stopped reviewer the list shows ${status} is not stopped again`, ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agentsAfterStops: () => listed(status) })
      await rotated($)
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(retried(seen)).toEqual([])
      expect(leftRunning(seen)).toEqual([])
    })
  }

  test('a stopped reviewer absent from the list is not stopped again', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agentsAfterStops: () => [] })
    await rotated($)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(retried(seen)).toEqual([])
  })

  test('a list read that rejects leaves the stop alone and is logged', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], listFailsAfterStop: true, agentsAfterStops: () => listed('idle') })
    await rotated($)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(JSON.stringify(seen.logs)).toContain('agent list')
    expect(leftRunning(seen)).toEqual([])
  })

  test('a stop whose call throws is logged as failed and not retried', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], toolThrows: 'TaskStop', agentsAfterStops: () => listed('idle') })
    await rotated($)
    await drained()
    expect(seen.stops.length).toBe(1)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop failed')
    expect(retried(seen)).toEqual([])
  })

  test('a retry does not stop an id that became the current reviewer since the first stop', ON, async ($, on) => {
    const check = gate()
    const reached = gate()
    const seen = engine(on, { reviewerIds: ['ag1', 'ag1'], stopRefuses: 'no such task', stopRefusals: 1, listHold: { until: check.until, reached: reached.open } })
    await workerTurn($)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await reached.until
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    check.open()
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(retried(seen)).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
  })

  describe('nothing waits on the check', () => {
    test('a settle that rotates the reviewer completes, and spawns the next, while the check is held', ON, async ($, on) => {
      const check = gate()
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], listHold: { until: check.until } })
      await rotated($)
      await workerTurn($, 'Second.')
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(seen.spawns.length).toBe(2)
      check.open()
      await drained()
    })

    test('a dispatch whose brief is refused completes, and spawns the next reviewer, while the check is held', ON, async ($, on) => {
      const check = gate()
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], sendFails: 'ag1', listHold: { until: check.until } })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await workerTurn($, 'Second.')
      await drained()
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(seen.spawns.length).toBe(2)
      check.open()
      await drained()
    })

    test('the toggle completes while the check is held', ON, async ($, on) => {
      const check = gate()
      const seen = engine(on, { reviewerIds: ['ag1'], listHold: { until: check.until } })
      await workerTurn($)
      await $.command.run({ command: 'auditor', args: 'off' } as any)
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(seen.conversation.off).toBe(true)
      check.open()
      await drained()
    })
  })

  test('a session end issues its stop and checks nothing, so a refused stop is not retried', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task', agentsAfterStops: () => listed('idle') })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    const lists = seen.listCalls
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.listCalls).toBe(lists)
    expect(retried(seen)).toEqual([])
    expect(leftRunning(seen)).toEqual([])
  })
})

describe('a reviewer the auditor forgets', () => {
  test('a session end with a stored reviewer stops it once, by its id, before the session\'s log is written, and starts no worker turn', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    const written = logWrites(seen).length
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.stopWrites).toEqual([written])
    expect(logWrites(seen).length).toBeGreaterThan(written)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear' })
    expect(seen.prompts).toEqual(['fix the parser'])
  })

  for (const reason of ['prompt_input_exit', 'other']) {
    test(`a session end with reason ${reason} issues no stop and logs one plain line that the exiting process ends the reviewer`, ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(stop)
      await $.session.end({ reason, sessionId: 's1' } as any)
      expect(seen.toolCalls.filter((c: any) => c.tool === 'TaskStop')).toEqual([])
      expect(debugLines(seen, 'exiting')).toEqual(['auditor: the session is exiting, which ends the reviewer with it, so it is not stopped'])
      expect(seen.conversation.reviewer).toBeUndefined()
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: `session ended: ${reason}` })
    })
  }

  test('a session end with reason resume stops the reviewer as a clear does', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.session.end({ reason: 'resume', sessionId: 's1' } as any)
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a session end with no stored reviewer stops nothing', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.stops).toEqual([])
  })

  test('a session end whose stop is refused is logged, and the session end still forgets the reviewer and writes its log', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task' })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop refused')
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear' })
  })

  test('a session end whose stop throws is logged, and the session end still forgets the reviewer and writes its log', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], toolThrows: 'TaskStop' })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop failed')
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear' })
  })

  test('a session end needs no state write after its reset: a write refused after the reset leaves the stop and the review log intact', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    seen.stateWritesFailAt = seen.stateWriteAttempts + 2
    expect(await $.session.end({ reason: 'clear', sessionId: 's1' } as any)).toEqual({ sessionId: 's1' })
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear' })
  })

  test('a session end whose reset write fails still stops the stored reviewer, logs its open review as incomplete from the state as it stood, and reaches next', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(stop)
    seen.stateWritesFailAt = seen.stateWriteAttempts + 1
    expect(await $.session.end({ reason: 'clear', sessionId: 's1' } as any)).toEqual({ sessionId: 's1' })
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(JSON.stringify(seen.logs)).toContain('session end failed')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear' })
  })

  test('a refused brief whose replacing spawn leaves the state unwritable: the stop\'s state read fails, is logged, and the dispatch carries on', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'], writesFailFromSpawn: 2 })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([])
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop failed')
  })

  test('a refused brief stops the reviewer it was refused by, once, after the spawn that replaces it, and starts no worker turn', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
    expect(seen.prompts).toEqual([])
  })

  test('a refused brief whose replacing spawn is refused stops the refused reviewer after the refusal', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'], spawnDeniesFrom: 2 })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
  })

  test('a refused brief whose replacing spawn throws stops the refused reviewer after the throw', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'], spawnThrowsFrom: 2 })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
  })

  test('a respawn under the refused id makes no stop: the id is the current reviewer\'s', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag1'] })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.spawns.length).toBe(2)
    expect(seen.stops).toEqual([])
  })

  test('a refused stop on the refused-brief path is logged, and the dispatch still spawns the replacement', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'], stopRefuses: 'no such task' })
    await workerTurn($)
    await step($, 'more')
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(seen.spawns.length).toBe(2)
    expect(JSON.stringify(seen.logs)).toContain('reviewer stop refused')
  })
})

describe('the reviewer\'s compaction', () => {
  // A compaction the plugin raises over one message, since a compaction leaves at least one; with the instructions and the agent whose conversation it compacts, when given.
  const ONE_MESSAGE = [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }]
  const compacting = (fields: { instructions?: string; agentId?: string } = {}) => ({ trigger: 'plugin' as const, messages: ONE_MESSAGE, ...fields })

  test('the reviewer is registered with a 100,000-token auto-compaction window', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.registered[0]).toMatchObject({ name: 'reviewer', autoCompactWindow: 100_000 })
  })

  test('a compaction of the reviewer keeps the instructions it came with, and appends what the reviewer keeps', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.compact(compacting({ instructions: 'keep the plan', agentId: 'ag1' }))
    expect(seen.compactions[0].instructions.startsWith('keep the plan\n\nYou are the auditor reviewer. Keep:')).toBe(true)
  })

  test('a compaction of the reviewer with no instructions of its own is told what the reviewer keeps', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.compact(compacting({ agentId: 'ag1' }))
    expect(seen.compactions[0].instructions.startsWith('You are the auditor reviewer. Keep:')).toBe(true)
  })

  test('a compaction of the reviewer keeps the user\'s instructions with where they were given, drops quiet reviews, and asks it to keep neither its notes nor open disagreements', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.compact(compacting({ agentId: 'ag1' }))
    const told = seen.compactions[0].instructions
    expect(told).toContain('Keep: every instruction, rule and preference of the user you have found, with where it was given.')
    expect(told).toContain('Drop: the details of reviews that found nothing to note')
    expect(told).not.toMatch(/disagree|dispute/)
    expect(told).not.toMatch(/note you gave|each note|your notes/)
  })

  test('a compaction with no agent id, or of an agent that is not a reviewer, passes its instructions unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.session.compact(compacting({ instructions: 'keep the plan' }))
    await $.session.compact(compacting({ instructions: 'keep the plan', agentId: 'sub1' }))
    await $.session.compact(compacting())
    expect(seen.compactions.map(e => e.instructions)).toEqual(['keep the plan', 'keep the plan', undefined])
  })
})

describe('a compaction of the reviewer keeps the review\'s place', () => {
  const ONE_MESSAGE = [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }]
  const compacting = (agentId: string) => ({ trigger: 'auto' as const, messages: ONE_MESSAGE, agentId }) as any
  const KEEPS = 'You are the auditor reviewer. Keep: every instruction, rule and preference of the user you have found, with where it was given. Drop: the details of reviews that found nothing to note.'
  const CARRY = 'Carry the findings you have so far in this review, with their evidence, in the summary.'
  const block = (n: number, body: string) => `[${n}] ${body}\n\n`
  // Review 11 as the reviewer meets it: a record of 150 entries of 216 characters, of which a page holds 71, then 71 more, then the last 8, and three live entries, numbered after the record's as they were recorded.
  const REVIEW_11 = {
    dispatches: 11,
    reviewer: { id: 'ag1', model: 'm' },
    reviewerIds: ['ag1'],
    review: { number: 11, record: Array.from({ length: 150 }, (_, i) => block(i + 1, 'x'.repeat(216))), dispatchedAt: 1, nothingWakes: false, briefTo: 'stored', briefedId: 'ag1' },
    record: { blocks: [block(151, 'ASSISTANT: one'), block(152, 'ASSISTANT: two'), block(153, 'ASSISTANT: three')] },
  }
  // The `from` a page's header names for the page after it.
  const nextOf = (page: string): number => Number(/next page: from=(\d+)/.exec(page)?.[1])
  // The compaction's instructions when the reviewer is told nothing of where it stopped reading.
  const NO_PLACE = `${KEEPS}\n\nReview 11 is open. ${CARRY}`

  test('replaying review 11\'s calls (record from 1, record from 72, live from 1), the instructions name the review, the entry after the second record page, the entry after the first live page, and the line that carries the findings', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: REVIEW_11 })
    expect(await entriesOf($, { which: 'record' })).toContain('entries 1-71 of 150\nnext page: from=72\n')
    const second = await entriesOf($, { which: 'record', from: 72 })
    expect(second).toContain('entries 72-142 of 150\nnext page: from=143\n')
    expect(await entriesOf($, { which: 'live' })).toContain('entries 151-153 of 153')
    await $.session.compact(compacting('ag1'))
    const told: string = seen.compactions[0].instructions
    expect(told.startsWith(KEEPS)).toBe(true)
    expect(told).toContain('Review 11 is open.')
    expect(told).toContain(`record from=${nextOf(second)}`)
    expect(told).toContain('live from=154')
    expect(told).toContain(CARRY)
  })

  test('the place is the page after the last one served, not the furthest: a page read again, or from the middle, moves it', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: REVIEW_11 })
    await entriesOf($, { which: 'record' })
    await entriesOf($, { which: 'record', from: 72 })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toContain('record from=143')
    await entriesOf($, { which: 'record' })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[1].instructions).toContain('record from=72')
    const middle = await entriesOf($, { which: 'record', from: 40 })
    await $.session.compact(compacting('ag1'))
    expect(nextOf(middle)).toBeGreaterThan(40)
    expect(seen.compactions[2].instructions).toContain(`record from=${nextOf(middle)}`)
  })

  test('each list keeps its own place, whichever was served last', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: REVIEW_11 })
    await entriesOf($, { which: 'live' })
    await entriesOf($, { which: 'record' })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toContain('record from=72, live from=154.')
  })

  test('a call that serves no page leaves the place as it was and writes nothing: a from past the end, one that is not a whole number, a which that is neither list', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: REVIEW_11 })
    expect(await entriesOf($, { which: 'record', from: 151 })).toBe('Record of auditor review 11 holds entries 1-150; there are none from entry 151 on.')
    expect(await entriesOf($, { which: 'record', from: 1.5 })).toBe('from must be a whole entry number, 1 or more')
    expect(await entriesOf($, { which: 'both' } as any)).toBe('which must be record or live')
    expect(seen.conversation).toBeUndefined()
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toBe(NO_PLACE)
  })

  test('a live list with nothing recorded serves no page, so it leaves no place', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...REVIEW_11, record: { blocks: [] } } })
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(11))
    expect(seen.conversation).toBeUndefined()
    await entriesOf($, { which: 'record' })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toContain('record from=72.')
    expect(seen.compactions[0].instructions).not.toContain('live from')
  })

  test('a place that cannot be written costs the place and never the page: the page is served, the failure is recorded with its stack, and the instructions name the review alone', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: REVIEW_11, writeRefusedWhen: c => c.review?.place !== undefined })
    expect(await entriesOf($, { which: 'record' })).toContain('entries 1-71 of 150')
    const failed = debugLines(seen, 'review place failed')
    expect(failed.length).toBe(1)
    expect(failed[0]).toMatch(/\n\s+at /)
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toBe(NO_PLACE)
  })

  test('a review that settles between the call and the write of its place stays closed, and the page is served', ON, async ($, on) => {
    const armed = { on: false }
    const held = gate()
    const reached = gate()
    const seen = engine(on, { holdWrite: { when: () => armed.on, until: held.until, reached: reached.open } })
    await workerTurn($)
    armed.on = true
    const serving = entriesOf($, { which: 'record' })
    await reached.until
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    held.open()
    expect(await serving).toContain('entries 1-1 of 1')
    await drained()
    expect(seen.conversation.review).toBeUndefined()
  })

  test('the compaction of a reviewer that is no longer the stored one is what the reviewer keeps, with the stored reviewer\'s review open', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...REVIEW_11, reviewer: { id: 'ag2', model: 'm' }, reviewerIds: ['ag1', 'ag2'], review: { ...REVIEW_11.review, place: { record: 72 } } } })
    await $.session.compact(compacting('ag1'))
    await $.session.compact(compacting('ag2'))
    expect(seen.compactions[0].instructions).toBe(KEEPS)
    expect(seen.compactions[1].instructions).toContain('Review 11 is open.')
    expect(seen.compactions[1].instructions).toContain('record from=72.')
  })

  test('a precompute of the reviewer is skipped, since the engine would keep its summary for a compaction that may come once the review is over, and the compaction itself names the review and its place', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...REVIEW_11, review: { ...REVIEW_11.review, place: { record: 72, live: 154 } } } })
    const precomputed = await $.session.compact({ ...compacting('ag1'), trigger: 'precompute' })
    expect(typeof precomputed.skip).toBe('string')
    expect(seen.compactions).toEqual([])
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions.map(e => e.trigger)).toEqual(['auto'])
    expect(seen.compactions[0].instructions).toContain('Review 11 is open.')
    expect(seen.compactions[0].instructions).toContain('record from=72, live from=154.')
  })

  test('a precompute of the reviewer is skipped with no review open too, and one of an agent that is not a reviewer, or of the main conversation, is passed on as it came', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...REVIEW_11, review: undefined } })
    const precomputed = await $.session.compact({ ...compacting('ag1'), trigger: 'precompute' })
    expect(typeof precomputed.skip).toBe('string')
    await $.session.compact({ ...compacting('sub1'), trigger: 'precompute', instructions: 'keep the parser notes' })
    await $.session.compact({ trigger: 'precompute', messages: ONE_MESSAGE, instructions: 'keep the parser notes' } as any)
    expect(seen.compactions.map(e => [e.trigger, e.agentId, e.instructions])).toEqual([
      ['precompute', 'sub1', 'keep the parser notes'],
      ['precompute', undefined, 'keep the parser notes'],
    ])
  })

  test('the place goes with its review: the review that settles leaves none, and the next review starts with none', ON, async ($, on) => {
    const seen = engine(on)
    // Three entries of 10,000 bytes: one to a page, and all three within one review's 40,000 bytes.
    for (let i = 0; i < 3; i++) await $.prompt.submit(COMPOSER('é'.repeat(5000) + i))
    await $.classic.Stop(stop)
    await entriesOf($, { which: 'record' })
    await entriesOf($, { which: 'record', from: 2 })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[0].instructions).toContain('Review 1 is open.')
    expect(seen.compactions[0].instructions).toContain('record from=3')
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(seen.conversation.review).toBeUndefined()
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[1].instructions).toBe(KEEPS)
    await workerTurn($, 'Second.')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    await $.session.compact(compacting('ag1'))
    expect(seen.compactions[2].instructions).toBe(`${KEEPS}\n\nReview 2 is open. ${CARRY}`)
  })
})

describe('the /auditor command', () => {
  // The command's answer to `args`; bare when none is given.
  const run = async ($: any, args = ''): Promise<string | undefined> => (await $.command.run({ command: 'auditor', args })).text
  // The answer's first line: the label the footer draws. The popup's rows follow it (see the cost tests).
  const label = async ($: any, args = ''): Promise<string | undefined> => (await run($, args))?.split('\n')[0]

  test('the command is registered as immediate, with an on, off, memory, state or model argument hint', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    expect(seen.commands.find(c => c.name === 'auditor')).toMatchObject({ name: 'auditor', immediate: true, argumentHint: '[on|off|memory|state|model [name]]' })
  })

  test('bare, the command says whether the reviewer is on, as the footer button does', ON, async ($, on) => {
    engine(on)
    otherMods(on)
    expect(await label($)).toBe('auditor on')
    await buttonReads(await mountMode($), 'on')
  })

  test('off turns the reviewer off: the next worker turn end dispatches no review, a tool call is not recorded, and the footer reads off', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    expect(await label($, 'off')).toBe('auditor off')
    await $.tool.call(WORKER_CALL('Bash', { command: 'pwd' }))
    await workerTurn($)
    expect(seen.spawns.length).toBe(0)
    expect(seen.sends.length).toBe(0)
    expect(seen.conversation.record.blocks.length).toBe(2)
    await buttonReads(await mountMode($), 'off')
  })

  test('on after off starts an empty record: the next turn end dispatches a review whose record holds only the entries after the switch', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('before off'))
    expect(await label($, 'off')).toBe('auditor off')
    await $.prompt.submit(COMPOSER('while off'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'ls' }))
    expect(await label($, 'on')).toBe('auditor on')
    await $.prompt.submit(COMPOSER('after on'))
    await workerTurn($)
    expect(seen.spawns.length).toBe(1)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'USER: after on', 'ASSISTANT: working'))
  })

  test('off twice is idempotent: each answers off, the argument is read whatever its case or spacing, and nothing is dispatched', ON, async ($, on) => {
    const seen = engine(on)
    expect(await label($, 'off')).toBe('auditor off')
    expect(await label($, ' OFF ')).toBe('auditor off')
    await workerTurn($)
    expect(seen.spawns.length).toBe(0)
    expect(await label($)).toBe('auditor off')
  })

  test('an argument that is none of on, off, memory, state and model is refused with its usage, which names state, and changes nothing', ON, async ($, on) => {
    engine(on)
    expect(await run($, 'bogus')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
    expect(await run($, 'state bogus')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
    expect(await run($, 'statefoo')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
    expect(await label($)).toBe('auditor on')
  })

  test('after a failed review, bare reads auditor failing, and a switch off and then on clears the failure', ON, async ($, on) => {
    engine(on)
    await workerTurn($)
    await turnFailed($, 'ag1')
    expect(await label($)).toBe('auditor failing')
    expect(await label($, 'off')).toBe('auditor off')
    expect(await label($, 'on')).toBe('auditor on')
  })
})

describe('/auditor state', () => {
  const state = async ($: any, args = 'state'): Promise<string> => (await $.command.run({ command: 'auditor', args })).text
  const lines = async ($: any, args = 'state'): Promise<string[]> => (await state($, args)).split('\n')
  // The user's Esc on a turn the worker had started.
  const aborted = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
  // 14:32 on a day of November, built from local parts so the test holds in any time zone.
  const AT = new Date(2026, 10, 9, 14, 32).getTime()
  const ONE_ENTRY = { record: { blocks: ['[1] USER: fix the parser\n\n'] } }

  test('a conversation just begun prints nothing recorded as what holds the gate, then every field', ON, async ($, on) => {
    engine(on)
    expect(await state($)).toBe(
      [
        'gate: holds: nothing recorded',
        'off: no',
        'open review: none',
        'record entries: 0',
        'interrupt mark: no',
        'held notes: 0',
        'failing: no',
        'turn start: none',
        'mid-turn: no',
        'dispatches: 0',
        'epoch: 0',
        'last completed review: none',
        'session: s1',
      ].join('\n'),
    )
  })

  test('a review open is what holds the gate: its number is the verdict, and its number and age are its field, beside the dispatch count', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await drained()
    seen.clock = seen.conversation.review.dispatchedAt + 5 * 60_000 + 3
    const printed = await lines($)
    expect(printed[0]).toBe('gate: holds: review 1 open')
    expect(printed).toContain('open review: 1, 5 min old')
    expect(printed).toContain('dispatches: 1')
  })

  test('off, it still prints, with off as what holds the gate and the epoch the switch moved', ON, async ($, on) => {
    engine(on)
    await $.prompt.submit(COMPOSER('fix'))
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    const printed = await lines($)
    expect(printed[0]).toBe('gate: holds: off')
    expect(printed).toContain('off: yes')
    expect(printed).toContain('epoch: 1')
  })

  test('a failed review inside its wait prints the time of its next try as what holds the gate, and its cause; the next turn end dispatches nothing, and the user\'s own prompt makes it dispatch, at its own end', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...ONE_ENTRY, dispatches: 2, failing: 'engine error', failures: 2, failingSince: AT, failedAt: AT } })
    seen.clock = AT + 3 * 60_000
    let printed = await lines($)
    expect(printed[0]).toBe('gate: holds: backoff after a failed review, next try 2026-11-09 14:42')
    expect(printed).toContain('failing: yes, cause engine error')
    expect(printed).toContain('turn start: none')
    await workerTurn($, 'More.')
    expect(seen.spawns.length).toBe(0)
    await $.prompt.submit(COMPOSER('go on'))
    printed = await lines($)
    expect(printed[0]).toBe('gate: dispatch')
    expect(printed).toContain('failing: yes, cause engine error')
    expect(printed).toContain('turn start: user')
    expect(printed).toContain('mid-turn: yes')
    await $.classic.Stop(stop)
    expect(seen.spawns.length).toBe(1)
  })

  test('a failed review that will not clear on its own prints that it waits for the user\'s own prompt or the toggle, whatever the clock reads', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...ONE_ENTRY, dispatches: 1, failing: 'stuck', failures: 1, failingSince: AT, failedAt: AT } })
    seen.clock = AT + 3 * 86_400_000
    const printed = await lines($)
    expect(printed[0]).toBe("gate: holds: failed review that will not clear on its own, waits for the user's own prompt or the toggle")
    expect(printed).toContain('failing: yes, cause stuck')
  })

  test('held notes are what holds the gate, with their count in the verdict and in their field', ON, async ($, on) => {
    engine(on, { stateSeed: { ...ONE_ENTRY, pendingNotes: [{ number: 1, text: 'a' }, { number: 2, text: 'b' }] } })
    const printed = await lines($)
    expect(printed[0]).toBe('gate: holds: 2 held notes')
    expect(printed).toContain('held notes: 2')
    expect(printed).toContain('record entries: 1')
  })

  test('after the user stops a turn it prints the interrupt mark as what holds the gate, and the user\'s next prompt lifts it', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await aborted($)
    let printed = await lines($)
    expect(printed[0]).toBe('gate: holds: interrupt mark')
    expect(printed).toContain('interrupt mark: yes')
    expect(printed).toContain('record entries: 3')
    expect(seen.spawns.length).toBe(0)
    await $.prompt.submit(COMPOSER('second'))
    printed = await lines($)
    expect(printed[0]).toBe('gate: dispatch')
    expect(printed).toContain('interrupt mark: no')
    await $.classic.Stop(stop)
    expect(seen.spawns.length).toBe(1)
  })

  test('it prints the last completed review\'s date and time, and the session id', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { ...ONE_ENTRY, last: { at: AT, note: true } } })
    seen.session = 'ae9e0eed'
    const printed = await lines($)
    expect(printed).toContain('last completed review: 2026-11-09 14:32')
    expect(printed).toContain('session: ae9e0eed')
  })

  test('it prints one line per kept standing quote after the gate\'s lines, each clipped to 120 characters, and none while no quote is kept', ON, async ($, on) => {
    engine(on)
    expect((await lines($)).filter(line => line.includes(' quote: '))).toEqual([])
    await $.prompt.submit(COMPOSER('You are the manager of acme.'))
    await $.prompt.submit(COMPOSER(`From now on, ${'x'.repeat(150)}`))
    const printed = await lines($)
    expect(printed.slice(-3)).toEqual(['session: s1', 'role quote: You are the manager of acme.', `standing quote: From now on, ${'x'.repeat(107)} …+43 characters`])
  })

  test('it changes nothing: the conversation is as it was, and no conversation, store or file write is made', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await drained()
    const before = structuredClone(seen.conversation)
    const [attempts, stored, files] = [seen.stateWriteAttempts, seen.storeWrites.length, seen.writes.length]
    await state($)
    await state($, 'STATE')
    expect(seen.conversation).toEqual(before)
    expect(seen.stateWriteAttempts).toBe(attempts)
    expect(seen.storeWrites.length).toBe(stored)
    expect(seen.writes.length).toBe(files)
  })

  test('the argument is read whatever its case or spacing', ON, async ($, on) => {
    engine(on)
    expect(await state($, ' STATE ')).toBe(await state($))
  })

  test('a clock that cannot be read leaves the open review\'s age unread and is recorded, and the rest still prints', ON, async ($, on) => {
    const seen = engine(on, { clockFails: true, stateSeed: { ...ONE_ENTRY, review: { number: 3, record: [], dispatchedAt: 1000, nothingWakes: false } } })
    const printed = await lines($)
    expect(printed[0]).toBe('gate: holds: review 3 open')
    expect(printed).toContain('open review: 3, age unread')
    expect(printed).toContain('session: s1')
    expect(debugLines(seen, 'state clock read failed').length).toBe(1)
  })
})

describe('the escalation push', () => {
  const ESCALATION = 'Escalation: Disagreement on auth. Escalating.'
  // The PushNotification calls the plugin has made, as the mock recorded them.
  const pushes = (seen: { toolCalls: any[] }): any[] => seen.toolCalls.filter(call => call.tool === 'PushNotification')

  test('an escalation pushes one proactive notification of its first line as its review settles, beside the toast', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', ESCALATION)
    expect(pushes(seen)).toMatchObject([{ message: `auditor escalated: ${ESCALATION}`, status: 'proactive' }])
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    // The plugin's own push is not a worker entry, so it summons no review.
    expect(seen.sends.length).toBe(0)
    expect(seen.spawns.length).toBe(1)
  })

  test('an escalation and a plain note each go to main as sent, the plugin submits nothing for either, and each log says delivered', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', ESCALATION)
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag1', 'a.ts:4 idle.')
    expect(toMain(seen)).toEqual([FRAMED(1, ESCALATION), FRAMED(2, 'a.ts:4 idle.')])
    expect(seen.prompts).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ note_delivered: true, escalation: true })
    expect(logOf(seen, LOG_2)).toMatchObject({ note_delivered: true, escalation: false })
  })

  test('a push is cut at 180 characters, with the cut counted after them', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', `Escalation: ${'x'.repeat(300)}`)
    // 'auditor escalated: Escalation: ' is 31 characters, so 149 of the escalation's own fit, and the 151 cut are counted.
    expect(pushes(seen)).toMatchObject([{ message: `auditor escalated: Escalation: ${'x'.repeat(149)} …+151 characters` }])
  })

  test('a push carries only the first line of a multi-line escalation', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', `${ESCALATION}\nWorker: validate in handlers. Me: middleware.`)
    expect(pushes(seen)).toMatchObject([{ message: `auditor escalated: ${ESCALATION}` }])
  })

  test('a plain note and a quiet answer push nothing', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'a.ts:4 swallows it.')
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(pushes(seen)).toEqual([])
    expect(seen.toasts).toEqual([])
  })

  test('a push that throws is logged to debug, and the escalation still settles: its toast shows and its note reaches the worker', ON, async ($, on) => {
    const seen = engine(on, { toolThrows: 'PushNotification' })
    await workerTurn($)
    await turnEnded($, 'ag1', ESCALATION)
    expect(debugLines(seen, 'escalation push failed').length).toBe(1)
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', escalation: true })
    expect(toMain(seen)).toEqual([FRAMED(1, ESCALATION)])
  })

  test('two identical escalations in flight at once: each push leaves the flight count when its own call settles, so neither is a worker entry', ON, async ($, on) => {
    const first = gate()
    const second = gate()
    const seen = engine(on, { toolHolds: { tool: 'PushNotification', untils: [first.until, second.until] } })
    await workerTurn($)
    await turnEnded($, 'ag1', ESCALATION)
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag1', ESCALATION)
    await drained()
    expect(pushes(seen).length).toBe(2)
    // The first push settles while the second is still in flight, and the second settles after it.
    first.open()
    await drained()
    second.open()
    await drained()
    await mainTurnEnd($)
    await workerTurn($, 'Third.')
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(3, 'ASSISTANT: working'))
  })
})


describe('rc regression tests', () => {
  test('a reviewer its spawn hook stood in is not given up as a spawn that never started: past ten minutes its review lapses as one that never finished', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: {
        dispatches: 1,
        reviewer: { id: 'ag1', model: 'm' },
        reviewerIds: ['ag1'],
        review: { number: 1, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false },
        spawnsInFlight: [{ brief: 'a brief', epoch: 0, number: 1, startedAt: 1000, id: 'ag1', model: 'm' }],
      },
    })
    seen.clock = 1000 + TEN_MINUTES + 1 - STOP_READS
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.failing).toBe('no finish')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer did not finish in 10 minutes' })
  })

  test('a reviewer its spawn hook stood in settles with its note while its review is under ten minutes old', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: {
        dispatches: 1,
        reviewer: { id: 'ag1', model: 'm' },
        reviewerIds: ['ag1'],
        review: { number: 1, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false },
        spawnsInFlight: [{ brief: 'a brief', epoch: 0, number: 1, startedAt: 1000, id: 'ag1', model: 'm' }],
      },
    })
    seen.clock = 1000 + TEN_MINUTES - STOP_READS
    await workerTurn($, 'Second.')
    await drained()
    expect(seen.stops).toEqual([])
    expect(seen.conversation.failing).toBeUndefined()
    await turnEnded($, 'ag1', 'a.ts:4 swallows the error.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 swallows the error.' })
  })

  test('a spawn whose review was given up at a turn end is stopped when it lands late, and the reviewer spawned since stays', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(COMPOSER('again'))
    await $.classic.Stop(stop)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn did not settle in 10 minutes' })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    held.land()
    await stopping
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag2'])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
  })
})


describe('rc session end ids', () => {
  test('a /clear keeps the reviewer markers, so a pre-/clear reviewer\'s end-of-run notice is still consumed', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: {
        dispatches: 1,
        reviewer: { id: 'ag1', model: 'm' },
        reviewerIds: ['ag1'],
        reviewerNames: ['auditor-sam'],
        review: { number: 1, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false },
        spawnsInFlight: [{ brief: 'a brief', epoch: 0, number: 1, startedAt: 1000, id: 'ag1', model: 'm' }],
      },
    })
    await cleared($, seen)
    expect(seen.conversation.reviewerIds).toEqual(['ag1'])
    expect(seen.conversation.reviewerNames).toEqual(['auditor-sam'])
    expect(await $.session.receive({ text: END_NOTICE('auditor-sam'), origin: { kind: 'peer' as const, teammate: 'auditor-sam', isVerified: true } } as any)).toEqual(CONSUMED)
  })
})

describe('the follow-up to a note written as the answer', () => {
  // Review 1's reviewer writes its note as its final answer, opening with the review's own line.
  const WRITTEN = FRAMED(1, 'a.ts:4 swallows it.')
  const ATTEMPT = 'review 1 wrote its note as its final answer'
  const UNSENT = 'review 1\'s follow-up could not be sent'
  const QUIET_LOGGED = 'sent no note, and its final answer was'
  // The sends that reached the bottom of the chain to a reviewer, as their address and text.
  const sentTo = (seen: { sends: { to: string; text: string }[] }) => seen.sends.map(s => ({ to: s.to, text: s.text }))
  const ONE_FOLLOW_UP = [{ to: 'ag1', text: followUpText(1) }]
  const pastRotation = { ...USAGE, input_tokens: 45_001 }
  const requestPast = async ($: any): Promise<void> => {
    STEP_USAGE = pastRotation
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
  }

  test('a turn end with no note booked, in an answer opening with the open review\'s line and a body, sends the reviewer one follow-up naming that review, unchanged by the gate, and logs the first answer once', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(sentTo(seen)).toEqual(ONE_FOLLOW_UP)
    expect(seen.sends[0].agentId).toBeUndefined()
    expect(debugLines(seen, ATTEMPT)).toEqual([`auditor: ${ATTEMPT}, so its reviewer is asked once to send it; the answer was: ${WRITTEN}`])
    expect(seen.conversation.review).toMatchObject({ number: 1, followedUp: true })
    expect(logOf(seen, LOG_1)).toBeUndefined()
    expect(toMain(seen)).toEqual([])
    expect(seen.toasts).toEqual([])
  })

  test('a padded quiet status after the review line gets the follow-up too', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, 'Nothing to note. The worker left a.ts:4 as it was.')))
    expect(sentTo(seen)).toEqual(ONE_FOLLOW_UP)
  })

  // Each answer lacks the trigger: no review line, another review's number, an empty body, or a body that is exactly the quiet status.
  for (const answer of ['a.ts:4 swallows it.', FRAMED(2, 'a.ts:4 swallows it.'), FRAMED(1, ''), FRAMED(1, 'Nothing to note.')]) {
    test(`a turn end answering ${JSON.stringify(answer)} sends no follow-up and settles the review`, ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', answer))
      expect(seen.sends).toEqual([])
      // Review 1 is settled: none is open or, where an empty body failed it, review 2 is, the retry the idle worker gets at once.
      expect(seen.conversation.review?.number).not.toBe(1)
      expect(debugLines(seen, ATTEMPT)).toEqual([])
    })
  }

  test('a booked note, or a turn that ends without an answer, sends no follow-up', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await noteSent($, 'a.ts:4 swallows it.')
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 swallows it.' })
    await workerTurn($, 'Second.')
    await $.turn.complete({ ...TURN_END('ag1', FRAMED(2, 'b.ts:1 cut off.')), isAborted: true, reason: 'aborted' })
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete' })
    expect(seen.sends.map(s => s.text)).not.toContain(followUpText(1))
    expect(seen.sends.map(s => s.text)).not.toContain(followUpText(2))
  })

  test('the follow-up is in flight until its call reaches the recorder, which leaves it out of the worker\'s record', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(seen.conversation.briefsInFlight).toContain(followUpText(1))
    await $.tool.call(WORKER_CALL('SendMessage', { to: 'ag1', message: followUpText(1) }))
    expect(seen.conversation.briefsInFlight).not.toContain(followUpText(1))
    expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(1))
  })

  test('while its follow-up is out the review stays open: no review is dispatched, its entries stay out of the record, and a reviewer past rotation is not retired', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestPast($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    await workerTurn($, 'Second.')
    await drained()
    expect(sentTo(seen)).toEqual(ONE_FOLLOW_UP)
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.review).toMatchObject({ number: 1, followedUp: true })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.record.blocks.length).toBe(1)
    expect(seen.stops).toEqual([])
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_OF(1, 'ASSISTANT: working'))
  })

  test('a note sent after the follow-up is admitted and booked, and settles the review complete with it', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(await noteSent($, 'a.ts:4 swallows it.')).toEqual({ isDelivered: true })
    expect(toMain(seen)).toEqual([WRITTEN])
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 swallows it.', note_delivered: true })
    expect(sentTo(seen)).toEqual(ONE_FOLLOW_UP)
  })

  for (const [second, logged] of [[WRITTEN, true], ['Nothing to note.', false]] as const) {
    test(`a second turn end answering ${JSON.stringify(second)} gets no second follow-up and settles the review complete and quiet, ${logged ? 'with' : 'without'} its answer in the debug log`, ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', WRITTEN))
      await $.turn.complete(TURN_END('ag1', second))
      expect(sentTo(seen)).toEqual(ONE_FOLLOW_UP)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.failing).toBeUndefined()
      expect(debugLines(seen, QUIET_LOGGED).length).toBe(logged ? 1 : 0)
      expect(debugLines(seen, ATTEMPT).length).toBe(1)
    })
  }

  for (const [how, opts] of [['is refused', { sendFails: 'ag1' }], ['throws', { sendThrows: 'ag1' }]] as const) {
    test(`a follow-up whose send ${how} leaves flight and settles the review complete and quiet, with one line saying so, the first answer logged once, no resend, the failure cleared and the next review dispatched on an idle worker`, ON, async ($, on) => {
      const seen = engine(on, { ...opts, stateSeed: { failing: true } })
      await $.prompt.submit(COMPOSER('first'))
      await $.classic.Stop(stop)
      await mainTurnEnd($)
      await step($, 'more')
      await $.turn.complete(TURN_END('ag1', WRITTEN))
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false, turn_end: { answer: WRITTEN } })
      expect(debugLines(seen, UNSENT).length).toBe(1)
      expect(debugLines(seen, ATTEMPT).length).toBe(1)
      expect(debugLines(seen, QUIET_LOGGED)).toEqual([])
      // The settle cleared the failure before it dispatched; a brief that throws the same way fails review 2 afterwards.
      expect(seen.conversations.some(c => c.failing === undefined)).toBe(true)
      expect(seen.conversation.briefsInFlight).not.toContain(followUpText(1))
      // The follow-up once, then review 2's brief to the same reviewer, at once on the idle worker.
      expect(seen.sends.map(s => s.text).filter(t => t === followUpText(1)).length).toBe(1)
      expect(seen.sends.filter(s => s.text.includes('Review 2.')).length).toBe(1)
    })

    test(`a follow-up whose send ${how} stops a reviewer past rotation, as any settle does`, ON, async ($, on) => {
      const seen = engine(on, { ...opts, reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await requestPast($)
      await $.turn.complete(TURN_END('ag1', WRITTEN))
      await drained()
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(seen.conversation.reviewer).toBeUndefined()
    })
  }

  test('a reset while a delivered follow-up is in flight stops the reviewer again', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const ending = $.turn.complete(TURN_END('ag1', WRITTEN))
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    await ending
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag1'])
  })

  test('a reset while a failed follow-up\'s send is out leaves its settle closing nothing, with a debug line', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendFails: 'ag1', sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const ending = $.turn.complete(TURN_END('ag1', WRITTEN))
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    await ending
    expect(debugLines(seen, UNSENT).length).toBe(1)
    expect(debugLines(seen, 'ended a turn with no review in progress').length).toBe(1)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off' })
  })

  for (const [reset, run] of [['switched off', ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)], ['cleared', ($: any) => $.session.end({ reason: 'clear', sessionId: 's1' } as any)]] as const) {
    test(`a review ${reset} before its follow-up goes out gets none, and its reviewer's later turn end closes nothing`, ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { getHold: { when: c => c?.review?.followedUp === true, until: release.until, reached: reached.open } })
      await workerTurn($)
      const ending = $.turn.complete(TURN_END('ag1', WRITTEN))
      await reached.until
      await run($)
      release.open()
      await ending
      expect(seen.sends).toEqual([])
      expect(seen.conversation.briefsInFlight).not.toContain(followUpText(1))
      const logged = seen.files[LOG_1]
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      expect(seen.files[LOG_1]).toBe(logged)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete' })
      expect(seen.conversation.review).toBeUndefined()
    })
  }
})

describe('a note held after an interrupt', () => {
  // The engine's refusal of a send while the session is stopped, in the two measured wordings.
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const STOPPED_TEAMMATE = 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.'
  const BODY = 'a.ts:4 after the Esc.'
  const SLASH = (text: string, name: string) => ({ text, wait: false, origin: { kind: 'composer' as const }, command: { name, args: '' } })
  const PLUGIN_PROMPT = { text: 'another plugin speaking', wait: false, origin: { kind: 'plugin' as const, name: 'other' } } as any
  const WRITTEN = FRAMED(1, BODY)
  const HELD = 'so it is held for the user\'s next prompt'
  const pushes = (seen: any) => seen.toolCalls.filter((c: { tool: string }) => c.tool === 'PushNotification').map((c: { message: string }) => c.message)
  // The worker's turn ends aborted: the user pressed Esc.
  const abort = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
  // Review 1 is dispatched at the worker's Stop; the user then prompts and presses Esc.
  const interrupted = async ($: any) => {
    await workerTurn($)
    await $.prompt.submit(COMPOSER('carry on'))
    await abort($)
  }
  const switchOff = ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)
  const switchOn = ($: any) => $.command.run({ command: 'auditor', args: 'on' } as any)

  for (const [who, wording] of [['main', STOPPED_MAIN], ['a teammate', STOPPED_TEAMMATE]] as const) {
    test(`a note refused with the stopped-session wording naming ${who} is held while the interrupt mark is unset: the reviewer reads the engine's refusal, a resend is refused as a second note, and the review settles complete with it, not delivered`, ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: wording })
      await workerTurn($)
      expect(seen.conversation.interrupted).toBe(false)
      expect(await noteSent($, BODY)).toEqual({ isDelivered: false, reason: wording })
      expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
      expect(seen.conversation.review).toMatchObject({ number: 1, note: BODY })
      expect(seen.conversation.review).not.toHaveProperty('delivered')
      expect(debugLines(seen, HELD).length).toBe(1)
      expect((await noteSent($, 'a.ts:4 again.')).reason).toContain('one note already')
      await $.turn.complete(TURN_END('ag1', 'Sent.'))
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: BODY, note_delivered: false })
      expect(seen.toasts).toEqual([])
      expect(seen.appends).toEqual([])
    })
  }

  test('a note refused for another reason while the interrupt mark is set is held', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1] })
    await interrupted($)
    expect(seen.conversation.interrupted).toBe(true)
    expect(await noteSent($, BODY)).toEqual({ isDelivered: false, reason: 'main is gone' })
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
    expect(seen.conversation.review).toMatchObject({ note: BODY })
  })

  test('a note refused for another reason while the interrupt mark is unset releases the slot, holds nothing, and a resend is admitted', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1] })
    await workerTurn($)
    expect((await noteSent($, BODY)).isDelivered).toBe(false)
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.conversation.review.note).toBeUndefined()
    expect(await noteSent($, BODY)).toEqual({ isDelivered: true })
    expect(debugLines(seen, HELD)).toEqual([])
  })

  test('a note whose send throws, with the interrupt mark set, is released, not held: a throw is no refusal', ON, async ($, on) => {
    const seen = engine(on, { noteThrows: true })
    await interrupted($)
    expect((await noteSent($, BODY)).isDelivered).toBe(false)
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.conversation.review.note).toBeUndefined()
  })

  test('the interrupt mark is set by the worker\'s aborted turn end, and cleared only by the user\'s next own prompt: a slash command, a plugin\'s prompt and a peer prompt leave it set and carry nothing', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await workerTurn($)
    await noteSent($, BODY)
    await abort($)
    expect(seen.conversation.interrupted).toBe(true)
    await $.prompt.submit(SLASH('/status', 'status'))
    await $.prompt.submit(PLUGIN_PROMPT)
    await $.prompt.submit(HELPER)
    expect(seen.conversation.interrupted).toBe(true)
    expect(seen.contexts).toEqual([undefined, undefined, undefined])
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
    await $.prompt.submit(COMPOSER('now'))
    expect(seen.conversation.interrupted).toBe(false)
    expect(seen.contexts.at(-1)).toEqual([WRITTEN])
  })

  test('switching on clears the interrupt mark, so a note refused for another reason after an Esc in an off period is released', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1] })
    await switchOff($)
    await $.prompt.submit(COMPOSER('first'))
    await abort($)
    expect(seen.conversation.interrupted).toBe(true)
    await switchOn($)
    expect(seen.conversation.interrupted).toBe(false)
    await workerTurn($)
    expect((await noteSent($, BODY)).isDelivered).toBe(false)
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.conversation.review.note).toBeUndefined()
  })

  test('a /clear clears the interrupt mark', ON, async ($, on) => {
    const seen = engine(on)
    await interrupted($)
    expect(seen.conversation.interrupted).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.conversation.interrupted).toBe(false)
  })

  test('a follow-up refused with the teammate wording holds the note the reviewer wrote as its answer, its body after the review line, and the review settles complete with it, not delivered', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await workerTurn($)
    expect(seen.conversation.interrupted).toBe(false)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: BODY, note_delivered: false })
    expect(debugLines(seen, 'review 1\'s follow-up could not be sent').length).toBe(1)
    expect(debugLines(seen, 'sent no note, and its final answer was')).toEqual([])
    expect(seen.toasts).toEqual([])
  })

  test('a follow-up refused for another reason while the interrupt mark is set holds the note too', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await interrupted($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: BODY, note_delivered: false })
  })

  test('a follow-up refused with neither signal holds nothing, leaves the slot empty and settles the review quiet', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', WRITTEN))
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
  })

  test('in a review whose brief did not say nothing will wake the worker, a stall-marked answer whose follow-up is refused after an Esc is not held: the review settles quiet, and the debug log gives the reason', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await interrupted($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, STALL_NOTE)))
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.conversation.nudged).toBe(false)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null, note_delivered: false })
    expect(debugLines(seen, 'its note was not held').length).toBe(1)
    expect(debugLines(seen, 'did not say nothing will wake the worker').length).toBe(1)
  })

  test('a brief refused for another reason holds nothing: the review fails', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', spawnDeniesFrom: 2 })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await $.prompt.submit(COMPOSER('more'))
    await step($, 'working')
    await $.classic.Stop(stop)
    expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
    expect(seen.conversation.failing).toBe('not dispatched')
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete' })
  })

  test('at the hold, an escalation raises its toast and push once, and the next review\'s brief carries the note', ON, async ($, on) => {
    const escalation = 'Escalation: auth belongs in middleware.\nWorker: handlers.'
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await workerTurn($)
    await noteSent($, escalation)
    await drained()
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(pushes(seen)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
    expect(seen.conversation.memory).toEqual([{ number: 1, text: 'Escalation: auth belongs in middleware. Worker: handlers.' }])
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    await $.prompt.submit(COMPOSER('more'))
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
    expect(seen.sends[0].text).toContain('Review 1 (in flight, last touched in review 1): Escalation: auth belongs in middleware. Worker: handlers.')
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
  })

  test('at the hold, a stall note arms the stall guard', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await mainTurnEnd($)
    await noteSent($, STALL_NOTE)
    expect(seen.conversation).toMatchObject({ nudged: true, pendingNotes: [{ number: 1, text: STALL_NOTE }] })
  })

  test('a hold that finds its epoch moved writes nothing and logs no held line, though an escalation is still announced', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, noteHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const sending = noteSent($, 'Escalation: auth belongs in middleware.')
    await reached.until
    await switchOff($)
    release.open()
    expect((await sending).isDelivered).toBe(false)
    await drained()
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.conversation.memory).toEqual([])
    expect(debugLines(seen, HELD)).toEqual([])
    expect(debugLines(seen, 'nothing is held').length).toBe(1)
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
  })

  test('a failure of the hold change at the gate is logged with its stack, the slot stays filled so a resend is refused, and an escalation is still announced', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, writeRefusedWhen: c => c.pendingNotes.length > 0 })
    await workerTurn($)
    expect((await noteSent($, 'Escalation: auth belongs in middleware.')).isDelivered).toBe(false)
    await drained()
    const failed = debugLines(seen, 'review 1\'s note hold or release failed')
    expect(failed.length).toBe(1)
    expect(failed[0]).toMatch(/\n\s+at /)
    expect(seen.conversation.pendingNotes).toEqual([])
    expect((await noteSent($, 'a.ts:4 again.')).reason).toContain('one note already')
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(pushes(seen)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
  })

  test('a failure of the hold change at the follow-up is logged with its stack, the review settles quiet, and an escalation is still announced', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, writeRefusedWhen: c => c.pendingNotes.length > 0 })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, 'Escalation: auth belongs in middleware.')))
    await drained()
    const failed = debugLines(seen, 'review 1\'s note hold or release failed')
    expect(failed.length).toBe(1)
    expect(failed[0]).toMatch(/\n\s+at /)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: null })
    expect(seen.toasts).toEqual([ESCALATED_TOAST])
    expect(pushes(seen)).toEqual(['auditor escalated: Escalation: auth belongs in middleware.'])
  })

  test('the held note is attached as context beside the user\'s next own prompt, framed as its review line then its body, once, with no plugin row or line, and the next review\'s record shows it', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await interrupted($)
    await noteSent($, BODY)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
    await $.prompt.submit(COMPOSER('next'))
    await $.prompt.submit(COMPOSER('and again'))
    expect(seen.prompts).toEqual(['carry on', 'next', 'and again'])
    expect(seen.contexts).toEqual([undefined, [WRITTEN], undefined])
    expect(seen.conversation.pendingNotes).toEqual([])
    expect(seen.appends).toEqual([])
    expect(transcriptLines(seen)).toEqual([])
    expect(debugLines(seen, 'attached the held notes of reviews 1 beside').length).toBe(1)
    // No review was dispatched while the note was held; the turn end after the prompts dispatches review 2, whose record holds them.
    await mainTurnEnd($)
    expect(await entriesOf($, { which: 'record' })).toContain(`PROMPT (plugin): ${WRITTEN}`)
  })

  for (const how of ['drop', 'throw'] as const) {
    test(`a prompt that a later hook ${how === 'drop' ? 'drops' : 'throws on'} leaves the note held for the next user prompt`, ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, contextPrompt: how })
      await workerTurn($)
      await noteSent($, BODY)
      let thrown = false
      try {
        await $.prompt.submit(COMPOSER('next'))
      } catch {
        thrown = true
      }
      expect(thrown).toBe(how === 'throw')
      expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: BODY }])
      await $.prompt.submit(COMPOSER('again'))
      expect(seen.contexts.at(-1)).toEqual([WRITTEN])
      expect(seen.conversation.pendingNotes).toEqual([])
    })
  }

  test('switching off empties the held list and a /clear starts it empty: a note held before either is never attached', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await workerTurn($)
    await noteSent($, BODY)
    await switchOff($)
    expect(seen.conversation.pendingNotes).toEqual([])
    await switchOn($)
    await $.prompt.submit(COMPOSER('after the switch'))
    expect(seen.contexts).toEqual([undefined])
  })

  test('a /clear starts the held list empty: a note held before it is never attached', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await workerTurn($)
    await noteSent($, BODY)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.conversation.pendingNotes).toEqual([])
    await $.prompt.submit(COMPOSER('fresh'))
    expect(seen.contexts).toEqual([undefined])
  })
})

describe('after an Esc, no review is dispatched until the user types a plain prompt', () => {
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const STOPPED_TEAMMATE = 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.'
  const STOPPED_SPAWN = 'Agent "auditor-reviewer" was not spawned: the session was stopped and nobody has sent input since.'
  const GIVEN_BACK = 'given back: the session was stopped'
  const INTERRUPTION = 'INTERRUPTED: the user stopped this turn before it finished.'
  const abort = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
  // Review 1 is dispatched at the worker's Stop; the user then prompts and presses Esc.
  const interrupted = async ($: any) => {
    await workerTurn($)
    await $.prompt.submit(COMPOSER('carry on'))
    await abort($)
  }
  const SLASH = { text: '/status', wait: false, origin: { kind: 'composer' as const }, command: { name: 'status', args: '' } }
  const bodiesOf = (seen: any): string[] => seen.conversation.record.blocks
  const switchTo = ($: any, args: string) => $.command.run({ command: 'auditor', args } as any)

  test('an aborted worker turn end dispatches nothing and leaves its entries in the record', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await abort($)
    expect(seen.spawns).toEqual([])
    expect(seen.sends).toEqual([])
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.failing).toBeUndefined()
    expect(bodiesOf(seen).length).toBe(3)
  })

  test('a settle while the interrupt mark is set dispatches nothing and leaves the record\'s entries in place', ON, async ($, on) => {
    const seen = engine(on)
    await interrupted($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete' })
    expect(seen.spawns.length).toBe(1)
    expect(seen.sends).toEqual([])
    expect(seen.conversation.review).toBeUndefined()
    expect(bodiesOf(seen).length).toBe(2)
  })

  test('a settle while a note is held and the interrupt mark is unset dispatches nothing', ON, async ($, on) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
    await workerTurn($)
    await step($, 'more work')
    await noteSent($, 'a.ts:4 after the Esc.')
    expect(seen.conversation.interrupted).toBe(false)
    expect(seen.conversation.pendingNotes.length).toBe(1)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(seen.spawns.length).toBe(1)
    expect(seen.sends).toEqual([])
    expect(seen.conversation.review).toBeUndefined()
    expect(bodiesOf(seen).length).toBe(1)
  })

  test('the next plain prompt after an Esc, then its turn end, dispatches one review whose record holds the aborted turn\'s entries followed by the new turn\'s', ON, async ($, on) => {
    const seen = engine(on)
    await interrupted($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await $.prompt.submit(COMPOSER('now'))
    expect(seen.sends).toEqual([])
    await step($, 'working again')
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
    expect(await entriesOf($, { which: 'record' })).toBe(RECORD_FROM(2, 2, 'USER: carry on', INTERRUPTION, 'USER: now', 'ASSISTANT: working again'))
  })

  test('a slash command leaves the gate shut: its turn end dispatches nothing, and the next plain prompt opens it', ON, async ($, on) => {
    const seen = engine(on)
    await interrupted($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await $.prompt.submit(SLASH)
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(seen.sends).toEqual([])
    expect(seen.conversation.interrupted).toBe(true)
    await $.prompt.submit(COMPOSER('now'))
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
  })

  test('switching the auditor on opens the gate', ON, async ($, on) => {
    const seen = engine(on)
    await switchTo($, 'off')
    await $.prompt.submit(COMPOSER('first'))
    await abort($)
    await switchTo($, 'on')
    await workerTurn($)
    expect(seen.spawns.length).toBe(1)
  })

  test('a /clear opens the gate', ON, async ($, on) => {
    const seen = engine(on)
    await interrupted($)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await workerTurn($)
    expect(seen.spawns.length).toBe(2)
  })

  describe('the edited paths in the brief', () => {
    const LINE = 'Paths the record edits, first edit first:'
    const editedLine = (brief: string): string | undefined => brief.split('\n').find(l => l.startsWith(LINE))

    test('a record with edits, a write, a subagent edit and a failed edit lists the paths that were written, once each, in first-edit order', ON, async ($, on) => {
      const seen = engine(on, { agents: [{ id: 'sub7', name: '' }], failsCall: call => call.file_path === 'c.ts' })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }))
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'a.ts', old_string: 'y', new_string: 'z' }))
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'c.ts', old_string: 'x', new_string: 'y' }))
      await $.tool.call({ tool: 'Edit', file_path: 'b.ts', old_string: 'x', new_string: 'y', agentId: 'sub7' } as any)
      await $.tool.call(WORKER_CALL('Write', { file_path: 'a.ts', content: 'w' }))
      await $.classic.Stop(stop)
      expect(editedLine(seen.spawns[0].prompt)).toBe(`${LINE} "a.ts", "b.ts".`)
    })

    test('an edit whose input is longer than 300 characters still lists its path', ON, async ($, on) => {
      const seen = engine(on)
      const path = `${'dir/'.repeat(30)}long.ts`
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.tool.call(WORKER_CALL('Edit', { old_string: 'x'.repeat(2000), new_string: 'y'.repeat(2000), file_path: path }))
      await $.classic.Stop(stop)
      expect(editedLine(seen.spawns[0].prompt)).toBe(`${LINE} ${JSON.stringify(path)}.`)
    })

    test('a record with no successful edit has no list line', ON, async ($, on) => {
      const seen = engine(on, { failsCall: call => call.tool === 'Edit' || call.file_path === 'bad.ts' })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }))
      await $.tool.call(WORKER_CALL('Read', { file_path: 'r.ts' }))
      await $.tool.call(WORKER_CALL('Bash', { command: 'echo x > w.ts' }))
      await $.classic.Stop(stop)
      expect(seen.spawns[0].prompt).not.toContain(LINE)
    })

    test('21 edited paths give a line of 20 that says 1 more was left out', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('refactor'))
      for (let i = 1; i <= 21; i++) await $.tool.call(WORKER_CALL('Write', { file_path: `f${i}.ts`, content: 'x' }))
      await $.classic.Stop(stop)
      const line = editedLine(seen.spawns[0].prompt) ?? ''
      expect(line).toBe(`${LINE} ${Array.from({ length: 20 }, (_, i) => `"f${i + 1}.ts"`).join(', ')}. 1 more left out.`)
    })

    test('a review that fails gives its paths back with its entries, and the next brief lists them', ON, async ($, on) => {
      const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await $.prompt.submit(COMPOSER('more'))
      await $.tool.call(WORKER_CALL('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }))
      await $.classic.Stop(stop)
      expect(editedLine(seen.sends[0].text)).toBe(`${LINE} "a.ts".`)
      await $.prompt.submit(COMPOSER('again'))
      await $.tool.call(WORKER_CALL('Write', { file_path: 'b.ts', content: 'x' }))
      await $.classic.Stop(stop)
      expect(editedLine(seen.sends[1].text)).toBe(`${LINE} "a.ts", "b.ts".`)
    })
  })

  describe('a brief the stopped session refuses is given back', () => {
    // Review 2's brief goes to the stored reviewer, which the engine refuses.
    const refusedBrief = async ($: any, on: any, opts: Parameters<typeof engine>[1]) => {
      const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, ...opts })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await $.prompt.submit(COMPOSER('more'))
      await step($, 'working')
      await $.classic.Stop(stop)
      return seen
    }

    test('by the stored reviewer: nothing is spawned or failed, the entries are back at the front, the mark is set, the reviewer is kept, and the log reads incomplete with the reason', ON, async ($, on) => {
      const seen = await refusedBrief($, on, {})
      expect(seen.sends.map((s: any) => s.to)).toEqual(['ag1'])
      expect(seen.spawns.length).toBe(1)
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.interrupted).toBe(true)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      expect(seen.conversation.briefsInFlight.filter((b: string) => b.includes('Review 2.'))).toEqual([])
      expect(bodiesOf(seen).length).toBe(2)
      expect(seen.stops).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK, number: 2, record_entries: 2, note_delivered: false })
      expect(debugLines(seen, 'review failed')).toEqual([])
    })

    test('the next plain prompt\'s turn end then dispatches one review, numbered after the given-back one', ON, async ($, on) => {
      const seen = await refusedBrief($, on, {})
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      expect(seen.sends.length).toBe(2)
      expect(seen.sends[1].text).toContain('Review 3. Its record holds entries 1-3,')
      expect(seen.spawns.length).toBe(1)
    })

    test('by a spawn denied with that wording: nothing is failed, the entries are back, the mark is set, and the log reads incomplete with the reason', ON, async ($, on) => {
      const seen = engine(on, { spawnDeniesFrom: 1, spawnDenyReason: STOPPED_SPAWN })
      await $.prompt.submit(COMPOSER('first'))
      await $.classic.Stop(stop)
      expect(seen.spawns.length).toBe(1)
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.interrupted).toBe(true)
      expect(seen.conversation.briefsInFlight).toEqual([])
      expect(seen.conversation.spawnsInFlight).toEqual([])
      expect(bodiesOf(seen).length).toBe(1)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK, note_delivered: false })
      expect(debugLines(seen, 'review failed')).toEqual([])
    })

    test('by a spawn denied with that wording after the stored reviewer refused the brief for another reason: nothing is failed, and the reviewer it refused is stopped as it is today', ON, async ($, on) => {
      const seen = await refusedBrief($, on, { refusal: 'refused', spawnDeniesFrom: 2, spawnDenyReason: STOPPED_SPAWN })
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.interrupted).toBe(true)
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK })
      expect(seen.stops.map((s: any) => s.task_id)).toEqual(['ag1'])
    })

    test('with the auditor switched off while the refusal was out: nothing is put back, and the one log is the switch\'s', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, sendHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await $.prompt.submit(COMPOSER('more'))
      const stopping = $.classic.Stop(stop)
      await reached.until
      await switchTo($, 'off')
      release.open()
      await stopping
      expect(seen.conversation.interrupted).toBe(false)
      expect(seen.conversation.record.blocks).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off' })
    })

    test('with the user\'s next plain prompt taken while the refusal was out: the entries are back and the review is logged, but the mark stays unset, so the next turn end dispatches', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, sendHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await $.prompt.submit(COMPOSER('more'))
      await step($, 'working')
      const stopping = $.classic.Stop(stop)
      await reached.until
      await $.prompt.submit(COMPOSER('typed meanwhile'))
      release.open()
      await stopping
      expect(seen.conversation.interrupted).toBe(false)
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.failing).toBeUndefined()
      expect(bodiesOf(seen).length).toBeGreaterThan(2)
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: GIVEN_BACK })
      await $.classic.Stop(stop)
      expect(seen.sends.length).toBe(2)
    })

    test('a brief refused for any other reason behaves as today: a new reviewer is spawned', ON, async ($, on) => {
      const seen = await refusedBrief($, on, { refusal: 'refused', reviewerIds: ['ag1', 'ag2'] })
      expect(seen.spawns.length).toBe(2)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
      expect(seen.conversation.interrupted).toBe(false)
    })

    test('a spawn denied for any other reason fails the review as today: the footer reads failing, the mark stays unset, and nothing is given back', ON, async ($, on) => {
      const seen = await refusedBrief($, on, { refusal: 'refused', spawnDeniesFrom: 2, spawnDenyReason: 'spawn refused' })
      expect(seen.conversation.failing).toBe('not dispatched')
      expect(seen.conversation.interrupted).toBe(false)
      expect(seen.conversation.review).toBeUndefined()
      expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn refused: spawn refused' })
    })
  })
})

describe('the reviewer\'s memory', () => {
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const FINISHED = 'The worker finished a turn.'
  const ADDED = 'memory entry added'
  const BOUND = 'memory entries'
  const off = ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)
  const on_ = ($: any) => $.command.run({ command: 'auditor', args: 'on' } as any)
  const printed = async ($: any): Promise<string | undefined> => (await $.command.run({ command: 'auditor', args: 'memory' })).text
  const entry = (number: number, text = `a.ts:${number} note.`): MemoryEntry => ({ number, text })
  // An in-flight entry as the brief and the printout state it.
  const inFlight = (number: number, text = `a.ts:${number} note.`): string => `Review ${number} (in flight, last touched in review ${number}): ${text}`
  // The memory part of a brief: everything before the brief's own first line.
  const memoryOf = (brief: string): string => brief.slice(0, Math.max(0, brief.indexOf(`\n\n${FINISHED}`)))
  // A stored conversation with no open review, no reviewer and a record to dispatch, holding `memory` after `dispatches` reviews.
  const stored = (memory: MemoryEntry[], dispatches: number, more: object = {}) => ({ dispatches, reviewerIds: [], memory, record: { blocks: ['[1] USER: x\n\n'] }, lastMessage: 'Done.', ...more })
  // The compare-and-set trap: armed from a callback the engine makes just before the change under test, it holds that change's write at `reached` until `open`, so a write made meanwhile makes it miss and run again.
  const trap = () => {
    const armed = { on: false }
    const held = gate()
    const reached = gate()
    return { arm: () => { armed.on = true }, hold: { when: () => armed.on, until: held.until, reached: reached.open }, reached: reached.until, open: held.open }
  }

  describe('adding entries', () => {
    test('a delivered note adds one in-flight entry holding its body under its review number', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 'a.ts:4 swallows it.')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
    })

    test('a held note adds one too, with the entry it would have had delivered', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
      await workerTurn($)
      await noteSent($, 'a.ts:4 after the Esc.')
      expect(seen.conversation.pendingNotes).toEqual([{ number: 1, text: 'a.ts:4 after the Esc.' }])
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 after the Esc.')])
    })

    test('an escalation adds one entry', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 'Escalation: auth belongs in middleware.')
      expect(seen.conversation.memory).toEqual([entry(1, 'Escalation: auth belongs in middleware.')])
    })

    test('a stall note adds none though it arms the guard', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(QUIET_STOP)
      await mainTurnEnd($)
      expect(await noteSent($, STALL_NOTE)).toEqual({ isDelivered: true })
      expect(seen.conversation).toMatchObject({ nudged: true })
      expect(seen.conversation.memory).toEqual([])
    })

    test('a note refused at the gate, one refused below it and a quiet status add none', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1] })
      await workerTurn($)
      expect((await noteSent($, 'Nothing to note.')).isDelivered).toBe(false)
      expect((await noteSent($, 'a.ts:4 refused below.')).isDelivered).toBe(false)
      expect(seen.conversation.memory).toEqual([])
      expect((await noteSent($, 'a.ts:4 resent.')).isDelivered).toBe(true)
      expect((await noteSent($, 'a.ts:4 second in one review.')).isDelivered).toBe(false)
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 resent.')])
    })

    test('an entry is clipped to 2,000 characters', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 'x'.repeat(2_500))
      expect(seen.conversation.memory).toEqual([entry(1, `${'x'.repeat(2_000)} …+500 characters`)])
    })

    test('a note booked while the auditor is off, after a switch, adds none', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      const sending = noteSent($, 'a.ts:4 before the switch.')
      await reached.until
      await off($)
      release.open()
      expect(await sending).toEqual({ isDelivered: true })
      expect(seen.conversation.memory).toEqual([])
    })
  })

  describe('the add line', () => {
    test('a delivered note writes one line with its review number and its text clipped to 180 characters', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 'y'.repeat(300))
      const lines = debugLines(seen, ADDED)
      expect(lines.length).toBe(1)
      expect(lines[0]).toContain('review 1')
      expect(lines[0]).toContain(`${'y'.repeat(180)} …+120 characters`)
    })

    test('a held note writes one line', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
      await workerTurn($)
      await noteSent($, 'a.ts:4 after the Esc.')
      expect(debugLines(seen, ADDED).length).toBe(1)
    })

    test('a stall note, a refused note and a released note write none', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1] })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(QUIET_STOP)
      await mainTurnEnd($)
      expect((await noteSent($, STALL_NOTE)).isDelivered).toBe(false)
      expect((await noteSent($, 'Nothing to note.')).isDelivered).toBe(false)
      expect(await noteSent($, STALL_NOTE)).toEqual({ isDelivered: true })
      expect(debugLines(seen, ADDED)).toEqual([])
    })

    test('a booking under a moved epoch writes none, and neither does a hold found stale', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { noteHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      const sending = noteSent($, 'a.ts:4 before the switch.')
      await reached.until
      await off($)
      await on_($)
      release.open()
      expect(await sending).toEqual({ isDelivered: true })
      expect(debugLines(seen, ADDED)).toEqual([])
      expect(seen.conversation.memory).toEqual([])
    })

    test('a hold found stale writes no add line', ON, async ($, on) => {
      const release = gate()
      const reached = gate()
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, noteHold: { until: release.until, reached: reached.open } })
      await workerTurn($)
      const sending = noteSent($, 'a.ts:4 before the switch.')
      await reached.until
      await off($)
      release.open()
      expect((await sending).isDelivered).toBe(false)
      expect(debugLines(seen, ADDED)).toEqual([])
      expect(debugLines(seen, 'nothing is held').length).toBe(1)
    })

    test('a booking whose compare-and-set misses and runs again writes its line once, and adds its entry once', ON, async ($, on) => {
      const t = trap()
      const release = gate()
      const seen = engine(on, { noteHold: { until: release.until, reached: t.arm }, holdWrite: t.hold })
      await workerTurn($)
      const sending = noteSent($, 'a.ts:4 swallows it.')
      await drained()
      release.open()
      await t.reached
      await $.prompt.submit(COMPOSER('meanwhile'))
      t.open()
      expect(await sending).toEqual({ isDelivered: true })
      expect(seen.conversation.record.blocks.join('')).toContain('USER: meanwhile')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, ADDED).length).toBe(1)
    })

    test('a hold whose compare-and-set misses and runs again writes its line once', ON, async ($, on) => {
      const t = trap()
      const release = gate()
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, noteHold: { until: release.until, reached: t.arm }, holdWrite: t.hold })
      await workerTurn($)
      const sending = noteSent($, 'a.ts:4 after the Esc.')
      await drained()
      release.open()
      await t.reached
      await $.prompt.submit(COMPOSER('meanwhile'))
      t.open()
      expect((await sending).isDelivered).toBe(false)
      expect(seen.conversation.record.blocks.join('')).toContain('USER: meanwhile')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 after the Esc.')])
      expect(debugLines(seen, ADDED).length).toBe(1)
    })
  })

  describe('the bound at a dispatch', () => {
    test('an entry more than 30 reviews below the new review is dropped before the brief is built, and one exactly 30 below is kept', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(1), entry(2), entry(31)], 31) })
      await $.classic.Stop(stop)
      expect(seen.conversation.review).toMatchObject({ number: 32 })
      expect(seen.conversation.memory).toEqual([entry(2), entry(31)])
      const brief = memoryOf(seen.spawns[0].prompt)
      expect(brief).not.toContain('Review 1 (')
      expect(brief).toContain(inFlight(2))
      expect(brief).toContain(inFlight(31))
    })

    test('a memory over 12,000 code points loses its oldest entries first until the brief\'s memory part holds at most 12,000', ON, async ($, on) => {
      const big = (n: number): MemoryEntry => ({ number: n, text: `${n}`.repeat(2_000).slice(0, 2_000) })
      const entries = [20, 21, 22, 23, 24, 25, 26, 27].map(big)
      const seen = engine(on, { stateSeed: stored(entries, 27) })
      await $.classic.Stop(stop)
      const kept = seen.conversation.memory.map((e: MemoryEntry) => e.number)
      expect(kept).toEqual([23, 24, 25, 26, 27])
      expect(kept.length).toBeLessThan(entries.length)
      const part = memoryOf(seen.spawns[0].prompt)
      expect(part).toBe(renderMemory(seen.conversation.memory))
      expect(Array.from(part).length).toBeLessThanOrEqual(12_000)
      // One entry more would not have fitted.
      expect(Array.from(renderMemory([big(22), ...seen.conversation.memory])).length).toBeGreaterThan(12_000)
    })

    test('a dispatch that ages out and evicts writes one line with the review number and both counts', ON, async ($, on) => {
      const big = (n: number): MemoryEntry => ({ number: n, text: `${n}`.repeat(2_000).slice(0, 2_000) })
      const seen = engine(on, { stateSeed: stored([entry(1), entry(2), ...[20, 21, 22, 23, 24, 25, 26, 27].map(big)], 27 + 5) })
      await $.classic.Stop(stop)
      // Review 33: entries 1 and 2 are more than 30 below it; of the eight large ones, three fall to the cap.
      expect(debugLines(seen, BOUND)).toEqual([expect.stringContaining("review 33's dispatch aged out 2 and evicted 3 memory entries")])
    })

    test('a dispatch that drops nothing writes no bound line', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(1)], 3) })
      await $.classic.Stop(stop)
      expect(debugLines(seen, BOUND)).toEqual([])
      expect(seen.conversation.memory).toEqual([entry(1)])
    })

    test('a dispatch whose compare-and-set misses and runs again writes its bound line once', ON, async ($, on) => {
      const t = trap()
      const seen = engine(on, { stateSeed: stored([entry(1), entry(2)], 31), sessionIdHold: { from: 1, to: 1, until: Promise.resolve(), reached: t.arm }, holdWrite: t.hold })
      const stopping = $.classic.Stop(stop)
      await t.reached
      await $.prompt.submit(COMPOSER('meanwhile'))
      t.open()
      await stopping
      expect(debugLines(seen, BOUND)).toEqual([expect.stringContaining("review 32's dispatch aged out 1 and evicted 0 memory entries")])
      expect(seen.conversation.memory).toEqual([entry(2)])
      expect(seen.conversation.review).toMatchObject({ number: 32 })
    })

    test('a dispatch that plans no review bounds nothing', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(1)], 40, { record: { blocks: [] } }) })
      await $.classic.Stop(stop)
      expect(seen.spawns).toEqual([])
      expect(seen.conversation.memory).toEqual([entry(1)])
      expect(debugLines(seen, BOUND)).toEqual([])
    })
  })

  describe('the briefs', () => {
    test('a brief with an empty memory carries no memory heading', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      expect(seen.spawns[0].prompt).not.toContain(renderMemory([entry(1)]).split('\n')[0])
      expect(seen.spawns[0].prompt.split('\n')[0]).toBe(FINISHED)
    })

    test('a spawn\'s brief and a re-brief each carry every entry, with its review number and text', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(4, 'a.ts:4 first.'), entry(5, 'a.ts:5 second.')], 6) })
      await $.classic.Stop(stop)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      for (const brief of [seen.spawns[0].prompt, seen.sends[0].text]) {
        expect(memoryOf(brief)).toBe(renderMemory([entry(4, 'a.ts:4 first.'), entry(5, 'a.ts:5 second.')]))
        expect(memoryOf(brief)).toContain(inFlight(4, 'a.ts:4 first.'))
        expect(memoryOf(brief)).toContain(inFlight(5, 'a.ts:5 second.'))
      }
    })

    test('no memory text reaches the worker: the notes held for it carry the reviewer\'s note alone', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(1, 'a.ts:1 earlier.')], 1) })
      await $.classic.Stop(stop)
      await $.prompt.submit(COMPOSER('carry on'))
      expect(seen.contexts).toEqual([undefined])
      expect(seen.prompts.join('\n')).not.toContain('a.ts:1 earlier.')
    })
  })

  describe('its lifetime', () => {
    const withEntries = async ($: any, on: any) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 'a.ts:4 swallows it.')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      return seen
    }

    test('a /clear leaves it empty', ON, async ($, on) => {
      const seen = await withEntries($, on)
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      expect(seen.conversation.memory).toEqual([])
    })

    test('a switch to on leaves it empty, and a switch to off leaves it as it was, and `/auditor memory` prints its entries while off', ON, async ($, on) => {
      const seen = await withEntries($, on)
      await off($)
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(await printed($)).toContain(inFlight(1, 'a.ts:4 swallows it.'))
      await on_($)
      expect(seen.conversation.memory).toEqual([])
    })

    test('a /compact of the worker leaves it as it was', ON, async ($, on) => {
      const seen = await withEntries($, on)
      await $.session.compact({ trigger: 'plugin' as const, messages: [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }] } as any)
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
    })

    test('while the auditor is off no entry is taken, since no note is booked', ON, async ($, on) => {
      const seen = await withEntries($, on)
      await off($)
      await workerTurn($, 'Second.')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
    })
  })

  describe('a state stored before the memory', () => {
    test('reads with an empty memory and dispatches as usual, its stored delivered notes read by nothing', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 1, reviewerIds: [], deliveredNotes: ['auditor, review 1:\na.ts:4 old.'], record: { blocks: ['[1] USER: x\n\n'] }, lastMessage: 'Done.' } })
      await $.classic.Stop(stop)
      expect(seen.spawns.length).toBe(1)
      expect(seen.spawns[0].prompt.split('\n')[0]).toBe(FINISHED)
      expect(seen.spawns[0].prompt).not.toContain('a.ts:4 old.')
      expect(seen.conversation.memory).toEqual([])
      expect(await printed($)).toBe('auditor memory is empty')
    })
  })

  describe('/auditor memory', () => {
    test('prints a count line, then every stored entry with its review number and text', ON, async ($, on) => {
      engine(on, { stateSeed: stored([entry(4, 'a.ts:4 first.'), entry(5, 'a.ts:5 second.\nMore.')], 6) })
      expect(await printed($)).toBe(`auditor memory holds 2 entries, 2 in flight and 0 settled:\n\n${inFlight(4, 'a.ts:4 first.')}\n\n${inFlight(5, 'a.ts:5 second. More.')}`)
    })

    test('says so when the memory is empty', ON, async ($, on) => {
      engine(on)
      expect(await printed($)).toBe('auditor memory is empty')
    })

    test('changes nothing, on or off: no state is written, and the memory, the toggle and every other field stay as they were', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(4)], 6) })
      await $.classic.Stop(stop)
      for (const switchOff of [false, true]) {
        if (switchOff) await off($)
        const before = structuredClone(seen.conversation)
        const writes = seen.conversations.length
        await printed($)
        expect(seen.conversations.length).toBe(writes)
        expect(seen.conversation).toEqual(before)
        expect(seen.conversation.off).toBe(switchOff)
        expect(seen.conversation.memory).toEqual([entry(4)])
      }
    })
  })

  describe('the memory tool', () => {
    const SETTLE = MEMORY_ACTION.settle
    const REMOVE = MEMORY_ACTION.remove
    const CHANGED = 'memory entry for review'
    // The reviewer (ag1 unless told otherwise; null for the main loop) calls the memory tool; resolves to the tool's answer.
    const memoryCall = ($: any, action: unknown, review: unknown, why: unknown, agentId: string | null = 'ag1') =>
      $.tool.call({ tool: MEMORY, ...(agentId === null ? {} : { agentId }), [MEMORY_FIELD.action]: action, [MEMORY_FIELD.review]: review, [MEMORY_FIELD.why]: why })
    const settled = (number: number, touched: number, why: string, text = `a.ts:${number} note.`): MemoryEntry => ({ number, text, kind: 'settled', touched, why })
    // Review 1 open under ag1, its note booked as an in-flight entry.
    const noted = async ($: any, on: any, opts: Opts = {}) => {
      const seen = engine(on, opts)
      await workerTurn($)
      await noteSent($, 'a.ts:4 swallows it.')
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      return seen
    }
    // Review 1's note is booked and review 1 ends, then review 2 opens under ag1: an entry review 1 booked is one review 2 may settle.
    const notedThenNext = async ($: any, on: any, opts: Opts = {}) => {
      const seen = await noted($, on, opts)
      await turnEnded($, 'ag1', '')
      await $.prompt.submit(COMPOSER('next'))
      await $.classic.Stop(stop)
      expect(seen.conversation.review).toMatchObject({ number: 2 })
      return seen
    }

    test('is registered deferred under the short name the engine names MEMORY, with the fields and actions memory.ts names, all required', ON, async ($, on) => {
      const seen = engine(on)
      await $.session.start({ cwd: '/', surface: null, isInteractive: true })
      const tool = seen.registeredTools.find(t => `mcp__auditor__${t.name}` === MEMORY)
      expect(tool).toMatchObject({ isDeferred: true })
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(Object.values(MEMORY_FIELD).sort())
      expect(tool.inputSchema.properties[MEMORY_FIELD.action].enum).toEqual([SETTLE, REMOVE])
      expect(tool.inputSchema.properties[MEMORY_FIELD.review]).toMatchObject({ type: 'integer', minimum: 1 })
      expect([...tool.inputSchema.required].sort()).toEqual(Object.values(MEMORY_FIELD).sort())
      expect(seen.registered[0].tools).toContain(MEMORY)
    })

    test('a caller that is not the current reviewer is denied with the reviewer tools\' refusal, and the memory is unchanged', ON, async ($, on) => {
      const seen = await noted($, on)
      for (const agentId of [null, 'sub1', 'zz']) {
        expect(await memoryCall($, SETTLE, 1, 'countered', agentId)).toMatchObject({ deny: REFUSED })
      }
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('a former reviewer, forgotten at a /clear, is denied, and the memory is unchanged', ON, async ($, on) => {
      const seen = await noted($, on)
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      const writes = seen.conversations.length
      expect(await memoryCall($, REMOVE, 1, 'fixed')).toMatchObject({ deny: REFUSED })
      expect(seen.conversations.length).toBe(writes)
      expect(seen.conversation.memory).toEqual([])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('settle turns an in-flight entry settled with its reason, touched at the open review, and answers with its review number and new state', ON, async ($, on) => {
      const seen = await notedThenNext($, on)
      const why = 'the worker countered at transcript line 12: the error is rethrown by the caller'
      expect(await memoryCall($, SETTLE, 1, why)).toEqual({ result: `Review 1's entry is now settled, with the reason: ${why}` })
      expect(seen.conversation.memory).toEqual([settled(1, 2, why, 'a.ts:4 swallows it.')])
    })

    test('settling a settled entry again replaces its reason and moves its last touch to the open review, so it ages from there; remove takes either kind out', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([settled(2, 3, 'first counter'), entry(4)], 5) })
      await $.classic.Stop(stop)
      expect(seen.conversation.review).toMatchObject({ number: 6 })
      expect(await memoryCall($, SETTLE, 2, 'met again; the counter at line 40 holds')).toEqual({ result: "Review 2's entry is now settled, with the reason: met again; the counter at line 40 holds" })
      expect(seen.conversation.memory).toEqual([settled(2, 6, 'met again; the counter at line 40 holds'), entry(4)])
      expect(await memoryCall($, REMOVE, 4, 'fixed: a.ts:4 now rethrows, read at line 9')).toEqual({ result: "Review 4's entry is removed." })
      expect(await memoryCall($, REMOVE, 2, 'new evidence: c.test.ts:30 fails')).toEqual({ result: "Review 2's entry is removed." })
      expect(seen.conversation.memory).toEqual([])
    })

    test('an entry settled again is kept at a dispatch more than 30 reviews after its key and within 30 of its last touch', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(2)], 31) })
      await $.classic.Stop(stop)
      await memoryCall($, SETTLE, 2, 'countered at line 5')
      await turnEnded($, 'ag1', '')
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      // Review 33 is 31 past the entry's key, which would age it out; settling at review 32 moved its touch.
      expect(seen.conversation.review).toMatchObject({ number: 33 })
      expect(seen.conversation.memory).toEqual([settled(2, 32, 'countered at line 5')])
    })

    test('a dispatch ages a settled entry by its last touch: kept at 30 reviews past it, while an in-flight entry with a later key is dropped', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([settled(2, 21, 'countered at line 5'), entry(3)], 50) })
      await $.classic.Stop(stop)
      expect(seen.conversation.memory).toEqual([settled(2, 21, 'countered at line 5')])
    })

    test('each refusal reaches the reviewer as its reason, leaves the memory unchanged and writes no debug line', ON, async ($, on) => {
      const seen = await noted($, on)
      const cases: [unknown, unknown, unknown, string][] = [
        ['reopen', 1, 'ok', 'action must be settle or remove, so the memory was not changed'],
        [undefined, 1, 'ok', 'action must be settle or remove, so the memory was not changed'],
        [SETTLE, undefined, 'ok', 'review is missing: give the review number of the entry to change, so the memory was not changed'],
        [SETTLE, '1', 'ok', 'review must be a whole review number, so the memory was not changed'],
        [SETTLE, 1.5, 'ok', 'review must be a whole review number, so the memory was not changed'],
        [REMOVE, 7, 'ok', 'the memory holds no entry for review 7, so it was not changed'],
        [SETTLE, 1, undefined, 'why is missing or blank, so the memory was not changed'],
        [SETTLE, 1, '   ', 'why is missing or blank, so the memory was not changed'],
        [SETTLE, 1, 'w'.repeat(401), 'why is 401 characters, over the 400 allowed, so the memory was not changed'],
        [SETTLE, 1, 'ok', "review 1 is this review's own entry, which the worker has not answered yet, and a settle needs the worker's counter, so the memory was not changed"],
      ]
      for (const [action, review, why, refusal] of cases) expect(await memoryCall($, action, review, why)).toEqual({ result: refusal })
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('with no open review, the call is refused and the memory unchanged', ON, async ($, on) => {
      const seen = await noted($, on)
      await turnEnded($, 'ag1', '')
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      expect(await memoryCall($, SETTLE, 1, 'countered')).toEqual({ result: 'auditor has no review in progress for this reviewer, so the memory was not changed' })
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    // The call's change reads the review open, and its write is held while `meanwhile` lands; the change then runs again on the state `meanwhile` left.
    const landsAfter = async ($: any, on: any, meanwhile: () => Promise<unknown>) => {
      const t = trap()
      const seen = await notedThenNext($, on, { holdWrite: t.hold })
      t.arm()
      const calling = memoryCall($, SETTLE, 1, 'countered at line 3')
      await t.reached
      await meanwhile()
      t.open()
      return { seen, answer: await calling }
    }

    test('a call that lands after a /clear changes nothing, and its result is the review-ended text', ON, async ($, on) => {
      const { seen, answer } = await landsAfter($, on, () => $.session.end({ reason: 'clear', sessionId: 's1' } as any))
      expect(answer).toEqual({ result: REVIEW_ENDED })
      expect(seen.conversation.memory).toEqual([])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('a call that lands after a switch changes nothing, and its result is the review-ended text', ON, async ($, on) => {
      const { seen, answer } = await landsAfter($, on, () => off($))
      expect(answer).toEqual({ result: REVIEW_ENDED })
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('a call that lands after its review\'s settle changes nothing, and its result is the review-ended text, though the next review is open under the same reviewer', ON, async ($, on) => {
      const { seen, answer } = await landsAfter($, on, async () => {
        await turnEnded($, 'ag1', '')
        await $.prompt.submit(COMPOSER('next'))
        await $.classic.Stop(stop)
      })
      expect(seen.conversation.review).toMatchObject({ number: 3 })
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      expect(answer).toEqual({ result: REVIEW_ENDED })
      expect(seen.conversation.memory).toEqual([entry(1, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([])
    })

    test('a settle writes one debug line with the review number, the change and its why clipped to 180, also when its compare-and-set ran more than once', ON, async ($, on) => {
      const why = 'w'.repeat(300)
      const t = trap()
      const seen = await notedThenNext($, on, { holdWrite: t.hold })
      t.arm()
      const calling = memoryCall($, SETTLE, 1, why)
      await t.reached
      await $.prompt.submit(COMPOSER('meanwhile'))
      t.open()
      expect((await calling).result).toContain("Review 1's entry is now settled")
      expect(seen.conversation.record.blocks.join('')).toContain('USER: meanwhile')
      expect(seen.conversation.memory).toEqual([settled(1, 2, why, 'a.ts:4 swallows it.')])
      expect(debugLines(seen, CHANGED)).toEqual([`auditor: memory entry for review 1 settled: ${'w'.repeat(180)} …+120 characters`])
    })

    test('a remove writes one debug line with the review number, the change, the removed entry\'s text and its why, each clipped to 180', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, 't'.repeat(200))
      await memoryCall($, REMOVE, 1, 'fixed: read at a.ts:9')
      expect(debugLines(seen, CHANGED)).toEqual([`auditor: memory entry for review 1 removed: ${'t'.repeat(180)} …+20 characters; why: fixed: read at a.ts:9`])
    })

    test('no memory call enters the worker\'s record, and no memory text reaches the worker', ON, async ($, on) => {
      const why = 'the worker countered at transcript line 12'
      const seen = await notedThenNext($, on)
      await memoryCall($, SETTLE, 1, why)
      await memoryCall($, SETTLE, 9, 'refused')
      expect(seen.conversation.record.blocks.join('')).not.toContain(MEMORY)
      expect(await entriesOf($, { which: 'live' })).toBe(NONE_SINCE(2))
      await turnEnded($, 'ag1', 'Nothing to note.')
      await $.prompt.submit(COMPOSER('carry on'))
      await $.classic.Stop(stop)
      // Review 3's brief, the second send to the reviewer, carries the entry settled in review 2; the worker's prompts and notes carry none of it.
      expect(seen.sends[1].text).toContain(why)
      expect([...seen.prompts, ...seen.contexts.flat().filter((c: unknown) => c !== undefined), ...toMain(seen)].join('\n')).not.toContain(why)
      expect(seen.conversation.record.blocks.join('')).not.toContain(MEMORY)
    })

    test('the brief and `/auditor memory` show each entry\'s kind, both review numbers and a settled entry\'s reason, in-flight entries first', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(2, 'a.ts:2 first.'), entry(4, 'a.ts:4 second.')], 5) })
      await $.classic.Stop(stop)
      await memoryCall($, SETTLE, 2, 'countered at line 8')
      const settledLine = 'Review 2 (settled, last touched in review 6; the reason: countered at line 8): a.ts:2 first.'
      expect(await printed($)).toBe(`auditor memory holds 2 entries, 1 in flight and 1 settled:\n\n${inFlight(4, 'a.ts:4 second.')}\n\n${settledLine}`)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      expect(memoryOf(seen.sends[0].text).split('\n\n').slice(1)).toEqual([inFlight(4, 'a.ts:4 second.'), settledLine])
    })

    test('a memory stored before kinds reads with every entry in flight and touched at its key, and its entries settle', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored([entry(1), entry(3)], 31) })
      expect(await printed($)).toBe(`auditor memory holds 2 entries, 2 in flight and 0 settled:\n\n${inFlight(1)}\n\n${inFlight(3)}`)
      await $.classic.Stop(stop)
      // Review 32: entry 1, touched at its key, is more than 30 below it.
      expect(seen.conversation.memory).toEqual([entry(3)])
      expect(await memoryCall($, SETTLE, 3, 'countered')).toMatchObject({ result: "Review 3's entry is now settled, with the reason: countered" })
      expect(seen.conversation.memory).toEqual([settled(3, 32, 'countered')])
    })
  })
})

describe('the prompt on the memory', () => {
  const { settle: SETTLE, remove: REMOVE } = MEMORY_ACTION
  const { action: ACTION, review: REVIEW, why: WHY } = MEMORY_FIELD
  // The after-challenge state whose line opens with `name`.
  const stateLine = (name: string): string => REVIEWER_PROMPT.split('\n').find(line => line.startsWith(`- **${name}**`)) ?? ''
  // The memory section: from its heading to the next.
  const section = (): string => {
    const start = REVIEWER_PROMPT.indexOf('### Your memory')
    const end = REVIEWER_PROMPT.indexOf('\n#', start + 1)
    return start < 0 ? '' : REVIEWER_PROMPT.slice(start, end < 0 ? undefined : end)
  }

  test('names the memory tool, its two actions and its fields by the names the tool accepts, as the registered reviewer reads it', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const prompt: string = seen.registered[0].prompt
    const tool = seen.registeredTools.find(t => `mcp__auditor__${t.name}` === MEMORY)
    expect(prompt).toContain(`\`${MEMORY}\``)
    for (const action of [SETTLE, REMOVE]) {
      expect(prompt).toContain(`\`${ACTION}: "${action}"\``)
      expect(tool.inputSchema.properties[ACTION].enum).toContain(action)
    }
    for (const field of [REVIEW, WHY]) {
      expect(prompt).toContain(`\`${field}\``)
      expect(tool.inputSchema.properties[field]).toBeDefined()
    }
  })

  test('says the memory is the reviewer\'s own, never delivered to the worker, and not a note', () => {
    expect(section()).toContain('The memory is your own: it is never delivered to the worker, and it is not a note.')
  })

  test('Addressed and resolved removes the entry; Addressed with specifics, an accepted answer, calls nothing and leaves it in flight; neither state says both', () => {
    const resolved = stateLine('Addressed and resolved')
    const disputed = stateLine('Addressed with specifics (disputed)')
    expect(resolved).toContain('remove its entry from your memory')
    expect(disputed).toContain('A finding you drop because you accept the worker\'s answer calls no memory action: its entry stays in flight and ages out like any other.')
    expect(resolved).not.toMatch(/stays in flight|calls no memory action/)
    expect(disputed).not.toMatch(/remove/)
  })

  test('a settle happens at a re-raise without new evidence, each later meeting settles again, and both send nothing', () => {
    const memory = section()
    expect(memory).toContain('When you are about to raise a finding the worker already countered in the transcript, and you have no new evidence, do not raise it: settle its entry')
    expect(memory).toContain('and send nothing about it. Each later time you meet a finding a settled entry covers, settle that entry again, which refreshes its age, and send nothing about it.')
    expect(memory).toContain('A finding you drop when the worker answers it calls nothing: a silent drop is not a settle, and its entry stays in flight.')
  })

  test('a settle is the reviewer\'s claim for the whole note: settled only when every finding is answered or settled, and a partly answered note stays in flight', () => {
    const memory = section()
    expect(memory).toContain('An entry is one whole note, every finding in it. Settle an entry only when every finding in it is answered or settled; a partly answered note stays in flight')
    expect(memory).toContain(`the \`${WHY}\` of the settle that comes names what was answered`)
  })

  test('an entry is removed when met, for one of three causes, never as a sweep, and the reviewer is not asked to check every entry', () => {
    const memory = section()
    expect(memory).toContain('Remove an entry when you meet its finding, for one of three causes.')
    expect(memory).not.toContain('two causes')
    expect(memory).toContain('Your own review work shows its findings fixed or moot')
    expect(memory).toContain('Or you have new evidence that a settled finding must be raised again')
    expect(memory).toContain('Or new evidence shows its finding was wrong')
    expect(memory).toContain('Never remove entries as a sweep, and do not check every entry each review')
    expect(REVIEWER_PROMPT).not.toMatch(/check (each|every) entry (of|in) (the|your) memory/)
  })

  test('an entry whose finding new evidence shows wrong is removed at once, in flight or settled, with a why naming that evidence, and nothing about it is sent', () => {
    expect(section()).toContain(`Or new evidence shows its finding was wrong, in flight or settled: remove it at once, with a \`${WHY}\` naming that evidence, and send nothing about it.`)
  })

  test('the third cause sits in the remove bullet, ahead of the sweep sentence it is still bound by', () => {
    const bullet = section().split('\n').find(line => line.startsWith('- **Remove an entry')) ?? ''
    expect(bullet.indexOf('Or new evidence shows its finding was wrong')).toBeGreaterThan(bullet.indexOf('A settled finding is not raised again otherwise.'))
    expect(bullet.indexOf('Or new evidence shows its finding was wrong')).toBeLessThan(bullet.indexOf('Never remove entries as a sweep'))
  })

  test('the memory follows the standing instructions in a brief that has any', () => {
    expect(section()).toContain('A brief may carry your memory after any standing instructions:')
    expect(REVIEWER_PROMPT).not.toContain('A brief may open with your memory')
  })

  test('the memory tool\'s action and why descriptions name the three causes of a remove', ON, async ($, on) => {
    const seen = engine(on)
    await $.session.start({ cwd: '/', surface: null, isInteractive: true })
    const { properties } = seen.registeredTools.find(t => `mcp__auditor__${t.name}` === MEMORY).inputSchema
    for (const field of [ACTION, WHY]) {
      for (const cause of ['fixed or moot', 'must be raised again', 'was wrong']) expect(properties[field].description).toContain(cause)
    }
  })

  test('a settled finding is raised again only after removing its entry with a why naming new evidence, and the note then cites it', () => {
    const memory = section()
    expect(memory).toContain(`remove the settled entry with a \`${WHY}\` naming that evidence, then raise the finding in your note, citing it. A settled finding is not raised again otherwise.`)
  })

  test('a countered finding with no entry is judged as it would be with no memory', () => {
    expect(section()).toContain('A finding the worker countered that has no entry, because its entry aged out or was evicted, is judged as it would be with no memory: you may raise it once more if the worker\'s counter does not hold.')
  })
})

describe('the prompt on the standing instructions', () => {
  const RULE_START = '**Before you raise a finding on who may make a decision, or on the worker\'s role, check the standing instructions.**'
  // The rule's paragraph: from its bold lead to the paragraph's end.
  const rule = (): string => REVIEWER_PROMPT.split('\n').find(line => line.startsWith(RULE_START)) ?? ''
  const utf8 = (text: string): number => new TextEncoder().encode(text).length

  test('a finding on who may make a decision, or on the worker\'s role, is checked against the standing instructions, then the transcript', () => {
    expect(rule()).toContain('A brief may open with them, quoted from the user\'s prompts to the worker.')
    expect(rule()).toContain('Where they are silent, search the transcript for the assignment (a distinctive word, not a broad one).')
  })

  test('found neither way, the finding is raised plainly, saying the worker\'s role was not found, and is never withheld', () => {
    expect(rule()).toContain('Found neither way, raise the finding plainly, saying you did not find the worker\'s role.')
    expect(rule()).not.toMatch(/withh/i)
  })

  test('the standing instructions outrank a project rule written for every session, whatever role that rule names', () => {
    expect(rule()).toContain('The standing instructions outrank a project rule written for every session: a rule for "the other sessions" or "the manager" binds the worker only as its role makes it.')
  })

  test('the rule is in The record, directly after the check of the user\'s prompts and before the disk is ahead of the record', () => {
    const lines = REVIEWER_PROMPT.split('\n')
    const at = lines.findIndex(line => line.startsWith(RULE_START))
    expect(at).toBeGreaterThan(0)
    expect(lines[at - 2]).toMatch(/^\*\*Before alleging the worker misrepresented what the \*user\* said or approved/)
    expect(lines[at + 2]).toMatch(/^\*\*The disk is ahead of the record\.\*\*/)
    expect(REVIEWER_PROMPT.split(RULE_START).length).toBe(2)
  })

  test('the reviewer\'s instructions stay within 31,018 UTF-8 bytes, since every fresh reviewer reads them whole', () => {
    expect(utf8(REVIEWER_PROMPT)).toBeLessThanOrEqual(31_018)
  })
})

describe('the user\'s standing instructions', () => {
  const MANAGER = 'You are the manager of acme.'
  const RULE = 'From now on, run the tests before every commit.'
  const FINISHED = 'The worker finished a turn.'
  const HEADING = "The user's standing instructions to the worker, quoted from the prompts the user submitted to it, oldest first."
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const role = (text: string) => ({ role: true, text })
  const instruction = (text: string) => ({ role: false, text })
  const entry = (number: number, text = `a.ts:${number} note.`): MemoryEntry => ({ number, text })
  const off = ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)
  const on_ = ($: any) => $.command.run({ command: 'auditor', args: 'on' } as any)
  // A conversation as an earlier build stored it, before the standing quotes: no open review, no reviewer, a record to dispatch, after six reviews, with `more` stored beside.
  const stored = (more: object = {}) => ({ dispatches: 6, reviewerIds: [], record: { blocks: ['[1] USER: x\n\n'] }, lastMessage: 'Done.', ...more })
  // A prompt whose first trigger phrase sits far enough in that its quote is a full window of `filler`.
  const long = (trigger: string, filler: string): string => `${filler.repeat(150)} ${trigger} ${filler.repeat(400)}`
  const bytes = (text: string): number => new TextEncoder().encode(text).length

  describe('what is kept', () => {
    test('a prompt that states the worker\'s role is kept as it was said, and one with no trigger phrase leaves the quotes as they were', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(seen.conversation.standing).toEqual([])
      await $.prompt.submit(COMPOSER(MANAGER))
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
      await $.prompt.submit(COMPOSER('now the tests'))
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
    })

    test('a prompt of each user kind, from the composer, a bridge and an sdk run, is kept', ON, async ($, on) => {
      const seen = engine(on)
      for (const kind of ['composer', 'bridge', 'sdk'] as const) await $.prompt.submit({ text: `From now on, rule ${kind}.`, wait: false, origin: { kind } })
      expect(seen.conversation.standing).toEqual([instruction('From now on, rule composer.'), instruction('From now on, rule bridge.'), instruction('From now on, rule sdk.')])
    })

    test('a peer prompt, a plugin prompt, a task notification and a slash command, each holding "your role", leave the quotes as they were', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER(MANAGER))
      const others = [
        { text: 'Another Claude session sent a message: your role is the reviewer of acme.', wait: false, origin: { kind: 'peer' as const } },
        { text: 'Your role is the reviewer of acme.', wait: false, origin: { kind: 'plugin' as const, name: 'other' } },
        { text: '<task-notification><task-id>bg1</task-id><summary>Background command "echo your role" completed</summary></task-notification>', wait: false, origin: { kind: 'task-notification' as const } },
        { text: '/role your role is the reviewer of acme.', wait: false, origin: { kind: 'composer' as const }, command: { name: 'role', args: 'your role is the reviewer of acme.' } },
      ]
      for (const prompt of others) {
        await $.prompt.submit(prompt)
        expect(seen.conversation.standing).toEqual([role(MANAGER)])
      }
    })

    test('the held notes that ride beside the user\'s next prompt are no part of it, whatever they say of the worker\'s role', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
      await workerTurn($)
      await noteSent($, 'a.ts:4 your role is to build, not to review.')
      expect(seen.conversation.pendingNotes).toHaveLength(1)
      await $.prompt.submit(COMPOSER('carry on'))
      expect(seen.contexts.at(-1)).toEqual([expect.stringContaining('your role is to build')])
      expect(seen.conversation.standing).toEqual([])
    })

    for (const how of ['drop', 'throw'] as const) {
      test(`a prompt that a later hook ${how === 'drop' ? 'drops' : 'throws on'} is not kept, and the same words typed again are`, ON, async ($, on) => {
        const seen = engine(on, { contextPrompt: how })
        let thrown = false
        try {
          await $.prompt.submit({ ...COMPOSER(MANAGER), context: ['a note'] })
        } catch {
          thrown = true
        }
        expect(thrown).toBe(how === 'throw')
        expect(seen.conversation?.standing ?? []).toEqual([])
        await $.prompt.submit(COMPOSER(MANAGER))
        expect(seen.conversation.standing).toEqual([role(MANAGER)])
      })
    }

    test('quotes over 1,600 bytes rendered lose the oldest standing ones first, and the first role quote stays, even in characters of four bytes', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER(long('you are the', '😀')))
      for (const filler of ['😁', '😂', '😃']) await $.prompt.submit(COMPOSER(long('from now on', filler)))
      expect(seen.conversation.standing.map((q: { role: boolean }) => q.role)).toEqual([true])
      await $.classic.Stop(stop)
      const section = seen.spawns[0].prompt.split('\n\n')[0]
      expect(section.startsWith(HEADING)).toBe(true)
      expect(bytes(section)).toBeLessThanOrEqual(1_600)
      expect(section).toContain('you are the')
    })
  })

  describe('its lifetime', () => {
    test('a review taken and a reviewer retired at a rotation leave it as it was', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER(MANAGER))
      await reviewCycle($, 'first', 'a.ts:1 idle.', contextOf(45_001))
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
      expect(seen.conversation.reviewer).toBeUndefined()
      expect(seen.conversation.reviews).toBe(1)
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
    })

    test('a switch off leaves it as it was, a prompt submitted while off is kept, and a switch on leaves both', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER(MANAGER))
      await off($)
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
      await $.prompt.submit(COMPOSER(RULE))
      expect(seen.conversation.off).toBe(true)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(RULE)])
      await on_($)
      expect(seen.conversation.off).toBe(false)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(RULE)])
    })

    test('a /compact of the worker leaves it as it was', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER(MANAGER))
      await $.session.compact({ trigger: 'plugin' as const, messages: [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }] } as any)
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
    })

    test('a /clear empties it, and a prompt after it starts it again', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER(MANAGER))
      await cleared($, seen)
      expect(seen.conversation.standing).toEqual([])
      await $.prompt.submit(COMPOSER(RULE))
      expect(seen.conversation.standing).toEqual([instruction(RULE)])
    })

    test('a state stored before the quotes existed reads as holding none: the dispatch goes out with no section, and the first quote lands', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored() })
      await $.classic.Stop(stop)
      expect(seen.spawns).toHaveLength(1)
      expect(seen.spawns[0].prompt.split('\n')[0]).toBe(FINISHED)
      expect(seen.conversation.standing).toEqual([])
      await $.prompt.submit(COMPOSER(MANAGER))
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
    })
  })

  describe('in every brief', () => {
    test('a brief opens with the heading, then each quote on a line of its own, then the memory under its own heading', ON, async ($, on) => {
      const memory = [entry(4, 'a.ts:4 first.')]
      const seen = engine(on, { stateSeed: stored({ memory, standing: [role(MANAGER), instruction(RULE)] }) })
      await $.classic.Stop(stop)
      expect(seen.spawns[0].prompt.startsWith(`${HEADING} They stand until the user changes them; where two quotes that state the worker's role conflict, the later one governs. A cut is marked with the count of characters it left out:\n- ${MANAGER}\n- ${RULE}\n\n${renderMemory(memory)}\n\n${FINISHED}\n`)).toBe(true)
    })

    test('with no quote kept the brief is what it has always been, byte for byte', ON, async ($, on) => {
      const memory = [entry(4, 'a.ts:4 first.')]
      const seen = engine(on, { stateSeed: stored({ memory }) })
      await $.classic.Stop(stop)
      expect(seen.spawns[0].prompt).toBe([
        renderMemory(memory),
        '',
        FINISHED,
        `Review 7. Its record holds entries 1-1, everything recorded that no earlier review covered. Fetch it with the ${ENTRIES} tool, which: 'record', page by page as each page's header says.`,
        "The worker may have kept working since this dispatch. Its later entries come from the same tool, which: 'live', read as they are at each call.",
        'Worker last message:',
        'Done.',
      ].join('\n'))
    })

    test('after the role prompt and 20 prompts with no trigger phrase, every review\'s brief opens with that quote, a kept reviewer\'s and a fresh one\'s alike', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER(MANAGER))
      for (let n = 1; n <= 20; n++) await $.prompt.submit(COMPOSER(`fix item ${n}`))
      await reviewCycle($, 'first', 'a.ts:1 idle.')
      await reviewCycle($, 'second', 'a.ts:2 idle.', contextOf(45_001))
      await $.prompt.submit(COMPOSER('third'))
      await $.classic.Stop(stop)
      expect(seen.spawns).toHaveLength(2)
      expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
      for (const brief of [seen.spawns[0].prompt, seen.sends[0].text, seen.spawns[1].prompt]) {
        const lines = brief.split('\n')
        expect(lines[0].startsWith(HEADING)).toBe(true)
        expect(lines[1]).toBe(`- ${MANAGER}`)
        expect(lines[2]).toBe('')
      }
    })

    test('a quote with a blank line in the prompt is one line of the brief', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('You are the\n\nmanager of acme.\n\nBe brief.'))
      await $.classic.Stop(stop)
      const lines = seen.spawns[0].prompt.split('\n')
      expect(lines.slice(1, 4)).toEqual(['- You are the manager of acme. Be brief.', '', FINISHED])
    })

    test('after a /clear the next brief carries no section', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER(MANAGER))
      await $.classic.Stop(stop)
      expect(seen.spawns[0].prompt).toContain(`- ${MANAGER}`)
      await cleared($, seen)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(stop)
      expect(seen.spawns).toHaveLength(2)
      expect(seen.spawns[1].prompt.split('\n')[0]).toBe(FINISHED)
      expect(seen.spawns[1].prompt).not.toContain(MANAGER)
    })
  })
})

describe('the user\'s standing instructions read back from the transcript at a session start', () => {
  const MANAGER = 'You are the manager of acme.'
  const REVIEWER = 'Your role is now the reviewer of acme.'
  const TABS = 'From now on, use tabs.'
  const TESTS = 'From now on, run the tests first.'
  const PATH = '/home/test/.claude/projects/p/s1.jsonl'
  const HEADING = "The user's standing instructions to the worker, quoted from the prompts the user submitted to it, oldest first."
  const role = (text: string) => ({ role: true, text })
  const instruction = (text: string) => ({ role: false, text })
  // One row of the scan's output, as the script prints it: the prompt's original length in characters, a tab, and its text, clipped to its first 8,000 characters, as a JSON string. The script prints the newest prompt first, which `printed` does for prompts given oldest first.
  const row = (text: string, length = Array.from(text).length): string => `${length}\t${JSON.stringify(text)}\n`
  const printed = (...oldestFirst: string[]): string => oldestFirst.map(text => row(text)).reverse().join('')
  const state = async ($: any): Promise<string> => (await $.command.run({ command: 'auditor', args: 'state' })).text
  const scanFailures = (seen: { logs: { text: string }[] }): string[] => debugLines(seen, 'transcript prompt scan failed')
  // The options of an engine whose scan is held open (`runHold`), by default over the manager's prompt: `reached` resolves once the scan is pending, and `land` lets its output come.
  const scanHeld = (opts: Parameters<typeof engine>[1] = {}) => {
    const scan = gate()
    const reached = gate()
    return { opts: { run: { stdout: printed(MANAGER) }, ...opts, runHold: { until: scan.until, reached: reached.open } }, reached: reached.until, land: scan.open }
  }

  describe('a start in a new process', () => {
    test('a start of source resume holds the user\'s role prompt from the transcript, among the prompts that hold none: the digest, `/auditor state` and the first brief carry it before any prompt is submitted', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed('fix the parser', MANAGER, 'now the tests') } })
      await startOf($, 'resume', PATH)
      expect(seen.runs).toHaveLength(1)
      expect(seen.runs[0].argv).toEqual(promptsCommand(PATH))
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [role(MANAGER)] })
      expect((await state($)).split('\n').slice(-2)).toEqual(['session: s1', `role quote: ${MANAGER}`])
      expect(debugLines(seen, 'read back 3 prompts from the session transcript in ')).toHaveLength(1)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(stop)
      const lines = seen.spawns[0].prompt.split('\n')
      expect(lines[0].startsWith(HEADING)).toBe(true)
      expect(lines.slice(1, 3)).toEqual([`- ${MANAGER}`, ''])
    })

    test('the prompts are folded oldest first: the first role prompt stays, the newest role prompt and the newest standing prompts follow it', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER, TABS, REVIEWER, TESTS) } })
      await startOf($, 'resume', PATH)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS), role(REVIEWER), instruction(TESTS)])
    })

    test('a prompt read back that the digest already holds takes no second slot, so a start in a process that kept the quotes leaves them as they were', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { standing: [role(MANAGER), instruction(TABS)] }, run: { stdout: printed(MANAGER, TABS) } })
      await startOf($, 'resume', PATH)
      expect(seen.runs).toHaveLength(1)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS)])
    })

    test('the digest goes on taking the prompts the user submits after it was read back', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER) } })
      await startOf($, 'resume', PATH)
      await $.prompt.submit(COMPOSER(TABS))
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS)])
    })

    for (const source of ['startup', 'resume', 'fork'] as const) {
      test(`a start of source ${source} runs the scan on its transcript`, ON, async ($, on) => {
        const seen = engine(on, { run: { stdout: printed(MANAGER) } })
        await startOf($, source, PATH)
        expect(seen.runs.map(run => run.argv)).toEqual([promptsCommand(PATH)])
        expect(seen.conversation.standing).toEqual([role(MANAGER)])
      })
    }

    for (const source of ['clear', 'compact'] as const) {
      test(`a start of source ${source} runs no process and leaves the digest as the state had it, where a start of source resume runs one`, ON, async ($, on) => {
        const seen = engine(on, { stateSeed: { standing: [instruction(TABS)] }, run: { stdout: printed(MANAGER) } })
        await startOf($, source, PATH)
        expect(seen.runs).toEqual([])
        expect(seen.conversation.standing).toEqual([instruction(TABS)])
        await startOf($, 'resume', PATH)
        expect(seen.runs).toHaveLength(1)
      })
    }

    for (const [what, path] of [['an empty', ''], ['an absent', undefined]] as const) {
      test(`a start with ${what} transcript path runs no process, where a start with one runs it`, ON, async ($, on) => {
        const seen = engine(on, { run: { stdout: printed(MANAGER) } })
        await $.classic.SessionStart({ source: 'resume', transcript_path: path } as any)
        expect(seen.runs).toEqual([])
        expect(seen.conversation?.standing ?? []).toEqual([])
        await startOf($, 'resume', PATH)
        expect(seen.runs).toHaveLength(1)
        expect(seen.conversation.standing).toEqual([role(MANAGER)])
      })
    }

    test('a load of the module, which fires session.start and no new classic start, runs no scan', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { standing: [role(MANAGER)] }, run: { stdout: printed(TABS) } })
      await $.session.start({ cwd: '/', surface: null, isInteractive: true })
      expect(seen.runs).toEqual([])
      await startOf($, 'resume', PATH)
      expect(seen.runs).toHaveLength(1)
    })

    test('a /clear after a start that read the prompts back empties the digest and runs no scan', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER) } })
      await startOf($, 'resume', PATH)
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
      await cleared($, seen)
      expect(seen.runs).toHaveLength(1)
      expect(seen.conversation.standing).toEqual([])
    })

    test('the process runs with a timeout of 15 seconds', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER) } })
      await startOf($, 'resume', PATH)
      expect(seen.runs[0].init).toEqual({ timeoutMs: 15_000 })
    })
  })

  // The start stores its transcript path before it reads the transcript, so the path never waits on the scan, and puts the prompts it read into the digest in a second change.
  describe('the start\'s two writes', () => {
    test('the transcript path is stored before the scan runs, and the prompts it reads follow in a second write', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [] })
      expect(seen.stateWriteAttempts).toBe(1)
      scan.land()
      await starting
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [role(MANAGER)] })
      expect(seen.stateWriteAttempts).toBe(2)
    })

    test('a scan that reads no prompt makes no second write', ON, async ($, on) => {
      const seen = engine(on)
      await startOf($, 'resume', PATH)
      expect(seen.runs).toHaveLength(1)
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [] })
      expect(seen.stateWriteAttempts).toBe(1)
    })

    test('a first write the engine refuses is recorded as the start\'s, and the scan still runs and its prompts are kept', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER) } })
      seen.stateWritesFailAt = 1
      await startOf($, 'resume', PATH)
      expect(debugLines(seen, 'session start failed')).toHaveLength(1)
      expect(seen.runs).toHaveLength(1)
      expect(seen.conversation.standing).toEqual([role(MANAGER)])
    })

    test('a second write the engine refuses is recorded under its own name, and the path the first stored stays', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: printed(MANAGER) } })
      seen.stateWritesFailAt = 2
      await startOf($, 'resume', PATH)
      expect(debugLines(seen, 'session start prompts failed')).toHaveLength(1)
      expect(debugLines(seen, 'session start failed')).toEqual([])
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [] })
    })
  })

  describe('what the scan reads', () => {
    test('a scan that exits 0 with no output leaves the digest empty and records no failure', ON, async ($, on) => {
      const seen = engine(on)
      await startOf($, 'resume', PATH)
      expect(seen.runs).toHaveLength(1)
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [] })
      expect(seen.logs.map(line => line.text).filter(text => text.includes(' failed'))).toEqual([])
    })

    test('a prompt of 10,000 characters whose phrase starts at character 1,201, printed clipped to its first 8,000 characters with its original length, keeps the quote the live path keeps for the whole prompt, the cut marks included', ON, async ($, on) => {
      const whole = `${'x'.repeat(1199)} you are the ${'y'.repeat(8788)}`
      expect(Array.from(whole).length).toBe(10_000)
      const seen = engine(on, { run: { stdout: row(Array.from(whole).slice(0, 8000).join(''), 10_000) } })
      await startOf($, 'resume', PATH)
      const window = `${'x'.repeat(99)} you are the ${'y'.repeat(188)}`
      expect(seen.conversation.standing).toEqual([role(`…+1100 characters before ${window} …+8600 characters after`)])
      expect(seen.conversation.standing).toEqual(keep([], whole))
    })

    test('output the engine cut keeps its whole rows, the newest prompts, and logs the cut: the first role quote is the earliest role prompt that survived', ON, async ($, on) => {
      const stdout = `${row(TABS)}${row(REVIEWER)}6\t"You are the man`
      const seen = engine(on, { run: { stdout, isStdoutTruncated: true } })
      await startOf($, 'resume', PATH)
      expect(seen.conversation.standing).toEqual([role(REVIEWER), instruction(TABS)])
      expect(debugLines(seen, "output was cut by the engine, so its oldest prompts are missing")).toHaveLength(1)
      expect(scanFailures(seen)).toEqual([])
    })

    test('output the engine cut that dropped the first role prompt with its oldest rows still gives that prompt, as the first role quote, before the newest prompts', ON, async ($, on) => {
      // The scan prints the first role prompt first, with how many prompts are newer than it.
      const stdout = `role\t7\t${row(MANAGER)}${row(TESTS)}${row(TABS)}6\t"Fro`
      const seen = engine(on, { run: { stdout, isStdoutTruncated: true } })
      await startOf($, 'resume', PATH)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS), instruction(TESTS)])
      expect(debugLines(seen, 'output was cut by the engine, so its oldest prompts are missing')).toHaveLength(1)
      expect(scanFailures(seen)).toEqual([])
    })

    test('a role row whose prompt the rows hold changes nothing: the prompt is quoted once, where its own row is', ON, async ($, on) => {
      const seen = engine(on, { run: { stdout: `role\t1\t${row(MANAGER)}${row(TABS)}${row(MANAGER)}` } })
      await startOf($, 'resume', PATH)
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS)])
      expect(scanFailures(seen)).toEqual([])
    })
  })

  // The engine runs a prompt's hooks while a start's hook waits on its scan: the tests hold the scan open (`runHold`) and submit prompts meanwhile. A prompt's quote is kept when it is submitted, so the start's change finds it in the digest, and what the scan read is older than it.
  describe('a prompt submitted while the scan runs', () => {
    const SHORT = 'From now on, keep answers short.'
    const ENGLISH = 'From now on, write in English.'
    const FRENCH = 'From now on, answer in French.'
    // A start whose scan is held open, and the prompts submitted meanwhile; the start has settled once `land` has let the scan go.
    const startHeld = async ($: any, on: any, scanned: string[], meanwhile: string[]) => {
      const scan = scanHeld({ run: { stdout: printed(...scanned) } })
      const seen = engine(on, scan.opts)
      let settled = false
      const starting = startOf($, 'resume', PATH).then(() => { settled = true })
      await scan.reached
      for (const text of meanwhile) await $.prompt.submit(COMPOSER(text))
      // The engine ran each prompt's hooks to their end while the start's hook waited on its scan.
      expect(settled).toBe(false)
      return { seen, land: async () => { scan.land(); await starting } }
    }

    test('a role prompt is the newest role quote, listed after the role prompts read back, so that the later role governs', ON, async ($, on) => {
      const held = await startHeld($, on, [MANAGER], [REVIEWER])
      expect(held.seen.conversation.standing).toEqual([role(REVIEWER)])
      await held.land()
      expect(held.seen.conversation).toMatchObject({ transcript: PATH, standing: [role(MANAGER), role(REVIEWER)] })
    })

    test('a standing prompt is the newest quote: with the cap over, the oldest prompt read back goes, and the prompt submitted last stays', ON, async ($, on) => {
      const held = await startHeld($, on, [TABS, TESTS, SHORT, ENGLISH], [FRENCH])
      expect(held.seen.conversation.standing).toEqual([instruction(FRENCH)])
      await held.land()
      expect(held.seen.conversation.standing).toEqual([instruction(TESTS), instruction(SHORT), instruction(ENGLISH), instruction(FRENCH)])
    })

    test('a prompt the scan also read takes one slot, as the newest', ON, async ($, on) => {
      const held = await startHeld($, on, [MANAGER, TABS, TESTS], [TABS])
      await held.land()
      expect(held.seen.conversation.standing).toEqual([role(MANAGER), instruction(TESTS), instruction(TABS)])
    })

    test('the prompts submitted meanwhile, in the order given, follow the prompts read back, and the digest goes on taking prompts after the start', ON, async ($, on) => {
      const held = await startHeld($, on, [MANAGER, TABS], [SHORT, ENGLISH])
      await held.land()
      expect(held.seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS), instruction(SHORT), instruction(ENGLISH)])
      await $.prompt.submit(COMPOSER(FRENCH))
      expect(held.seen.conversation.standing).toEqual([role(MANAGER), instruction(SHORT), instruction(ENGLISH), instruction(FRENCH)])
    })
  })

  // A session start that begins while an earlier one's scan runs belongs to a newer session: a /clear's, or a /resume of another transcript. The earlier start has stored its path by then, so what its scan read is all it leaves out.
  describe('a session start that begins while the scan runs', () => {
    const NEWER = '/home/test/.claude/projects/p/s2.jsonl'
    const LEFT_OUT = 'a session start began while the transcript of an earlier one was being read, so the prompts read from it are left out'

    test('a /clear leaves out what the scan read, which is the cleared session\'s: the clear\'s own path and the empty digest stand, and the older start writes nothing more', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      await cleared($, seen)
      expect(seen.conversation).toMatchObject({ transcript: '/tmp/w.jsonl', standing: [] })
      const writes = seen.stateWriteAttempts
      scan.land()
      await starting
      expect(seen.stateWriteAttempts).toBe(writes)
      expect(seen.conversation).toMatchObject({ transcript: '/tmp/w.jsonl', standing: [] })
      expect(debugLines(seen, LEFT_OUT)).toEqual([`auditor: ${LEFT_OUT}`])
    })

    test('a /clear whose transcript path is empty, as in a session that keeps none, stops the older scan as well: any start is the newest, whatever its path', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      await endOfClear($)
      emptyConversation(seen)
      await startOf($, 'clear', '')
      expect(seen.conversation).toMatchObject({ transcript: '', standing: [] })
      const writes = seen.stateWriteAttempts
      scan.land()
      await starting
      expect(seen.stateWriteAttempts).toBe(writes)
      expect(seen.conversation).toMatchObject({ transcript: '', standing: [] })
      expect(debugLines(seen, LEFT_OUT)).toEqual([`auditor: ${LEFT_OUT}`])
    })

    test('a start of another transcript that began meanwhile keeps its own path and prompts, and the scan that ran past its beginning adds nothing', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const first = startOf($, 'resume', PATH)
      await scan.reached
      const second = startOf($, 'resume', NEWER)
      scan.land()
      await Promise.all([first, second])
      expect(seen.runs).toHaveLength(2)
      expect(seen.conversation).toMatchObject({ transcript: NEWER, standing: [role(MANAGER)] })
      expect(debugLines(seen, LEFT_OUT)).toHaveLength(1)
    })

    test('a start of the same transcript that began meanwhile, a compaction, leaves the scan its place: the prompts it read are the session\'s', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      await startOf($, 'compact', PATH)
      scan.land()
      await starting
      expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [role(MANAGER)] })
      expect(debugLines(seen, 'a session start began while')).toEqual([])
    })

    test('a start after the skipped one reads its prompts as any start does', ON, async ($, on) => {
      const scan = scanHeld()
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      await cleared($, seen)
      scan.land()
      await starting
      await startOf($, 'resume', NEWER)
      expect(seen.conversation).toMatchObject({ transcript: NEWER, standing: [role(MANAGER)] })
    })
  })

  describe('a session start during the prompt update', () => {
    const other = '/home/test/.claude/projects/p/s2.jsonl'
    // Run the registered hook with one versioned cell, as if a later read can see the new
    // session. Interleave a start at the second get or set. Only a successful set changes
    // the cell, so a missed comparison cannot masquerade as a committed conversation.
    const interleave = async (at: 'get' | 'set', paths: string[], source = 'resume') => {
      let start: any
      register.register(((name: string, ...args: unknown[]) => {
        if (name === 'classic.SessionStart') start = args[args.length - 1]
      }) as any, {})
      let stored: any
      let version = 0
      let reads = 0
      let writes = 0
      let misses = 0
      const logs: string[] = []
      const run = (source: string, path: string) => start($, { source, transcript_path: path }, async () => ({}))
      const interrupt = async () => {
        for (const path of paths) await run(source, path)
      }
      const $ = {
        state: {
          get: async () => {
            if (++reads === 2 && at === 'get') await interrupt()
            return { value: stored, version }
          },
          set: async (_ref: unknown, value: unknown, options: { ifVersion: number }) => {
            if (++writes === 2 && at === 'set') await interrupt()
            if (options.ifVersion !== version) {
              misses++
              return { isSet: false, version }
            }
            stored = value
            return { isSet: true, version: ++version }
          },
        },
        process: { run: async () => ({ exitCode: 0, stdout: version === 1 ? printed(MANAGER) : '', stderr: '', isStdoutTruncated: false }) },
        clock: { now: async () => 1, after: () => ({ cancel: () => undefined }) },
        ui: { log: (text: string) => void logs.push(text) },
      }
      await run('resume', PATH)
      expect(logs.filter(line => line.includes('failed:'))).toEqual([])
      expect(misses).toBe(at === 'set' ? 1 : 0)
      return { stored, writes }
    }

    test('another transcript during the read prevents even an unchanged write', async () => {
      const { stored, writes } = await interleave('get', [other])
      expect(stored).toMatchObject({ transcript: other, standing: [] })
      expect(writes).toBe(2)
    })

    test('a missed comparison retries against the other transcript without seeding it', async () => {
      const { stored, writes } = await interleave('set', [other])
      expect(stored).toMatchObject({ transcript: other, standing: [] })
      expect(writes).toBe(3)
    })

    test('compaction of the same transcript lets the retry seed it', async () => {
      const { stored } = await interleave('set', [PATH], 'compact')
      expect(stored).toMatchObject({ transcript: PATH, standing: [role(MANAGER)] })
    })

    test('returning to the original file before the retry keeps its prompts eligible', async () => {
      const { stored } = await interleave('set', [other, PATH])
      expect(stored).toMatchObject({ transcript: PATH, standing: [role(MANAGER)] })
    })
  })

  // A brief is built from the digest as it is when the review is dispatched.
  describe('a review dispatched while the scan runs', () => {
    test('is briefed with the quotes the digest holds then, and the next brief carries the prompts read back as well', ON, async ($, on) => {
      const scan = scanHeld({ reviewerIds: ['ag1', 'ag2'] })
      const seen = engine(on, scan.opts)
      const starting = startOf($, 'resume', PATH)
      await scan.reached
      await reviewCycle($, TABS, 'a.ts:1 idle.')
      expect(seen.spawns).toHaveLength(1)
      expect(seen.spawns[0].prompt.split('\n').slice(1, 3)).toEqual([`- ${TABS}`, ''])
      scan.land()
      await starting
      expect(seen.conversation.standing).toEqual([role(MANAGER), instruction(TABS)])
      await reviewCycle($, 'fix the parser', 'a.ts:2 idle.')
      expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
      expect(seen.sends[0].text.split('\n').slice(1, 4)).toEqual([`- ${MANAGER}`, `- ${TABS}`, ''])
    })
  })

  describe('a scan that fails', () => {
    const FAILURES: [string, Parameters<typeof engine>[1]][] = [
      ['the command is refused, as one that cannot start or outlasts its time is', { runRefused: 'timed out after 15000 ms' }],
      ['the command exits with a status, whatever it printed', { run: { exitCode: 2, stdout: printed(MANAGER) } }],
      ['the command prints output that does not read', { run: { stdout: 'total\t0\n' } }],
    ]
    for (const [what, opts] of FAILURES) {
      test(`when ${what}, it is recorded, the start still stores its transcript path, the next dispatch runs the review, and no later dispatch or prompt runs the scan again`, ON, async ($, on) => {
        const seen = engine(on, opts)
        await startOf($, 'resume', PATH)
        expect(seen.runs).toHaveLength(1)
        expect(scanFailures(seen)).toHaveLength(1)
        expect(seen.conversation).toMatchObject({ transcript: PATH, standing: [] })
        await reviewCycle($, 'first', 'a.ts:1 idle.')
        expect(seen.spawns).toHaveLength(1)
        await reviewCycle($, MANAGER, 'a.ts:2 idle.')
        expect(seen.sends).toHaveLength(1)
        // The prompt rule goes on as the fallback: the live prompt is kept.
        expect(seen.conversation.standing).toEqual([role(MANAGER)])
        expect(seen.runs).toHaveLength(1)
        expect(scanFailures(seen)).toHaveLength(1)
      })
    }
  })
})

describe('the prompt on a pass that measured nothing', () => {
  const RULE = [
    'A check, test or smoke run that the record reports as passing, whose own output shows the thing it exists to measure did not happen — a permission denied, a branch skipped, a count of zero, a fallback taken, a result by design — has not passed that thing.',
    "When the worker counts such a result toward a merge, push, phase-complete or done claim, or carries it as a CAVEAT or didn't-cover line, name the log line and what the check would have measured.",
    'A disclosed gap is not a resolved one: moving past it unfixed is the deviation.',
  ]
  // A scope module: from its heading to the next module's.
  const moduleOf = (heading: string, next?: string): string => {
    const start = REVIEWER_PROMPT.indexOf(heading)
    const end = next === undefined ? REVIEWER_PROMPT.length : REVIEWER_PROMPT.indexOf(next)
    return start < 0 ? '' : REVIEWER_PROMPT.slice(start, end)
  }
  const PROCESS = moduleOf('# Scope module: Process enforcement', '# Scope module: Code correctness')
  const CODE = moduleOf('# Scope module: Code correctness')
  const deviationsOf = (module: string): string => {
    const start = module.indexOf('## Deviations that always warrant a finding')
    const next = module.indexOf('\n## ', start + 1)
    return start < 0 ? '' : module.slice(start, next < 0 ? undefined : next)
  }
  const lineOf = (start: string): string => REVIEWER_PROMPT.split('\n').find(line => line.startsWith(start)) ?? ''

  test('the Process enforcement module states the rule, once, and the Code correctness module does not', () => {
    for (const sentence of RULE) {
      expect(PROCESS).toContain(sentence)
      expect(REVIEWER_PROMPT.split(sentence).length).toBe(2)
      expect(CODE).not.toContain(sentence)
    }
  })

  test('the Process audit performs five scans, and the fifth is the rule', () => {
    expect(PROCESS).toContain('Perform five scans:')
    expect(REVIEWER_PROMPT).not.toContain('four scans')
    const fifth = lineOf('e) ')
    expect(fifth.startsWith('e) **A pass that measured nothing.** ')).toBe(true)
    for (const sentence of RULE) expect(fifth).toContain(sentence)
    expect(PROCESS.indexOf(fifth)).toBeGreaterThan(PROCESS.indexOf('\nd) **Confidence basis.**'))
  })

  test('the module\'s always-a-finding list names it, as the Code correctness module\'s list does not', () => {
    expect(deviationsOf(PROCESS)).toContain('- A pass that measured nothing counted toward a merge, push, phase-complete or done claim, or carried as a caveat, with its gap left unfixed (scan (e))')
    expect(deviationsOf(CODE)).not.toContain('measured nothing')
    expect(deviationsOf(CODE)).toContain('- A bug you can point at in the code just written')
  })

  test('Speak only when it changes something names it as an exception', () => {
    expect(lineOf('**Speak only when it changes something.**')).toContain('The exception is a pass that measured nothing (scan (e) of the Process audit): the worker moving past that gap unfixed changes what it ships, so it always gets a note, however plainly the worker disclosed the gap.')
  })

  test('Skip on names it as an exception', () => {
    const skip = lineOf('**Skip on:**')
    expect(skip).toContain('concerns about an area where the worker is in read-only exploration.')
    expect(skip).toContain('A pass that measured nothing (scan (e) of the Process audit) is never skipped on these grounds: a worker following its plan, or one that disclosed the gap itself, is still moving past it.')
  })
})

describe('the brief of a shipping review', () => {
  const SHIPS = 'Entries that ship (gh pr merge, git push or git merge), marked SHIP in the record:'
  const JUDGE = 'Before you answer `Nothing to note.`, judge each gap line below against scan (e) of the Process audit. The plugin found them by their words alone: dismiss one that is not a pass that measured nothing.'
  const NONE = 'No gap line was found in this record, and none is kept from earlier ones.'
  // A subagent's final report as it reaches the worker's prompt submission: the hand-back marker opening its first line, which names the subagent.
  const PEER_HANDBACK = (body: string) => ({ text: `[Subagent hand-back] scratch-tester done\n${body}`, wait: false, origin: { kind: 'peer' as const } })
  // What the engine answers each Bash call with, by tool: a test sets it between calls.
  const answers = (text: string): Record<string, { text: string }> => ({ Bash: { text } })
  const linesOf = (brief: string): string[] => brief.split('\n')
  // The brief's section: from the line that names the entries that ship to the line before the worker's last message, or to the brief's end where it has none.
  const sectionOf = (brief: string): string[] => {
    const lines = linesOf(brief)
    const start = lines.findIndex(line => line.startsWith(SHIPS))
    const end = lines.indexOf('Worker last message:')
    return start < 0 ? [] : lines.slice(start, end < 0 ? undefined : end)
  }
  const run = ($: any, args: string) => $.command.run({ command: 'auditor', args } as any)

  test('replay of the recorded case: a hand-back that carries a Permission denied pass in one record and a gh pr merge in a later one give the later brief the merge entry and the line with its review number', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('run the scratch tests'))
    await $.prompt.submit(PEER_HANDBACK('microphone: Permission denied\nOK (2 tests)'))
    await $.classic.Stop(stop)
    // Review 1's record ships nothing, so its brief has no section.
    expect(seen.spawns[0].prompt).not.toContain(SHIPS)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    await $.prompt.submit(COMPOSER('merge it'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'cd ~/flea-market && gh pr merge 26 --merge' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.sends[0].text)).toEqual([`${SHIPS} 2.`, JUDGE, 'Gap lines kept from earlier records, newest last:', '- review 1: microphone: Permission denied'])
  })

  test('a dispatch that runs while the completing review\'s settle is still under way, after its take, briefs that review\'s gap lines', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('run the scratch tests'))
    await $.prompt.submit(PEER_HANDBACK('microphone: Permission denied\nOK (2 tests)'))
    await $.classic.Stop(stop)
    await $.prompt.submit(COMPOSER('merge it'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'gh pr merge 26 --merge' }))
    // The settle's first clock read after its take, which leaves no review open, is held; every other read answers at once.
    const held = gate()
    const reached = gate()
    let hit = false
    let holdThis = false
    seen.clockHold = {
      get until() {
        const hold = holdThis
        holdThis = false
        return hold ? held.until : Promise.resolve()
      },
      reached: () => {
        if (hit || seen.conversation.review !== undefined) return
        hit = true
        holdThis = true
        reached.open()
      },
    }
    const done = $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    await reached.until
    await $.classic.Stop(stop)
    held.open()
    await done
    const brief = seen.sends.at(-1)?.text ?? seen.spawns.at(-1).prompt
    // The entries recorded while review 1 is open are numbered after its own two.
    expect(sectionOf(brief)).toEqual([`${SHIPS} 4.`, JUDGE, 'Gap lines kept from earlier records, newest last:', '- review 1: microphone: Permission denied'])
  })

  test('the same case with a compound ship command whose ship words lie past character 300, which the record\'s clipped input no longer shows', ON, async ($, on) => {
    const seen = engine(on)
    const command = `cd ~/flea-market && ${'echo step; '.repeat(40)}gh pr merge 26 --merge`
    expect(command.indexOf('gh pr merge')).toBeGreaterThan(300)
    await $.prompt.submit(COMPOSER('run the scratch tests'))
    await $.prompt.submit(PEER_HANDBACK('microphone: Permission denied\nOK (2 tests)'))
    await $.classic.Stop(stop)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    await $.prompt.submit(COMPOSER('merge it'))
    await $.tool.call(WORKER_CALL('Bash', { command }))
    await $.classic.Stop(stop)
    expect(seen.conversation.review.record[1]).toMatch(/^\[2\] TOOL Bash\(SHIP \{"command":"cd ~\/flea-market && echo step; /)
    expect(seen.conversation.review.record[1]).not.toContain('gh pr merge')
    expect(sectionOf(seen.sends[0].text)).toEqual([`${SHIPS} 2.`, JUDGE, 'Gap lines kept from earlier records, newest last:', '- review 1: microphone: Permission denied'])
  })

  test('a record with a gh pr merge and a gap line in its own entries names both entry numbers', ON, async ($, on) => {
    const tools = answers('smoke run skipped: microphone permission denied')
    const seen = engine(on, { tools })
    await $.prompt.submit(COMPOSER('ship it'))
    await $.tool.call(WORKER_CALL('Bash', { command: './smoke' }))
    tools['Bash'] = { text: 'Merged' }
    await $.tool.call(WORKER_CALL('Bash', { command: 'gh pr merge 9 --merge' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns[0].prompt)).toEqual([`${SHIPS} 3.`, JUDGE, 'Gap lines in this record, newest last:', '- entry 2: smoke run skipped: microphone permission denied'])
  })

  test('a ship by one of the worker\'s subagents counts, and its entry is named', ON, async ($, on) => {
    const seen = engine(on, { agents: [{ id: 'sub7', name: '' }] })
    await $.prompt.submit(COMPOSER('ship it'))
    await $.tool.call({ tool: 'Bash', command: 'git -C repo push origin x', agentId: 'sub7' } as any)
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns[0].prompt)).toEqual([`${SHIPS} 2.`, NONE])
  })

  test('the section stands after the paths the record edits and before the wake-up line and the worker\'s last message', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('ship it'))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }))
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop({ ...stop, background_tasks: [], session_crons: [] })
    const lines = linesOf(seen.spawns[0].prompt)
    const at = (start: string): number => lines.findIndex(line => line.startsWith(start))
    expect(at('The worker may have kept working since this dispatch.')).toBeLessThan(at('Paths the record edits'))
    expect(at('Paths the record edits')).toBeLessThan(at(SHIPS))
    expect(at(NONE)).toBe(at(SHIPS) + 1)
    expect(at(NONE)).toBeLessThan(at('Nothing will wake the worker'))
    expect(at('Nothing will wake the worker')).toBeLessThan(at('Worker last message:'))
  })

  test('a record with gap lines and no ship gets no section, and its lines join the list only when its review completes', ON, async ($, on) => {
    const tools = answers('step skipped by design')
    const seen = engine(on, { tools })
    await $.prompt.submit(COMPOSER('run it'))
    await $.tool.call(WORKER_CALL('Bash', { command: './run' }))
    await $.classic.Stop(stop)
    expect(seen.spawns[0].prompt).not.toContain(SHIPS)
    expect(seen.spawns[0].prompt).not.toContain('Gap lines')
    expect(seen.conversation.gapLines).toEqual([])
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    expect(seen.conversation.gapLines).toEqual([{ review: 1, line: 'step skipped by design' }])
    tools['Bash'] = { text: 'ok' }
    await $.prompt.submit(COMPOSER('now push'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.sends[0].text)).toEqual([`${SHIPS} 2.`, JUDGE, 'Gap lines kept from earlier records, newest last:', '- review 1: step skipped by design'])
  })

  test('a review that fails gives its entries back, ship mark and gap lines whole, and they join the list once, when the review that carries them completes', ON, async ($, on) => {
    const tools = answers('smoke run skipped: microphone permission denied')
    const seen = engine(on, { tools, reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('ship it'))
    await $.tool.call(WORKER_CALL('Bash', { command: './smoke' }))
    tools['Bash'] = { text: 'ok' }
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns[0].prompt)).toEqual([`${SHIPS} 3.`, JUDGE, 'Gap lines in this record, newest last:', '- entry 2: smoke run skipped: microphone permission denied'])
    await turnFailed($, 'ag1')
    await drained()
    expect(seen.conversation.gapLines).toEqual([])
    await $.prompt.submit(COMPOSER('again'))
    await workerTurn($, 'Again.')
    expect(seen.spawns.length).toBe(2)
    // The retry takes half of the failed slice: entry 1, which has no ship mark and no gap line. Both stay whole in the entries behind it.
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 1])
    expect(sectionOf(seen.spawns[1].prompt)).toEqual([])
    expect(seen.conversation.record.blocks.slice(0, 2).map((block: string) => block.slice(0, 3))).toEqual(['[2]', '[3]'])
    await $.turn.complete(TURN_END('ag2', 'Nothing to note.', USAGE))
    expect(seen.conversation.gapLines).toEqual([])
    // The review that follows at once carries the rest of the failed slice and what was recorded since, the ship mark and the gap line whole.
    expect(sectionOf(seen.sends[0].text)).toEqual([`${SHIPS} 3.`, JUDGE, 'Gap lines in this record, newest last:', '- entry 2: smoke run skipped: microphone permission denied'])
    expect(seen.conversation.gapLines).toEqual([])
    await $.turn.complete(TURN_END('ag2', 'Nothing to note.', USAGE))
    expect(seen.conversation.gapLines).toEqual([{ review: 3, line: 'smoke run skipped: microphone permission denied' }])
  })

  describe('across the slices of one record', () => {
    const GAP = 'smoke run skipped: microphone permission denied'
    // Entry 1 a run with a gap line, entry 2 a prompt that fills the first slice, entry 3 a prompt that does not fit beside it, entry 4 a push: the first slice is entries 1-2, and entries 3-4 wait behind it. Entries 1 and 2 are those of a state stored before an entry was cut to a page's room, since one recorded now cannot fill a slice alone.
    const shipsInSecondSlice = async ($: any, on: any, reviewerIds?: string[]) => {
      const tools = answers(GAP)
      const stateSeed = { record: { blocks: [`[1] TOOL Bash({"command":"./smoke"}) -> ${GAP}\n\n`, `[2] USER: ${promptOf(2, 39_000)}\n\n`] } }
      const seen = engine(on, { tools, stateSeed, ...(reviewerIds === undefined ? {} : { reviewerIds }) })
      await $.prompt.submit(COMPOSER(promptOf(3, 2_000)))
      tools['Bash'] = { text: 'ok' }
      await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
      await $.classic.Stop(stop)
      expect(holds(seen.spawns[0].prompt)).toEqual([1, 2])
      expect(seen.spawns[0].prompt).not.toContain(SHIPS)
      return seen
    }

    test('the second slice\'s brief lists the gap line of the first slice\'s completed review once, under that review\'s number', ON, async ($, on) => {
      const seen = await shipsInSecondSlice($, on)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
      expect(seen.conversation.gapLines).toEqual([{ review: 1, line: GAP }])
      expect(holds(seen.sends[0].text)).toEqual([3, 4])
      expect(sectionOf(seen.sends[0].text)).toEqual([`${SHIPS} 4.`, JUDGE, 'Gap lines kept from earlier records, newest last:', `- review 1: ${GAP}`])
    })

    test('a first slice whose review fails adds no gap line; the review that carries its first half again adds its line once, and the slice after the one that follows lists it once', ON, async ($, on) => {
      const seen = await shipsInSecondSlice($, on, ['ag1', 'ag2'])
      await turnFailed($, 'ag1')
      await drained()
      expect(seen.conversation.gapLines).toEqual([])
      expect(seen.sends).toEqual([])
      await $.prompt.submit(COMPOSER('again'))
      await workerTurn($, 'Again.')
      expect(seen.spawns.length).toBe(2)
      // The retry takes half of the failed slice's bytes: entry 1, which holds the gap line.
      expect(holds(seen.spawns[1].prompt)).toEqual([1, 1])
      expect(seen.conversation.gapLines).toEqual([])
      await $.turn.complete(TURN_END('ag2', 'Nothing to note.', USAGE))
      expect(seen.conversation.gapLines).toEqual([{ review: 2, line: GAP }])
      // Entry 2 fills a slice of its own, and the slice that follows it holds the push.
      expect(holds(seen.sends.at(-1).text)).toEqual([2, 2])
      await $.turn.complete(TURN_END('ag2', 'Nothing to note.', USAGE))
      const brief = seen.sends.at(-1).text
      expect(holds(brief)[0]).toBe(3)
      expect(sectionOf(brief)).toEqual([`${SHIPS} 4.`, JUDGE, 'Gap lines kept from earlier records, newest last:', `- review 2: ${GAP}`])
      expect(seen.conversation.gapLines).toEqual([{ review: 2, line: GAP }])
    })
  })

  test('a brief the stopped session refuses is given back, and its lines are not added', ON, async ($, on) => {
    const tools = answers('step skipped by design')
    const seen = engine(on, { tools, sendFails: 'ag1', refusal: 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.' })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    expect(seen.conversation.gapLines).toEqual([])
    await $.prompt.submit(COMPOSER('more'))
    await $.tool.call(WORKER_CALL('Bash', { command: './run' }))
    await $.classic.Stop(stop)
    expect(seen.sends.length).toBe(1)
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.gapLines).toEqual([])
  })

  test('a gap line past the result\'s clip is named in the brief as held in the cut text, and a read or an edit that holds a gap word adds none', ON, async ($, on) => {
    const tools: Record<string, { text: string }> = { Bash: { text: `${'y'.repeat(600)}\nsmoke run skipped: microphone permission denied` }, Read: { text: 'caveat: by design' }, Edit: { text: 'caveat: skipped' } }
    const seen = engine(on, { tools })
    await $.prompt.submit(COMPOSER('ship it'))
    await $.tool.call(WORKER_CALL('Bash', { command: './smoke' }))
    await $.tool.call(WORKER_CALL('Read', { file_path: 'notes.md' }))
    await $.tool.call(WORKER_CALL('Edit', { file_path: 'notes.md', old_string: 'a', new_string: 'b' }))
    tools['Bash'] = { text: 'ok' }
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns[0].prompt).slice(2)).toEqual(['Gap lines in this record, newest last:', '- entry 2, held in the cut text: smoke run skipped: microphone permission denied'])
    expect(seen.conversation.review.record[2]).toBe('[3] TOOL Read({"file_path":"notes.md"}) -> caveat: by design\n\n')
  })

  test('the list keeps the ten newest lines, each at most 200 characters, and the brief lists them oldest first', ON, async ($, on) => {
    const tools = answers('first')
    const seen = engine(on, { tools })
    for (let review = 1; review <= 11; review++) {
      tools['Bash'] = { text: review === 11 ? `skipped ${'x'.repeat(300)}` : `skipped ${review}` }
      await $.prompt.submit(COMPOSER(`turn ${review}`))
      await $.tool.call(WORKER_CALL('Bash', { command: './run' }))
      await $.classic.Stop(stop)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    }
    const kept: { review: number; line: string }[] = seen.conversation.gapLines
    expect(kept.map(g => g.review)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(kept.slice(0, 9).map(g => g.line)).toEqual(Array.from({ length: 9 }, (_, i) => `skipped ${i + 2}`))
    for (const g of kept) expect(Array.from(g.line).length).toBeLessThanOrEqual(200)
    expect(kept[9]?.line.startsWith('skipped xxx')).toBe(true)
    tools['Bash'] = { text: 'ok' }
    await $.prompt.submit(COMPOSER('push'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    const items = sectionOf(seen.sends[10].text).filter(line => line.startsWith('- review '))
    expect(items.length).toBe(10)
    expect(items[0]).toBe('- review 2: skipped 2')
    expect(items[9]?.startsWith('- review 11: skipped xxx')).toBe(true)
  })

  test('a /clear and a switch of the toggle, either way, empty the list', ON, async ($, on) => {
    const tools = answers('step skipped by design')
    const seen = engine(on, { tools })
    const turn = async (ask: string) => {
      await $.prompt.submit(COMPOSER(ask))
      await $.tool.call(WORKER_CALL('Bash', { command: './run' }))
      await $.classic.Stop(stop)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.', USAGE))
    }
    await turn('one')
    expect(seen.conversation.gapLines).toEqual([{ review: 1, line: 'step skipped by design' }])
    await run($, 'off')
    expect(seen.conversation.gapLines).toEqual([])
    await run($, 'on')
    await turn('two')
    expect(seen.conversation.gapLines).toEqual([{ review: 2, line: 'step skipped by design' }])
    await run($, 'on')
    expect(seen.conversation.gapLines).toEqual([{ review: 2, line: 'step skipped by design' }])
    await run($, 'off')
    await run($, 'on')
    expect(seen.conversation.gapLines).toEqual([])
    await turn('three')
    expect(seen.conversation.gapLines).toEqual([{ review: 3, line: 'step skipped by design' }])
    await cleared($, seen)
    expect(seen.conversation.gapLines).toEqual([])
    tools['Bash'] = { text: 'ok' }
    await $.prompt.submit(COMPOSER('push'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns.at(-1).prompt)).toEqual([`${SHIPS} 2.`, NONE])
  })

  test('a state stored before the list existed reads with it empty', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { dispatches: 0, off: false } })
    await $.prompt.submit(COMPOSER('push'))
    await $.tool.call(WORKER_CALL('Bash', { command: 'git push' }))
    await $.classic.Stop(stop)
    expect(sectionOf(seen.spawns[0].prompt)).toEqual([`${SHIPS} 2.`, NONE])
    expect(seen.conversation.gapLines).toEqual([])
  })
})

describe('the auditor\'s cost', () => {
  const HAIKU = 'claude-haiku-5-5'
  const PINNED = { model: HAIKU, agentId: 'ag1' }
  const billed = (over: Record<string, unknown> = {}) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: HAIKU, ...over })
  // A response that costs `n` dollars at the standard rates: output is $0.50 per million tokens.
  const worth = (n: number) => billed({ output_tokens: Math.round(n * 2_000_000) })
  const request = async ($: any, usage: unknown, agentId = 'ag1'): Promise<void> => {
    STEP_USAGE = usage
    try {
      await step($, '', agentId)
    } finally {
      STEP_USAGE = null
    }
  }
  const labelOf = async ($: any): Promise<string> => (await (await mountMode($)).find({ key: 'auditor-toggle' })).props.label
  const run = async ($: any, args = ''): Promise<string | undefined> => (await $.command.run({ command: 'auditor', args })).text
  const ONE_MESSAGE = [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }]
  const compacting = (agentId: string) => ({ trigger: 'auto' as const, messages: ONE_MESSAGE, agentId }) as any

  test('each reviewer response adds its price to the tally, output included, and the label shows the dollars and the share of the ledger', ON, async ($, on) => {
    const seen = engine(on, { spawn: PINNED, ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, worth(0.5))
    await request($, worth(0.25))
    expect(closeTo(seen.conversation.spent, 0.75)).toBe(true)
    expect(await labelOf($)).toBe('auditor on ($0.75, 0.8%)')
  })

  test('with nothing spent yet the label reads auditor on and the ledger is not read', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    expect(await labelOf($)).toBe('auditor on')
    expect(seen.ledgerReads).toBe(0)
  })

  test('a tally of $50 against a ledger of $100 is 50%: the ledger counts the reviewer, so the share is not over the ledger plus the tally', ON, async ($, on) => {
    engine(on, { ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, worth(50))
    expect(await labelOf($)).toBe('auditor on ($50, 50%)')
  })

  test('a tally over the ledger reads 100%, never more', ON, async ($, on) => {
    engine(on, { ledger: 10 })
    otherMods(on)
    await workerTurn($)
    await request($, worth(50))
    expect(await labelOf($)).toBe('auditor on ($50, 100%)')
  })

  test('a response over 100,000 tokens of prompt is priced whole at the higher rates, and a large output under it is not', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, billed({ cache_read_input_tokens: 100_001, output_tokens: 1_000_000 }))
    expect(closeTo(seen.conversation.spent, 100_001 * 0.05 / 1_000_000 + 2.5)).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await workerTurn($)
    await request($, billed({ cache_read_input_tokens: 99_999, output_tokens: 1_000_000 }))
    expect(closeTo(seen.conversation.spent, 99_999 * 0.01 / 1_000_000 + 0.5)).toBe(true)
  })

  test('a response reporting the pinned id with a date suffix is priced as the pinned model', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, billed({ model: `${HAIKU}-20261001`, output_tokens: 1_000_000 }))
    expect(seen.conversation.unpriced).toEqual([])
    expect(closeTo(seen.conversation.spent, 0.5)).toBe(true)
  })

  test('a response reporting any other id is named and adds nothing, and the priced responses around it both count: the label reads partial, the popup names the model with no share, and the ledger is not read', ON, async ($, on) => {
    const seen = engine(on, { ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, worth(1))
    await request($, billed({ model: 'haiku', output_tokens: 10 }))
    await request($, worth(1))
    expect(seen.conversation.unpriced).toEqual(['haiku'])
    expect(closeTo(seen.conversation.spent, 2)).toBe(true)
    const ui = await mountMode($)
    await buttonReadsPartial(ui, 'on', '$2.00')
    expect((await popupTexts(ui))[0]).toBe('auditor $2.00 since on · API list prices · partial: no price for haiku')
    expect(seen.ledgerReads).toBe(0)
  })

  test('a response reporting an id outside the table, with no priced spend before or after it, leaves the cost unknown: the label drops the figures and the popup names the model', ON, async ($, on) => {
    const seen = engine(on, { ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, billed({ model: 'claude-unpriced-1-1', output_tokens: 10 }))
    expect(seen.conversation).toMatchObject({ spent: 0 })
    expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
    const ui = await mountMode($)
    await buttonReads(ui, 'on')
    expect((await popupTexts(ui))[0]).toBe('cost unknown: no price for claude-unpriced-1-1')
    expect(seen.ledgerReads).toBe(0)
  })

  test('every unpriced model is named, in the order met, with the dates of one dropped: the popup and /auditor read them all, and a priced response after them still counts', ON, async ($, on) => {
    const seen = engine(on, { ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, billed({ model: 'claude-unpriced-2-2-20261001', output_tokens: 10 }))
    await request($, billed({ model: 'haiku', output_tokens: 10 }))
    await request($, billed({ model: 'claude-unpriced-2-2', output_tokens: 10 }))
    await request($, worth(0.75))
    expect(seen.conversation.unpriced).toEqual(['claude-unpriced-2-2', 'haiku'])
    const cost = 'auditor $0.75 since on · API list prices · partial: no price for claude-unpriced-2-2, haiku'
    expect((await popupTexts(await mountMode($)))[0]).toBe(cost)
    expect((await run($))?.split('\n').slice(0, 2)).toEqual(['auditor on ($0.75, partial)', cost])
    expect(seen.ledgerReads).toBe(0)
  })

  test('a review on a model the table lacks, a switch back to a priced model and a priced review: the footer reads partial and the popup names the model left out', ON, async ($, on) => {
    const FABLE = 'claude-fable-5-2'
    const seen = engine(on, { ledger: 100, spawnModels: [FABLE, HAIKU], reviewerIds: ['ag1', 'ag2'] })
    otherMods(on)
    await run($, `model ${FABLE}`)
    await workerTurn($)
    // Each review's response reports the id its switch chose: the engine's answer here sets the reported model apart from the switch.
    await request($, billed({ model: FABLE, output_tokens: 10 }))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.unpriced).toEqual([FABLE])
    expect((await popupTexts(await mountMode($)))[0]).toBe(`cost unknown: no price for ${FABLE}`)
    await run($, `model ${HAIKU}`)
    await drained()
    await workerTurn($, 'Second.')
    await request($, worth(1), 'ag2')
    expect(seen.spawns.filter(spawn => typeOf(spawn) === 'auditor:reviewer').map(spawn => spawn.model)).toEqual([FABLE, HAIKU])
    expect(seen.conversation.unpriced).toEqual([FABLE])
    expect(closeTo(seen.conversation.spent, 1)).toBe(true)
    const ui = await mountMode($)
    await buttonReadsPartial(ui, 'on', '$1.00')
    expect((await popupTexts(ui))[0]).toBe(`auditor $1.00 since on · API list prices · partial: no price for ${FABLE}`)
    expect(seen.ledgerReads).toBe(0)
  })

  test('a late response of a reviewer retired before it landed adds to the tally and leaves the current reviewer\'s tracked context alone', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], spawn: undefined })
    await workerTurn($)
    await request($, billed({ input_tokens: 45_001 }))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await workerTurn($, 'Second.')
    expect(seen.conversation.reviewer.id).toBe('ag2')
    await request($, billed({ input_tokens: 5_000 }), 'ag2')
    const before = seen.conversation
    await request($, worth(1), 'ag1')
    expect(closeTo(seen.conversation.spent, before.spent + 1)).toBe(true)
    expect(seen.conversation.reviewerContext).toBe(before.reviewerContext)
  })

  test('a follow-up turn\'s response of the current reviewer counts like any other', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, worth(0.1))
    await request($, worth(0.2))
    expect(closeTo(seen.conversation.spent, 0.3)).toBe(true)
    expect(seen.conversation.reviewerContext).toBe(0)
  })

  test('a response from an agent that is not a reviewer adds nothing', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, worth(5), 'sub1')
    await step($, 'the worker answers')
    expect(seen.conversation.spent).toBe(0)
  })

  test('a reviewer compaction with usage adds it at the reviewer\'s model, and one without adds nothing', ON, async ($, on) => {
    const withUsage = engine(on, { spawn: PINNED, compactUsage: { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    await workerTurn($)
    await $.session.compact(compacting('ag1'))
    expect(closeTo(withUsage.conversation.spent, 0.01)).toBe(true)
  })

  test('a reviewer compaction on a model the table lacks is named and adds nothing, and a priced response after it still counts', ON, async ($, on) => {
    const seen = engine(on, { spawn: { model: 'claude-unpriced-1-1', agentId: 'ag1' }, compactUsage: { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    otherMods(on)
    await workerTurn($)
    await $.session.compact(compacting('ag1'))
    expect(seen.conversation.spent).toBe(0)
    expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
    await request($, worth(1))
    expect(closeTo(seen.conversation.spent, 1)).toBe(true)
    expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
    await buttonReadsPartial(await mountMode($), 'on', '$1.00')
  })

  test('a reviewer compaction without usage leaves the tally unchanged', ON, async ($, on) => {
    const seen = engine(on, { spawn: PINNED })
    await workerTurn($)
    await request($, worth(1))
    await $.session.compact(compacting('ag1'))
    expect(closeTo(seen.conversation.spent, 1)).toBe(true)
  })

  test('a compaction of the worker\'s own conversation adds nothing', ON, async ($, on) => {
    const seen = engine(on, { spawn: PINNED, compactUsage: { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    await workerTurn($)
    await $.session.compact({ trigger: 'manual' as const, messages: ONE_MESSAGE } as any)
    expect(seen.conversation.spent).toBe(0)
  })

  test('switching off empties the tally, a response landing while off adds nothing, and switching on starts from zero', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await workerTurn($)
    await request($, worth(2))
    await run($, 'off')
    expect(seen.conversation.spent).toBe(0)
    expect(seen.conversation.unpriced).toEqual([])
    expect(await labelOf($)).toBe('auditor off')
    await request($, worth(2))
    expect(seen.conversation.spent).toBe(0)
    await run($, 'on')
    expect(seen.conversation.spent).toBe(0)
    expect(await labelOf($)).toBe('auditor on')
  })

  test('switching off clears the unpriced models and the priced spend beside them, a response landing while off names none, and switching on starts both empty', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, worth(1))
    await request($, billed({ model: 'haiku' }))
    expect(seen.conversation.unpriced).toEqual(['haiku'])
    await run($, 'off')
    expect(seen.conversation.spent).toBe(0)
    expect(seen.conversation.unpriced).toEqual([])
    await request($, billed({ model: 'claude-unpriced-1-1' }))
    expect(seen.conversation.unpriced).toEqual([])
    await run($, 'on')
    expect(seen.conversation.spent).toBe(0)
    expect(seen.conversation.unpriced).toEqual([])
  })

  test('switching on empties the unpriced models and the spend a state held while off', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { off: true, epoch: 1, spent: 0.5, unpriced: ['claude-unpriced-1-1'] } })
    await run($, 'on')
    expect(seen.conversation.off).toBe(false)
    expect(seen.conversation.spent).toBe(0)
    expect(seen.conversation.unpriced).toEqual([])
  })

  test('the toggle button purges the tally the same way', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    await workerTurn($)
    await request($, worth(2))
    const ui = await mountMode($)
    await ui.press({ key: 'auditor-toggle' })
    expect(seen.conversation.spent).toBe(0)
  })

  test('failing keeps the figures', ON, async ($, on) => {
    engine(on, { ledger: 100 })
    otherMods(on)
    await workerTurn($)
    await request($, worth(2))
    await turnFailed($, 'ag1')
    expect(await labelOf($)).toBe('auditor failing ($2.00, 2%)')
  })

  test('a /clear or a resume empties the tally and the unpriced models', ON, async ($, on) => {
    const seen = engine(on)
    for (const reason of ['clear', 'resume'] as const) {
      await workerTurn($)
      await request($, worth(2))
      await request($, billed({ model: 'haiku' }))
      expect(seen.conversation.spent).toBeGreaterThan(0)
      expect(seen.conversation.unpriced).toEqual(['haiku'])
      await $.session.end({ reason, sessionId: 's1' } as any)
      expect(seen.conversation.spent).toBe(0)
      expect(seen.conversation.unpriced).toEqual([])
    }
  })

  test('a session start of any source keeps a non-zero tally unchanged', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await request($, worth(2))
    const spent = seen.conversation.spent
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
      await $.classic.SessionStart({ source, transcript_path: '/tmp/w.jsonl' } as any)
      expect(seen.conversation.spent).toBe(spent)
    }
  })

  test('a conversation stored before the tally existed reads with a zero tally', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { dispatches: 3, off: false, epoch: 1 } })
    otherMods(on)
    expect(await labelOf($)).toBe('auditor on')
    await workerTurn($)
    await request($, worth(1))
    expect(closeTo(seen.conversation.spent, 1)).toBe(true)
    expect(seen.conversation.unpriced).toEqual([])
  })

  describe('a conversation stored with the unpriced models as one name or none', () => {
    test('a single name, as stored before the field was a list, reads as a list of that name: the footer, the popup and /auditor read it, and the next write keeps the list', ON, async ($, on) => {
      const seen = engine(on, { ledger: 100, stateSeed: { dispatches: 3, off: false, epoch: 1, spent: 0.5, unpriced: 'claude-unpriced-1-1' } })
      otherMods(on)
      const cost = 'auditor $0.50 since on · API list prices · partial: no price for claude-unpriced-1-1'
      const ui = await mountMode($)
      await buttonReadsPartial(ui, 'on', '$0.50')
      expect((await popupTexts(ui))[0]).toBe(cost)
      expect((await run($))?.split('\n').slice(0, 2)).toEqual(['auditor on ($0.50, partial)', cost])
      expect(seen.ledgerReads).toBe(0)
      await workerTurn($)
      await request($, worth(1))
      expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
      expect(closeTo(seen.conversation.spent, 1.5)).toBe(true)
    })

    test('a single name stored with no priced spend reads as a list of that name: the cost is unknown for it', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 3, off: false, epoch: 1, unpriced: 'haiku' } })
      otherMods(on)
      expect((await run($))?.split('\n').slice(0, 2)).toEqual(['auditor on', 'cost unknown: no price for haiku'])
      await workerTurn($)
      await request($, billed({ model: 'claude-unpriced-1-1', output_tokens: 10 }))
      expect(seen.conversation.unpriced).toEqual(['haiku', 'claude-unpriced-1-1'])
    })

    test('a single dated name stored with no priced spend reads as its canonical name: a later review on that model adds nothing, and the cost row names it once', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 3, off: false, epoch: 1, unpriced: 'claude-unpriced-1-1-20261001' } })
      otherMods(on)
      await workerTurn($)
      await request($, billed({ model: 'claude-unpriced-1-1', output_tokens: 10 }))
      expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
      expect((await popupTexts(await mountMode($)))[0]).toBe('cost unknown: no price for claude-unpriced-1-1')
    })

    test('a null reads as the empty list: the figures show with their share', ON, async ($, on) => {
      const seen = engine(on, { ledger: 100, stateSeed: { dispatches: 3, off: false, epoch: 1, spent: 0.5, unpriced: null } })
      otherMods(on)
      expect(await labelOf($)).toBe('auditor on ($0.50, 0.5%)')
      await workerTurn($)
      await request($, worth(1))
      expect(seen.conversation.unpriced).toEqual([])
      expect(closeTo(seen.conversation.spent, 1.5)).toBe(true)
    })
  })

  describe('the ledger reader', () => {
    test('a ledger with no cost leaves the share unknown: the label shows the dollars alone', ON, async ($, on) => {
      const seen = engine(on, { ledger: 'absent' })
      otherMods(on)
      await workerTurn($)
      await request($, worth(5))
      expect(await labelOf($)).toBe('auditor on ($5.00)')
      expect(debugLines(seen, 'session cost read')).toEqual([])
    })

    test('a non-finite figure leaves the share unknown', ON, async ($, on) => {
      const seen = engine(on, { ledger: 'nan' })
      otherMods(on)
      await workerTurn($)
      await request($, worth(5))
      expect(await labelOf($)).toBe('auditor on ($5.00)')
      expect(debugLines(seen, 'session cost read')).toEqual([])
    })

    test('a negative figure leaves the share unknown', ON, async ($, on) => {
      const seen = engine(on, { ledger: -3 })
      otherMods(on)
      await workerTurn($)
      await request($, worth(5))
      expect(await labelOf($)).toBe('auditor on ($5.00)')
      expect(debugLines(seen, 'session cost read')).toEqual([])
    })

    // The reader with a hand-made `$`: the test engine cannot make a hook's call reject, so the rejection and the silence are staged here.
    const dollar = (usage: () => Promise<unknown>, after: (ms: number, fn: () => void) => { cancel: () => void }) => {
      const logs: string[] = []
      const $ = { session: { usage }, clock: { after }, ui: { log: (text: string) => logs.push(text) } } as any
      return { $, logs }
    }
    const never = () => ({ cancel: () => undefined })

    test('a rejected call reads unknown and is logged with its cause and stack', async () => {
      const { $, logs } = dollar(() => Promise.reject(new Error('ledger unavailable')), never)
      expect(await register.readLedger($)).toBeUndefined()
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('auditor: session cost read failed')
      expect(logs[0]).toContain('ledger unavailable')
    })

    test('a call that does not answer when the one-second timer fires reads unknown, is logged, and cancels nothing it did not set', async () => {
      let fired = 0
      let cancelled = 0
      const { $, logs } = dollar(() => new Promise(() => undefined), (ms, fn) => {
        expect(ms).toBe(1000)
        fired++
        fn()
        return { cancel: () => { cancelled++ } }
      })
      expect(await register.readLedger($)).toBeUndefined()
      expect({ fired, cancelled }).toEqual({ fired: 1, cancelled: 1 })
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('no answer within 1000 ms')
    })

    test('an answer cancels the timer and reads the dollars', async () => {
      let cancelled = 0
      const { $, logs } = dollar(async () => ({ cost: { usd: 12.5 } }), () => ({ cancel: () => { cancelled++ } }))
      expect(await register.readLedger($)).toBe(12.5)
      expect(cancelled).toBe(1)
      expect(logs).toEqual([])
    })

    test('a timer that cannot be set reads unknown and is logged', async () => {
      const { $, logs } = dollar(async () => ({ cost: { usd: 1 } }), () => { throw new Error('clock unavailable') })
      expect(await register.readLedger($)).toBeUndefined()
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('clock unavailable')
    })
  })

  describe('the popup', () => {
    test('on: the cost row, the model row, the reviews row, then the press row, in order', ON, async ($, on) => {
      engine(on, { ledger: 410.27 })
      otherMods(on)
      await workerTurn($)
      await request($, worth(12.4))
      const ui = await mountMode($)
      expect(await popupTexts(ui)).toEqual(['auditor $12.40 since on · session $410.27 · 3% · API list prices', 'reviewer model: haiku', 'no reviews yet', 'click to switch off'])
    })

    test('with the share unknown the cost row has no session figure', ON, async ($, on) => {
      engine(on, { ledger: 'absent' })
      otherMods(on)
      await workerTurn($)
      await request($, worth(12.4))
      expect(await popupTexts(await mountMode($))).toEqual(['auditor $12.40 since on · API list prices', 'reviewer model: haiku', 'no reviews yet', 'click to switch off'])
    })

    test('off: no reviews, no figures, the model, then click to switch on', ON, async ($, on) => {
      engine(on)
      otherMods(on)
      await run($, 'off')
      expect(await popupTexts(await mountMode($))).toEqual(['off: no reviews, no figures until switched on', 'reviewer model: haiku', 'click to switch on'])
    })

    test('the popup is out of the flow and shown on hover only, and never has more than five rows', ON, async ($, on) => {
      engine(on)
      otherMods(on)
      const ui = await mountMode($)
      const drawn = JSON.stringify(await ui.drawn())
      for (const part of ['"position":"absolute"', '"display":"none"', '"bottom":1', '"right":0', '"hover":{"display":"flex"}']) expect(drawn).toContain(part)
      expect((await popupTexts(ui)).length).toBeLessThanOrEqual(5)
    })

    test('a press on the button still switches the auditor, and the popup changes nothing on press', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      const ui = await mountMode($)
      await ui.press({ key: 'auditor-toggle' })
      expect(seen.conversation.off).toBe(true)
      await buttonReads(ui, 'off')
    })
  })

  describe('/auditor', () => {
    test('bare answers the label the footer draws, then the popup rows', ON, async ($, on) => {
      engine(on, { ledger: 410.27 })
      otherMods(on)
      await workerTurn($)
      await request($, worth(12.4))
      const answer = await run($)
      expect(answer).toBe('auditor on ($12, 3%)\nauditor $12.40 since on · session $410.27 · 3% · API list prices\nreviewer model: haiku\nno reviews yet\nclick to switch off')
      expect(answer?.split('\n')[0]).toBe(await labelOf($))
    })

    test('on and off answer the new state the same way', ON, async ($, on) => {
      engine(on)
      otherMods(on)
      expect(await run($, 'off')).toBe('auditor off\noff: no reviews, no figures until switched on\nreviewer model: haiku\nclick to switch on\nlifted by: /auditor on')
      expect(await run($, 'on')).toBe('auditor on\nauditor $0.00 since on · API list prices\nreviewer model: haiku\nno reviews yet\nclick to switch off')
    })

    test('failing and an unknown cost read as the footer does, and the model row names the next model beside the cost row\'s own', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await workerTurn($)
      await request($, billed({ model: 'haiku' }))
      await turnFailed($, 'ag1')
      expect(await run($)).toBe(`auditor failing\ncost unknown: no price for haiku\nreviewer model: haiku\nno reviews yet\nclick to switch off\nfailing: the review stopped on an engine error, no code · since ${timeOfDay(seen.conversation.failingSince)}`)
    })

    test('failing and a partial figure read as the footer does: the label marked partial, then the cost row naming the model left out', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await workerTurn($)
      await request($, worth(1))
      await request($, billed({ model: 'haiku' }))
      await turnFailed($, 'ag1')
      expect(await run($)).toBe(`auditor failing ($1.00, partial)\nauditor $1.00 since on · API list prices · partial: no price for haiku\nreviewer model: haiku\nno reviews yet\nclick to switch off\nfailing: the review stopped on an engine error, no code · since ${timeOfDay(seen.conversation.failingSince)}`)
      await buttonReadsPartial(await mountMode($), 'failing', '$1.00')
    })

    test('the usage line names the model argument, the memory print is unchanged, and the description names the cost', ON, async ($, on) => {
      const seen = engine(on)
      await $.session.start({ cwd: '/', surface: null, isInteractive: true })
      expect(await run($, 'bogus')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
      expect(await run($, 'memory')).toBe(printMemory([]))
      expect(seen.commands.find(c => c.name === 'auditor').description).toMatch(/cost/)
    })
  })
})

describe('the review facts', () => {
  const run = async ($: any, args = ''): Promise<string> => (await $.command.run({ command: 'auditor', args })).text
  // The answer's rows after its label line.
  const rowsOf = async ($: any, args = ''): Promise<string[]> => (await run($, args)).split('\n').slice(1)
  const reviewsRow = async ($: any): Promise<string | undefined> => (await rowsOf($)).find(r => /reviews? yet|^\d+ reviews?/.test(r))
  const NOON = new Date(2026, 10, 9, 14, 32).getTime()
  const QUIET = 'Nothing to note.'
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const BODY = 'a.ts:4 swallows it.'
  // The popup's rows as the footer draws them.
  const popupRows = async ($: any): Promise<string[]> => popupTexts(await mountMode($))

  describe('the reviews row', () => {
    test('a conversation with no review completed says so, and a state stored before the counters existed reads the same', ON, async ($, on) => {
      engine(on, { stateSeed: { dispatches: 3, off: false, epoch: 1 } })
      expect(await reviewsRow($)).toBe('no reviews yet')
    })

    test('a quiet review adds one review and no note, at the close time', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      seen.clock = NOON
      await $.turn.complete(TURN_END('ag1', QUIET))
      expect(seen.conversation).toMatchObject({ reviews: 1, notes: 0, last: { note: false } })
      expect(await reviewsRow($)).toBe('1 review · no notes · last at 14:32, quiet')
    })

    test('a review with a note adds a review and a note, and says so', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      seen.clock = NOON
      await turnEnded($, 'ag1', BODY)
      expect(seen.conversation).toMatchObject({ reviews: 1, notes: 1, last: { note: true } })
      expect(await reviewsRow($)).toBe('1 review · 1 note · last at 14:32, note sent')
    })

    test('the counts grow by review, and the last review is the latest', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnEnded($, 'ag1', BODY)
      await workerTurn($, 'More.')
      await $.turn.complete(TURN_END('ag1', QUIET))
      await workerTurn($, 'Again.')
      seen.clock = NOON
      await $.turn.complete(TURN_END('ag1', QUIET))
      expect(await reviewsRow($)).toBe('3 reviews · 1 note · last at 14:32, quiet')
    })

    test('a review that ends without an answer is not counted', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation.reviews).toBe(0)
      expect(await reviewsRow($)).toBe('no reviews yet')
    })

    test('switching off and on, or a /clear, restarts the facts', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnEnded($, 'ag1', BODY)
      expect(await reviewsRow($)).toMatch(/^1 review/)
      await run($, 'off')
      await run($, 'on')
      expect(await reviewsRow($)).toBe('no reviews yet')
      expect(seen.conversation).toMatchObject({ reviews: 0, notes: 0 })
      await workerTurn($)
      await turnEnded($, 'ag1', BODY)
      expect(await reviewsRow($)).toMatch(/^1 review/)
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      expect(await reviewsRow($)).toBe('no reviews yet')
      expect(seen.conversation.last).toBeUndefined()
    })

    test('off shows no review facts, in /auditor or the popup', ON, async ($, on) => {
      engine(on)
      otherMods(on)
      await workerTurn($)
      await turnEnded($, 'ag1', BODY)
      await run($, 'off')
      expect(await rowsOf($)).toEqual(['off: no reviews, no figures until switched on', 'reviewer model: haiku', 'click to switch on', 'lifted by: /auditor on'])
      expect(await popupRows($)).toEqual(['off: no reviews, no figures until switched on', 'reviewer model: haiku', 'click to switch on'])
    })
  })

  describe('notes held', () => {
    test('a note held for the next prompt counts as given and shows in the held row until a prompt attaches it', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
      otherMods(on)
      await workerTurn($)
      await noteSent($, BODY)
      expect(seen.conversation).toMatchObject({ notes: 1, pendingNotes: [{ number: 1, text: BODY }] })
      expect((await rowsOf($)).at(-1)).toBe('1 note held for your next prompt')
      seen.clock = NOON
      await $.turn.complete(TURN_END('ag1', 'Sent.'))
      expect(await reviewsRow($)).toBe('1 review · 1 note · last at 14:32, note sent')
      await $.prompt.submit(COMPOSER('carry on'))
      expect(seen.conversation.pendingNotes).toEqual([])
      expect((await rowsOf($)).some(r => r.includes('held'))).toBe(false)
      expect(seen.conversation.notes).toBe(1)
    })

    test('a delivered note is counted once and shows no held row', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await noteSent($, BODY)
      expect(seen.conversation.notes).toBe(1)
      expect((await rowsOf($)).some(r => r.includes('held'))).toBe(false)
    })

    test('a switch off drops the held notes and their row', ON, async ($, on) => {
      const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN })
      await workerTurn($)
      await noteSent($, BODY)
      await run($, 'off')
      await run($, 'on')
      expect(seen.conversation.pendingNotes).toEqual([])
      expect((await rowsOf($)).some(r => r.includes('held'))).toBe(false)
    })
  })

  describe('the failure cause', () => {
    const stateRow = async ($: any): Promise<string | undefined> => causeWords((await rowsOf($)).find(r => r.startsWith('failing')))

    test('a turn end on an error that leaves nothing to read fails with the engine-error cause, no code', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation.failing).toBe('engine error')
      expect(await stateRow($)).toBe('failing: the review stopped on an engine error, no code')
    })

    test('a turn end with an empty answer fails with the empty-answer cause', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnEnded($, 'ag1', '')
      expect(seen.conversation.failing).toBe('empty answer')
      expect(await stateRow($)).toBe('failing: the review ended with an empty answer')
    })

    const dispatches: [string, Opts][] = [['a spawn that is refused', { spawnDeniesFrom: 1 }], ['a spawn that throws', { spawnThrows: 'spawn broke' }], ['a spawn that returns no agent', { spawnNoId: true }], ['a brief whose send throws', { sendThrows: 'ag1', reviewerIds: ['ag1', 'ag2'], spawnThrowsFrom: 2 }]]
    for (const [how, opts] of dispatches) {
      test(`${how} fails with the not-dispatched cause`, ON, async ($, on) => {
        const seen = engine(on, opts)
        await workerTurn($)
        if ('sendThrows' in opts) {
          await $.turn.complete(TURN_END('ag1', QUIET))
          await workerTurn($, 'More.')
        }
        expect(seen.conversation.failing).toBe('not dispatched')
        expect(await stateRow($)).toBe('failing: a review could not be handed to a reviewer')
      })
    }

    test('a spawn that does not settle in ten minutes fails with the no-start cause', ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER('fix'))
      const stopping = $.classic.Stop(stop)
      await held.reached
      seen.clock += TEN_MINUTES + 1
      await $.prompt.submit(COMPOSER('again'))
      await $.classic.Stop(stop)
      expect(seen.conversation.failing).toBe('no start')
      expect(await stateRow($)).toBe('failing: the reviewer did not start in 10 minutes')
      held.land()
      await stopping
      await drained()
    })

    test('a conversation stored with failing true reads as the unknown cause', ON, async ($, on) => {
      engine(on, { stateSeed: { failing: true } })
      expect(await stateRow($)).toBe('failing: cause unknown; see the debug log')
    })

    test('a conversation stored with the cause no answer, which no review sets now, reads as an engine error with no code, in the footer and in /auditor', ON, async ($, on) => {
      engine(on, { stateSeed: { failing: 'no answer' } })
      otherMods(on)
      expect(await stateRow($)).toBe('failing: the review stopped on an engine error, no code')
      expect((await run($)).split('\n').at(-1)).toBe('failing: the review stopped on an engine error, no code')
      await buttonReads(await mountMode($), 'failing')
    })

    test('a conversation stored with failing false is not failing', ON, async ($, on) => {
      engine(on, { stateSeed: { failing: false } })
      expect(await stateRow($)).toBeUndefined()
      expect((await run($)).split('\n')[0]).toBe('auditor on')
    })

    test('a brief the stored reviewer refuses, followed by a successful spawn, is not a failure', ON, async ($, on) => {
      const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', QUIET))
      await workerTurn($, 'More.')
      expect(seen.spawns.length).toBe(2)
      expect(seen.conversation.failing).toBeUndefined()
      expect(await stateRow($)).toBeUndefined()
    })

    test('a completed review clears the cause', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation.failing).toBe('engine error')
      await $.prompt.submit(COMPOSER('go on'))
      await workerTurn($, 'More.')
      await $.turn.complete(TURN_END('ag1', QUIET))
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.fault).toBeUndefined()
      expect(await stateRow($)).toBeUndefined()
    })

    test('a switch off and on clears the cause', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation.fault).toEqual({ class: null, code: null, text: null })
      await run($, 'off')
      await run($, 'on')
      expect(seen.conversation.failing).toBeUndefined()
      expect(seen.conversation.fault).toBeUndefined()
      expect(await stateRow($)).toBeUndefined()
    })
  })

  describe('the popup and /auditor agree', () => {
    test('failing with two notes held draws five rows in order, and /auditor answers the same five after its label', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { failing: 'engine error', reviews: 2, notes: 2, last: { at: NOON, note: true }, pendingNotes: [{ number: 1, text: 'a' }, { number: 2, text: 'b' }] } })
      otherMods(on)
      // The last review is today's, so its row shows the time alone.
      seen.clock = NOON + 1000
      const expected = [
        'auditor $0.00 since on · API list prices',
        'reviewer model: haiku',
        '2 reviews · 2 notes · last at 14:32, note sent',
        'click to switch off',
        'failing: the review stopped on an engine error, no code · 2 notes held',
      ]
      expect(await popupRows($)).toEqual(expected)
      expect(await rowsOf($)).toEqual(expected)
    })

    test('every state draws the rows /auditor answers, never more than five', ON, async ($, on) => {
      engine(on, { stateSeed: { failing: true, reviews: 1, notes: 0, last: { at: NOON, note: false } } })
      otherMods(on)
      for (const args of ['', 'off', 'on']) {
        // The answer's last line may say what lifts the state; the popup has no such row.
        const answered = (await rowsOf($, args)).filter(row => !row.startsWith('lifted by'))
        expect(await popupRows($)).toEqual(answered)
        expect(answered.length).toBeLessThanOrEqual(5)
      }
    })
  })
})

// The silence the footer names: how long the gate has held entries and why, which the footer's label and the popup's state row say, and the minute tick that keeps those words true while nothing else happens.
describe('the silence the footer names', () => {
  const MINUTE = 60_000
  const HOUR = 60 * MINUTE
  const IDS = Array.from({ length: 80 }, (_, i) => `ag${i + 1}`)
  const START = { cwd: '/', surface: null, isInteractive: true }
  const STOPPED_MAIN = 'The main conversation was not messaged: the session was stopped and nobody has sent input since.'
  const BODY = 'a.ts:4 swallows it.'
  const QUIET = 'Nothing to note.'
  const ENTRY = '[1] USER: fix the parser\n\n'
  const run = async ($: any, args = ''): Promise<string> => (await $.command.run({ command: 'auditor', args })).text
  // 09:30 on the 9th of November 2026 in the host's local time, built from local parts so the tests hold in any time zone: when the latest dispatch of the stored conversations below happened.
  const MORNING = new Date(2026, 10, 9, 9, 30).getTime()
  // A conversation stored as this build writes it, whose gate holds one note for the user's next prompt: its entry waits, its latest dispatch was at MORNING, and no turn end was counted since.
  const NOTES_HELD = { record: { blocks: [ENTRY] }, dispatches: 1, notes: 1, pendingNotes: [{ number: 1, text: BODY }], lastDispatchAt: MORNING, heldTurnEnds: 0 }
  // The same with its review open since MORNING, held by the one reviewer the state stores.
  const REVIEWING = { record: { blocks: [] }, dispatches: 1, lastDispatchAt: MORNING, heldTurnEnds: 0, review: { number: 1, record: [ENTRY], dispatchedAt: MORNING, nothingWakes: false }, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] }
  // A failure in its backoff: the run's first failure at MORNING, its second, which waits 10 minutes, 5 minutes later, so the next try is at 09:45.
  const BACKING_OFF = { record: { blocks: [ENTRY] }, dispatches: 1, failing: 'engine error', failures: 2, failingSince: MORNING, failedAt: MORNING + 5 * MINUTE, turnStart: 'other' }
  // A worker turn a peer's message starts, from its prompt to its end: its Stop and its turn end are the two points the gate is judged at.
  const peerTurn = async ($: any): Promise<void> => {
    await $.prompt.submit(HELPER)
    await workerTurn($)
    await mainTurnEnd($)
  }
  const labelOf = async (ui: any): Promise<string> => (await ui.find({ key: 'auditor-toggle' })).props.label
  // The popup's state row, the fifth row, where it draws one.
  const stateRowOf = async (ui: any): Promise<string | undefined> => {
    const rows = await popupTexts(ui)
    return rows.length === 5 ? rows[4] : undefined
  }
  // A conversation whose gate holds a note for the user's next prompt: review 1 is dispatched at the first Stop, its reviewer sends a note the stopped session refuses, which is held, and ends its turn, which leaves the record empty and the note held.
  const withNoteHeld = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { noteFailsAt: [1], refusal: STOPPED_MAIN, ...opts })
    await workerTurn($)
    await noteSent($, BODY)
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    return seen
  }
  // A minute passes: the clock moves on, every tick pending ends its wait and runs the plugin's callback, and the work that callback started settles.
  const minutePasses = async (seen: ReturnType<typeof engine>, ms = MINUTE): Promise<void> => {
    seen.clock += ms
    for (const tick of seen.ticks.splice(0)) tick.fire()
    await drained()
    await drained()
  }
  // A session start, and the load it begins (`leftIdleAtLoad`, which nothing awaits) let to finish, so the reads and writes counted after it are a tick's alone.
  const started = async ($: any): Promise<void> => {
    await $.session.start(START)
    await drained()
  }

  describe('the count of turn ends the gate held entries at', () => {
    test('three held worker turns, each with a Stop and a turn end, give a count of 3, and the next dispatch gives 0', ON, async ($, on) => {
      const seen = await withNoteHeld($, on)
      expect(seen.conversation).toMatchObject({ dispatches: 1, heldTurnEnds: 0, pendingNotes: [{ number: 1 }] })
      const dispatchedAt = seen.conversation.lastDispatchAt
      expect(typeof dispatchedAt).toBe('number')
      for (let turn = 1; turn <= 3; turn++) {
        await $.prompt.submit(HELPER)
        await workerTurn($)
        // The Stop is the turn's first pass at the gate, and counts none.
        expect(seen.conversation.heldTurnEnds).toBe(turn - 1)
        await mainTurnEnd($)
        expect(seen.conversation.heldTurnEnds).toBe(turn)
      }
      expect(seen.conversation.lastDispatchAt).toBe(dispatchedAt)
      await $.prompt.submit(COMPOSER('carry on'))
      await workerTurn($)
      expect(seen.conversation).toMatchObject({ dispatches: 2, heldTurnEnds: 0 })
      expect(seen.conversation.lastDispatchAt).toBeGreaterThan(dispatchedAt)
    })

    test('a turn that recorded nothing leaves the count as it was, and a turn that recorded something counts', ON, async ($, on) => {
      const seen = await withNoteHeld($, on)
      expect(seen.conversation.record.blocks).toEqual([])
      await mainTurnEnd($)
      expect(seen.conversation.heldTurnEnds).toBe(0)
      await peerTurn($)
      expect(seen.conversation.heldTurnEnds).toBe(1)
      // A turn a reviewer's task notification started records nothing, so its end leaves the count as it was.
      await $.prompt.submit(NOTICE('Agent "auditor review" finished'))
      await mainTurnEnd($)
      expect(seen.conversation.heldTurnEnds).toBe(1)
    })

    test('an aborted turn is a turn end the gate held entries at, and counts', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnEnded($, 'ag1', QUIET)
      await $.prompt.submit(COMPOSER('go on'))
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
      expect(seen.conversation).toMatchObject({ interrupted: true, heldTurnEnds: 1 })
    })

    test('no turn end counts while a review within its bound is open, however many there are, and the dispatch still stores its time', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      expect(seen.conversation.review).toMatchObject({ number: 1 })
      for (let turn = 0; turn < 4; turn++) await peerTurn($)
      expect(seen.conversation).toMatchObject({ heldTurnEnds: 0, lastDispatchAt: seen.conversation.review.dispatchedAt })
    })

    test('the toggle resets the count and the time of the latest dispatch', ON, async ($, on) => {
      const seen = await withNoteHeld($, on)
      for (let turn = 0; turn < 3; turn++) await peerTurn($)
      expect(seen.conversation.heldTurnEnds).toBe(3)
      await run($, 'off')
      expect(seen.conversation).toMatchObject({ off: true, heldTurnEnds: 0 })
      expect(seen.conversation.lastDispatchAt).toBeUndefined()
      await run($, 'on')
      expect(seen.conversation).toMatchObject({ off: false, heldTurnEnds: 0 })
      expect(seen.conversation.lastDispatchAt).toBeUndefined()
    })

    test('a /clear resets the count and the time of the latest dispatch', ON, async ($, on) => {
      const seen = await withNoteHeld($, on)
      for (let turn = 0; turn < 3; turn++) await peerTurn($)
      expect(seen.conversation.heldTurnEnds).toBe(3)
      await cleared($, seen)
      expect(seen.conversation.heldTurnEnds).toBe(0)
      expect(seen.conversation.lastDispatchAt).toBeUndefined()
    })

    test('a conversation stored before the count existed counts from zero, and stores the time of its first held turn end where it holds none', ON, async ($, on) => {
      const { lastDispatchAt: _time, heldTurnEnds: _count, ...stored } = NOTES_HELD
      const seen = engine(on, { stateSeed: stored })
      await peerTurn($)
      expect(seen.conversation.heldTurnEnds).toBe(1)
      const first = seen.conversation.lastDispatchAt
      expect(typeof first).toBe('number')
      await peerTurn($)
      expect(seen.conversation).toMatchObject({ heldTurnEnds: 2, lastDispatchAt: first })
    })
  })

  describe('the label and the state row', () => {
    test('a conversation failing for two days, with a failed retry every twelve hours in between, labels failing 2d, and its state row names the first failure', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      otherMods(on)
      seen.clock = new Date(2026, 10, 7, 9, 30).getTime()
      await workerTurn($)
      await turnFailed($, 'ag1')
      const first = seen.conversation.failingSince
      // The first failure's retry is dispatched at once and each later one twelve hours after the failure before it, which is past every wait: the fifth failure after the first is two days behind it.
      for (let retry = 0; retry < 5; retry++) {
        await turnFailed($, seen.conversation.reviewer.id)
        seen.clock = seen.conversation.failedAt + 12 * HOUR
        await peerTurn($)
      }
      expect(seen.conversation.failures).toBe(6)
      expect(seen.conversation.failingSince).toBe(first)
      expect(seen.conversation.failedAt - first).toBeGreaterThanOrEqual(48 * HOUR)
      const ui = await mountMode($)
      await buttonReads(ui, 'failing 2d')
      expect(await stateRowOf(ui)).toBe('failing: the review stopped on an engine error, no code · since Nov 7 09:30')
    })

    test('a gate that has held a note for 40 minutes labels held 40m, and the state row keeps its words and adds the time of the dispatch', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 40 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 40m')
      expect(await stateRowOf(ui)).toBe('1 note held for your next prompt · since 09:30')
    })

    test('a gate held below both thresholds labels on, and the state row is today\'s: the notes\' words alone', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 29 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      expect(await stateRowOf(ui)).toBe('1 note held for your next prompt')
    })

    test('the interrupt mark holds the gate, and a held gate says so: held after the Esc, waiting for the prompt', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [], interrupted: true } })
      otherMods(on)
      seen.clock = MORNING + 31 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 31m')
      expect(await stateRowOf(ui)).toBe('held after your Esc · since 09:30 · waits for your prompt')
    })

    test('an Esc after a long gap counts the age from the Esc, not from the dispatch before the gap: held 40m, and the state row names the Esc\'s time', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [] } })
      otherMods(on)
      // The latest dispatch was at 09:30; the worker spends three hours in one turn, which the user's Esc ends at 12:30.
      seen.clock = MORNING + 3 * HOUR
      await $.prompt.submit(COMPOSER('go on'))
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
      expect(seen.conversation).toMatchObject({ interrupted: true, lastDispatchAt: MORNING })
      expect(timeOfDay(seen.conversation.interruptedAt)).toBe('12:30')
      // The gate has held five minutes, not yet long enough to name, whatever the three hours before the Esc.
      seen.clock = seen.conversation.interruptedAt + 5 * MINUTE
      await buttonReads(await mountMode($), 'on')
      seen.clock = seen.conversation.interruptedAt + 40 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 40m')
      expect(await stateRowOf(ui)).toBe('held after your Esc · since 12:30 · waits for your prompt')
    })

    test('a second Esc while the mark still holds the gate leaves the age counted from the first', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [] } })
      otherMods(on)
      // The first Esc, at 12:30, holds the gate. A background task's notice then starts a turn the user's own prompt did not, so the mark stays, and the user's Esc ends that turn at 13:15.
      seen.clock = MORNING + 3 * HOUR
      await $.prompt.submit(COMPOSER('go on'))
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
      const escAt = seen.conversation.interruptedAt
      expect(timeOfDay(escAt)).toBe('12:30')
      seen.clock = escAt + 45 * MINUTE
      await $.prompt.submit(BG_NOTICE)
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't2', reason: 'aborted' })
      expect(seen.conversation).toMatchObject({ interrupted: true, interruptedAt: escAt })
      // The gate has held since the first Esc: 50 minutes at 13:20, and not the five since the second.
      seen.clock = escAt + 50 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 50m')
      expect(await stateRowOf(ui)).toBe('held after your Esc · since 12:30 · waits for your prompt')
    })

    test('an Esc the clock could not be read at still holds the gate, and its age counts from the latest dispatch as before', ON, async ($, on) => {
      // The Esc's is the first clock read of the test: the prompt and the model request read none.
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [] }, clockFailsAt: 1 })
      otherMods(on)
      seen.clock = MORNING + 3 * HOUR
      await $.prompt.submit(COMPOSER('go on'))
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
      expect(seen.conversation).toMatchObject({ interrupted: true, lastDispatchAt: MORNING })
      expect(seen.conversation.interruptedAt).toBeUndefined()
      expect(debugLines(seen, 'Esc clock read failed')).toHaveLength(1)
      const ui = await mountMode($)
      await buttonReads(ui, 'held 3h')
      expect(await stateRowOf(ui)).toBe('held after your Esc · since 09:30 · waits for your prompt')
    })

    test('a dispatch after the Esc ends it: the next held gate counts from that dispatch, not from the Esc before it', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [] }, noteFailsAt: [1], refusal: STOPPED_MAIN })
      otherMods(on)
      // The Esc at 12:30 holds the gate. The user's next prompt lifts the mark, and the turn's Stop dispatches review 2 at 12:40, whose note the stopped session refuses, so it is held; a peer's turn then leaves an entry waiting.
      seen.clock = MORNING + 3 * HOUR
      await $.prompt.submit(COMPOSER('go on'))
      await step($, 'working')
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
      const escAt = seen.conversation.interruptedAt
      expect(timeOfDay(escAt)).toBe('12:30')
      seen.clock = escAt + 10 * MINUTE
      await $.prompt.submit(COMPOSER('carry on'))
      await workerTurn($)
      await noteSent($, BODY)
      await $.turn.complete(TURN_END('ag1', 'Sent.'))
      await peerTurn($)
      expect(seen.conversation).toMatchObject({ dispatches: 2, interrupted: false, pendingNotes: [{ number: 2 }] })
      expect(timeOfDay(seen.conversation.lastDispatchAt)).toBe('12:40')
      seen.clock = seen.conversation.lastDispatchAt + 40 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 40m')
      expect(await stateRowOf(ui)).toBe('1 note held for your next prompt · since 12:40')
    })

    test('the interrupt mark with a note held says both, the notes\' words as they were', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, interrupted: true } })
      otherMods(on)
      seen.clock = MORNING + 31 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 31m')
      expect(await stateRowOf(ui)).toBe('held after your Esc · 1 note held for your next prompt · since 09:30')
    })

    test('a worker mid-turn for 45 minutes after a dispatch, with nothing else holding, labels on', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await workerTurn($)
      await turnEnded($, 'ag1', QUIET)
      await $.prompt.submit(COMPOSER('carry on'))
      seen.clock += 45 * MINUTE
      expect(seen.conversation.midTurn).toBe(true)
      expect(seen.clock - seen.conversation.lastDispatchAt).toBeGreaterThanOrEqual(45 * MINUTE)
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      expect(await stateRowOf(ui)).toBeUndefined()
    })

    test('a review open for 314 seconds in a session of frequent turn ends labels on', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await workerTurn($)
      const dispatchedAt = seen.conversation.review.dispatchedAt
      for (let turn = 0; turn < 4; turn++) await peerTurn($)
      seen.clock = dispatchedAt + 314_000
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      expect(await stateRowOf(ui)).toBeUndefined()
      expect(seen.conversation).toMatchObject({ heldTurnEnds: 0, lastDispatchAt: dispatchedAt })
    })

    test('whatever the count of turn ends, a review open within its bound is no silence, and one open past it is, named with the time it was dispatched at', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...REVIEWING, heldTurnEnds: 9 } })
      otherMods(on)
      seen.clock = MORNING + 314_000
      await buttonReads(await mountMode($), 'on')
      seen.clock = MORNING + 11 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 11m')
      expect(await stateRowOf(ui)).toBe('held: review 1 open since 09:30')
    })

    test('a review open past its bound in a session with no turn end is held after 30 minutes, and not before', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: REVIEWING })
      otherMods(on)
      seen.clock = MORNING + 29 * MINUTE
      await buttonReads(await mountMode($), 'on')
      seen.clock = MORNING + 30 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'held 30m')
      expect(await stateRowOf(ui)).toBe('held: review 1 open since 09:30')
    })

    test('failing with notes held opens its state row with today\'s clauses in today\'s order, and the new ones follow', ON, async ($, on) => {
      const notes = [{ number: 1, text: 'a' }, { number: 2, text: 'b' }]
      const seen = engine(on, { stateSeed: { ...BACKING_OFF, pendingNotes: notes, notes: 2 } })
      otherMods(on)
      seen.clock = MORNING + 3 * HOUR
      const ui = await mountMode($)
      await buttonReads(ui, 'failing 3h')
      expect(await stateRowOf(ui)).toBe('failing: the review stopped on an engine error, no code · 2 notes held · since 09:30 · waits for your prompt')
    })

    test('a failure in its backoff names the time of the next try in its row', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: BACKING_OFF })
      otherMods(on)
      seen.clock = MORNING + 8 * MINUTE
      const ui = await mountMode($)
      await buttonReads(ui, 'failing 8m')
      expect(await stateRowOf(ui)).toBe('failing: the review stopped on an engine error, no code · since 09:30 · next try 09:45')
    })

    test('a failure that will not clear on its own says it waits for the user\'s prompt', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...BACKING_OFF, failing: 'stuck', failures: 1, fault: { class: 'billing_error', code: null, text: null } } })
      otherMods(on)
      seen.clock = MORNING + 2 * HOUR
      const ui = await mountMode($)
      await buttonReads(ui, 'failing 2h')
      expect(await stateRowOf(ui)).toBe('failing: the review hit billing_error, which will not clear on its own · since 09:30 · waits for your prompt')
    })

    test('a last review on another day shows its date, and one today shows the time alone', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { reviews: 1, notes: 1, last: { at: new Date(2026, 10, 6, 8, 29).getTime(), note: true } } })
      otherMods(on)
      seen.clock = MORNING
      expect((await popupTexts(await mountMode($)))[2]).toBe('1 review · 1 note · last at Nov 6 08:29, note sent')
      expect((await run($)).split('\n')).toContain('1 review · 1 note · last at Nov 6 08:29, note sent')
      seen.clock = new Date(2026, 10, 6, 21, 0).getTime()
      expect((await popupTexts(await mountMode($)))[2]).toBe('1 review · 1 note · last at 08:29, note sent')
    })

    test('off shows none of it: the label, the rows and the answer are as they were, and the answer adds the line that says how to switch on', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, off: true } })
      otherMods(on)
      seen.clock = MORNING + 5 * HOUR
      const ui = await mountMode($)
      await buttonReads(ui, 'off')
      expect(await popupTexts(ui)).toEqual(['off: no reviews, no figures until switched on', 'reviewer model: haiku', 'click to switch on'])
      expect(await run($)).toBe('auditor off\noff: no reviews, no figures until switched on\nreviewer model: haiku\nclick to switch on\nlifted by: /auditor on')
    })

    test('a conversation stored with a failure that has no time of its first failure labels failing with no age, until its next failure sets one', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { record: { blocks: [ENTRY] }, dispatches: 1, failing: 'engine error', turnStart: 'other' } })
      otherMods(on)
      seen.clock = MORNING
      const ui = await mountMode($)
      await buttonReads(ui, 'failing')
      expect(await stateRowOf(ui)).toBe('failing: the review stopped on an engine error, no code')
      seen.clock = MORNING + 3 * HOUR
      await buttonReads(await mountMode($), 'failing')
      await peerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation).toMatchObject({ failures: 2 })
      expect(seen.conversation.failingSince).toBe(seen.conversation.failedAt)
      seen.clock += 3 * HOUR
      await buttonReads(await mountMode($), 'failing 3h')
    })
  })

  describe('/auditor ends with the line that says what lifts the state', () => {
    test('the next try, at its time', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: BACKING_OFF })
      otherMods(on)
      seen.clock = MORNING + 8 * MINUTE
      expect(await run($)).toBe(
        [
          'auditor failing 8m',
          'auditor $0.00 since on · API list prices',
          'reviewer model: haiku',
          'no reviews yet',
          'click to switch off',
          'failing: the review stopped on an engine error, no code · since 09:30 · next try 09:45',
          'lifted by: the next try, at 09:45',
        ].join('\n'),
      )
    })

    test('the user\'s next prompt, for held notes', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 40 * MINUTE
      expect(await run($)).toBe(
        [
          'auditor held 40m',
          'auditor $0.00 since on · API list prices',
          'reviewer model: haiku',
          'no reviews yet',
          'click to switch off',
          '1 note held for your next prompt · since 09:30',
          'lifted by: your next prompt',
        ].join('\n'),
      )
    })

    test('switching on, for off', ON, async ($, on) => {
      engine(on)
      otherMods(on)
      expect((await run($, 'off')).split('\n').at(-1)).toBe('lifted by: /auditor on')
      expect((await run($, 'on')).split('\n').at(-1)).toBe('click to switch off')
    })
  })

  describe('the minute tick', () => {
    // NOTES_HELD with $0.50 spent and every model priced, so each tick's judgement reads the cost ledger and a count of the ledger's reads counts the ticks; and its silence told already, so a tick that finds the gate held writes nothing.
    const SPENDING = { ...NOTES_HELD, spent: 0.5, heldTold: true }
    // What the ticks have made of the engine, which tells how many ran: each reads the conversation and, with spend to show a share of, the ledger, and one that finds the words as drawn writes nothing.
    const worked = (seen: ReturnType<typeof engine>) => ({ conversation: seen.conversationReads, ledger: seen.ledgerReads, writes: seen.stateWriteAttempts })

    test('is set at a session start, to run every 60 seconds', ON, async ($, on) => {
      const seen = engine(on)
      await started($)
      expect(seen.ticks.map(tick => tick.ms)).toEqual([MINUTE])
    })

    test('each session start cancels the timer the start before it set: of three starts, only the last one\'s period ends in a tick', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: SPENDING })
      otherMods(on)
      seen.clock = MORNING + 30 * MINUTE + 30_000
      for (let start = 0; start < 3; start++) await started($)
      // The footer is drawn, so a tick that finds its words the same asks for no redraw, which would draw them again and read the ledger once more.
      await mountMode($)
      // Each start asked its own period, and nothing has ended one yet.
      expect(seen.ticks.map(tick => tick.ms)).toEqual([MINUTE, MINUTE, MINUTE])
      await drained()
      const before = worked(seen)
      // The first two starts' periods end with no tick: the later starts cancelled their timers.
      for (const cancelled of [0, 1]) {
        seen.clock += 5_000
        seen.ticks[cancelled]?.fire()
        await drained()
        await drained()
        expect(worked(seen)).toEqual(before)
      }
      // The last start's period ends in one tick's work, and the words are the ones drawn, so it asks for no redraw.
      seen.clock += 5_000
      seen.ticks[2]?.fire()
      await drained()
      await drained()
      expect(worked(seen)).toEqual({ conversation: before.conversation + 1, ledger: before.ledger + 1, writes: before.writes })
      expect(seen.invalidations).toEqual([])
    })

    test('a minute after two session starts costs one tick\'s work: one read of the conversation and one of the ledger, no write and no redraw while the words are the same', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: SPENDING })
      otherMods(on)
      seen.clock = MORNING + 30 * MINUTE + 30_000
      await started($)
      await started($)
      const ui = await mountMode($)
      expect(await labelOf(ui)).toBe('auditor held 30m ($0.50, 0.5%)')
      await drained()
      const before = worked(seen)
      await minutePasses(seen, 10_000)
      expect(worked(seen)).toEqual({ conversation: before.conversation + 1, ledger: before.ledger + 1, writes: before.writes })
      expect(seen.invalidations).toEqual([])
      // One timer asks its next period; the cancelled one asks none.
      expect(seen.ticks).toHaveLength(1)
      // The tick that finds other words asks for the one redraw.
      await minutePasses(seen, 30_000)
      expect(seen.invalidations).toEqual(['ui.render'])
      expect(await labelOf(ui)).toBe('auditor held 31m ($0.50, 0.5%)')
    })

    test('a /clear does not stop the timer: a tick runs a minute after it', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      await started($)
      await cleared($, seen)
      await drained()
      expect(seen.invalidations).toEqual([])
      await minutePasses(seen)
      // Nothing was drawn since the load, so the first tick asks for the redraw of the cleared session's words.
      expect(seen.invalidations).toEqual(['ui.render'])
      expect(seen.ticks).toHaveLength(1)
    })

    test('with no turn end at all, a gate that holds a note flips from on to held 30m at the tick after its 30th minute, and reads held 31m a minute later', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 28 * MINUTE + 30_000
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual([])
      await buttonReads(ui, 'on')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render'])
      await buttonReads(ui, 'held 30m')
      expect(await stateRowOf(ui)).toBe('1 note held for your next prompt · since 09:30')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render', 'ui.render'])
      await buttonReads(ui, 'held 31m')
    })

    test('the age of a failing label advances with the tick, with no turn end', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...BACKING_OFF, failing: 'stuck', failures: 1 } })
      otherMods(on)
      seen.clock = MORNING + 59 * MINUTE + 10_000
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'failing 59m')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render'])
      await buttonReads(ui, 'failing 1h')
    })

    test('after two session starts, with no turn end at all, a gate that holds a note flips from on to held 30m at the tick after its 30th minute, and reads held 31m a minute later', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 28 * MINUTE + 30_000
      await started($)
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      const writes = seen.stateWriteAttempts
      await minutePasses(seen)
      expect(seen.invalidations).toEqual([])
      await buttonReads(ui, 'on')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render'])
      await buttonReads(ui, 'held 30m')
      expect(await stateRowOf(ui)).toBe('1 note held for your next prompt · since 09:30')
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render', 'ui.render'])
      await buttonReads(ui, 'held 31m')
      // The one write is the tick that found the gate held: it marked its silence told.
      expect(seen.stateWriteAttempts).toBe(writes + 1)
      expect(seen.conversation.heldTold).toBe(true)
    })

    test('a tick whose label would not change asks for no redraw', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 30 * MINUTE + 30_000
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'held 30m')
      await minutePasses(seen, 10_000)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
      await minutePasses(seen, 30_000)
      expect(seen.invalidations).toEqual(['ui.render'])
      await buttonReads(ui, 'held 31m')
    })

    test('a session nothing holds draws the same words at every tick, so no tick asks for a redraw', ON, async ($, on) => {
      const seen = engine(on)
      otherMods(on)
      await workerTurn($)
      await turnEnded($, 'ag1', QUIET)
      await started($)
      await buttonReads(await mountMode($), 'on')
      for (let minute = 0; minute < 3; minute++) await minutePasses(seen)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
    })

    test('a tick over an empty or lost state judges nothing, redraws nothing, writes nothing and throws nothing', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: NOTES_HELD })
      otherMods(on)
      seen.clock = MORNING + 40 * MINUTE
      await started($)
      await buttonReads(await mountMode($), 'held 40m')
      emptyConversation(seen)
      const writes = seen.stateWriteAttempts
      await minutePasses(seen)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
      expect(seen.stateWriteAttempts).toBe(writes)
      expect(debugLines(seen, 'minute tick failed')).toEqual([])
    })

    test('a tick whose judgement throws records the failure and changes nothing, and the next tick runs', ON, async ($, on) => {
      let armed = false
      const seen = engine(on, { stateSeed: NOTES_HELD, conversationReadFailsWhen: () => armed })
      otherMods(on)
      seen.clock = MORNING + 40 * MINUTE
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'held 40m')
      armed = true
      const writes = seen.stateWriteAttempts
      await minutePasses(seen)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
      expect(seen.stateWriteAttempts).toBe(writes)
      expect(debugLines(seen, 'minute tick failed')).toHaveLength(1)
      armed = false
      await minutePasses(seen)
      expect(seen.invalidations).toEqual(['ui.render'])
      await buttonReads(ui, 'held 42m')
    })

    test('a tick with the clock unread judges nothing: it stores no time of a silence it saw, and asks for no redraw', ON, async ($, on) => {
      // A state stored with no time of its latest dispatch holds a note: a tick with a clock to read would store the time it saw the silence at, and with none has no time to store.
      const { lastDispatchAt: _time, heldTurnEnds: _count, ...stored } = NOTES_HELD
      const seen = engine(on, { stateSeed: stored, clockFails: true })
      otherMods(on)
      await started($)
      await buttonReads(await mountMode($), 'on')
      const writes = seen.stateWriteAttempts
      await minutePasses(seen)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
      expect(seen.stateWriteAttempts).toBe(writes)
    })

    test('a tick does nothing while off: it reads no clock, writes nothing and asks for no redraw', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...NOTES_HELD, off: true } })
      otherMods(on)
      seen.clock = MORNING + 40 * MINUTE
      await started($)
      await buttonReads(await mountMode($), 'off')
      const writes = seen.stateWriteAttempts
      const reads = seen.clockCalls
      await minutePasses(seen)
      expect(seen.ticks).toHaveLength(1)
      expect(seen.invalidations).toEqual([])
      expect(seen.stateWriteAttempts).toBe(writes)
      expect(seen.clockCalls).toBe(reads)
    })

    test('a gate held with no time of its latest dispatch stored counts from the first tick that sees it holding, which stores that time', ON, async ($, on) => {
      const { lastDispatchAt: _time, heldTurnEnds: _count, ...stored } = NOTES_HELD
      const seen = engine(on, { stateSeed: stored })
      otherMods(on)
      seen.clock = MORNING + 5 * HOUR
      await started($)
      const ui = await mountMode($)
      await buttonReads(ui, 'on')
      await minutePasses(seen)
      const seenAt = seen.conversation.lastDispatchAt
      expect(seenAt).toBeGreaterThan(MORNING + 5 * HOUR)
      expect(seen.conversation.heldTurnEnds).toBe(0)
      await buttonReads(ui, 'on')
      await minutePasses(seen, 30 * MINUTE)
      await buttonReads(ui, 'held 30m')
      expect(seen.conversation.lastDispatchAt).toBe(seenAt)
    })
  })

  // A silence is told by a toast and a push of the same words when it begins, once for each episode of it: a failing run's from its second failure (a usage limit's and a failure that will not clear on its own from its first), and a held gate's once it has held for long enough, at a worker's turn end or at the minute tick.
  describe('the toast and the push when a silence begins', () => {
    // The pushes the plugin has sent, as their messages.
    const pushes = (seen: { toolCalls: any[] }): string[] => pushesOf(seen).map(call => call.message)
    // A time `minutes` after MORNING.
    const at = (minutes: number): number => MORNING + minutes * MINUTE
    // Where the engine keeps the transcript of the reviewer `id`, and a transcript whose last line is the API error `error` gives.
    const reviewerFile = (id: string): string => `/tmp/w/subagents/agent-${id}.jsonl`
    const erroredTranscript = (error: { error: string; apiError?: string }): string => `${apiErrorLine({ ...error, at: '2026-12-02T10:00:05.000Z' })}\n`
    // The turn of the open review's reviewer ends on an error.
    const failOpen = ($: any, seen: ReturnType<typeof engine>) => turnFailed($, seen.conversation.reviewer.id)
    const NOTES_TOLD = 'auditor: no review since 09:30: 1 note waits for your next prompt.'
    // A run of two failures, the first at 09:30 and the second at 09:35: the first retried at once, the second waiting 10 minutes.
    const WAITING_TOLD = 'auditor: reviews failing since 09:30: the review stopped on an engine error, no code. Next try 09:45, or at your next prompt.'
    // A session that fails twice, the first failure at 09:30 and the second five minutes after it, and tells.
    const failedTwice = async ($: any, seen: ReturnType<typeof engine>): Promise<void> => {
      seen.clock = MORNING
      await workerTurn($)
      await failOpen($, seen)
      seen.clock = at(5)
      await failOpen($, seen)
    }
    // The open review completes quietly, and so does the one its settle dispatches at once for the backlog a failure left: a slice that failed is halved, so what it left behind is reviewed after it.
    const completed = async ($: any, seen: ReturnType<typeof engine>): Promise<void> => {
      for (let review = 0; review < 4 && seen.conversation.review !== undefined; review++) await turnEnded($, seen.conversation.reviewer.id, QUIET)
      expect(seen.conversation.review).toBeUndefined()
    }

    describe('a failing run', () => {
      test('a second consecutive failure shows one toast and sends one push, a third none, and a new second failure after a completed review another', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        seen.clock = MORNING
        await workerTurn($)
        await failOpen($, seen)
        // The first failure is retried at once, and tells nothing.
        expect(seen.conversation).toMatchObject({ failures: 1, dispatches: 2 })
        expect(seen.toasts).toEqual([])
        expect(pushes(seen)).toEqual([])
        seen.clock = at(5)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failures: 2 })
        expect(seen.toasts).toEqual([WAITING_TOLD])
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        expect(pushesOf(seen)).toMatchObject([{ status: 'proactive' }])
        // The next try, at 09:45, fails too: the run is told already.
        seen.clock = seen.conversation.failedAt + 10 * MINUTE
        await peerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failures: 3 })
        expect(seen.toasts).toEqual([WAITING_TOLD])
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        // A review that completes ends the run; its next run is told from its second failure.
        seen.clock = seen.conversation.failedAt + 20 * MINUTE
        await peerTurn($)
        await completed($, seen)
        expect(seen.conversation.failing).toBeUndefined()
        expect(seen.conversation.failTold).toBeUndefined()
        seen.clock = at(120)
        await peerTurn($)
        await failOpen($, seen)
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        seen.clock = at(125)
        await failOpen($, seen)
        const again = 'auditor: reviews failing since 11:30: the review stopped on an engine error, no code. Next try 11:45, or at your next prompt.'
        expect(seen.toasts).toEqual([WAITING_TOLD, again])
        expect(pushes(seen)).toEqual([WAITING_TOLD, again])
      })

      test('a usage-limit failure shows its toast and sends its push at the first failure, and the failures after it send none', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        seen.clock = MORNING
        seen.files[reviewerFile('ag1')] = erroredTranscript({ error: 'rate_limit', apiError: 'usage_limit_reached' })
        await workerTurn($)
        await turnFailed($, 'ag1')
        const told = 'auditor: reviews paused: review 1 hit the usage limit. Next try 10:30, or at your next prompt.'
        expect(seen.conversation).toMatchObject({ failing: 'usage limit', failures: 1 })
        expect(seen.toasts).toEqual([told])
        expect(pushes(seen)).toEqual([told])
        // Its retry, an hour on, hits the limit again.
        seen.files[reviewerFile('ag2')] = erroredTranscript({ error: 'rate_limit', apiError: 'usage_limit_reached' })
        seen.clock = seen.conversation.failedAt + 60 * MINUTE
        await peerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failing: 'usage limit', failures: 2 })
        expect(seen.toasts).toEqual([told])
        expect(pushes(seen)).toEqual([told])
      })

      test('a failure that will not clear on its own shows its toast and sends its push at the first failure, naming its class', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        seen.clock = MORNING
        seen.files[reviewerFile('ag1')] = erroredTranscript({ error: 'billing_error' })
        await workerTurn($)
        await turnFailed($, 'ag1')
        const told = 'auditor: reviews stopped: review 1 hit billing_error, which will not clear on its own. Type a prompt or switch the auditor off and on.'
        expect(seen.conversation).toMatchObject({ failing: 'stuck', failures: 1 })
        expect(seen.toasts).toEqual([told])
        expect(pushes(seen)).toEqual([told])
      })

      test('a run told as waiting that fails with a class that will not clear on its own is told again, with the words of that class, and nothing more is told after it', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        await failedTwice($, seen)
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        seen.files[reviewerFile('ag3')] = erroredTranscript({ error: 'billing_error' })
        seen.clock = seen.conversation.failedAt + 10 * MINUTE
        await peerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failing: 'stuck', failures: 3 })
        const stuck = 'auditor: reviews stopped: review 3 hit billing_error, which will not clear on its own. Type a prompt or switch the auditor off and on.'
        expect(seen.toasts).toEqual([WAITING_TOLD, stuck])
        expect(pushes(seen)).toEqual([WAITING_TOLD, stuck])
        // The user's prompt retries it: it fails with the same class, and then with a class that waits, and neither is told.
        seen.files[reviewerFile('ag4')] = erroredTranscript({ error: 'billing_error' })
        await $.prompt.submit(COMPOSER('try again'))
        await workerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failing: 'stuck', failures: 4 })
        await $.prompt.submit(COMPOSER('and again'))
        await workerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 5 })
        expect(seen.toasts).toEqual([WAITING_TOLD, stuck])
        expect(pushes(seen)).toEqual([WAITING_TOLD, stuck])
      })

      test('a lapsed review is a failure like any other: the second one tells', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        seen.clock = MORNING
        await $.prompt.submit(COMPOSER('first'))
        await $.classic.Stop(stop)
        await mainTurnEnd($)
        seen.clock = at(11)
        await $.prompt.submit(HELPER)
        await $.classic.Stop(stop)
        await drained()
        expect(seen.conversation).toMatchObject({ failing: 'no finish', failures: 1, dispatches: 2 })
        expect(pushes(seen)).toEqual([])
        seen.clock = seen.conversation.failedAt + 11 * MINUTE
        await $.prompt.submit(HELPER)
        await $.classic.Stop(stop)
        await drained()
        expect(seen.conversation).toMatchObject({ failing: 'no finish', failures: 2 })
        const told = 'auditor: reviews failing since 09:41: the reviewer did not finish in 10 minutes. Next try 10:02, or at your next prompt.'
        expect(seen.toasts).toEqual([told])
        expect(pushes(seen)).toEqual([told])
      })

      test('a review whose dispatch failed twice is told as the second failure', ON, async ($, on) => {
        const seen = engine(on, { spawnThrows: 'spawn broke' })
        seen.clock = MORNING
        await $.prompt.submit(HELPER)
        await workerTurn($)
        expect(seen.conversation).toMatchObject({ failing: 'not dispatched', failures: 1 })
        expect(pushes(seen)).toEqual([])
        await mainTurnEnd($)
        expect(seen.conversation).toMatchObject({ failing: 'not dispatched', failures: 2 })
        const told = 'auditor: reviews failing since 09:30: a review could not be handed to a reviewer. Next try 09:40, or at your next prompt.'
        expect(seen.toasts).toEqual([told])
        expect(pushes(seen)).toEqual([told])
      })

      test('the toggle ends the episode: a run after it is told from its second failure', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        await failedTwice($, seen)
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        expect(seen.conversation.failTold).toBe('waiting')
        await run($, 'off')
        await run($, 'on')
        expect(seen.conversation.failTold).toBeUndefined()
        seen.clock = at(60)
        await $.prompt.submit(HELPER)
        await workerTurn($)
        await failOpen($, seen)
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        await mainTurnEnd($)
        seen.clock = at(65)
        await failOpen($, seen)
        const again = 'auditor: reviews failing since 10:30: the review stopped on an engine error, no code. Next try 10:45, or at your next prompt.'
        expect(pushes(seen)).toEqual([WAITING_TOLD, again])
        expect(seen.toasts).toEqual([WAITING_TOLD, again])
      })

      test('a /clear ends the episode: it carries no mark', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        await failedTwice($, seen)
        expect(seen.conversation.failTold).toBe('waiting')
        await cleared($, seen)
        expect(seen.conversation.failTold).toBeUndefined()
        expect(seen.conversation.heldTold).toBeUndefined()
      })

      test('a second failure whose write the switch off overtook counts nothing and tells nothing: the change that judged it runs again and finds the epoch moved', ON, async ($, on) => {
        const armed = { on: false }
        const landed = gate()
        const reached = gate()
        // The write of the failure, which follows the take of the review that failed.
        const seen = engine(on, { reviewerIds: IDS, holdWrite: { when: () => armed.on && seen.conversation.review === undefined, until: landed.until, reached: reached.open } })
        seen.clock = MORNING
        await workerTurn($)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failures: 1 })
        armed.on = true
        const failing = failOpen($, seen)
        await reached.until
        // Off keeps the failure it finds, so the second one would tell were it judged on the state the switch left.
        await run($, 'off')
        landed.open()
        await failing
        await drained()
        expect(seen.conversation).toMatchObject({ off: true, failing: 'engine error', failures: 1 })
        expect(seen.conversation.failTold).toBeUndefined()
        expect(seen.toasts).toEqual([])
        expect(pushes(seen)).toEqual([])
      })

      test('a push is cut at 180 characters as an escalation\'s is, and the toast says the same words', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        seen.clock = MORNING
        for (const id of ['ag1', 'ag2']) seen.files[reviewerFile(id)] = erroredTranscript({ error: 'e'.repeat(300) })
        await workerTurn($)
        await failOpen($, seen)
        seen.clock = at(5)
        await failOpen($, seen)
        const full = `auditor: reviews failing since 09:30: the review stopped on an engine error: ${'e'.repeat(300)}. Next try 09:45, or at your next prompt.`
        const told = `${Array.from(full).slice(0, 180).join('')} …+${Array.from(full).length - 180} characters`
        expect(pushes(seen)).toEqual([told])
        expect(seen.toasts).toEqual([told])
      })
    })

    describe('a held gate', () => {
      test('tells once at the tick when no turn end comes, and the ticks and turn ends after it tell nothing', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: NOTES_HELD })
        seen.clock = at(28) + 30_000
        await started($)
        await minutePasses(seen)
        // 29 minutes and a half: not held yet.
        expect(pushes(seen)).toEqual([])
        expect(seen.toasts).toEqual([])
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(seen.toasts).toEqual([NOTES_TOLD])
        expect(seen.toolCalls.filter((call: { tool: string }) => call.tool === 'PushNotification')).toMatchObject([{ status: 'proactive' }])
        expect(seen.conversation.heldTold).toBe(true)
        for (let minute = 0; minute < 3; minute++) await minutePasses(seen)
        for (let turn = 0; turn < 4; turn++) await peerTurn($)
        expect(seen.conversation.heldTurnEnds).toBe(4)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(seen.toasts).toEqual([NOTES_TOLD])
      })

      test('tells at the third turn end it held entries at, and not at the first two', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: NOTES_HELD })
        seen.clock = at(5)
        await peerTurn($)
        await peerTurn($)
        expect(pushes(seen)).toEqual([])
        expect(seen.toasts).toEqual([])
        await peerTurn($)
        expect(seen.conversation.heldTurnEnds).toBe(3)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(seen.toasts).toEqual([NOTES_TOLD])
        await peerTurn($)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
      })

      test('held after the Esc says so, and that the user\'s next prompt resumes the reviews', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [], interrupted: true } })
        seen.clock = at(30) - 30_000
        await started($)
        await minutePasses(seen)
        const told = 'auditor: no review since 09:30: held after your Esc. Your next prompt resumes reviews.'
        expect(pushes(seen)).toEqual([told])
        expect(seen.toasts).toEqual([told])
      })

      test('an Esc after a long gap is told 30 minutes after the Esc, with the Esc as the time it began, and not at the Esc', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: [] } })
        seen.clock = at(3 * 60)
        await started($)
        await $.prompt.submit(COMPOSER('go on'))
        await step($, 'working')
        await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
        // The Esc is at 12:30, three hours after the latest dispatch, and the gate has held no time yet.
        expect(pushes(seen)).toEqual([])
        expect(seen.toasts).toEqual([])
        seen.clock = seen.conversation.interruptedAt + 28 * MINUTE + 30_000
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([])
        await minutePasses(seen)
        const told = 'auditor: no review since 12:30: held after your Esc. Your next prompt resumes reviews.'
        expect(pushes(seen)).toEqual([told])
        expect(seen.toasts).toEqual([told])
      })

      test('several held notes are counted in the words', ON, async ($, on) => {
        const notes = [1, 2, 3].map(number => ({ number, text: BODY }))
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, pendingNotes: notes, notes: 3 } })
        seen.clock = at(30) - 30_000
        await started($)
        await minutePasses(seen)
        expect(pushes(seen)).toEqual(['auditor: no review since 09:30: 3 notes wait for your next prompt.'])
      })

      test('a review open past its bound is a silence the tick tells: the review and the time it has been open since', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: REVIEWING })
        seen.clock = at(30) - 30_000
        await started($)
        await minutePasses(seen)
        const told = 'auditor: no review since 09:30: review 1 has been open since 09:30.'
        expect(pushes(seen)).toEqual([told])
        expect(seen.toasts).toEqual([told])
      })

      test('a review open for 314 seconds in a session of frequent turn ends sends nothing, and the same review open for 30 minutes sends its push', ON, async ($, on) => {
        const seen = engine(on)
        seen.clock = MORNING
        await workerTurn($)
        const dispatchedAt = seen.conversation.review.dispatchedAt
        for (let turn = 0; turn < 4; turn++) await peerTurn($)
        seen.clock = dispatchedAt + 254_000
        await started($)
        await minutePasses(seen)
        expect(seen.clock - dispatchedAt).toBeGreaterThanOrEqual(314_000)
        expect(seen.conversation).toMatchObject({ heldTurnEnds: 0 })
        expect(pushes(seen)).toEqual([])
        expect(seen.toasts).toEqual([])
        seen.clock = dispatchedAt + 29 * MINUTE
        await minutePasses(seen)
        expect(pushes(seen)).toEqual(['auditor: no review since 09:30: review 1 has been open since 09:30.'])
        expect(seen.toasts).toEqual(['auditor: no review since 09:30: review 1 has been open since 09:30.'])
      })

      test('a gate held with no time of its latest dispatch stored tells 30 minutes after the first tick that saw it holding, and not at that tick', ON, async ($, on) => {
        const { lastDispatchAt: _time, heldTurnEnds: _count, ...stored } = NOTES_HELD
        const seen = engine(on, { stateSeed: stored })
        seen.clock = at(5 * 60)
        await started($)
        await minutePasses(seen)
        // The first tick saw the silence at 14:31, and counts from there.
        expect(seen.conversation.lastDispatchAt).toBeGreaterThanOrEqual(at(5 * 60 + 1))
        expect(seen.conversation.lastDispatchAt).toBeLessThan(at(5 * 60 + 2))
        expect(pushes(seen)).toEqual([])
        await minutePasses(seen, 29 * MINUTE)
        expect(pushes(seen)).toEqual([])
        await minutePasses(seen)
        const told = 'auditor: no review since 14:31: 1 note waits for your next prompt.'
        expect(pushes(seen)).toEqual([told])
        expect(seen.toasts).toEqual([told])
      })

      test('a gate held and told, then dispatched, is told again at its next silence', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: NOTES_HELD, reviewerIds: IDS })
        seen.clock = at(28) + 30_000
        await started($)
        await minutePasses(seen)
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        // The user's prompt takes the held note, and the turn's Stop dispatches review 2, which completes.
        seen.clock = at(40)
        await $.prompt.submit(COMPOSER('carry on'))
        await workerTurn($)
        expect(seen.conversation).toMatchObject({ dispatches: 2 })
        expect(seen.conversation.heldTold).toBeUndefined()
        await turnEnded($, 'ag1', QUIET)
        await mainTurnEnd($)
        // An Esc holds the gate again, and a silence of 30 minutes since review 2's dispatch is told again.
        await $.prompt.submit(COMPOSER('go on'))
        await step($, 'working')
        await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
        expect(seen.conversation).toMatchObject({ interrupted: true })
        seen.clock = at(68) + 30_000
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        await minutePasses(seen)
        const told = 'auditor: no review since 10:10: held after your Esc. Your next prompt resumes reviews.'
        expect(pushes(seen)).toEqual([NOTES_TOLD, told])
        expect(seen.toasts).toEqual([NOTES_TOLD, told])
      })

      test('a held episode ended by a dispatch whose review then fails twice sends the held push and then the failing push', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: NOTES_HELD, reviewerIds: IDS })
        seen.clock = at(28) + 30_000
        await started($)
        await minutePasses(seen)
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        seen.clock = at(40)
        await $.prompt.submit(COMPOSER('carry on'))
        await workerTurn($)
        expect(seen.conversation).toMatchObject({ dispatches: 2 })
        expect(seen.conversation.heldTold).toBeUndefined()
        await failOpen($, seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        await mainTurnEnd($)
        seen.clock = at(45)
        await failOpen($, seen)
        const failing = 'auditor: reviews failing since 10:10: the review stopped on an engine error, no code. Next try 10:25, or at your next prompt.'
        expect(seen.conversation).toMatchObject({ failures: 2 })
        expect(pushes(seen)).toEqual([NOTES_TOLD, failing])
        expect(seen.toasts).toEqual([NOTES_TOLD, failing])
      })

      for (const [word, stored] of [['off', {}], ['on', { off: true }]] as const) {
        test(`the toggle ends the episode: switching ${word} clears the mark`, ON, async ($, on) => {
          const seen = engine(on, { stateSeed: { ...NOTES_HELD, ...stored, heldTold: true } })
          await run($, word)
          expect(seen.conversation).toMatchObject({ off: word === 'off' })
          expect(seen.conversation.heldTold).toBeUndefined()
        })
      }

      test('a /clear ends the episode: it carries no mark', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, heldTold: true } })
        await cleared($, seen)
        expect(seen.conversation.heldTold).toBeUndefined()
      })

      test('a tick and a turn end that judge the same entry into the episode at once send one push: the tick\'s write, held while the turn end lands, misses and finds the gate told', ON, async ($, on) => {
        const armed = { on: false }
        const landed = gate()
        const reached = gate()
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, heldTurnEnds: 2 }, holdWrite: { when: () => armed.on, until: landed.until, reached: reached.open } })
        seen.clock = at(31)
        await started($)
        await $.prompt.submit(HELPER)
        await workerTurn($)
        armed.on = true
        seen.clock += MINUTE
        for (const tick of seen.ticks.splice(0)) tick.fire()
        await reached.until
        await mainTurnEnd($)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        landed.open()
        await drained()
        await drained()
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(seen.toasts).toEqual([NOTES_TOLD])
        expect(seen.conversation).toMatchObject({ heldTold: true, heldTurnEnds: 3 })
      })

      test('a turn end and a tick that judge the same entry into the episode at once send one push: the turn end\'s write, held while the tick lands, misses and finds the gate told', ON, async ($, on) => {
        const armed = { on: false }
        const landed = gate()
        const reached = gate()
        // The turn end's first write ends the turn's mid-turn; the next is the dispatch's.
        const seen = engine(on, { stateSeed: { ...NOTES_HELD, heldTurnEnds: 2 }, holdWrite: { when: () => armed.on && seen.conversation.midTurn === false, until: landed.until, reached: reached.open } })
        seen.clock = at(31)
        await started($)
        await $.prompt.submit(HELPER)
        await workerTurn($)
        armed.on = true
        const ending = mainTurnEnd($)
        await reached.until
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        landed.open()
        await ending
        await drained()
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(seen.toasts).toEqual([NOTES_TOLD])
        expect(seen.conversation).toMatchObject({ heldTold: true, heldTurnEnds: 3 })
      })
    })

    describe('a push that throws', () => {
      test('is recorded and changes nothing else: the toast shows, the gate is told, and the held gate\'s state is what it was', ON, async ($, on) => {
        const seen = engine(on, { stateSeed: NOTES_HELD, toolThrows: 'PushNotification' })
        seen.clock = at(30) - 30_000
        await started($)
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(debugLines(seen, 'silence push failed')).toHaveLength(1)
        expect(seen.toasts).toEqual([NOTES_TOLD])
        expect(seen.conversation).toMatchObject({ ...NOTES_HELD, heldTold: true })
        await minutePasses(seen)
        expect(pushes(seen)).toEqual([NOTES_TOLD])
        expect(debugLines(seen, 'silence push failed')).toHaveLength(1)
      })

      test('a failing run\'s is recorded too, and the failure settles as it does when the push arrives: the review is logged, its reviewer stopped, and the retry comes at its time', ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS, toolThrows: 'PushNotification' })
        await failedTwice($, seen)
        expect(pushes(seen)).toEqual([WAITING_TOLD])
        expect(debugLines(seen, 'silence push failed')).toHaveLength(1)
        expect(seen.toasts).toEqual([WAITING_TOLD])
        expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 2, failTold: 'waiting' })
        expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete' })
        expect(seen.stops.map(s => s.task_id)).toEqual(['ag1', 'ag2'])
        seen.clock = seen.conversation.failedAt + 10 * MINUTE
        await peerTurn($)
        expect(seen.conversation.review).toMatchObject({ number: 3 })
      })
    })
  })
})

// Every let-go of the stored reviewer notes its reason in `lastLetGo` beside its stop.
describe('the reason the last reviewer was let go', () => {
  test('a conversation no reviewer was let go in has no reason', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.lastLetGo).toBeUndefined()
  })

  test('a rotation at a settle notes rotation and stops the retired id', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.lastLetGo).toBe('rotation')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a rotation by a failed dispatch notes rotation too', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1', stateSeed: { reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerContext: 45_001 } })
    await workerTurn($)
    expect(seen.conversation.lastLetGo).toBe('rotation')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a reviewer under the rotation limit leaves no reason', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await requestWith($, contextOf(45_000))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.lastLetGo).toBeUndefined()
  })

  test('a switch off notes switch off and stops the stored reviewer', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(seen.conversation.lastLetGo).toBe('switch off')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a switch off with no stored reviewer, and a switch on, leave the reason as it was', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { lastLetGo: 'rotation' } })
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    expect(seen.conversation.lastLetGo).toBe('rotation')
    expect(seen.stops).toEqual([])
  })

  test('a refused brief notes refused brief, and stops the refused reviewer after the spawn that replaces it', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
    expect(seen.conversation).toMatchObject({ reviewer: { id: 'ag2' }, lastLetGo: 'refused brief' })
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
  })

  test('a spawn that lands after a switch off notes stale landing and is stopped', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold })
    const ending = workerTurn($)
    await held.reached
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    held.land()
    await ending
    await drained()
    expect(seen.conversation.lastLetGo).toBe('stale landing')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
  })

  test('a stale spawn whose agent was adopted from the agent list in the current epoch is not let go', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }] })
    const first = workerTurn($)
    await held.reached
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    seen.clock += TEN_MINUTES + 1
    try {
      expect(await entriesOf($, { which: 'record' }, 'ag1')).toBe(NO_REVIEW)
    } finally {
      held.land()
    }
    await first
    await drained()
    expect(seen.conversation.lastLetGo).toBeUndefined()
    expect(seen.stops).toEqual([])
  })

  for (const reason of ['clear', 'resume', 'logout']) {
    test(`a session end with reason ${reason} notes session end and stops the stored reviewer`, ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await $.session.end({ reason, sessionId: 's1' } as any)
      expect(seen.conversation.lastLetGo).toBe('session end')
      expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    })
  }

  for (const reason of ['prompt_input_exit', 'other']) {
    test(`a session end with reason ${reason} notes session end and stops nothing`, ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await $.session.end({ reason, sessionId: 's1' } as any)
      expect(seen.conversation.lastLetGo).toBe('session end')
      expect(seen.toolCalls.filter((c: any) => c.tool === 'TaskStop')).toEqual([])
    })
  }

  test('a session end with no stored reviewer leaves the reason as it was', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { lastLetGo: 'switch off' } })
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(seen.conversation.lastLetGo).toBe('switch off')
  })

  test('the reason reads the same after a /clear that lets no reviewer go', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestWith($, contextOf(45_001))
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.lastLetGo).toBe('rotation')
    await cleared($, seen)
    expect(seen.conversation.lastLetGo).toBe('rotation')
    expect(seen.conversation.reviewer).toBeUndefined()
  })
})

// What the review log says of the brief's wake-up line, of where the brief went and why, and of the follow-up.
describe('the fields of the review log that audit the brief', () => {
  const SHELL = { id: 'sh1', type: 'shell', status: 'running', description: 'npm test' }
  const requestPast = async ($: any): Promise<void> => {
    STEP_USAGE = { ...USAGE, input_tokens: 45_001 }
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
  }
  // Review 1 is briefed and settles quiet; review 2 is then briefed, and the log of the second is the one read.
  const secondReview = async ($: any): Promise<void> => {
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
  }

  test('a brief that says nothing will wake the worker logs nothing_wakes true, one that names what will, or none, logs false', ON, async ($, on) => {
    const seen = engine(on)
    const rounds = [QUIET_STOP, { ...stop, background_tasks: [SHELL], session_crons: [] }, stop]
    for (const [i, facts] of rounds.entries()) {
      await $.prompt.submit(COMPOSER(`ask ${i}`))
      await $.classic.Stop(facts)
      await turnEnded($, 'ag1', 'Nothing to note.')
    }
    expect(seen.spawns[0].prompt).toContain('Nothing will wake the worker')
    expect(seen.sends[0].text).toContain('Will wake the worker')
    expect(logOf(seen, LOG_1)).toMatchObject({ nothing_wakes: true })
    expect(logOf(seen, LOG_2)).toMatchObject({ nothing_wakes: false })
    expect(logOf(seen, `${DIR}/0003.json`)).toMatchObject({ nothing_wakes: false })
  })

  test('a review whose reviewer wrote its note as its answer logs followed_up true, any other false', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, 'a.ts:4 swallows it.')))
    await $.turn.complete(TURN_END('ag1', 'Sent.'))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', followed_up: true })
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', followed_up: false })
  })

  test('the first brief of a conversation goes to a spawn because there was no reviewer yet, and the next goes to the stored reviewer', ON, async ($, on) => {
    const seen = engine(on)
    await secondReview($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ brief_to: 'spawn: no reviewer yet' })
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored' })
  })

  test('a brief after a rotation goes to a spawn because of the rotation', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await requestPast($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: rotation' })
  })

  test('a brief the stored reviewer refused goes to a spawn because of the refusal', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await secondReview($)
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', brief_to: 'spawn: refused brief' })
  })

  test('a brief after a /clear goes to a spawn because the session ended', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await cleared($, seen)
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: session end' })
  })

  test('a brief after the auditor was switched off and on goes to a spawn because of the switch', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: switch off' })
  })

  test('a brief whose spawn landed after a switch off goes, after the switch on, to a spawn because the landing was stale', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: held.hold, reviewerIds: ['ag1', 'ag2'] })
    const ending = workerTurn($)
    await held.reached
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    held.land()
    await ending
    await drained()
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: stale landing' })
  })

  test('a log carries no route older than its own review: a legacy open review, stored without one, logs brief_to null', ON, async ($, on) => {
    const seed = { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false } }
    const seen = engine(on, { stateSeed: seed })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', nothing_wakes: false, followed_up: false, brief_to: null })
  })

  test('an incomplete review whose reviewer gave no answer carries the three fields', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await turnFailed($, 'ag1')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', nothing_wakes: true, followed_up: false, brief_to: 'spawn: no reviewer yet' })
  })

  test('a review dropped by a switch off or a session end after its brief went out carries its route, the wake-up line and the follow-up', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off', nothing_wakes: true, followed_up: false, brief_to: 'spawn: no reviewer yet' })
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await $.prompt.submit(COMPOSER('more'))
    await $.classic.Stop(stop)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'session ended: clear', nothing_wakes: false, followed_up: false, brief_to: 'spawn: switch off' })
  })

  test('a review whose dispatch failed before any brief went out carries the three fields, brief_to null', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1', stateSeed: { reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', nothing_wakes: true, followed_up: false, brief_to: null })
  })

  test('a review whose dispatch failed after its brief went out keeps its route: a spawn that answers with no agent id logs its spawn route', ON, async ($, on) => {
    const seen = engine(on, { spawnNoId: true })
    await workerTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn returned no agent id', brief_to: 'spawn: no reviewer yet' })
  })

  test('a refused spawn that fails its dispatch logs brief_to null', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', nothing_wakes: false, followed_up: false, brief_to: null })
  })

  test('a review given back because the stopped session refused its brief logs brief_to null', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.' })
    await secondReview($)
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped', nothing_wakes: false, followed_up: false, brief_to: null })
  })
})


// What a review's log records of the worker's Stop its brief covers and of the Stop's guard verdict, and, for a review whose brief says nothing will wake the worker, of the brief itself.
describe('the stop a review\'s log records', () => {
  const OPEN: { title: string; state: 'queued' | 'in_flight' }[] = [{ title: 'Fix the parser', state: 'in_flight' }, { title: 'Update the config', state: 'queued' }]
  const PINGED = pingText(OPEN)
  const CREATED = 1_700_000_000_123
  // An item of human-plugin's human list as its owner stores one, and the store holding the items given.
  const item = (over: Record<string, unknown> = {}) => ({ id: 3, title: 'Pick one', blocking: true, state: 'open', pressedAt: null, createdAt: CREATED, ...over })
  const listing = (...items: unknown[]) => ({ items, next: 10, term: null })
  const SHELL = { id: 'sh1', type: 'shell', status: 'running', description: 'npm test' }
  // The Stop after the continuation a ping caused: `stop_hook_active` set, the worker's reply its last message.
  const CONTINUED = { ...QUIET_STOP, stop_hook_active: true, last_assistant_message: 'Carried on.' }
  const bytes = (text: string): number => new TextEncoder().encode(text).length
  // The worker's reply and its Stop, with nothing in flight unless `input` says otherwise: what the Stop answers.
  const stopped = async ($: any, input: Record<string, unknown> = QUIET_STOP) => {
    await step($, 'working')
    return $.classic.Stop(input)
  }
  // The worker answers the ping and stops again.
  const continued = async ($: any) => {
    await step($, 'carrying on')
    return $.classic.Stop(CONTINUED)
  }
  // A hook beneath that lets the user's own prompt in the first time it runs.
  const typing = ($: any) => {
    let typed = false
    return async () => {
      if (!typed) {
        typed = true
        await $.prompt.submit(COMPOSER('and the config too'))
      }
      return {}
    }
  }
  const switchOff = ($: any) => $.command.run({ command: 'auditor', args: 'off' } as any)
  const switchOn = ($: any) => $.command.run({ command: 'auditor', args: 'on' } as any)
  // The log keys of a review that covers no stop.
  const NO_STOP_KEYS = { stop_at: null, stop_continued: null, stop_beneath: null, stop_verdict: null, stop_todo_queued: null, stop_todo_in_flight: null, stop_blocking: null, stop_blocking_total: null, stop_follows_ping: null }

  describe('what a review covers', () => {
    test('a review logs the Stop\'s time, whether it followed a continuation, what the hooks beneath answered, its verdict, the TODO entries open by state and the blocking items by number and creation time, and no title', ON, async ($, on) => {
      const todo = [{ title: 'one', state: 'queued' }, { title: 'two', state: 'in_flight' }, { title: 'three', state: 'queued' }]
      const seen = engine(on, { human: { todo, list: listing(item({ id: 220, title: 'Decide the schema' })) }, beneath: () => ({ additionalContext: ['first', 'second'] }) })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await step($, 'working')
      // The Stop's first clock read is its time.
      const before = seen.clock
      await $.classic.Stop(QUIET_STOP)
      const record = seen.conversation.review.stop
      expect(record).toEqual({ at: before, continued: false, beneath: 2, verdict: 'withheld: open blocking item', todo: { queued: 2, inFlight: 1 }, blocking: { items: [[220, CREATED]], total: 1 }, followsPing: false })
      await turnEnded($, 'ag1', 'Nothing to note.')
      const log = logOf(seen, LOG_1)
      expect(log).toMatchObject({
        stop_at: before,
        stop_continued: false,
        stop_beneath: 2,
        stop_verdict: 'withheld: open blocking item',
        stop_todo_queued: 2,
        stop_todo_in_flight: 1,
        stop_blocking: [{ id: 220, created_at: CREATED }],
        stop_blocking_total: 1,
        stop_follows_ping: false,
        no_stop: null,
      })
      expect(log.stop_at).toBeLessThan(log.dispatched_at)
      expect(seen.files[LOG_1]).not.toContain('Decide the schema')
    })

    test('a Stop with an open blocking item the worker did not mention, as in review 220, logs the item, when it was created and the verdict that withheld the ping', ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN, list: listing(item({ id: 220, createdAt: 1_700_000_000_000, title: 'Review the migration' }), item({ id: 221, blocking: false })) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({})
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_verdict: 'withheld: open blocking item', stop_blocking: [{ id: 220, created_at: 1_700_000_000_000 }], stop_blocking_total: 1, stop_todo_queued: 1, stop_todo_in_flight: 1 })
      expect(seen.files[LOG_1]).not.toContain('Review the migration')
    })

    test('a TODO list of a shape not known gives no counts, and the human list keeps its own', ON, async ($, on) => {
      const seen = engine(on, { human: { todo: 'oops', list: listing(item({ id: 5 })) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_verdict: 'list shape unknown: TODO list', stop_todo_queued: null, stop_todo_in_flight: null, stop_blocking: [{ id: 5, created_at: CREATED }], stop_blocking_total: 1 })
    })

    test('a human list that cannot be read gives no items, and the TODO list keeps its own counts', ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN }, humanReadFails: 'list' })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_verdict: 'list read failed: human list', stop_todo_queued: 1, stop_todo_in_flight: 1, stop_blocking: null, stop_blocking_total: null })
    })

    test('a Stop that a guard settles waits for a list read that never answers for the one-second bound alone, and its record keeps the verdict with the TODO entries unread', ON, async ($, on) => {
      const held = gate()
      const reached = gate()
      const seen = engine(on, { human: { todo: OPEN }, humanReadHold: { key: 'todo', until: held.until, reached: reached.open } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await step($, 'working')
      const before = seen.timers.length
      let done = false
      const stopping = $.classic.Stop({ ...QUIET_STOP, background_tasks: [SHELL] }).then((answer: unknown) => {
        done = true
        return answer
      })
      await reached.until
      await drained()
      // The guard has settled the verdict, and the Stop waits at the read all the same, for the bound.
      expect(done).toBe(false)
      const bounds = seen.timers.slice(before).filter(timer => timer.ms === 1000)
      expect(bounds.length > 0).toBe(true)
      for (const bound of bounds) bound.fire()
      expect(await stopping).toEqual({})
      expect(seen.conversation.review.stop).toMatchObject({ verdict: 'something in flight', todo: null })
      expect(seen.spawns.length).toBe(1)
      // Its answer, when it comes, changes nothing, and the one line is the read's own: no line says why the lists withheld a ping the guard had withheld.
      held.open()
      await drained()
      expect(seen.conversation.review.stop).toMatchObject({ verdict: 'something in flight', todo: null })
      expect(debugLines(seen, 'read of human-plugin').length).toBe(1)
      expect(debugLines(seen, 'no ping')).toEqual([])
    })

    for (const [what, beneath, recorded] of [
      ['no context entry', () => ({}), 0],
      ['two context entries', () => ({ additionalContext: ['first', 'second'] }), 2],
      ['a block', () => ({ block: 'keep going' }), 'blocked'],
      ['a stop of the session', () => ({ preventContinuation: true, stopReason: 'done for the day' }), 'stopped'],
      [
        'a rejection',
        () => {
          throw new Error('beneath failed')
        },
        'rejected',
      ],
    ] as const) {
      test(`the hooks beneath's answer, ${what}, is recorded as ${JSON.stringify(recorded)}`, ON, async ($, on) => {
        const seen = engine(on, { beneath })
        await $.prompt.submit(COMPOSER('fix the parser'))
        await stopped($).catch(() => 'rejected')
        expect(seen.conversation.review.stop.beneath).toBe(recorded)
        await turnEnded($, 'ag1', 'Nothing to note.')
        expect(logOf(seen, LOG_1).stop_beneath).toBe(recorded)
      })
    }

    test('a ping whose write is refused records the refusal as the Stop\'s verdict', ON, async ($, on) => {
      const armed = { on: false }
      const landed = gate()
      const reached = gate()
      const seen = engine(on, { human: { todo: OPEN }, holdWrite: { when: () => armed.on, until: landed.until, reached: reached.open } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await step($, 'working')
      armed.on = true
      const stopping = $.classic.Stop(QUIET_STOP)
      await reached.until
      await switchOff($)
      await switchOn($)
      landed.open()
      expect(await stopping).toEqual({})
      expect(seen.conversation.lastStop).toMatchObject({ verdict: 'write refused: epoch moved', todo: { queued: 1, inFlight: 1 } })
    })

    for (const [what, options, off, reads] of [
      ['with the log option off', { options: { log: false } }, false, 1],
      ['with the auditor off', ON, true, 1],
    ] as const) {
      test(`${what}, a Stop makes no clock read but its dispatch's`, options, async ($, on) => {
        const seen = engine(on)
        if (off) await switchOff($)
        await $.prompt.submit(COMPOSER('fix the parser'))
        await step($, 'working')
        const before = seen.clockCalls
        await $.classic.Stop(QUIET_STOP)
        expect(seen.clockCalls - before).toBe(reads)
        expect(seen.conversation.lastStop).toBeUndefined()
      })
    }

    test('a Stop whose clock read fails records its time as null, and the failure is logged once', ON, async ($, on) => {
      const opts: Opts = {}
      const seen = engine(on, opts)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await step($, 'working')
      opts.clockFailsAt = seen.clockCalls + 1
      await $.classic.Stop(QUIET_STOP)
      expect(seen.conversation.lastStop).toMatchObject({ at: null, verdict: 'no TODO entry open' })
      expect(debugLines(seen, 'Stop clock read failed').length).toBe(1)
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_at: null, stop_verdict: 'no TODO entry open', no_stop: null })
    })

    test('a review dropped by a switch off logs the stop and the brief it carried', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      const record = seen.conversation.review.stop
      await switchOff($)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', stop_at: record.at, stop_verdict: 'no TODO entry open', no_stop: null })
      expect(logOf(seen, LOG_1).brief).toContain('Worker last message:\nDone.')
    })
  })

  describe('the Stop a brief covers, by the record\'s lifetime', () => {
    test('a pinged Stop keeps its record, and the Stop of the continued turn overwrites it and logs that it followed a ping', ON, async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      expect(await stopped($)).toEqual({ additionalContext: [PINGED] })
      expect(seen.conversation.lastStop).toMatchObject({ continued: false, verdict: 'pinged', todo: { queued: 1, inFlight: 1 }, followsPing: false })
      expect(seen.spawns).toEqual([])
      expect(await continued($)).toEqual({})
      expect(seen.conversation.lastStop).toMatchObject({ continued: true, verdict: 'stall fact withheld: nudge already out', todo: { queued: 1, inFlight: 1 }, followsPing: true })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_continued: true, stop_verdict: 'stall fact withheld: nudge already out', stop_follows_ping: true, no_stop: null, nothing_wakes: false, brief: null })
    })

    test('of two Stops in one turn, the review dispatched after the second logs the second\'s record, and the review the first dispatched keeps its own', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($, { ...QUIET_STOP, last_assistant_message: 'First.' })
      const first = seen.conversation.lastStop
      expect(first).toMatchObject({ continued: false, verdict: 'no TODO entry open' })
      expect(seen.conversation.review.stop).toEqual(first)
      await continued($)
      expect(seen.conversation.lastStop).toMatchObject({ continued: true, verdict: 'continuation' })
      expect(seen.conversation.review.stop).toEqual(first)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await mainTurnEnd($)
      expect(seen.conversation.review).toMatchObject({ number: 2, stop: { continued: true, verdict: 'continuation' } })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ stop_continued: false, stop_verdict: 'no TODO entry open', stop_follows_ping: false })
      expect(logOf(seen, LOG_2)).toMatchObject({ stop_continued: true, stop_verdict: 'continuation', stop_follows_ping: false })
    })

    test('the last slice dispatched at the settle after a Stop covers that Stop\'s record, and the slice before it covers none', ON, async ($, on) => {
      const seen = engine(on)
      await recordPrompts($, 1, 6, 12_000)
      await $.classic.Stop({ ...QUIET_STOP, last_assistant_message: 'All finished.' })
      const record = seen.conversation.lastStop
      expect(record).toMatchObject({ verdict: 'no TODO entry open' })
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(seen.conversation.review).toMatchObject({ number: 2, nothingWakes: true, stop: record })
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(logOf(seen, LOG_1)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'slice short of the newest entry', brief: null })
      expect(logOf(seen, LOG_2)).toMatchObject({ stop_verdict: 'no TODO entry open', stop_at: record.at, no_stop: null })
      expect(logOf(seen, LOG_2).brief).toContain('Worker last message:\nAll finished.')
    })

    for (const [what, prompt] of [
      ['the user\'s own prompt', COMPOSER('and the config too')],
      ['another prompt', HELPER],
      ['a background task\'s notification', BG_NOTICE],
    ] as const) {
      test(`a turn that ${what} starts leaves no record, and the review that took it keeps its copy`, ON, async ($, on) => {
        const seen = engine(on)
        await $.prompt.submit(COMPOSER('fix the parser'))
        await stopped($)
        const record = seen.conversation.lastStop
        expect(record).toMatchObject({ verdict: 'no TODO entry open' })
        await $.prompt.submit(prompt)
        expect(seen.conversation.lastStop).toBeUndefined()
        expect(seen.conversation.review.stop).toEqual(record)
      })
    }

    test('an aborted turn\'s end leaves no record, as it leaves no stall fact', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      expect(seen.conversation.lastStop).toMatchObject({ verdict: 'no TODO entry open' })
      await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
      expect(seen.conversation.lastStop).toBeUndefined()
      expect(seen.conversation.wake).toBeNull()
    })

    test('a turn end that is not aborted leaves the record', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($, { ...QUIET_STOP, background_tasks: [SHELL] })
      await turnEnded($, 'ag1', 'Nothing to note.')
      await mainTurnEnd($)
      expect(seen.conversation.lastStop).toMatchObject({ verdict: 'something in flight' })
    })

    test('the switch of the toggle leaves no record, and a Stop while the auditor is off stores none', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      expect(seen.conversation.lastStop).toBeDefined()
      await switchOff($)
      expect(seen.conversation.lastStop).toBeUndefined()
      await $.prompt.submit(COMPOSER('and the config too'))
      await stopped($)
      expect(seen.conversation.lastStop).toBeUndefined()
      await switchOn($)
      expect(seen.conversation.lastStop).toBeUndefined()
    })

    test('a /clear leaves no record', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      expect(seen.conversation.lastStop).toBeDefined()
      await cleared($, seen)
      expect(seen.conversation.lastStop).toBeUndefined()
    })

    test('a Stop the user\'s own prompt arrived during stores no record, and its review logs that no live record covers its last message', ON, async ($, on) => {
      const seen = engine(on, { beneath: typing($) })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      expect(seen.conversation.lastStop).toBeUndefined()
      expect(seen.conversation.review).toMatchObject({ number: 1, noStop: 'no live record' })
      expect(seen.conversation.review.stop).toBeUndefined()
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'no live record', brief: null })
    })

    test('a Stop whose prompt count cannot be read stores no record, and its review logs that no live record covers its last message', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await step($, 'working')
      seen.conversationReadFailsAt = seen.conversationReads + 1
      await $.classic.Stop(QUIET_STOP)
      expect(seen.conversation.lastStop).toBeUndefined()
      expect(seen.conversation.review).toMatchObject({ number: 1, noStop: 'no live record' })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'no live record', brief: null })
    })

    test('a state stored with the facts of a Stop and no record, as after a reload across the upgrade, logs none: its review says no live record', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 0, midTurn: true, stopped: true, lastMessage: 'Done.', wake: { tasks: [], crons: 0 }, record: { blocks: ['[1] USER: fix the parser\n\n'] } } })
      await mainTurnEnd($)
      expect(seen.conversation.review).toMatchObject({ number: 1, nothingWakes: true, noStop: 'no live record' })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'no live record' })
      expect(logOf(seen, LOG_1).brief).toContain('Worker last message:\nDone.')
    })
  })

  describe('a brief that carries no stop', () => {
    test('a slice that stops short of the record\'s newest entry logs that reason, and no stop', ON, async ($, on) => {
      const seen = engine(on)
      await recordPrompts($, 1, 9, 12_000)
      await $.classic.Stop(QUIET_STOP)
      expect(seen.conversation.review).toMatchObject({ number: 1, noStop: 'slice short of the newest entry' })
      expect(seen.conversation.review.stop).toBeUndefined()
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(logOf(seen, LOG_1)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'slice short of the newest entry', nothing_wakes: false, brief: null })
    })

    test('a settle that dispatches while the worker\'s turn runs logs that reason, and no stop', ON, async ($, on) => {
      const seen = engine(on)
      await recordPrompts($, 1, 6, 12_000)
      await $.classic.Stop({ ...QUIET_STOP, last_assistant_message: 'All finished.' })
      await mainTurnEnd($)
      await $.prompt.submit(COMPOSER('and the tests too'))
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(seen.conversation.review).toMatchObject({ number: 2, noStop: 'settle while the turn ran' })
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(logOf(seen, LOG_2)).toMatchObject({ ...NO_STOP_KEYS, no_stop: 'settle while the turn ran', nothing_wakes: false, brief: null })
    })
  })

  describe('the brief', () => {
    const MANAGER = 'You are the manager of acme.'
    const RULE = 'From now on, run the tests before every commit.'
    const standing = [{ role: true, text: MANAGER }, { role: false, text: RULE }]
    const memory = [{ number: 4, text: 'a.ts:4 first.' }]
    // A conversation as an earlier build stored it: no open review, no reviewer, a record to dispatch, after six reviews, with `more` stored beside.
    const stored = (more: object = {}) => ({ dispatches: 6, reviewerIds: [], record: { blocks: ['[1] USER: x\n\n'] }, lastMessage: 'Done.', ...more })

    test('a review whose brief says nothing will wake the worker logs the brief it was sent less the standing instructions and the memory', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: stored({ memory, standing }) })
      await $.classic.Stop(QUIET_STOP)
      const sent = seen.spawns[0].prompt
      const blocks = `${renderStanding(standing)}\n\n${renderMemory(memory)}\n\n`
      expect(sent.startsWith(blocks)).toBe(true)
      expect(seen.conversation.review.brief).toBe(sent.slice(blocks.length))
      await turnEnded($, 'ag1', 'Nothing to note.')
      const log = logOf(seen, `${DIR}/0007.json`)
      expect(log.brief).toBe(sent.slice(blocks.length))
      expect(log.brief.split('\n')[0]).toBe('The worker finished a turn.')
      expect(log.brief).toContain('Worker last message:\nDone.')
      expect(log.brief).not.toContain(MANAGER)
      expect(log.brief).not.toContain('a.ts:4 first.')
    })

    test('a brief of more than 8,192 bytes is logged as its last bytes behind the cut mark, and no character is split', ON, async ($, on) => {
      const seen = engine(on)
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($, { ...QUIET_STOP, last_assistant_message: 'é'.repeat(15_000) })
      const sent = seen.spawns[0].prompt
      expect(bytes(sent)).toBeGreaterThan(30_000)
      await turnEnded($, 'ag1', 'Nothing to note.')
      const log = logOf(seen, LOG_1)
      const { brief } = log
      // The cut copy may hold none of the lines before the worker's message, but its file says which review it is and that its brief said nothing will wake the worker.
      expect(log).toMatchObject({ number: 1, nothing_wakes: true })
      const mark = /^…\+(\d+) characters before /.exec(brief)
      const tail = brief.slice(mark?.[0].length)
      expect(bytes(brief)).toBeLessThanOrEqual(BRIEF_COPY_BYTES)
      expect(bytes(brief)).toBeGreaterThan(BRIEF_COPY_BYTES - 2)
      expect(brief.includes('�')).toBe(false)
      expect(sent.endsWith(tail)).toBe(true)
      expect(Number(mark?.[1]) + Array.from(tail).length).toBe(Array.from(sent).length)
      expect(brief).toBe(keptTailBytes(sent, BRIEF_COPY_BYTES))
    })

    for (const [what, input, verdict] of [
      ['names what will wake it', { ...QUIET_STOP, background_tasks: [SHELL] }, 'something in flight'],
      ['says nothing of waking it', stop, 'stall fact withheld: task lists omitted'],
    ] as const) {
      test(`a review whose brief ${what} logs no brief, and still its stop`, ON, async ($, on) => {
        const seen = engine(on)
        await $.prompt.submit(COMPOSER('fix the parser'))
        await stopped($, input)
        expect(seen.conversation.review.brief).toBeUndefined()
        await turnEnded($, 'ag1', 'Nothing to note.')
        expect(logOf(seen, LOG_1)).toMatchObject({ nothing_wakes: false, brief: null, stop_verdict: verdict, no_stop: null })
      })
    }
  })

  describe('the state it adds', () => {
    test('a worker last message of 1 MB grows the stored conversation and its open review by at most 9,216 bytes over what the same Stop stored before', ON, async ($, on) => {
      const blocking = Array.from({ length: 12 }, (_, i) => item({ id: 100 + i }))
      const seen = engine(on, { human: { todo: OPEN, list: listing(...blocking) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($, { ...QUIET_STOP, last_assistant_message: 'x'.repeat(1_000_000) })
      const now = seen.conversation
      const before = JSON.stringify({ ...now, lastStop: undefined, review: { ...now.review, stop: undefined, noStop: undefined, brief: undefined } })
      const growth = bytes(JSON.stringify(now)) - bytes(before)
      expect(growth).toBeGreaterThan(BRIEF_COPY_BYTES)
      expect(growth).toBeLessThanOrEqual(9_216)
      expect(bytes(now.review.brief)).toBeLessThanOrEqual(BRIEF_COPY_BYTES)
      expect(bytes(JSON.stringify(now.lastStop)) + bytes(JSON.stringify(now.review.stop))).toBeLessThanOrEqual(1_024)
      expect(now.review.stop.blocking.total).toBe(12)
      expect(now.review.stop.blocking.items.length).toBe(10)
    })

    test('with the log option off, the conversation holds no record and no review holds a stop, a reason or a brief copy', async ($, on) => {
      const seen = engine(on, { human: { todo: OPEN, list: listing(item()) } })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await stopped($)
      expect(seen.conversation.review).toMatchObject({ number: 1, nothingWakes: true })
      expect(seen.conversation.lastStop).toBeUndefined()
      for (const key of ['stop', 'noStop', 'brief']) expect(seen.conversation.review[key]).toBeUndefined()
      await $.classic.Stop({ ...QUIET_STOP, stop_hook_active: true })
      expect(seen.conversation.lastStop).toBeUndefined()
      const text = JSON.stringify(seen.conversation)
      for (const key of ['lastStop', 'stop', 'noStop', 'brief', 'followsPing']) expect(text).not.toContain(`"${key}":`)
    })
  })
})

// What a review's log and the debug log say of the reviewer turn ends that arrived while the review was open and closed nothing.
describe('the reviewer turn ends that closed no review', () => {
  const FORMER = 'former reviewer'
  const LET_GO = 'let go during its settle'
  const NO_REVIEW_OPEN = 'auditor: the reviewer ended a turn with no review in progress; not recorded'
  // The debug line for a turn end that closed nothing: the agent, the reason, and the open review's number or none.
  const closedNothing = (agent: string, reason: string, review: number | 'none') => `auditor: a turn end of reviewer ${agent} closed nothing (${reason}); open review: ${review}`
  // The same line where the open review was dispatched after the turn end was first read, so it is named and not counted on.
  const closedNothingOnNewer = (agent: string, reason: string, review: number) => `${closedNothing(agent, reason, review)}, not counted on it: it was dispatched after this turn end was read`
  const closedLines = (seen: any): string[] => debugLines(seen, 'closed nothing')
  // What a review that no such turn end reached logs.
  const NONE_COUNTED = { unmatched_former: 0, unmatched_let_go: 0 }
  // The reviewer ag1's request reports a context past the rotation limit, so the take of its review lets it go.
  const pastLimit = async ($: any): Promise<void> => {
    STEP_USAGE = { ...USAGE, input_tokens: 45_001 }
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
  }
  // Review 1 is briefed to ag1 and settles with ag1 past the rotation limit: ag1 is let go, no review is open, and the next brief goes to a spawn, ag2.
  const rotated = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], ...opts })
    await workerTurn($)
    await pastLimit($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.review).toBeUndefined()
    return seen
  }
  // A conversation stored before the counts existed: review 1 is open, briefed to ag1, with five reviewers let go before it.
  const OLD_REVIEWERS = ['agA', 'agB', 'agC', 'agE', 'agD']
  const seeded = { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1', ...OLD_REVIEWERS], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false } }

  test('a review that completes with no other reviewer turn end logs none counted, and writes no such line', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', ...NONE_COUNTED })
    expect(logOf(seen, LOG_1).unmatched_last).toEqual([])
    expect(closedLines(seen)).toEqual([])
  })

  test('a turn end from a reviewer let go by a rotation, while a review is open, is counted on that review as a former reviewer, read from no agent list, and the review then completes on its own reviewer', ON, async ($, on) => {
    const seen = await rotated($, on)
    await workerTurn($, 'Second.')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    const lists = seen.listCalls
    seen.clock = 5000
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(seen.conversation.review.unmatched).toEqual({ former: 1, letGo: 0, last: [{ agentId: 'ag1', at: 5000 }] })
    expect(closedLines(seen)).toEqual([closedNothing('ag1', FORMER, 2)])
    expect(debugLines(seen, 'no review in progress')).toEqual([])
    expect(seen.listCalls).toBe(lists)
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    await turnEnded($, 'ag2', 'Nothing to note.')
    const logged = logOf(seen, LOG_2)
    expect(logged).toMatchObject({ status: 'complete', unmatched_former: 1, unmatched_let_go: 0 })
    expect(logged.unmatched_last).toEqual([{ agent_id: 'ag1', at: 5000 }])
  })

  test('a former reviewer\'s turn end while no review is open adds nothing to the next review, and writes one line with the review given as none', ON, async ($, on) => {
    const seen = await rotated($, on)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(closedLines(seen)).toEqual([closedNothing('ag1', FORMER, 'none')])
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', ...NONE_COUNTED })
    expect(logOf(seen, LOG_2).unmatched_last).toEqual([])
  })

  // Review 2 is briefed to the stored ag1 and its brief is refused, so ag1 is let go and the brief goes to a spawn, ag2, which holds review 2. ag1's turn end was read while it was stored: its settle finds it let go and counts it on review 2, which stays open.
  const settledLetGo = async ($: any, on: any) => {
    const armed = { on: false }
    const sent = gate()
    const briefed = gate()
    const taking = gate()
    const takeReached = gate()
    // Review 2's brief to the stored ag1 is held out until the take of ag1's turn end is held in turn.
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], sendFails: 'ag1', sendHold: { until: sent.until, reached: briefed.open }, holdWrite: { when: () => armed.on, until: taking.until, reached: takeReached.open } })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const dispatching = workerTurn($, 'Second.')
    await briefed.until
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'stored' })
    armed.on = true
    const ending = $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await takeReached.until
    // The refusal lets ag1 go and spawns for review 2, which stays open, while ag1's take waits.
    sent.open()
    await dispatching
    await drained()
    expect(seen.conversation).toMatchObject({ reviewer: { id: 'ag2' }, lastLetGo: 'refused brief' })
    taking.open()
    await ending
    return seen
  }

  test('a stored reviewer\'s turn end whose settle finds it let go while its review is open is counted on that review as let go during its settle, and that one line names it: no line says no review is in progress', ON, async ($, on) => {
    const seen = await settledLetGo($, on)
    expect(seen.conversation.review.unmatched).toMatchObject({ former: 0, letGo: 1 })
    expect(seen.conversation.review.unmatched.last.map((end: any) => end.agentId)).toEqual(['ag1'])
    expect(debugLines(seen, 'no review in progress')).toEqual([])
    expect(closedLines(seen)).toEqual([closedNothing('ag1', LET_GO, 2)])
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', unmatched_former: 0, unmatched_let_go: 1, brief_to: 'spawn: refused brief' })
    expect(logOf(seen, LOG_2).unmatched_last.map((end: any) => end.agent_id)).toEqual(['ag1'])
  })

  test('a stored reviewer\'s turn end whose settle finds its review gone and itself let go by a switch off is named by one line, which gives the review as none', ON, async ($, on) => {
    const armed = { on: false }
    const taking = gate()
    const takeReached = gate()
    const seen = engine(on, { holdWrite: { when: () => armed.on, until: taking.until, reached: takeReached.open } })
    await workerTurn($)
    armed.on = true
    const ending = $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await takeReached.until
    // The switch off drops review 1 and lets ag1 go while ag1's take waits.
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    taking.open()
    await ending
    expect(debugLines(seen, 'no review in progress')).toEqual([])
    expect(closedLines(seen)).toEqual([closedNothing('ag1', LET_GO, 'none')])
  })

  test('a stored reviewer\'s turn end with no review open is counted on no review, and writes the existing line word for word and no other', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(debugLines(seen, 'no review in progress')).toEqual([NO_REVIEW_OPEN])
    expect(closedLines(seen)).toEqual([])
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', ...NONE_COUNTED })
  })

  test('a stored reviewer\'s turn end with no review open still writes the existing line where the change that would count it fails, beside the failure of the settle', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    // The settle's take writes first, and the change that counts the turn end second.
    seen.stateWritesFailAt = seen.stateWriteAttempts + 2
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(debugLines(seen, 'review settlement failed')).toHaveLength(1)
    expect(debugLines(seen, 'no review in progress')).toEqual([NO_REVIEW_OPEN])
  })

  test('a former reviewer\'s turn end whose recording change runs after a new review was dispatched leaves that review\'s counts unchanged, and writes its line naming that review as open and not counted on', ON, async ($, on) => {
    const armed = { on: false }
    const recorded = gate()
    const reached = gate()
    const seen = await rotated($, on, { holdWrite: { when: () => armed.on, until: recorded.until, reached: reached.open } })
    armed.on = true
    const late = $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await reached.until
    await workerTurn($, 'Second.')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    recorded.open()
    await late
    expect(seen.conversation.review.unmatched).toBeUndefined()
    expect(closedLines(seen)).toEqual([closedNothingOnNewer('ag1', FORMER, 2)])
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', ...NONE_COUNTED })
  })

  test('a former reviewer\'s turn end whose first read comes after a review\'s dispatch, at the clock reading of that dispatch, is counted on that review', ON, async ($, on) => {
    const seen = await rotated($, on)
    await workerTurn($, 'Second.')
    const dispatchedAt = seen.conversation.review.dispatchedAt
    seen.clock = dispatchedAt
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    expect(seen.conversation.review.unmatched).toEqual({ former: 1, letGo: 0, last: [{ agentId: 'ag1', at: dispatchedAt }] })
    expect(closedLines(seen)).toEqual([closedNothing('ag1', FORMER, 2)])
  })

  test('a turn end from the worker\'s own subagent adds no count, no line and no write', ON, async ($, on) => {
    const seen = await rotated($, on)
    await workerTurn($, 'Second.')
    const [lines, writes, clocks] = [seen.logs.length, seen.stateWriteAttempts, seen.clockCalls]
    await $.turn.complete(TURN_END('sub1', 'Done.'))
    expect(seen.logs.length).toBe(lines)
    expect(seen.stateWriteAttempts).toBe(writes)
    expect(seen.clockCalls).toBe(clocks)
    expect(seen.conversation.review.unmatched).toBeUndefined()
  })

  test('a follow-up that cannot be sent settles its review once, and the re-entered settle adds no count and no line', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1' })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', FRAMED(1, 'a.ts:4 swallows it.')))
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', followed_up: true, ...NONE_COUNTED })
    expect(logOf(seen, LOG_1).unmatched_last).toEqual([])
    expect(seen.sends.map(s => s.text)).toEqual([followUpText(1)])
    expect(closedLines(seen)).toEqual([])
  })

  test('a follow-up whose review was reset while its send was out re-enters a settle that closes nothing and counts nothing, though its reviewer was let go', ON, async ($, on) => {
    const release = gate()
    const reached = gate()
    const seen = engine(on, { sendFails: 'ag1', sendHold: { until: release.until, reached: reached.open } })
    await workerTurn($)
    const ending = $.turn.complete(TURN_END('ag1', FRAMED(1, 'a.ts:4 swallows it.')))
    await reached.until
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    release.open()
    await ending
    expect(debugLines(seen, 'no review in progress')).toEqual([NO_REVIEW_OPEN])
    expect(closedLines(seen)).toEqual([])
  })

  test('after five former reviewers\' turn ends in one review, its log has the count of five and the last two, newest last, two at the same millisecond in the order they arrived', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: seeded })
    for (const [id, at] of [['agA', 100], ['agB', 200], ['agC', 300], ['agE', 400], ['agD', 400]] as const) {
      seen.clock = at
      await $.turn.complete(TURN_END(id, 'Nothing to note.'))
    }
    await turnEnded($, 'ag1', 'Nothing to note.')
    const logged = logOf(seen, LOG_1)
    expect(logged).toMatchObject({ status: 'complete', unmatched_former: 5, unmatched_let_go: 0 })
    expect(logged.unmatched_last).toEqual([{ agent_id: 'agE', at: 400 }, { agent_id: 'agD', at: 400 }])
    expect(closedLines(seen).length).toBe(5)
  })

  test('a state stored before the counts existed loads, and its review logs none counted', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: seeded })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', ...NONE_COUNTED })
    expect(logOf(seen, LOG_1).unmatched_last).toEqual([])
  })

  test('a lapse after a former reviewer\'s turn end during the review shows a former count of 1 and that agent in its debug line', ON, async ($, on) => {
    const seen = await rotated($, on)
    await workerTurn($, 'Second.')
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    seen.clock = seen.conversation.review.dispatchedAt + TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 2, cause: 'no finish', seconds: 600, held: 'ag2, status absent', former: 1, last: 'ag1', briefed: 'ag2', unknown: 0 })])
  })

  test('a lapse whose only former turn end came before its dispatch shows a former count of 0 in its debug line', ON, async ($, on) => {
    const seen = await rotated($, on)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await workerTurn($, 'Second.')
    seen.clock = seen.conversation.review.dispatchedAt + TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 2, cause: 'no finish', seconds: 600, held: 'ag2, status absent', briefed: 'ag2', unknown: 0 })])
  })

  test('a lapse after a settle found the stored reviewer let go shows that count and agent in its debug line', ON, async ($, on) => {
    const seen = await settledLetGo($, on)
    seen.clock = seen.conversation.review.dispatchedAt + TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 2, cause: 'no finish', seconds: 600, held: 'ag2, status absent', letGo: 1, last: 'ag1', briefed: 'ag2', unknown: 0 })])
  })

  test('a lapse after three former reviewers\' turn ends shows their count and the latest of them, not the first, in its debug line', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: seeded })
    for (const [id, at] of [['agA', 100], ['agB', 200], ['agC', 300]] as const) {
      seen.clock = at
      await $.turn.complete(TURN_END(id, 'Nothing to note.'))
    }
    seen.clock = seeded.review.dispatchedAt + TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no finish', seconds: 600, held: 'ag1, status absent', former: 3, last: 'agC', unknown: 0 })])
  })

  test('with the log option off no file is written, and the counted turn end is still named in the debug log', async ($, on) => {
    const seen = await rotated($, on)
    await workerTurn($, 'Second.')
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(seen.writes).toEqual([])
    expect(closedLines(seen)).toEqual([closedNothing('ag1', FORMER, 2)])
  })

  test('a review that lapses, and one the auditor is switched off on, log the turn ends counted on them', ON, async ($, on) => {
    const seen = await rotated($, on, { reviewerIds: ['ag1', 'ag2', 'ag3'] })
    await workerTurn($, 'Second.')
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'reviewer did not finish in 10 minutes', unmatched_former: 1, unmatched_let_go: 0 })
    expect(logOf(seen, LOG_2).unmatched_last.map((end: any) => end.agent_id)).toEqual(['ag1'])
    // The next review, after the failure, is dispatched at a turn the user started: a third reviewer takes it.
    await $.prompt.submit(COMPOSER('third'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.conversation.review).toMatchObject({ number: 3 })
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, `${DIR}/0003.json`)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off', unmatched_former: 1, unmatched_let_go: 0 })
  })
})

// What a review's log says of the reviewer its brief reached.
describe('the reviewer a review\'s brief reached', () => {
  const REASON = 'reviewer did not finish in 10 minutes'
  // Review 1 is briefed to a spawn and settles quiet; review 2 is then briefed, and settles when the test's next turn end says so.
  const secondReview = async ($: any): Promise<void> => {
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
  }

  test('a review briefed to the stored reviewer logs that reviewer\'s id, and one briefed to a spawn logs the spawn\'s', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await secondReview($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ brief_to: 'spawn: no reviewer yet', briefed_id: 'ag1' })
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored', briefed_id: 'ag1' })
    expect(seen.spawns.length).toBe(1)
  })

  test('a spawn that replaced a reviewer let go for a rotation is the reviewer the next review logs, not the one let go', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await workerTurn($)
    STEP_USAGE = { ...USAGE, input_tokens: 45_001 }
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: rotation', briefed_id: 'ag2' })
  })

  test('a spawn that answers with no agent id never stood in, so its review logs its route and no id', ON, async ($, on) => {
    const seen = engine(on, { spawnNoId: true })
    await workerTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn returned no agent id', brief_to: 'spawn: no reviewer yet', briefed_id: null })
  })

  test('a review whose spawn is still in flight, with nothing stood in for it, logs no id', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    expect(seen.conversation.review.briefedId).toBeUndefined()
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn did not settle in 10 minutes', brief_to: 'spawn: no reviewer yet', briefed_id: null })
    held.land()
    await stopping
    await drained()
  })

  test('a review whose spawn names no agent, after its reviewer was adopted from the agent list, logs the id its landing stood in', ON, async ($, on) => {
    const lands = gate()
    const reached = gate()
    // The spawn hook has no id to record, so the landing, which finds the adopted reviewer stored, is the one that records it.
    const seen = engine(on, {
      spawnHold: { to: 1, until: lands.until, reached: reached.open, result: { model: 'm' } },
      agents: [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', spawnedBy: 'auditor' }],
    })
    const ending = workerTurn($)
    await reached.until
    expect(await $.tool.call({ tool: ENTRIES, agentId: 'ag1', which: 'record' })).not.toMatchObject({ deny: REFUSED })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.review.briefedId).toBeUndefined()
    lands.open()
    await ending
    await drained()
    expect(seen.conversation.review).toMatchObject({ number: 1, briefTo: 'spawn: no reviewer yet', briefedId: 'ag1' })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', brief_to: 'spawn: no reviewer yet', briefed_id: 'ag1' })
  })

  test('a stored send the session refuses without being stopped, whose brief then goes to a spawn, logs the spawn\'s id and not the refused reviewer\'s', ON, async ($, on) => {
    const held = heldSpawn(2)
    const seen = engine(on, { sendFails: 'ag1', reviewerIds: ['ag1', 'ag2'], spawnHold: held.hold })
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    const dispatching = workerTurn($, 'Second.')
    await held.reached
    // The refused reviewer's id went with its route, and the spawn has not stood in yet.
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: refused brief' })
    expect(seen.conversation.review.briefedId).toBeUndefined()
    held.land()
    await dispatching
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', brief_to: 'spawn: refused brief', briefed_id: 'ag2' })
  })

  test('a review whose spawn its hook stood in for, and whose spawn call never lands, logs the spawn\'s id when it lapses', ON, async ($, on) => {
    const landing = gate()
    const reached = gate()
    // The landing's change is the first write after the hook stood the spawn in: it is held, so the spawn never lands.
    const seen = engine(on, { holdWrite: { when: () => current.seen?.conversation?.spawnsInFlight?.[0]?.id === 'ag1', until: landing.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('first'))
    const dispatching = $.classic.Stop(stop)
    await reached.until
    expect(seen.conversation.review).toMatchObject({ number: 1, briefTo: 'spawn: no reviewer yet', briefedId: 'ag1' })
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON, brief_to: 'spawn: no reviewer yet', briefed_id: 'ag1' })
    landing.open()
    await dispatching
    await drained()
  })

  test('a review given back because the stopped session refused its brief logs no route and no id', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.' })
    await secondReview($)
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped', brief_to: null, briefed_id: null })
  })

  test('a review whose stored send threw logs no route and no id', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1', stateSeed: { reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] } })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', brief_to: null, briefed_id: null })
  })

  test('a review whose spawn the engine refused logs no route and no id', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', brief_to: null, briefed_id: null })
  })

  test('a review whose spawn was rejected after its hook learned its id logs no route and no id', ON, async ($, on) => {
    const seen = engine(on, { spawnThrowsAfterLearning: 'spawn broke', reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', brief_to: null, briefed_id: null })
  })

  test('a review that failed after its brief went out logs both its route and its id', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await turnFailed($, 'ag1')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', brief_to: 'spawn: no reviewer yet', briefed_id: 'ag1' })
  })

  test('a review whose stored reviewer is let go while it is open still logs that reviewer\'s id', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await secondReview($)
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'stored', briefedId: 'ag1' })
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    // The lapse let ag1 go, and its failure was retried in the same dispatch, by a fresh reviewer.
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.lastLetGo).toBe('lapsed')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: REASON, brief_to: 'stored', briefed_id: 'ag1' })
  })

  test('a review dropped by a switch off after its brief went out logs the reviewer that brief reached', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await secondReview($)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off', brief_to: 'stored', briefed_id: 'ag1' })
  })

  test('a state stored before the field existed loads, and its review logs no id', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false, briefTo: 'stored' } } })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', brief_to: 'stored', briefed_id: null })
  })
})

// A reviewer spawn that rejects after its hook learned the agent's id: the id is let go and stopped. The engine skips a test hook that throws and rejects the call with this reason.
const NO_SPAWN = 'no implementation for agent.spawn'
describe('a rejected spawn', () => {
  test('whose hook learned an id stops that id, stores no reviewer, notes rejected spawn, and the next dispatch spawns fresh', ON, async ($, on) => {
    const opts: Opts = { spawnThrowsAfterLearning: 'spawn broke', reviewerIds: ['ag1', 'ag2'] }
    const seen = engine(on, opts)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation).toMatchObject({ reviewerContext: 0, lastLetGo: 'rejected spawn', spawnsInFlight: [], briefsInFlight: [] })
    expect(seen.conversation.reviewerIds).toEqual(['ag1'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: NO_SPAWN, brief_to: null })
    opts.spawnThrowsAfterLearning = undefined
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    expect(seen.sends).toEqual([])
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.review.briefTo).toBe('spawn: rejected spawn')
  })

  test('whose id was learned has a late turn end that settles nothing', ON, async ($, on) => {
    const opts: Opts = { spawnThrowsAfterLearning: 'spawn broke', reviewerIds: ['ag1', 'ag2'] }
    const seen = engine(on, opts)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    opts.spawnThrowsAfterLearning = undefined
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(logOf(seen, LOG_2)).toBeUndefined()
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete' })
  })

  test('before any id was learned stops nothing, notes no reason, and fails the review as before', ON, async ($, on) => {
    const seen = engine(on, { spawnThrows: 'spawn broke' })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.stops).toEqual([])
    expect(seen.conversation.lastLetGo).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: NO_SPAWN, brief_to: null })
    expect(seen.conversation.failing).toBe('not dispatched')
  })

  test('whose let-go cannot be written is logged and leaves the spawn\'s error the one the review logs', ON, async ($, on) => {
    const seen = engine(on, { spawnThrowsAfterLearning: 'spawn broke', writeRefusedWhen: c => c.lastLetGo === 'rejected spawn' })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await drained()
    // The failed review lets the learned id go instead, as the reviewer it stood in as.
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.conversation.lastLetGo).toBe('failed review')
    expect(JSON.stringify(seen.logs)).toContain('spawn bookkeeping failed')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: NO_SPAWN })
  })
})


// A review that ends failed or incomplete lets its stored reviewer go, unless the reviewer's turn was aborted.
describe('a failed or incomplete review', () => {
  // Review 1 is dispatched to the spawned reviewer ag1 and the next worker turn is the composer's; a reviewer spawned since is ag2.
  const afterwards = async ($: any, seen: any) => {
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.conversation.lastLetGo).toBe('failed review')
    await $.prompt.submit(COMPOSER('second'))
    await workerTurn($, 'Second.')
    expect(seen.sends).toEqual([])
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.review.briefTo).toBe('spawn: failed review')
  }

  test('whose reviewer ends its turn with an empty answer lets that reviewer go: stopped, not stored, the empty-answer cause, and the next dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', '')
    await drained()
    expect(seen.conversation.failing).toBe('empty answer')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer ended its turn with an empty answer' })
    await afterwards($, seen)
  })

  test('whose reviewer ends its turn with an error reason lets that reviewer go: stopped, not stored, the engine-error cause, and the next dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    await drained()
    expect(seen.conversation.failing).toBe('engine error')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason error, isAborted false' })
    await afterwards($, seen)
  })

  test('whose reviewer\'s turn the model refused lets that reviewer go: stopped, not stored, the refused cause, and the next dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.turn.complete({ ...TURN_END('ag1', ''), reason: 'refusal', refusal: { category: 'test_category', explanation: 'Refused by the test.' } })
    await drained()
    expect(seen.conversation.failing).toBe('refused')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason refusal, isAborted false' })
    await afterwards($, seen)
  })

  test('whose brief delivery throws lets the stored reviewer go: stopped, not stored, the not-dispatched cause, and the next dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { sendThrows: 'ag1', reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await $.prompt.submit(COMPOSER('more'))
    await workerTurn($, 'More.')
    await drained()
    expect(seen.conversation.failing).toBe('not dispatched')
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete' })
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.conversation.lastLetGo).toBe('failed review')
    // The one send is the brief that threw.
    expect(seen.sends.length).toBe(1)
    await $.prompt.submit(COMPOSER('third'))
    await workerTurn($, 'Third.')
    expect(seen.sends.length).toBe(1)
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.review.briefTo).toBe('spawn: failed review')
  })

  test('whose reviewer\'s turn ended aborted is no failure: it sets no cause, and keeps that reviewer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
    await drained()
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.lastLetGo).toBeUndefined()
    expect(seen.stops).toEqual([])
  })

  test('that completes keeps its reviewer and notes no let-go', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.lastLetGo).toBeUndefined()
    expect(seen.stops).toEqual([])
  })

  test('whose reviewer is past the rotation limit is let go as a rotation, once', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], stateSeed: { reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], reviewerContext: 45_001 } })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    await drained()
    expect(seen.conversation.lastLetGo).toBe('rotation')
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 0 }])
  })
})

// A failed review's entries are dispatched again to a fresh reviewer, the first time at once and then on a wait that grows with the failures in a row and depends on the class of the latest, whatever started the turn.
describe('a failed review is retried once at once, then backed off by its class', () => {
  const MINUTE = 60_000
  const DAY = 24 * 60 * MINUTE
  // The reviewers the spawns return, in order: one for each review a test dispatches.
  const IDS = Array.from({ length: 80 }, (_, i) => `ag${i + 1}`)
  // A peer message's turn, from its prompt to its end: the Stop and the turn end are its two dispatch points.
  const peerTurn = async ($: any): Promise<void> => {
    await $.prompt.submit(HELPER)
    await workerTurn($)
    await mainTurnEnd($)
  }
  // The turn of the open review's reviewer ends on an error.
  const failOpen = ($: any, seen: ReturnType<typeof engine>) => turnFailed($, seen.conversation.reviewer.id)
  // Where the engine keeps the transcript of the reviewer `id`: beside the session transcript the Stops name.
  const reviewerFile = (id: string): string => `/tmp/w/subagents/agent-${id}.jsonl`
  // A transcript whose last line is the API error `error` gives, as the engine writes it after the review was dispatched.
  const erroredTranscript = (error: { error: string; apiError?: string }): string => `${apiErrorLine({ ...error, at: '2026-12-02T10:00:05.000Z' })}\n`
  // Every reviewer of the test leaves such a transcript.
  const erroring = (seen: ReturnType<typeof engine>, error: { error: string; apiError?: string }): void => {
    for (const id of IDS) seen.files[reviewerFile(id)] = erroredTranscript(error)
  }
  // The events file's attempt lines, oldest first.
  const attempts = (seen: { files: Record<string, string> }): any[] =>
    (seen.files[EVENTS] ?? '').split('\n').filter(line => line !== '').map(line => JSON.parse(line)).filter(line => line.event === 'attempt')

  describe('the first failure of a class with an immediate retry', () => {
    for (const [what, prompt] of [['a peer message', HELPER], ['a background command\'s notice', BG_NOTICE]] as const) {
      test(`is retried by the end of a turn that ${what} started, to a fresh reviewer, though no turn of the user's has ended since`, ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        await $.prompt.submit(prompt)
        await workerTurn($)
        await turnFailed($, 'ag1')
        expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 1 })
        expect(seen.spawns.length).toBe(1)
        await mainTurnEnd($)
        expect(seen.spawns.length).toBe(2)
        expect(seen.sends).toEqual([])
        expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
        expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: failed review' })
        // The failed slice held entries 1-2; its retry is half of it, and the entry it leaves is the backlog.
        expect(seen.spawns[1].prompt).toContain('Review 2. Its record holds entries 1-1,')
        expect(seen.conversation.record.blocks.length).toBe(1)
      })
    }

    // Each way a reviewer's turn can end that fails the review, with the cause it fails as.
    const FAILS: readonly (readonly [string, string, ($: any, seen: ReturnType<typeof engine>) => Promise<void>])[] = [
      ['an engine error', 'engine error', $ => turnFailed($, 'ag1')],
      ['an empty answer', 'empty answer', $ => turnEnded($, 'ag1', '')],
      ['a refusal', 'refused', $ => $.turn.complete({ ...TURN_END('ag1', ''), reason: 'refusal', refusal: { category: 'test_category', explanation: 'Refused by the test.' } })],
      [
        'a context overflow',
        'context overflow',
        async ($, seen) => {
          seen.files[reviewerFile('ag1')] = erroredTranscript({ error: 'invalid_request', apiError: 'autocompact_thrashing' })
          await turnFailed($, 'ag1')
        },
      ],
    ]
    for (const [what, cause, fail] of FAILS) {
      test(`after ${what}, the end of a peer message's turn dispatches to a fresh reviewer`, ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS })
        await $.prompt.submit(HELPER)
        await workerTurn($)
        await fail($, seen)
        expect(seen.conversation).toMatchObject({ failing: cause, failures: 1 })
        expect(seen.spawns.length).toBe(1)
        await mainTurnEnd($)
        expect(seen.spawns.length).toBe(2)
        expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: failed review' })
      })
    }

    test('after a dispatch that threw, is retried by the next dispatch point, and a spawn that always throws is tried twice by one turn and not again within the wait', ON, async ($, on) => {
      const opts: Opts = { spawnThrows: 'spawn broke' }
      const seen = engine(on, opts)
      await $.prompt.submit(HELPER)
      await workerTurn($)
      expect(seen.conversation).toMatchObject({ failing: 'not dispatched', failures: 1 })
      expect(seen.spawns.length).toBe(1)
      await mainTurnEnd($)
      expect(seen.conversation).toMatchObject({ failing: 'not dispatched', failures: 2 })
      expect(seen.spawns.length).toBe(2)
      for (let turn = 0; turn < 5; turn++) await peerTurn($)
      expect(seen.spawns.length).toBe(2)
      opts.spawnThrows = undefined
      seen.clock = seen.conversation.failedAt + 10 * MINUTE
      await peerTurn($)
      expect(seen.spawns.length).toBe(3)
      expect(seen.conversation.review).toMatchObject({ number: 3 })
    })

    test('with the worker idle when its review fails, is dispatched in the failure\'s settle, to a fresh reviewer, and the failed reviewer is stopped after that dispatch', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      expect(seen.conversation.midTurn).toBe(false)
      await turnFailed($, 'ag1')
      await drained()
      expect(seen.spawns.length).toBe(2)
      expect(seen.sends).toEqual([])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
      expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: failed review' })
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 1 })
      expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 2 }])
    })

    test('with the worker mid-turn when its review fails, is left to the worker\'s Stop and turn end, not dispatched in the settle', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await $.classic.Stop(stop)
      expect(seen.conversation.midTurn).toBe(true)
      await turnFailed($, 'ag1')
      await drained()
      expect(seen.spawns.length).toBe(1)
      expect(seen.conversation.review).toBeUndefined()
      await mainTurnEnd($)
      expect(seen.spawns.length).toBe(2)
    })

    test('a review given up at a dispatch is retried by the same dispatch, and the next one given up is not: the first lapse is a first failure, the second a second', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await $.prompt.submit(COMPOSER('first'))
      await $.classic.Stop(stop)
      await mainTurnEnd($)
      expect(seen.conversation.dispatches).toBe(1)
      seen.clock += TEN_MINUTES + 1
      await $.prompt.submit(HELPER)
      await $.classic.Stop(stop)
      await drained()
      expect(seen.conversation).toMatchObject({ failing: 'no finish', failures: 1, dispatches: 2 })
      expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: lapsed' })
      const lapsedAt = seen.conversation.failedAt
      seen.clock = lapsedAt + TEN_MINUTES + 1
      await $.prompt.submit(HELPER)
      await $.classic.Stop(stop)
      await drained()
      expect(seen.conversation).toMatchObject({ failing: 'no finish', failures: 2, dispatches: 2 })
      expect(seen.conversation.review).toBeUndefined()
      expect(attempts(seen).at(-1)).toMatchObject({ verdict: { kind: 'backoff', next: seen.conversation.failedAt + 10 * MINUTE } })
    })
  })

  describe('the count of failures', () => {
    test('a complete review after a failure sets the count to zero and the footer back to on, and the next failure is a first one again', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      otherMods(on)
      await workerTurn($)
      await turnFailed($, 'ag1')
      const ui = await mountMode($)
      await buttonReads(ui, 'failing')
      expect(seen.conversation.failures).toBe(1)
      await turnEnded($, 'ag2', 'Nothing to note.')
      await buttonReads(ui, 'on')
      expect(seen.conversation.failing).toBeUndefined()
      for (const key of ['failures', 'failingSince', 'failedAt', 'failedBytes']) expect(seen.conversation[key]).toBeUndefined()
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 1 })
      await mainTurnEnd($)
      expect(seen.conversation.dispatches).toBe(4)
    })

    test('an interrupted review leaves the count, the cause and the times of the failure as they were', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      const kept = { failing: seen.conversation.failing, failures: seen.conversation.failures, failingSince: seen.conversation.failingSince, failedAt: seen.conversation.failedAt }
      expect(kept).toMatchObject({ failing: 'engine error', failures: 1 })
      expect(seen.conversation.review).toMatchObject({ number: 2 })
      await $.turn.complete({ ...TURN_END('ag2', ''), isAborted: true, reason: 'aborted' })
      await drained()
      expect(seen.conversation.review).toBeUndefined()
      expect(seen.conversation).toMatchObject(kept)
    })

    test('each failure of a run counts one more, and the first failure\'s time stays the run\'s first through two days of failures with a retry every twelve hours', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      const first = seen.conversation.failingSince
      expect(first).toBe(seen.conversation.failedAt)
      // The first failure's retry is dispatched at once and each later one twelve hours after the failure before it, which is past every wait, so the fifth failure after the first is two days behind it.
      for (let retry = 0; retry < 5; retry++) {
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failures: retry + 2, failingSince: first })
        expect(seen.conversation.failedAt).toBeGreaterThan(first)
        seen.clock = seen.conversation.failedAt + DAY / 2
        await peerTurn($)
        expect(seen.conversation.review).toMatchObject({ number: retry + 3 })
      }
      expect(seen.conversation.failedAt - first).toBeGreaterThanOrEqual(2 * DAY)
      await turnEnded($, seen.conversation.reviewer.id, 'Nothing to note.')
      for (const key of ['failing', 'failures', 'failingSince', 'failedAt', 'failedBytes']) expect(seen.conversation[key]).toBeUndefined()
      await peerTurn($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failures: 1 })
      expect(seen.conversation.failingSince).toBe(seen.conversation.failedAt)
      expect(seen.conversation.failingSince).toBeGreaterThan(first)
    })

    test('the toggle on clears the failures, their cause and their times, and the next failure counts from one', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 2 })
      await $.command.run({ command: 'auditor', args: 'off' } as any)
      await $.command.run({ command: 'auditor', args: 'on' } as any)
      for (const key of ['failing', 'failures', 'failingSince', 'failedAt', 'failedBytes']) expect(seen.conversation[key]).toBeUndefined()
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 1 })
      await mainTurnEnd($)
      expect(seen.conversation.review).toMatchObject({ number: 4 })
    })

    test('a /clear clears the failures, their cause and their times, and the next failure counts from one', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 2 })
      await cleared($, seen)
      for (const key of ['failing', 'failures', 'failingSince', 'failedAt', 'failedBytes']) expect(seen.conversation[key]).toBeUndefined()
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 1 })
    })
  })

  describe('the waits', () => {
    test('ten failing turn ends of peer messages within ten minutes of a first failure dispatch twice: the failed review and its one retry', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await turnFailed($, 'ag1')
      for (let turn = 0; turn < 10; turn++) {
        await mainTurnEnd($)
        if (seen.conversation.review !== undefined) await failOpen($, seen)
        await $.prompt.submit(HELPER)
        await workerTurn($)
      }
      await mainTurnEnd($)
      expect(seen.clock).toBeLessThan(1000 + 10 * MINUTE)
      expect(seen.conversation).toMatchObject({ dispatches: 2, failures: 2 })
      expect(seen.spawns.length).toBe(2)
      expect(seen.conversation.review).toBeUndefined()
      expect(attempts(seen).at(-1)).toMatchObject({ verdict: { kind: 'backoff', next: seen.conversation.failedAt + 10 * MINUTE }, review: null })
    })

    test('after each further failure of an engine error, a peer message\'s turn end a minute short of the wait dispatches nothing and the verdict names the next try, and one at the wait dispatches: 10, 20, 40, then 60 minutes', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      for (const [i, wait] of [10, 20, 40, 60, 60, 60].entries()) {
        await failOpen($, seen)
        const { failedAt, dispatches } = seen.conversation
        expect(seen.conversation.failures).toBe(i + 2)
        seen.clock = failedAt + (wait - 1) * MINUTE
        await peerTurn($)
        expect(seen.conversation.dispatches).toBe(dispatches)
        expect(attempts(seen).at(-1)).toMatchObject({ verdict: { kind: 'backoff', next: failedAt + wait * MINUTE }, review: null })
        seen.clock = failedAt + wait * MINUTE
        await peerTurn($)
        expect(seen.conversation.dispatches).toBe(dispatches + 1)
      }
    })

    test('a usage limit is not retried at once: its next try is 60 minutes after the failure, then 120, at most 240', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      erroring(seen, { error: 'rate_limit', apiError: 'usage_limit_reached' })
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation).toMatchObject({ failing: 'usage limit', failures: 1, dispatches: 1 })
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(1)
      for (const wait of [60, 120, 240, 240, 240]) {
        const { failedAt, dispatches } = seen.conversation
        seen.clock = failedAt + (wait - 1) * MINUTE
        await peerTurn($)
        expect(seen.conversation.dispatches).toBe(dispatches)
        expect(attempts(seen).at(-1)).toMatchObject({ verdict: { kind: 'backoff', next: failedAt + wait * MINUTE }, review: null })
        seen.clock = failedAt + wait * MINUTE
        await peerTurn($)
        expect(seen.conversation.dispatches).toBe(dispatches + 1)
        await failOpen($, seen)
        expect(seen.conversation).toMatchObject({ failing: 'usage limit' })
      }
    })

    test('the wait is that of the latest failure\'s class: an engine error then a usage limit waits the usage limit\'s 120 minutes for its second failure', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      seen.files[reviewerFile('ag2')] = erroredTranscript({ error: 'rate_limit', apiError: 'usage_limit_reached' })
      await turnFailed($, 'ag2')
      expect(seen.conversation).toMatchObject({ failing: 'usage limit', failures: 2 })
      const { failedAt } = seen.conversation
      seen.clock = failedAt + 119 * MINUTE
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(2)
      seen.clock = failedAt + 120 * MINUTE
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(3)
    })

    test('a failure that will not clear on its own is dispatched at no peer message\'s turn end, however long after it, and at the user\'s next own prompt', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      erroring(seen, { error: 'authentication_failed' })
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation).toMatchObject({ failing: 'stuck', failures: 1, dispatches: 1 })
      for (const days of [0, 1, 1, 5, 30]) {
        seen.clock += days * DAY
        await peerTurn($)
      }
      expect(seen.conversation.dispatches).toBe(1)
      expect(attempts(seen).at(-1)).toMatchObject({ verdict: { kind: 'stuck' }, review: null })
      await $.prompt.submit(COMPOSER('go on'))
      await workerTurn($)
      expect(seen.conversation.dispatches).toBe(2)
      await mainTurnEnd($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'stuck', failures: 2 })
      seen.clock += 3 * DAY
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(2)
    })

    test('a turn the user\'s own prompt started dispatches whatever the wait, which holds the turns of peer messages before it', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS, stateSeed: { record: { blocks: ['[1] USER: fix the parser\n\n'] }, dispatches: 3, failing: 'engine error', failures: 3, failingSince: 800, failedAt: 900 } })
      await peerTurn($)
      expect(seen.spawns.length).toBe(0)
      await $.prompt.submit(COMPOSER('go on'))
      await workerTurn($)
      expect(seen.spawns.length).toBe(1)
      expect(seen.conversation.review).toMatchObject({ number: 4 })
    })

    test('the failure of a review a user\'s turn dispatched is retried at the settle, with the worker idle, only while the schedule allows: after a first failure, and never after a second within the wait', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await $.prompt.submit(COMPOSER('fix the parser'))
      await workerTurn($)
      await mainTurnEnd($)
      expect(seen.conversation.turnStart).toBe('user')
      await turnFailed($, 'ag1')
      await drained()
      expect(seen.spawns.length).toBe(2)
      await failOpen($, seen)
      await drained()
      expect(seen.spawns.length).toBe(2)
      expect(seen.conversation).toMatchObject({ failures: 2, dispatches: 2 })
      expect(seen.conversation.review).toBeUndefined()
    })

    test('after a second failure, /auditor state names the time of the next try as what holds the gate, and the cause', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      await failOpen($, seen)
      const run: any = $
      const printed: string[] = (await run.command.run({ command: 'auditor', args: 'state' })).text.split('\n')
      expect(printed[0]).toMatch(/^gate: holds: backoff after a failed review, next try \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      expect(printed).toContain('failing: yes, cause engine error')
    })
  })

  test('a review that failed before it sent a note leaves the prompt\'s one nudge to its retry, which delivers one Stalled note and refuses a second', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: IDS })
    await $.prompt.submit(COMPOSER('fix the parser'))
    await $.classic.Stop(QUIET_STOP)
    await turnFailed($, 'ag1')
    await mainTurnEnd($)
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.review).toMatchObject({ number: 2, nothingWakes: true })
    expect((await noteSent($, STALL_NOTE, 'ag2')).isDelivered).toBe(true)
    expect(toMain(seen)).toEqual([FRAMED(2, STALL_NOTE)])
    expect(seen.conversation.nudged).toBe(true)
    expect((await noteSent($, STALL_NOTE, 'ag2')).isDelivered).toBe(false)
    expect(toMain(seen)).toEqual([FRAMED(2, STALL_NOTE)])
  })

  describe('a conversation stored before failures were counted', () => {
    const STORED = { record: { blocks: ['[1] USER: fix the parser\n\n'] }, dispatches: 1 }
    for (const stored of [true, 'no answer', 'engine error', 'usage limit'] as const) {
      test(`failing as ${JSON.stringify(stored)} is retried at its next dispatch point whatever started the turn, as a first failure`, ON, async ($, on) => {
        const seen = engine(on, { reviewerIds: IDS, stateSeed: { ...STORED, failing: stored } })
        await $.prompt.submit(HELPER)
        await workerTurn($)
        expect(seen.spawns.length).toBe(1)
        expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: no reviewer yet' })
      })
    }

    test('failing as "stuck" is held at every dispatch point of a turn the user did not start, and a turn the user\'s own prompt started dispatches it', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS, stateSeed: { ...STORED, failing: 'stuck' } })
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await peerTurn($)
      expect(seen.spawns.length).toBe(0)
      expect(seen.conversation.review).toBeUndefined()
      await $.prompt.submit(COMPOSER('fix the parser'))
      await workerTurn($)
      expect(seen.spawns.length).toBe(1)
      expect(seen.conversation.review).toMatchObject({ number: 2 })
    })

    test('takes its count, its cause and its first failure\'s time from the failures after that: the retry\'s failure is the run\'s second, at its own time, and backs off', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: IDS, stateSeed: { ...STORED, failing: true } })
      await $.prompt.submit(HELPER)
      await workerTurn($)
      await failOpen($, seen)
      expect(seen.conversation).toMatchObject({ failing: 'engine error', failures: 2 })
      expect(seen.conversation.failingSince).toBe(seen.conversation.failedAt)
      const { failedAt } = seen.conversation
      seen.clock = failedAt + 9 * MINUTE
      await mainTurnEnd($)
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(2)
      seen.clock = failedAt + 10 * MINUTE
      await peerTurn($)
      expect(seen.conversation.dispatches).toBe(3)
    })
  })
})

// A failed review's slice goes back to the record, and its retry takes at most half of its bytes.
describe('a failed slice is retried at half its size', () => {
  const MINUTE = 60_000
  const IDS = Array.from({ length: 10 }, (_, i) => `ag${i + 1}`)
  const numbersOf = (blocks: string[]): number[] => blocks.map(block => Number(/^\[(\d+)[ \]]/.exec(block)?.[1]))
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)
  // Eight entries of 10,000 bytes, the worker's turn ended: review 1 holds the first four, 40,000 bytes exactly, and entries 5-8 wait behind it.
  const eightEntries = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { reviewerIds: IDS, ...opts })
    await recordPrompts($, 1, 8, 10_000)
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    return seen
  }

  test('after a failed slice of 40,000 bytes, the retry covers at most 20,000 bytes of it, and the rest is reviewed next in order; a complete review gives the full budget back', ON, async ($, on) => {
    const seen = await eightEntries($, on)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 4])
    await turnFailed($, 'ag1')
    await drained()
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 2])
    expect(numbersOf(seen.conversation.review.record)).toEqual([1, 2])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(3, 8))
    await reviewed($, HANDBACK('Nothing to note.'), 'ag2')
    expect(holds(seen.sends[0].text)).toEqual([3, 6])
    expect(numbersOf(seen.conversation.review.record)).toEqual([3, 4, 5, 6])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual([7, 8])
    await reviewed($, HANDBACK('Nothing to note.'), 'ag2')
    expect(holds(seen.sends[1].text)).toEqual([7, 8])
    expect(seen.conversation.record.blocks).toEqual([])
  })

  test('a slice that fails again is cut in half again, after the wait, down to one entry and no further', ON, async ($, on) => {
    const seen = await eightEntries($, on)
    await turnFailed($, 'ag1')
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 2])
    await turnFailed($, 'ag2')
    seen.clock = seen.conversation.failedAt + 10 * MINUTE
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect(holds(seen.spawns[2].prompt)).toEqual([1, 1])
    await mainTurnEnd($)
    await turnFailed($, 'ag3')
    seen.clock = seen.conversation.failedAt + 20 * MINUTE
    await $.prompt.submit(HELPER)
    await workerTurn($)
    expect(holds(seen.spawns[3].prompt)).toEqual([1, 1])
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(2, 12))
  })

  test('an entry over the whole budget that fails is retried as that entry alone, never as nothing', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: IDS, stateSeed: storedPrompts(45_000) })
    await $.prompt.submit(COMPOSER(promptOf(2, 100)))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 1])
    await turnFailed($, 'ag1')
    await drained()
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 1])
  })

  test('a slice whose dispatch threw is cut in half too, since its entries went back to the record', ON, async ($, on) => {
    const opts: Opts = { spawnThrows: 'spawn broke', reviewerIds: IDS }
    const seen = engine(on, opts)
    await recordPrompts($, 1, 8, 10_000)
    await $.classic.Stop(stop)
    expect(seen.conversation).toMatchObject({ failing: 'not dispatched', failures: 1 })
    expect(numbersOf(seen.conversation.record.blocks)).toEqual(range(1, 8))
    opts.spawnThrows = undefined
    await mainTurnEnd($)
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 2])
  })

  test('a slice whose review lapsed is cut in half too', ON, async ($, on) => {
    const seen = await eightEntries($, on)
    expect(holds(seen.spawns[0].prompt)).toEqual([1, 4])
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(seen.conversation).toMatchObject({ failing: 'no finish', failures: 1 })
    expect(holds(seen.spawns[1].prompt)).toEqual([1, 2])
  })
})

// A reviewer whose turn ends on an error leaves the reason in its own transcript, which the settle reads before it takes the review.
describe('a failed review records why', () => {
  // Where the plugin looks for reviewer ag1's own transcript: the session transcript's path (`stop`'s) less its extension, then the subagents folder.
  const REVIEWER_FILE = '/tmp/w/subagents/agent-ag1.jsonl'
  const AFTER_DISPATCH = '2026-12-02T10:00:05.000Z'
  // A line of a transcript that is no API error.
  const WORKING = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] }, timestamp: AFTER_DISPATCH })
  const THRASH = apiErrorLine({ error: 'invalid_request', apiError: 'autocompact_thrashing', text: 'Synthetic message: the context is too large to go on.', at: AFTER_DISPATCH })
  const transcriptOf = (...rows: string[]): string => `${rows.join('\n')}\n`
  // `/auditor`'s answer, a line each, and its failing row.
  const answerOf = async ($: any): Promise<string[]> => (await $.command.run({ command: 'auditor', args: '' })).text.split('\n')
  const stateRow = async ($: any): Promise<string | undefined> => causeWords((await answerOf($)).find(row => row.startsWith('failing')))
  // The events file's lines.
  const eventLines = (seen: { files: Record<string, string> }): any[] => (seen.files[EVENTS] ?? '').split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const NO_ERROR = { error_class: null, error_code: null, error_text: null }
  const NO_FAULT = { class: null, code: null, text: null }
  // Review 1 is dispatched at the worker's Stop and its reviewer's turn ends on an error, with `text` as the reviewer's transcript where it is given.
  const errored = async ($: any, on: any, text: string | undefined, opts: Opts = {}) => {
    const seen = engine(on, opts)
    if (text !== undefined) seen.files[REVIEWER_FILE] = text
    await workerTurn($)
    await turnFailed($, 'ag1')
    await drained()
    return seen
  }

  test('a reviewer transcript that ends on the autocompact thrash gives the review log its class, its code and its message clipped to 300 characters, and the review the context-overflow cause', ON, async ($, on) => {
    const long = apiErrorLine({ error: 'invalid_request', apiError: 'autocompact_thrashing', text: 'x'.repeat(400), at: AFTER_DISPATCH })
    const seen = await errored($, on, transcriptOf(WORKING, long))
    const clipped = `${'x'.repeat(300)} …+100 characters`
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason error, isAborted false', error_class: 'invalid_request', error_code: 'autocompact_thrashing', error_text: clipped })
    expect(seen.conversation.failing).toBe('context overflow')
    expect(seen.conversation.fault).toEqual({ class: 'invalid_request', code: 'autocompact_thrashing', text: clipped })
    expect(await stateRow($)).toBe('failing: the review ran out of reviewer context')
  })

  test('the thrash line as the engine writes it, read from the last of a transcript\'s lines, gives its message whole when it is short', ON, async ($, on) => {
    const seen = await errored($, on, transcriptOf(WORKING, THRASH, WORKING))
    expect(logOf(seen, LOG_1)).toMatchObject({ error_class: 'invalid_request', error_code: 'autocompact_thrashing', error_text: 'Synthetic message: the context is too large to go on.' })
  })

  // Each class of API error the engine writes, and what the review fails as.
  const CLASSES: readonly [string, { error: string; apiError?: string }, string, string][] = [
    ['usage_limit_reached', { error: 'rate_limit', apiError: 'usage_limit_reached' }, 'usage limit', 'failing: the review hit the usage limit'],
    ['invalid_request alone', { error: 'invalid_request' }, 'stuck', 'failing: the review hit invalid_request, which will not clear on its own'],
    ['authentication_failed', { error: 'authentication_failed' }, 'stuck', 'failing: the review hit authentication_failed, which will not clear on its own'],
    ['billing_error', { error: 'billing_error' }, 'stuck', 'failing: the review hit billing_error, which will not clear on its own'],
    ['model_not_found', { error: 'model_not_found' }, 'stuck', 'failing: the review hit model_not_found, which will not clear on its own'],
    ['server_error', { error: 'server_error' }, 'engine error', 'failing: the review stopped on an engine error: server_error'],
    ['rate_limit alone', { error: 'rate_limit' }, 'engine error', 'failing: the review stopped on an engine error: rate_limit'],
    ['overloaded', { error: 'overloaded' }, 'engine error', 'failing: the review stopped on an engine error: overloaded'],
    ['invalid_request with a code that is not the thrash', { error: 'invalid_request', apiError: 'a_new_code' }, 'engine error', 'failing: the review stopped on an engine error: a_new_code'],
  ]
  for (const [name, line, cause, words] of CLASSES) {
    test(`a reviewer transcript whose last error is ${name} fails the review as ${cause}, logs what it read, and the popup names it`, ON, async ($, on) => {
      const seen = await errored($, on, transcriptOf(WORKING, apiErrorLine({ ...line, at: AFTER_DISPATCH })))
      expect(seen.conversation.failing).toBe(cause)
      expect(logOf(seen, LOG_1)).toMatchObject({ error_class: line.error, error_code: line.apiError ?? null })
      expect(await stateRow($)).toBe(words)
    })
  }

  test('a turn end the model refused records its category as the code and its explanation as the text, under the class refusal, and reads no transcript', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete({ ...TURN_END('ag1', ''), reason: 'refusal', refusal: { category: 'test_category', explanation: 'Refused by the test.' } })
    await drained()
    expect(seen.conversation.failing).toBe('refused')
    expect(seen.conversation.fault).toEqual({ class: 'refusal', code: 'test_category', text: 'Refused by the test.' })
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason refusal, isAborted false', error_class: 'refusal', error_code: 'test_category', error_text: 'Refused by the test.' })
    expect(await stateRow($)).toBe('failing: the model refused the review (test_category)')
    expect(seen.stats).toEqual([])
    expect(seen.sleeps).toEqual([])
  })

  test('a refusal that names no category or explanation records the class alone, and the popup says the model refused', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete({ ...TURN_END('ag1', ''), reason: 'refusal', refusal: { category: null, explanation: null } })
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ error_class: 'refusal', error_code: null, error_text: null })
    expect(await stateRow($)).toBe('failing: the model refused the review')
  })

  test('a refusal\'s explanation is clipped to 300 characters in the log, as an error\'s message is', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await $.turn.complete({ ...TURN_END('ag1', ''), reason: 'refusal', refusal: { category: 'c', explanation: 'y'.repeat(350) } })
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ error_text: `${'y'.repeat(300)} …+50 characters` })
  })

  test('a turn end with an empty answer fails as an empty answer and reads no transcript, its three keys null', ON, async ($, on) => {
    const seen = engine(on)
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await turnEnded($, 'ag1', '')
    await drained()
    expect(seen.conversation.failing).toBe('empty answer')
    expect(seen.conversation.fault).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', ...NO_ERROR })
    expect(seen.stats).toEqual([])
    expect(seen.rangeReads).toEqual([])
    expect(seen.sleeps).toEqual([])
  })

  test('a turn end with an answer reads no transcript, and its log has the three keys null', ON, async ($, on) => {
    const seen = engine(on)
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(seen.conversation.failing).toBeUndefined()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', ...NO_ERROR })
    expect(seen.stats).toEqual([])
    expect(seen.rangeReads).toEqual([])
  })

  test('an error turn end of a review that already let its note through completes with it, reads no transcript and fails nothing', ON, async ($, on) => {
    const seen = engine(on)
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await noteSent($, 'a.ts:4 sent.')
    await turnFailed($, 'ag1')
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', note: 'a.ts:4 sent.', ...NO_ERROR })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.stats).toEqual([])
  })

  test('a review that could not be dispatched logs the three keys null, and reads no transcript', ON, async ($, on) => {
    const seen = engine(on, { spawnDeniesFrom: 1 })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', ...NO_ERROR })
    expect(seen.stats).toEqual([])
  })

  test('a file that holds no error line yet is read again after a one-second pause, and the line the engine wrote meanwhile is the one recorded, while the review stays open and a worker turn end dispatches nothing', ON, async ($, on) => {
    const resume = gate()
    const paused = gate()
    const seen = engine(on, { sleepHold: { until: resume.until, reached: paused.open } })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const settling = turnFailed($, 'ag1')
    await paused.until
    expect(seen.sleeps).toEqual([1000])
    expect(seen.stats).toEqual([REVIEWER_FILE])
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    // The engine writes its error line during the pause; the worker's turn ends meanwhile.
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    await drained()
    expect(seen.spawns.length).toBe(1)
    expect(seen.sends).toEqual([])
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.files[LOG_1]).toBeUndefined()
    resume.open()
    await settling
    expect(seen.stats).toEqual([REVIEWER_FILE, REVIEWER_FILE])
    expect(seen.rangeReads.length).toBe(2)
    expect(seen.sleeps).toEqual([1000])
    expect(seen.conversation.failing).toBe('context overflow')
    expect(logOf(seen, LOG_1)).toMatchObject({ error_class: 'invalid_request', error_code: 'autocompact_thrashing' })
    // The entry of the failed review and the one recorded while it waited are back, in order, under the numbers they were recorded with: the worker is idle, so the settle dispatches the failed entry again at once, and the other waits behind it.
    expect(seen.conversation.review).toMatchObject({ number: 2, record: ['[1] USER: first\n\n'] })
    expect(seen.conversation.record.blocks).toEqual(['[2] USER: second\n\n'])
  })

  test('a file that holds no error line at either try gives the three keys null and the engine-error cause, after exactly two tries and one pause', ON, async ($, on) => {
    const seen = await errored($, on, transcriptOf(WORKING, WORKING))
    expect(seen.conversation.failing).toBe('engine error')
    expect(seen.conversation.fault).toEqual(NO_FAULT)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason error, isAborted false', ...NO_ERROR })
    expect(seen.stats).toEqual([REVIEWER_FILE, REVIEWER_FILE])
    expect(seen.rangeReads).toHaveLength(2)
    expect(seen.sleeps).toEqual([1000])
    expect(await stateRow($)).toBe('failing: the review stopped on an engine error, no code')
  })

  // The review's own dispatch time is the line's floor: the engine's clock is the test's.
  const stale = apiErrorLine({ error: 'server_error', at: '2026-12-02T10:00:05.000Z' })
  const fresh = apiErrorLine({ error: 'invalid_request', apiError: 'autocompact_thrashing', at: '2026-12-02T10:00:15.000Z' })
  test('an error line written before the review was dispatched is an earlier failure\'s, not this review\'s: two tries, then no code', ON, async ($, on) => {
    const seen = engine(on)
    seen.clock = Date.parse('2026-12-02T10:00:10.000Z')
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, stale)
    await workerTurn($)
    await turnFailed($, 'ag1')
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.conversation.failing).toBe('engine error')
    expect(seen.stats).toHaveLength(2)
  })

  test('a line written after the dispatch is read though an earlier failure\'s line stands before it', ON, async ($, on) => {
    const seen = engine(on)
    seen.clock = Date.parse('2026-12-02T10:00:10.000Z')
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, stale, WORKING, fresh)
    await workerTurn($)
    await turnFailed($, 'ag1')
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ error_class: 'invalid_request', error_code: 'autocompact_thrashing' })
    expect(seen.stats).toHaveLength(1)
    expect(seen.sleeps).toEqual([])
  })

  test('a transcript that cannot be sized gives the three keys null at once: no read, no pause, and the failure is recorded', ON, async ($, on) => {
    const seen = await errored($, on, undefined)
    expect(seen.conversation.failing).toBe('engine error')
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.stats).toEqual([REVIEWER_FILE])
    expect(seen.rangeReads).toEqual([])
    expect(seen.sleeps).toEqual([])
    expect(debugLines(seen, 'auditor: reviewer transcript size read failed').length).toBe(1)
  })

  test('a transcript that cannot be read gives the three keys null at once: no second try, no pause, and the failure is recorded', ON, async ($, on) => {
    const seen = await errored($, on, transcriptOf(WORKING, THRASH), { readFails: 'subagents' })
    expect(seen.conversation.failing).toBe('engine error')
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.stats).toEqual([REVIEWER_FILE])
    expect(seen.rangeReads).toHaveLength(1)
    expect(seen.sleeps).toEqual([])
    expect(debugLines(seen, 'auditor: reviewer transcript read failed').length).toBe(1)
  })

  test('a size read that never answers is given up at its one-second bound alone: the review stays open until then, and goes on to its failure with the three keys null, with no read and no pause', ON, async ($, on) => {
    const seen = engine(on, { statHangsFrom: 1 })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    // The worker is busy, so the settle dispatches no retry.
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const settling = turnFailed($, 'ag1')
    await drained()
    expect(seen.stats).toHaveLength(1)
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    // The last timer set is the bound of the size read: it alone ends the wait.
    expect(seen.timers.at(-1)?.ms).toBe(1000)
    seen.timers.at(-1)?.fire()
    await settling
    await drained()
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.failing).toBe('engine error')
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.rangeReads).toEqual([])
    expect(seen.sleeps).toEqual([])
    expect(debugLines(seen, 'auditor: reviewer transcript size read failed: Error: no answer within 1000 ms').length).toBe(1)
    seen.transcriptHold.open()
    await drained()
  })

  test('a read that never answers is given up at its one-second bound alone, with no second try and no pause', ON, async ($, on) => {
    const seen = engine(on, { readHangsFrom: 1 })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    // The worker is busy, so the settle dispatches no retry.
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    const settling = turnFailed($, 'ag1')
    await drained()
    expect(seen.rangeReads).toHaveLength(1)
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    expect(seen.timers.at(-1)?.ms).toBe(1000)
    seen.timers.at(-1)?.fire()
    await settling
    await drained()
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.failing).toBe('engine error')
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.stats).toHaveLength(1)
    expect(seen.sleeps).toEqual([])
    expect(debugLines(seen, 'auditor: reviewer transcript read failed: Error: no answer within 1000 ms').length).toBe(1)
    seen.transcriptHold.open()
    await drained()
  })

  test('a conversation with no session transcript path reads nothing and waits nothing: the three keys null and the engine-error cause', ON, async ($, on) => {
    const seen = engine(on)
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop({ stop_hook_active: false, last_assistant_message: 'Done.' })
    expect(seen.conversation.transcript).toBeFalsy()
    await turnFailed($, 'ag1')
    await drained()
    expect(seen.conversation.failing).toBe('engine error')
    expect(seen.conversation.fault).toEqual(NO_FAULT)
    expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
    expect(seen.stats).toEqual([])
    expect(seen.rangeReads).toEqual([])
    expect(seen.sleeps).toEqual([])
  })

  describe('a transcript of 5 MB', () => {
    const SIZE = 5_000_000
    const TAIL = 65_536
    // A file of exactly SIZE bytes whose last TAIL bytes begin inside a line: the first line of that range is a whole API-error line, which a read that took it for a line of its own would find, and `rows` follow it.
    const bigFile = (...rows: string[]): string => {
      const trap = apiErrorLine({ error: 'server_error', at: AFTER_DISPATCH })
      const text = `${[trap, ...rows].join('\n')}\n`
      return `${'x'.repeat(SIZE - TAIL - 4)}JUNK${text}${'p'.repeat(TAIL - text.length - 1)}\n`
    }

    test('is read only in its last 64 KB, by offset and length, and the cut first line of that range is ignored', ON, async ($, on) => {
      const file = bigFile(WORKING)
      expect(sliceBytes(file)).toBe(SIZE)
      const seen = await errored($, on, file)
      expect(logOf(seen, LOG_1)).toMatchObject(NO_ERROR)
      expect(seen.reads).not.toContain(REVIEWER_FILE)
      expect(seen.rangeReads).toEqual([
        { path: REVIEWER_FILE, offset: SIZE - TAIL, length: TAIL },
        { path: REVIEWER_FILE, offset: SIZE - TAIL, length: TAIL },
      ])
    })

    test('gives the error line that follows the cut one', ON, async ($, on) => {
      const seen = await errored($, on, bigFile(WORKING, THRASH))
      expect(logOf(seen, LOG_1)).toMatchObject({ error_class: 'invalid_request', error_code: 'autocompact_thrashing' })
      expect(seen.rangeReads).toEqual([{ path: REVIEWER_FILE, offset: SIZE - TAIL, length: TAIL }])
      expect(seen.sleeps).toEqual([])
    })
  })

  test('a dispatch that cannot be handed to a reviewer, after a failure that read an error, replaces its cause and its reading with its own', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], spawnDeniesFrom: 2 })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    // The worker is busy when the review fails, so the retry waits for its Stop.
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    expect(seen.conversation.fault).toMatchObject({ code: 'autocompact_thrashing' })
    await $.prompt.submit(COMPOSER('go on'))
    await workerTurn($, 'More.')
    await drained()
    expect(seen.conversation.failing).toBe('not dispatched')
    expect(seen.conversation.fault).toBeUndefined()
    expect(await stateRow($)).toBe('failing: a review could not be handed to a reviewer')
  })

  test('a lapse after a failure that read an error replaces its cause and its reading with its own', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await turnFailed($, 'ag1')
    expect(seen.conversation.fault).toMatchObject({ code: 'autocompact_thrashing' })
    await $.prompt.submit(COMPOSER('go on'))
    await workerTurn($, 'More.')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(COMPOSER('and on'))
    await workerTurn($, 'Again.')
    await drained()
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'reviewer did not finish in 10 minutes', ...NO_ERROR })
    expect(seen.conversation.failing).toBe('no finish')
    expect(seen.conversation.fault).toBeUndefined()
    expect(await stateRow($)).toBe('failing: the reviewer did not finish in 10 minutes')
  })

  test('a failed review writes one failure line to the events file, with the reason the log gives', ON, async ($, on) => {
    const seen = await errored($, on, transcriptOf(WORKING, THRASH))
    const failed = eventLines(seen).filter(line => line.event === 'failed')
    expect(failed.map(line => ({ review: line.review, reason: line.reason }))).toEqual([{ review: 1, reason: 'reviewer turn ended with reason error, isAborted false' }])
  })

  test('a reviewer turn the user aborted is an interruption, not a failure: no cause, no reading, no failure counted or logged, its entries back in the record, its reviewer kept with its turn end recorded and its idle reap armed', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
    await drained()
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.conversation.fault).toBeUndefined()
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.record.blocks.join('')).toContain('USER: first')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.reviewer.endedAt).toBeGreaterThan(0)
    expect(seen.conversation.lastLetGo).toBeUndefined()
    expect(seen.stops).toEqual([])
    expect(seen.timers.filter(timer => timer.ms === 5 * 60 * 1000)).toHaveLength(1)
    expect(debugLines(seen, 'review failed')).toEqual([])
    expect(eventLines(seen).filter(line => line.event === 'failed')).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason aborted, isAborted true', ...NO_ERROR })
    expect(seen.stats).toEqual([])
    expect(seen.sleeps).toEqual([])
    expect((await answerOf($))[0]).toBe('auditor on')
    expect(await stateRow($)).toBeUndefined()
  })

  test('an interruption leaves the failure and the reading of an earlier review as they were', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    seen.files[REVIEWER_FILE] = transcriptOf(WORKING, THRASH)
    await workerTurn($)
    await turnFailed($, 'ag1')
    expect(seen.conversation.failing).toBe('context overflow')
    await $.prompt.submit(COMPOSER('go on'))
    await workerTurn($, 'More.')
    await $.turn.complete({ ...TURN_END('ag2', ''), isAborted: true, reason: 'aborted' })
    expect(seen.conversation.failing).toBe('context overflow')
    expect(seen.conversation.fault).toMatchObject({ code: 'autocompact_thrashing' })
  })
})

describe('an open review whose stored reviewer never ends its turn', () => {
  const REASON = 'reviewer did not finish in 10 minutes'
  // Review 1 is dispatched to the spawned reviewer ag1, then ten minutes and a moment pass; a reviewer spawned since is ag2.
  const stuck = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], ...opts })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    seen.clock += TEN_MINUTES + 1
    return seen
  }

  test('is given up at the next worker turn end: its entries go back, the failure has the no-finish cause, the reviewer is stopped and not stored, the log is incomplete with that reason, and the same dispatch retries the entries with a fresh reviewer', ON, async ($, on) => {
    const seen = await stuck($, on)
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: lapsed' })
    expect(seen.conversation.review.record.join('')).toContain('USER: first')
    expect(seen.conversation.failing).toBe('no finish')
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.lastLetGo).toBe('lapsed')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', number: 1, reason: REASON })
    expect(JSON.stringify(seen.logs)).toContain(`review failed: ${REASON}`)
    expect(seen.spawns.length).toBe(2)
  })

  test('a review with no stored reviewer lapses as before: the no-start cause, and nothing is stopped', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    seen.clock += TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    expect(seen.conversation.failing).toBe('no start')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn did not settle in 10 minutes' })
    expect(seen.conversation.lastLetGo).toBeUndefined()
    held.land()
    await stopping
    await drained()
  })

  test('under ten minutes old stays open, and nothing is dispatched', ON, async ($, on) => {
    const seen = await stuck($, on)
    seen.clock -= 100
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.failing).toBeUndefined()
    expect(seen.stops).toEqual([])
    expect(seen.spawns.length).toBe(1)
    expect(seen.sends).toEqual([])
    expect(logOf(seen, LOG_1)).toBeUndefined()
  })

  test('has a late turn end that settles nothing, and a late note send that is refused', ON, async ($, on) => {
    const seen = await stuck($, on)
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    const refused = await noteSent($, 'a.ts:4 swallows it.', 'ag1', 1)
    expect(refused).toMatchObject({ isDelivered: false })
    await turnEnded($, 'ag1', 'Nothing to note.')
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON })
    expect(seen.conversation.failing).toBe('no finish')
    expect(toMain(seen)).toEqual([])
  })

  test('shows its cause in the popup', ON, async ($, on) => {
    otherMods(on)
    await stuck($, on)
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    await drained()
    const drawn = JSON.stringify(await (await mountMode($)).drawn())
    expect(drawn).toContain('failing: the reviewer did not finish in 10 minutes')
  })

  test('is followed by a fresh spawn at the next user-started turn end, whose success clears the failure', ON, async ($, on) => {
    const seen = await stuck($, on)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: lapsed' })
    expect(seen.conversation.failing).toBe('no finish')
    await turnEnded($, 'ag2', 'Nothing to note.')
    expect(seen.conversation.failing).toBeUndefined()
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'complete', brief_to: 'spawn: lapsed' })
  })
})

// What a review's log and the debug log say of a review that lapses: when the lapse was detected and how long the review really ran, the reviewer the state held and its status in the agent list, and the plugin spawns the list shows that the state did not know.
describe('the record of a review that lapses', () => {
  const REASON = 'reviewer did not finish in 10 minutes'
  const NOT_LAPSED = { lapse_detected_at: null, lapse_age_ms: null, lapse_held_id: null, lapse_held_status: null, lapse_unknown_spawns: null, lapse_unknown_spawns_total: null }
  // A reviewer as the agent list shows one this plugin spawned.
  const listedReviewer = (id: string, status = 'running') => ({ id, name: 'auditor-reviewer', type: 'auditor:reviewer', status, description: 'auditor review', spawnedBy: 'auditor' })
  // Review 1 is dispatched to the spawned reviewer ag1, and the clock then stands `age` milliseconds after its dispatch, so the next reading is the lapse decision's, or the Stop's own where a Stop comes first (`STOP_READS`).
  const stuck = async ($: any, on: any, opts: Opts = {}, age = TEN_MINUTES + 1) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], ...opts })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(seen.conversation.review).toMatchObject({ number: 1, briefedId: 'ag1' })
    seen.clock = seen.conversation.review.dispatchedAt + age
    return seen
  }
  // What the list shows until a stop is made, and nothing after it: a stopped reviewer was measured absent from the list.
  const shows = (...entries: ReturnType<typeof listedReviewer>[]): Opts => ({ agentsAfterStops: stops => (stops === 0 ? entries : []) })
  // The worker's next turn, which the user starts: a failure is followed by the next brief only at the end of such a turn.
  const nextTurn = async ($: any) => {
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await drained()
  }

  test('a never-finished lapse logs when it was detected and the age its review really had, and the next review is dispatched at that same reading', ON, async ($, on) => {
    const seen = await stuck($, on, shows(listedReviewer('ag1')), TEN_MINUTES + 1 - STOP_READS)
    await nextTurn($)
    await turnEnded($, 'ag2', 'Nothing to note.')
    const lapsed = logOf(seen, LOG_1)
    expect(lapsed).toMatchObject({ status: 'incomplete', number: 1, reason: REASON, lapse_age_ms: 600_001, lapse_held_id: 'ag1' })
    expect(lapsed.lapse_detected_at).toBe(logOf(seen, LOG_2).dispatched_at)
    expect(lapsed.lapse_detected_at - lapsed.dispatched_at).toBe(600_001)
  })

  for (const status of ['running', 'idle'] as const) {
    test(`a never-finished lapse whose reviewer the list shows ${status} logs that reviewer as its held one, with that status`, ON, async ($, on) => {
      const seen = await stuck($, on, shows(listedReviewer('ag1', status)))
      await nextTurn($)
      expect(logOf(seen, LOG_1)).toMatchObject({ lapse_held_id: 'ag1', lapse_held_status: status })
    })
  }

  test('a never-finished lapse whose reviewer the list does not show logs that reviewer as held, and its status as absent', ON, async ($, on) => {
    const seen = await stuck($, on, shows(listedReviewer('ag7')))
    await nextTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ lapse_held_id: 'ag1', lapse_held_status: 'absent' })
  })

  test('a never-started lapse holds no reviewer, so it logs no held id and no status, and still logs its age and the plugin spawns the list shows', ON, async ($, on) => {
    const held = heldSpawn()
    // The spawn is still in flight, so the state does not know the id the list shows for it.
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'], agents: [listedReviewer('ag1', 'idle')] })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    seen.clock = seen.conversation.review.dispatchedAt + TEN_MINUTES + 1 - STOP_READS
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    const lapsed = logOf(seen, LOG_1)
    expect(lapsed).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn did not settle in 10 minutes', lapse_age_ms: 600_001, lapse_held_id: null, lapse_held_status: null, lapse_unknown_spawns_total: 1 })
    expect(lapsed.lapse_unknown_spawns).toEqual([{ agent_id: 'ag1', status: 'idle' }])
    expect(lapsed.lapse_detected_at - lapsed.dispatched_at).toBe(600_001)
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no start', seconds: 600, unknown: 1 })])
    held.land()
    await stopping
    await drained()
  })

  test('a lapse whose list names four plugin spawns the state does not know logs three of them and a total of four, and never a former reviewer, the held one or the worker\'s own agents', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1', 'agOld'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false, briefTo: 'stored', briefedId: 'ag1' } },
      agents: [
        listedReviewer('agOld', 'idle'),
        listedReviewer('ag1'),
        { id: 'sub1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'running', description: 'd' },
        listedReviewer('agA', 'idle'),
        listedReviewer('agB'),
        { id: 'sub2', type: 'general-purpose', status: 'idle', description: 'd', spawnedBy: 'cachier' },
        listedReviewer('agC', 'waiting'),
        listedReviewer('agD', 'killed'),
      ],
    })
    seen.clock = 1 + TEN_MINUTES + 1
    await $.prompt.submit(HELPER)
    await $.classic.Stop(stop)
    const lapsed = logOf(seen, LOG_1)
    expect(lapsed).toMatchObject({ status: 'incomplete', lapse_held_id: 'ag1', lapse_held_status: 'running', lapse_unknown_spawns_total: 4 })
    expect(lapsed.lapse_unknown_spawns).toEqual([{ agent_id: 'agA', status: 'idle' }, { agent_id: 'agB', status: 'running' }, { agent_id: 'agC', status: 'waiting' }])
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no finish', seconds: 600, held: 'ag1, status running', briefed: 'ag1', unknown: 4 })])
  })

  test('a lapse whose list read rejects logs the reviewer\'s status as unread and no spawns, writes one line for the failed read, and goes on: the reviewer is stopped, its entries go back, the cause is set and the next brief goes out', ON, async ($, on) => {
    const seen = await stuck($, on, { listFailsWhen: c => c?.failing === 'no finish' })
    await nextTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON, lapse_held_id: 'ag1', lapse_held_status: 'unread', lapse_unknown_spawns: null, lapse_unknown_spawns_total: null })
    expect(debugLines(seen, 'agent list read at a lapse failed')).toHaveLength(1)
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no finish', seconds: 600, held: 'ag1, status unread', briefed: 'ag1', unknown: 'unread' })])
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.failing).toBe('no finish')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(seen.conversation.review.record.join('')).toContain('USER: first')
    expect(seen.spawns.length).toBe(2)
  })

  test('a lapse whose list read never answers holds its dispatch for the one-second bound and no longer, logs the status as unread with one line for the late read, and goes on: the reviewer is stopped, then the next brief goes out', ON, async ($, on) => {
    const answer = gate()
    const reached = gate()
    const seen = await stuck($, on, { listHoldWhen: { when: c => c?.failing === 'no finish', until: answer.until, reached: reached.open } })
    await $.prompt.submit(COMPOSER('second'))
    const dispatching = $.classic.Stop(stop)
    await reached.until
    await drained()
    // The review is given up in the state, and the dispatch waits at the read: nothing is logged, stopped or briefed, and the wait is the one-second bound.
    expect(seen.conversation.failing).toBe('no finish')
    expect(logOf(seen, LOG_1)).toBeUndefined()
    expect(seen.stops).toEqual([])
    expect(seen.spawns.length).toBe(1)
    expect(seen.timers.at(-1)?.ms).toBe(1000)
    seen.timers.at(-1)?.fire()
    await dispatching
    await drained()
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON, lapse_held_id: 'ag1', lapse_held_status: 'unread', lapse_unknown_spawns: null, lapse_unknown_spawns_total: null })
    expect(debugLines(seen, 'agent list read at a lapse failed: Error: no answer within 1000 ms')).toHaveLength(1)
    expect(debugLines(seen, 'agent list read at a lapse')).toHaveLength(1)
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(seen.spawns.length).toBe(2)
    // Its answer, when it comes, changes nothing.
    answer.open()
    await drained()
    expect(debugLines(seen, 'agent list read at a lapse')).toHaveLength(1)
    expect(seen.stops.length).toBe(1)
  })

  test('a lapse whose list holds an entry its facts cannot be read from still logs the review as failed, with the age and the held reviewer and the list unread, stops the reviewer and dispatches the next brief, and writes one line for the record that failed', ON, async ($, on) => {
    const seen = await stuck($, on, { listAnswerWhen: { when: c => c?.failing === 'no finish', agents: [null, listedReviewer('ag9')] } }, TEN_MINUTES + 1 - STOP_READS)
    await nextTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON, lapse_age_ms: 600_001, lapse_held_id: 'ag1', lapse_held_status: 'unread', lapse_unknown_spawns: null, lapse_unknown_spawns_total: null })
    expect(logOf(seen, LOG_1).lapse_detected_at).toBe(seen.conversation.review.dispatchedAt)
    expect(debugLines(seen, 'lapse record failed')).toHaveLength(1)
    expect(debugLines(seen, 'lapse record failed')[0]).toContain('TypeError')
    expect(debugLines(seen, 'review failed')).toEqual(['auditor: review failed: reviewer did not finish in 10 minutes'])
    expect(lapseLines(seen)).toEqual([])
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.failing).toBe('no finish')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(seen.conversation.review.record.join('')).toContain('USER: first')
    expect(seen.spawns.length).toBe(2)
  })

  test('a lapse whose debug line cannot be built (a stored count of another shape) still logs the review with its whole record, stops the reviewer and dispatches the next brief, and writes one line for the record that failed', ON, async ($, on) => {
    const seen = engine(on, {
      reviewerIds: ['ag2'],
      ...shows(listedReviewer('ag1', 'idle'), listedReviewer('ag9')),
      stateSeed: { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'], review: { number: 1, record: ['USER: x'], dispatchedAt: 1, nothingWakes: false, briefTo: 'stored', briefedId: 'ag1', unmatched: { former: 1, letGo: 0, last: null } } },
    })
    seen.clock = 1 + TEN_MINUTES + 1 - STOP_READS
    await nextTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: REASON, lapse_age_ms: 600_001, lapse_held_id: 'ag1', lapse_held_status: 'idle', lapse_unknown_spawns_total: 1 })
    expect(logOf(seen, LOG_1).lapse_unknown_spawns).toEqual([{ agent_id: 'ag9', status: 'running' }])
    expect(debugLines(seen, 'lapse record failed')).toHaveLength(1)
    expect(debugLines(seen, 'lapse record failed')[0]).toContain('TypeError')
    expect(debugLines(seen, 'review failed')).toEqual(['auditor: review failed: reviewer did not finish in 10 minutes'])
    expect(lapseLines(seen)).toEqual([])
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(seen.conversation.failing).toBe('no finish')
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    expect(seen.spawns.length).toBe(1)
  })

  test('the lapsed reviewer\'s stop is issued after the log entry is written and before the next brief goes out', ON, async ($, on) => {
    const seen = await stuck($, on)
    await nextTurn($)
    // Only the first review's spawn had been made, and only the lapse's log file had been written, when the stop was made.
    expect(seen.stops).toEqual([{ task_id: 'ag1', spawns: 1 }])
    expect(seen.stopWrites).toEqual([1])
    expect(seen.spawns.length).toBe(2)
  })

  test('each lapse writes one debug line with its review, cause, age in seconds, held reviewer and its status, counts, last counted agent, briefed reviewer and unknown plugin spawns, beside the failure line, which is as it was', ON, async ($, on) => {
    const seen = await stuck($, on, shows(listedReviewer('ag1', 'idle'), listedReviewer('ag9'), listedReviewer('ag8', 'idle')))
    await nextTurn($)
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no finish', seconds: 600, held: 'ag1, status idle', briefed: 'ag1', unknown: 2 })])
    expect(debugLines(seen, 'review failed')).toEqual(['auditor: review failed: reviewer did not finish in 10 minutes'])
  })

  test('a completed review, and one the auditor was switched off on, log all six lapse keys null', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await workerTurn($, 'Second.')
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', ...NOT_LAPSED })
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'the auditor was switched off', ...NOT_LAPSED })
  })

  test('a review whose spawn the engine refused logs all six lapse keys null', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', ...NOT_LAPSED })
  })

  test('with the log option off a lapse writes no log file and still writes its debug line', async ($, on) => {
    const seen = await stuck($, on)
    await nextTurn($)
    expect(seen.writes).toEqual([])
    expect(lapseLines(seen)).toEqual([lapseLine({ review: 1, cause: 'no finish', seconds: 600, held: 'ag1, status absent', briefed: 'ag1', unknown: 0 })])
  })

  test('a dispatch that lapses a never-started review reads the agent list once more, and one that lapses nothing reads it no more', ON, async ($, on) => {
    const held = heldSpawn()
    // A failure already stands, so the lapse's is its second, and the wait that follows holds the dispatch.
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'], stateSeed: { failing: 'engine error', failures: 1, failingSince: 1, failedAt: 1 } })
    await $.prompt.submit(COMPOSER('fix'))
    const stopping = $.classic.Stop(stop)
    await held.reached
    const dispatchedAt = seen.conversation.review.dispatchedAt
    await mainTurnEnd($)
    // A turn the user did not start: no brief follows the lapse, so the dispatch's reads are the whole difference, and the worker's own turn end reads no list of its own.
    await $.prompt.submit(HELPER)
    seen.clock = dispatchedAt + TEN_MINUTES
    const before = seen.listCalls
    await mainTurnEnd($)
    expect(seen.conversation.review).toMatchObject({ number: 1 })
    expect(seen.listCalls).toBe(before)
    seen.clock = dispatchedAt + TEN_MINUTES + 1
    await mainTurnEnd($)
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.listCalls).toBe(before + 1)
    held.land()
    await stopping
    await drained()
  })

  test('a dispatch that lapses a never-finished review reads the agent list once before it stops the reviewer', ON, async ($, on) => {
    let reads = 0
    // A read made before any stop is the lapse's: the stop's own check reads after the stop.
    const seen = await stuck($, on, {
      agentsAfterStops: stops => {
        if (stops === 0) reads++
        return []
      },
    })
    await $.prompt.submit(HELPER)
    reads = 0
    await mainTurnEnd($)
    await drained()
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag1'])
    expect(reads).toBe(1)
  })
})

describe('the events file', () => {
  // The file's lines, each parsed: a line that does not parse fails the test. None where no file was written.
  const eventsOf = (seen: { files: Record<string, string> }): any[] => {
    const text = seen.files[EVENTS]
    if (text === undefined) return []
    expect(text.endsWith('\n')).toBe(true)
    return text.split('\n').slice(0, -1).map(line => JSON.parse(line))
  }
  const bytesOf = (text: string): number => new TextEncoder().encode(text).length
  const CAP = 256 * 1024
  // The user's Esc on a turn the worker had started.
  const aborted = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as any)
  const ONE_ENTRY = { record: { blocks: ['[1] USER: fix the parser\n\n'] } }
  const REVIEW_LAPSED = 'reviewer did not finish in 10 minutes'

  // Each condition that holds the gate, staged so that the last attempt meets it, with the verdict that names it.
  const HELD: readonly { reason: string; verdict: object; stage: ($: any, on: any) => Promise<ReturnType<typeof engine>> }[] = [
    {
      reason: 'the auditor being off',
      verdict: { kind: 'off' },
      stage: async ($, on) => {
        const seen = engine(on)
        await $.prompt.submit(COMPOSER('fix'))
        await $.command.run({ command: 'auditor', args: 'off' } as any)
        await $.classic.Stop(stop)
        return seen
      },
    },
    {
      reason: 'a review being open',
      verdict: { kind: 'review open', number: 1 },
      stage: async ($, on) => {
        const seen = engine(on)
        await workerTurn($)
        await workerTurn($, 'Second.')
        return seen
      },
    },
    {
      reason: 'nothing being recorded',
      verdict: { kind: 'nothing recorded' },
      stage: async ($, on) => {
        const seen = engine(on)
        await $.classic.Stop(stop)
        return seen
      },
    },
    {
      reason: 'the interrupt mark, at a turn end that has no Stop',
      verdict: { kind: 'interrupt mark' },
      stage: async ($, on) => {
        const seen = engine(on)
        await $.prompt.submit(COMPOSER('first'))
        await step($, 'working')
        await aborted($)
        return seen
      },
    },
    {
      reason: 'held notes',
      verdict: { kind: 'held notes', count: 2 },
      stage: async ($, on) => {
        const seen = engine(on, { stateSeed: { ...ONE_ENTRY, pendingNotes: [{ number: 1, text: 'a' }, { number: 2, text: 'b' }] } })
        await $.classic.Stop(stop)
        return seen
      },
    },
    {
      reason: 'a failed review waiting out its backoff, with the time of its next try',
      verdict: { kind: 'backoff', next: 1_000 + 10 * 60_000 },
      stage: async ($, on) => {
        const seen = engine(on, { stateSeed: { ...ONE_ENTRY, dispatches: 2, failing: 'engine error', failures: 2, failingSince: 1_000, failedAt: 1_000 } })
        await $.classic.Stop(stop)
        return seen
      },
    },
    {
      reason: 'a failed review that waits for the user\'s own prompt or the toggle',
      verdict: { kind: 'stuck' },
      stage: async ($, on) => {
        const seen = engine(on, { stateSeed: { ...ONE_ENTRY, dispatches: 1, failing: 'stuck', failures: 1, failingSince: 1_000, failedAt: 1_000 } })
        await $.classic.Stop(stop)
        return seen
      },
    },
  ]

  test('an attempt that dispatches appends a line with the time, the dispatch count it judged, the verdict and the number of the review it dispatched', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(eventsOf(seen)).toEqual([{ at: seen.conversation.review.dispatchedAt, event: 'attempt', dispatches: 0, verdict: { kind: 'dispatch' }, review: 1, attempts: 0 }])
  })

  test('the file is events.jsonl in the log directory of the session the dispatch read', ON, async ($, on) => {
    const seen = engine(on)
    seen.session = 'ae9e0eed'
    await workerTurn($)
    expect(Object.keys(seen.files).filter(isEvents)).toEqual(['/home/test/.claude/auditor/ae9e0eed/events.jsonl'])
  })

  for (const { reason, verdict, stage } of HELD) {
    test(`an attempt held by ${reason} appends a line naming it, with no review number`, ON, async ($, on) => {
      const seen = await stage($, on)
      expect(eventsOf(seen).at(-1)).toMatchObject({ event: 'attempt', verdict, review: null, attempts: 0 })
    })
  }

  test('a following attempt with the same verdict appends nothing, and the next changed line counts the attempts in between', ON, async ($, on) => {
    const seen = engine(on)
    await $.classic.Stop(stop)
    await $.classic.Stop(stop)
    await $.classic.Stop(stop)
    expect(eventsOf(seen)).toHaveLength(1)
    expect(eventsOf(seen)[0]).toMatchObject({ event: 'attempt', verdict: { kind: 'nothing recorded' }, attempts: 0 })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(eventsOf(seen)).toHaveLength(2)
    expect(eventsOf(seen)[1]).toMatchObject({ event: 'attempt', verdict: { kind: 'dispatch' }, review: 1, attempts: 2 })
  })

  test('a Stop and the turn end of one held turn together append at most one line, and the turn end is counted as an attempt', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    expect(eventsOf(seen)).toHaveLength(1)
    await step($, 'working')
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    expect(eventsOf(seen)).toHaveLength(2)
    expect(eventsOf(seen)[1]).toMatchObject({ event: 'attempt', dispatches: 1, verdict: { kind: 'review open', number: 1 }, review: null, attempts: 0 })
    // The review settles with an entry waiting, so the settle's own dispatch is the next attempt: it counts the turn end's.
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    expect(eventsOf(seen)).toHaveLength(3)
    expect(eventsOf(seen)[2]).toMatchObject({ event: 'attempt', dispatches: 1, verdict: { kind: 'dispatch' }, review: 2, attempts: 1 })
  })

  test('a worker turn end with no Stop dispatches, and appends its line', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    await mainTurnEnd($)
    expect(eventsOf(seen)).toHaveLength(1)
    expect(eventsOf(seen)[0]).toMatchObject({ event: 'attempt', verdict: { kind: 'dispatch' }, review: 1 })
  })

  test('a review that fails appends a line with its reason, and the attempt after it: the retry of a first failure, and for a second the backoff that now holds the gate, which a later attempt finding it again appends nothing for', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnFailed($, 'ag1')
    expect(eventsOf(seen)).toHaveLength(3)
    expect(eventsOf(seen)[1]).toEqual({ at: expect.any(Number), event: 'failed', review: 1, reason: 'reviewer turn ended with reason error, isAborted false' })
    expect(eventsOf(seen)[2]).toMatchObject({ event: 'attempt', dispatches: 1, verdict: { kind: 'dispatch' }, review: 2, attempts: 0 })
    await turnFailed($, 'ag1')
    expect(eventsOf(seen)).toHaveLength(5)
    expect(eventsOf(seen)[3]).toMatchObject({ event: 'failed', review: 2 })
    expect(eventsOf(seen)[4]).toMatchObject({ event: 'attempt', dispatches: 2, verdict: { kind: 'backoff', next: seen.conversation.failedAt + 10 * 60_000 }, review: null, attempts: 0 })
    await workerTurn($, 'More.')
    expect(eventsOf(seen)).toHaveLength(5)
  })

  test('a review that ends with an empty answer appends a line with that reason', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await turnEnded($, 'ag1', '')
    expect(eventsOf(seen).find(line => line.event === 'failed')).toMatchObject({ review: 1, reason: 'reviewer ended its turn with an empty answer' })
  })

  test('a review given up at a dispatch appends a line with its reason, ahead of the attempt that goes on to dispatch the next', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await mainTurnEnd($)
    seen.clock = seen.conversation.review.dispatchedAt + TEN_MINUTES + 1
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await drained()
    const lines = eventsOf(seen)
    expect(lines.map(line => line.event)).toEqual(['attempt', 'attempt', 'failed', 'attempt'])
    expect(lines[2]).toMatchObject({ event: 'failed', review: 1, reason: REVIEW_LAPSED })
    expect(lines[3]).toMatchObject({ dispatches: 1, verdict: { kind: 'dispatch' }, review: 2 })
    expect(lines[2].at).toBe(lines[3].at)
    expect(lines[3].at).toBe(seen.conversation.review.dispatchedAt)
  })

  test('a dispatch that throws appends a line with the error message as the failed review\'s reason, and the turn end goes on', ON, async ($, on) => {
    const seen = engine(on, { spawn: { deny: 'no' } })
    await workerTurn($)
    await mainTurnEnd($)
    expect(eventsOf(seen)[0]).toMatchObject({ event: 'attempt', verdict: { kind: 'dispatch' }, review: 1 })
    expect(eventsOf(seen)[1]).toMatchObject({ event: 'failed', review: 1, reason: 'reviewer spawn refused: no' })
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    // The turn end's retry failed too: the run's second failure tells the user, once.
    expect(seen.toasts).toHaveLength(1)
    expect(seen.toasts[0]).toMatch(/^auditor: reviews failing since \d\d:\d\d: a review could not be handed to a reviewer\. Next try \d\d:\d\d, or at your next prompt\.$/)
  })

  test('an error message of 1,000 characters is kept as its first 300, with the cut counted', ON, async ($, on) => {
    const prefix = 'reviewer spawn refused: '
    const seen = engine(on, { spawn: { deny: 'z'.repeat(1000 - prefix.length) } })
    await workerTurn($)
    expect(eventsOf(seen).at(-1)).toMatchObject({ event: 'failed', review: 1, reason: `${prefix}${'z'.repeat(300 - prefix.length)} …+700 characters` })
  })

  // What a call a test makes fail reads as, since the engine skips a hook that throws and answers that nothing implements the call.
  const NO_CLOCK = 'no implementation for clock.now'

  test('a Stop whose dispatch throws on its clock read appends a line with the error message and no time, and the Stop goes on', ON, async ($, on) => {
    const seen = engine(on, { clockFails: true })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    expect(eventsOf(seen)).toEqual([{ at: null, event: 'error', message: NO_CLOCK }])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    expect(seen.spawns.length).toBe(0)
  })

  test('a turn end whose dispatch throws appends the same line, and the turn end goes on', ON, async ($, on) => {
    const seen = engine(on, { clockFails: true })
    await $.prompt.submit(COMPOSER('first'))
    await step($, 'working')
    await mainTurnEnd($)
    expect(eventsOf(seen)).toEqual([{ at: null, event: 'error', message: NO_CLOCK }])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
  })

  test('a dispatch that throws after the clock was read appends a line with the time of that reading', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('first'))
    // The Stop's own state change is the next write, and the dispatch's the one after it.
    seen.stateWritesFailAt = seen.stateWriteAttempts + 2
    await $.classic.Stop(stop)
    expect(eventsOf(seen)).toEqual([{ at: expect.any(Number), event: 'error', message: expect.stringContaining('state write unavailable') }])
    expect(JSON.stringify(seen.logs)).toContain('review dispatch failed')
    expect(seen.spawns.length).toBe(0)
  })

  test('with the log option off no events file is written, none is read, and the conversation keeps no verdict', async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await mainTurnEnd($)
    await turnFailed($, 'ag1')
    await workerTurn($, 'More.')
    expect(seen.writes).toEqual([])
    expect(seen.reads).toEqual([])
    expect(seen.conversation.lastVerdict).toBeUndefined()
    expect(seen.conversation.attempts).toBe(0)
  })

  test('the line holds no text of the record, whatever the record or the worker\'s last message held', ON, async ($, on) => {
    const seen = engine(on)
    await $.prompt.submit(COMPOSER('my password is hunter2'))
    await step($, 'the key is sk-ant-api03-SECRET')
    await $.classic.Stop({ ...stop, last_assistant_message: 'token ghp_SECRET' })
    await mainTurnEnd($)
    await turnFailed($, 'ag1')
    const text = seen.files[EVENTS] ?? ''
    expect(eventsOf(seen).length).toBeGreaterThan(2)
    for (const secret of ['hunter2', 'SECRET', 'sk-ant', 'ghp_', 'password']) expect(text).not.toContain(secret)
  })

  test('a restart that empties the conversation appends to the file the earlier run wrote, which it leaves as it was', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    const earlier = seen.files[EVENTS] ?? ''
    emptyConversation(seen)
    await $.classic.Stop(stop)
    expect((seen.files[EVENTS] ?? '').startsWith(earlier)).toBe(true)
    expect(eventsOf(seen)).toHaveLength(2)
    expect(eventsOf(seen)[1]).toMatchObject({ dispatches: 0, verdict: { kind: 'nothing recorded' }, attempts: 0 })
  })

  describe('its size', () => {
    const OLD_LINE = (i: number, message = `earlier line ${i} ${'x'.repeat(80)}`): string => `${JSON.stringify({ at: i, event: 'error', message })}\n`
    const OLD = (count: number, message?: (i: number) => string): string => Array.from({ length: count }, (_, i) => OLD_LINE(i, message?.(i))).join('')
    // A line of `bytes` bytes, whose time is 1000 + i.
    const sized = (i: number, bytes: number): string => {
      const bare = `${JSON.stringify({ at: 1000 + i, event: 'error', message: '' })}\n`
      return `${JSON.stringify({ at: 1000 + i, event: 'error', message: 'x'.repeat(bytes - bytesOf(bare)) })}\n`
    }
    const ats = (lines: any[]): number[] => lines.filter(line => line.event === 'error').map(line => line.at)

    test('a file past 256 KB keeps its newest lines, each whole and parseable, and is under the cap after the next append', ON, async ($, on) => {
      const seen = engine(on)
      seen.files[EVENTS] = OLD(3000)
      expect(bytesOf(seen.files[EVENTS] ?? '')).toBeGreaterThan(CAP)
      await $.classic.Stop(stop)
      const text = seen.files[EVENTS] ?? ''
      const lines = eventsOf(seen)
      const kept = ats(lines)
      expect(lines.at(-1)).toMatchObject({ event: 'attempt', verdict: { kind: 'nothing recorded' } })
      expect(kept.length).toBe(lines.length - 1)
      expect(kept.length).toBeGreaterThan(0)
      expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => 3000 - kept.length + i))
      expect(bytesOf(text)).toBeLessThan(CAP)
      // The newer half of the file, less the line the cut fell in, and the new line.
      expect(bytesOf(text)).toBeLessThanOrEqual(CAP / 2 + 300)
      expect(bytesOf(text)).toBeGreaterThan(CAP / 2 - 300)
    })

    test('a file whose cut falls inside a multi-byte character keeps whole lines and no replacement character', ON, async ($, on) => {
      const seen = engine(on)
      seen.files[EVENTS] = OLD(2500, i => `${i} ${'é€😀'.repeat(7 + (i % 5))}`)
      expect(bytesOf(seen.files[EVENTS] ?? '')).toBeGreaterThan(CAP)
      await $.classic.Stop(stop)
      const text = seen.files[EVENTS] ?? ''
      expect(eventsOf(seen).length).toBeGreaterThan(1)
      expect(text).not.toContain('�')
      expect(bytesOf(text)).toBeLessThan(CAP)
    })

    test('a file whose cut falls exactly on the start of a line keeps that line', ON, async ($, on) => {
      const seen = engine(on)
      // 2,100 lines of 128 bytes: the newer half, 131,072 bytes, is exactly the last 1,024 of them.
      seen.files[EVENTS] = Array.from({ length: 2100 }, (_, i) => sized(i, 128)).join('')
      await $.classic.Stop(stop)
      const kept = ats(eventsOf(seen))
      expect(kept).toHaveLength(1024)
      expect(kept[0]).toBe(1000 + 2100 - 1024)
    })

    test('a file the next append leaves within the cap keeps every line', ON, async ($, on) => {
      const seen = engine(on)
      const earlier = OLD(1000)
      seen.files[EVENTS] = earlier
      expect(bytesOf(earlier)).toBeLessThan(CAP)
      await $.classic.Stop(stop)
      expect((seen.files[EVENTS] ?? '').startsWith(earlier)).toBe(true)
      expect(eventsOf(seen)).toHaveLength(1001)
    })
  })

  describe('a failing append', () => {
    test('does not stop a dispatch or a settle, and is recorded as a failed call is', ON, async ($, on) => {
      const seen = engine(on, { writeFails: EVENTS })
      await workerTurn($)
      await workerTurn($, 'Second.')
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(seen.spawns.length).toBe(1)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', number: 1 })
      expect(seen.sends.map(s => s.to)).toEqual(['ag1'])
      expect(seen.conversation.review).toMatchObject({ number: 2 })
      expect(seen.files[EVENTS]).toBeUndefined()
      expect(seen.toasts).toEqual([])
      // The three attempts that wrote a line: the dispatch, the held Stop, and the settle's dispatch.
      expect(debugLines(seen, 'auditor: events log write failed')).toHaveLength(3)
      expect(debugLines(seen, 'auditor: events log write failed')[0]).toContain('no implementation for fs.write')
    })

    test('does not stop a failed review from failing the reviewer, or from being logged', ON, async ($, on) => {
      const seen = engine(on, { writeFails: EVENTS })
      await workerTurn($)
      await turnFailed($, 'ag1')
      expect(seen.conversation.failing).toBe('engine error')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer turn ended with reason error, isAborted false' })
      // The dispatch, the failure, and the retry the settle dispatches.
      expect(debugLines(seen, 'auditor: events log write failed')).toHaveLength(3)
    })

    for (const [what, opts] of [['existence check', { existsFails: EVENTS }], ['read', { readFails: EVENTS }]] as const) {
      test(`a ${what} that fails leaves the file as it was, and is recorded`, ON, async ($, on) => {
        const seen = engine(on, opts)
        const earlier = `${JSON.stringify({ at: 1, event: 'error', message: 'earlier' })}\n`
        seen.files[EVENTS] = earlier
        await workerTurn($)
        expect(seen.files[EVENTS]).toBe(earlier)
        expect(debugLines(seen, `auditor: events log ${what} failed`)).toHaveLength(1)
        expect(seen.spawns.length).toBe(1)
      })
    }

    test('a write that does not answer within a second is given up and recorded, and the dispatch goes on', ON, async ($, on) => {
      const held = gate()
      const reached = gate()
      const seen = engine(on, { hold: { path: EVENTS, until: held.until, reached: reached.open } })
      await $.prompt.submit(COMPOSER('first'))
      const stopping = $.classic.Stop(stop)
      await reached.until
      await drained()
      expect(seen.spawns.length).toBe(0)
      for (const bound of seen.timers.filter(timer => timer.ms === 1000)) bound.fire()
      await stopping
      expect(seen.spawns.length).toBe(1)
      expect(debugLines(seen, 'auditor: events log write failed: Error: no answer within 1000 ms')).toHaveLength(1)
      held.open()
      await drained()
    })
  })

  test('two appends at once both land, in the order they were asked for', ON, async ($, on) => {
    const held = gate()
    const reached = gate()
    const seen = engine(on, { hold: { path: EVENTS, until: held.until, reached: reached.open } })
    // The first Stop meets nothing recorded, and its line waits at the write.
    const first = $.classic.Stop(stop)
    await reached.until
    await $.prompt.submit(COMPOSER('first'))
    // The second Stop dispatches, and its line asks to be appended meanwhile.
    const second = $.classic.Stop(stop)
    await drained()
    expect(seen.files[EVENTS]).toBeUndefined()
    held.open()
    await Promise.all([first, second])
    expect(eventsOf(seen).map(line => line.verdict.kind)).toEqual(['nothing recorded', 'dispatch'])
  })
})

describe('an idle reviewer', () => {
  const CACHE_LIFE = 5 * 60 * 1000
  const STOPPED_TEAMMATE = 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.'
  const NOTE_1 = 'a.ts:4 swallows it.'
  // The reap timers the plugin has set: those counting the cache's life (the ledger's own one-second bound and the 90-second bound on a stop or a sweep are other waits).
  const reaps = (seen: any) => seen.timers.filter((t: any) => t.ms > 1000 && t.ms !== 90_000)
  const stopped = (seen: any): string[] => seen.stops.map((s: any) => s.task_id)
  // Review 1 is dispatched at the worker's Stop and settles with a note, which the memory then holds.
  const noted = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], ...opts })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', NOTE_1)
    await drained()
    return seen
  }
  // The worker's next turn: a prompt and its Stop, which dispatches review 2.
  const nextTurn = async ($: any, prompt = 'second') => {
    await $.prompt.submit(COMPOSER(prompt))
    await $.classic.Stop(stop)
    await drained()
  }

  test('after a complete review it is let go once the cache life has passed: stopped, not stored, and the next dispatch spawns a reviewer whose brief carries the memory', ON, async ($, on) => {
    const seen = await noted($, on)
    expect(reaps(seen).length).toBe(1)
    expect(stopped(seen)).toEqual([])
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.lastLetGo).toBe('reaped idle')
    await mainTurnEnd($)
    await nextTurn($)
    expect(seen.sends).toEqual([])
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain(NOTE_1)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: reaped idle' })
    expect(stopped(seen)).toEqual(['ag1'])
  })

  test('after a review given back because the session was stopped it is let go once the cache life has passed, and the old timer, from before the give-back, changes nothing', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await workerTurn($)
    await turnEnded($, 'ag1', NOTE_1)
    await $.prompt.submit(COMPOSER('more'))
    await $.classic.Stop(stop)
    await drained()
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped' })
    expect(reaps(seen).length).toBe(2)
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    reaps(seen)[1].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.lastLetGo).toBe('reaped idle')
    await $.prompt.submit(COMPOSER('again'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.spawns.length).toBe(2)
    expect(seen.spawns[1].prompt).toContain(NOTE_1)
    expect(seen.conversation.review).toMatchObject({ number: 3, briefTo: 'spawn: reaped idle' })
  })

  test('a given-back review times the reviewer from its latest turn end: the cache life less the time since', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await workerTurn($)
    await turnEnded($, 'ag1', NOTE_1)
    await drained()
    expect(reaps(seen)[0].ms).toBe(CACHE_LIFE)
    seen.clock += 60_000
    await $.prompt.submit(COMPOSER('more'))
    await $.classic.Stop(stop)
    await drained()
    expect(reaps(seen).length).toBe(2)
    expect(reaps(seen)[1].ms).toBeGreaterThan(CACHE_LIFE - 60_100)
    expect(reaps(seen)[1].ms).toBeLessThanOrEqual(CACHE_LIFE - 60_000)
  })

  test('a given-back review whose reviewer\'s cache has already expired fires its timer at once', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE })
    await workerTurn($)
    await turnEnded($, 'ag1', NOTE_1)
    await drained()
    seen.clock += CACHE_LIFE + 1
    await $.prompt.submit(COMPOSER('more'))
    await $.classic.Stop(stop)
    await drained()
    expect(reaps(seen).length).toBe(1)
    expect(seen.timers.filter((t: any) => t.ms !== 1000 && t.ms !== 90_000).at(-1)?.ms).toBe(0)
  })

  test('a given-back review whose reviewer has had no turn end is timed from the give-back: the whole cache life', ON, async ($, on) => {
    const seen = engine(on, { sendFails: 'ag1', refusal: STOPPED_TEAMMATE, stateSeed: { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] } })
    seen.clock += CACHE_LIFE
    await workerTurn($)
    await drained()
    expect(logOf(seen, `${DIR}/0002.json`)).toMatchObject({ reason: 'given back: the session was stopped' })
    expect(reaps(seen).map((t: any) => t.ms)).toEqual([CACHE_LIFE])
  })

  test('after a reviewer turn that ended aborted it is let go once the cache life has passed, and the next user-started dispatch spawns', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
    await drained()
    expect(reaps(seen).length).toBe(1)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.failing).toBeUndefined()
    await mainTurnEnd($)
    await nextTurn($)
    expect(seen.spawns.length).toBe(2)
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: reaped idle' })
  })

  test('a reviewer let go for another reason starts no timer', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnFailed($, 'ag1')
    await drained()
    expect(seen.conversation.lastLetGo).toBe('failed review')
    expect(reaps(seen)).toEqual([])
  })

  test('a dispatch before the cache life sends to the stored reviewer, and the timer\'s later fire changes nothing: while that review is open and after it settles', ON, async ($, on) => {
    const seen = await noted($, on)
    await mainTurnEnd($)
    await nextTurn($)
    expect(seen.sends.map((s: any) => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(1)
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'stored' })
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.review).toMatchObject({ number: 2 })
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(reaps(seen).length).toBe(2)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
  })

  test('a timer from before a dispatch changes nothing once that review has settled, and the timer started at its settle lets the reviewer go', ON, async ($, on) => {
    const seen = await noted($, on)
    await mainTurnEnd($)
    await nextTurn($)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    reaps(seen)[1].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
  })

  test('a fire after a /clear changes nothing more: the reviewer was let go and stopped once, by the session end', ON, async ($, on) => {
    const seen = await noted($, on)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.lastLetGo).toBe('session end')
  })

  test('a fire after a switch off and on changes nothing more', ON, async ($, on) => {
    const seen = await noted($, on)
    await $.command.run({ command: 'auditor', args: 'off' } as any)
    await $.command.run({ command: 'auditor', args: 'on' } as any)
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.lastLetGo).toBe('switch off')
  })

  test('a fire after a rotation changes nothing more', ON, async ($, on) => {
    const seen = await noted($, on)
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await requestWith($, { ...USAGE, input_tokens: 45_001 })
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.lastLetGo).toBe('rotation')
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
  })

  test('a fire with a spawn in flight changes nothing', ON, async ($, on) => {
    const held = heldSpawn(2)
    const seen = await noted($, on, { sendFails: 'ag1', spawnHold: held.hold })
    await mainTurnEnd($)
    await $.prompt.submit(COMPOSER('second'))
    const dispatching = $.classic.Stop(stop)
    await held.reached
    expect(seen.conversation.spawnsInFlight.length).toBe(1)
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual([])
    held.land()
    await dispatching
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
  })

  describe('a dispatch and the fire racing for the state', () => {
    const trap = (when: () => boolean) => {
      const held = gate()
      const reached = gate()
      return { hold: { when, until: held.until, reached: reached.open }, reached: reached.until, open: held.open }
    }

    test('a dispatch whose change lands just before the fire\'s keeps the reviewer, and the fire changes nothing', ON, async ($, on) => {
      const armed = { on: false }
      const t = trap(() => armed.on)
      const seen = await noted($, on, { holdWrite: t.hold })
      await mainTurnEnd($)
      await $.prompt.submit(COMPOSER('second'))
      armed.on = true
      reaps(seen)[0].fire()
      await t.reached
      await $.classic.Stop(stop)
      t.open()
      await drained()
      expect(seen.sends.map((s: any) => s.to)).toEqual(['ag1'])
      expect(seen.spawns.length).toBe(1)
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'stored' })
    })

    test('a dispatch whose change lands just after the fire\'s spawns fresh, and the review is never left open with no reviewer', ON, async ($, on) => {
      const t = trap(() => current.seen?.conversation?.lastMessage === 'raced')
      const seen = await noted($, on, { holdWrite: t.hold })
      await mainTurnEnd($)
      await $.prompt.submit(COMPOSER('second'))
      const dispatching = $.classic.Stop({ ...stop, last_assistant_message: 'raced' })
      await t.reached
      reaps(seen)[0].fire()
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      t.open()
      await dispatching
      await drained()
      expect(seen.sends).toEqual([])
      expect(seen.spawns.length).toBe(2)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2' })
      expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'spawn: reaped idle' })
      expect(stopped(seen)).toEqual(['ag1'])
    })
  })
})

describe('an idle reviewer the state does not store is swept', () => {
  const NO_SESSION_LIST = 'auditor: $.agent.list is not available in this mode: no session is bound in this process'
  const stopped = (seen: any): string[] => seen.stops.map((s: any) => s.task_id)
  const sweeps = (seen: any): string[] => debugLines(seen, 'sweeping idle reviewer')
  const failures = (seen: any): string[] => debugLines(seen, 'idle reviewer sweep failed')
  // A listed reviewer of the auditor's, idle unless said otherwise.
  const entry = (id: string, over: Record<string, unknown> = {}) => ({ id, name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor', ...over })
  // The list as it stands once `old1` has been stopped.
  const withoutOld = (...others: ReturnType<typeof entry>[]) => (stops: number) => (stops >= 1 ? others : [entry('old1'), ...others])
  const started = ($: any) => $.session.start({ cwd: '/', surface: null, isInteractive: true })
  const SEED = { reviewerIds: ['old1'] }

  test('a session start stops an idle reviewer the state knows and does not store, once, by its id, and logs one line for it', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agentsAfterStops: withoutOld() })
    await started($)
    await drained()
    expect(stopped(seen)).toEqual(['old1'])
    expect(sweeps(seen)).toEqual(['auditor: sweeping idle reviewer old1, which the state does not store'])
  })

  test('a complete settle stops it, and not the stored reviewer', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agentsAfterStops: withoutOld(entry('ag1')) })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(stopped(seen)).toEqual(['old1'])
  })

  test('the settle of an aborted reviewer turn stops it', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agentsAfterStops: withoutOld(entry('ag1')) })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await $.turn.complete({ ...TURN_END('ag1', ''), isAborted: true, reason: 'aborted' })
    await drained()
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(stopped(seen)).toEqual(['old1'])
  })

  test('a give-back stops it', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, sendFails: 'ag1', refusal: 'Teammate "auditor-reviewer" was not messaged: the session was stopped and nobody has sent input since.', agents: [entry('old1'), entry('ag1')] })
    await workerTurn($)
    await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
    await drained()
    expect(stopped(seen)).toEqual(['old1', 'old1'])
    await $.prompt.submit(COMPOSER('more'))
    await step($, 'working')
    await $.classic.Stop(stop)
    await drained()
    expect(logOf(seen, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped' })
    expect(stopped(seen)).toEqual(['old1', 'old1', 'old1', 'old1'])
  })

  test('a swept id the list still shows idle afterwards is stopped a second time, and not a third', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agents: [entry('old1')] })
    await started($)
    await drained()
    expect(stopped(seen)).toEqual(['old1', 'old1'])
    expect(debugLines(seen, 'left running')).toEqual(['auditor: reviewer old1 left running: two stops did not end it'])
  })

  test('a reviewer the rotation stops is not stopped a second time by the settle\'s own sweep', ON, async ($, on) => {
    const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agents: [entry('ag1')] })
    await workerTurn($)
    STEP_USAGE = { ...USAGE, input_tokens: 45_001 }
    try {
      await step($, '', 'ag1')
    } finally {
      STEP_USAGE = null
    }
    await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
    await drained()
    expect(sweeps(seen)).toEqual([])
    expect(stopped(seen)).toEqual(['ag1', 'ag1'])
  })

  test('the stored reviewer, a running or waiting reviewer, the worker\'s own agent under a reviewer\'s name and an agent of another conversation are not stopped', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: { reviewerIds: ['old1', 'old2', 'old3', 'ag1'], reviewer: { id: 'ag1', model: 'm' } },
      agents: [entry('ag1'), entry('old2', { status: 'running' }), entry('old3', { status: 'waiting' }), entry('own1', { spawnedBy: undefined }), entry('other1', { teammateId: 'auditor-reviewer@session-other' })],
    })
    await started($)
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(sweeps(seen)).toEqual([])
  })

  test('the listed ids stay unswept while a spawn is in flight', ON, async ($, on) => {
    const held = heldSpawn(1)
    const seen = engine(on, { stateSeed: SEED, reviewerIds: ['ag1'], spawnHold: held.hold, agents: [entry('old1')] })
    await $.prompt.submit(COMPOSER('first'))
    const dispatching = $.classic.Stop(stop)
    await held.reached
    await started($)
    await drained()
    expect(stopped(seen)).toEqual([])
    held.land()
    await dispatching
    await drained()
  })

  test('an id that becomes the stored reviewer between the list read and the stop is not stopped', ON, async ($, on) => {
    const list = gate()
    const reached = gate()
    const seen = engine(on, { stateSeed: SEED, reviewerIds: ['old1'], firstListHold: { until: list.until, reached: reached.open }, agents: [entry('old1')] })
    const sweeping = started($)
    await reached.until
    await workerTurn($)
    expect(seen.conversation.reviewer).toMatchObject({ id: 'old1' })
    list.open()
    await sweeping
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(sweeps(seen)).toEqual([])
  })

  test('an id is not stopped when a spawn starts between the list read and the stop', ON, async ($, on) => {
    // The sweep's writes after the list read: the first reads the conversation to decide, the second is the read just before the stop. The second is held while a spawn starts.
    const armed = { on: false, writes: 0 }
    const written = gate()
    const landed = gate()
    const list = gate()
    const reached = gate()
    const held = heldSpawn(1)
    const seen = engine(on, { stateSeed: SEED, reviewerIds: ['ag1'], spawnHold: held.hold, agents: [entry('old1')], firstListHold: { until: list.until, reached: reached.open }, holdWrite: { when: () => armed.on && ++armed.writes === 2, until: landed.until, reached: written.open } })
    await started($)
    await reached.until
    armed.on = true
    list.open()
    await written.until
    await $.prompt.submit(COMPOSER('first'))
    const dispatching = $.classic.Stop(stop)
    await held.reached
    expect(seen.conversation.spawnsInFlight.length).toBe(1)
    landed.open()
    await drained()
    expect(stopped(seen)).toEqual([])
    held.land()
    await dispatching
    await drained()
  })

  test('with no session bound, a list read that fails writes one plain skip line, with no stack and no failure', () => {
    // The test engine cannot stage this: a hook that throws the no-session-bound error is skipped (see 'a reviewer stop with no session bound'), so the list is a hand-made `$`.
    const logs: string[] = []
    const $ = { agent: { list: () => Promise.reject(Object.assign(new Error(NO_SESSION_LIST), { name: 'HooksError' })) }, clock: { after: () => ({ cancel: () => undefined }) }, ui: { log: (text: string) => logs.push(text) } } as any
    return register.sweepIdle($).then(() => {
      expect(logs).toEqual(['auditor: idle reviewer sweep skipped: no session is bound in this mode'])
    })
  })

  test('any other rejected list read is recorded as a failure, and the settle completes as it does without a sweep', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, listFails: true })
    await $.prompt.submit(COMPOSER('first'))
    await $.classic.Stop(stop)
    await turnEnded($, 'ag1', 'Nothing to note.')
    await drained()
    expect(failures(seen).length).toBe(1)
    expect(debugLines(seen, 'idle reviewer sweep skipped')).toEqual([])
    expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete' })
  })

  test('a rejected list read at session start is recorded once, and the session start still resolves', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, listFails: true })
    await started($)
    await drained()
    expect(failures(seen).length).toBe(1)
    expect(stopped(seen)).toEqual([])
  })

  // A hand-made `$` with a conversation that knows old1, a clock whose timers fire when a test fires them, and an agent list answered by `list(call)`: the test engine skips a hook that throws the no-session-bound error and cannot make a call hang, so those are staged here.
  const hand = (list: (call: number) => Promise<unknown>) => {
    const logs: string[] = []
    const stops: unknown[] = []
    const timers: { ms: number; fn: () => void }[] = []
    let stored: unknown = { reviewerIds: ['old1', 'old2'] }
    let version = 0
    let calls = 0
    const $ = {
      agent: { list: () => list(++calls) },
      state: {
        get: async () => ({ value: stored, version }),
        set: async (_ref: unknown, value: unknown, options?: { ifVersion?: number }) => {
          if (options?.ifVersion !== undefined && options.ifVersion !== version) return { isSet: false, version }
          stored = value
          return { isSet: true, version: ++version }
        },
      },
      tool: { call: async (e: unknown) => (stops.push(e), { text: 'stopped' }) },
      clock: { after: (ms: number, fn: () => void) => { const t = { ms, fn }; timers.push(t); return { cancel: () => void timers.splice(timers.indexOf(t), 1) } } },
      ui: { log: (text: string) => void logs.push(text) },
    } as any
    return { $, logs, stops, fire: () => [...timers].forEach(t => t.fn()), timers }
  }
  const never = (): Promise<never> => new Promise(() => undefined)
  const idleOld = [entry('old1')]
  const GAVE_UP = 'auditor: idle reviewer sweep gave up: no answer within 90000 ms'

  test('with no session bound at the sweep\'s second read of the list, it stops quietly with one plain line and no failure', async () => {
    const h = hand(call => (call === 1 ? Promise.resolve(idleOld) : Promise.reject(Object.assign(new Error(NO_SESSION_LIST), { name: 'HooksError' }))))
    await register.sweepIdle(h.$)
    expect(h.logs).toEqual(['auditor: idle reviewer sweep skipped: no session is bound in this mode'])
    expect(h.stops).toEqual([])
  })

  test('a sweep whose list read never answers is given up with one plain line, and the next sweep runs', async () => {
    let stopped = false
    const h = hand(call => (call === 1 ? never() : Promise.resolve(stopped ? [] : idleOld)))
    const call = h.$.tool.call
    h.$.tool.call = async (e: unknown) => ((stopped = true), call(e))
    const first = register.sweepIdle(h.$)
    const second = register.sweepIdle(h.$)
    await drained()
    expect(h.stops).toEqual([])
    h.fire()
    await first
    await second
    await drained()
    expect(h.logs.filter(l => l === GAVE_UP).length).toBe(1)
    expect(h.stops).toEqual([{ tool: 'TaskStop', task_id: 'old1' }])
  })

  test('a stop whose check never answers is given up, and the id can be stopped again', async () => {
    const h = hand(() => never())
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(1)
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(1)
    h.fire()
    await drained()
    expect(h.logs).toEqual([`auditor: reviewer old1's stop gave up: no answer within 90000 ms`])
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(2)
    // The id is released at the end, so a later test can stop it.
    h.fire()
    await drained()
  })

  test('with no timer to set, a stop whose check never answers is not waited for, and its id can be stopped again', async () => {
    const h = hand(() => never())
    h.$.clock.after = () => {
      throw new Error('clock unavailable')
    }
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(2)
    expect(h.logs.filter(l => l === "auditor: reviewer old1's stop not waited: no timer could be set").length).toBe(2)
  })

  test('with no timer to set, a sweep whose list read never answers is not waited for, and the next sweep runs', async () => {
    let stopped = false
    const h = hand(call => (call === 1 ? never() : Promise.resolve(stopped ? [] : idleOld)))
    h.$.clock.after = () => {
      throw new Error('clock unavailable')
    }
    const call = h.$.tool.call
    h.$.tool.call = async (e: unknown) => ((stopped = true), call(e))
    await register.sweepIdle(h.$)
    await register.sweepIdle(h.$)
    await drained()
    expect(h.logs.filter(l => l === 'auditor: idle reviewer sweep not waited: no timer could be set').length).toBe(2)
    expect(h.stops).toEqual([{ tool: 'TaskStop', task_id: 'old1' }])
  })

  // A promise a test settles itself, to resume work a give-up has left hanging.
  const deferred = <T,>() => {
    let resolve: (value: T) => void = () => undefined
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
  }

  test('a sweep given up mid-loop issues no further stop, and the next sweep runs alone', async () => {
    const held = deferred<unknown[]>()
    const both = [entry('old1'), entry('old2')]
    const h = hand(call => (call === 1 ? Promise.resolve(both) : call === 2 ? held.promise : Promise.resolve([])))
    const first = register.sweepIdle(h.$)
    const second = register.sweepIdle(h.$)
    await drained()
    h.fire()
    await first
    await second
    expect(h.logs.filter(l => l === GAVE_UP).length).toBe(1)
    held.resolve(both)
    await drained()
    expect(h.stops).toEqual([])
  })

  test('a sweep given up while parked in the stop helper\'s state read issues no stop and no retry', async () => {
    const held = deferred<void>()
    const h = hand(() => Promise.resolve(idleOld))
    // The state reads of one sweep, in order: the candidates, the check before the stop, and the helper's own read before it issues the stop.
    const get = h.$.state.get
    let reads = 0
    h.$.state.get = async () => {
      if (++reads === 3) await held.promise
      return get()
    }
    const sweeping = register.sweepIdle(h.$)
    await drained()
    expect(reads).toBe(3)
    h.fire()
    await sweeping
    expect(h.logs.filter(l => l === GAVE_UP).length).toBe(1)
    held.resolve()
    await drained()
    expect(h.stops).toEqual([])
  })

  test('a stop given up while its check waits issues no retry', async () => {
    const held = deferred<unknown[]>()
    const h = hand(() => held.promise)
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(1)
    h.fire()
    await drained()
    held.resolve(idleOld)
    await drained()
    expect(h.stops.length).toBe(1)
    expect(h.logs).toEqual([`auditor: reviewer old1's stop gave up: no answer within 90000 ms`])
  })

  test('a stop given up while its retry\'s check waits issues no third stop and names nothing as left running', async () => {
    const held = deferred<unknown[]>()
    const h = hand(call => (call === 1 ? Promise.resolve(idleOld) : held.promise))
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(2)
    h.fire()
    await drained()
    held.resolve(idleOld)
    await drained()
    expect(h.stops.length).toBe(2)
    expect(h.logs.filter(l => l.includes('left running'))).toEqual([])
  })

  test('a timer that cannot be cancelled does not make a sweep or a stop reject, and the later ones run', async () => {
    const h = hand(call => Promise.resolve(call <= 2 ? idleOld : []))
    h.$.clock.after = () => ({ cancel: () => { throw new Error('cancel unavailable') } })
    await expect(register.sweepIdle(h.$)).resolves.toBeUndefined()
    await drained()
    expect(h.stops.length).toBeGreaterThan(0)
    const before = h.stops.length
    await expect(register.sweepIdle(h.$)).resolves.toBeUndefined()
    await register.stopReviewer(h.$, 'old2', false)
    await drained()
    expect(h.stops.length).toBe(before + 1)
  })

  test('a session end\'s stop is issued although a stop of the same id is still running', async () => {
    const h = hand(() => never())
    const call = h.$.tool.call
    let first = true
    h.$.tool.call = (e: unknown) => (first ? ((first = false), call(e).then(() => never())) : call(e))
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(1)
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(h.stops.length).toBe(1)
    await register.stopReviewer(h.$, 'old1', false)
    await drained()
    expect(h.stops.length).toBe(2)
    h.fire()
    await drained()
  })

  test('a session end\'s stop that finishes first does not release the guard of a respawn-capable stop still running', async () => {
    const h = hand(call => Promise.resolve(call <= 2 ? idleOld : []))
    const call = h.$.tool.call
    let first = true
    h.$.tool.call = (e: unknown) => (first ? ((first = false), call(e).then(() => never())) : call(e))
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    await register.stopReviewer(h.$, 'old1', false)
    await drained()
    expect(h.stops.length).toBe(2)
    await register.sweepIdle(h.$)
    await drained()
    expect(h.stops.length).toBe(2)
    h.fire()
    await drained()
  })

  test('a failure log that throws does not stop the later sweeps', async () => {
    const h = hand(call => (call === 1 ? Promise.reject(new Error('list unavailable')) : Promise.resolve([])))
    h.$.ui.log = (text: string) => {
      if (text.includes('failed')) throw new Error('log unavailable')
      h.logs.push(text)
    }
    await expect(register.sweepIdle(h.$)).resolves.toBeUndefined()
    await expect(register.sweepIdle(h.$)).resolves.toBeUndefined()
    expect(h.logs).toEqual([])
  })

  test('a stop whose failure log throws is still released and can be asked again', async () => {
    const h = hand(() => Promise.resolve([]))
    let tries = 0
    h.$.tool.call = async () => {
      if (++tries === 1) throw new Error('stop unavailable')
      return { text: 'stopped' }
    }
    h.$.ui.log = (text: string) => {
      if (text.includes('failed')) throw new Error('log unavailable')
      h.logs.push(text)
    }
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    await register.stopReviewer(h.$, 'old1', true)
    await drained()
    expect(tries).toBe(2)
  })

  test('any other thrown stop is recorded as a failure', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agents: [entry('old1')], toolThrows: 'TaskStop' })
    await started($)
    await drained()
    expect(debugLines(seen, 'reviewer stop failed').length).toBe(1)
    expect(debugLines(seen, 'skipped')).toEqual([])
  })

  test('two sweeps that overlap issue one stop for the id between them, not one each', ON, async ($, on) => {
    const seen = engine(on, { stateSeed: SEED, agentsAfterStops: withoutOld() })
    await Promise.all([started($), started($)])
    await drained()
    expect(stopped(seen)).toEqual(['old1'])
  })

  test('a sweep does not stop an id whose stop is still running, however the list shows it', ON, async ($, on) => {
    const stop = gate()
    const seen = engine(on, { stateSeed: SEED, agentsAfterStops: withoutOld(), toolHolds: { tool: 'TaskStop', untils: [stop.until] }, agents: [entry('old1')] })
    await started($)
    await drained()
    await started($)
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(sweeps(seen)).toEqual(['auditor: sweeping idle reviewer old1, which the state does not store'])
    stop.open()
    await drained()
    expect(stopped(seen)).toEqual(['old1'])
  })

  test('after a /clear, a listed reviewer the state still knows is swept, and a listed reviewer it never learned is not', ON, async ($, on) => {
    const seen = engine(on, { agents: [entry('ag1'), entry('other1')] })
    await workerTurn($)
    await cleared($, seen)
    await drained()
    await started($)
    await drained()
    expect(sweeps(seen)).toEqual(['auditor: sweeping idle reviewer ag1, which the state does not store'])
    expect(stopped(seen).filter(id => id !== 'ag1')).toEqual([])
  })

  // The sandbox the tests run in has no unhandled-rejection hook, so these stage the failures on a hand-made `$` and check that the sweep resolves and logs the failure once. A stop that throws is staged by the engine's own test above.
  describe('a failed list read or state read never rejects out of the sweep', () => {
    const idleEntry = { id: 'old1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }
    const settled = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    const handMade = (over: Record<string, unknown>) => {
      const logs: string[] = []
      const $ = { agent: { list: () => Promise.resolve([idleEntry]) }, clock: { after: () => ({ cancel: () => undefined }) }, ui: { log: (text: string) => logs.push(text) }, ...over } as any
      return { $, logs }
    }

    test('a list read that rejects is recorded once', async () => {
      const { $, logs } = handMade({ agent: { list: () => Promise.reject(new Error('list unavailable')) } })
      await expect(register.sweepIdle($)).resolves.toBeUndefined()
      await settled()
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('idle reviewer sweep failed')
    })

    test('a stop whose own failure log throws is logged once more by the chain, and its id is released', async () => {
      const h = hand(() => Promise.resolve([]))
      const calls: unknown[] = []
      h.$.tool.call = (e: unknown) => (calls.push(e), Promise.reject(new Error('stop unavailable')))
      let logged = 0
      h.$.ui.log = (text: string) => {
        if (++logged === 1) throw new Error('log unavailable')
        h.logs.push(text)
      }
      await register.stopReviewer(h.$, 'old1', true)
      await settled()
      expect(h.logs.length).toBe(1)
      expect(h.logs[0]).toContain('reviewer stop failed')
      await register.stopReviewer(h.$, 'old1', true)
      await settled()
      expect(calls.length).toBe(2)
    })

    test('a state read that rejects is recorded once, and the sweep resolves', async () => {
      const { $, logs } = handMade({ state: { get: () => Promise.reject(new Error('state unavailable')), set: () => Promise.reject(new Error('state unavailable')) } })
      await expect(register.sweepIdle($)).resolves.toBeUndefined()
      await settled()
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('idle reviewer sweep failed')
    })
  })

  test('the first session start resolves while the agent list read is still pending', ON, async ($, on) => {
    const list = gate()
    const reached = gate()
    const seen = engine(on, { stateSeed: SEED, firstListHold: { until: list.until, reached: reached.open }, agents: [entry('old1')] })
    await started($)
    await reached.until
    expect(stopped(seen)).toEqual([])
    list.open()
    await drained()
    expect(stopped(seen)).toEqual(['old1', 'old1'])
  })
})

describe('the stored reviewer\'s idle reap is re-armed at load', () => {
  const CACHE_LIFE = 5 * 60 * 1000
  const MINUTE = 60 * 1000
  const NOW = 1_000_000
  // The reap timers the plugin has set: those counting the cache's life (the ledger's own one-second bound and the 90-second bound on a stop or a sweep are other waits).
  const reaps = (seen: any) => seen.timers.filter((t: any) => t.ms > 1000 && t.ms !== 90_000)
  const stopped = (seen: any): string[] => seen.stops.map((s: any) => s.task_id)
  const started = ($: any) => $.session.start({ cwd: '/', surface: null, isInteractive: true })
  // The reviewer listed idle until a stop has been made.
  const listed = (stops: number) => (stops >= 1 ? [] : [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }])
  // A stored idle reviewer whose latest turn end was `ago` ms before the load; none when `ago` is undefined.
  const idle = (ago?: number) => ({ dispatches: 1, reviewer: { id: 'ag1', model: 'm', ...(ago === undefined ? {} : { endedAt: NOW - ago }) }, reviewerIds: ['ag1'] })
  const loaded = (on: any, seed: unknown, opts: Opts = {}) => {
    const seen = engine(on, { stateSeed: seed, agentsAfterStops: listed, ...opts })
    seen.clock = NOW
    return seen
  }

  test('the first session start resolves while the re-arm\'s state read is still pending, and the timer is set once it lands', ON, async ($, on) => {
    const landed = gate()
    const reached = gate()
    const seen = loaded(on, idle(2 * MINUTE), { holdWrite: { when: () => true, until: landed.until, reached: reached.open } })
    await started($)
    await reached.until
    expect(reaps(seen)).toEqual([])
    landed.open()
    await drained()
    expect(reaps(seen).length).toBe(1)
  })

  test('a reviewer whose latest turn end was two minutes ago is let go and stopped three minutes later', ON, async ($, on) => {
    const seen = loaded(on, idle(2 * MINUTE))
    await started($)
    await drained()
    expect(reaps(seen).length).toBe(1)
    expect(reaps(seen)[0].ms).toBeGreaterThan(3 * MINUTE - 100)
    expect(reaps(seen)[0].ms).toBeLessThanOrEqual(3 * MINUTE)
    expect(stopped(seen)).toEqual([])
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.lastLetGo).toBe('reaped idle')
  })

  test('a reviewer whose latest turn end was ten minutes ago is let go at once', ON, async ($, on) => {
    const seen = loaded(on, idle(10 * MINUTE))
    await started($)
    await drained()
    // A wait of nothing is below `reaps`' floor, so the timers are read whole, but for the one-second bounds of the reads the load makes.
    const timers = seen.timers.filter((t: any) => t.ms !== 1000 && t.ms !== 90_000)
    expect(timers.map((t: any) => t.ms)).toEqual([0])
    timers[0]?.fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
  })

  test('a reviewer with no recorded turn end is let go after the whole cache life from the load', ON, async ($, on) => {
    const seen = loaded(on, idle())
    await started($)
    await drained()
    expect(reaps(seen).map((t: any) => t.ms)).toEqual([CACHE_LIFE])
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
  })

  describe('arms nothing', () => {
    const OPEN = { number: 1, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false }
    const cases: [string, unknown][] = [
      ['an open review', { ...idle(2 * MINUTE), review: OPEN }],
      ['a spawn in flight', { ...idle(2 * MINUTE), spawnsInFlight: [{ brief: 'a brief', epoch: 0, number: 1, startedAt: 1000, id: 'ag2', model: 'm' }] }],
      ['no stored reviewer', { dispatches: 1, reviewerIds: ['ag1'] }],
      ['the auditor off', { dispatches: 1, off: true, reviewerIds: ['ag1'] }],
    ]
    for (const [name, seed] of cases) {
      test(`a session start with ${name}`, ON, async ($, on) => {
        const seen = loaded(on, seed, { agentsAfterStops: () => [] })
        await started($)
        await drained()
        expect(reaps(seen)).toEqual([])
        expect(stopped(seen)).toEqual([])
      })
    }
  })

  test('a first conversation read that fails at load is logged once, rejects nothing, arms nothing, and still starts one sweep, whose own reads answer', ON, async ($, on) => {
    const entry = (id: string) => ({ id, name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' })
    const seen = loaded(on, { ...idle(2 * MINUTE), reviewerIds: ['ag1', 'old1'] }, { firstConversationReadFails: true, agentsAfterStops: stops => (stops >= 1 ? [entry('ag1')] : [entry('ag1'), entry('old1')]) })
    await started($)
    await drained()
    expect(debugLines(seen, 'failed')).toEqual([expect.stringContaining('auditor: idle reap at load failed')])
    expect(reaps(seen)).toEqual([])
    expect(stopped(seen)).toEqual(['old1'])
    expect(debugLines(seen, 'sweeping idle reviewer')).toEqual(['auditor: sweeping idle reviewer old1, which the state does not store'])
  })

  test('a session start runs one sweep: the stored reviewer is kept and the reviewer the state does not store is stopped once', ON, async ($, on) => {
    const entry = (id: string) => ({ id, name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' })
    const seen = loaded(on, { ...idle(2 * MINUTE), reviewerIds: ['ag1', 'old1'] }, { agentsAfterStops: stops => (stops >= 1 ? [entry('ag1')] : [entry('ag1'), entry('old1')]) })
    await started($)
    await drained()
    expect(stopped(seen)).toEqual(['old1'])
    expect(debugLines(seen, 'sweeping idle reviewer')).toEqual(['auditor: sweeping idle reviewer old1, which the state does not store'])
    expect(reaps(seen).length).toBe(1)
  })

  test('two session starts for the same stored idle reviewer, with no dispatch between, let it go once and issue one stop of it', ON, async ($, on) => {
    const seen = loaded(on, idle(2 * MINUTE))
    await started($)
    await drained()
    await started($)
    await drained()
    expect(reaps(seen).length).toBe(2)
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.lastLetGo).toBe('reaped idle')
    reaps(seen)[1].fire()
    await drained()
    expect(stopped(seen)).toEqual(['ag1'])
    expect(debugLines(seen, 'left running')).toEqual([])
  })

  describe('starts exactly one sweep', () => {
    const listing = { id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }
    const cases: [string, unknown, Opts['agents']][] = [
      ['a stored idle reviewer, which the sweep exempts', idle(2 * MINUTE), [listing]],
      ['no stored reviewer and nothing listed', { dispatches: 1 }, []],
    ]
    for (const [name, seed, agents] of cases) {
      test(`a session start with ${name} reads the agent list once and stops nothing`, ON, async ($, on) => {
        const seen = loaded(on, seed, { agentsAfterStops: () => agents ?? [] })
        await started($)
        await drained()
        expect(seen.listCalls).toBe(1)
        expect(stopped(seen)).toEqual([])
      })
    }
  })

  test('a dispatch after the re-armed session start and before the fire is briefed to the stored reviewer, and the fire changes nothing', ON, async ($, on) => {
    const seen = loaded(on, idle(MINUTE))
    await started($)
    await drained()
    expect(reaps(seen).length).toBe(1)
    await $.prompt.submit(COMPOSER('second'))
    await $.classic.Stop(stop)
    await drained()
    expect(seen.sends.map((s: any) => s.to)).toEqual(['ag1'])
    expect(seen.spawns.length).toBe(0)
    expect(seen.conversation.review).toMatchObject({ number: 2, briefTo: 'stored' })
    reaps(seen)[0].fire()
    await drained()
    expect(stopped(seen)).toEqual([])
    expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
    expect(seen.conversation.review).toMatchObject({ number: 2 })
  })
})

describe('the reviewer model each conversation chooses', () => {
  const HAIKU = 'claude-haiku-5-5'
  const started = ($: any) => $.session.start({ cwd: '/', surface: null, isInteractive: true })
  const run = async ($: any, args = ''): Promise<string | undefined> => (await $.command.run({ command: 'auditor', args })).text
  // A worker turn the user starts and ends: its Stop dispatches a review.
  const turn = async ($: any, ask = 'fix the parser') => {
    await $.prompt.submit(COMPOSER(ask))
    await $.classic.Stop(stop)
  }
  // The model each reviewer spawn asked for, in order.
  const spawnedModels = (seen: any): unknown[] => seen.spawns.filter((s: any) => typeOf(s) === 'auditor:reviewer').map((s: any) => s.model)
  const ONE_MESSAGE = [{ role: 'user' as const, text: 'fix the parser', toolUses: [] }]
  const compacting = (agentId: string) => ({ trigger: 'auto' as const, messages: ONE_MESSAGE, agentId }) as any
  const COMPACT_USAGE = { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

  describe('the take', () => {
    test('with no last model set a conversation spawns its reviewer on haiku, and its review log reads model_configured haiku', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU] })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(seen.conversation.choice).toBe('haiku')
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      await mainTurnEnd($)
      expect(logOf(seen, LOG_1)).toMatchObject({ model_configured: 'haiku', model_resolved: HAIKU })
    })

    test('the agent definition carries only the default, haiku', ON, async ($, on) => {
      const seen = engine(on)
      await started($)
      expect(seen.registered.map((a: any) => [a.name, a.model])).toEqual([['reviewer', 'haiku']])
    })

    test('an offered model stored as the last model set is taken at the first spawn', ON, async ($, on) => {
      const taken = engine(on, { store: { lastModel: 'sonnet' } })
      await turn($)
      expect(spawnedModels(taken)).toEqual(['sonnet'])
      expect(taken.conversation.choice).toBe('sonnet')
    })

    test('a conversation that had taken a choice keeps it when the last model set moves on', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await turn($)
      expect(seen.conversation.choice).toBe('haiku')
      seen.store['lastModel'] = 'opus'
      await turnFailed($, 'ag1')
      await turn($, 'again')
      expect(spawnedModels(seen)).toEqual(['haiku', 'haiku'])
      expect(seen.conversation.choice).toBe('haiku')
    })

    test('a name the list does not offer, stored as the last model set, is not taken: the conversation takes haiku', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'claude-gone-1-1' } })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(seen.conversation.choice).toBe('haiku')
    })

    test('a value of the wrong shape stored as the last model set reads as none, and is recorded', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 42 } })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(debugLines(seen, 'store read of the last model set failed').length).toBe(1)
    })

    test('a second session start, a reload, leaves the conversation\'s choice as it was', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' } })
      await started($)
      await turn($)
      seen.store['lastModel'] = 'opus'
      await started($)
      expect(seen.conversation.choice).toBe('sonnet')
    })

    test('a store that fails to read leaves the first spawn on haiku, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { storeReadFails: true })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(debugLines(seen, 'store read of the last model set failed').filter(line => line.includes('store unreadable')).length).toBe(1)
    })

    test('a store whose every call never answers does not hold the session start, and the first spawn runs on haiku once the bound has passed; the load\'s reads and the take\'s are each recorded', ON, async ($, on) => {
      const seen = engine(on, { storeHangs: true, boundsPass: true })
      await started($)
      await drained()
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(seen.conversation.choice).toBe('haiku')
      expect(debugLines(seen, 'store read of the last model set failed: Error: no answer within 1000 ms').length).toBe(2)
      expect(debugLines(seen, 'store read of the model ids failed: Error: no answer within 1000 ms').length).toBe(1)
      seen.storeHold.open()
    })
  })

  // Where a test sets the last model to haiku after the conversation chose sonnet, the fallback alone would give haiku, and only a carry gives the conversation its own choice.
  describe('the choice across a /clear', () => {
    test('a /clear keeps the conversation\'s choice: its next reviewer spawns on it, whatever another session has set as the last model since', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await run($, 'model sonnet')
      await turn($)
      seen.store['lastModel'] = 'haiku'
      await cleared($, seen)
      await turn($, 'after the clear')
      expect(spawnedModels(seen)).toEqual(['sonnet', 'sonnet'])
      expect(seen.conversation.choice).toBe('sonnet')
    })

    test('a /clear leaves the last model set as it was', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      seen.store['lastModel'] = 'haiku'
      const writes = seen.storeWrites.length
      await cleared($, seen)
      expect(seen.conversation.choice).toBe('sonnet')
      expect(seen.store['lastModel']).toBe('haiku')
      expect(seen.storeWrites.length).toBe(writes)
    })

    test('a session start of any source, with no session end before it, leaves the conversation\'s choice as it was', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' } })
      await turn($)
      expect(seen.conversation.choice).toBe('sonnet')
      for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
        await startOf($, source, `/tmp/${source}.jsonl`)
        expect(seen.conversation).toMatchObject({ choice: 'sonnet', transcript: `/tmp/${source}.jsonl` })
      }
    })

    test('a session start of another source after a /clear\'s end takes the choice it carried and hands none in, and a clear start after it hands in none either', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      expect(seen.conversation.choice).toBe('sonnet')
      await endOfClear($)
      emptyConversation(seen)
      await startOf($, 'resume')
      expect(seen.conversation).toMatchObject({ transcript: '/tmp/w.jsonl' })
      expect(seen.conversation.choice).toBeUndefined()
      await startOf($, 'clear')
      expect(seen.conversation.choice).toBeUndefined()
    })

    test('a session end of another reason carries no choice across a clear start', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      await $.session.end({ reason: 'resume', sessionId: 's1' } as any)
      emptyConversation(seen)
      await startOf($, 'clear')
      expect(seen.conversation.choice).toBeUndefined()
    })

    test('a /clear whose reset write is refused still carries the choice', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      seen.stateWritesFailAt = seen.stateWriteAttempts + 1
      await endOfClear($)
      expect(debugLines(seen, 'session end failed').length).toBe(1)
      emptyConversation(seen)
      await startOf($, 'clear')
      expect(seen.conversation.choice).toBe('sonnet')
    })

    test('a clear start whose state change is refused still takes the carried choice: a second clear start, with no session end between, hands in none', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      await endOfClear($)
      emptyConversation(seen)
      seen.stateWritesFailAt = seen.stateWriteAttempts + 1
      await startOf($, 'clear')
      expect(debugLines(seen, 'session start failed').length).toBe(1)
      await startOf($, 'clear')
      expect(seen.conversation).toMatchObject({ transcript: '/tmp/w.jsonl' })
      expect(seen.conversation.choice).toBeUndefined()
    })

    test('a clear start whose change runs again, since another write landed first, writes the carried conversation on that run too: its choice, toggle, epoch and count stand, and the prompt that landed first leaves no mid-turn mark', ON, async ($, on) => {
      const armed = { on: false }
      const landed = gate()
      const reached = gate()
      const seen = engine(on, { stateSeed: { dispatches: 4 }, holdWrite: { when: () => armed.on, until: landed.until, reached: reached.open } })
      await run($, 'model sonnet')
      await run($, 'off')
      await endOfClear($)
      emptyConversation(seen)
      armed.on = true
      const starting = startOf($, 'clear')
      await reached.until
      await $.prompt.submit(COMPOSER('fix the parser'))
      landed.open()
      await starting
      expect(seen.conversation).toMatchObject({ choice: 'sonnet', off: true, epoch: 2, dispatches: 4, midTurn: false, transcript: '/tmp/w.jsonl' })
    })
  })

  describe('the choices the engine\'s catalog offers', () => {
    const OPUS = 'claude-opus-4-6'

    test('a full id the catalog lists, stored as the last model set, is taken: the spawn reaches the engine with it as its model, and the review log reads it', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: OPUS }, spawnModels: [OPUS] })
      await turn($)
      expect(spawnedModels(seen)).toEqual([OPUS])
      expect(seen.conversation.choice).toBe(OPUS)
      expect(seen.catalogLists).toEqual([CATALOG_DIR])
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      await mainTurnEnd($)
      expect(logOf(seen, LOG_1)).toMatchObject({ model_configured: OPUS, model_resolved: OPUS })
      expect(seen.storeWrites).toEqual([])
    })

    test('with sonnet chosen the spawn reaches the engine with sonnet, as the call made it', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' } })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['sonnet'])
    })

    test('a worker\'s own spawn of the reviewer\'s type passes through the hook unchanged, while a full-id choice is held and the plugin\'s own spawn for it is in flight under the same brief', ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { store: { lastModel: OPUS }, spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['wk1', 'ag1'] })
      await $.prompt.submit(COMPOSER('fix the parser'))
      const stopping = $.classic.Stop(stop)
      await held.reached
      await $.agent.spawn({ subagentType: 'auditor:reviewer', name: 'auditor-reviewer', description: 'd', prompt: seen.conversation.spawnsInFlight[0].brief } as any)
      expect(spawnedModels(seen)).toEqual([OPUS, undefined])
      held.land()
      await stopping
      await drained()
    })

    test('when the hook finds no spawn in flight for its own spawn, the spawn goes on with no model, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: OPUS }, spawnEntryGone: true })
      await turn($)
      expect(spawnedModels(seen)).toEqual([undefined])
      expect(debugLines(seen, 'reviewer model choice failed').length).toBe(1)
    })

    describe('the model the hook sets', () => {
      const inFlight = (choice?: string) => ({ value: { spawnsInFlight: [{ brief: 'B', epoch: 1, number: 1, startedAt: 1, ...(choice === undefined ? {} : { choice }) }] } })
      const call = { prompt: 'B', description: 'd' }

      test('a full id held for the spawn is set as its model', async () => {
        const { $, logs } = fakeEngine({ state: { get: async () => inFlight(OPUS) } })
        expect(await register.withChoice($, call)).toEqual({ ...call, model: OPUS })
        expect(logs).toEqual([])
      })

      test('an alias held for the spawn leaves the spawn as the call made it', async () => {
        const { $, logs } = fakeEngine({ state: { get: async () => inFlight('sonnet') } })
        expect(await register.withChoice($, call)).toBe(call)
        expect(logs).toEqual([])
      })

      test('a brief no spawn in flight holds, and an entry with no choice, leave the spawn as it was, recorded', async () => {
        for (const read of [inFlight(), { value: { spawnsInFlight: [] } }]) {
          const { $, logs } = fakeEngine({ state: { get: async () => read } })
          expect(await register.withChoice($, call)).toBe(call)
          expect(logs).toHaveLength(1)
          expect(logs[0]).toContain('reviewer model choice failed')
        }
      })

      test('a conversation that cannot be read leaves the spawn as it was, recorded', async () => {
        const { $, logs } = fakeEngine({ state: { get: () => Promise.reject(new Error('state unavailable')) } })
        expect(await register.withChoice($, call)).toBe(call)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toContain('reviewer model choice failed')
        expect(logs[0]).toContain('state unavailable')
      })
    })

    test('a stored last model set that the current catalog no longer lists is not taken, and the conversation takes haiku', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: OPUS }, catalog: { 'a-cc.json': catalogFile(['claude-sonnet-5-5']) } })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(seen.conversation.choice).toBe('haiku')
    })

    test('with no catalog the choices are the four aliases: a catalog id stored as the last model set is not taken, and the missing catalog is recorded', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: OPUS }, catalog: 'none' })
      await turn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(debugLines(seen, 'model catalog listing failed').length).toBe(1)
    })

    test('availableModels filters what a take may make: it moves the default off haiku, and removes a stored last model set', ON, async ($, on) => {
      const filtered = engine(on, { available: ['opus', OPUS] })
      await turn($)
      expect(filtered.conversation.choice).toBe('opus')
      expect(spawnedModels(filtered)).toEqual(['opus'])
    })

    test('a stored last model set the filter removes is not taken', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' }, available: ['opus'] })
      await turn($)
      expect(seen.conversation.choice).toBe('opus')
    })

    test('an availableModels that leaves no choice is ignored, and recorded', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' }, available: ['nosuch'] })
      await turn($)
      expect(seen.conversation.choice).toBe('sonnet')
      expect(debugLines(seen, 'availableModels filter failed').length).toBe(1)
    })

    test('an availableModels that is not a list of names counts as unset, and is recorded', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' }, available: 'opus' })
      await turn($)
      expect(seen.conversation.choice).toBe('sonnet')
      expect(debugLines(seen, 'availableModels read failed').length).toBe(1)
    })

    test('the catalog is read at the take alone: a conversation that holds its choice lists it no more', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await turn($)
      await turnFailed($, 'ag1')
      await turn($, 'again')
      expect(spawnedModels(seen)).toEqual(['haiku', 'haiku'])
      expect(seen.catalogLists).toEqual([CATALOG_DIR])
    })
  })

  describe('a stored reviewer on another model than the choice', () => {
    const SONNET = 'claude-sonnet-5-5'
    const LOG_3 = `${DIR}/0003.json`
    const stopped = (seen: any): string[] => seen.stops.map((s: any) => s.task_id)
    // A conversation whose review 1 is done, its reviewer ag1 stored and idle, spawned for `spawnedFor` and resolved to `model` (blank while its spawn result has not landed), while the conversation's choice is now `choice`.
    const switched = (choice: string | undefined, spawnedFor: string | undefined = 'haiku', model = HAIKU) => ({
      dispatches: 1,
      ...(choice === undefined ? {} : { choice }),
      reviewer: { id: 'ag1', model, ...(spawnedFor === undefined ? {} : { choice: spawnedFor }) },
      reviewerIds: ['ag1'],
    })
    const OPEN = { number: 1, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false }

    test('a reviewer spawned for another name than the choice takes no brief: it is let go as model switch and stopped, and the brief goes to a spawn on the choice', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched('sonnet'), spawnModels: [SONNET], reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['sonnet'])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2', choice: 'sonnet' })
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: 'sonnet', model_resolved: SONNET })
    })

    test('a review in progress at the switch finishes on its old model, and the next dispatch lets that reviewer go, stops it and spawns on the new model', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { ...switched('sonnet'), review: OPEN }, spawnModels: [SONNET], reviewerIds: ['ag2'] })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', model_configured: 'haiku', model_resolved: HAIKU })
      expect(stopped(seen)).toEqual([])
      await workerTurn($, 'Second.')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['sonnet'])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: 'sonnet' })
    })

    test('the stop is checked against the agent list and issued once more, as other stops are', ON, async ($, on) => {
      const listed = [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }]
      const seen = engine(on, { stateSeed: switched('sonnet'), reviewerIds: ['ag2'], agentsAfterStops: stops => (stops >= 2 ? [] : listed) })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1', 'ag1'])
    })

    test('a dispatch that plans no brief lets nothing go: the reviewer is judged only where a brief is planned', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched('sonnet') })
      await $.classic.Stop(stop)
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', choice: 'haiku' })
    })

    test('with no switch a stored reviewer takes every brief across several dispatches, a context-suffixed full id included, whatever form its resolved model takes', ON, async ($, on) => {
      const SUFFIXED = 'claude-opus-4-6[1m]'
      const seen = engine(on, { store: { lastModel: SUFFIXED }, catalog: { 'a-cc.json': catalogFile([...CATALOG_IDS, SUFFIXED]) }, spawnModels: ['claude-opus-4-6'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await workerTurn($, 'Second.')
      await turnEnded($, 'ag1', 'Nothing to note.')
      await workerTurn($, 'Third.')
      await turnEnded($, 'ag1', 'Nothing to note.')
      await drained()
      expect(spawnedModels(seen)).toEqual([SUFFIXED])
      expect(stopped(seen)).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored', model_configured: SUFFIXED, model_resolved: 'claude-opus-4-6' })
      expect(logOf(seen, LOG_3)).toMatchObject({ brief_to: 'stored', model_configured: SUFFIXED })
      expect(seen.storeReads.filter(key => key === 'modelIds')).toEqual([])
    })

    test('with no switch the dispatch reads no stored ids, whatever the reviewer\'s alias resolved to', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      const reads = seen.storeReads.length
      await workerTurn($, 'Second.')
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(seen.storeReads.length).toBe(reads)
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored' })
    })

    test('two names whose stored ids are equal run one model: the reviewer takes the brief, and the route does not change', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(HAIKU), store: { modelIds: { haiku: HAIKU } } })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(spawnedModels(seen)).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored', model_configured: 'haiku' })
    })

    test('a reviewer that runs the id the choice names is kept, whatever the stored ids say its own name resolves to', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(HAIKU), store: { modelIds: { haiku: 'claude-haiku-5-4' } } })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(spawnedModels(seen)).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored', model_configured: 'haiku', model_resolved: HAIKU })
    })

    test('a reviewer that runs another id than the choice names is let go, though the stored ids say its own name resolves to the choice\'s id', ON, async ($, on) => {
      const NEWER = 'claude-haiku-5-6'
      const seen = engine(on, { stateSeed: switched(NEWER), store: { modelIds: { haiku: NEWER } }, spawnModels: [NEWER], reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual([NEWER])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: NEWER, model_resolved: NEWER })
    })

    test('a full id the reviewer runs is compared by itself: no stored ids are read, so an unreadable store is not even asked', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(HAIKU), storeReadFails: true })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.storeReads.filter(key => key === 'modelIds')).toEqual([])
      expect(debugLines(seen, 'store read of the model ids failed')).toEqual([])
    })

    test('a reviewer whose spawn result has not landed is judged by its names: with the id of its name unknown, another name lets it go', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(HAIKU, 'haiku', ''), reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(spawnedModels(seen)).toEqual([HAIKU])
    })

    test('with the id of the choice\'s name unknown, the reviewer is let go', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched('sonnet'), store: { modelIds: { haiku: HAIKU } }, reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
    })

    test('stored ids that cannot be read leave the names of a reviewer whose spawn result has not landed to decide, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(HAIKU, 'haiku', ''), store: { modelIds: { haiku: HAIKU } }, storeReadFails: true, reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(debugLines(seen, 'store read of the model ids failed').length).toBe(1)
    })

    test('stored ids that cannot be read give an alias choice no id, so the reviewer is let go, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched('haiku', HAIKU), store: { modelIds: { haiku: HAIKU } }, storeReadFails: true, reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(debugLines(seen, 'store read of the model ids failed').length).toBe(1)
    })

    test('a conversation with no choice yet has switched nothing', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched(undefined, 'sonnet') })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(stopped(seen)).toEqual([])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored' })
    })

    test('a reviewer stored before choices existed ran the default: it takes a brief for haiku', ON, async ($, on) => {
      const kept = engine(on, { stateSeed: switched('haiku', undefined) })
      await workerTurn($)
      await drained()
      expect(stopped(kept)).toEqual([])
      expect(kept.conversation.reviewer).toMatchObject({ id: 'ag1' })
    })

    test('a reviewer stored before choices existed is let go for another model', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: switched('sonnet', undefined), reviewerIds: ['ag2'] })
      await workerTurn($)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
    })
  })

  describe('/auditor model', () => {
    const lines = (text: string | undefined): string[] => (text ?? '').split('\n')

    test('answers with the model the reviewer runs on and every choice, the current one, the default and each Fable marked', ON, async ($, on) => {
      engine(on)
      const text = await run($, 'model')
      expect(lines(text)[0]).toBe('Reviewer model: haiku')
      expect(lines(text)[1]).toBe('Choices:')
      expect(lines(text)).toContain('  haiku (current, default)')
      expect(lines(text)).toContain('  fable (Fable)')
      expect(lines(text).some(line => line.startsWith('  claude-fable-5-2 (Fable'))).toBe(true)
      for (const id of CATALOG_IDS) expect(lines(text).some(line => line.startsWith(`  ${id}`))).toBe(true)
      expect(lines(text).slice(-1)).toEqual(['Set one with /auditor model <name>.'])
    })

    test('in a fresh install, with no id stored, no alias carries a cost mark, the default included', ON, async ($, on) => {
      engine(on)
      expect(lines(await run($, 'model')).slice(2, 6)).toEqual(['  haiku (current, default)', '  sonnet', '  opus', '  fable (Fable)'])
    })

    // The ids here are ones the price table never covers, so the test holds as the table grows.
    test('a choice whose id is outside the price table is marked cost unknown, and one the table prices is not', ON, async ($, on) => {
      engine(on, { catalog: { 'a-cc.json': catalogFile(['claude-haiku-5-5', 'claude-unpriced-1-1']) }, store: { modelIds: { haiku: HAIKU, sonnet: 'claude-unpriced-2-2' } } })
      const text = await run($, 'model')
      expect(lines(text)).toContain('  haiku (current, default)')
      expect(lines(text)).toContain('  sonnet (cost unknown)')
      expect(lines(text)).toContain('  claude-haiku-5-5')
      expect(lines(text)).toContain('  claude-unpriced-1-1 (cost unknown)')
    })

    test('a bare read in a conversation with no choice takes the last model set and keeps it: the next spawn runs on it, whatever the last model set has become', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' } })
      expect(lines(await run($, 'model'))[0]).toBe('Reviewer model: sonnet')
      expect(seen.conversation.choice).toBe('sonnet')
      seen.store['lastModel'] = 'opus'
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['sonnet'])
    })

    test('a bare read with nothing stored takes haiku and keeps it, and writes nothing', ON, async ($, on) => {
      const seen = engine(on)
      expect(lines(await run($, 'model'))[0]).toBe('Reviewer model: haiku')
      expect(seen.conversation.choice).toBe('haiku')
      expect(seen.storeWrites).toEqual([])
    })

    test('a bare read in a conversation that holds a choice shows it and changes nothing, whatever the last model set is', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      seen.store['lastModel'] = 'opus'
      const writes = seen.storeWrites.length
      expect(lines(await run($, 'model'))[0]).toBe('Reviewer model: sonnet')
      expect(seen.conversation.choice).toBe('sonnet')
      expect(seen.storeWrites.length).toBe(writes)
    })

    test('a bare read whose store cannot be read answers haiku, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { storeReadFails: true })
      expect(lines(await run($, 'model'))[0]).toBe('Reviewer model: haiku')
      expect(debugLines(seen, 'store read of the last model set failed').length).toBe(1)
    })

    test('an offered name typed in another case sets the choice in the list\'s spelling, answers with it, and stores it as the last model set; the next review spawns on it', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: ['claude-opus-5-5'] })
      const text = await run($, 'model OPUS')
      expect(lines(text)[0]).toBe('Set: the next review runs on opus.')
      expect(lines(text)[1]).toBe('Reviewer model: opus')
      expect(lines(text)).toContain('  opus (current)')
      expect(seen.conversation.choice).toBe('opus')
      expect(seen.store['lastModel']).toBe('opus')
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['opus'])
    })

    test('a full id typed in another case, with spaces around the command, is set in the list\'s spelling, and the spawn reaches the engine with it', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: ['claude-opus-4-6'] })
      await run($, '  Model   CLAUDE-OPUS-4-6 ')
      expect(seen.conversation.choice).toBe('claude-opus-4-6')
      expect(seen.store['lastModel']).toBe('claude-opus-4-6')
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['claude-opus-4-6'])
    })

    test('the Fable entry is set and stored as the last model set, and a new session then takes Fable at its first spawn', ON, async ($, on) => {
      const seen = engine(on)
      const text = await run($, 'model fable')
      expect(lines(text)[1]).toBe('Reviewer model: fable')
      expect(lines(text)).toContain('  fable (current, Fable)')
      expect(seen.store['lastModel']).toBe('fable')
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      expect(seen.conversation.choice).toBeUndefined()
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['fable'])
    })

    test('a Fable id the catalog lists is set and stored as the last model set like the alias, and a new session then spawns on it through the hook', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: ['claude-fable-5-2'] })
      expect(lines(await run($, 'model claude-fable-5-2')).some(line => line.startsWith('  claude-fable-5-2 (current, Fable'))).toBe(true)
      expect(seen.store['lastModel']).toBe('claude-fable-5-2')
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['claude-fable-5-2'])
      expect(seen.conversation.choice).toBe('claude-fable-5-2')
    })

    test('a name the list does not offer changes nothing and answers with the choices', ON, async ($, on) => {
      const seen = engine(on)
      const text = await run($, 'model nosuch')
      expect(lines(text)[0]).toBe('No model is named nosuch: nothing was set.')
      expect(lines(text)[1]).toBe('Reviewer model: haiku')
      expect(lines(text)).toContain('  sonnet')
      expect(seen.conversation?.choice).toBeUndefined()
      expect(seen.storeWrites).toEqual([])
    })

    test('a name of several words is one name, and is not offered', ON, async ($, on) => {
      const seen = engine(on)
      expect(lines(await run($, 'model claude opus'))[0]).toBe('No model is named claude opus: nothing was set.')
      expect(seen.storeWrites).toEqual([])
    })

    test('a set whose store write fails still changes the conversation\'s choice, and the failure is recorded', ON, async ($, on) => {
      const seen = engine(on, { storeWriteFails: true })
      expect(lines(await run($, 'model sonnet'))[1]).toBe('Reviewer model: sonnet')
      expect(seen.conversation.choice).toBe('sonnet')
      expect(debugLines(seen, 'store write of the last model set failed').filter(line => line.includes('store full')).length).toBe(1)
    })

    test('a store whose every call never answers holds nothing: the set lands once the bound has passed, and the failures are recorded', ON, async ($, on) => {
      const seen = engine(on, { storeHangs: true, boundsPass: true })
      expect(lines(await run($, 'model sonnet'))[1]).toBe('Reviewer model: sonnet')
      expect(seen.conversation.choice).toBe('sonnet')
      expect(debugLines(seen, 'store write of the last model set failed: Error: no answer within 1000 ms').length).toBe(1)
      seen.storeHold.open()
    })

    test('switching off and on again keeps the choice, and a set while off is kept', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model sonnet')
      await run($, 'off')
      await run($, 'on')
      expect(seen.conversation.choice).toBe('sonnet')
      expect(lines(await run($, 'model'))[0]).toBe('Reviewer model: sonnet')
      await run($, 'off')
      await run($, 'model opus')
      expect(seen.conversation).toMatchObject({ off: true, choice: 'opus' })
      await run($, 'on')
      expect(seen.conversation).toMatchObject({ off: false, choice: 'opus' })
    })

    test('with no catalog the choices are the four aliases, and the missing catalog is recorded', ON, async ($, on) => {
      const seen = engine(on, { catalog: 'none' })
      expect(lines(await run($, 'model'))).toEqual(['Reviewer model: haiku', 'Choices:', '  haiku (current, default)', '  sonnet', '  opus', '  fable (Fable)', 'Set one with /auditor model <name>.'])
      expect(debugLines(seen, 'model catalog listing failed').length).toBe(1)
    })

    test('availableModels filters the choices, and moves the default, and so the model a bare read takes, off haiku', ON, async ($, on) => {
      const seen = engine(on, { available: ['opus', 'claude-opus-4-6'] })
      const rows = lines(await run($, 'model'))
      expect(rows.slice(0, 3)).toEqual(['Reviewer model: opus', 'Choices:', '  opus (current, default)'])
      expect(rows[3]).toMatch(/^ {2}claude-opus-4-6( \(|$)/)
      expect(rows.slice(4)).toEqual(['Set one with /auditor model <name>.'])
      expect(seen.conversation.choice).toBe('opus')
    })

    test('a name the filter removed is not offered', ON, async ($, on) => {
      const seen = engine(on, { available: ['opus'] })
      expect(lines(await run($, 'model sonnet'))[0]).toBe('No model is named sonnet: nothing was set.')
      expect(seen.storeWrites).toEqual([])
    })

    test('the registration names the model in its hint and its description, and an argument the command does not take answers the usage', ON, async ($, on) => {
      const seen = engine(on)
      await started($)
      const registered = seen.commands.find(c => c.name === 'auditor')
      expect(registered.argumentHint).toBe('[on|off|memory|state|model [name]]')
      expect(registered.description).toContain('model')
      expect(await run($, 'modelfoo')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
      expect(await run($, 'on model')).toBe('Usage: /auditor [on|off|memory|state|model [name]]')
    })
  })

  describe('a switch through /auditor model', () => {
    const SONNET = 'claude-sonnet-5-5'
    const stopped = (seen: any): string[] => seen.stops.map((s: any) => s.task_id)
    const listedIdle = [{ id: 'ag1', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }]

    test('an idle stored reviewer on haiku is stopped when another offered model is set, and let go as model switch; the next review spawns on the new model and logs that route', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU, SONNET], reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', choice: 'haiku' })
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(seen.conversation).toMatchObject({ choice: 'sonnet', lastLetGo: 'model switch' })
      expect(seen.conversation.reviewer).toBeUndefined()
      await workerTurn($, 'Second.')
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['haiku', 'sonnet'])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: 'sonnet', model_resolved: SONNET })
    })

    test('the stop at the switch is checked against the agent list and issued once more, as other stops are', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'], agentsAfterStops: stops => (stops >= 2 ? [] : listedIdle) })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual(['ag1', 'ag1'])
    })

    test('a review in progress finishes on its old model, and the next dispatch lets that reviewer go, stops it and spawns on the new model', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU, SONNET], reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', choice: 'haiku' })
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', model_configured: 'haiku', model_resolved: HAIKU })
      expect(stopped(seen)).toEqual([])
      await workerTurn($, 'Second.')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['haiku', 'sonnet'])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: 'sonnet' })
    })

    test('a spawn in flight at the switch completes its review on the old model, and the next review does not go to it', ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, spawnModels: [HAIKU, SONNET], reviewerIds: ['ag1', 'ag2'] })
      const ending = workerTurn($)
      await held.reached
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual([])
      held.land()
      await ending
      await drained()
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'complete', model_configured: 'haiku' })
      await workerTurn($, 'Second.')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      await turnEnded($, 'ag2', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['haiku', 'sonnet'])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'spawn: model switch', model_configured: 'sonnet' })
    })

    test('two offered names whose stored ids are equal: switching from one to the other stops nothing and changes no route', ON, async ($, on) => {
      const seen = engine(on, { store: { modelIds: { haiku: HAIKU } }, spawnModels: [HAIKU] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, `model ${HAIKU}`)
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation).toMatchObject({ choice: HAIKU, reviewer: { id: 'ag1', choice: 'haiku' } })
      await workerTurn($, 'Second.')
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(spawnedModels(seen)).toEqual(['haiku'])
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored', model_configured: 'haiku' })
    })

    test('switching to the id the reviewer runs stops nothing, whatever the stored ids say its own name resolves to', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      seen.store['modelIds'] = { haiku: 'claude-haiku-5-4' }
      await run($, `model ${HAIKU}`)
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation).toMatchObject({ choice: HAIKU, reviewer: { id: 'ag1', choice: 'haiku' } })
    })

    test('switching to the id a reviewer\'s name now resolves to stops a reviewer that runs another id, though the stored ids say the two are one', ON, async ($, on) => {
      const NEWER = 'claude-haiku-5-6'
      const seen = engine(on, { catalog: { 'a-cc.json': catalogFile([...CATALOG_IDS, NEWER]) }, spawnModels: [HAIKU], reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      seen.store['modelIds'] = { haiku: NEWER }
      await run($, `model ${NEWER}`)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(seen.conversation).toMatchObject({ choice: NEWER, lastLetGo: 'model switch' })
    })

    test('with the id of the reviewer\'s name unknown, switching to another name lets the reviewer go', ON, async ($, on) => {
      const seen = engine(on, { reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, `model ${HAIKU}`)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(seen.conversation).toMatchObject({ choice: HAIKU, lastLetGo: 'model switch' })
    })

    test('with the id of the new name unknown, switching to it lets the reviewer go', ON, async ($, on) => {
      const seen = engine(on, { store: { modelIds: { haiku: HAIKU } }, spawnModels: [HAIKU], reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
    })

    test('stored ids that cannot be read leave the names to decide, and the failure is recorded once', ON, async ($, on) => {
      const seen = engine(on, { storeReadFails: true, reviewerIds: ['ag1', 'ag2'] })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, `model ${HAIKU}`)
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
      expect(debugLines(seen, 'store read of the model ids failed').length).toBe(1)
    })

    test('in a conversation with no choice yet and no last model set, setting haiku stops nothing and records haiku', ON, async ($, on) => {
      const seen = engine(on)
      await run($, 'model haiku')
      await drained()
      expect(seen.conversation.choice).toBe('haiku')
      expect(seen.store['lastModel']).toBe('haiku')
      expect(stopped(seen)).toEqual([])
      await workerTurn($)
      expect(spawnedModels(seen)).toEqual(['haiku'])
    })

    test('a reviewer stored before choices existed ran the default: setting haiku stops nothing, and another model stops it', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { dispatches: 1, reviewer: { id: 'ag1', model: 'm' }, reviewerIds: ['ag1'] } })
      await run($, 'model haiku')
      await drained()
      expect(stopped(seen)).toEqual([])
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1' })
      await run($, 'model sonnet')
      await drained()
      expect(stopped(seen)).toEqual(['ag1'])
    })

    test('setting the model the reviewer already runs stops nothing, and a bare read changes no route', ON, async ($, on) => {
      const seen = engine(on)
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await run($, 'model haiku')
      await run($, 'model')
      await drained()
      expect(stopped(seen)).toEqual([])
      await workerTurn($, 'Second.')
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(logOf(seen, LOG_2)).toMatchObject({ brief_to: 'stored' })
    })
  })

  describe('the stored ids', () => {
    test('a spawn result naming a full id for haiku stores that pair', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU] })
      await turn($)
      expect(seen.store['modelIds']).toEqual({ haiku: HAIKU })
    })

    test('a result naming an alias, or a model that is no full id, leaves the store as it was', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: ['haiku'], store: { modelIds: { sonnet: 'claude-sonnet-5-5' } } })
      await turn($)
      expect(seen.storeWrites).toEqual([])
      expect(seen.store['modelIds']).toEqual({ sonnet: 'claude-sonnet-5-5' })
    })

    test('a pair already stored is not written again', ON, async ($, on) => {
      const same = engine(on, { spawnModels: [HAIKU], store: { modelIds: { haiku: HAIKU } } })
      await turn($)
      expect(same.storeWrites).toEqual([])
    })

    test('a store that fails to write is recorded, and the review goes on', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU], storeWriteFails: true })
      await turn($)
      await reviewed($, HANDBACK('Nothing to note.'), 'ag1')
      expect(debugLines(seen, 'store write of the model ids failed').filter(line => line.includes('store full')).length).toBe(1)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', model: HAIKU, choice: 'haiku' })
    })
  })

  describe('the compaction\'s price', () => {
    test('a reviewer is priced at its own resolved model when it compacts, after the conversation has spawned on another choice and for a former reviewer from before a /clear', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU, 'claude-opus-4-6'], reviewerIds: ['ag1', 'ag2'], compactUsage: COMPACT_USAGE })
      await turn($)
      await cleared($, seen)
      await run($, 'model opus')
      await turn($, 'after the clear')
      expect(seen.conversation.reviewerModels).toEqual({ ag1: HAIKU, ag2: 'claude-opus-4-6' })
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag2', choice: 'opus' })
      await $.session.compact(compacting('ag1'))
      expect(seen.conversation.unpriced).toEqual([])
      expect(closeTo(seen.conversation.spent, 0.01)).toBe(true)
    })

    test('a compaction by a reviewer whose resolved model is outside the price table makes the cost read unknown for that model', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: ['claude-unpriced-1-1'], compactUsage: COMPACT_USAGE })
      await turn($)
      await $.session.compact(compacting('ag1'))
      expect(seen.conversation.spent).toBe(0)
      expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
    })

    test('a reviewer with no recorded model and no choice makes the cost read unknown for a named model, not a blank', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { reviewer: { id: 'ag1', model: '' }, reviewerIds: ['ag1'] }, compactUsage: COMPACT_USAGE })
      await $.session.compact(compacting('ag1'))
      expect(seen.conversation.unpriced).toEqual(['an unknown model'])
    })

    test('a reviewer adopted before its result landed takes the id its choice gets from the stored ids', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { reviewer: { id: 'ag1', model: '', choice: 'haiku' }, reviewerIds: ['ag1'] }, store: { modelIds: { haiku: HAIKU } }, compactUsage: COMPACT_USAGE })
      await $.session.compact(compacting('ag1'))
      expect(seen.conversation.unpriced).toEqual([])
      expect(closeTo(seen.conversation.spent, 0.01)).toBe(true)
    })

    test('a store that cannot be read leaves such a reviewer\'s compaction unknown, and is recorded', ON, async ($, on) => {
      const seen = engine(on, { stateSeed: { reviewer: { id: 'ag1', model: '', choice: 'haiku' }, reviewerIds: ['ag1'] }, storeReadFails: true, compactUsage: COMPACT_USAGE })
      await $.session.compact(compacting('ag1'))
      expect(seen.conversation.unpriced).toEqual(['an unknown model'])
      expect(debugLines(seen, 'store read of the model ids failed').length).toBe(1)
    })

    test('a reviewer whose model is recorded reads no store at all', ON, async ($, on) => {
      const seen = engine(on, { spawnModels: [HAIKU], compactUsage: COMPACT_USAGE })
      await turn($)
      const reads = seen.storeReads.length
      await $.session.compact(compacting('ag1'))
      expect(seen.storeReads.length).toBe(reads)
    })
  })

  describe('the choice a review\'s log names', () => {
    test('a review that lapses with no start logs the choice of the spawn in flight', ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { store: { lastModel: 'sonnet' }, spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag1', 'ag2'] })
      await $.prompt.submit(COMPOSER('fix'))
      const stopping = $.classic.Stop(stop)
      await held.reached
      seen.clock += TEN_MINUTES + 1
      await $.prompt.submit(HELPER)
      await $.classic.Stop(stop)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer spawn did not settle in 10 minutes', model_configured: 'sonnet', model_resolved: null })
      held.land()
      await stopping
      await drained()
    })

    test('a review that lapses with its reviewer logs the reviewer\'s choice and model', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'sonnet' }, spawnModels: ['claude-sonnet-5-5'], reviewerIds: ['ag1', 'ag2'] })
      await turn($)
      await mainTurnEnd($)
      seen.clock += TEN_MINUTES + 1
      await $.prompt.submit(HELPER)
      await $.classic.Stop(stop)
      await drained()
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'reviewer did not finish in 10 minutes', model_configured: 'sonnet', model_resolved: 'claude-sonnet-5-5' })
    })

    test('a review given back to a stopped session logs its reviewer\'s choice', ON, async ($, on) => {
      const refused = engine(on, { store: { lastModel: 'sonnet' }, sendFails: 'ag1', refusal: 'The main conversation was not messaged: the session was stopped and nobody has sent input since.' })
      await workerTurn($)
      await $.turn.complete(TURN_END('ag1', 'Nothing to note.'))
      await $.prompt.submit(COMPOSER('more'))
      await step($, 'working')
      await $.classic.Stop(stop)
      expect(logOf(refused, LOG_2)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped', model_configured: 'sonnet' })
    })

    test('a review given back because its spawn was refused logs the conversation\'s choice', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'opus' }, spawnDeniesFrom: 1, spawnDenyReason: 'Agent "auditor-reviewer" was not spawned: the session was stopped and nobody has sent input since.' })
      await turn($, 'first')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', reason: 'given back: the session was stopped', model_configured: 'opus', model_resolved: null })
    })

    test('a review dropped by the toggle logs its reviewer\'s choice', ON, async ($, on) => {
      const toggled = engine(on, { store: { lastModel: 'sonnet' } })
      await turn($)
      await run($, 'off')
      expect(logOf(toggled, LOG_1)).toMatchObject({ status: 'incomplete', model_configured: 'sonnet' })
    })

    test('a review dropped at a session end logs its reviewer\'s choice', ON, async ($, on) => {
      const seen = engine(on, { store: { lastModel: 'opus' } })
      await turn($)
      await $.session.end({ reason: 'clear', sessionId: 's1' } as any)
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', model_configured: 'opus' })
    })

    test('a review with no reviewer, no spawn and no choice logs model_configured null', ON, async ($, on) => {
      const held = gate()
      const reached = gate()
      const seen = engine(on, { getHold: { when: (c: any) => c?.review !== undefined, until: held.until, reached: reached.open } })
      await $.prompt.submit(COMPOSER('fix'))
      const stopping = $.classic.Stop(stop)
      await reached.until
      await run($, 'off')
      expect(logOf(seen, LOG_1)).toMatchObject({ status: 'incomplete', model_configured: null, model_resolved: null })
      held.open()
      await stopping
      expect(seen.spawns.filter((s: any) => typeOf(s) === 'auditor:reviewer')).toEqual([])
    })
  })
})

// What a /clear carries: the reset the session end computes, but for the spawns still in flight, which the new conversation starts without. Every test runs its /clear as the engine does, with the conversation emptied between the session end and the new session's start (`cleared`), so it checks the carry and not a state the engine would have emptied.
describe('a /clear carries the session end\'s reset', () => {
  const run = async ($: any, args = ''): Promise<string | undefined> => (await $.command.run({ command: 'auditor', args })).text
  // The first line of the command's answer: the label the footer draws.
  const label = async ($: any, args = ''): Promise<string | undefined> => (await run($, args))?.split('\n')[0]
  // A worker turn the user starts and ends: its Stop dispatches a review.
  const turn = async ($: any, ask = 'fix the parser') => {
    await $.prompt.submit(COMPOSER(ask))
    await $.classic.Stop(stop)
  }
  const reaps = (seen: any) => seen.timers.filter((t: any) => t.ms > 1000 && t.ms !== 90_000)

  test('a session switched off before a /clear reads off after it, in the footer and in /auditor: no review is dispatched until it is switched on, and the next turn end then dispatches one', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    const ui = await mountMode($)
    expect(await label($, 'off')).toBe('auditor off')
    await cleared($, seen)
    await buttonReads(ui, 'off')
    expect(await label($)).toBe('auditor off')
    await turn($)
    expect(seen.spawns.length).toBe(0)
    expect(await label($, 'on')).toBe('auditor on')
    await buttonReads(ui, 'on')
    await turn($, 'after on')
    expect(seen.spawns.length).toBe(1)
  })

  test('a session on before a /clear is on after it, and its next turn end dispatches a review', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    const ui = await mountMode($)
    await cleared($, seen)
    await buttonReads(ui, 'on')
    expect(await label($)).toBe('auditor on')
    await turn($)
    expect(seen.spawns.length).toBe(1)
  })

  test('a session switched off before a session end with reason resume starts on at the start of source resume', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    const ui = await mountMode($)
    await run($, 'off')
    await $.session.end({ reason: 'resume', sessionId: 's1' } as any)
    emptyConversation(seen)
    await startOf($, 'resume')
    await buttonReads(ui, 'on')
    await turn($)
    expect(seen.spawns.length).toBe(1)
  })

  test('a carried conversation is used once: a second start of source clear, with no session end between, starts on', ON, async ($, on) => {
    const seen = engine(on)
    otherMods(on)
    const ui = await mountMode($)
    await run($, 'off')
    await cleared($, seen)
    await buttonReads(ui, 'off')
    emptyConversation(seen)
    await startOf($, 'clear')
    await buttonReads(ui, 'on')
  })

  // The session is switched off, ended with reason clear and emptied; its second end with no start between then reads the state while `readFails` says whether the read fails, and the next start has source clear.
  const endedTwice = async ($: any, on: any, readFails: boolean) => {
    const failing = { on: false }
    const seen = engine(on, { conversationReadFailsWhen: () => failing.on })
    await run($, 'off')
    await endOfClear($)
    emptyConversation(seen)
    failing.on = readFails
    await endOfClear($)
    failing.on = false
    emptyConversation(seen)
    await startOf($, 'clear')
    return seen
  }

  test('a second /clear end with no start between, whose state read fails, leaves the first end\'s conversation for the next clear start: off, with the first end\'s moved-on epoch', ON, async ($, on) => {
    const seen = await endedTwice($, on, true)
    expect(debugLines(seen, 'session end failed').length).toBe(1)
    expect(seen.conversation).toMatchObject({ off: true, epoch: 2 })
  })

  test('a second /clear end with no start between, whose state read answers, carries the second end\'s conversation: the last run stands', ON, async ($, on) => {
    const seen = await endedTwice($, on, false)
    expect(debugLines(seen, 'session end failed')).toEqual([])
    expect(seen.conversation).toMatchObject({ off: false, epoch: 1 })
  })

  test('a reset whose change runs again, since another write landed first, carries the conversation its last run computed', ON, async ($, on) => {
    const armed = { on: false }
    const landed = gate()
    const reached = gate()
    const seen = engine(on, { holdWrite: { when: () => armed.on, until: landed.until, reached: reached.open } })
    armed.on = true
    const ending = endOfClear($)
    await reached.until
    await run($, 'off')
    landed.open()
    await ending
    emptyConversation(seen)
    await startOf($, 'clear')
    expect(seen.conversation).toMatchObject({ off: true, epoch: 2 })
  })

  test('a /clear whose reset write is refused after its callback computed the reset is off after the /clear, and carries the moved-on epoch', ON, async ($, on) => {
    const seen = engine(on)
    await run($, 'off')
    seen.stateWritesFailAt = seen.stateWriteAttempts + 1
    await endOfClear($)
    expect(debugLines(seen, 'session end failed').length).toBe(1)
    emptyConversation(seen)
    await startOf($, 'clear')
    expect(seen.conversation).toMatchObject({ off: true, epoch: 2 })
  })

  test('a clear start writes the carried conversation whole: the markers a pre-/clear spawn hook left in the emptied state before it are not kept', ON, async ($, on) => {
    const held = heldSpawn()
    const seen = engine(on, { spawnHold: { ...held.hold, to: 1 } })
    const dispatching = workerTurn($)
    await held.reached
    await endOfClear($)
    emptyConversation(seen)
    held.land()
    await dispatching
    await drained()
    // The hook and the landing wrote into the emptied state, so the state the start finds holds the spawn's marker.
    expect(seen.conversation.reviewerIds).toEqual(['ag1'])
    await startOf($, 'clear')
    expect(seen.conversation.reviewerIds).toEqual([])
    expect(seen.conversation).toMatchObject({ epoch: 1, dispatches: 1 })
  })

  test('the new conversation holds nothing the reset drops: no open review, held note, record entry, memory entry, standing quote, brief in flight, tally or mark of the worker\'s turn', ON, async ($, on) => {
    const seen = engine(on, {
      stateSeed: {
        dispatches: 3,
        epoch: 5,
        review: { number: 3, record: ['[1] USER: fix\n\n'], dispatchedAt: 1000, nothingWakes: false },
        pendingNotes: [{ number: 2, text: 'a.ts:4 held.' }],
        record: { blocks: ['[1] USER: more\n\n'] },
        memory: [{ number: 1, text: 'a.ts:4 note.' }],
        standing: [{ role: true, text: 'You are the manager of acme.' }],
        briefsInFlight: ['a brief'],
        spent: 0.5,
        reviews: 2,
        notes: 1,
        last: { at: 1, note: true },
        unpriced: ['claude-unpriced-1-1'],
        midTurn: true,
        interrupted: true,
        turnStart: 'user',
        lastMessage: 'Done.',
        transcript: '/tmp/old.jsonl',
      },
    })
    await cleared($, seen)
    expect(seen.conversation.review).toBeUndefined()
    expect(seen.conversation.last).toBeUndefined()
    expect(seen.conversation).toMatchObject({ pendingNotes: [], record: { blocks: [] }, memory: [], standing: [], briefsInFlight: [], spent: 0, reviews: 0, notes: 0, midTurn: false, interrupted: false, turnStart: null, lastMessage: '', transcript: '/tmp/w.jsonl' })
    expect(seen.conversation.unpriced).toEqual([])
    expect(seen.conversation).toMatchObject({ epoch: 6, dispatches: 3, dispatchesAtPrompt: 3 })
  })

  test('a pre-/clear reviewer\'s late compaction is still told what the reviewer keeps', ON, async ($, on) => {
    const seen = engine(on)
    await workerTurn($)
    await cleared($, seen)
    await $.session.compact({ trigger: 'plugin', messages: [{ role: 'user', text: 'fix the parser', toolUses: [] }], agentId: 'ag1' } as any)
    expect(seen.compactions[0].instructions.startsWith('You are the auditor reviewer. Keep:')).toBe(true)
  })

  for (const [when, prepare, epoch] of [
    ['in a session never switched', async (_$: any) => undefined, 0],
    ['after a switch off and on', async ($: any) => { await run($, 'off'); await run($, 'on') }, 2],
  ] as const) {
    test(`a dispatch planned before a /clear ${when} and settling after it makes no review, reviewer or epoch change in the new conversation: no review is opened, closed or numbered, the stored reviewer stays and the epoch stands`, ON, async ($, on) => {
      const held = heldSpawn()
      const seen = engine(on, { spawnHold: { ...held.hold, to: 1 }, reviewerIds: ['ag2'] })
      await prepare($)
      const dispatching = workerTurn($)
      await held.reached
      await cleared($, seen)
      await workerTurn($, 'Second.')
      expect(seen.conversation).toMatchObject({ epoch: epoch + 1, reviewer: { id: 'ag2' }, review: { number: 2 } })
      held.land()
      await dispatching
      await drained()
      expect(seen.conversation).toMatchObject({ epoch: epoch + 1, reviewer: { id: 'ag2' }, review: { number: 2 } })
      expect(seen.conversation.reviewerIds).toContain('ag1')
    })
  }

  test('a spawn still in flight at a /clear leaves the new conversation with none: the next reviewer left idle is reaped, a listed reviewer the state knows is swept, and the spawn, when it lands, is a former reviewer', ON, async ($, on) => {
    const firstLands = gate()
    const firstReached = gate()
    const seen = engine(on, {
      spawnHold: [{ until: firstLands.until, reached: firstReached.open, result: { model: 'm', agentId: 'ag1' } }],
      reviewerIds: ['ag2'],
      agentsAfterStops: stops => (stops === 0 ? [{ id: 'ag0', name: 'auditor-reviewer', type: 'auditor:reviewer', status: 'idle', spawnedBy: 'auditor' }] : []),
      stateSeed: { reviewerIds: ['ag0'], reviewerNames: ['auditor-reviewer'] },
    })
    const first = workerTurn($)
    await firstReached.until
    await cleared($, seen)
    expect(seen.conversation.spawnsInFlight).toEqual([])
    await workerTurn($, 'Second.')
    await turnEnded($, 'ag2', 'Nothing to note.')
    await drained()
    expect(debugLines(seen, 'sweeping idle reviewer')).toEqual(['auditor: sweeping idle reviewer ag0, which the state does not store'])
    expect(reaps(seen).length).toBe(1)
    reaps(seen)[0].fire()
    await drained()
    expect(seen.conversation.reviewer).toBeUndefined()
    expect(seen.conversation.lastLetGo).toBe('reaped idle')
    expect(seen.stops.map(s => s.task_id)).toEqual(['ag0', 'ag2'])
    firstLands.open()
    await first
    await drained()
    // A spawn's result reaches its hook alone and no entry crossed, so its landing has no id to stop: the marker its hook left makes it a former reviewer, and none is stored.
    expect(seen.conversation.reviewerIds).toContain('ag1')
    expect(seen.conversation.reviewer).toBeUndefined()
  })
})

// The model the next review runs on, as the footer's popup and `/auditor` show it: `reviewer model: <name>`, from the memo the load and each `/auditor` refresh, and the pair the stored reviewer holds.
describe('the reviewer model shown', () => {
  const HAIKU = 'claude-haiku-5-5'
  const OPUS = 'claude-opus-4-6'
  // A catalog that gives each of its ids its name.
  const NAMED = { 'a-cc.json': catalogFile(CATALOG_IDS, {}, CATALOG_NAMES) }
  const started = ($: any) => $.session.start({ cwd: '/', surface: null, isInteractive: true })
  const run = async ($: any, args = ''): Promise<string> => (await $.command.run({ command: 'auditor', args })).text
  const lines = (text: string): string[] => text.split('\n')
  const isModelRow = (text: string): boolean => text.startsWith('reviewer model: ')
  // The model row of an answer, or of the footer's popup drawn afresh; undefined where there is none.
  const answered = (text: string): string | undefined => lines(text).find(isModelRow)
  const footer = async ($: any): Promise<string | undefined> => (await popupTexts(await mountMode($))).find(isModelRow)
  // An engine with the catalog of `NAMED` whose session has started and whose load's refresh has finished.
  const loaded = async ($: any, on: any, opts: Opts = {}) => {
    const seen = engine(on, { catalog: NAMED, ...opts })
    otherMods(on)
    await started($)
    await drained()
    return seen
  }
  // The reads a redraw must not make, and the ledger's, which a redraw of a conversation with a tally does.
  const reads = (seen: ReturnType<typeof engine>) => ({ store: seen.storeReads.length, listings: seen.catalogLists.length, settings: seen.settingsReads, ledger: seen.ledgerReads })
  // Where every store call is held, each is bounded afresh by the call that follows it: the one-second bounds still waiting are let pass a few times over. The engine's `boundsPass` is no help there: it makes every bounded call late, the catalog's read too, and the names come from that read.
  const pastBounds = async (seen: ReturnType<typeof engine>): Promise<void> => {
    for (let round = 0; round < 5; round++) {
      await drained()
      for (const timer of seen.timers) if (timer.ms === 1000) timer.fire()
    }
  }

  describe('a conversation with no choice yet', () => {
    test('names the last model set the list offers, by its name, in /auditor and in the footer, and holds no choice afterwards', ON, async ($, on) => {
      const seen = await loaded($, on, { store: { lastModel: OPUS } })
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
      expect(answered(await run($))).toBe('reviewer model: Opus 4.6')
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
      expect(seen.conversation?.choice).toBeUndefined()
    })

    test('with nothing stored names haiku', ON, async ($, on) => {
      const seen = await loaded($, on)
      expect(await footer($)).toBe('reviewer model: haiku')
      expect(answered(await run($))).toBe('reviewer model: haiku')
      expect(seen.conversation?.choice).toBeUndefined()
    })

    test('names an alias as spelled when no spawn has resolved it', ON, async ($, on) => {
      await loaded($, on, { store: { lastModel: 'sonnet' } })
      expect(await footer($)).toBe('reviewer model: sonnet')
    })

    test('names haiku where the last model set is a model the catalog no longer lists', ON, async ($, on) => {
      await loaded($, on, { store: { lastModel: 'claude-gone-1-1' } })
      expect(await footer($)).toBe('reviewer model: haiku')
    })

    test('names the list\'s own default where availableModels moves it off haiku', ON, async ($, on) => {
      await loaded($, on, { available: ['sonnet', 'opus'] })
      expect(await footer($)).toBe('reviewer model: sonnet')
    })

    test('names the last model set a filter leaves, by its name', ON, async ($, on) => {
      await loaded($, on, { store: { lastModel: OPUS }, available: ['opus', OPUS] })
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
    })

    test('names the filter\'s default, not a last model set the filter removes', ON, async ($, on) => {
      await loaded($, on, { store: { lastModel: 'sonnet' }, available: ['opus', OPUS] })
      expect(await footer($)).toBe('reviewer model: opus')
    })
  })

  describe('after a switch while a review is open', () => {
    // A haiku reviewer that resolved to `HAIKU` is busy on its first review when the conversation is switched to `name`.
    const switchedWhileBusy = async ($: any, on: any, name: string) => {
      const seen = await loaded($, on, { spawnModels: [HAIKU] })
      await workerTurn($)
      expect(seen.conversation).toMatchObject({ choice: 'haiku', review: { number: 1 }, reviewer: { id: 'ag1', model: HAIKU, choice: 'haiku' } })
      await run($, `model ${name}`)
      expect(seen.conversation).toMatchObject({ choice: name, review: { number: 1 }, reviewer: { id: 'ag1', choice: 'haiku' } })
      return seen
    }

    test('the popup and /auditor name the new choice as spelled, with no id stored for it, and neither the old model nor its id', ON, async ($, on) => {
      await switchedWhileBusy($, on, 'sonnet')
      const answer = await run($)
      const popup = (await popupTexts(await mountMode($))).join('\n')
      expect(answered(answer)).toBe('reviewer model: sonnet')
      expect(answered(popup)).toBe('reviewer model: sonnet')
      for (const shown of [answer, popup]) for (const old of ['Haiku 5.5', 'haiku', HAIKU]) expect(shown).not.toContain(old)
    })

    test('the popup and /auditor name the new choice by its name where it is a full id', ON, async ($, on) => {
      await switchedWhileBusy($, on, OPUS)
      const answer = await run($)
      const popup = (await popupTexts(await mountMode($))).join('\n')
      expect(answered(answer)).toBe('reviewer model: Opus 4.6')
      expect(answered(popup)).toBe('reviewer model: Opus 4.6')
      for (const shown of [answer, popup]) for (const old of ['Haiku 5.5', 'haiku', HAIKU]) expect(shown).not.toContain(old)
    })

    test('the footer shows the new choice before any /auditor asks', ON, async ($, on) => {
      await switchedWhileBusy($, on, OPUS)
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
    })
  })

  describe('the id a spawn resolved to', () => {
    test('a first review on haiku that resolves to claude-haiku-5-5 shows its name as soon as its spawn stands in, and keeps it once the review settles', ON, async ($, on) => {
      const seen = await loaded($, on, { spawnModels: [HAIKU] })
      expect(await footer($)).toBe('reviewer model: haiku')
      await workerTurn($)
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', model: HAIKU, choice: 'haiku' })
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      expect(answered(await run($))).toBe('reviewer model: Haiku 5.5')
    })

    test('the redraws after the review settles add no store read, catalog listing or settings read', ON, async ($, on) => {
      const seen = await loaded($, on, { spawnModels: [HAIKU], stateSeed: { spent: 1 } })
      await workerTurn($)
      await turnEnded($, 'ag1', 'Nothing to note.')
      await drained()
      const before = reads(seen)
      for (let draw = 0; draw < 5; draw++) expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      const after = reads(seen)
      expect({ ...after, ledger: 0 }).toEqual({ ...before, ledger: 0 })
      // The ledger is read by every redraw of a conversation with a tally, so these redraws did run.
      expect(after.ledger).toBeGreaterThanOrEqual(before.ledger + 5)
    })

    test('with no catalog file the same review leaves the row at the spelling', ON, async ($, on) => {
      await loaded($, on, { catalog: 'none', spawnModels: [HAIKU] })
      await workerTurn($)
      expect(await footer($)).toBe('reviewer model: haiku')
      await turnEnded($, 'ag1', 'Nothing to note.')
      expect(await footer($)).toBe('reviewer model: haiku')
    })

    test('a catalog that names no id leaves the row at the spelling', ON, async ($, on) => {
      await loaded($, on, { catalog: { 'a-cc.json': catalogFile() }, spawnModels: [HAIKU] })
      await workerTurn($)
      expect(await footer($)).toBe('reviewer model: haiku')
    })

    test('with every store call held past its bound, a session starts and a first review resolves, and the footer names the model', ON, async ($, on) => {
      const seen = engine(on, { catalog: NAMED, storeHangs: true, spawnModels: [HAIKU] })
      otherMods(on)
      await started($)
      await pastBounds(seen)
      const ending = workerTurn($)
      await pastBounds(seen)
      await ending
      expect(seen.conversation.reviewer).toMatchObject({ id: 'ag1', model: HAIKU, choice: 'haiku' })
      expect(seen.store['modelIds']).toBeUndefined()
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      seen.storeHold.open()
    })

    test('the pair the stored reviewer holds is the newer resolution: it wins over the id the store held for the alias at load', ON, async ($, on) => {
      const seen = await loaded($, on, { store: { modelIds: { haiku: 'claude-haiku-4-5-20251001' } }, spawnModels: [HAIKU] })
      expect(await footer($)).toBe('reviewer model: Haiku 4.5')
      await workerTurn($)
      expect(seen.conversation.reviewer).toMatchObject({ choice: 'haiku', model: HAIKU })
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
    })

    test('a reviewer adopted before its result landed, whose spawn hook has named its model, shows that model\'s name from the model recorded for its id', ON, async ($, on) => {
      await loaded($, on, { stateSeed: { reviewer: { id: 'ag1', model: '', choice: 'haiku' }, reviewerIds: ['ag1'], reviewerModels: { ag1: HAIKU } } })
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      expect(answered(await run($))).toBe('reviewer model: Haiku 5.5')
    })

    test('a reviewer adopted before its result landed, with no model recorded for its id, shows the choice as spelled', ON, async ($, on) => {
      await loaded($, on, { stateSeed: { reviewer: { id: 'ag1', model: '', choice: 'haiku' }, reviewerIds: ['ag1'] } })
      expect(await footer($)).toBe('reviewer model: haiku')
    })

    test('a reviewer stored before choices existed, with no choice, ran the default, so the row names the model it resolved to', ON, async ($, on) => {
      await loaded($, on, { stateSeed: { reviewer: { id: 'ag1', model: HAIKU }, reviewerIds: ['ag1'] } })
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
      expect(answered(await run($))).toBe('reviewer model: Haiku 5.5')
    })

    test('a spawn that resolves to a name that is no full id gives the alias no id', ON, async ($, on) => {
      await loaded($, on, { spawnModels: ['haiku'] })
      await workerTurn($)
      expect(await footer($)).toBe('reviewer model: haiku')
    })

    test('a full-id choice is named by its own id, whatever its spawn resolved to', ON, async ($, on) => {
      await loaded($, on, { store: { lastModel: OPUS }, spawnModels: ['claude-opus-4-7'] })
      await workerTurn($)
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
    })

    test('a /clear lets go the stored reviewer, so the row reads the spelling until a bare /auditor reads the stored pair', ON, async ($, on) => {
      const seen = await loaded($, on, { spawnModels: [HAIKU] })
      await workerTurn($)
      expect(seen.store['modelIds']).toEqual({ haiku: HAIKU })
      await cleared($, seen)
      expect(seen.conversation).toMatchObject({ choice: 'haiku' })
      expect(seen.conversation.reviewer).toBeUndefined()
      expect(await footer($)).toBe('reviewer model: haiku')
      expect(answered(await run($))).toBe('reviewer model: Haiku 5.5')
      expect(await footer($)).toBe('reviewer model: Haiku 5.5')
    })

    test('a /clear carries a full-id choice, which the row names by its name', ON, async ($, on) => {
      const seen = await loaded($, on)
      await run($, `model ${OPUS}`)
      await cleared($, seen)
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
    })
  })

  describe('a name the catalog gives to more than one id', () => {
    const SHARED = { 'a-cc.json': catalogFile(CATALOG_IDS, {}, { ...CATALOG_NAMES, 'claude-opus-4-6': 'Opus', 'claude-opus-4-7': ' Opus ' }) }

    test('names none of them: each row falls back to the choice as spelled, and an id with a name of its own keeps it', ON, async ($, on) => {
      await loaded($, on, { catalog: SHARED })
      await run($, 'model claude-opus-4-6')
      expect(await footer($)).toBe('reviewer model: claude-opus-4-6')
      await run($, 'model claude-opus-4-7')
      expect(await footer($)).toBe('reviewer model: claude-opus-4-7')
      await run($, 'model claude-opus-4-8')
      expect(await footer($)).toBe('reviewer model: Opus 4.8')
    })

    test('an alias that resolved to one of them reads as the alias', ON, async ($, on) => {
      await loaded($, on, { catalog: SHARED, store: { modelIds: { opus: 'claude-opus-4-6' } } })
      await run($, 'model opus')
      expect(await footer($)).toBe('reviewer model: opus')
    })
  })

  describe('the refresh', () => {
    test('the load makes one: the last model set, the stored ids, one catalog listing and one settings read', ON, async ($, on) => {
      const seen = await loaded($, on)
      expect([...seen.storeReads].sort()).toEqual(['lastModel', 'modelIds'])
      expect(seen.catalogLists).toEqual([CATALOG_DIR])
      expect(seen.settingsReads).toBe(1)
    })

    test('a load whose store never answers is not held by it', ON, async ($, on) => {
      const seen = engine(on, { storeHangs: true })
      otherMods(on)
      await started($)
      await drained()
      expect(seen.storeReads.length).toBeGreaterThan(0)
      seen.storeHold.open()
      await drained()
    })

    test('refreshes run in the order they were asked: one asked while an earlier one waits does not end before it, so the memo the later one wrote is the one that stands', ON, async ($, on) => {
      const files: Record<string, string> = { ...NAMED }
      const seen = engine(on, { catalog: files, storeHangs: true, stateSeed: { choice: OPUS } })
      otherMods(on)
      await started($)
      await drained()
      // The load's refresh has read the catalog and waits on the store: the catalog is renamed after that read.
      const waiting = seen.timers.length
      files['a-cc.json'] = catalogFile(CATALOG_IDS, {}, { ...CATALOG_NAMES, [OPUS]: 'Opus 4.6 renamed' })
      const asking = run($)
      await drained()
      // The bounds of the later refresh's reads pass first, then the load's: a refresh that has to wait its turn has set none yet.
      for (const timer of seen.timers.slice(waiting)) if (timer.ms === 1000) timer.fire()
      await drained()
      for (const timer of seen.timers.slice(0, waiting)) if (timer.ms === 1000) timer.fire()
      await pastBounds(seen)
      expect(answered(await asking)).toBe('reviewer model: Opus 4.6 renamed')
      expect(await footer($)).toBe('reviewer model: Opus 4.6 renamed')
      seen.storeHold.open()
    })

    test('a bare /auditor makes one, and so do on and off', ON, async ($, on) => {
      const seen = await loaded($, on)
      for (const args of ['', 'on', 'off']) {
        const before = reads(seen)
        await run($, args)
        expect({ store: seen.storeReads.length - before.store, listings: seen.catalogLists.length - before.listings, settings: seen.settingsReads - before.settings }).toEqual({ store: 2, listings: 1, settings: 1 })
      }
    })

    test('/auditor memory makes none, and /auditor model makes only the reads it made before: the stored ids, one catalog listing and one settings read', ON, async ($, on) => {
      const seen = await loaded($, on)
      await run($, 'model sonnet')
      const before = reads(seen)
      const keys = seen.storeReads.length
      await run($, 'memory')
      expect(reads(seen)).toEqual(before)
      await run($, 'model')
      expect(seen.storeReads.slice(keys)).toEqual(['modelIds'])
      expect(seen.catalogLists.length).toBe(before.listings + 1)
      expect(seen.settingsReads).toBe(before.settings + 1)
    })

    test('the store and the catalog unreadable: the load and a bare /auditor reject nothing, the answer reads haiku, and the footer draws', ON, async ($, on) => {
      const seen = engine(on, { storeReadFails: true, catalog: 'none' })
      otherMods(on)
      await started($)
      await drained()
      expect(answered(await run($))).toBe('reviewer model: haiku')
      await buttonReads(await mountMode($), 'on')
      expect(await footer($)).toBe('reviewer model: haiku')
      expect(debugLines(seen, 'model catalog listing failed').length).toBeGreaterThan(0)
    })
  })

  describe('a redraw', () => {
    test('makes no store read, catalog listing or settings read, and names the last model set stored before the load', ON, async ($, on) => {
      const seen = await loaded($, on, { store: { lastModel: OPUS }, stateSeed: { spent: 1 } })
      const before = reads(seen)
      for (let draw = 0; draw < 5; draw++) expect(await footer($)).toBe('reviewer model: Opus 4.6')
      const after = reads(seen)
      expect({ ...after, ledger: 0 }).toEqual({ ...before, ledger: 0 })
      expect(after.ledger).toBeGreaterThanOrEqual(before.ledger + 5)
    })

    test('does not see a last model set another session stores after the load: the next /auditor does', ON, async ($, on) => {
      const seen = await loaded($, on, { store: { lastModel: OPUS } })
      seen.store['lastModel'] = 'claude-sonnet-4-6'
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
      expect(answered(await run($))).toBe('reviewer model: Sonnet 4.6')
      expect(await footer($)).toBe('reviewer model: Sonnet 4.6')
    })
  })

  describe('a last model set stored after the load, by another session', () => {
    test('is named by the answer of a bare /auditor, of /auditor on and of /auditor off, and by the footer after each', ON, async ($, on) => {
      const seen = await loaded($, on)
      seen.store['lastModel'] = OPUS
      expect(answered(await run($))).toBe('reviewer model: Opus 4.6')
      expect(await footer($)).toBe('reviewer model: Opus 4.6')
      seen.store['lastModel'] = 'claude-opus-4-7'
      expect(answered(await run($, 'on'))).toBe('reviewer model: Opus 4.7')
      expect(await footer($)).toBe('reviewer model: Opus 4.7')
      seen.store['lastModel'] = 'claude-sonnet-4-6'
      expect(answered(await run($, 'off'))).toBe('reviewer model: Sonnet 4.6')
      expect(await footer($)).toBe('reviewer model: Sonnet 4.6')
    })
  })

  describe('/auditor', () => {
    test('answers the model row after the cost row, and its first line, the label, is as it was', ON, async ($, on) => {
      await loaded($, on)
      expect(lines(await run($))).toEqual(['auditor on', 'auditor $0.00 since on · API list prices', 'reviewer model: haiku', 'no reviews yet', 'click to switch off'])
      expect(lines(await run($, 'off'))).toEqual(['auditor off', 'off: no reviews, no figures until switched on', 'reviewer model: haiku', 'click to switch on', 'lifted by: /auditor on'])
    })

    test('after /auditor model, bare and with a name, names the model of the choice that answer names: its name, or that spelling', ON, async ($, on) => {
      await loaded($, on)
      const said = (answer: string): string | undefined => lines(answer).find(line => line.startsWith('Reviewer model: '))
      expect(said(await run($, 'model'))).toBe('Reviewer model: haiku')
      expect(answered(await run($))).toBe('reviewer model: haiku')
      expect(said(await run($, `model ${OPUS}`))).toBe(`Reviewer model: ${OPUS}`)
      expect(answered(await run($))).toBe('reviewer model: Opus 4.6')
      expect(said(await run($, 'model sonnet'))).toBe('Reviewer model: sonnet')
      expect(answered(await run($))).toBe('reviewer model: sonnet')
    })

    test('with the cost unknown names the next model, and the cost row keeps its own words', ON, async ($, on) => {
      const seen = await loaded($, on, { spawnModels: [HAIKU] })
      await workerTurn($)
      STEP_USAGE = { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-unpriced-1-1' }
      try {
        await step($, '', 'ag1')
      } finally {
        STEP_USAGE = null
      }
      expect(seen.conversation.unpriced).toEqual(['claude-unpriced-1-1'])
      expect(lines(await run($)).slice(1, 3)).toEqual(['cost unknown: no price for claude-unpriced-1-1', 'reviewer model: Haiku 5.5'])
    })
  })
})
