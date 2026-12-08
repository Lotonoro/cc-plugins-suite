import type { EngineInterface } from 'claude-code'
import type { Item, Notice } from '../types'
import { doneNotice, stateOf } from './done'
import { readList } from './shared'
import { LIST_QUESTION, LIST_QUESTION_NAME, LIST_QUESTION_POINTER, LIST_TOASTS } from './todo'
import { endHold, notEntered, offer, undelivered, type Submit, type Undelivered } from './turns'

// A prompt the mod submits, which starts a turn when it enters. One that does not enter (a hook or a settings block refused
// it, or it failed) is handed to onRefused: nothing else would deliver its notices.
export async function enter($: EngineInterface, text: string, onRefused: () => void): Promise<void> {
  try {
    const result = await $.prompt.submit({ text })
    if (result.drop !== undefined) {
      onRefused()
      $.ui.log(`human-plugin: a notice was not entered: ${result.drop}`)
    }
  } catch (err) {
    onRefused()
    throw err
  }
}

// How a debug line names a notice: an item's by its number, an entry about no item by the name it carries.
const nameOf = (notice: Notice): string => (notice.id === undefined ? notice.name : `#${notice.id}`)

// The debug line of a release: what its prompt carries, the pointer to the notices appended that no request carried, then the notices it carries.
const releaseLine = (submit: Submit): string => {
  const pointed = [...submit.pointed.map(id => `#${id}`), ...submit.pointedNames]
  const parts = [
    ...(pointed.length > 0 ? [`a pointer to ${pointed.join(', ')}`] : []),
    ...(submit.notices.length > 0 ? [`notices for ${submit.notices.map(nameOf).join(', ')}`] : []),
  ]
  return `human-plugin: released at the walk's end: ${parts.join(', then ')}`
}

// A walk's release, which walk.ts runs from a timer once the walk's command hook has settled: what the walk left owed goes out as one prompt. The list is read
// first, for the check that each notice's item is still on it. Nothing is awaited between that read and the taking of what is owed, so the checks see the state as
// it is then: `isStale` says that a newer walk is asking, or that the session that armed the release has ended, and the release then takes nothing and leaves every
// state as it is. Otherwise the hold ends and what is owed is taken (turns.ts), and submitted unless a turn is running or nothing is owed. A list that cannot be
// read checks nothing: the notices are released unchecked, and the failure is logged. A prompt that does not enter holds its notices for the human's next prompt
// (enter).
export async function release($: EngineInterface, isStale: () => boolean): Promise<void> {
  let isLive: (id: number) => boolean
  try {
    const store = await readList($)
    isLive = id => stateOf(store, id) !== 'missing'
  } catch (err) {
    $.ui.log(`human-plugin: the list could not be read before the walk's notices were released, so they are released unchecked: ${String(err)}`)
    isLive = () => true
  }
  if (isStale()) return
  const submit = endHold(isLive)
  if (submit === null) return
  $.ui.log(releaseLine(submit), { to: 'debug' })
  await enter($, submit.text, () => notEntered(submit.notices))
}

// Sends the notice of a sent item (as the window sent it, its answer still in place): a turn when idle; while a turn runs, or a submit is starting
// one, the notice waits for the turn's next read point, and while the hold is on (a walk is asking, or its release is pending), for the release or the next turn to
// start, with no submit tried (see turns.ts).
// The debug line names the press (its token) that opened the window, so each notice traces to one press, and the path the notice took.
export async function send($: EngineInterface, item: Item, token: number): Promise<void> {
  const notice = { id: item.id, text: doneNotice(item) }
  const path = offer(notice)
  if (path === 'queued') {
    $.ui.log(`human-plugin: sent #${item.id} for press ${token} to the running turn`, { to: 'debug' })
    return
  }
  if (path === 'walk') {
    $.ui.log(`human-plugin: sent #${item.id} for press ${token} kept for the walk's release or the next turn`, { to: 'debug' })
    return
  }
  $.ui.log(`human-plugin: sent #${item.id} for press ${token} via submit`, { to: 'debug' })
  await enter($, notice.text, () => notEntered([notice]))
}

// Why a press need not send the question again: where it is among the lists the queue keeps (turns.ts, undelivered).
const WHERE: Record<Undelivered, string> = {
  waiting: 'it is waiting to be read',
  unread: 'it is in the conversation, unread',
  held: "it is held for the person's next prompt",
}

// How the question went on its way, in the debug line, as `send` says it of an item's notice.
const WENT: Record<ReturnType<typeof offer>, string> = {
  submit: 'via submit',
  queued: 'to the running turn',
  walk: "kept for the walk's release or the next turn",
}

// A press of the Agent TODO's stamp: asks the main agent whether its list is current, through the owed-notice queue as a notice sends an item's (send), and toasts what the press did, since a press that sends
// nothing shows the person nothing else. One question waits at a time: where the queue still holds the one an earlier press sent (`undelivered`), this sends nothing and says so, and a press after the agent
// has been given the question sends it again. Idle, the question is submitted as a turn of its own; while a turn runs, or a submit is starting one, it waits for the turn's next read point; and while a walk is
// asking, for its release or the next turn to start, with no submit tried. A submit that does not enter holds the question for the person's next prompt (enter), which the next press then says.
// The press writes nothing: not the Agent TODO, its name or its stamp, nor the human list or the reminder's count. The agent's own write of the list moves the stamp.
export async function askListCurrent($: EngineInterface): Promise<void> {
  const question = { text: LIST_QUESTION, pointer: LIST_QUESTION_POINTER, name: LIST_QUESTION_NAME }
  const where = undelivered(question.name)
  if (where !== null) {
    $.ui.log(`human-plugin: did not send the list question again: ${WHERE[where]}`, { to: 'debug' })
    $.ui.toast(where === 'held' ? LIST_TOASTS.held : LIST_TOASTS.waiting)
    return
  }
  const path = offer(question)
  $.ui.log(`human-plugin: sent the list question ${WENT[path]}`, { to: 'debug' })
  $.ui.toast(path === 'walk' ? LIST_TOASTS.walk : LIST_TOASTS.asked)
  if (path === 'submit') await enter($, question.text, () => notEntered([question]))
}
