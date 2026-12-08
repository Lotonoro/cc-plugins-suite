import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { askRefresh, cancelRefresh } from './refresh'
import { stampChange } from './stamp'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// A time on the local calendar, as the stamp's own tests build theirs, so these hold in any time zone.
const local = (year: number, month: number, day: number, hour = 0, minute = 0): number => new Date(year, month - 1, day, hour, minute).getTime()

// One timer the mod armed: the wait it asked for, the time the clock read then, and whether it ran or was cancelled.
type Timer = { ms: number; dueAt: number; fn: () => unknown; cancelled: boolean; fired: boolean }

// A `$` over a clock the test moves and timers the test runs, as the host would, in the order they come due. `invalidated` is the clock time of each redraw the mod asked for, `logs` the log
// lines, and `touched` every use of the state, which a refresh makes none of. `redraw` is what a redraw does: the band is drawn again, which asks again for the stamp it draws.
const seat = () => {
  const clock = { now: 0 }
  const timers: Timer[] = []
  const invalidated: number[] = []
  const logs: string[] = []
  const touched: string[] = []
  const redraw: { draw: () => void } = { draw: () => {} }
  const refused = (what: string) => async () => {
    touched.push(what)
    throw new Error(`the refresh used the state: ${what}`)
  }
  const $ = {
    clock: {
      now: async () => clock.now,
      after: (ms: number, fn: () => unknown) => {
        const timer: Timer = { ms, dueAt: clock.now + ms, fn, cancelled: false, fired: false }
        timers.push(timer)
        return { cancel: () => void (timer.cancelled = true) }
      },
    },
    state: { get: refused('get'), set: refused('set') },
    ui: {
      invalidate: (event: string) => {
        invalidated.push(clock.now)
        expect(event).toBe('ui.render')
        redraw.draw()
      },
      log: (text: string) => void logs.push(text),
    },
  }
  const pending = (): Timer[] => timers.filter(timer => !timer.cancelled && !timer.fired)
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
  // The clock runs to `limit`, each pending timer firing at the time it is due, the earliest first, and what a fire starts running before the next.
  const runTo = async (limit: number): Promise<void> => {
    for (;;) {
      const next = pending().sort((a, b) => a.dueAt - b.dueAt)[0]
      if (next === undefined || next.dueAt > limit) break
      clock.now = Math.max(clock.now, next.dueAt)
      next.fired = true
      await next.fn()
      await settle()
    }
    clock.now = Math.max(clock.now, limit)
  }
  return { $: $ as unknown as EngineInterface, clock, timers, pending, invalidated, logs, touched, redraw, runTo, settle }
}

test('an ask arms one timer for the wait to its due time, counted from the time its draw read, and the fire at that time redraws once', async () => {
  cancelRefresh()
  const s = seat()
  s.clock.now = 5000
  askRefresh(s.$, 65_000, 5000)
  expect(s.pending().map(timer => timer.ms)).toEqual([60_000])
  await s.runTo(64_999)
  expect(s.invalidated).toEqual([])
  await s.runTo(65_000)
  expect(s.invalidated).toEqual([65_000])
  expect(s.pending()).toEqual([])
})

test('a wait is never under a millisecond: a due time already past, or the draw\'s own time, arms 1 ms, and its fire redraws once', async () => {
  for (const due of [500, 1000, 1001]) {
    cancelRefresh()
    const s = seat()
    s.clock.now = 1000
    askRefresh(s.$, due, 1000)
    expect(s.pending().map(timer => timer.ms), String(due)).toEqual([1])
    await s.runTo(1002)
    expect(s.invalidated, String(due)).toEqual([1001])
    expect(s.pending(), String(due)).toEqual([])
  }
})

test('a wait over a day is armed a day at a time: each fire before the due time redraws nothing and arms the remainder, and the one at the due time redraws once', async () => {
  for (const days of [200, 200.5, 1, 1.0000001]) {
    cancelRefresh()
    const s = seat()
    const due = Math.round(days * DAY)
    askRefresh(s.$, due, 0)
    await s.runTo(due - 1)
    expect(s.invalidated, `${days} days, before the due time`).toEqual([])
    await s.runTo(due)
    expect(s.invalidated, `${days} days`).toEqual([due])
    expect(s.pending(), `${days} days`).toEqual([])
    // Every timer was armed for a day at most and for at least a millisecond, and the early fires armed no more than they had to: a day each but the last.
    expect(s.timers.every(timer => timer.ms >= 1 && timer.ms <= DAY), `${days} days`).toBe(true)
    expect(s.timers).toHaveLength(Math.ceil(due / DAY))
  }
})

test('a timer that fires before its due time redraws nothing and arms one for the remainder', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 60_000, 0)
  const [first] = s.pending() as [Timer]
  // The host fires it early.
  s.clock.now = 59_000
  first.fired = true
  await first.fn()
  await s.settle()
  expect(s.invalidated).toEqual([])
  expect(s.pending().map(timer => timer.ms)).toEqual([1000])
  await s.runTo(60_000)
  expect(s.invalidated).toEqual([60_000])
})

test('an ask earlier than the pending due time replaces its timer, so one is pending at a time; a later or equal ask arms nothing', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 120_000, 0)
  const [late] = s.pending() as [Timer]
  askRefresh(s.$, 60_000, 0)
  expect(late.cancelled).toBe(true)
  expect(s.pending().map(timer => timer.ms)).toEqual([60_000])
  askRefresh(s.$, 90_000, 0)
  askRefresh(s.$, 60_000, 0)
  expect(s.timers).toHaveLength(2)
  expect(s.pending()).toHaveLength(1)
  // The replaced timer's callback, raced past its cancel, redraws nothing and arms nothing.
  await late.fn()
  await s.settle()
  expect(s.invalidated).toEqual([])
  expect(s.timers).toHaveLength(2)
  await s.runTo(60_000)
  expect(s.invalidated).toEqual([60_000])
  await s.runTo(DAY)
  expect(s.invalidated).toEqual([60_000])
})

test('with no draw asking again after its fire, the fire is the last redraw: no timer is armed', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 60_000, 0)
  await s.runTo(60_000)
  expect(s.invalidated).toEqual([60_000])
  expect(s.pending()).toEqual([])
  const armed = s.timers.length
  await s.runTo(400 * DAY)
  expect(s.timers).toHaveLength(armed)
  expect(s.invalidated).toEqual([60_000])
})

test('a clock whose after throws is logged, never thrown, and leaves no timer pending: the next ask arms one', async () => {
  cancelRefresh()
  const s = seat()
  const clock = (s.$ as unknown as { clock: { after: (ms: number, fn: () => unknown) => unknown } }).clock
  const after = clock.after
  clock.after = () => {
    throw new Error('no timers here')
  }
  expect(() => askRefresh(s.$, 60_000, 0)).not.toThrow()
  expect(s.logs).toHaveLength(1)
  expect(s.logs[0]).toContain('no timers here')
  expect(s.pending()).toEqual([])
  clock.after = after
  askRefresh(s.$, 60_000, 0)
  expect(s.pending().map(timer => timer.ms)).toEqual([60_000])
})

test('an earlier ask whose timer cannot be armed is logged and leaves the pending timer in place, so its fire still redraws', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 120_000, 0)
  const [late] = s.pending() as [Timer]
  const clock = (s.$ as unknown as { clock: { after: (ms: number, fn: () => unknown) => unknown } }).clock
  clock.after = () => {
    throw new Error('no timers here')
  }
  expect(() => askRefresh(s.$, 60_000, 0)).not.toThrow()
  expect(s.logs).toHaveLength(1)
  expect(s.logs[0]).toContain('no timers here')
  expect(late.cancelled).toBe(false)
  expect(s.pending()).toEqual([late])
  await s.runTo(120_000)
  expect(s.invalidated).toEqual([120_000])
})

test('a fire whose clock read fails is logged, forgets its timer, and the next ask arms one', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 60_000, 0)
  const clock = (s.$ as unknown as { clock: { now: () => Promise<number> } }).clock
  const now = clock.now
  clock.now = async () => {
    throw new Error('no clock here')
  }
  await s.runTo(60_000)
  expect(s.invalidated).toEqual([])
  expect(s.logs).toHaveLength(1)
  expect(s.logs[0]).toContain('no clock here')
  expect(s.pending()).toEqual([])
  clock.now = now
  askRefresh(s.$, 120_000, 60_000)
  expect(s.pending().map(timer => timer.ms)).toEqual([60_000])
})

test('a session\'s end cancels the pending timer, and a fire that raced the cancel redraws nothing and arms nothing', async () => {
  cancelRefresh()
  const s = seat()
  askRefresh(s.$, 60_000, 0)
  const [timer] = s.pending() as [Timer]
  cancelRefresh()
  expect(timer.cancelled).toBe(true)
  await timer.fn()
  await s.settle()
  expect(s.invalidated).toEqual([])
  expect(s.timers).toHaveLength(1)
  // With nothing pending, a cancel is no error, and the next ask arms afresh.
  cancelRefresh()
  askRefresh(s.$, 60_000, 0)
  expect(s.pending().map(next => next.ms)).toEqual([60_000])
})

test('the refresh uses no state, and writes none: a whole run of asks, early fires and redraws leaves the state unread and unwritten', async () => {
  cancelRefresh()
  const s = seat()
  const stamp = local(2026, 12, 7, 12)
  s.clock.now = stamp
  s.redraw.draw = () => {
    const due = stampChange(stamp, s.clock.now)
    if (due !== null) askRefresh(s.$, due, s.clock.now)
  }
  s.redraw.draw()
  await s.runTo(stamp + 3 * HOUR)
  expect(s.invalidated.length).toBeGreaterThan(60)
  expect(s.touched).toEqual([])
})

test('the redraws of a stamp drawn again at each of them are at T+60 s, T+120 s, ... T+60 m, T+2 h, ... T+48 h, 107 in all, and then none until New Year, and one then', async () => {
  cancelRefresh()
  const s = seat()
  const stamp = local(2026, 12, 7, 12)
  s.clock.now = stamp
  s.redraw.draw = () => {
    const due = stampChange(stamp, s.clock.now)
    if (due !== null) askRefresh(s.$, due, s.clock.now)
  }
  s.redraw.draw()
  const wanted = [...Array.from({ length: 60 }, (_, k) => stamp + (k + 1) * MINUTE), ...Array.from({ length: 47 }, (_, k) => stamp + (k + 2) * HOUR)]
  await s.runTo(stamp + 48 * HOUR)
  expect(s.invalidated).toHaveLength(107)
  expect(s.invalidated).toEqual(wanted)
  // Past 48 hours the text is dated and changes at New Year: until then a timer fires a day at most, redrawing nothing.
  const newYear = local(2027, 1, 1)
  const before = s.timers.length
  await s.runTo(newYear - 1)
  expect(s.invalidated).toHaveLength(107)
  expect(s.timers.length - before).toBeGreaterThan(20)
  expect(s.timers.slice(before).every(timer => timer.ms >= 1 && timer.ms <= DAY)).toBe(true)
  await s.runTo(newYear)
  expect(s.invalidated).toHaveLength(108)
  expect(s.invalidated.at(-1)).toBe(newYear)
  // The text now carries the year and changes no more.
  await s.runTo(newYear + 800 * DAY)
  expect(s.invalidated).toHaveLength(108)
  expect(s.pending()).toEqual([])
})

test('a dated stamp drawn 200 days before New Year arms a timer of a day at most, and every fire with the text unchanged redraws nothing and arms another of a day at most; the fire at New Year redraws once', async () => {
  cancelRefresh()
  const s = seat()
  const newYear = local(2027, 1, 1)
  const now = newYear - 200 * DAY
  const stamp = now - 5 * DAY
  s.clock.now = now
  s.redraw.draw = () => {
    const due = stampChange(stamp, s.clock.now)
    if (due !== null) askRefresh(s.$, due, s.clock.now)
  }
  expect(stampChange(stamp, now)).toBe(newYear)
  s.redraw.draw()
  expect(s.pending().map(timer => timer.ms)).toEqual([DAY])
  await s.runTo(newYear - 1)
  expect(s.invalidated).toEqual([])
  expect(s.timers.length).toBeGreaterThanOrEqual(200)
  expect(s.timers.every(timer => timer.ms > 1 && timer.ms <= DAY)).toBe(true)
  await s.runTo(newYear)
  expect(s.invalidated).toEqual([newYear])
})
