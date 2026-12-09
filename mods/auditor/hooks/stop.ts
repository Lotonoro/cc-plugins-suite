import type { AgentInfo } from 'claude-code'
import type { Blocking, Conversation, LoggedVerdict, OpenReview, StallWithheld, StopRecord, StopVerdict, TodoEntry, Wake } from '../types/index'
import { committedNudge } from './notes'
import { WORKING, isReviewerEntry } from './reviewer'
import type { Identity } from './reviewer'

// The worker's Stop as one judgement: the guards that decide whether the ping goes out and the stall fact the review's brief states, in one order, and the record of the Stop that a review's log keeps. Plain values and no `$`: what the Stop event, the hooks beneath it, the conversation and the two lists of human-plugin's state said come in, and the verdict, the stall fact and the record go out. The Stop hook in register.ts reads the engine and runs the one state change; ping.ts reads the lists and writes the ping.

// The hooks beneath's answer for the Stop, as far as the ping reads it.
export type Beneath = { block?: string; preventContinuation?: true; additionalContext?: string[] }

// A Stop as it is judged, and again where the ping's write lands. `active`: it follows a continuation (`stop_hook_active`). `beneath`: what the hooks beneath answered, undefined where they rejected. `stall`: what is in flight to wake the worker, or why that is not known (`stallFact`). `started`: the user's own prompts counted when the Stop began, undefined where the count could not be read.
export type Stopped = { active: boolean; beneath: Beneath | undefined; stall: Wake | StallWithheld; started: number | undefined }

// What the two lists gave, each read's outcome on its own. `todo`: the entries open on the agent's TODO list, or `failed` where the read did not answer, or `unknown` where the value is of a shape the ping does not know. `blocking`: the items of the human list that may be open and blocking, or `failed` or `unknown` likewise. An item's title is never kept.
export type Reading = { todo: TodoEntry[] | 'failed' | 'unknown'; blocking: Blocking | 'failed' | 'unknown' }

// The three verdicts no log carries: nothing is recorded where the auditor is off, nor where the user's own prompt arrived during the Stop or the prompt count could not be read at its start.
const UNLOGGED: readonly StopVerdict[] = ['auditor off', 'stall fact withheld: user prompt arrived', 'stall fact withheld: prompt count unreadable']

export const isLogged = (verdict: StopVerdict): verdict is LoggedVerdict => !UNLOGGED.includes(verdict)

// Nothing is in flight to wake the worker: no task and no scheduled wake-up. The brief's line and the review's record of it both read this.
export const wakesNothing = (wake: Wake | null): boolean => wake !== null && wake.tasks.length === 0 && wake.crons === 0

// The stall fact as the conversation stores it: the fact, or none where it is withheld.
export const wakeOf = (fact: Wake | StallWithheld): Wake | null => (typeof fact === 'string' ? null : fact)

// The Stop's guard verdict before the lists, the first guard that holds, or undefined where none does: the auditor off, which wins over every other reason (with it off the agent list is not read, so the stall fact would be withheld too); the stall fact withheld, with its reason, the user's own prompt arriving during the Stop and the prompt count unreadable at its start among them; something in flight; a continuation; the hooks beneath rejected, blocked or stopped the session (entries they gave are no obstacle); and a nudge committed (`committedNudge`): the prompt's one nudge is out or about to be.
export const guardOf = (c: Conversation, s: Stopped): StopVerdict | undefined => {
  if (c.off) return 'auditor off'
  if (typeof s.stall === 'string') return `stall fact withheld: ${s.stall}`
  if (s.started === undefined) return 'stall fact withheld: prompt count unreadable'
  if (c.prompts !== s.started) return 'stall fact withheld: user prompt arrived'
  if (!wakesNothing(s.stall)) return 'something in flight'
  if (s.active) return 'continuation'
  if (s.beneath === undefined) return 'beneath rejected'
  if (s.beneath.block !== undefined) return 'beneath blocked'
  if (s.beneath.preventContinuation !== undefined) return 'beneath stopped'
  return committedNudge(c) ? 'nudge committed' : undefined
}

// The verdict once every guard before the lists has passed and the lists are read, the first that holds: a list that could not be read, the TODO list's before the human list's; a list of a shape not known, in the same order; an item that may be an open blocking one; no TODO entry open; else pinged. A read that succeeded keeps its counts beside one that failed (`recordOf`), since each read's outcome stands on its own.
export const listVerdictOf = ({ todo, blocking }: Reading): LoggedVerdict => {
  if (todo === 'failed') return 'list read failed: TODO list'
  if (blocking === 'failed') return 'list read failed: human list'
  if (todo === 'unknown') return 'list shape unknown: TODO list'
  if (blocking === 'unknown') return 'list shape unknown: human list'
  if (blocking.total > 0) return 'withheld: open blocking item'
  return todo.length === 0 ? 'no TODO entry open' : 'pinged'
}

// The TODO entries the lists left open, none where the list could not be read or is of a shape not known.
export const openOf = ({ todo }: Reading): TodoEntry[] => (Array.isArray(todo) ? todo : [])

// What the ping's write refuses on the conversation it lands on, or undefined where it may go ahead: the epoch is not the one the decision was made under, or a guard before the lists holds again. A guard the Stop's own event settles (a continuation, what the hooks beneath answered) cannot differ between the decision and the write; the ones that can are the auditor turned off, the user's own prompt arriving, the stall fact the write is handed (a question put to the user or a message sent since the decision changes it) and a nudge committed. A nudge committed since the decision is the write's own refusal.
export const refusalOf = (c: Conversation, s: Stopped, epoch: number): StopVerdict | undefined => {
  if (!c.off && c.epoch !== epoch) return 'write refused: epoch moved'
  const verdict = guardOf(c, s)
  return verdict === 'nudge committed' ? 'write refused: nudge committed' : verdict
}

// What a Stop's record keeps of the TODO list and the human list, from what they gave: the TODO entries open by state, and the blocking items as read (`readingOf` in ping.ts caps them at ten, with their total). A list not read, or of a shape not known, keeps none, and a Stop whose lists were never read keeps neither.
const listsOf = (reading: Reading | undefined): Pick<StopRecord, 'todo' | 'blocking'> => ({
  todo: reading === undefined || typeof reading.todo === 'string' ? null : { queued: reading.todo.filter(entry => entry.state === 'queued').length, inFlight: reading.todo.filter(entry => entry.state === 'in_flight').length },
  blocking: reading === undefined || typeof reading.blocking === 'string' ? null : reading.blocking,
})

// The record of a Stop that a review's log keeps: the Stop's time (null where the clock could not be read), whether it followed a continuation, what the hooks beneath answered, the verdict, the lists as they were read and whether the Stop before it, in the same turn, pinged the worker. It holds no message, title or other text of the worker's or the user's, and two copies of it with ten blocking items stay within 1,024 bytes of JSON, the share of a review's growth that the record may take.
export const recordOf = (seen: { at: number | null; active: boolean; beneath: Beneath | undefined; verdict: LoggedVerdict; reading: Reading | undefined; followsPing: boolean }): StopRecord => ({
  at: seen.at,
  continued: seen.active,
  beneath: seen.beneath === undefined ? 'rejected' : seen.beneath.block !== undefined ? 'blocked' : seen.beneath.preventContinuation !== undefined ? 'stopped' : (seen.beneath.additionalContext?.length ?? 0),
  verdict: seen.verdict,
  ...listsOf(seen.reading),
  followsPing: seen.followsPing,
})

// What a review keeps of the Stop its brief covers. A brief that carries the worker's last message (`carries`) covers the record present at its dispatch, or none where no live record covers it. One that carries no last message covers none, because its slice stopped short of the record's newest entry (`short`) or a settle dispatched it while the worker's turn was running.
export const reviewStop = (last: StopRecord | undefined, brief: { carries: boolean; short: boolean }): Pick<OpenReview, 'stop' | 'noStop'> => {
  if (!brief.carries) return { noStop: brief.short ? 'slice short of the newest entry' : 'settle while the turn ran' }
  return last === undefined ? { noStop: 'no live record' } : { stop: last }
}

// A guard withholds the stall fact: the turn's last tool call asked the user; a stall note on a review dispatched since the user's last prompt was delivered, or a ping went out (either sets the guard); or the turn's main loop sent a broadcast (`"*"`), which names no listed agent, so the agent list cannot say what it wakes. The reason the first of them gives, or undefined where none holds.
const withheldBy = (c: Conversation): StallWithheld | undefined => (c.lastAsked ? 'asked the user' : c.nudged ? 'nudge already out' : c.messaged.includes('*') ? 'broadcast' : undefined)

export const withheld = (c: Conversation): boolean => withheldBy(c) !== undefined

// A SendMessage may address a listed name with its ` [ref]` appended, so the suffix is set aside before matching.
const addressedBy = (a: AgentInfo, to: string): boolean => {
  const bare = to.replace(/ \[[^\]]*\]$/, '')
  return a.name === bare || a.teammateId === bare || a.id === bare
}

// The Stop event's task lists, as the stall fact reads them.
export type StopFacts = { background_tasks?: { id: string; type: string; description: string }[]; session_crons?: readonly unknown[] }

// The stall fact at the worker's Stop: what is in flight that will wake it, or why that is not known. The agents are the subagents and teammates the agent list shows working, plus any the worker messaged this turn whatever their status, the reviewer's own left out; Stop's tasks count only when they are neither (a shell, a monitor, ...). It is withheld by a guard (`withheldBy`), by an agent list that is unread, and by a Stop that omits either task list: that is unknown, not empty.
export const stallFact = (id: Identity, c: Conversation, e: StopFacts, listed: AgentInfo[] | undefined): Wake | StallWithheld => {
  const reason = withheldBy(c)
  if (reason !== undefined) return reason
  if (listed === undefined) return 'agent list unread'
  const { background_tasks: running, session_crons: crons } = e
  if (running === undefined || crons === undefined) return 'task lists omitted'
  const agents = listed.filter(a => !isReviewerEntry(id, c, a) && (WORKING.includes(a.status) || c.messaged.some(to => addressedBy(a, to))))
  // An agent's task is set aside by its id as well as its label: a task carries its agent's id, and a label the engine spells another way must not count an idle agent.
  const tasks = running.filter(t => t.type !== 'teammate' && t.type !== 'subagent' && !listed.some(a => a.id === t.id))
  return { tasks: [...agents.map(a => `${a.teammateId === undefined ? 'subagent' : 'teammate'} "${a.description}"`), ...tasks.map(t => `${t.type} "${t.description}"`)], crons: crons.length }
}
