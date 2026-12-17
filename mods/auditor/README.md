# auditor

**Supreme judge, billing at Haiku rates.**

Agentic workflows commonly validate a coder’s output with tests and code
review. The costliest mistakes can happen upstream. One skipped check or a
wrong turn by the orchestrator can leave an entire team redoing its work.
The evidence lives in the session transcript, which rarely gets its own
review. Auditor reviews the main agent while the session runs, whether it
does the work directly or coordinates other agents.

## How it works

Auditor treats the session transcript as a work product in its own right.
At the end of a turn, a persistent reviewer checks the main agent’s
decisions, tool calls, and results against your instructions, standing rules,
global processes, and the active plan. It can look up earlier turns or
inspect files on disk for evidence.

The review covers both the agent’s process and the code it changes. For
example, it can flag an agent that says it will write tests first, then
starts with the implementation, or reports that all checks passed when only
some ran. A check whose own output shows it measured nothing, such as a test
that prints “permission denied” or “skipped” beside its pass, has not passed,
and the reviewer flags a merge, a push or a done claim that moves past it
unfixed. When the record holds a `gh pr merge`, `git push` or `git merge`,
the brief lists the gap lines Auditor saw, the lines of tool results (file
reads, searches and edits aside) and subagent reports that say a check was
denied, skipped or left uncovered: the newest 10 from that record and up to
10 kept from earlier records, for the reviewer to judge before it stays
quiet.

Reviews run alongside the session, so feedback can reach the main agent
within a turn or two, while the work is still fresh. The reviewer sends one
short, actionable note tied to the work already underway, so the agent can
correct course with little extra context. An idle agent can act on it
immediately. A busy agent reads it after its current turn.

If the main agent disagrees with a correction, it will explain why in its next
turn. The reviewer reads that reply in the transcript and can drop a mistaken
finding after a single exchange. It can also nudge a stalled agent or escalate
a disagreement that persists.

**Your standing instructions reach the reviewer.** A reviewer starts knowing
only its brief, and is replaced often, so Auditor keeps what you told the agent
about its role or for the rest of the session and opens every brief with it,
quoted from your own prompts. It picks those prompts by phrases such as “you
are the”, “your role”, “from now on” and “going forward”, and quotes the part
around the first match, or around the first phrase that states a role when the
prompt holds one. It keeps at most four quotes, the first prompt that states a
role among them, in at most 1,600 bytes. The match is a heuristic: a role given
in other words, or through a slash command, is missed without a sign, and text
you paste that holds one of the phrases can stand in for your own statement.
The quotes last for the conversation: `/clear` empties them, and
`/auditor state` lists them. When Claude Code starts, resumes or forks a
session, Auditor reads your earlier prompts back once from its transcript and
quotes from them; if that read fails, `/auditor state` lists none until a
prompt that matches arrives. If a transcript holds so many prompts that the
read’s output passes the 4 MiB Claude Code allows, the oldest prompts are
dropped, except the first one that states a role, which the read prints first.
Before the reviewer raises a finding about who may make a decision, or about
the agent’s role, it checks them.

**A nudge when the TODO list is left open.** If the main agent stops with
entries still open on its TODO list and nothing in flight to wake it, Auditor
asks it to carry on, to mark the entries done, or to say in one line what it
is waiting on. The list is the one human-plugin keeps, so without
human-plugin Auditor does nothing here. The ask fires at most once per user
prompt, and not while the agent’s last step was a question to you or a
human-plugin item for you may still be open and blocking. In the terminal it
shows as a `Stop hook feedback: auditor: …` row, not as an error. It was not
shown on the phone’s web view, so a reply there may answer a question you never
saw. `/auditor off` silences it along with the reviewer.

**Read-only access to project files.** The reviewer’s tools are limited to
inspecting files and the transcript, updating its own findings memory, and
sending notes. The main agent handles any edits.

**Each reviewer has a name of its own.** Auditor starts every reviewer under a
name of the form `auditor-<first name>`, such as `auditor-sam`, drawn at random
from a fixed list of 64 first names. The draw leaves out the names this
conversation has used, the name of the reviewer it replaces among them, and the
names of the agents the session lists when the reviewer starts, alive or ended,
whoever started them. When that leaves no name, the used names come back into
the draw first, and the listed ones only if the list holds all 64. When Auditor
cannot read the list, the draw leaves out the used names alone. Auditor knows
its reviewers by these names: a reviewer’s hand-back or end-of-run notice is
kept from the main agent, and any other agent’s is passed on.

## Token cost

Auditor runs the reviewer at high effort, on Haiku unless you choose another
model with `/auditor model`. On Haiku, reviews up to 100,000 prompt tokens use
the standard tier. On a warm review, reused context is priced as cache reads
at one-tenth of Haiku’s standard input rate in Auditor’s pricing table.

- **Read the new work.** A review starts with a short brief and fetches the
  activity since the previous review in pages of at most 16,000 bytes. The
  reviewer looks up older transcript entries as needed. Turns that finish
  during a review are batched into the next one. A review covers at most
  40,000 bytes of that activity, the oldest first, or one larger entry on its
  own, so a large backlog is reviewed in 40,000-byte slices, one after another:
  the next slice starts as soon as the one before it completes, even while the
  agent is still working. A slice whose review fails goes back ahead of the
  backlog and is retried as set out under “Recover from a failed review”, at
  half its size. The record of work not yet reviewed is held to a budget of
  1,000,000 characters of the conversation’s stored text, and each entry to
  what one page holds, so a backlog that grows while reviews fail cannot fill
  the stored conversation. Past the budget the oldest entries are dropped into
  one counted mark. The reviewer reads it in its pages, and its brief names it:
  the range dropped, how many entries that was, and how many of them were your
  prompts, shipped, held gap lines, or were a worker subagent’s calls. The
  dropped entries can still be searched in the session transcript, except the
  worker subagent calls, which the transcript tool cannot search.
- **Reuse the warm cache.** A reviewer stays around between turns while its
  context is within the limit below, so later reviews can reuse its prompt
  cache. After five minutes idle, the cache expires and Auditor retires the
  reviewer. Starting fresh avoids rewriting its accumulated context.
- **Leave room before the reviewer compacts.** Auditor retires a reviewer
  whose context has passed 45,000 tokens when its review ends, so the next
  review has room for its pages before the reviewer has to compact its own
  context. The room shrinks as the reviewer’s instructions grow. A
  replacement gets a compact record of earlier findings so it can pick up
  where the previous reviewer left off.
- **Carry your standing instructions.** Every brief opens with the quotes of
  your standing instructions, described under “How it works”: at most 1,600
  bytes, about 400 tokens, which a reviewer that is kept carries in its context
  once for each brief. The reviewer’s own instructions grew with them, so the
  room before it compacts is smaller.
- **Read your standing instructions back once.** When Claude Code starts,
  resumes or forks a session, Auditor reads the session transcript once, with a
  `perl` process, for the prompts you submitted before. It costs no tokens, and
  the start waits for it, for 15 seconds at most. On local transcripts of 41,
  115 and 129 MB it took 0.09, 0.4 and 0.8 seconds on a busy machine. The
  first scan in a process also spends about 0.12 seconds building the
  character tables the script reads word edges with. A `/clear` or a
  compaction runs no scan.

The footer and `/auditor` show estimated review spend and its share of
the session total. The estimate prices each review at its own model’s API
list prices, for new input, output, cache reads and writes, and for reviewer
compaction requests.

The priced models are those the claude-api skill’s model table listed when
the rates were taken, on 2026-11-18. A review on any other model is left out
of the estimate, while reviews on priced models still count. Once a priced
review has counted, the footer and `/auditor` mark the figure `partial`, and
hovering the label or running `/auditor` names each model left out. Before
one has, the footer drops its figures and `/auditor` says `cost unknown`,
naming the models. The share of the session total shows only while every
review is priced. The models stay named until you switch Auditor off and on
again or run `/clear`. A price tier a model gains later is followed only once
its rates are taken again.

## Get started

Run this at a Claude Code prompt, then start a new session.

```text
/plugin install auditor --marketplace Lotonoro/cc-plugins-suite
```

To try a local clone for one session, run `claude --plugin-dir mods/auditor`
from the repository root.

## Use it

- **Check status and cost.** The footer shows whether Auditor is on, off,
  failing, or held. Failing and held carry how long they have lasted, in whole
  minutes, hours or days (`failing 12m`, `held 3h`, `failing 2d`), and none
  under a minute. Held means Auditor is on and not failing, and entries wait
  that no review is working on: after your Esc, with a note held for your next
  prompt, or with a review open past its 10 minutes. It shows once three of the
  agent’s turns have ended that way since the last review went out, or 30
  minutes after it went out, whichever comes first. After your Esc, the 30
  minutes and the age shown count from the Esc when it came after the last
  review went out. A review still within its 10
  minutes is at work, so it is never held, however many turns end meanwhile. A
  timer redraws the label each minute it changes, so it ages with no turn
  ending. Hover for review counts, recent activity, estimated cost, and the
  model the next review runs on, by the name `/model` shows for it where the
  catalog has one and as `/auditor model` spells it otherwise. Before a session
  has chosen a model, this is the one it would take. For a failing or held
  state, the row also says since when (`since 09:30`) and what it waits for:
  `next try 10:15`, or `waits for your prompt`. A time that is not today’s shows
  its date (`Dec 2 08:29`), the last review’s included. Run `/auditor` for the
  same information on surfaces without the footer. It ends with a line that
  says what lifts the state: the time of the next try, your next prompt, or
  `/auditor on` when Auditor is off. When a silence begins, Auditor also shows a
  toast and sends a push notification with the same words (cut at 180
  characters), once for each silence. Failing is told at the second failure in
  a row, at the first when it is a usage limit or a stuck class, and again if a
  run told as failing then turns stuck. Held is told when the gate becomes held,
  which is judged as each of the agent’s turns ends and at each minute of the
  timer. A held silence ends when the next review goes out and a failing one
  when a review completes; `/auditor off` followed by `/auditor on`, and
  `/clear`, end either, so the next silence is told again.
- **Toggle it.** Click the footer label or run `/auditor on` or `/auditor off`
  to control the current session. `/clear` keeps the toggle as it was. Each
  new session starts on while the plugin is enabled.
- **Inspect findings.** Run `/auditor memory` to see the reviewer’s notes and
  which findings are still open or settled. Run `/auditor state` to see what
  holds the next review. It prints `dispatch` when nothing does, and otherwise
  the first condition that holds it: Auditor off, a review open, nothing
  recorded, the interrupt mark, held notes, or a failed review, which is either
  backing off, with the time of its next try, or waiting for your own prompt or
  the toggle. Below that it prints each field the gate reads (the open
  review’s number and age, the record’s entry count, the interrupt mark, the
  held notes’ count, the failure and its cause, what started the turn, and
  whether the agent is mid-turn), then the dispatch count, the epoch, the date
  and time of the last completed review, and the session id, then a line for
  each quote of your standing instructions, cut at 120 characters. It works with
  Auditor on or off and changes nothing. Enable the plugin’s `log` option
  to write per-review JSON under `~/.claude/auditor/`, including timing, token
  use, the reviewer’s model, notes, and the reviewer the brief reached
  (`briefed_id`). It also counts the reviewer turn ends that arrived while the
  review was open but did not close it: `unmatched_former` for a reviewer the
  plugin had already let go, `unmatched_let_go` for the current reviewer, found
  let go as its turn end was settled, and `unmatched_last` for the last two,
  with agent and time. A review given up after its 10 minutes also logs how
  long it really ran (`lapse_age_ms`), when that was found
  (`lapse_detected_at`), the reviewer held for it and its status in the agent
  list then (`lapse_held_id`, `lapse_held_status`), and up to three Auditor
  reviewers in the list that the plugin had no record of
  (`lapse_unknown_spawns`, with their total in `lapse_unknown_spawns_total`),
  which may belong to another conversation. Each review’s file is named by its
  number within the session, `0003.json`. When a restart starts the numbering
  over under the same session, a log whose name is already taken is written
  beside the earlier one as `0003-2.json`, then `0003-3.json`, and so on, so no
  log overwrites another. `/clear` starts a new transcript and resets the
  reviewer’s memory.
- **See which Stop a review covers.** With the plugin’s `log` option on, a
  review whose brief carries the agent’s last message also logs the Stop that
  message came from: when it happened (`stop_at`, null where the clock could
  not be read), whether it followed a continuation (`stop_continued`), what the
  Stop hooks beneath Auditor’s answered (`stop_beneath`: `rejected`,
  `blocked`, `stopped`, or the number of context entries they gave), the
  verdict (`stop_verdict`, below), the entries open on the TODO list by state
  (`stop_todo_queued` and `stop_todo_in_flight`), the human-plugin items marked
  blocking that their owner does not read as done, ten at most, each by number
  and creation time and with no title (`stop_blocking`, a list of `id` and
  `created_at`, with how many there are in all in `stop_blocking_total`), and
  whether the Stop before it in the same turn sent the nudge
  (`stop_follows_ping`). A human-plugin item stores no time of being marked
  blocking, so `created_at` is the time it was created. A list that could not
  be read, or whose value is of a shape Auditor does not know, gives null for
  its keys. `stop_verdict` is the first condition that held at the Stop, in
  this order:

  | Value | What held |
  | --- | --- |
  | `stall fact withheld: asked the user`, `stall fact withheld: nudge already out`, `stall fact withheld: broadcast`, `stall fact withheld: agent list unread`, `stall fact withheld: task lists omitted` | What is in flight to wake the agent was not known: its last step was a question to you, a nudge or a stall note was already out since your last prompt, its turn sent a broadcast, the agent list could not be read, or the Stop left out a task list |
  | `something in flight` | A task or a scheduled wake-up will wake the agent |
  | `continuation` | The Stop followed a continuation |
  | `beneath rejected`, `beneath blocked`, `beneath stopped` | The Stop hooks beneath Auditor’s rejected, blocked the Stop, or stopped the session |
  | `nudge committed` | The prompt’s one nudge was already out or about to be |
  | `list read failed: TODO list`, `list read failed: human list` | The list could not be read |
  | `list shape unknown: TODO list`, `list shape unknown: human list` | The list held a value of a shape Auditor does not know |
  | `withheld: open blocking item` | A human-plugin item may be open and blocking |
  | `no TODO entry open` | The TODO list holds no open entry |
  | `pinged` | The nudge went out |
  | `write refused: epoch moved`, `write refused: nudge committed` | The nudge was decided and the write that sends it was refused: Auditor was switched off or on, or a nudge was committed, in between |

  A review whose brief covers no Stop logs null for every `stop_` key and gives
  the reason in `no_stop`: `slice short of the newest entry`, for a slice that
  ends before the newest entry; `settle while the turn ran`, for a review that
  went out while the agent’s turn was running; or `no live record`, for a last
  message that no record covers. A record lasts from its Stop until the next
  turn starts, the toggle is switched, `/clear` is run or an aborted turn
  ends, and the next Stop replaces it. A Stop that your own prompt arrived
  during, one whose prompt count could not be read, and one with Auditor off
  leave none. A review open across an upgrade logs null for the `stop_` keys
  and for `no_stop`.

  A review whose brief says that nothing will wake the agent (`nothing_wakes`
  is true) also logs that brief (`brief`), without your standing instructions
  and the reviewer’s notes, cut to its last 8,192 bytes behind a mark that
  counts the characters cut. The brief carries the agent’s last message, so
  with `log` on a review’s file then holds worker text. Every other review logs
  `brief` as null.
- **See why no review went out.** With the plugin’s `log` option on, Auditor
  also appends to `~/.claude/auditor/<session id>/events.jsonl`, one JSON
  object per line, so a session that stops reviewing leaves the sequence that
  led there. A line is written each time Auditor dispatches a review and each
  time the condition holding the next one changes (the conditions
  `/auditor state` names); an attempt that finds the same condition writes
  nothing, and the next line counts it. An `attempt` line has the time (`at`),
  the dispatch count (`dispatches`), the verdict (`kind` is `dispatch` or the
  condition holding the review, with the open review’s number, the held
  notes’ count or, for `backoff`, the time of the next try (`next`) where there
  is one; `stuck` is a failed review that waits for your own prompt or the
  toggle), the number of the review it dispatched
  (`review`, null when it held one) and the attempts since the line before
  (`attempts`). A review that fails adds a `failed` line with its review number
  and reason; a dispatch that throws before it has a review to fail adds an
  `error` line with the error message. A reason or message keeps its first 300
  characters and says how many it cut, and no line holds any of the
  transcript. Past 256 KB (262,144 bytes) the file is rewritten with its newer
  half, cut at a line boundary so no line is kept in part. With `log` off no
  events file is written.
- **See why a review failed.** When a reviewer’s turn ends on an error, Auditor
  reads the last 64 KB of that reviewer’s own transcript for its last error
  line written after the review was dispatched, and records what it says. A
  file with no such line is read once more after a second, and one that cannot
  be read gives none, so a failed review waits at most five seconds for it.
  With `log` on, the review’s file holds the engine’s class of the error
  (`error_class`), its finer code where it has one (`error_code`) and its
  message, cut to 300 characters (`error_text`). For a refusal, `error_class` is
  `refusal`, `error_code` is the API’s category and `error_text` its
  explanation. All three are null for a review that did not end on an error or
  a refusal, and where nothing could be read. The footer’s hover and `/auditor`
  say why in the failing row, by the finer code where there is one and by the
  class otherwise:
  - **Refused**: the model refused the review, with the API’s category where it
    gave one.
  - **Context overflow**: the review ran out of reviewer context
    (`autocompact_thrashing`).
  - **Usage limit**: the review hit the usage limit (`usage_limit_reached`).
  - **Stuck**: an error that will not clear on its own,
    `authentication_failed`, `billing_error`, `model_not_found`, or
    `invalid_request` with no finer code.
  - **Engine error**: any other error, naming its code or class, or `no code`
    where the transcript gave none.
  - **Empty answer**: the reviewer ended its turn with an empty answer.
  - **Interrupted**: the reviewer’s turn was stopped, as your Esc does. It is
    not a failure: it sets no cause and clears none, the review’s entries go
    back to be reviewed with the next review, and the reviewer is kept. The
    review’s file still reads incomplete.

  A review that could not be handed to a reviewer, one whose reviewer did not
  start in 10 minutes and one whose reviewer did not finish in 10 minutes keep
  their own words. A conversation stored by an earlier version reads a failure
  that held no cause as `cause unknown; see the debug log`, and one that held
  the cause `no answer` as an engine error with no code.
- **Recover from a failed review.** A failed review’s entries go back to the
  front of the record, and the next review, by a fresh reviewer, covers them
  again. A retried slice takes at most half the bytes of the slice that failed,
  and at least one entry; the rest is reviewed after it, in order, and the next
  slice after a completed review is up to 40,000 bytes again. When the next
  review goes out depends on the class of the latest failure and on how many
  reviews have failed in a row:

  | Failure | When the next review goes out |
  | --- | --- |
  | Refused, context overflow, engine error, empty answer, not handed to a reviewer, a reviewer that did not start or finish in 10 minutes, cause unknown | At once after the first failure, whatever started the agent’s turn; 10 minutes after the second, doubling with each further failure, at most 60 minutes |
  | Usage limit | 60 minutes after the first failure, doubling with each further failure, at most 4 hours |
  | Stuck | Never on its own: the next review waits for your own prompt or the toggle |

  At once means as the failure is settled when the agent is idle, and
  otherwise at the agent’s Stop or the end of its turn. No timer starts a
  review: a wait is judged at those points, so a review goes out at the first
  of them after its wait has passed. A turn your own prompt started always
  lifts the wait, for every class, and dispatches when it ends. A completed
  review, `/auditor off` followed by `/auditor on`, and `/clear` end the run of
  failures: the count, the class and the wait start over.
- **Choose the reviewer’s model.** Run `/auditor model` to list the choices and
  `/auditor model <name>` to set one. The choices are `haiku`, `sonnet`,
  `opus`, and `fable`, plus the model ids `/model` lists, narrowed by your
  `availableModels` setting. The list marks the current choice, the default
  (Haiku, unless `availableModels` rules it out), each Fable, and
  `cost unknown` beside a model Auditor has no price for.
- **Switch mid-session.** A switch applies from the next review; one in
  progress finishes on its old model. The choice survives `/auditor off`,
  `/auditor on` and `/clear`. A new session starts on the last model set in
  any session.

For implementation details, see the [reviewer’s instructions](hooks/prompt.ts),
[review dispatch](hooks/register.ts), [finding memory](hooks/memory.ts),
[standing instructions](hooks/standing.ts), and
[usage accounting](hooks/pricing.ts).
