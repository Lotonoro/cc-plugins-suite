import type { EngineInterface } from 'claude-code'
import { inBackground } from './shared'

// The redraw of a stamp whose text changes. A draw that drew a stamp asks for the band to be drawn again at that stamp's next change (stamp.ts, `stampChange`), passing the time it read, and
// this module keeps one timer for every such ask: the engine holds no timer of its own for text that only ages. A draw that stops drawing a stamp simply stops asking, so the module keeps no
// record of who asked and nothing has to clear an ask but the session's end. It writes no state and touches neither list: a fire is a redraw, not an update.
const DAY = 86_400_000

// The one timer pending and the time it waits for, in epoch milliseconds. A timer that fires early or that the cap of a day cut short is armed again for the rest; the redraw is asked only
// at the due time.
type Pending = { due: number; timer: { cancel: () => void } }
let pending: Pending | null = null

// The wait to `due` from `now`, the time the draw read: never under a millisecond, which a due time already past or a clock set back would make, and never over a day. A dated stamp's next change
// is at most the next New Year, longer than the host's timer is known to hold, so the wait is taken a day at a time and each fire before the due time asks for nothing.
const waitTo = (due: number, now: number): number => Math.min(DAY, Math.max(1, due - now))

// A timer for `due`; it takes no place in `pending`, which its caller gives it.
function arm($: EngineInterface, due: number, now: number): Pending {
  const self: Pending = { due, timer: $.clock.after(waitTo(due, now), () => inBackground($, fire($, self))) }
  return self
}

// The timer's fire. One that is no longer the pending one (replaced, or cancelled by the session's end) does nothing. At the due time the redraw is asked, once, after the timer is forgotten, so
// the draw it starts asks afresh; before it, the rest of the wait is armed and nothing is drawn. A failure forgets the timer, so the next ask arms one, and is logged.
async function fire($: EngineInterface, self: Pending): Promise<void> {
  if (pending !== self) return
  try {
    const now = await $.clock.now()
    if (pending !== self) return
    if (now < self.due) {
      pending = arm($, self.due, now)
      return
    }
    pending = null
    $.ui.invalidate('ui.render')
  } catch (err) {
    if (pending === self) pending = null
    $.ui.log(`human-plugin: the stamp's redraw failed: ${String(err)}`)
  }
}

// A draw's ask: the band is to be drawn again at `due`. A pending timer that waits for the same time or an earlier one stands, since its redraw asks again; an earlier ask replaces it, the new
// timer armed before the old one is cancelled, so a clock that cannot arm one leaves the old one in place. A failed ask is logged and never thrown: a draw that threw would be replaced by the engine's.
export function askRefresh($: EngineInterface, due: number, now: number): void {
  if (pending !== null && pending.due <= due) return
  try {
    const old = pending
    pending = arm($, due, now)
    old?.timer.cancel()
  } catch (err) {
    $.ui.log(`human-plugin: the stamp's redraw was not asked for: ${String(err)}`)
  }
}

// A session's end stops the timer, so none is left to draw a band for the conversation that ended. A fire that raced the cancel finds itself no longer pending.
export const cancelRefresh = (): void => {
  const old = pending
  pending = null
  old?.timer.cancel()
}
