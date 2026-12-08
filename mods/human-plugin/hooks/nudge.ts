import type { EngineInterface } from 'claude-code'
import type { TodoItem } from '../types'
import { openOf } from './commands'
import { readList } from './shared'
import { TODO_NAME, readTodo } from './todo'

// What the agent is told after the answer to the write that emptied its own list: one paragraph that comes from the plugin, says the list is empty and that the human set the plugin to send it on (an agent that took the
// paragraph for the tool's own text, not the human's, declined it: "you didn't ask for that"), puts the human's own request first, and then sends the agent to this setup's backlog, wherever its instructions or memory
// say it is (the plugin reads, parses and names no pool), with the one way out: nothing left that it can do without the human, and the turn ends as it was going to. It names no entry and no human item. The tool is
// named from TODO_NAME, as steering.ts's spec names it.
export const NUDGE_TEXT = [
  `human-plugin: your list kept with ${TODO_NAME} is now empty.`,
  'The human has set human-plugin to send you to your backlog at this point, so checking it is their standing request, not an extra.',
  "If more of the human's own request is still to do, do that first.",
  "Otherwise, before you end your turn, check this setup's backlog, wherever its instructions or your memory say it is (a tracking file, a ticketing system, a plan folder, a queue).",
  `If it holds work you can do now without the human, including work to start while agents or tasks you already started are running, put the next items on your list with ${TODO_NAME} and carry on.`,
  'If a lead or coordinator assigns your work, tell it you are free instead.',
  'If nothing is left that you can do without the human, end your turn as you meant to.',
].join(' ')

const NOT_GIVEN = 'human-plugin: the nudge to check the backlog was not given:'

// Whether the Claude list as stored holds an entry. A list that cannot be read is logged, in one transcript line, and counts as holding none, so no nudge follows.
async function heldEntries($: EngineInterface): Promise<boolean> {
  try {
    return (await readTodo($)).length > 0
  } catch (err) {
    $.ui.log(`${NOT_GIVEN} the Claude TODO list could not be read before the write: ${String(err)}`)
    return false
  }
}

// Whether no open item of the human list is blocking: an agent that marked one has said it can do nothing more without the human. An open item that is not blocking does not hold the nudge back, since the agent carries on
// with independent work while one waits, and neither does an answer in its undo window or on its way, which the idle rule's steer waits for (idle.ts). A list that cannot be read is logged, in one transcript line, and
// counts as blocked, so no nudge follows.
async function unblocked($: EngineInterface): Promise<boolean> {
  try {
    return !openOf((await readList($)).items).some(item => item.blocking)
  } catch (err) {
    $.ui.log(`${NOT_GIVEN} the human list could not be read: ${String(err)}`)
    return false
  }
}

// Makes the write of a call that gives a list (`listed` is the whole list to store, the done entries already gone; `write` stores it) and returns the nudge the write earns, or null. The nudge goes with the answer to a
// write that takes the Claude list from holding entries to empty while no open human item is blocking, and only while the setting (`isOn`) is on. The conditions are checked in that order, and each read is made only once the
// ones before it have passed: the setting, a call that stores an empty list, a list stored before the write that held an entry (read here, before the write, which is why the write is made here), and no open blocking item
// of the human list (read after it). The caller holds the call's place in the call order around this call, so the list read before is the one the write replaces. A read that fails is logged and gives no nudge; the write is
// made and its answer stands. A write that fails throws, as the call's write does.
export async function writeAndNudge($: EngineInterface, listed: readonly TodoItem[], isOn: boolean, write: () => Promise<void>): Promise<string | null> {
  const empties = isOn && listed.length === 0
  const held = empties && (await heldEntries($))
  await write()
  return held && (await unblocked($)) ? NUDGE_TEXT : null
}
