import type { CommandPresentation, EngineInterface, Register, RenderElement } from 'claude-code'
import type { ModelForkResult, ModelUsage } from 'claude-code'
import type { CacheView, ColdMark, HintCost, HintState, Judged, KeepaliveState, PriceCue, RestFact, Spend, StatsState, TallyState, TtlLabel, Unit } from '../types'
import { cacheLineOf, expiredAt, expiryOf, labelled, pieOf, readingOf, rebuildDrawnOf, settleCold, touchedAt, type PieSpan } from './countdown'
import {
  autoLine,
  autoNotice,
  autoOff,
  autoOn,
  autoRow,
  coldBegun,
  coldLanded,
  costOf,
  countPing,
  defaultsOf,
  type Defaults,
  enable,
  enabledStop,
  enableText,
  failureOf,
  forkSpend,
  gapOpen,
  HEADING_TONE,
  INITIAL,
  INITIAL_TALLY,
  isUserPrompt,
  lapsedReason,
  off,
  pingLine,
  plannedOf,
  pressOf,
  promptDropped,
  promptSubmitted,
  pastHalfTtl,
  pastHalfTtlStop,
  raisedLeadOf,
  SLOW_REFRESH,
  rearm,
  outcomeOf,
  refused,
  restored,
  retriedOf,
  reset,
  restartPause,
  step,
  stopFor,
  takenOver,
  transcriptChanged,
  turnBegun,
  turnEnded,
  underAuto,
  modeOf,
  keptCount,
  usageOf,
  recount,
  offerOf,
  OVERNIGHT_STOP,
  pressOfferOf,
  type AutoReading,
  type Figure,
  type Mode,
  type Pair,
  type Retry,
} from './keepalive'
import { ARGUMENT_HINT, COMMAND, DESCRIPTION, KEEPALIVE_COMMAND, LIST, parseRequest } from './command'
import { singleFlight } from './guard'
import { answerTreeOf, footerLine, paneOf } from './hint'
import { FULLSCREEN, fullscreenOff } from './fullscreen'
import { followDraw, isPaneOpen, lastRows, paneAlarm, PANE, pressSize, readPane, recordRows, recordSize, syncPane, togglePane } from './pane'
import { appended, HISTORY_BOUND, keyOf, KEY_PREFIX, merged, recordOf, recordsOf, staleKeys, type PauseRecord } from './history'
import { adviceOf, compareOnOff, pricedCount, ratesOfView, ttlLineOf, type Comparison, type Inputs } from './advice'
import { learnedLine, learnedOf, otherTtl, ttlSwitchOf, type Learned, type TtlRates } from './learn'
import { compactionDueOf, overnightOf, overnightRowOf, restFactOf, restReadingOf, scanWanted, stepNoticeOf, windowNoticeOf, windowTextOf, type RestInputs, type RestReading } from './night'
import { nightAction, nightClean, nightCompact, nightLearn, nightNotice, nightRead, nightScan, nightState, nightStepped, noticeOpen, type Compaction } from './nightstep'
import { breakEvenLine, breakEvenOf, countLineOf, judge, KEPT_COUNT, ratioOf, rebuildSpendOf, runCountOf, sessionBalanceLine, NO_JUDGED, pauseOf, type Pause } from './verdict'
import { answerOf, paneLayoutOf, spanOf, tonedRowsOf, type Line, type PaneRow, type PaneSize, type Setting, type Snapshot } from './sections'
import { runSpanMs, secsTerse } from './setup'
import { stampLabel, withStamp } from './stamp'
import { foldStatsEvents, INITIAL_STATS, noRefreshesLine, pendingFor, rundownSections, sessionLineOf, type MissEvent, type LongPauseEvent } from './stats'
import { lookupRows, readCache, type History, type Host, type Row, type StampEnding, type StampUnread } from './transcript'
import { NO_KINDS, spendOf, unitOf, unitSwitchOf, uponOf, writeReadRatio, type Money } from './prices'
import { debugLine, faultBudget, faultLines, LINE_BUDGET, lineOf, report, spendLine, type Writer } from './debuglog'
import { priceCheck, priceList, priceReady, priceSink, priceSync, type PriceEvent } from './pricesync'

type Dollar = EngineInterface

const TICK_MS = 1000
const READ_TIMEOUT_MS = 10000
// How long a landed or failed read's cue stays on the footer.
const CUE_MS = 3000
const NO_CACHE: CacheView = { kind: 'no-cache' }
// The plugin's name: its state's owner, and the first part of its options' /config keys.
const PLUGIN = 'cachier'
const TRANSCRIPT = { plugin: 'cachier', key: 'transcript' } as const
const VIEW = { plugin: 'cachier', key: 'view' } as const
const COLD = { plugin: 'cachier', key: 'cold' } as const
// The footer line's state, written when it changes; the footer draws from it, so a write redraws it alone.
const HINT = { plugin: 'cachier', key: 'hint' } as const
// The last cache touch: the start of the newest main-thread request the mod saw (its turn.step), or of a keepalive
// ping that read the cache.
const TOUCH = { plugin: 'cachier', key: 'touch' } as const
const STATS = { plugin: 'cachier', key: 'stats' } as const
const KEEPALIVE = { plugin: 'cachier', key: 'keepalive' } as const
// What the forks cost this pause and this session, and the lead a slow ping raised.
const TALLY = { plugin: 'cachier', key: 'tally' } as const
const JUDGED = { plugin: 'cachier', key: 'judged' } as const
// The price read's phase for the footer's cue: written by the read's sink, cleared a few seconds after it ends.
const CUE = { plugin: 'cachier', key: 'cue' } as const
const SHAPE = { plugin: 'cachier', key: 'shape' } as const
// Attempts at one keepalive state write before it is given up, when other hooks keep beating it to the version.
const WRITE_ATTEMPTS = 5
const PING_PROMPT = 'ok'

// Stamps, for the transcript they were read from. A row's raw time is kept; its label is worked out at draw time, so
// a stamp is right after midnight. Null: the row has no time.
let stampSession: string | null = null
// The plugin's default lead and count, as a click would set them: what the marker prices keepalive at while it has never run.
let defaultRun: Defaults | undefined
// The run keepalive is on, else the one a click on the pie would start: its last used, else the defaults.
const runOf = <D>(k: KeepaliveState, defaults: D) => k.config ?? k.lastUsed ?? defaults
// The unit costs are shown in, from the plugin's `cost_unit` option.
let costUnit: Unit = 'dollars'
// The mode a session starts in, from the plugin's `keepalive_default` option, whose manifest default is auto; `/cachier keepalive default` sets the option. Off only until `register` has read the option.
let defaultMode: Mode = 'off'
// Every session's pauses, oldest first: the store's as the last load read them, and each pause a prompt ended since.
let history: PauseRecord[] = []
// The daily rest those pauses give, read each time the history is replaced and held beside it: the Keepalive row states it, and whatever acts on its window reads it
// here, so no draw or tick reads the history again for it and no two readers see different windows.
let restReading: RestReading = restReadingOf(history)
// Replaces the history, and the rest read from it with it. The only two writers are a pause's write and the history's load.
const replaceHistory = (next: PauseRecord[]) => {
  history = next
  restReading = restReadingOf(next)
}
// Every pause this load's prompts ended, each with the key it is written under, oldest first, the newest HISTORY_BOUND. Kept for the whole load,
// so a pause the store does not hold (a read or write refused, or trimmed) still counts; a merge with the store's records dedupes it by identity. Replaced on
// every change, never changed in place.
type AppendedPause = { key: string; record: PauseRecord }
let appendedPauses: readonly AppendedPause[] = []
// The appended pauses kept under `key`, oldest first.
const appendedUnder = (key: string | undefined): PauseRecord[] => appendedPauses.filter((u) => u.key === key).map((u) => u.record)
// Every key this load has kept a pause under, unbounded where the appended pauses are not: the keys deleteKeys leaves.
const appendedKeys = new Set<string>()
// The records the last landed read of one key returned.
let stored: { key: string; records: readonly PauseRecord[] } | undefined
// The key whose pauses are this session's: the learned transcript's, or before any learn, the one the last pause was kept under.
let sessionKey: string | undefined
const NO_PAUSES: readonly PauseRecord[] = []
let sessionMemo: Memo<PauseRecord[]> | null = null
// This session's pauses: the records its key's last read returned, and the appended ones under the key, the newest HISTORY_BOUND by start.
const sessionPauses = (): readonly PauseRecord[] => {
  const read = stored !== undefined && stored.key === sessionKey ? stored.records : NO_PAUSES
  sessionMemo = memoised(sessionMemo, [read, appendedPauses], sessionKey ?? '', () =>
    merged(read, appendedUnder(sessionKey))
      .sort((a, b) => a.startMs - b.startMs)
      .slice(-HISTORY_BOUND),
  )
  return sessionMemo.value
}
// The newest read of this session's key running. The running read is its own object, so an earlier read of the same path that ends after a
// later one began does not mark none running. `stored` is set only by a landed read of the held path and cleared by every learn, so while
// it is unset the held path is unread, and a tick reads again (sessionRetry).
let sessionReading: { path: string } | undefined
// The transcript whose key's read has failed and been reported under `pause store` since its last learn or landed read: the tick's retries of it are not
// reported again.
let sessionFailed: string | undefined
// Whether the tick's last read of the engine's record of the pane failed and was reported under `pane read`: the ticks that fail after it are not reported
// again, and a tick read that returns a record ends the run.
let paneTickFailed = false
// Whether the pane's last draw failed a state read: a run of failed draws is reported once, under `pane draw`.
let paneDrawFailed = false
// A value memoised on the arrays it read and a key of its other inputs. `history`, the appended pauses and each read's records are replaced
// on every change, never changed in place, so the arrays themselves say whether the pauses changed.
type Memo<T> = { pauses: readonly (readonly unknown[])[]; key: string; value: T }
const memoised = <T>(memo: Memo<T> | null, pauses: readonly (readonly unknown[])[], key: string, make: () => T): Memo<T> =>
  memo !== null && memo.key === key && memo.pauses.every((p, i) => p === pauses[i]) ? memo : { pauses, key, value: make() }
let learnedMemo: Memo<Learned | null> | null = null
// The TTL block's rows, memoised on the history it prices and the inputs it words, and on whether the best-setup block is shown.
let ttlLineMemo: Memo<Line[]> | null = null
// The best-setup block's rows, memoised on the pauses and inputs it prices.
let sentenceMemo: Memo<Line[]> | null = null
// Auto's comparison, memoised on the pauses it prices and the inputs it reads.
let autoMemo: Memo<Comparison> | null = null
// The state a new session reaches under auto at the other TTL, memoised on the history it prices and the inputs it reads.
let autoStartMemo: Memo<boolean> | null = null
// This load's reset of the state an earlier load left, from session.start; unset until it starts.
let restoring: Promise<string | null> | undefined
const stampTimes = new Map<string, number | null>()
// Row ids drawn and not yet found, each with the transcript path it was drawn under. A path change drops the ids drawn
// under the old one.
const wanted = new Map<string, string>()
// Ids newly drawn since the last lookup pass.
const fresh = new Set<string>()
// Whether the transcript's size could not be read at the last tick: a failure is logged when it starts, and once more
// when it is readable again, both within the `transcript size` budget (faultReport, faultLines).
let unreadable = false
// The transcript size at the last lookup pass; a pass also runs when the transcript has changed size since.
let lastPassSize: number | undefined
// The stamp pass's stretch: the consecutive passes on this transcript whose walk ended unread for one reason, and how many of them the doubling rule wrote to the debug
// log. Ended by a pass that reads through, and by a change of transcript. What is written is bounded apart from it, by the budgets below.
let stampStretch: { reason: StampUnread; passes: number; written: number } | undefined
// The most transcript paths that hold a stamp budget.
const STAMP_PATHS = 32
// The `cachier stamps` lines each transcript path has had written this load, up to LINE_BUDGET, and one more once its `muted` line is written, which ends them. Kept for the whole load and
// never evicted, so a change of transcript leaves them alone, unlike the stretch; register() starts them anew. A path is held from its first line, and at most STAMP_PATHS are held.
const stampSpent = new Map<string, number>()
// Whether the one `muted` line for the paths is written: the first pass that would write a line for a path not held, with STAMP_PATHS held, writes it, and after it nothing is written for a path
// not held.
let stampPathsMuted = false
// The transcript's size when the last read started. A tick that sees a larger file asks for a reread, so a reply written after the
// turn's last read is folded on the next tick. A read that failed after its stat leaves this at the size it saw, so it is not
// reread every tick; only growth asks again.
let sizeAtRead: number | undefined
// A reply stamp read ahead of the clock, and the time it was first read at: a reread before the clock catches up keeps that time as the
// touch, so the touch does not move later with each read.
let aheadStamp: { stampMs: number; readMs: number } | undefined
// The transcript path the mod last learned, and the learn in flight, which resolves to whether it landed: a second hook waits for it.
let heldPath: string | undefined
let learning: Promise<boolean> = Promise.resolve(false)
// The clock at the last tick; stamp labels are worked out from it at draw time.
let lastNow: number | undefined
let timer: { cancel: () => void } | undefined
// Whether a reading is in flight, and whether a request came in while it ran and needs one more read after it.
let reading = false
let rereadWanted = false
// Whether a keepalive ping is claimed, from before its first await to its outcome; a tick that finds one claimed starts
// no second.
let pinging = false
// The refresh the tick has begun and not finished: the `seq` its commit writes, the generation it is sent under, the refreshes left that commit writes, and the touch it is
// sent against. Set before the commit and cleared when the tick ends, so a commit that is lost or a send that throws leaves none. Read by `inFlightFor`.
let inFlight: { seq: number; generation: number; remaining: number; touchMs: number | null } | null = null
// Set when a main-thread hook could not write its state: the gap then counts as closed until a main-thread write lands.
let gapBroken = false
// Set when a stats write failed, and cleared by the next stats write that lands. Stats are not on the cache path, so this
// alarm blocks nothing.
let statsBroken = false
// A countdown press that threw: the status line says so until a press completes.
let pressFailure: string | null = null
const PRESS_FAILED = 'the countdown press failed; see the debug log'
// One press at a time: a second press while one runs is dropped, so two presses cannot both turn keepalive on.
export const pressOnce = singleFlight()

// The reader's host reads, through the engine's `$` here and nowhere else in the reader.
const hostOf = ($: Dollar): Host => ({
  size: async (path) => (await $.fs.stat(path)).size,
  run: async (argv) => {
    const run = await $.process.run(argv, { timeoutMs: READ_TIMEOUT_MS })
    return { exitCode: run.exitCode, stdout: run.stdout, isStdoutTruncated: run.isStdoutTruncated }
  },
})

// This load's debug-log budget for failure reports, one under each writer name (debuglog.ts). Re-created in register(), so a reload starts with none of it, and handed to the price sync and the night
// state, which report from their own modules.
let faults = faultBudget()
// This load's shared price record and page read. Re-created in register(), so a reload starts with none of it.
let sync = priceSync(faults)
// This load's night step: the session's step mark and action time, the scan of the other sessions' action times, and the install's record of the notices written. Re-created in register(), so a reload reads them again.
let night = nightState(faults)
// The `overnight` option, from the plugin's options: only `off` turns the rest's step off.
let overnightOption: 'on' | 'off' = 'on'

// A failure, logged with its stack under `writer`'s budget of this load's `faults` (debuglog.ts); the caller carries on without it.
const faultReport = ($: Dollar, writer: Writer, err: unknown) => report($, faults, writer, err)

// Work a hook starts and does not wait for: a failure is reported under `writer`'s budget, and the hook's own result is not held up by it.
const inBackground = ($: Dollar, writer: Writer, work: Promise<unknown>) => {
  work.catch((err: unknown) => faultReport($, writer, err))
}

// What figures are worded with now: the unit, the price list, and the model, speed and TTL of the cache a ping would read.
const moneyOf = (view: CacheView): Money => {
  const known = view.kind === 'known' ? view : null
  return { unit: costUnit, list: priceList(sync), model: known?.model ?? null, speed: known?.speed ?? null, ttl: known?.ttlLabel ?? '5m' }
}

// A cold mark lifts once the reading or a live request start is later than it.
const settleColdMark = async ($: Dollar) => {
  const held = await $.state.get(COLD)
  if (held.value === undefined || held.value === null) return
  const view = (await $.state.get(VIEW)).value ?? NO_CACHE
  const live = (await $.state.get(TOUCH)).value ?? null
  if (settleCold(held.value, view, live) === null) await $.state.set(COLD, null, { ifVersion: held.version })
}

// Reads the transcript and writes its reading. A path learned while the read ran makes the reading stale: it is not
// written, and the reread that learning queued reads the new path. The learn names the path and then forgets the reading (learnState), so the reading's version is taken before the name is
// checked: a forget that lands after the version is taken moves it and the write misses, and one that landed before it was preceded by the new name, which the check finds. A read that fails
// is reported under the `cache read` budget (faultReport), whoever asked for it. Its history is counted into the stats by `foldRead`, against the cursor it was read from.
const readOnce = async ($: Dollar) => {
  const transcript = (await $.state.get(TRANSCRIPT)).value ?? null
  if (transcript === null) return
  let view: CacheView
  let read: History | null = null
  let cursor: string | null = null
  try {
    sizeAtRead = undefined
    if (await $.fs.exists(transcript)) {
      sizeAtRead = (await $.fs.stat(transcript)).size
      cursor = ((await $.state.get(STATS)).value ?? INITIAL_STATS).cursor
      const result = await readCache(hostOf($), transcript, cursor)
      const readMs = await $.clock.now()
      const stampMs = result.view.kind === 'known' ? result.view.touchMs : null
      if (stampMs !== null && stampMs > readMs && aheadStamp?.stampMs !== stampMs) aheadStamp = { stampMs, readMs }
      view = touchedAt(result.view, aheadStamp?.stampMs === stampMs ? aheadStamp.readMs : readMs)
      read = result.history
    } else {
      view = NO_CACHE
    }
  } catch (err) {
    faultReport($, 'cache read', err)
    view = { kind: 'unread' }
  }
  const held = await $.state.get(VIEW)
  if ((await $.state.get(TRANSCRIPT)).value !== transcript) return
  if (!(await $.state.set(VIEW, view, { ifVersion: held.version })).isSet) return
  const counted = read
  if (counted !== null) {
    // Each response is priced at the record in force when it is counted, so the fold waits for this session's first read of it.
    await priceReady(sync, $)
    await foldRead($, transcript, cursor, counted)
  }
  await settleColdMark($)
}

// Counts a read's history into the stats. The history holds the replies of `transcript` since `cursor`, so it is counted only into stats that are that transcript's and still stand at that cursor: stats at another cursor were
// counted again from one of their own, and stats of another transcript are not these replies' to hold. The write is tried again after a clash and each attempt decides afresh, from the stats it read: a learn that has moved on to another
// path named it before it reset the stats, so an attempt that finds another label and another name leaves the stats to that learn. Where the name is still the read's and the label is another, no learn is left to reset the stats (a
// restore wrote them with no label, or learns of two paths overlapped and left the other's label): the attempt starts them for the transcript, as a learn's reset does, and the read asks for a reread, which counts it from its newest
// reply as a first read does. A reset that was refused asks for none. Where an attempt leaves the stats it still writes them, as a no-op; no miss or pause is logged for a history that was not counted.
const foldRead = async ($: Dollar, transcript: string, cursor: string | null, history: History): Promise<void> => {
  let found: MissEvent[] = []
  let pauses: LongPauseEvent[] = []
  let restarted = false
  const wrote = await statsWrite($, async (s) => {
    found = []
    pauses = []
    restarted = false
    if (s.transcript === transcript) {
      if (s.cursor !== cursor) return s
      const out = foldStatsEvents(s, history, priceList(sync))
      found = out.events
      pauses = out.pauses
      return out.state
    }
    if (((await $.state.get(TRANSCRIPT)).value ?? null) !== transcript) return s
    restarted = true
    return { ...INITIAL_STATS, transcript }
  })
  if (!wrote) return
  for (const miss of found) debugLine($, 'cachier miss', miss)
  for (const pause of pauses) debugLine($, 'cachier pause', pause)
  if (restarted) refresh($)
}

// The stats are one state record, written with the version it was read at, as the keepalive is. The change runs once per attempt, between the read and the write, and may read state itself. A failed write is reported under the `stats write` budget and
// the next pass counts again from the state it left.
const editStats = async ($: Dollar, change: (s: StatsState) => StatsState | Promise<StatsState>): Promise<void> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const held = await $.state.get(STATS)
    const written = await $.state.set(STATS, await change(held.value ?? INITIAL_STATS), { ifVersion: held.version })
    if (written.isSet) return
  }
  throw new Error('cachier: the stats changed on every write attempt; the change was not applied')
}
// Whether the change was written: a miss is logged only then, so a refused write is counted again, and logged, on the next pass.
const statsWrite = async ($: Dollar, change: (s: StatsState) => StatsState | Promise<StatsState>): Promise<boolean> => {
  try {
    await editStats($, change)
    statsBroken = false
    return true
  } catch (err) {
    faultReport($, 'stats write', err)
    statsBroken = true
    return false
  }
}

// Reads the transcript, one read at a time. A request that comes in during a read is merged into one read after it.
// The flag is cleared in the same step the loop exits, so no request can fall between the loop and its end. A throw that escapes a read is reported under the `cache read` budget, as a failed read is.
const readUntilSettled = async ($: Dollar) => {
  try {
    do {
      rereadWanted = false
      try {
        await readOnce($)
      } catch (err) {
        faultReport($, 'cache read', err)
      }
    } while (rereadWanted)
  } finally {
    reading = false
  }
}

const refresh = ($: Dollar) => {
  if (reading) {
    rereadWanted = true
    return
  }
  reading = true
  inBackground($, 'cache read', readUntilSettled($))
}

// Forgets what was touched in the session that ended or was replaced: a live request start and a cold mark belong to
// their own transcript.
const forgetLive = async ($: Dollar) => {
  await $.state.set(TOUCH, null)
  await $.state.set(COLD, null)
}

// The path whose stats reset did not land. The next hook that carries it runs the reset alone, not the rest of the learn.
let resetPending: string | undefined

// Resets the stats for a path. A reset that does not land leaves the old counts under the path, so the path is marked pending
// unless another path was learned meanwhile; the next hook that carries it retries. The stats alarm stays up until a write lands.
const resetStats = async ($: Dollar, path: string): Promise<void> => {
  // The counts are of one transcript: a new path starts them again, and the marks the old counts held go with them. The write
  // is versioned, so the reset replaces the state it read, not a write that landed after it.
  const reset = await statsWrite($, (s) => (s.transcript === path ? s : { ...INITIAL_STATS, transcript: path }))
  if (reset) {
    if (resetPending === path) resetPending = undefined
  } else if (heldPath === path) {
    resetPending = path
  }
}

// The path whose learn's state work threw and has not landed since. The next hook that carries it runs that work again, the learn's other steps having run. It names the held path alone, and it
// stands, however many retries fail, until the learn of that path lands or another path is held: it is also the mark of the run of failures, so a failure while it stands is not reported again.
let learnPending: string | undefined
// Whether a retry of the pending learn is in flight: a hook that finds the learn pending and a retry running waits for it, so retries run one at a time. Cleared whenever a retry ends, whichever way.
let retrying = false

// The learn's state work for a path: names the transcript, forgets what the one before it left, and starts the stats. Resolves to whether it landed and never throws. A failure for the held path marks it
// pending and is reported under the `transcript learn` budget unless the path is pending already, which makes it part of a run of failures reported once. A failure for a path no longer held is reported,
// marks nothing and is no run. A landing clears the pending mark when it names the path, whichever learn of the path lands: the mark names the held path alone, so a landing for a path no longer held finds nothing to clear.
const learnState = async ($: Dollar, path: string): Promise<boolean> => {
  try {
    // A reload's module holds no path, so the transcript the state already names comes back here: its cache reading, live touch and cold mark
    // are that transcript's own and stay. Only a different transcript forgets them, the reading to `no-cache` until the read this learn queues stores the new transcript's.
    // The reading is forgotten right after the name is written, so a read of the old transcript that checked the name before it finds the reading's version moved (readOnce).
    const named = (await $.state.get(TRANSCRIPT)).value ?? null
    if (named !== path) {
      await $.state.set(TRANSCRIPT, path)
      await $.state.set(VIEW, NO_CACHE)
      await forgetLive($)
      await hookWrite($, transcriptChanged)
    }
    await resetStats($, path)
  } catch (err) {
    const held = heldPath === path
    if (!held || learnPending !== path) faultReport($, 'transcript learn', err)
    if (held) learnPending = path
    return false
  }
  if (learnPending === path) learnPending = undefined
  return true
}

// Learns the transcript path a hook carries. Returns whether this call learned a new path: a hook that waits for another's learn returns false, and so does a learn whose state work failed. The decision is
// taken before the first await, so two hooks in the same moment cannot both see a new path; a hook that does not win waits for the learn. A failed learn is run again, its state work alone, by the next hook that
// carries the path, one retry at a time, and a retry that lands is a new path for that hook.
export const learnTranscript = async ($: Dollar, path: string): Promise<boolean> => {
  // A pending learn runs before a pending stats reset: its state work ends with that reset.
  if (heldPath === path && learnPending === path) {
    if (retrying) {
      await learning
      return false
    }
    retrying = true
    learning = learnState($, path).finally(() => {
      retrying = false
    })
    return learning
  }
  if (heldPath === path && resetPending !== path) {
    await learning
    return false
  }
  if (heldPath === path) {
    learning = resetStats($, path).then(() => true)
    return learning
  }
  heldPath = path
  resetPending = undefined
  learnPending = undefined
  // This session's pauses are the appended ones under the path's key, pauses ended before any learn included, and the key's records once the
  // read below lands. The key is unread for this learn, even for a path read before: a tick reads it again should the read below fail.
  sessionKey = keyOf(path)
  stored = undefined
  // No state write covers the reset above, so an open pane is asked to draw again.
  if (isPaneOpen()) $.ui.invalidate('ui.render')
  sessionFailed = undefined
  // Not part of the learn: a hook waiting on the learn need not wait on this store read too.
  inBackground($, 'pause store', sessionLoad($, path))
  // The same for the night step's own two keys, which are read under the path's id; an action set before this learn is written to them now.
  inBackground($, 'night step', nightLearn($, night, path))
  for (const [id, drawn] of wanted) {
    if (drawn !== path) {
      wanted.delete(id)
      fresh.delete(id)
    }
  }
  learning = learnState($, path)
  return learning
}

const learnPath = async ($: Dollar, path: string) => {
  if (await learnTranscript($, path)) refresh($)
}

// What a cold event records: no mark, the mark alone, or the mark with its time added to the reset times the miss classifier reads.
type Marking = 'none' | 'mark' | 'mark and add'

// `marking` says, once pings are paused and before anything is written, what the event records. Compaction and /clear replace any
// mark standing, and always add. A model switch leaves a mark standing and adds nothing; with none standing it marks a cache
// read as warm and adds, marks a cache it cannot read without adding, and writes no mark on a cache already expired or absent,
// which it could not have forfeited. Pings wait for the whole of the event, whether or not it writes a mark.
const setCold = async ($: Dollar, reason: ColdMark['reason'], marking: (atMs: number) => Promise<Marking> = async () => 'mark and add') => {
  // Pings wait from the start of the event until it lands, so no tick can read the cache as warm across the switch.
  await editKeepalive($, coldBegun)
  const atMs = await $.clock.now()
  const recorded = await marking(atMs)
  if (recorded !== 'none') await $.state.set(COLD, { reason, atMs })
  if (recorded === 'mark and add') await statsWrite($, (s) => ({ ...s, coldSince: [...s.coldSince, atMs] }))
  await editKeepalive($, coldLanded)
  await settleColdMark($)
}

// A cold event from a hook the engine awaits. A failure is reported under the `cold mark` budget and fails closed, so no ping forks on a cache the mod could
// not mark cold; it never reaches the engine.
const markCold = async ($: Dollar, reason: ColdMark['reason'], marking?: (atMs: number) => Promise<Marking>): Promise<void> => {
  try {
    await setCold($, reason, marking)
  } catch (err) {
    faultReport($, 'cold mark', err)
    gapBroken = true
  }
}

// What a model switch records, by the rule `setCold` states: the mark standing and the footer's own reading, over the cache view and
// the live touch as they stand, decide it. A read that fails is reported under the `cold mark` budget and leaves the cache one the
// switch cannot read. The engine's flag and the reading go to the debug log to compare.
const switchMarking = async ($: Dollar, engineWarm: boolean, nowMs: number): Promise<Marking> => {
  let state = 'unread'
  let marking: Marking = 'mark'
  try {
    const view = (await $.state.get(VIEW)).value ?? NO_CACHE
    const live = (await $.state.get(TOUCH)).value ?? null
    const standing = (await $.state.get(COLD)).value ?? null
    state = readingOf(view, live, standing, nowMs, '')?.state ?? 'none'
    if (standing !== null || view.kind === 'no-cache' || state === 'expired') marking = 'none'
    else if (state === 'warm') marking = 'mark and add'
  } catch (err) {
    faultReport($, 'cold mark', err)
  }
  debugLine($, 'cachier switch', { prompt_cache_warm: engineWarm, reading: state })
  return marking
}

const liveTouch = async ($: Dollar) => {
  await $.state.set(TOUCH, await $.clock.now())
  await settleColdMark($)
}

const sessionStarted = async ($: Dollar, path: string, source: string) => {
  const changed = await learnTranscript($, path)
  if (source === 'clear') await setCold($, 'cleared')
  if (changed) refresh($)
}

// Writes keepalive's state from what it holds when the write lands, retrying a write another hook beat. A change that
// returns undefined writes nothing; the result says whether a write landed.
const editKeepalive = async ($: Dollar, change: (k: KeepaliveState) => KeepaliveState | undefined): Promise<boolean> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const held = await $.state.get(KEEPALIVE)
    const next = change(held.value ?? INITIAL)
    if (next === undefined) return false
    const written = await $.state.set(KEEPALIVE, next, { ifVersion: held.version })
    if (written.isSet) return true
  }
  throw new Error('cachier: keepalive state changed on every write attempt; the change was not applied')
}

// A keepalive write from a hook. A failure is reported under the `keepalive write` budget, whoever asks, the status draw's recount included, and fails closed: no ping forks on a state the mod could
// not write. It never reaches the engine. Only a turn's first step (`landsMain`), when its write lands, clears a failure an
// earlier write left: that write closes the gap for the turn it starts. Says whether the change landed (true), or declined with nothing to write (false), or failed (null).
const hookEdit = async (
  $: Dollar,
  change: (k: KeepaliveState) => KeepaliveState | undefined,
  landsMain = false,
): Promise<boolean | null> => {
  try {
    const wrote = await editKeepalive($, change)
    if (wrote && landsMain) gapBroken = false
    return wrote
  } catch (err) {
    faultReport($, 'keepalive write', err)
    gapBroken = true
    return null
  }
}

// A keepalive write from a hook, for a caller that only asks whether the change is in place: a change that declined is, and one that failed is not.
const hookWrite = async (
  $: Dollar,
  change: (k: KeepaliveState) => KeepaliveState | undefined,
  landsMain = false,
): Promise<boolean> => (await hookEdit($, change, landsMain)) !== null

// The session's reset. Never throws: a failed write is reported under the `session` budget and fails closed.
const resetKeepalive = async ($: Dollar): Promise<void> => {
  try {
    await editKeepalive($, reset)
    const epoch = ((await $.state.get(KEEPALIVE)).value ?? INITIAL).pauseEpoch
    await editTally($, () => ({ ...INITIAL_TALLY, epoch }))
    await $.state.set(JUDGED, NO_JUDGED)
  } catch (err) {
    faultReport($, 'session', err)
    gapBroken = true
  }
}

// The shape of the values this code keeps in the session's state. Bump it with any change to a value's shape in
// types/index.d.ts: a reload under a new shape resets what the old one wrote, and one under the same shape keeps it.
export const STATE_SHAPE = 17

// The cue's writes, one after another, so a read's `started` never lands over its own end; and the timer that clears a cue that has ended.
let cueWrites: Promise<void> = Promise.resolve()
let cueTimer: { cancel: () => void } | undefined
// Set when a session ends and cleared when the next one starts, at session.start and at classic.SessionStart (which a /clear raises with no
// session.start): a read still in flight then reports to no cue, so its end never writes one or arms its timer after the session.
let sessionEnded = false

const setCue = async ($: Dollar, cue: PriceCue | null) => {
  try {
    await $.state.set(CUE, cue)
  } catch (err) {
    faultReport($, 'price cue', err)
  }
}

// Turns the price read's events into the cue's phase: `⟳` while it runs, `✓` or `!` for CUE_MS after it ends. A new read replaces a standing cue: after a
// format failure the next read is due at a weekly mark, which can fall inside that window.
// Registered as the session's one sink at session.start, so only the reading session shows a cue.
const cueEvent = ($: Dollar, event: PriceEvent) => {
  if (sessionEnded) return
  cueTimer?.cancel()
  cueTimer = undefined
  if (event !== 'started') {
    const clear = () => {
      cueWrites = cueWrites.then(() => setCue($, null))
    }
    cueTimer = $.clock.after(CUE_MS, clear)
  }
  const phase: PriceCue = event === 'started' ? 'reading' : event
  cueWrites = cueWrites.then(() => setCue($, phase))
}

// Registers this load's one sink, if it has none: the session start does, and so does the first hook of a mod installed mid-session.
const ensureSink = ($: Dollar) => {
  if (sync.sink === null) priceSink(sync, (event) => cueEvent($, event))
}

// Clears a cue still standing and its timer: at a reload and at a session's end, so a cue never outlives its read.
const clearCue = async ($: Dollar) => {
  cueTimer?.cancel()
  cueTimer = undefined
  await cueWrites
  await setCue($, null)
}

// A reload runs session.start again and keeps the session's state, which an earlier load wrote. Keepalive keeps what still fits, so a
// reload mid-turn keeps the gap shut and a toggle that was on stays on, and the transcript is kept while it is a path. Under another shape, or
// none (a version before shapes were stamped), every other value starts over: the view is read again, the hint redrawn, the stats and
// tallies counted again, the live touch and cold mark dropped, and the session net, which only the prompts that ended pauses added to,
// starts from nothing. In a new session it writes the defaults over nothing. Returns the transcript, or null.
export const restoreState = async ($: Dollar): Promise<string | null> => {
  const keepalive = await $.state.get(KEEPALIVE)
  const k = restored(keepalive.value)
  await $.state.set(KEEPALIVE, k)
  if ((await $.state.get(SHAPE)).value !== STATE_SHAPE) {
    await $.state.set(TALLY, { ...INITIAL_TALLY, epoch: k.pauseEpoch })
    await $.state.set(STATS, INITIAL_STATS)
    await $.state.set(JUDGED, NO_JUDGED)
    await $.state.set(VIEW, NO_CACHE)
    await $.state.set(HINT, null)
    await $.state.set(TOUCH, null)
    await $.state.set(COLD, null)
    await $.state.set(SHAPE, STATE_SHAPE)
  }
  const path = (await $.state.get(TRANSCRIPT)).value
  return typeof path === 'string' ? path : null
}

// Writes the tallies from what they hold when the write lands, the way keepalive's state is written.
const editTally = async ($: Dollar, change: (t: TallyState) => TallyState): Promise<void> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const held = await $.state.get(TALLY)
    const written = await $.state.set(TALLY, change(held.value ?? INITIAL_TALLY), { ifVersion: held.version })
    if (written.isSet) return
  }
  throw new Error('cachier: the ping tallies changed on every write attempt; the change was not applied')
}

// A tally that cannot be written is reported under the `tally write` budget. The tallies count for the details pane and the status answer; no ping waits on
// them.
const tallyWrite = async ($: Dollar, change: (t: TallyState) => TallyState) => {
  try {
    await editTally($, change)
  } catch (err) {
    faultReport($, 'tally write', err)
  }
}

// The cache as keepalive counts it: a cold cache has no live entry to count from until a request touches it again.
const effectiveOf = (view: CacheView, cold: ColdMark | null): CacheView => cold === null ? view : NO_CACHE
// That view with the cause of the mark that made it so, null with none, read together: what a surface that names the reset needs.
const effectiveWithCause = async ($: Dollar): Promise<{ view: CacheView; cause: ColdMark['reason'] | null }> => {
  const view = (await $.state.get(VIEW)).value ?? NO_CACHE
  const cold = (await $.state.get(COLD)).value ?? null
  return { view: effectiveOf(view, cold), cause: cold?.reason ?? null }
}
const effectiveView = async ($: Dollar): Promise<CacheView> => (await effectiveWithCause($)).view

// A fork's end, as a ping sees it: a reply, a throw, or the TTL lapsing before any reply.
type Ended = { kind: 'reply'; reply: ModelForkResult } | { kind: 'threw'; err: unknown } | { kind: 'lapsed' }

type Ping = {
  fork: Promise<ModelForkResult>
  // The cache the ping was sent on: its model, speed and TTL price the fork's usage.
  view: Extract<CacheView, { kind: 'known' }>
  generation: number
  seq: number
  decidedMs: number
  leadMs: number
  ttlMs: number
  pauseEpoch: number
}

// What a fork's end says: its outcome, and the usage it reported.
const endOf = ($: Dollar, p: Ping, ended: Ended): { outcome: string; usage: ModelUsage | null; stop: string | null } => {
  switch (ended.kind) {
    case 'reply': {
      const usage = usageOf(ended.reply)
      return { outcome: outcomeOf(ended.reply), usage, stop: stopFor(ended.reply) }
    }
    case 'threw': {
      faultReport($, 'refresh', ended.err)
      const outcome = 'refresh threw · see debug log'
      return { outcome, usage: null, stop: outcome }
    }
    case 'lapsed': {
      const outcome = lapsedReason(p.ttlMs)
      return { outcome, usage: null, stop: outcome }
    }
  }
}

// A ping's end. The state changes only while its generation is current, and never for a `late` reply, which came after the TTL
// lapsed and so changes nothing. A reply slower than half the lead raises the lead to twice its round trip, unless that lead
// would exceed half the TTL: then keepalive stops. A rate-limited refusal is decided by `refused` instead: it raises no lead, and
// stops keepalive only when no retry fits. Every fork is logged and counted, stale ones included.
const applyPing = async ($: Dollar, p: Ping, ended: Ended, late: boolean): Promise<void> => {
  const { outcome, usage, stop: outcomeStop } = endOf($, p, ended)
  const nowMs = await $.clock.now()
  const roundTripMs = nowMs - p.decidedMs
  // The expiry the state reads now, before the guarded change: that change is synchronous, so it cannot read the state itself.
  const retried = ended.kind === 'reply' && retriedOf(ended.reply)
  const expiryMs = retried ? expiryOf(p.view, (await $.state.get(TOUCH)).value ?? null) : null
  let decided: { raisedMs: number | null; fromMs: number; retry: Retry | null } = { raisedMs: null, fromMs: p.leadMs, retry: null }
  const servedFromCache = outcomeStop === null
  const applied = late
    ? false
    : await editKeepalive($, (cur) => {
        if (cur.generation !== p.generation || cur.config === null) return undefined
        if (retried) {
          const refusal = refused(cur, cur.config.leadMs, outcome, nowMs, expiryMs, TICK_MS)
          decided = { raisedMs: null, fromMs: cur.config.leadMs, retry: refusal.retry }
          return refusal.state
        }
        const raised = raisedLeadOf(cur.config.leadMs, roundTripMs)
        const isRaise = raised > cur.config.leadMs
        const past = isRaise && pastHalfTtl(raised, p.ttlMs)
        const raisedMs = isRaise && !past ? raised : null
        const stop = outcomeStop ?? (past ? pastHalfTtlStop(roundTripMs, raised, p.ttlMs) : null)
        decided = { raisedMs, fromMs: cur.config.leadMs, retry: null }
        return {
          ...cur,
          config: raisedMs === null ? cur.config : { ...cur.config, leadMs: raisedMs },
          lastUsed: raisedMs === null || cur.lastUsed === null ? cur.lastUsed : { ...cur.lastUsed, leadMs: raisedMs },
          last: usage === null ? cur.last : { read: usage.cache_read_input_tokens, write: usage.cache_creation_input_tokens },
          stop: stop ?? cur.stop,
        }
      })
  // A reply served without the cache moves no touch: the countdown keeps running from the last one. A reply that read it moves
  // the touch even when keepalive stops after it, so the countdown does not show a cache just refreshed as expired.
  if (applied && servedFromCache) {
    const touched = (await $.state.get(TOUCH)).value ?? null
    await $.state.set(TOUCH, touched === null ? p.decidedMs : Math.max(touched, p.decidedMs))
    await settleColdMark($)
  }
  if (applied && decided.raisedMs !== null) {
    debugLine($, 'cachier lead', {
      time: new Date(p.decidedMs).toISOString(),
      from_s: decided.fromMs / 1000,
      to_s: decided.raisedMs / 1000,
      round_trip_ms: roundTripMs,
    })
  }
  const spend = usage === null ? null : forkSpend(usage, p.view, moneyOf(p.view))
  await tallyWrite($, (t) => countPing(t, spend, applied ? decided.raisedMs : null, { late, pauseEpoch: p.pauseEpoch }))
  debugLine(
    $,
    'cachier ping',
    pingLine({
      decidedMs: p.decidedMs,
      seq: p.seq,
      generation: p.generation,
      leadMs: p.leadMs,
      ttlMs: p.ttlMs,
      roundTripMs,
      usage,
      outcome,
      stale: !applied,
      retry: applied ? decided.retry : null,
    }),
  )
}

// A ping's fork, from its send to its end. The TTL bounds the wait: a reply still missing when it lapses stops keepalive, since
// the cache may have expired, and the fork's own reply is logged as it arrives. A throw in the state write is reported under the `refresh` budget, and fails
// closed.
const settlePing = async ($: Dollar, p: Ping) => {
  try {
    let lapse: () => void = () => {}
    const lapsed = new Promise<Ended>((resolve) => {
      lapse = () => resolve({ kind: 'lapsed' })
    })
    const timer = $.clock.after(p.ttlMs, lapse)
    const ended = await Promise.race([
      p.fork.then(
        (reply): Ended => ({ kind: 'reply', reply }),
        (err: unknown): Ended => ({ kind: 'threw', err }),
      ),
      lapsed,
    ])
    timer.cancel()
    await applyPing($, p, ended, false)
    if (ended.kind === 'lapsed') {
      inBackground(
        $,
        'refresh',
        p.fork.then(
          (reply) => applyPing($, p, { kind: 'reply', reply }, true),
          (err: unknown) => applyPing($, p, { kind: 'threw', err }, true),
        ),
      )
    }
  } catch (err) {
    faultReport($, 'refresh', err)
    gapBroken = true
  }
}

// What the rest fact is decided from: the option, the held rest reading's window, the clock, the cache a stop would let lapse with the break-even count the keepalive run on it
// uses, this session's last request (the view's touch, never the live touch, which every answered refresh moves) and the night step's state, so the pane's snapshot and the
// tick, asking from the same held state, decide alike whatever the store does.
const restInputsOf = (keepaliveOn: boolean, view: CacheView, money: Money, nowMs: number): RestInputs => ({
  option: overnightOption,
  keepaliveOn,
  window: restReading.window,
  nowMs,
  cache: view.kind === 'known' ? { ttlLabel: view.ttlLabel, ttlMs: view.ttlMs, breakEven: breakEvenOf(view, money) } : null,
  touchMs: view.kind === 'known' ? view.touchMs : null,
  read: night.read,
  stepMs: night.stepMs,
  actionMs: night.actionMs,
  scan: night.scan,
})

// The tick's rest fact. Only the tick scans the other sessions' action times, and only when every other condition gives a due fact and the scan on hand does not stand,
// so the store is read no oftener than that, and not at all with keepalive off or a stop held.
const restNow = async ($: Dollar, k: KeepaliveState, view: CacheView, money: Money, nowMs: number): Promise<{ fact: RestFact; inputs: RestInputs }> => {
  let inputs = restInputsOf(k.config !== null, view, money, nowMs)
  if (k.stop === null && scanWanted(inputs)) {
    await nightScan($, night, nowMs)
    inputs = restInputsOf(k.config !== null, view, money, nowMs)
  }
  return { fact: restFactOf(inputs), inputs }
}

// The debug line of a step: when it was taken, the window it fell in, this session's idle time and the newest action found across sessions, and the outcome of the compaction the step also asked
// for, which is left out where it asked for none.
const stepLine = ($: Dollar, atMs: number, i: RestInputs, compaction?: Compaction) =>
  debugLine($, 'cachier overnight', {
    time: new Date(atMs).toISOString(),
    window: i.window === null ? null : windowTextOf(i.window),
    idle_ms: i.touchMs === null ? null : atMs - i.touchMs,
    newest_prompt: i.scan.kind === 'done' && i.scan.newestMs !== null ? new Date(i.scan.newestMs).toISOString() : null,
    compaction,
  })

// The end of a step whose stop has committed: the compaction, where the step asks for one, then the step's debug line, which states its outcome, and the second notice, once per install, which says
// whether a compaction stood. It is asked for only by a step whose mark has landed in the store: a refused write of the mark tells nothing in this load, and a later step does. The stop stands
// whatever the compaction comes to, and the compaction is the day's one try. The mark's write is a wait in which the user can act, so the compaction itself leaves a user who has acted since the
// step alone (nightCompact).
const settleStep = async ($: Dollar, atMs: number, i: RestInputs, marked: boolean, compacting: boolean) => {
  const compaction = compacting ? await nightCompact($, night, atMs) : undefined
  stepLine($, atMs, i, compaction)
  if (marked && (await nightNotice($, night, 'step'))) $.ui.log(stepNoticeOf(atMs, compaction?.kind === 'stood'))
}

// What a tick decides from, looked at together: keepalive's state as held, the clock, the cache, this session's live touch, the prices and the rest fact. Null where the tick has nothing
// to decide: a failed write left the gap broken, or keepalive is off.
const tickLook = async ($: Dollar) => {
  if (gapBroken) return null
  const held = await $.state.get(KEEPALIVE)
  const k = held.value ?? INITIAL
  if (k.config === null) return null
  const decidedMs = await $.clock.now()
  const view = await effectiveView($)
  const live = (await $.state.get(TOUCH)).value ?? null
  const money = moneyOf(view)
  return { held, k, decidedMs, view, live, money, rest: await restNow($, k, view, money, decidedMs) }
}

// One tick. A ping starts only when the state, read here, says it may, and the commit of its count checks that the state
// has not moved since: the fork is sent straight after that commit, with no await between.
const keepaliveTick = async ($: Dollar) => {
  if (pinging) return
  pinging = true
  try {
    let seen = await tickLook($)
    if (seen === null) return
    // The first notice, once per install: the step can act for this user, whatever the moment and whatever stop is held. The record is written before the line. The ask waits on the store,
    // and what the user does in that wait is not in the look: turning keepalive on notes its time in memory before its edit lands, and a commit made between the two passes the version check.
    // A tick that asked looks again.
    const learned = seen.rest.inputs.window
    if (seen.rest.fact.canAct && learned !== null && noticeOpen(night, 'window')) {
      if (await nightNotice($, night, 'window')) $.ui.log(windowNoticeOf(learned))
      seen = await tickLook($)
      if (seen === null) return
    }
    const { held, k, decidedMs, view, live, money, rest } = seen
    const verdict = step(k, view, live, gapOpen(k), decidedMs, money, null, rest.fact, null)
    if (verdict.kind === 'stop') {
      const committed = await $.state.set(KEEPALIVE, { ...k, stop: verdict.reason }, { ifVersion: held.version })
      // The stop a due fact gave is the day's step: it is recorded once the commit has landed, so a commit that lost its version check uses nothing up and the next tick decides again.
      if (committed.isSet && verdict.reason === OVERNIGHT_STOP && rest.fact.kind === 'due') {
        const marked = await nightStepped($, night, decidedMs)
        // A conversation at the floor is compacted, but only once the mark has landed: a step whose mark was refused leaves a later load free to step the same day, and it would compact again. The context is
        // the one the next request would write, the last request's prompt and its reply.
        const compacting = marked && view.kind === 'known' && compactionDueOf(view.promptTokens + view.outputTokens)
        const settled = settleStep($, decidedMs, rest.inputs, marked, compacting)
        // The compaction runs apart from the tick, which it would hold single-flight for as long as the engine takes, with the stop re-taken and the notices asked for in the meantime.
        if (compacting) inBackground($, 'night step', settled)
        else await settled
      }
      return
    }
    if (verdict.kind !== 'ping' || view.kind !== 'known' || k.config === null) return
    const seq = k.seq + 1
    inFlight = { seq, generation: k.generation, remaining: k.remaining - 1, touchMs: live }
    const committed = await $.state.set(KEEPALIVE, { ...k, remaining: k.remaining - 1, seq }, { ifVersion: held.version })
    if (!committed.isSet) return
    const fork = $.model.fork({ prompt: PING_PROMPT })
    await settlePing($, { fork, view, generation: k.generation, seq, decidedMs, leadMs: k.config.leadMs, ttlMs: view.ttlMs, pauseEpoch: k.pauseEpoch })
  } finally {
    pinging = false
    inFlight = null
  }
}

// Whether the refresh the tick has in flight is one the pie counts as still to come: the state carries what its commit wrote (the seq, the generation and the refreshes left) and the touch is
// still the one it was sent against. So a draw before the commit sees the old seq and counts none; once the reply has moved the touch the refresh is counted by the touch alone; a prompt, a
// toggle or a cold mark moves the generation, so a reply the tick will discard is not counted; and a refusal that is retried gives its refresh back to the state, which counts it. A draw reads the
// touch, then keepalive's state, then this with no wait after the state: a commit comes before the reply that moves the touch, so the other order could count one refresh by both.
const inFlightFor = (k: KeepaliveState, liveMs: number | null): boolean =>
  inFlight !== null && k.seq === inFlight.seq && k.generation === inFlight.generation && k.remaining === inFlight.remaining && liveMs === inFlight.touchMs

// The span the pie's quarters count while keepalive's planned refreshes extend the time to staleness, else undefined, and the quarters count the TTL alone. `counted` is the view keepalive counts and `shown`
// the stored view the reading is built from, whose TTL the span is worked out at; `flying` is `inFlightFor`'s answer, which adds one refresh still to come.
const pieSpanOf = (k: KeepaliveState, counted: CacheView, shown: CacheView, liveMs: number | null, nowMs: number, flying: boolean): PieSpan | undefined => {
  const planned = plannedOf(k, counted, liveMs, nowMs)
  if (planned === null || shown.kind !== 'known') return undefined
  const { leadMs, count, left } = planned
  return { spanMs: runSpanMs(leadMs, shown.ttlMs, count), beyondMs: runSpanMs(leadMs, shown.ttlMs, left + (flying ? 1 : 0)) - shown.ttlMs }
}

// Turns keepalive off, as `/cachier keepalive off` does. The pie's press and the command both make this toggle, and it takes a session auto governs for the user, in its own edit
// (takenOver): auto's switches make their own, with keepalive.ts's transitions, and so do not take the session over.
const turnOff = async ($: Dollar): Promise<string> => {
  await editKeepalive($, (k) => takenOver(off(k)))
  return 'keepalive off'
}

// Turns keepalive on with a lead and a count: a state change only, which the pie's click and the command both make, and which takes a session auto governs for the user, as turnOff does.
// Returns the figures the run starts with, and the standing mark's cause, for the command's answer.
const turnOn = async ($: Dollar, leadMs: number, count: number | null) => {
  const nowMs = await $.clock.now()
  // The user's action ends the rest's held step: noted before the edit below, which clears any stop.
  await userActed($, nowMs)
  const { view, cause } = await effectiveWithCause($)
  const live = (await $.state.get(TOUCH)).value ?? null
  const money = moneyOf(view)
  const runCount = countNow(count, view, money, leadMs, nowMs)
  await editKeepalive($, (k) => takenOver(enable(k, leadMs, count, runCount, view, live, nowMs)))
  await tallyWrite($, (t) => ({ ...t, raisedMs: null }))
  // The stop enable wrote, and whether the cache is warm, both worked out from the same figures.
  return { view, cause, money, runCount, stop: enabledStop(view, leadMs, live, nowMs), warm: !expiredAt(view, live, nowMs) }
}

// A session that starts on, at the defaults a click uses. No cache is read yet, so the run waits for its figures, which the hover
// and the details pane show once they are known. A failure is reported under the `session` budget and leaves keepalive off.
const startOn = async ($: Dollar) => {
  if (defaultRun === undefined) return
  try {
    const nowMs = await $.clock.now()
    const view = await effectiveView($)
    const live = (await $.state.get(TOUCH)).value ?? null
    const runCount = countNow(null, view, moneyOf(view), defaultRun.leadMs, nowMs)
    await editKeepalive($, (k) => enable(k, defaultRun!.leadMs, null, runCount, view, live, nowMs))
  } catch (err) {
    faultReport($, 'session', err)
  }
}

// A session that starts under auto: keepalive off as the reset left it, with auto in charge of switching it. A failure is reported under the `session` budget and leaves no one in charge,
// which is the mode that costs nothing.
const startAuto = async ($: Dollar) => {
  try {
    await editKeepalive($, underAuto)
  } catch (err) {
    faultReport($, 'session', err)
  }
}

// Sets the mode new sessions start in through the plugin's own option, so /config shows the same value. The engine reloads
// the plugin with it, and a reload keeps this session's state: the session's own mode is left as it is.
const setDefault = async ($: Dollar, mode: Mode): Promise<string> => {
  const r = await $.config.set({ key: `${PLUGIN}.keepalive_default`, value: mode })
  if (r.deny !== undefined) return `keepalive default unchanged: ${r.deny}`
  const starts = mode === 'auto' ? 'switch keepalive on or off themselves when your recorded pauses show a saving' : `start with keepalive ${mode}`
  return `keepalive default: ${mode}. Sessions started from now on ${starts}; this one stays as it is.`
}

// The words a drawing shows, in order: its strings, the labels of its buttons and links, and the text a leaf holds in its props (a
// Markdown's `text`, a Code's `source`, a picture's `alt`). A drawing with none shows nothing. The engine's own node is opaque, drawn by
// core from the props: its words are the mode labels it was given (`modes`).
const LEAF_WORDS = ['label', 'text', 'source', 'alt'] as const
const wordsOf = (node: unknown, modes: readonly string[]): string => {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map((child) => wordsOf(child, modes)).join('')
  if (typeof node !== 'object' || node === null) return ''
  const el = node as { type?: unknown; props?: Partial<Record<(typeof LEAF_WORDS)[number], unknown>>; children?: unknown }
  if (el.type === 'engine') return modes.join(' & ')
  const own = LEAF_WORDS.map((prop) => el.props?.[prop]).filter((word): word is string => typeof word === 'string')
  return own.join('') + wordsOf(el.children, modes)
}

// The pie's click: the same toggle as the command, with no answer shown. A press that throws is reported under the `press` budget and named on the status line
// until a press completes.
export const pressCountdown = async ($: Dollar, defaults: Defaults) => {
  try {
    const k = (await $.state.get(KEEPALIVE)).value ?? INITIAL
    const press = pressOf(k, defaults)
    if (press.kind === 'off') {
      await turnOff($)
    } else {
      await turnOn($, press.leadMs, press.count)
    }
    pressFailure = null
  } catch (err) {
    faultReport($, 'press', err)
    pressFailure = PRESS_FAILED
  }
}

// The settings the status answer names: each one's value, where the value came from when that is knowable, and what changes it. A
// setting that changes only new sessions says so. `kept` is the count a run keeps where the reasons give another (keptOf), named as the one
// the pause started with.
const settingsOf = (raw: CacheView, run: { leadMs: number; count: number | null } | undefined, kept: number | null, tally: TallyState, view: CacheView, money: Money, nowMs: number): Setting[] => {
  const known = raw.kind === 'known'
  const hour = known && raw.ttlLabel === '1h'
  // The TTL a switch steps to: the label's other value, the 1-hour one while none is read.
  const other = hour ? '5m' : '1h'
  const pinned = run?.count ?? null
  const learned = pinned === null && run !== undefined && view.kind === 'known' && learnedNow(view, money, run.leadMs, nowMs) !== null
  return [
    {
      name: 'TTL',
      value: known ? raw.ttlLabel : 'not read yet',
      source: known ? 'last response' : null,
      change: `${ttlSwitchOf(other)} for ${other} (new sessions)`,
    },
    {
      name: 'lead',
      value: run === undefined ? 'not set' : secsTerse(run.leadMs),
      source: tally.raisedMs === null ? null : `raised: ${SLOW_REFRESH}`,
      change: spanOf(`${KEEPALIVE_COMMAND} on <lead_s>`),
    },
    {
      name: 'refreshes/pause',
      value: pinned !== null ? `${pinned}, pinned` : kept !== null ? `${kept}` : learned ? 'learned' : 'break-even',
      // The cap bounds the break-even and learned counts, never a pinned one (runCountOf) or a kept one.
      source: pinned !== null ? null : kept !== null ? KEPT_COUNT : defaultRun?.cap == null ? null : 'keepalive_count cap',
      change: `${spanOf(`${KEEPALIVE_COMMAND} on <lead_s> <count>`)} or keepalive_count`,
    },
    { name: 'start mode', value: defaultMode, source: 'keepalive_default', change: `${spanOf(`${KEEPALIVE_COMMAND} default on|off|auto`)} (new sessions)` },
    { name: 'unit', value: money.unit, source: 'cost_unit', change: unitSwitchOf(money.unit === 'dollars' ? 'tokens' : 'dollars') },
    { name: 'night stop', value: overnightOption, source: 'overnight', change: 'overnight' },
  ]
}

// The figures and sentences the status answer's sections state. The clock is read first, then each state key once, in sequence:
// not an atomic snapshot, so a write that lands between two reads can leave figures from two moments. The touch is read before keepalive's
// state, which the pie's count of a refresh in flight needs (`inFlightFor`). A surface that states the
// sections calls it: the status answer, which lays them out wrapped at 48 columns, and the details pane's draw, which lays them out for the engine to wrap.
const snapshotNow = async ($: Dollar): Promise<Snapshot> => {
  const nowMs = await $.clock.now()
  const live = (await $.state.get(TOUCH)).value ?? null
  const held = (await $.state.get(KEEPALIVE)).value ?? INITIAL
  const flying = inFlightFor(held, live)
  const raw = (await $.state.get(VIEW)).value ?? NO_CACHE
  const cold = (await $.state.get(COLD)).value ?? null
  const view = effectiveOf(raw, cold)
  // The cause of the mark that made the view so: the Cache line and the Keepalive reason both name the reset by it.
  const cause = cold?.reason ?? null
  const money = moneyOf(view)
  const tally = (await $.state.get(TALLY)).value ?? INITIAL_TALLY
  const stats = (await $.state.get(STATS)).value ?? INITIAL_STATS
  // The rebuild is priced once here: the figure and the 'in tokens' reason both come from this spend.
  const rebuildPriced = raw.kind === 'known' ? rebuildSpendOf(raw, money) : null
  const rebuild = rebuildPriced === null ? '' : uponOf(rebuildPriced, money.unit)
  const reading = readingOf(raw, live, cold, nowMs, rebuild, pieSpanOf(held, view, raw, live, nowMs, flying))
  // The lines that state a refresh price state the rebuild beside it while the cache is warm.
  const pair = { warm: reading?.state === 'warm', rebuild: rebuildPriced }
  // The reason is given only where the warmth line draws the figure (rebuildDrawnOf): not on a warm cache, nor after /clear, which leaves the view known and no reading.
  const rebuildSpend = rebuildDrawnOf(reading, rebuild) ? rebuildPriced : null
  const judged = (await $.state.get(JUDGED)).value ?? NO_JUDGED
  const run = runOf(held, defaultRun)
  const rundown = rundownSections(tally, stats, money)
  // The best-setup block is worked out first: the TTL block leaves out the setup row it has when it is shown.
  const best = sentenceNow(held, view, money)
  const balance = sessionBalanceLine(judged, money.unit)
  const refreshes = sessionLineOf(tally, money)
  const kept = keptOf(held, view, money, nowMs)
  // The rest fact the tick would act on, from the same held state, so the heading and the rows agree with it.
  const rest = restInputsOf(held.config !== null, view, money, nowMs)
  const verdict = step(held, view, live, gapOpen(held), nowMs, money, rebuildPriced, restFactOf(rest), cause)
  // The pie's own judgement, from the held state and the view under the cold mark, judged once: the Cache line's glyph and the Keepalive section's
  // colour sentence both read it, so the sentence is shown exactly where the glyph can be amber or red.
  const pie = pieOf(reading, held.config !== null, costOf(held, view, money, pair)?.label ?? null, held.stop !== null)
  // The mark's cause goes beside the reading: a /clear mark, or a mark over no cache, leaves no reading, and the line still names the reset.
  const cache = cacheLineOf(reading, raw.kind === 'known' ? raw.ttlLabel : '5m', rebuild, pie, cause)
  // While keepalive is off, the offer a press would start: the same figure the tick writes, from the same inputs.
  const offer = held.config === null && defaultRun !== undefined ? offerNow(held, view, money, nowMs, defaultRun, pair) : null
  return {
    cache: cache === null ? [] : [cache],
    keepalive: {
      state: verdict.heading,
      tone: HEADING_TONE[verdict.heading],
      lines: [
        autoRowNow(held, view, money) ?? '',
        ...(verdict.why === null ? [] : [verdict.why]),
        ...(pie.colour === null ? [] : [pie.colour]),
        ...(offer === null ? [] : offer.lines),
        ...verdict.lines,
        ...countLines(held, view, money, nowMs, kept),
        ...(defaultRun === undefined ? [] : [breakEvenLine(held, view, money, defaultsNow(defaultRun, view, money, nowMs))]),
        // The held reading's row, handed out as a copy as the pie's sentence is, so the line a surface lays out is never the held one.
        restReading.row.map((run) => ({ ...run })),
        overnightRowOf(rest),
        balance,
        ...rundown.keepalive,
      ].filter((line) => line !== ''),
    },
    // This session opens with the newest reply and the cache use, then repeats the Keepalive section's refreshes line and balance, and the Advice
    // section's misses line, word for word. Before the first refresh the refreshes line is the fallback here, this section's own.
    session: [...rundown.use, refreshes === '' ? noRefreshesLine() : refreshes, balance, ...rundown.advice].filter((line) => line !== ''),
    advice: [...best, ...ttlLineNow(held, view, money, best.length > 0), ...rundown.advice, ...unitNotes(money, view, rebuildSpend, tally, stats)],
    settings: settingsOf(raw, run, kept, tally, view, money, nowMs),
  }
}

const cachierCommand = async ($: Dollar, args: string, origin: { kind: string }, presentation: CommandPresentation): Promise<string> => {
  const request = parseRequest(args)
  switch (request.kind) {
    case 'status': {
      const snap = await snapshotNow($)
      // On the main screen the answer opens with the fullscreen section; the pane's draw gathers its own snapshot, which never has it.
      return answerOf((await fullscreenOff(presentation, origin, () => $.session.surfaces())) ? { ...snap, fullscreen: FULLSCREEN } : snap)
    }
    case 'list':
      return LIST
    case 'off':
      return turnOff($)
    case 'on': {
      // Only the user's own toggle turns keepalive on: a command from a plugin, a schedule or a peer is refused.
      if (!isUserPrompt(origin)) return `keepalive stays off: only the user's own ${KEEPALIVE_COMMAND} turns it on.`
      const { view, cause, money, runCount, stop, warm } = await turnOn($, request.leadMs, request.count)
      return enableText(view, request.leadMs, runCount, stop, money, { warm, rebuild: view.kind === 'known' ? rebuildSpendOf(view, money) : null }, cause)
    }
    case 'default':
      // As with on, only the user's own command makes keepalive start on in later sessions, or switch itself on there, which spends the same money.
      if (request.mode !== 'off' && !isUserPrompt(origin)) return `keepalive default stays: only the user's own ${KEEPALIVE_COMMAND} sets it ${request.mode === 'on' ? 'on' : 'to auto'}.`
      return setDefault($, request.mode)
  }
}

// An empty path is a hook with no local transcript, not a file to read.
const transcriptOf = (path: unknown): string | undefined => (typeof path === 'string' && path !== '' ? path : undefined)

// What the status line says: only what is wrong, each in one clause. Null when nothing is, and the line is cleared.
export const alarmOf = async ($: Dollar, view: CacheView): Promise<string | null> => {
  const alarms: string[] = []
  if (gapBroken) alarms.push('a state write failed; see the debug log')
  if (statsBroken) alarms.push('stats write failed; see the debug log')
  if (view.kind === 'unread') alarms.push('TTL unread; see the debug log')
  if (pressFailure !== null) alarms.push(pressFailure)
  const paneFault = paneAlarm()
  if (paneFault !== null) alarms.push(paneFault)
  const k = (await $.state.get(KEEPALIVE)).value ?? INITIAL
  const failure = failureOf(k, await effectiveView($))
  if (failure !== null) alarms.push(failure)
  return alarms.length === 0 ? null : alarms.join(' · ')
}

// The status answer's notes on the unit. In tokens, what a cache write costs in reads on this model, which no token count says by
// itself. In dollars, why a figure is shown in tokens instead, once per reason. `rebuild` is the rebuild figure's spend, null where none is drawn.
const unitNotes = (money: Money, view: CacheView, rebuild: Spend | null, tally: TallyState, stats: StatsState): Line[] => {
  if (money.unit === 'tokens') {
    const ratio = writeReadRatio(money.list, money.model, money.ttl)
    return ratio === null || money.model === null
      ? []
      : [`${money.ttl} write ≈ ${Math.round(ratio)} reads (${money.model})`]
  }
  const ping = view.kind === 'known' ? spendOf(money.list, view.model, view.speed, { ...NO_KINDS, read: view.promptTokens }) : null
  const spends: (Spend | null)[] = [ping, rebuild, tally.session.spend, stats.misses.lapse.spend, stats.misses.cold.spend, stats.misses.unexplained.spend, stats.saved.spend, stats.saved.avoided, stats.ranOut.spend, stats.notNeeded.spend, stats.use.uncached, stats.use.read, stats.use.written]
  const whys = new Set(spends.flatMap((sp) => (sp !== null && sp.usd === null && sp.why !== null ? [sp.why] : [])))
  return [...whys].map((why) => labelled('in tokens:', ` ${why}`))
}

// One draw at a time: a tick that comes while the last tick's draw runs skips its own, and the next tick draws the figures, so two
// draws never write the hint together.
const drawOnce = singleFlight()

// The pause the marker judges at `nowMs`, from the state as it stands.
const pauseNow = async ($: Dollar, nowMs: number): Promise<Pause | null> => {
  if (defaultRun === undefined) return null
  const k = (await $.state.get(KEEPALIVE)).value ?? INITIAL
  const view = await effectiveView($)
  const live = (await $.state.get(TOUCH)).value ?? null
  const tally = (await $.state.get(TALLY)).value ?? INITIAL_TALLY
  const money = moneyOf(view)
  return pauseOf(k, view, live, tally.pause.spend, money, defaultsNow(defaultRun, view, money, nowMs), nowMs)
}

// The pause a prompt is about to end, as the history keeps it: where it started, the TTL, the price ratio, and the transcript whose
// key keeps it. Null outside an idle gap or with no warm cache, so a prompt typed during a turn or before the first reply records nothing.
type PauseStart = { startMs: number; ttlMs: number; ratio: number | null; contextTokens: number; path: string }

const pauseStartNow = async ($: Dollar): Promise<PauseStart | null> => {
  const k = (await $.state.get(KEEPALIVE)).value ?? INITIAL
  const view = await effectiveView($)
  if (k.active || !k.gap || view.kind !== 'known') return null
  // The transcript the prompt is entered in: the path learned, which the state names only once the learn's write lands; before any
  // learn, a reload's state. A known view is only written while the state names a transcript (readOnce), so one is always named here.
  const named = (await $.state.get(TRANSCRIPT)).value
  const path = heldPath ?? (typeof named === 'string' ? named : null)
  if (path === null) return null
  return { startMs: view.touchMs, ttlMs: view.ttlMs, ratio: ratioOf(view, moneyOf(view)), contextTokens: view.promptTokens, path }
}

// The user's action at `atMs`, for the night step. Its time is in memory before anything is awaited, so a caller's edit that clears the stop, made once this returns, is never seen
// by a tick that finds the step still standing; the store takes it a moment after. It is written under the transcript the action was made in: the learned one, else the one the
// state names, as the pause recording takes it, which this teaches the step when no hook has taught this load one. A state that names none leaves the time held until the path is
// learned.
const userActed = async ($: Dollar, atMs: number) => {
  inBackground($, 'night step', nightAction($, night, atMs))
  if (night.id !== null) return
  const named = (await $.state.get(TRANSCRIPT)).value
  if (typeof named === 'string' && night.id === null) inBackground($, 'night step', nightLearn($, night, named))
}

// Reads the pauses under a transcript's own key into this session, once the path is learned. The key comes from the path the hook
// carries, never from the transcript state, which may still name the one before. A failed read is reported under the `pause store` budget, once while it keeps failing
// (sessionFailed), and leaves its key's records unread; the next tick reads again (sessionRetry). A pause a prompt ended while the read ran
// stays appended, so it is counted whichever way the read was answered. A pane drawn meanwhile priced other pauses, and a still footer state
// draws nothing again, so the pane is drawn again here.
const sessionLoad = async ($: Dollar, path: string) => {
  const reading = { path }
  sessionReading = reading
  const key = keyOf(path)
  let held: unknown
  try {
    held = await $.store.get(key)
  } catch (err) {
    if (sessionFailed !== path) faultReport($, 'pause store', err)
    // A read of a path no longer held is reported under `pause store`, and leaves the held path's mark alone, so its retries stay unreported.
    if (heldPath === path) sessionFailed = path
    return
  } finally {
    if (sessionReading === reading) sessionReading = undefined
  }
  if (heldPath !== path) return
  sessionFailed = undefined
  stored = { key, records: recordsOf(held) }
  $.ui.invalidate('ui.render')
}

// A tick reads this session's pauses again while the held path's read has not landed and none is running, so a failed read does not
// leave the best-setup block on recent pauses for the rest of the session.
const sessionRetry = ($: Dollar) => {
  if (heldPath !== undefined && stored === undefined && sessionReading?.path !== heldPath) inBackground($, 'pause store', sessionLoad($, heldPath))
}

// Records a pause a prompt ended, under the key of the transcript the prompt was entered in, in the history the count is learned from and
// in the appended pauses. Only this session writes that key, and its newest pause is what the context grew from. A failed read or write is
// reported under the `pause store` budget; the pause still counts. After a failed read nothing is written, since the write would replace the pauses the key holds with this
// one.
const historyWrite = async ($: Dollar, started: PauseStart, endMs: number) => {
  const key = keyOf(started.path)
  let held: unknown
  let readFailed = false
  try {
    held = await $.store.get(key)
  } catch (err) {
    faultReport($, 'pause store', err)
    readFailed = true
  }
  // The growth counts from the newest pause the key holds: the records this read returned, the last landed read's, and the appended ones
  // under the key. One whose write was refused is in no key, and a failed read returns none.
  const own = [...recordsOf(held), ...(stored?.key === key ? stored.records : []), ...appendedUnder(key)]
  const newest = own.reduce<PauseRecord | undefined>((a, r) => (a === undefined || r.startMs > a.startMs ? r : a), undefined)
  const record = recordOf(started.startMs, endMs, started.ratio, started.ttlMs, started.contextTokens, newest === undefined ? [] : [newest])
  replaceHistory([...history, record].slice(-HISTORY_BOUND))
  // Before any learn, the learn decides by the key: a pause kept under another transcript than the one learned since is that session's, not
  // this one's.
  appendedPauses = [...appendedPauses, { key, record }].slice(-HISTORY_BOUND)
  appendedKeys.add(key)
  if (heldPath === undefined) sessionKey = key
  // No state write covers the in-memory changes above, so an open pane is asked to draw again.
  if (isPaneOpen()) $.ui.invalidate('ui.render')
  if (readFailed) return
  try {
    await $.store.set(key, appended(held, record))
  } catch (err) {
    faultReport($, 'pause store', err)
  }
}

// The most store calls loadHistory has running at once: a store with many sessions' keys is not asked about all of them together.
const STORE_CALLS = 8

// Runs `work` on each key by a pool of STORE_CALLS workers, each taking the next key as its last call lands, until every key is taken
// or one call rejects. Each key is its own session's and none waits on another. The first call that rejects rejects the whole, and no
// worker takes a key after it.
const pooled = async (keys: readonly string[], work: (key: string, i: number) => Promise<void>): Promise<void> => {
  let next = 0
  let rejected = false
  const worker = async () => {
    while (!rejected && next < keys.length) {
      const i = next++
      try {
        await work(keys[i]!, i)
      } catch (err) {
        rejected = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(STORE_CALLS, keys.length) }, worker))
}

// Each key's value. The first read refused rejects the whole (pooled).
const readKeys = async ($: Dollar, keys: readonly string[]): Promise<Record<string, unknown>> => {
  const values: unknown[] = []
  await pooled(keys, async (key, i) => {
    values[i] = await $.store.get(key)
  })
  return Object.fromEntries(keys.map((key, i) => [key, values[i]]))
}

// Deletes the keys. Each delete is tried, a refused one included, since each key is its own; the first refusal is reported under `pause store`, once, and
// a key left stays stale, so the next load deletes it again. A key this load (the module's, appendedKeys) has written a pause under is
// left, whenever it was written: one written after the keys were read was judged stale without it, and a delete would drop that pause
// from the store.
const deleteKeys = async ($: Dollar, keys: readonly string[]): Promise<void> => {
  let refusal: { err: unknown } | undefined
  await pooled(keys, async (key) => {
    if (appendedKeys.has(key)) return
    try {
      await $.store.delete(key)
    } catch (err) {
      refusal ??= { err }
    }
  })
  if (refusal !== undefined) faultReport($, 'pause store', refusal.err)
}

// Reads every session's pauses into the history the count is learned from, and deletes the keys that hold only pauses
// older than the newest it keeps. At each start and reload: other sessions' later pauses are read at the next one. The history is what
// the store holds, as read, and the appended pauses; a record the store has dropped is not brought back from the last history.
const loadHistory = async ($: Dollar) => {
  const all = await $.store.keys()
  const keys = all.filter((key) => key.startsWith(KEY_PREFIX))
  const held = await readKeys($, keys)
  const stale = staleKeys(held)
  const read = Object.entries(held)
    .filter(([key]) => !stale.includes(key))
    .flatMap(([, value]) => recordsOf(value))
  replaceHistory(
    merged(read, appendedPauses.map((u) => u.record))
      .sort((a, b) => a.startMs - b.startMs)
      .slice(-HISTORY_BOUND),
  )
  // A pane drawn before the read priced no history, and a still footer state draws nothing again, as in sessionLoad.
  $.ui.invalidate('ui.render')
  await deleteKeys($, stale)
  // The night step's old keys go with the stale pause keys: the list read above holds them, whatever the pause filter kept.
  await nightClean($, night, all, await $.clock.now())
}

// The history read in flight. A process's start runs both classic.SessionStart and session.start, and the second shares the first's read
// instead of reading every key again. A failed read is reported here under the `pause store` budget, once, for both callers.
let historyLoading: Promise<void> | null = null
// Whether this load of the mod has finished its first history read, a failed one included: `historyLoading` is null before a read and after a failed one alike, so it cannot say. Auto
// decides only once it is set, and a failed read is not tried again for it. Cleared in register(), so a reload waits for its own read.
let historyLoaded = false
const loadHistoryOnce = ($: Dollar): Promise<void> => {
  historyLoading ??= loadHistory($).catch((err: unknown) => faultReport($, 'pause store', err)).finally(() => {
    historyLoading = null
    historyLoaded = true
  })
  return historyLoading
}

// The count learned for a pause starting now on this cache, at this lead; null where break-even stands: no warm cache, no
// price, or a history that does not beat it. Recomputed only when its inputs change, since every tick asks.
const learnedNow = (view: CacheView, money: Money, leadMs: number, nowMs: number): Learned | null => {
  if (view.kind !== 'known' || defaultRun === undefined) return null
  const ratio = ratioOf(view, money)
  if (ratio === null) return null
  const maxCount = runCountOf(null, view, money, defaultRun.cap)
  const hour = new Date(nowMs).getHours()
  const key = [hour, maxCount, view.ttlMs, leadMs, ratio].join('|')
  learnedMemo = memoised(learnedMemo, [history], key, () => learnedOf(history, hour, maxCount, { ttlMs: view.ttlMs, leadMs, ratio }))
  return learnedMemo.value
}

// The count a running unpinned run keeps when the reasons now give another, else null (keptCount). The Settings line and the count line
// both read it, so they agree.
const keptOf = (k: KeepaliveState, view: CacheView, money: Money, nowMs: number): number | null =>
  k.config === null ? null : keptCount(k, countNow(null, view, money, k.config.leadMs, nowMs))

// The status answer's line on how many refreshes a pause sends: the learned count while one is in force and nothing is pinned, else why the
// count is what it is. The run is the one a click would start, or the running one, with its own lead and pin. A running run's line reports
// the count it sends (`runCount`), not one worked out now: from a pause's first refresh that count is kept (recount). `kept` is keptOf's,
// worked out once by the caller, so this line and the Settings line name the same count.
const countLines = (k: KeepaliveState, view: CacheView, money: Money, nowMs: number, kept: number | null): Line[] => {
  if (defaultRun === undefined || view.kind !== 'known') return []
  const run = runOf(k, defaultRun)
  if (kept === null && run.count === null) {
    const l = learnedNow(view, money, run.leadMs, nowMs)
    if (l !== null) return [learnedLine(l, view.ttlMs)]
  }
  return [countLineOf(run.count, view, money, defaultRun.cap, kept)]
}

// Whether a new session at `ttl` ends up with keepalive on under auto, which starts it off and switches it on where keepalive on clears the advice's bar over off at that TTL (compareOnOff), at the
// run the new session starts with, over the 50 newest pauses across sessions: the pauses its first decision reads, it having none of its own. It does not see the hour's learned count, so a first prompt in an hour that learns no refresh is not switched on, though this says on. Memoised on the history and the inputs it reads.
const autoStartsOn = (rates: TtlRates, cap: number | null, ttl: TtlLabel, run: { leadMs: number; pinned: number | null }): boolean => {
  const key = [JSON.stringify(rates), cap, ttl, run.leadMs, run.pinned].join('|')
  autoStartMemo = memoised(autoStartMemo, [history], key, () => {
    const comparison = compareOnOff({ session: NO_PAUSES, history, rates, cap }, ttl, run)
    return comparison.kind === 'priced' && comparison.favours === 'on'
  })
  return autoStartMemo.value
}

// How a new session runs keepalive, as a switch of TTL needs one, at the options' lead and pin, since it has no lastUsed: on or off as keepalive_default says (defaultMode). Under auto it starts off and auto
// switches it, so it is on where auto reaches on at the other TTL to the current one (autoStartsOn, which ignores the hour's learned count), and `auto` says so.
const newSessionRun = (d: Defaults, rates: TtlRates, current: TtlLabel): Inputs['fresh'] => {
  const run = { leadMs: d.leadMs, pinned: d.count }
  return defaultMode === 'auto' ? { on: autoStartsOn(rates, d.cap, otherTtl(current), run), auto: true, ...run } : { on: defaultMode === 'on', ...run }
}

// The inputs both Advice blocks are priced and worded from, or null where neither gives anything: the view is not known, its model has
// no rates, or the options' defaults are not loaded yet. The "on" setups at this TTL run as keepalive does: the running run, or the one a
// click on the pie would start. At the other TTL they run as the new session a switch needs would (newSessionRun), with no lastUsed to
// start from. `governed` is whether auto is in charge of this session.
const adviceInputs = (k: KeepaliveState, view: CacheView, money: Money): Inputs | null => {
  if (view.kind !== 'known' || defaultRun === undefined) return null
  const rates = ratesOfView(view, money)
  if (rates === null) return null
  const run = runOf(k, defaultRun)
  return {
    session: sessionPauses(),
    history,
    rates,
    leadMs: run.leadMs,
    cap: defaultRun.cap,
    current: { ttl: view.ttlLabel, keepalive: k.config !== null },
    pinned: run.count,
    fresh: newSessionRun(defaultRun, rates, view.ttlLabel),
    governed: k.governor === 'auto',
  }
}

// The Advice section's TTL block, once the recorded pauses say the other TTL would have cost less at today's prices: no rows otherwise. The
// current TTL is priced in the mode keepalive is in, at the running run; the other as the new session a switch needs would run it. It prices
// no session pauses, so it is memoised on the history alone and the inputs it words; with keepalive off a lead and pin that change neither
// price nor words still rebuild it, which is harmless. `bestShown` is whether the best-setup block is shown, which has the setup row the
// TTL block then leaves out, so a block that appears or goes rebuilds this one.
const ttlLineNow = (k: KeepaliveState, view: CacheView, money: Money, bestShown: boolean): Line[] => {
  const inputs = adviceInputs(k, view, money)
  if (inputs === null) return []
  const key = [JSON.stringify(inputs.rates), inputs.leadMs, inputs.cap, JSON.stringify(inputs.current), inputs.pinned, JSON.stringify(inputs.fresh), bestShown].join('|')
  ttlLineMemo = memoised(ttlLineMemo, [history], key, () => ttlLineOf(inputs, bestShown))
  return ttlLineMemo.value
}

// The best-setup block, as the details pane and the status answer show it: no rows with no result. Pricing the history is the costly
// part, so the block is memoised on the pauses and the inputs it prices, and every surface asks the same memo.
const sentenceNow = (k: KeepaliveState, view: CacheView, money: Money): Line[] => {
  const inputs = adviceInputs(k, view, money)
  if (inputs === null) return []
  const key = [JSON.stringify(inputs.rates), inputs.leadMs, inputs.cap, JSON.stringify(inputs.current), inputs.pinned, JSON.stringify(inputs.fresh), inputs.governed, money.unit].join('|')
  sentenceMemo = memoised(sentenceMemo, [inputs.session, history], key, () => adviceOf(inputs, money.unit))
  return sentenceMemo.value
}

// What auto reads at a prompt and the Keepalive section words: keepalive on against off at the cache's TTL, at the run keepalive is on or a click would start, over the pauses the best-setup block
// prices (compareOnOff). `unread` while the cache is not known, with how many pauses can be priced meanwhile; with no price for the model, `unpriced`. Memoised on the
// pauses it prices and the inputs it reads, as the best-setup block is.
const autoReadingNow = (k: KeepaliveState, view: CacheView, money: Money): AutoReading => {
  if (view.kind !== 'known') return { kind: 'unread', have: pricedCount(sessionPauses(), history) }
  const inputs = adviceInputs(k, view, money)
  if (inputs === null) return { kind: 'unpriced' }
  const run = { leadMs: inputs.leadMs, pinned: inputs.pinned }
  const key = [JSON.stringify(inputs.rates), inputs.cap, view.ttlLabel, run.leadMs, run.pinned].join('|')
  autoMemo = memoised(autoMemo, [inputs.session, history], key, () => compareOnOff(inputs, view.ttlLabel, run))
  return autoMemo.value
}

// The Keepalive section's auto row: none where no one governs, else what auto says of its state (autoRow).
const autoRowNow = (k: KeepaliveState, view: CacheView, money: Money): Line | null =>
  k.governor === 'none' ? null : autoRow(k.governor, k.config !== null, autoReadingNow(k, view, money))

// The count a run sends: a pinned count as pinned, else the learned count, else break-even.
const countNow = (count: number | null, view: CacheView, money: Money, leadMs: number, nowMs: number): number =>
  count ?? learnedNow(view, money, leadMs, nowMs)?.count ?? runCountOf(null, view, money, defaultRun?.cap ?? null)

// The defaults a click would run with, the learned count among them: what the marker and the break-even line price a
// keepalive that has not run at.
const defaultsNow = (defaults: Defaults, view: CacheView, money: Money, nowMs: number): Defaults => ({
  ...defaults,
  count: learnedNow(view, money, defaults.leadMs, nowMs)?.count ?? null,
})

// Auto's decision at a user prompt, taken once the pause the prompt ends is recorded, and only once this load's first history read has finished: with auto in charge and the comparison clearing the
// advice's bar for the state keepalive is not in, keepalive is switched to it. The switch is its own edit, made only while auto still governs and keepalive is still in the state the decision read
// (autoOn, autoOff), so a toggle of the user's that lands first is kept and nothing is stated. A switch on is the run a click would start, armed for the pause the prompt began, and it clears the raised
// lead as a click does. It is not made where that run would send no refresh for the pause (its count is 0: learned from the pauses of the hour, which cost least with none): no edit is made and nothing is
// stated, and the next prompt decides again. Every switch whose edit landed is stated: a notice to the user and one `cachier auto` debug line. Never throws: a failure of its reads or its comparison is
// reported under `auto switch`, and one of the switch's write under `keepalive write` (hookEdit).
const autoDecide = async ($: Dollar): Promise<void> => {
  const defaults = defaultRun
  if (!historyLoaded || defaults === undefined) return
  try {
    const k = (await $.state.get(KEEPALIVE)).value ?? INITIAL
    if (k.governor !== 'auto') return
    const view = await effectiveView($)
    const money = moneyOf(view)
    const reading = autoReadingNow(k, view, money)
    if (reading.kind !== 'priced' || reading.favours === null) return
    const to = reading.favours
    if ((to === 'on') === (k.config !== null)) return
    const nowMs = await $.clock.now()
    let landed: boolean | null
    if (to === 'on') {
      const run = runOf(k, defaults)
      const runCount = countNow(run.count, view, money, run.leadMs, nowMs)
      if (runCount === 0) return
      landed = await hookEdit($, (cur) => autoOn(cur, run.leadMs, run.count, runCount))
      // The lead a slow refresh raised belonged to the run before, as a click clears it.
      if (landed === true) await tallyWrite($, (t) => ({ ...t, raisedMs: null }))
    } else {
      landed = await hookEdit($, autoOff)
    }
    if (landed !== true) return
    const savedUsd = to === 'on' ? reading.offUsd - reading.onUsd : reading.onUsd - reading.offUsd
    $.ui.log(autoNotice(to, savedUsd, reading.of, reading.source))
    debugLine($, 'cachier auto', autoLine({ decidedMs: nowMs, to, savedUsd, of: reading.of, source: reading.source }))
  } catch (err) {
    faultReport($, 'auto switch', err)
  }
}

// Folds the pause a prompt ended into the session's net, which the status answer shows (sessionBalanceLine). A failed write is only reported, under the `judged write` budget.
const judgedWrite = async ($: Dollar, change: (j: Judged) => Judged) => {
  try {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const held = await $.state.get(JUDGED)
      if ((await $.state.set(JUDGED, change(held.value ?? NO_JUDGED), { ifVersion: held.version })).isSet) return
    }
    throw new Error("cachier: the session's judged pauses changed on every write attempt; the pause was not counted")
  } catch (err) {
    faultReport($, 'judged write', err)
  }
}

// The part of a figure the hint keeps: its label.
const labelOf = (figure: Figure | null): HintCost | null => (figure === null ? null : { label: figure.label })

// The hint's state is written only when it changes, so a tick that changes nothing writes nothing.
const setHint = async ($: Dollar, hint: HintState | null) => {
  const held = (await $.state.get(HINT)).value ?? null
  if (JSON.stringify(held) !== JSON.stringify(hint)) await $.state.set(HINT, hint)
}

// The figure the time's hover shows while keepalive is off: the run a press would start, at the lead and count it would use, as the press
// itself reads them, which on a warm cache is the rebuild's price alone where the run sends no refresh. While it is on but paused or
// spent, the figure is the run it is on, at its lead and count, which a resume sends.
// The tick writes its label with the other figures for the hover, and the gather works the whole figure out from the same inputs rather than
// reading the stored hint.
const offerNow = (k: KeepaliveState, view: CacheView, money: Money, nowMs: number, defaults: Defaults, pair: Pair): Figure | null => {
  if (k.config !== null) return offerOf(view, money, k.config.leadMs, k.runCount, pair)
  const press = pressOf(k, defaults)
  return press.kind === 'on' ? pressOfferOf(view, money, press.leadMs, countNow(press.count, view, money, press.leadMs, nowMs), pair) : null
}

// Drawn on every tick, outside the lookup's single flight, so a held lookup cannot freeze it.
const drawStatus = async ($: Dollar) => {
  sessionRetry($)
  inBackground($, 'night step', nightRead($, night))
  const transcript = (await $.state.get(TRANSCRIPT)).value ?? null
  const view = (await $.state.get(VIEW)).value ?? NO_CACHE
  const cold = (await $.state.get(COLD)).value ?? null
  const live = (await $.state.get(TOUCH)).value ?? null
  const nowMs = await $.clock.now()
  lastNow = nowMs
  if (transcript === null) {
    $.ui.status(undefined)
    await setHint($, null)
    return
  }
  $.ui.status((await alarmOf($, view)) ?? undefined)
  const counted = await effectiveView($)
  const money = moneyOf(counted)
  // Until a run's first ping, an unpinned count follows what is known now: a run enabled before the cache or the prices were
  // read, or before the pause it ended joined the history, takes the count they give.
  await hookWrite($, (k) => {
    const next = k.config === null ? k : recount(k, countNow(null, counted, money, k.config.leadMs, nowMs))
    return next === k ? undefined : next
  })
  const held = (await $.state.get(KEEPALIVE)).value ?? INITIAL
  const flying = inFlightFor(held, live)
  // The figure to rebuild an expired cache: what the next prompt pays to write it again, in the unit shown.
  const rebuildPriced = view.kind === 'known' ? rebuildSpendOf(view, money) : null
  const reading = readingOf(view, live, cold, nowMs, rebuildPriced === null ? '' : uponOf(rebuildPriced, money.unit), pieSpanOf(held, counted, view, live, nowMs, flying))
  const pair = { warm: reading?.state === 'warm', rebuild: rebuildPriced }
  const figure = costOf(held, counted, money, pair)
  const hint: HintState = {
    reading,
    cost: labelOf(figure),
    offer: defaultRun === undefined ? null : labelOf(offerNow(held, counted, money, nowMs, defaultRun, pair)),
  }
  await setHint($, hint)
  // An open pane follows the size its draw recorded; nothing is built here to know it.
  if (isPaneOpen()) inBackground($, 'pane open', followDraw($, faults))
}

// Whether a main-thread turn is running. Its first step and its end read the transcript, so growth while it runs needs no reread.
const turnRunning = async ($: Dollar) => ((await $.state.get(KEEPALIVE)).value ?? INITIAL).active

// The debug log's words for each reason a stamp pass's walk can end unread.
const STAMP_REASONS: Record<StampUnread, string> = {
  'read-failed': 'a block read failed',
  'read-truncated': 'a block read was truncated',
  'row-over-cap': 'a row is over the 4 MiB cap',
  'row-unparsed': 'a row naming a wanted id did not parse',
}

// Writes a `cachier stamps` line within the budgets (stampSpent), counted by the spend rule every debug budget counts by (debuglog.ts). The pass that would write a path's line past LINE_BUDGET
// writes its `muted` line, with `lines`, in its place, whichever kind the line would have been, and the path writes nothing after it. The first pass that would write a line for a path not held,
// with STAMP_PATHS held, writes the one `muted` line for the paths, with `paths`, in its place; after it nothing is written for a path not held, and the paths held keep their own budgets and
// `muted` lines. So a load writes at most STAMP_PATHS × (LINE_BUDGET + 1) + 1 lines, whatever the hooks do with the path.
const stampLine = ($: Dollar, path: string, line: object) => {
  const spent = stampSpent.get(path)
  if (spent === undefined && stampSpent.size >= STAMP_PATHS) {
    if (!stampPathsMuted) {
      stampPathsMuted = true
      debugLine($, 'cachier stamps', { ended: 'muted', paths: STAMP_PATHS })
    }
    return
  }
  stampSpent.set(path, spendLine($, spent, 'cachier stamps', { ended: 'muted', lines: LINE_BUDGET }, [lineOf('cachier stamps', line)]))
}

// Keeps the stretch and writes the `cachier stamps` line a pass's ending calls for, through stampLine. A pass that ends unread for the stretch's reason is its next pass, and one
// for another reason starts a new stretch; a stretch's 1st, 2nd, 4th, 8th pass and so on are written. A pass that reads through ends the stretch, and says so where
// the stretch was written. Counts and the mod's own words only: nothing of the transcript.
const stampEnded = ($: Dollar, path: string, ending: StampEnding, asked: number, stillWanted: number) => {
  const stretch = stampStretch
  const counts = { asked, still_wanted: stillWanted, blocks_read: ending.blocksRead }
  if (ending.reason === null) {
    stampStretch = undefined
    if (stretch !== undefined) {
      stampLine($, path, { ended: 'read_through', reason: STAMP_REASONS[stretch.reason], passes: stretch.passes, suppressed: stretch.passes - stretch.written, ...counts })
    }
    return
  }
  const continued = stretch !== undefined && stretch.reason === ending.reason
  const passes = continued ? stretch.passes + 1 : 1
  // A power of two has one bit set.
  const isWritten = (passes & (passes - 1)) === 0
  stampStretch = { reason: ending.reason, passes, written: (continued ? stretch.written : 0) + (isWritten ? 1 : 0) }
  if (isWritten) stampLine($, path, { ended: 'unread', reason: STAMP_REASONS[ending.reason], passes, ...counts })
}

// One backward pass over the transcript for the drawn ids not yet found. It runs when an id is newly drawn, or when the
// transcript has changed size since the last pass, so an id that is missing is looked up again only after growth. A
// failed lookup is retried the same way: on the next size change, not on every tick. A pass whose walk ended unread, or
// read through after one that did, is written to the debug log within its path's budget (stampEnded): a budget stops the writing and never the pass. A pass that threw is reported under the
// `stamp lookup` budget, and a failed size read under the `transcript size` budget, each a budget for the load (faultReport, faultLines).
const lookupStamps = async ($: Dollar) => {
  const transcript = (await $.state.get(TRANSCRIPT)).value ?? null
  if (transcript === null) return
  let changed = false
  if (transcript !== stampSession) {
    stampSession = transcript
    stampTimes.clear()
    lastPassSize = undefined
    stampStretch = undefined
    changed = true
  }
  let size: number | undefined
  try {
    size = (await $.fs.exists(transcript)) ? (await $.fs.stat(transcript)).size : undefined
    if (unreadable) {
      unreadable = false
      faultLines($, faults, 'transcript size', ['cachier: transcript readable again'])
    }
  } catch (err) {
    if (!unreadable) {
      unreadable = true
      faultReport($, 'transcript size', err)
    }
  }
  // The file grew since the last read: its newest rows are not in the view or the counts yet, so read again.
  if (size !== undefined && size !== sizeAtRead && !(await turnRunning($))) refresh($)
  if (size !== undefined && wanted.size > 0 && (fresh.size > 0 || size !== lastPassSize)) {
    const asked = [...wanted.keys()]
    fresh.clear()
    lastPassSize = size
    let found: Map<string, Row>
    // The lookup tells how its walk ended once, however it ended; one that throws tells nothing.
    const endings: StampEnding[] = []
    try {
      found = await lookupRows(hostOf($), transcript, asked, (ending) => endings.push(ending))
    } catch (err) {
      faultReport($, 'stamp lookup', err)
      found = new Map()
    }
    for (const id of asked) {
      const row = found.get(id)
      if (row !== undefined) {
        stampTimes.set(id, row.timestampMs)
        wanted.delete(id)
        changed = true
      }
    }
    // The ids left wanted are those this pass asked for and did not find: an id drawn while it ran is not counted.
    const [ending] = endings
    if (ending !== undefined) stampEnded($, transcript, ending, asked.length, asked.length - found.size)
  }
  if (changed) $.ui.invalidate('ui.render')
}

// A tick that finds a pass still running is skipped; the running pass is not waited on. Each process run carries its own timeout.
const runTick = singleFlight()

// The tick's read of the engine's record of the pane, which catches a close the mod never hears within about a second. A run of failed
// reads is reported once, under the `pane read` budget.
const paneTick = async ($: Dollar) => {
  try {
    await readPane($)
    paneTickFailed = false
  } catch (err) {
    if (!paneTickFailed) faultReport($, 'pane read', err)
    paneTickFailed = true
  }
}

// The tick's four jobs, each named for the failure its rejection is reported under. The pane tick and the price check catch their own failures, so no rejection of theirs reaches the runner and
// their names are formal.
const tick = ($: Dollar) => {
  inBackground($, 'pane read', paneTick($))
  inBackground($, 'price check', priceCheck(sync, $))
  inBackground($, 'status draw', drawOnce(() => drawStatus($)).then(() => runTick(() => lookupStamps($))))
  inBackground($, 'keepalive tick', keepaliveTick($))
}

const ensureTicker = ($: Dollar) => {
  ensureSink($)
  if (timer !== undefined) return
  timer = $.clock.every(TICK_MS, () => {
    tick($)
  })
}

const stopTicker = () => {
  timer?.cancel()
  timer = undefined
}

const stamped = (requestId: string, tree: RenderElement): RenderElement => {
  const ms = stampTimes.get(requestId)
  if (heldPath !== undefined && ms === undefined && !wanted.has(requestId)) {
    wanted.set(requestId, heldPath)
    fresh.add(requestId)
  }
  const label = ms === undefined || ms === null || lastNow === undefined ? undefined : stampLabel(ms, lastNow)
  return withStamp(label, tree)
}

export const register: Register = (on, options) => {
  faults = faultBudget()
  sync = priceSync(faults)
  night = nightState(faults)
  // The stamp budget is this load's too: a reload starts it afresh, whatever the module's state held.
  stampSpent.clear()
  stampPathsMuted = false
  overnightOption = overnightOf(options.overnight)
  paneTickFailed = false
  paneDrawFailed = false
  historyLoaded = false
  inFlight = null
  const defaults = defaultsOf(options)
  defaultRun = defaults
  costUnit = unitOf(options.cost_unit)
  defaultMode = modeOf(options.keepalive_default)
  on('classic.SessionStart', async ($, e, next) => {
    sessionEnded = false
    const result = await next(e)
    ensureTicker($)
    const path = transcriptOf(e.transcript_path)
    // The default mode at every session start but a compaction, whose toggle stays. Awaited, so a toggle made after this hook
    // returns is kept. Neither the learn, the reset nor the start throws into the engine.
    if (e.source !== 'compact') {
      // The path is learned first, so the mode starts from the reading the learn leaves and not from the previous transcript's. The `classic.*` hook that `next` ran has started the learn of this path,
      // so this waits for its state work; it learns the path and queues the read itself where that hook did not run. The read is never waited for. A failure is reported under the `transcript learn` budget.
      if (path !== undefined) await learnPath($, path).catch((err: unknown) => faultReport($, 'transcript learn', err))
      await resetKeepalive($)
      if (defaultMode === 'on') await startOn($)
      else if (defaultMode === 'auto') await startAuto($)
      inBackground($, 'pause store', loadHistoryOnce($))
    }
    if (path !== undefined) inBackground($, 'transcript learn', sessionStarted($, path, e.source))
    return result
  })

  // Every classic hook that carries a transcript path teaches it, so a mod installed mid-session starts working on its
  // first hook; the countdown timer also starts from any of them.
  on('classic.*', async ($, e, next) => {
    const result = await next(e)
    ensureTicker($)
    const path = transcriptOf('transcript_path' in e ? e.transcript_path : undefined)
    if (path !== undefined) inBackground($, 'transcript learn', learnPath($, path))
    return result
  })

  // The switch's cold event, its mark where it writes one, is done before the downstream hooks run, so no tick can commit on the
  // new model's cache while they do. A resume restores the model the session's cache was written by, and a switch to the model in
  // use changes nothing: neither forfeits the cache.
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (e.source !== 'resume' && e.from_model !== e.to_model) await markCold($, 'model switch', (atMs) => switchMarking($, e.prompt_cache_warm, atMs))
    return next(e)
  })

  on('classic.PostCompact', async ($, e, next) => {
    await markCold($, 'compaction')
    return next(e)
  })

  // A main-thread request is about to be sent: its start is the touch the countdown counts from. Its reply's usage is
  // read from the transcript when the turn completes; the TTL comes from there.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      await hookWrite($, (k) => turnBegun(k, e.turnId), true)
      ensureTicker($)
      refresh($)
      inBackground($, 'live touch', liveTouch($))
    }
    return yield* next(e)
  })

  // A main-thread turn's end opens the idle gap, once no submitted prompt waits for its turn: the only window a keepalive
  // ping may start in.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await hookWrite($, (k) => turnEnded(k, e.turnId))
      ensureTicker($)
      refresh($)
    }
    return next(e)
  })

  // The session's live touch and cold mark end with it, whatever the reason: a resumed session counts from its own
  // transcript. Keepalive is off in every session.
  on('session.end', async ($, e, next) => {
    sessionEnded = true
    await resetKeepalive($)
    try {
      stopTicker()
      await forgetLive($)
      await $.state.set(HINT, null)
    } catch (err) {
      faultReport($, 'session', err)
    }
    // Its own try: the cue clears whether or not a step above threw.
    try {
      await clearCue($)
    } catch (err) {
      faultReport($, 'price cue', err)
    }
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    sessionEnded = false
    // Started before anything else is awaited: a hint drawn meanwhile waits for it, so it never reads an earlier load's shape.
    restoring = restoreState($)
    // A cue the earlier load left standing is cleared, and this load's reads report to it.
    await clearCue($)
    ensureSink($)
    // A reload starts the module's history over: it is read again, as at a start.
    inBackground($, 'pause store', loadHistoryOnce($))
    await $.command.register({
      name: COMMAND,
      description: DESCRIPTION,
      argumentHint: ARGUMENT_HINT,
      immediate: true,
    })
    // The engine's record of the pane, read once: a reload keeps the pane open, and the next click must close it. A failed read is
    // reported under the `pane read` budget and leaves the pane counted shut; it does not hold back the countdown below.
    try {
      await syncPane($)
    } catch (err) {
      faultReport($, 'pane read', err)
    }
    // After a reload, the countdown is back at once, not at the next hook that carries the transcript. A failure of the restore or the learn is reported under the `transcript learn` budget.
    try {
      const path = await restoring
      if (path !== null) {
        ensureTicker($)
        await learnPath($, path)
      }
    } catch (err) {
      faultReport($, 'transcript learn', err)
    }
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    try {
      return { text: await cachierCommand($, e.args, e.origin, e.presentation) }
    } catch (err) {
      faultReport($, 'command', err)
      return { text: 'cachier: the command failed; the error is in the debug log' }
    }
  })

  // The command's output row on the terminal: a status answer that opens with the fullscreen section is drawn as rows, its toned rows in their
  // tone. The row carries the text alone, so its rows are read back from it, and a redraw after a reload is toned too. The stored row, the
  // model's copy and the phone keep the plain text; every other output is the engine's.
  on('ui.render', { component: 'CommandOutput', props: { command: COMMAND } }, async ($, e, next) => {
    const rows = e.surface === 'terminal' ? tonedRowsOf(e.props.text, FULLSCREEN) : null
    return rows === null ? next(e) : answerTreeOf($.ui.resolve(e), rows)
  })

  // A user's own prompt starts a fresh count of pings for a keepalive that is on, and clears its stop.
  on('prompt.submit', async ($, e, next) => {
    // Judged before the prompt closes the gap: the pause as it stands when the prompt ends it. A failure is reported under the `prompt pause` budget and only leaves it uncounted.
    const ended = await pauseNow($, await $.clock.now()).catch((err: unknown) => {
      faultReport($, 'prompt pause', err)
      return null
    })
    const started = await pauseStartNow($).catch((err: unknown) => {
      faultReport($, 'prompt pause', err)
      return null
    })
    const counted = await hookWrite($, promptSubmitted)
    let entered = false
    try {
      const result = await next(e)
      entered = !('drop' in result)
      if (entered && isUserPrompt(e.origin)) {
        // The run's count is resolved for the cache this prompt leaves: its model and TTL set the break-even count.
        const armMs = await $.clock.now()
        // The user's action ends the rest's held step: noted before the edit below, which clears the stop, and before any other read or write in this branch, any of which may throw.
        await userActed($, armMs)
        const armView = await effectiveView($)
        const armMoney = moneyOf(armView)
        if (await hookWrite($, (k) => rearm(k, k.config === null ? 0 : countNow(k.config.count, armView, armMoney, k.config.leadMs, armMs)))) {
          // The pause this prompt ends is judged by the first response that took tokens after it, so its record waits in the stats.
          const pause = ((await $.state.get(TALLY)).value ?? INITIAL_TALLY).pause
          const view = (await $.state.get(VIEW)).value ?? NO_CACHE
          const promptMs = await $.clock.now()
          await statsWrite($, (s) => ({ ...s, pending: pendingFor(pause, view, promptMs) }))
          const pauseEpoch = ((await $.state.get(KEEPALIVE)).value ?? INITIAL).pauseEpoch
          await tallyWrite($, (t) => restartPause(t, pauseEpoch))
          await judgedWrite($, (j) => judge(j, ended))
          if (started !== null) await historyWrite($, started, promptMs)
          await autoDecide($)
        }
      }
      return result
    } finally {
      if (counted && !entered) await hookWrite($, promptDropped)
    }
  })

  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => stamped(e.requestId, await next(e)))

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) =>
    e.props.isFirstOfReply ? stamped(e.requestId, await next(e)) : next(e),
  )

  // The footer's mode labels, with the line drawn after them: the engine's and another plugin's, as the hooks beneath draw them. The
  // engine's footer is awaited so those hooks run first. The pie is keepalive's switch; a click on the word beside it (the time, the rebuild figure, `cold` or `no count`)
  // opens the details pane.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const tree = await next(e)
    await restoring?.catch(() => null)
    const state = (await $.state.get(HINT)).value ?? null
    const keepalive = (await $.state.get(KEEPALIVE)).value ?? INITIAL
    const cue = (await $.state.get(CUE)).value ?? null
    const t = $.ui.resolve(e)
    const line = footerLine(
      t,
      state,
      keepalive.config !== null,
      () => inBackground($, 'press', pressOnce(() => pressCountdown($, defaults))),
      // The size is the pane's draw's record, read as the press is made: the open must be made inside the press, with nothing awaited (pane.ts).
      () => inBackground($, 'pane open', togglePane($, faults, pressSize())),
      cue,
      keepalive.stop !== null,
    )
    if (line === null) return tree
    // The separator stands between the line and what is drawn beneath, and only where something is: judged from what the hooks beneath
    // drew, since a plugin beneath may draw a label where the engine draws no mode.
    const separator = wordsOf(tree, e.props.modes).trim() === '' ? [] : [t.Text({ dimColor: true, children: [' · '] })]
    return t.Box({ flexDirection: 'row', children: [tree, ...separator, line] })
  })

  // The details pane: the sections the status answer states, gathered and laid out by this draw alone, and the size it records for the press
  // and the tick. The hint state is read only to be redrawn with the tick's write each second, as the footer is: the countdown advances.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await restoring?.catch(() => null)
    // A throw while drawn draws the engine's own, so a failed state read in the draw is reported under the `pane draw` budget (once per run of failures) and the last rows
    // are drawn again; before the first draw there are none, and one row says so, since nothing else redraws a pane no countdown is running in. The size record stands as the last draw left it.
    let rows: PaneRow[]
    let size: PaneSize
    try {
      // The reads sit after the restore wait, as the HINT read did, and are made here in the hook body as one batch: the keys snapshotNow
      // reads, plus CUE, which the price sink writes as the price list changes. The engine redraws the pane on a write of state it read
      // while drawing, and the types do not say whether a read made after an await inside the draw counts; HINT is written only when its
      // JSON changes. The values are not used here: snapshotNow reads the keys again.
      await Promise.all([
        $.state.get(HINT),
        $.state.get(KEEPALIVE),
        $.state.get(TOUCH),
        $.state.get(VIEW),
        $.state.get(COLD),
        $.state.get(TALLY),
        $.state.get(STATS),
        $.state.get(JUDGED),
        $.state.get(CUE),
      ])
      ;({ rows, size } = paneLayoutOf(await snapshotNow($)))
    } catch (err) {
      if (!paneDrawFailed) faultReport($, 'pane draw', err)
      paneDrawFailed = true
      const shown = lastRows()
      return paneOf($.ui.resolve(e), shown.length === 0 ? [{ kind: 'line', text: 'The details could not be read; see the debug log.' }] : shown)
    }
    paneDrawFailed = false
    recordSize(size)
    recordRows(rows)
    return paneOf($.ui.resolve(e), rows)
  })

  // Every close of the pane, whoever made it and whether or not another plugin keeps it open: the engine's record is read once the close has
  // settled, and the flag the press reads follows it. A failed read is reported under the `pane read` budget and does not hold the close back.
  on('ui.close', async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      if (e.id === PANE) {
        try {
          await readPane($)
        } catch (err) {
          faultReport($, 'pane read', err)
        }
      }
    }
  })

}
