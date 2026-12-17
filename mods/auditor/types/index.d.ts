// Token counts of one reviewer turn.
export type ReviewUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  model: string
}

// A reviewer's turn end: when it arrived, and the engine's answer (the reviewer's one-line status, never delivered), reason, duration and usage for that turn.
export type TurnEnd = { at: number; answer: string; reason: string; durationMs: number; usage: ReviewUsage | null }

// The open review, from the dispatch that briefed the reviewer until a reviewer turn end settles it: a review whose reviewer wrote its note as its answer stays open across that turn end, for its one follow-up. Its number is that dispatch's number.
export type OpenReview = {
  number: number
  // The slice of the worker's record the review covers: the oldest entries the record held at the dispatch, up to `SLICE_BYTES` and at least one (`sliceOf` in record.ts), one block per entry, each under the number it was recorded with.
  record: string[]
  // How many blocks at the head of `Conversation.record` were recorded before the dispatch and wait behind the slice: the backlog, which the next review covers, a mark counting as one block. The blocks after them were recorded since the dispatch. When entries are dropped from the head of the record, the backlog follows: it keeps the blocks that remain of it and the mark that took the others' place (`withEntry` in record.ts). Absent means no backlog, as for a review dispatched with the whole record and in a state stored before the field existed.
  backlog?: number
  dispatchedAt: number
  // Whether the brief said nothing will wake the worker. Only such a review's reviewer may send a stall note; the gate refuses one from any other.
  nothingWakes: boolean
  // The note slot: the body of the one note the gate let through for this review, held from its admission and kept once its send is delivered or the note is held for the user's next prompt (`pendingNotes`). Absent means no note, as in a state stored before the slot existed.
  note?: string
  // Set once the note in the slot is reported delivered while the review is open: a review that closes without it, a held note's included, logs its note as not delivered. Absent means the note's send has not reported delivered while the review was open, as in a state stored before this field existed.
  delivered?: boolean
  // Set when the review has had its one follow-up, asking a reviewer that wrote its note as its answer to send it. Absent means it has had none, as in a state stored before the mark existed.
  followedUp?: boolean
  // Where the review's brief was decided to go, which the review's log reads: the stored reviewer, or a spawn and why (no reviewer yet, or the reason the last reviewer was let go). Set by the brief's delivery, when it decides; absent while it has not, as in a state stored before the field existed. The log of a review whose dispatch failed or was given back reads it as absent: its brief is not known to have reached a reviewer.
  briefTo?: BriefTo
  // The id of the reviewer the review's brief reached, which the review's log reads: the stored reviewer's when the brief went to it, or the spawn's once its hook or its landing stood it in. It lives as long as the route: a route set replaces it (a spawn's has none until it stands in), a route dropped drops it, and a later let-go of that reviewer leaves it. Absent means none known: no route, a spawn still in flight with nothing stood in for it, or a state stored before the field existed.
  briefedId?: string
  // The reviewer turn ends that arrived while the review was open, after its dispatch, and closed nothing. Absent means none, as in a state stored before the field existed.
  unmatched?: Unmatched
  // Where the reviewer's reading of this review stopped, which a compaction of the reviewer names in its instructions so that its summary keeps it. Absent means no page of either list has been served, as in a state stored before the field existed. It lives as long as the review does.
  place?: Place
  // The stop record of the worker's Stop that the review's brief covers, copied from the conversation's at the dispatch (`reviewStop` in stop.ts), so a later Stop's record cannot replace it. Absent where the brief covers no stop (`noStop` says why), where the `log` option was off, and in a review stored before the field existed.
  stop?: StopRecord
  // Why the brief covers no stop, where it covers none and the `log` option is on. Absent where `stop` is set, and in a review stored before the field existed.
  noStop?: NoStop
  // A copy of the brief the review was sent, which the review's log writes: less its standing-instructions and memory blocks, and cut to its last `BRIEF_COPY_BYTES` UTF-8 bytes behind the mark that counts the characters cut (`keptTailBytes` in record.ts). It holds the worker's last message, so it is worker text. Kept only for a review whose brief says nothing will wake the worker (`nothingWakes`) and only while the `log` option is on; absent for any other review, and in a review stored before the field existed.
  brief?: string
}

// The `from` of the page after the last one the entries tool served the review, by list, as a number the entries were recorded under: `record`, the review's slice, and `live`, the backlog and the entries recorded since. A list the tool has served no page of is absent. It is the last page served that counts, not the furthest: a page read again moves it back.
export type Place = { record?: number; live?: number }

// A reviewer turn end that closed nothing, as the review that was open keeps it: the agent that ended the turn, and the clock's time it arrived.
export type UnmatchedEnd = { agentId: string; at: number }

// How many such turn ends a review had, by why each closed nothing: `former`, an agent the state knows as a reviewer it let go ended a turn; `letGo`, the stored reviewer ended a turn and the settle found it no longer stored. Every turn end is counted; `last` keeps the latest two in full, newest last, in the order they were recorded.
export type Unmatched = { former: number; letGo: number; last: UnmatchedEnd[] }

// Where a brief goes: the stored reviewer, or a spawn because none was ever let go (`no reviewer yet`) or because of the latest let-go's reason.
export type BriefTo = 'stored' | 'spawn: no reviewer yet' | `spawn: ${LetGoReason}`

// Why the reviewer is failing. A review that does not complete is classed by how its reviewer's turn ended (`endClassOf` in notes.ts): the model refused it (`refused`), its reviewer's context overflowed (`context overflow`), the usage limit was reached (`usage limit`), an error that will not clear on its own (`stuck`), any other engine error (`engine error`), or its answer was empty (`empty answer`). The others are a dispatch's: none could be handed to a reviewer (`not dispatched`), a spawn did not start in time (`no start`), a stored reviewer did not finish its review in time (`no finish`); and a state stored before causes existed (`unknown`). A turn end the user's Esc caused is an interruption, which is no cause. Every place that sets `failing` sets one of these, or adds a row for its own cause to the words in button.ts and to the waits in gate.ts in the same change.
export type FailCause = 'refused' | 'context overflow' | 'usage limit' | 'stuck' | 'engine error' | 'empty answer' | 'not dispatched' | 'no start' | 'no finish' | 'unknown'

// What a failed review's reviewer left of why its turn ended, each key null where there is none. For an error turn end it is the last API-error line of the reviewer's transcript: `class` the engine's class of the error, `code` its finer code where the line has one, `text` its message, clipped to 300 characters. For a refusal, `class` is `refusal`, `code` the API's category and `text` its explanation. Nothing read is the three keys null.
export type Fault = { class: string | null; code: string | null; text: string | null }

// Why a reviewer was let go, which `letGo` in reviewer.ts decides: its context passed the rotation limit, the toggle switched off, the session ended, its brief was refused, its spawn landed after it was no longer wanted, its spawn rejected after the spawn hook had learned its id, its review lapsed without its turn ending, its review failed (ended incomplete, other than by an aborted turn, or could not be dispatched), it sat idle past its prompt cache's life (`reaped idle`), or the conversation's choice moved to another model (`model switch`).
export type LetGoReason = 'rotation' | 'switch off' | 'session end' | 'refused brief' | 'stale landing' | 'rejected spawn' | 'lapsed' | 'failed review' | 'reaped idle' | 'model switch'

// The last completed review: when it closed (the clock's time) and whether it gave a note.
export type LastReview = { at: number; note: boolean }

// A note held for the worker's next prompt: the engine refused its send in its stopped-session state, by the refusal's wording or because the interrupt mark was set. It rides beside the user's next own prompt (a slash command never carries it), framed as its review line then its body, and carries no stall mark: the stall guard is armed when the note is held. A stored state may still give a note a `stall` mark; nothing reads it.
export type PendingNote = { number: number; text: string }

// The worker's record not yet dispatched: one numbered block per entry, in order, held to 1,000,000 characters of JSON text (`RECORD_CHARS` in record.ts) and each entry cut to what a page of the entries tool holds (`ENTRY_BYTES`). Past the budget the oldest blocks are replaced by one mark: a block numbered with the last entry it stands for, whose body opens `DROPPED` and counts what it stands for (`markBlock`); the record holds at most one, and a failed review's slice goes back ahead of it. An entry keeps the number it was recorded under until its review ends (`nextNumber` in record.ts): an entry recorded while a review is open, or a backlog waits, is numbered after those the review and the backlog hold, and the record starts again at 1 only when it is empty and no review is open.
export type TurnRecord = { blocks: string[] }

// A gap line kept from a completed review's record: a line of a tool result or of a subagent's hand-back that says a check was denied, skipped or not covered, with the number of the review whose record held it, and, where its entry's note named it as held in the cut text, the count of the gap lines cut away beside it (`more`), set only when there are any.
export type GapLine = { review: number; line: string; more?: number }

// A stall fact: what is in flight at the worker's Stop that will wake it. Each is spelled `type "description"`: a working agent or a teammate the worker messaged, from the agent list, then Stop's other tasks; the reviewer's own agents are left out.
export type Wake = { tasks: string[]; crons: number }

// Why a Stop's stall fact is withheld, in the order `stallFact` in stop.ts checks them: the turn's last tool call asked the user, a nudge is already out, the turn's main loop sent a broadcast (`"*"`), the agent list could not be read, or the Stop omitted one of its task lists.
export type StallWithheld = 'asked the user' | 'nudge already out' | 'broadcast' | 'agent list unread' | 'task lists omitted'

// The values of a Stop's guard verdict that a log can hold, each a key a census counts by: the first guard that held (`guardOf` and `listVerdictOf` in stop.ts), or, for a Stop whose decision was to ping, the refusal of the write that followed (`refusalOf`).
export type LoggedVerdict =
  | `stall fact withheld: ${StallWithheld}`
  | 'something in flight'
  | 'continuation'
  | 'beneath rejected'
  | 'beneath blocked'
  | 'beneath stopped'
  | 'nudge committed'
  | 'list read failed: TODO list'
  | 'list read failed: human list'
  | 'list shape unknown: TODO list'
  | 'list shape unknown: human list'
  | 'withheld: open blocking item'
  | 'no TODO entry open'
  | 'pinged'
  | 'write refused: epoch moved'
  | 'write refused: nudge committed'

// A Stop's guard verdict: a logged value, or one of the three no log carries, since nothing is recorded where they hold: the auditor off, the user's own prompt arrived while the Stop's hooks beneath ran, and the prompt count unreadable at the Stop's start.
export type StopVerdict = LoggedVerdict | 'auditor off' | 'stall fact withheld: user prompt arrived' | 'stall fact withheld: prompt count unreadable'

// An item of the human list that may be an open blocking one, as a stop record names it: the owner's number and the time it was created, each null where the store gave none that is a finite number. No title is kept. A human item stores no time of being marked blocking, so the creation time is the nearest it gives.
export type Blocker = [id: number | null, createdAt: number | null]

// The items of the human list that may be open and blocking: the first ten in the order stored, and how many there are in all.
export type Blocking = { items: Blocker[]; total: number }

// What a review's log keeps of the worker's Stop, which holds no text of the worker's or of any item or entry (`recordOf` in stop.ts). `at`: the clock's time of the Stop, null where it could not be read. `continued`: the Stop followed a continuation (`stop_hook_active`). `beneath`: what the hooks beneath answered, a word for a rejection, a block and a stop of the session, else the count of context entries they gave. `verdict`: the Stop's guard verdict. `todo`: the TODO entries open, by state, null where the list could not be read or its shape is not known. `blocking`: the items that may be open and blocking, null likewise for the human list. `followsPing`: the Stop before it, in the same turn, pinged the worker.
export type StopRecord = {
  at: number | null
  continued: boolean
  beneath: 'rejected' | 'blocked' | 'stopped' | number
  verdict: LoggedVerdict
  todo: { queued: number; inFlight: number } | null
  blocking: Blocking | null
  followsPing: boolean
}

// Why a review's brief covers no Stop: its slice stopped short of the newest entry, a settle dispatched it while the worker's turn was running, or it carries a last message that no live record covers (an aborted turn's, a turn start between the Stop's write and the dispatch, a review open across the upgrade).
export type NoStop = 'slice short of the newest entry' | 'settle while the turn ran' | 'no live record'

// One entry of the handoff doc: the body of a note delivered or held for the worker, clipped to 2,000 characters, keyed by the number of the review that gave it. Review numbers never repeat and a review gives at most one note, so the number names its entry. The plugin adds an entry, in flight; the reviewer only settles or removes one, through its memory tool. `touched` is the number of the review that last touched it, the one that settled it last; absent means its key. An entry is in flight or settled: absent `kind` means in flight, as in an entry stored before kinds existed. A settled entry holds the reviewer's reason for settling it, `why`, the worker's counter and where it is.
export type MemoryEntry = { number: number; text: string; touched?: number } & ({ kind?: 'in flight' } | { kind: 'settled'; why: string })

// One quote of the user's standing instructions to the worker (`keep` in standing.ts): a window of a prompt the user submitted, folded to one line, with the characters it cuts counted at each cut side. `role` is whether the prompt holds a phrase that states the worker's role ("you are the", "your role"), rather than only one that makes an instruction stand ("from now on").
export type StandingQuote = { role: boolean; text: string }

// What started a worker turn: the user's own prompt (typed, from a Remote Control client, or a headless run's), a reviewer's task notification, or anything else.
export type TurnStart = 'user' | 'notice' | 'other'

// The dispatch gate's answer: `dispatch`, or the first condition that holds it, in the gate's order. A review open and held notes carry the number and the count that name them. After a failed review, `backoff` carries the clock's time of the next try, and `stuck` none, since it ends only at the user's own prompt or the toggle.
export type GateVerdict =
  | { kind: 'dispatch' }
  | { kind: 'off' }
  | { kind: 'review open'; number: number }
  | { kind: 'nothing recorded' }
  | { kind: 'interrupt mark' }
  | { kind: 'held notes'; count: number }
  | { kind: 'backoff'; next: number }
  | { kind: 'stuck' }

// A silence the user is told of by a toast and a push when it begins, once for each episode of it (`failingToTell` and `heldToTell` in gate.ts decide, `silenceWords` in button.ts words it). A failing run is `waiting` (its next try comes by itself, so it names the run's first failure `since`, the cause and what its reviewer left of why, and the time of the next try), `usage limit` (the review `review` hit it, and the next try is hours on) or `stuck` (the review `review` hit a class that will not clear on its own, and what its reviewer left of why names it). A held gate is held `esc` (after the user's Esc), by `notes` (a count of them, held for the user's next prompt) or by a review open past its bound (`open`, its number); each counts from `since`, the time of the latest dispatch, or for `esc` the time of the user's Esc where that came after it (`heldSinceOf` in gate.ts).
export type Silence =
  | { kind: 'waiting'; since: number; cause: FailCause; fault: Fault | undefined; next: number }
  | { kind: 'usage limit'; review: number; next: number }
  | { kind: 'stuck'; review: number; fault: Fault | undefined }
  | { kind: 'esc'; since: number }
  | { kind: 'notes'; since: number; count: number }
  | { kind: 'open'; since: number; review: number }

// One conversation, from a /clear or resume to the next. A /clear forgets its current reviewer, its open review and that review's note slot, with the rest of what the session end's reset drops. It carries what the reset keeps but the spawns in flight: the toggle (`off`), the dispatch count with its prompt mark, the epoch moved on, the reviewer markers (`reviewerIds`, `reviewerNames`, `reviewerModels`), which mark traffic, not a review, the reason the last reviewer was let go (`lastLetGo`) and the choice (`choice`).
export type Conversation = {
  // Dispatches this session has made. Numbers carry across /clear, since a session's logs share one directory, and never repeat: a send naming an older number is a former reviewer's.
  dispatches: number
  // Whether the worker is mid-turn: a prompt entered its main loop and that loop's turn has not ended.
  midTurn: boolean
  // Whether the worker's latest Stop has run in the turn `midTurn` says is open: between that Stop and the turn's end, which clears `midTurn`, a settle's dispatch reaches the stop its brief describes. Set where the Stop stores its last message and wake line, and only while that Stop is still the worker's latest event: not when the user's own prompt arrived while the hooks beneath ran, nor when the prompt count could not be read. Cleared by the next prompt the worker takes in, by a ping at the Stop (its text continues the turn), by a switch of the toggle and by a /clear. A state stored before the field existed reads false.
  stopped: boolean
  // Notes held for the user's next own prompt, oldest first (`PendingNote`). Switching off empties the list, and a /clear starts it empty.
  pendingNotes: PendingNote[]
  // The interrupt mark: set when the worker's turn ends aborted, and cleared at the user's next own prompt (the prompt that takes the held notes), at switch-on and at /clear. A slash command, a plugin's prompt or a peer prompt leaves it set. While it is set, a note whose send the engine refuses is held rather than released.
  interrupted: boolean
  // The clock's time of the Esc that set the interrupt mark: the worker's aborted turn end that found the mark clear. A held gate the mark holds counts its silence from the later of this and its latest dispatch (`silenceSince` in gate.ts), so an Esc after a long gap is held from the Esc and not from the dispatch before the gap. An aborted turn end while the mark already holds the gate (the turn a background task's notice started, which the user's own prompt did not) leaves it, since the gate has been held from the first Esc. It is read only while the mark holds the gate, and stays when the mark is cleared, since a later dispatch outdates it. Absent until the first Esc, after a /clear, in a state stored before the field existed, and where the clock could not be read at the Esc: the gate is then counted from its latest dispatch. A mark set by a brief the stopped session refused (`giveBack` in register.ts) sets none, and counts from the dispatch that brief was.
  interruptedAt?: number
  // Whether the toggle has the reviewer off: no review is open or dispatched, every reviewer send is refused, and the record stops collecting. A note whose send was let through before the switch may still reach the worker after it.
  off: boolean
  // The count of resets (each switch of the toggle, and each session end): a write carrying content taken under an older epoch is dropped, even when a switch was undone since.
  epoch: number
  // The worker's last message, which each brief names: at most its last 20,000 code points, behind the mark that counts the characters cut, which is counted in them (`keptTail` in record.ts).
  lastMessage: string
  // The session transcript's path from the engine's events; a session end clears it, so a /clear keeps it only if the engine reports it again.
  transcript: string | null
  // The current reviewer, once its spawn result names it or a call it makes is adopted as this plugin's spawn, by the agent list. The state-based answer (`standingOf` in reviewer.ts) reads it for `current`: only this id settles a review, calls the reviewer's tools or has its context counted.
  // `model`: what its spawn resolved to, empty while the result has not landed. `choice`: the choice it was spawned for, which travels with it (an alias may resolve to any id, so the resolved model cannot stand in for it); absent in a reviewer stored before choices existed.
  // `endedAt`: the clock's time of its latest turn end, absent while it has had none since it was stored; the idle timer counts the cache's life from it (`armReap`).
  reviewer?: { id: string; model: string; choice?: string; endedAt?: number }
  // Every reviewer id this session's spawns have returned, oldest first, kept across /clear. The state-based answer reads it for `former`: an id here that is not the stored reviewer's is a retired, switched-off, forgotten or stale reviewer's, and is still a reviewer's wherever the answer asks for any reviewer: its task row is hidden, its calls stay out of the record, its compaction keeps what a reviewer keeps, and the agent list's entry for it is left out of the stall fact.
  reviewerIds: string[]
  // The team name each of this session's reviewer spawns runs under, kept across /clear. A spawn's drawn name (`spawning` in reviewer.ts) is committed with the spawn, before its hook runs; the hook adds the name its result gives (the engine renames a taken teammate name), and an adoption adds the name the agent list gives the caller. A verified end-of-run notice from one of these is consumed, and a hand-back whose first line holds one is dropped.
  reviewerNames: string[]
  // The model each reviewer id's spawn resolved to, kept across /clear beside the ids: a review's log names the one its reviewer ran on, and a compaction by that reviewer is priced at it, whichever reviewer is stored since. Absent for an id whose spawn result never landed.
  reviewerModels: Record<string, string>
  // The model this conversation has chosen for its reviewers, in the spelling of the list of choices: an alias or a full id. Absent until the conversation first needs a model, which takes the last model set or the default (`takeChoice` in models.ts); a reset (`session.end`) drops it, and the start that follows a /clear hands it back to the new conversation (`classic.SessionStart`). Each reviewer spawn runs on it, and a stored reviewer spawned for another model is let go at the next dispatch (`keeps`).
  choice?: string
  // Why the latest reviewer was let go, kept across /clear: the /clear's own let-go is why the next brief goes to a spawn. Absent until a reviewer is let go; a switch on does not clear it.
  lastLetGo?: LetGoReason
  // The current reviewer's context at its last request (input, cache-read and cache-write tokens): past ROTATE_AT it is retired when its review is taken, never at a turn end that gives the review its follow-up, and the next dispatch spawns a fresh one.
  reviewerContext: number
  // The reviewer's memory of this conversation, the handoff doc: one entry per note booked, oldest first. The plugin adds an entry when a note is booked, delivered or held, and never for a `Stalled:` note; an `Escalation:` note is kept. The current reviewer settles or removes an entry with its memory tool while its review is open, and does nothing else to it. At each dispatch it drops the entries last touched more than 30 reviews below the new review's number, then, while the rendering exceeds 12,000 characters, evicts the oldest-touched settled entry, or the oldest-touched in-flight one once none is settled, and every brief carries what remains; between dispatches it may run over the cap. It never reaches the worker. A /clear and a switch to on start it empty; a switch to off and a /compact of the worker leave it as it is, and while off it takes no entry.
  memory: MemoryEntry[]
  // The user's standing instructions to the worker, in the order given, at most four quotes and, rendered, 1,600 bytes (`StandingQuote`). The plugin keeps a quote of each prompt the user submits that holds a trigger phrase, a role phrase or a standing phrase (`keep` in standing.ts); a peer's, a plugin's or a task notification's prompt, a slash command and a prompt a later hook drops are never kept. Every brief opens with them (`renderStanding`), and `/auditor state` lists them. The first role quote stays while others come and go. A session start in a new process (source startup, resume or fork) also reads back the prompts the user submitted before it from the session transcript (`readPrompts` in transcript.ts) and puts their quotes before any this field took meanwhile (`readBack` in standing.ts). A /clear starts it empty; a switch of the toggle either way, a /compact of the worker and a reviewer's retirement leave it as it is, and it takes quotes while off. A state stored before the field existed reads it empty.
  standing: StandingQuote[]
  // The reviewer's open review, if it has one.
  review?: OpenReview
  // Each reviewer spawn still in flight, by the brief it was spawned with, the epoch it was spawned under, the number of the review it serves, the clock's time its dispatch started, the choice it was spawned for (`choice`; the hook that sets a full id on the spawn reads it) and the id and resolved model once the spawn hook has seen it: a dispatch whose spawn result names no agent takes its id from here. A reset keeps it in the state, so a spawn a reset dropped still finds the id it is stopped by (`deliverBrief`); a /clear carries none, so its new conversation starts with none. `learn`, `adopt` and `land` in reviewer.ts read and write it. Its landing takes it out (`releaseSpawn`). A review no reviewer has stood in for `SPAWN_TIMEOUT_MS` after its dispatch, and one its stored reviewer has not finished `REVIEW_TIMEOUT_MS` after it, fail at the next dispatch (`dispatchIdle`).
  spawnsInFlight: { brief: string; epoch: number; number: number; startedAt: number; choice?: string; id?: string; model?: string }[]
  // Why the last review failed, while none has succeeded since: the class of the latest failure, which the wait before the next review is by (`waitAfter` in gate.ts). Absent means not failing. A state stored before causes existed holds `true` (read as the unknown cause) or `false` (not failing); one stored before the causes were classed holds `no answer`, which no review sets now and which reads as an engine error with no code (`causeOf` in gate.ts).
  failing?: FailCause | 'no answer' | boolean
  // What the failure's reviewer left of why its turn ended (`Fault`), set with a failure a reviewer's error or refusal gave, its three keys null where the transcript gave nothing, and replaced or cleared by every other write of `failing`: a completed review and a switch on clear it, and a lapse, a dispatch that failed and an empty answer leave none. Absent otherwise, and in a state stored before it existed.
  fault?: Fault
  // How many reviews have failed in a row, the latest included: the length of the run of failures `failing` is the latest of, which the wait before the next review is by (`waitAfter` in gate.ts). Every failure counts one (`withFailure` in gate.ts), and a completed review, a switch on and a /clear clear it with the rest of the run (`withoutFailure`); an interrupted review counts nothing. Absent while not failing, and in a state stored before failures were counted: that failure is retried at the next dispatch point, as a first failure, unless its class never clears on its own, which waits for the user's own prompt or the toggle as ever, and the next failure counts it.
  failures?: number
  // The clock's time of the run's first failure, kept as the run goes on and set by the first failure after one is stored without it. Absent while not failing.
  failingSince?: number
  // The clock's time of the latest failure, which the class's wait is counted from. Absent while not failing, and in a state stored before failures were counted.
  failedAt?: number
  // The bytes of the slice the latest failed review covered, set when its entries came back to the record: the next review's slice takes at most half of them, and at least one entry (`budgetOf` in record.ts). Cleared with the run, so a completed review restores the full budget. Absent while not failing and where the entries did not come back.
  failedBytes?: number
  // The gate's verdict at the latest dispatch attempt, which is the verdict of the events file's latest attempt line: an attempt that gets the same verdict writes no line, unless it dispatches (`attemptOf` in gate.ts). Absent until the first attempt of this conversation, so the first attempt after a restart writes a line. Recorded only while the `log` option is on.
  lastVerdict?: GateVerdict
  // The dispatch attempts since the events file's latest attempt line, not counting an attempt that writes a line: that line states how many there were, and the count starts again from it. Counted only while the `log` option is on.
  attempts: number
  // The clock's time of the latest dispatch, which a held gate counts its silence from, unless the user's Esc holds the gate and came after it (`interruptedAt`; `heldSinceOf` in gate.ts). Every dispatch sets it. Absent until the first dispatch, after a switch of the toggle and after a /clear, and in a state stored before the field existed: the first time the gate is seen holding entries after that, by the minute tick or a worker's turn end, stores the open review's dispatch time or else that moment (`withSilenceSeen` in gate.ts), so a silence with no dispatch to count from is counted from the first sight of it.
  lastDispatchAt?: number
  // How many worker turn ends since the latest dispatch the gate held entries at, with no review at work for them: the turns of a held gate, counted at the worker's `turn.complete` and not at its Stop, an aborted turn's end included (`withHeldTurnEnd` in gate.ts). A turn end with nothing recorded, one a reviewer's task notification started and one a review within its bound was open at count none. A dispatch sets it to zero, and so do the toggle and a /clear. A state stored before the field existed reads zero.
  heldTurnEnds: number
  // Whether the user has been told of the held gate's silence, by a toast and a push (`heldToTell` in gate.ts). It is set in the change that judged the gate held, so a tick and a turn end judging it at once tell once, and the held episode ends with the next dispatch, the toggle or a /clear, which clear it (`withDispatched`). Absent means not told, as in a state stored before the field existed.
  heldTold?: boolean
  // What the user has been told of the failing run, by a toast and a push (`failingToTell` in gate.ts): `waiting` for a run whose retries come by themselves, a usage limit's included, `stuck` for a failure that will not clear on its own, which is told after a `waiting` run too, since the next try that run's words named is no more. It is set in the change that judged the failure, and the run's end clears it with the run (`withoutFailure`): a completed review, the toggle's switch on and a /clear. Absent means nothing was told, as in a state stored before the field existed.
  failTold?: 'waiting' | 'stuck'
  // What started the worker's latest turn. A turn a reviewer's task notification started records nothing and dispatches nothing at its end.
  turnStart: TurnStart | null
  // The stall fact the worker's latest Stop gave, which the brief states. Null when the guards withheld it, a Stop omitted a list, the agent list was unread, the user's own prompt arrived while the Stop's hooks beneath ran, a ping went out at the Stop, or an aborted turn cleared it: a turn whose main loop sent a broadcast gets no stall verdict.
  wake: Wake | null
  // The record of the worker's latest Stop (`StopRecord`), kept while the `log` option and the auditor are on, so that the review whose brief covers that Stop copies it (`reviewStop` in stop.ts). It is written in the Stop's own state change and only where that Stop is still the worker's latest event, as the stall fact is: not when the user's own prompt arrived while the hooks beneath ran, nor when the prompt count could not be read. The next Stop overwrites it, and the next prompt the worker takes in, an aborted turn's end, a switch of the toggle and a /clear drop it. Absent otherwise, and in a state stored before the field existed.
  lastStop?: StopRecord
  // Whether the worker's latest main-loop tool call asked the user: AskUserQuestion, or a human_items add. A subagent's call leaves it as it was. Reset at each worker turn end.
  lastAsked: boolean
  // The addresses the worker's main-loop SendMessage calls named in this turn: a message wakes its recipient whatever its status. A broadcast (`"*"`) names no agent, so a turn that sent one gets no stall verdict. Reset at each worker turn end.
  messaged: string[]
  // Whether the worker has had its one nudge since the user's latest own prompt, /clear or toggle: a stall note from a review dispatched after that prompt, let through and delivered or held, or a ping at its Stop. One nudge per prompt.
  nudged: boolean
  // The dispatch count when the user's latest own prompt arrived, or the last /clear or toggle press: a review numbered above it was dispatched after that point.
  dispatchesAtPrompt: number
  // How many of the user's own prompts have arrived since this conversation began, advanced in the change that clears the stall guard. A Stop reads it as it begins and again where it decides: a moved count says the user's prompt arrived while the hooks beneath ran.
  prompts: number
  // What the auditor's reviewers have spent, in US dollars at API list prices (pricing.ts), since this conversation began or the auditor was last switched on: every priced response of every reviewer this session spawned and every priced reviewer compaction's own request, while on; one at a model with no price adds nothing, and `unpriced` names the model. Switching off empties it, and a fresh conversation starts it empty (the `session.end` reset in register.ts, the one place that decides which session ends restart it).
  spent: number
  // Reviews completed since this conversation began or the auditor was last switched on, a complete one with a note or quiet; an incomplete one is not counted. Restarts with the tally (`purged`, and the `session.end` reset).
  reviews: number
  // Notes given since the same point: each note booked, delivered or held for the next prompt, a stall note's and an escalation's included.
  notes: number
  // The last completed review. Absent while none has completed since the same point.
  last?: LastReview
  // The models pricing.ts has no rate for, which a response or a compaction was made at since the tally started: each once, in the order met, in the form `canonicalOf` (models.ts) gives it, or as reported where it has none (an alias, or `an unknown model` for a compaction whose model is not known). Empty while every figure was priced. It restarts with the tally, and later priced spend is still added to `spent`. A state stored before the field was a list holds one name or null, which the stored-state defaults step in register.ts (`withDefaults`) reads as a list.
  unpriced: string[]
  // The gap lines the records of completed reviews held, newest last, so that the brief of a review whose record ships (`shipLines` in record.ts) lists what an earlier record held too: each line once, as its newest copy, cut to `GAP_LINE_CHARS` characters, the newest `GAP_LINES_CAP` at most (both in record.ts). A review adds its record's lines when it completes, never at its dispatch, so entries a failed review gave back are added once, by the review that carries them. A /clear starts it empty, and a switch of the toggle, either way, empties it. A state stored before the list existed reads it empty.
  gapLines: GapLine[]
  // The worker's record that no open review covers: the backlog the open review left (`OpenReview.backlog`), then the entries recorded since its dispatch; with no review open, everything recorded since the last dispatch.
  record: TurnRecord
  // What each of the worker's own subagents is labelled as, by agent id.
  subagents: Record<string, { type: string; name: string }>
  // Briefs and follow-ups this plugin is delivering to a reviewer, whose SendMessage or Agent call has not yet reached the recorder: that call is the plugin's, not the worker's.
  briefsInFlight: string[]
}

// What a ping reads of human-plugin's state, which that plugin owns and writes: only the fields it reads, as human-plugin's own types/index.d.ts declares them (its `Store` and `TodoItem`). The values are checked where they are read, since the owner may move its format.
// An item of the human list: `blocking` marks one the agent's remaining work waits on, `state` and `pressedAt` say whether the user has marked it done, and `createdAt` is when it was filed.
export type HumanItem = { id: number; blocking: boolean; state: 'open' | 'done-waiting' | 'done-pending'; pressedAt: number | null; createdAt: number }
// An entry of the agent's own TODO list.
export type TodoEntry = { title: string; state: 'queued' | 'in_flight' }

declare module 'claude-code' {
  interface PluginState {
    auditor: {
      conversation: Conversation
    }
    // `list`: the human list, absent until something writes it. `todo`: the agent's TODO list, null until its first write in a session.
    'human-plugin': {
      list: { items: HumanItem[] }
      todo: TodoEntry[] | null
    }
  }
}

// The mod's own deferred tools, which no connected server lists: merged into the engine's tool inputs so a tool.call narrows to them. Typed unknown, since the reviewer model writes them and the hook checks each one.
declare module 'claude-code' {
  interface McpToolInputs {
    'mcp__auditor__entries': { which: unknown; from?: unknown }
    'mcp__auditor__transcript': { search?: unknown; line?: unknown; full?: unknown; from?: unknown }
    'mcp__auditor__memory': { action: unknown; review: unknown; why: unknown }
  }
}
