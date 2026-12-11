import type { EngineInterface } from 'claude-code'
import type { Item, Store } from '../types'
import { COMMAND } from './commands'
import { send } from './deliver'
import { answerOf, answerShown, expire, isNumbered, press, reply, sendNow, undo, type AnswerOutcome, type Form, type GuardedOutcome, type SendNow } from './done'
import { followSent } from './pane'
import { pushBlocking } from './push'
import { inBackground, readList, updateList } from './shared'
import { ringKey, type Site } from './ui'

// The tick's period, which a walk's release (walk.ts) waits after the walk's end too.
export const TICK_MS = 1000

// The one-second tick: it redraws the undo countdowns and ends each window whose time has run out. It runs only while some item waits in its
// window, so a window ends on the first tick at or after its time. Every write that leaves a window waiting starts it (keepTicker); only a
// tick stops it, and not when a window was asked for since the tick began (`asked`): a write's answer may come after a later write's, so
// the list a write returns can be older than another window, and stopping on it would leave that window unended.
let ticker: { cancel: () => void } | null = null
let asked = 0

// A session's end stops the tick, so no tick is left to redraw the band.
export const stopTicker = (): void => {
  ticker?.cancel()
  ticker = null
}

const waits = (store: Store): boolean => store.items.some(it => it.state === 'done-waiting')

function keepTicker($: EngineInterface, store: Store, windowMs: number): void {
  if (!waits(store)) return
  asked++
  if (ticker === null) ticker = $.clock.every(TICK_MS, () => inBackground($, tick($, windowMs)))
}

// One tick: each window whose time has run out ends (expireWindow, token-checked, so an item is sent once even when two ticks see it overdue),
// and the countdowns are redrawn. The ticker stops when the list as the tick last saw it has no window left and none was asked for since.
async function tick($: EngineInterface, windowMs: number): Promise<void> {
  const since = asked
  const now = await $.clock.now()
  let store = await readList($)
  for (const it of store.items) {
    if (it.state !== 'done-waiting' || it.pressedAt === null || it.pressedAt + windowMs > now) continue
    store = await expireWindow($, it.id, it.pressedAt, windowMs)
  }
  if (!waits(store) && asked === since) stopTicker()
  $.ui.invalidate('ui.render')
}

// The state of the item a number names, as the debug line and the zero window read it: 'missing' when no item carries the number.
const stateNamed = (store: Store, digits: string): Item['state'] | 'missing' => store.items.find(it => isNumbered(it, digits))?.state ?? 'missing'

// The one write a press or a command makes on the list, and the undo window it leaves, which the ticker ends once its time has run out. `digits`
// names the item as `/todo <n>` does (a press passes its id). The write's time is the clock's less `back`: a press counts from when it was made,
// a command from one window earlier, so its window is due at once and the first tick ends it. A zero window that a press opens ends inside the
// write (`endsAtOnce`); a command's never does, since its notice is the ticker's to send. Each write leaves a debug line with its time and the
// state change it made. A write whose outcome says the session's end refused it (`lostSession`) leaves no window to wait for, so it starts no ticker and
// touches nothing after that line. `after` is the write's own last step, run once the ticker is kept for the windows that still wait: the notice of a window a press ended, the ring a press or an undo
// places. What fails after the write, `after` included, is logged, and the write stands.
async function openWindow<T>(
  $: EngineInterface,
  windowMs: number,
  digits: string,
  { source, back, endsAtOnce, lostSession, after }: { source: string; back: number; endsAtOnce: boolean; lostSession?: (outcome: T) => boolean; after?: (outcome: T) => Promise<void> },
  change: (store: Store, token: number) => { store: Store; outcome: T },
): Promise<T> {
  const token = (await $.clock.now()) - back
  const moved: { from: string; to: string; outcome?: T } = { from: 'missing', to: 'missing' }
  const written = await updateList($, store => {
    const next = change(store, token)
    moved.from = stateNamed(store, digits)
    moved.to = stateNamed(next.store, digits)
    moved.outcome = next.outcome
    return next.store
  })
  const outcome = moved.outcome as T
  try {
    $.ui.log(`human-plugin: ${source} #${digits} at ${token}: ${moved.from} -> ${moved.to}`, { to: 'debug' })
    if (lostSession?.(outcome) === true) return outcome
    if (endsAtOnce && moved.from === 'open' && moved.to === 'done-waiting' && windowMs === 0) {
      // A zero window has no time to wait for, so it ends now rather than at the next tick. A press names its item by its id, so digits is the id.
      await expireWindow($, Number(digits), token, windowMs)
    } else {
      keepTicker($, written, windowMs)
    }
    await after?.(outcome)
  } catch (err) {
    $.ui.log(`human-plugin: ${source} #${digits} was written; a step after the write failed: ${String(err)}`)
  }
  return outcome
}

// The last step of a done press or a reply, where a window is running: puts the ring where the press leaves the draw it came from (ringKey). Where that draw is not armed (`squeezed`: the band's row is at
// the third rung; or the window is changed, or, in the band, it was replied to), the key the press was made on is drawn no more, and the ring goes to the undo button. Where it is armed, the pressed
// button keeps that key: the band keeps its ring by key across the redraw, so none is placed, and the pane puts the ring on that key, or on a reply's send now. The call runs in the write's step, before
// the engine redraws, and resolves its key against the drawing then current, or the next one if it brings the key; the pane keeps the ring by its place in the focus order across the redraw, so it holds
// there because the armed drawing keeps every control at the place it had (ui.ts). A zero window leaves no button to put it on. The draw is judged from the item as the write left it, so a press that
// finds a window already running judges that.
function placeAfterPress($: EngineInterface, windowMs: number, seat: Seat, squeezed = false): (stood: Item | undefined) => Promise<void> {
  return async stood => {
    const key = windowMs > 0 && stood?.state === 'done-waiting' ? ringKey(stood, seat.site, 'press', squeezed) : null
    if (key !== null) await placeRing($, seat.id, key)
  }
}

// A done press on an open item opens its undo window; on any other item it changes nothing, and the undo (pressUndo) is what cancels a window. Its last step places the ring (placeAfterPress).
export async function pressDone($: EngineInterface, id: number, answer: string | null, windowMs: number, seat: Seat, squeezed: boolean): Promise<void> {
  await openWindow<Item | undefined>(
    $,
    windowMs,
    String(id),
    { source: 'done press', back: 0, endsAtOnce: true, after: placeAfterPress($, windowMs, seat, squeezed) },
    (store, token) => {
      const next = press(store, id, token, answer)
      return { store: next, outcome: next.items.find(it => it.id === id) }
    },
  )
}

// A reply typed in the pane: the same window as a done press with the text as its answer, and the same last step, in the site whose field the reply was typed in (`seat`): the ring goes to the
// reply's send now button.
export async function pressReply($: EngineInterface, id: number, text: string, windowMs: number, seat: Seat): Promise<void> {
  await openWindow<Item | undefined>(
    $,
    windowMs,
    String(id),
    { source: 'reply', back: 0, endsAtOnce: true, after: placeAfterPress($, windowMs, seat) },
    (store, token) => {
      const next = reply(store, id, token, text)
      return { store: next, outcome: next.items.find(it => it.id === id) }
    },
  )
}

// What a send-now press found, for the steps after its write: the item's state and press time as the write saw them, the time of the press, and what the write did.
type SendNowRun = { result: SendNow; state: Item['state'] | 'missing'; pressedAt: number | null; at: number }

// A second press of an armed button: it ends the item's unchanged window at once (done.ts: sendNow), with the window's own token, so the item is sent, the pane follows and the notice goes out as
// at the window's end, and the tick that later finds that press sent sends nothing. A press the guard or a change refuses writes nothing and leaves one debug line with the item's state and the
// time since its press. No ring is placed: the ring stays on the button that was pressed.
export async function pressSendNow($: EngineInterface, id: number, windowMs: number): Promise<void> {
  await openWindow<SendNowRun>(
    $,
    windowMs,
    String(id),
    {
      source: 'send now',
      back: 0,
      endsAtOnce: false,
      after: async ({ result, state, pressedAt, at }) => {
        if (result.kind === 'refused') {
          $.ui.log(`human-plugin: send now #${id} refused: ${state}${pressedAt === null ? '' : `, ${at - pressedAt} ms after its press`}`, { to: 'debug' })
          return
        }
        await noticeSent($, result.sent, result.token)
      },
    },
    (store, at) => {
      const stood = store.items.find(it => it.id === id)
      const result = sendNow(store, id, at)
      return { store: result.store, outcome: { result, state: stood?.state ?? 'missing', pressedAt: stood?.pressedAt ?? null, at } }
    },
  )
}

// The undo button of a running window: it cancels it (done.ts: undo), which no other write does, and then, last of the steps after the write, puts the ring on the control the answer came from,
// in the site the button was pressed in (`seat`): the item is open again, and the ring on the undo button has lost its element. An undo that finds no window running (it ended, or was undone, since
// the button was drawn) changes nothing and places no ring.
export async function pressUndo($: EngineInterface, id: number, windowMs: number, seat: Seat): Promise<void> {
  await openWindow<Item | undefined>(
    $,
    windowMs,
    String(id),
    {
      source: 'undo',
      back: 0,
      endsAtOnce: false,
      after: async stood => {
        const key = stood?.state === 'done-waiting' ? ringKey(stood, seat.site, 'undo') : null
        if (key !== null) await placeRing($, seat.id, key)
      },
    },
    store => ({ store: undo(store, id), outcome: store.items.find(it => it.id === id) }),
  )
}

// Where a press was made: the mod's own draw it came from (`site`, which decides the key the ring is put on), and the id the engine knows that draw's site by (`id`, which $.ui.focus is given): the
// band's is the one its draw hook was handed, the pane's is its own (pane.ts).
export type Seat = { site: Site; id: string }

// The ring-placement step: puts the focus ring of the site `id` on the control `key`, and logs a denial (the site is not holding the keys, as when the prompt does) at debug. It runs after a write's
// other steps, inside its catch (openWindow), so a call that is rejected or slow holds back nothing the write did.
export async function placeRing($: EngineInterface, id: string, key: string): Promise<void> {
  const { deny } = await $.ui.focus({ requestId: id, key })
  if (deny !== undefined) $.ui.log(`human-plugin: focus on ${key} in ${id} denied: ${deny}`, { to: 'debug' })
}

// A `/todo <n> <form>`: the resolver's write (answerOf), and the undo window an applied form leaves. The window counts from one window back, so the
// first tick after the write ends it; the notice is sent from the ticker's callback, never from the command's hook.
export function pressAnswer($: EngineInterface, digits: string, form: Form, windowMs: number): Promise<AnswerOutcome> {
  return openWindow($, windowMs, digits, { source: `/${COMMAND}`, back: windowMs, endsAtOnce: false }, (store, token) => answerOf(store, digits, form, token))
}

// A walk's answer to the item it showed: the guarded write (answerShown), and the undo window an applied one leaves, which is `pressAnswer`'s: it counts from
// one window back, so the first tick after the write ends it and sends the notice. A walk's write carries its own source in the debug line, named for the input that made
// it, a dialog's answer, as a done press's and a reply's are: it names no command, whichever command started the walk. `owns` is the walk's test that it still owns its
// session, which the guard calls inside the list update; a write the guard refused for that starts no ticker.
export function pressShown($: EngineInterface, shown: Item, form: Form, windowMs: number, owns: () => boolean): Promise<GuardedOutcome> {
  return openWindow(
    $,
    windowMs,
    String(shown.id),
    { source: 'dialog answer', back: windowMs, endsAtOnce: false, lostSession: (outcome: GuardedOutcome) => outcome.kind === 'session' },
    (store, token) => answerShown(store, shown, form, token, owns),
  )
}

// An item whose window has ended and was sent, as its end leaves it, whether the tick ended it or a send-now press did: the pane follows it, and its notice goes out, named for the press `token`
// whose window it was.
async function noticeSent($: EngineInterface, sent: Item, token: number): Promise<void> {
  await followSent($, sent.id)
  await send($, sent, token)
}

// The window of press `token` has passed: sends the item, unless the press was cancelled or already sent. An item the window's end reopens is
// pushed when it is blocking, as a filing is; the push runs in the background, so it holds back neither the send nor the next window. Returns
// the list its write left.
async function expireWindow($: EngineInterface, id: number, token: number, windowMs: number): Promise<Store> {
  const expired: { sent: Item | null; reopened: boolean } = { sent: null, reopened: false }
  const store = await updateList($, before => {
    const result = expire(before, id, token)
    expired.sent = result.sent
    expired.reopened = result.reopened
    return result.store
  })
  const written = store.items.find(it => it.id === id)
  if (expired.reopened && written?.blocking) pushBlocking($, written)
  keepTicker($, store, windowMs)
  const sent = expired.sent
  if (sent === null) {
    $.ui.log(`human-plugin: the window of press ${token} on #${id} ended with nothing sent`, { to: 'debug' })
    return store
  }
  await noticeSent($, sent, token)
  return store
}

// A reload runs session.start again, and the ticker its old module started is cancelled: the ticker starts again for the windows still
// waiting, and the first tick ends each one whose time has run out.
export async function rearmWindows($: EngineInterface, windowMs: number): Promise<void> {
  keepTicker($, await readList($), windowMs)
}
