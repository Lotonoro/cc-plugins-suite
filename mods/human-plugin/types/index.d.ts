// One answer a decision offers, as an AskUserQuestion option: a button labelled `label`, with its `description`. At most one is
// `recommended`.
export type ItemOption = { label: string; description: string; recommended: boolean }

// One ask the agent has of the human. `state` is `done-pending` once the human marks it done, until the agent removes it
// or changes it in a way that asks the human something (an append, or an update that sets a title, detail, blocking, options, note or
// done label), which reopens it. `agent` is null when the main agent filed it, else the subagent's id.
// `done-waiting` is the undo window after a done press: nothing is sent yet. `done-pending` is sent, until the agent acts.
export type ItemState = 'open' | 'done-waiting' | 'done-pending'

// One turn of an item's exchange: who spoke, and the words. A human turn is the answer the human pressed or sent (done.ts derives it).
export type Turn = { speaker: 'human' | 'agent'; words: string }

export type Item = {
  id: number
  title: string
  detail: string
  blocking: boolean
  createdAt: number
  state: ItemState
  // When the done press opened the undo window; null outside it.
  pressedAt: number | null
  note: string | null
  agent: string | null
  unread: boolean
  // A `/todo answer` walk has shown the person this item's question since the agent last changed the item: the ranking puts such an item below those no walk has shown
  // (items.ts, which clears the mark on every agent change). False when the item is filed.
  posed: boolean
  // The answers a decision offers (none for a plain ask), and the one the human pressed, while its undo window runs or after.
  options: ItemOption[]
  // A yes/no question (the agent's `yesno` marker): its row offers a yes and a no in place of a check, and its answer is `yes` or
  // `no`. It has no options.
  yesno: boolean
  // The answer a press chose (an option's label, or `yes` or `no`), or the text of a reply the human typed, while its undo window runs or
  // after. `replied` says the text is the reply.
  answer: string | null
  replied: boolean
  // What a press of a plain to-do's ✓ means (`Go with sqlite`): drawn on its button as `[✓ <label>]`, and sent as the press's answer.
  // Null for a plain to-do with a bare `[✓]`, and for a yes/no or a decision, which say what a press means themselves.
  doneLabel: string | null
  // The exchange on the item, in order: each answer the human sent that the agent reopened past (archived by done.ts), and each agent
  // addition after it. A re-ask (items.ts) empties it.
  thread: Turn[]
  // The agent's additions made while the item's answer is in its undo window. They follow that answer, which joins the thread when the
  // window ends; a cancelled window gives them to the brief, or to the thread after a human turn (done.ts). A re-ask (items.ts) empties them.
  windowTurns: Turn[]
  // An update made while the item's answer is in its undo window, of the kind that reopens a sent item (items.ts): the item reopens when the
  // window ends, as it does for a window turn. It has no words, so it is no turn; a cancelled window drops it, and the update stays (done.ts).
  windowChanged: boolean
  // How many times the agent has re-asked the item: an update that changes both its title and its detail, which starts its exchange over (items.ts). 0 when the item is filed, and for
  // an item an older release stored (the normalizer, items.ts). The walk's guard reads it (done.ts), since a re-ask empties the thread the guard otherwise tells a changed item by, and it
  // is part of the item's content (sameItem, items.ts).
  reasks: number
}

// The whole list, in one value so a write checks it at once: the items, the number the next item takes, the term the agent states for
// the human (null until one is stated, '' once the agent clears it), and the stamp, the time of the list's last update in epoch milliseconds (items.ts says what is one).
// The stamp is absent, never a falsy value, while the list has never been stamped: a fresh list, an emptied one, one an older release wrote. 0 is a real stamp.
export type Store = { items: Item[]; next: number; term: string | null; stamp?: number }

// An entry of what the agent is still owed (turns.ts), kept in the state, since a reload starts the module's own variables over. Most are the done notice of an item: `id` is the item's number and `text` the notice.
export type ItemNotice = { id: number; text: string }

// An entry about no item, such as the question whether the Agent TODO list is current (todo.ts words it, deliver.ts offers it). It has no `id`, so what the human list holds never decides whether it is owed. `text` is what the
// agent is told; `pointer` the line that stands for the text once its row is in the conversation and no request has carried it (a turn's end then submits the line, not the text again); `name` a short name for the debug
// lines, which also tells entries of one kind from the rest (turns.ts, undelivered).
export type NoItemNotice = { id?: undefined; text: string; pointer: string; name: string }

export type Notice = ItemNotice | NoItemNotice

// The owed notices as the state keeps them: held for the human's next prompt, or waiting for a read point or a turn.
export type OwedNotices = { held: Notice[]; waiting: Notice[] }

// One entry of the Claude TODO list, the agent's own running list (todo.ts): a title and the state of its step. A step that is done
// leaves the list at once, so no stored entry is.
export type TodoState = 'queued' | 'in_flight'
export type TodoItem = { title: string; state: TodoState; eta: string }

// What the pane shows: a human item (its number), the Claude list (`claude-todo`), or null, which shows the first human item.
export type Selection = number | 'claude-todo' | null

declare module 'claude-code' {
  interface PluginState {
    // `todo` is null until the Claude list is first written in a session, so a rebuild can tell a list not written yet from an emptied one.
    // `todoName` is the name the agent states for that list (todo.ts): null until a call states one in a session, and the empty text once a call clears it.
    // `todoStamp` is the time of the call that last wrote that list, in epoch milliseconds (todo.ts): null until a call writes it or a rebuild fills it with a time, and again once a /clear empties it. 0 is a real stamp.
    // `reminder` counts the main agent's tool calls since the Claude list was last stored (reminder.ts).
    'human-plugin': { list: Store; selection: Selection; corrected: number[]; notices: OwedNotices; todo: TodoItem[] | null; todoName: string | null; todoStamp: number | null; reminder: number }
  }
}
