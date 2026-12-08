import { expect, test } from 'claude-code/testing'
import { displayColumns } from './columns'
import { liveStamp, printedStamp, stampChange } from './stamp'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// A local time, built as the module reads one (the local-time constructor), so every expected text holds in any time zone.
const local = (year: number, month: number, day: number, hour = 0, minute = 0): number => new Date(year, month - 1, day, hour, minute).getTime()

// The stamp most ages here are measured from: 7 December 2026, 12:00 local.
const STAMP = local(2026, 12, 7, 12, 0)
const live = (age: number): string => liveStamp(STAMP, STAMP + age)
const change = (age: number): number | null => stampChange(STAMP, STAMP + age)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

test('the live text is "just now" under a minute, whole minutes under an hour and whole hours under 48 hours, each age floored', () => {
  expect(live(0)).toBe('updated just now')
  expect(live(59 * SECOND)).toBe('updated just now')
  expect(live(MINUTE - 1)).toBe('updated just now')
  expect(live(MINUTE)).toBe('updated 1m ago')
  expect(live(2 * MINUTE - 1)).toBe('updated 1m ago')
  expect(live(59 * MINUTE + 59 * SECOND)).toBe('updated 59m ago')
  expect(live(HOUR)).toBe('updated 1h ago')
  expect(live(2 * HOUR - 1)).toBe('updated 1h ago')
  expect(live(5 * HOUR + 10 * MINUTE)).toBe('updated 5h ago')
  expect(live(47 * HOUR + 59 * MINUTE)).toBe('updated 47h ago')
  expect(live(48 * HOUR - 1)).toBe('updated 47h ago')
})

test('from 48 hours on the live text is the stamp\'s own month, day and clock time, the day without a zero and the time with one', () => {
  expect(live(48 * HOUR)).toBe('updated Dec 7 12:00')
  expect(live(5 * DAY)).toBe('updated Dec 7 12:00')
  expect(liveStamp(local(2026, 12, 5, 14, 32), local(2026, 12, 8, 9, 0))).toBe('updated Dec 5 14:32')
  expect(liveStamp(local(2026, 3, 4, 9, 5), local(2026, 3, 9))).toBe('updated Mar 4 09:05')
  expect(liveStamp(local(2026, 6, 30, 0, 0), local(2026, 7, 3))).toBe('updated Jun 30 00:00')
  expect(liveStamp(local(2026, 6, 30, 23, 59), local(2026, 7, 3))).toBe('updated Jun 30 23:59')
})

test('the dated live text names every month in English, whatever the runtime\'s locale', () => {
  for (const [k, name] of MONTHS.entries()) {
    expect(liveStamp(local(2026, k + 1, 15, 8, 7), local(2026, k + 1, 18, 8, 7)), name).toBe(`updated ${name} 15 08:07`)
  }
})

test('the dated live text adds the year after the day when the stamp\'s year is not the current one', () => {
  const past = local(2025, 12, 17, 14, 32)
  expect(liveStamp(past, local(2026, 1, 2, 9, 0))).toBe('updated Dec 17 2025 14:32')
  expect(liveStamp(past, local(2026, 12, 31))).toBe('updated Dec 17 2025 14:32')
  expect(liveStamp(past, local(2027, 5, 1))).toBe('updated Dec 17 2025 14:32')
  expect(liveStamp(past, past + 5 * DAY)).toBe('updated Dec 17 14:32')
  expect(liveStamp(past, past + 20 * DAY)).toBe('updated Dec 17 2025 14:32')
  expect(live(30 * DAY)).toBe('updated Dec 7 2026 12:00')
  // The same date a year on is not today's: the year says which.
  expect(liveStamp(local(2025, 12, 7, 12, 0), local(2026, 12, 7, 12, 0))).toBe('updated Dec 7 2025 12:00')
  // Either side of New Year the current year decides, not the age.
  expect(liveStamp(local(2026, 12, 31, 8, 0), local(2027, 1, 2, 8, 0))).toBe('updated Dec 31 2026 08:00')
  expect(liveStamp(local(2026, 12, 29, 8, 0), local(2026, 12, 31, 23, 59))).toBe('updated Dec 29 08:00')
})

test('an age below zero reads "just now": a clock that went back never draws a negative age', () => {
  expect(live(-1)).toBe('updated just now')
  expect(live(-5 * MINUTE)).toBe('updated just now')
  expect(live(-100 * HOUR)).toBe('updated just now')
})

test('the printed text is the clock time of a stamp from today, zero-padded, and the date first for any other day', () => {
  const now = local(2026, 12, 7, 15, 45)
  expect(printedStamp(local(2026, 12, 7, 9, 5), now)).toBe('updated 09:05')
  expect(printedStamp(local(2026, 12, 7, 0, 0), now)).toBe('updated 00:00')
  expect(printedStamp(local(2026, 12, 7, 15, 45), now)).toBe('updated 15:45')
  expect(printedStamp(local(2026, 12, 7, 23, 59), now)).toBe('updated 23:59')
  expect(printedStamp(local(2026, 12, 6, 23, 59), now)).toBe('updated Dec 6 23:59')
  expect(printedStamp(local(2026, 1, 3, 8, 0), now)).toBe('updated Jan 3 08:00')
  // Today is the whole date: the same month and day of another year is not it.
  expect(printedStamp(local(2025, 12, 7, 15, 45), now)).toBe('updated Dec 7 2025 15:45')
  expect(printedStamp(local(2025, 12, 31, 23, 59), local(2026, 1, 1, 0, 1))).toBe('updated Dec 31 2025 23:59')
  // A clock that went back leaves a stamp from a day that has not come: it is not from today either.
  expect(printedStamp(local(2026, 12, 8, 1, 0), now)).toBe('updated Dec 8 01:00')
})

test('the printed text is the stamp\'s own clock time whatever the age, so it does not move as time passes', () => {
  const stamp = local(2026, 12, 7, 0, 5)
  expect(printedStamp(stamp, stamp)).toBe('updated 00:05')
  expect(printedStamp(stamp, stamp + 23 * HOUR)).toBe('updated 00:05')
  expect(printedStamp(stamp, stamp + 24 * HOUR)).toBe('updated Dec 7 00:05')
})

test('the next change time is the next minute boundary under an hour, the next hour boundary up to 48 hours, then the 48-hour mark', () => {
  expect(change(0)).toBe(STAMP + MINUTE)
  expect(change(59 * SECOND)).toBe(STAMP + MINUTE)
  expect(change(MINUTE)).toBe(STAMP + 2 * MINUTE)
  expect(change(30 * MINUTE + 1)).toBe(STAMP + 31 * MINUTE)
  expect(change(59 * MINUTE + 30 * SECOND)).toBe(STAMP + HOUR)
  expect(change(HOUR)).toBe(STAMP + 2 * HOUR)
  expect(change(5 * HOUR + 10 * MINUTE)).toBe(STAMP + 6 * HOUR)
  expect(change(47 * HOUR)).toBe(STAMP + 48 * HOUR)
  expect(change(47 * HOUR + 30 * MINUTE)).toBe(STAMP + 48 * HOUR)
})

test('for a negative age the next change time is the stamp plus a minute', () => {
  expect(change(-5 * MINUTE)).toBe(STAMP + MINUTE)
  expect(change(-1)).toBe(STAMP + MINUTE)
  expect(change(-100 * HOUR)).toBe(STAMP + MINUTE)
})

test('a dated stamp from this year changes at the next local New Year, and one from a past year never changes', () => {
  expect(change(48 * HOUR)).toBe(local(2027, 1, 1))
  expect(change(3 * DAY)).toBe(local(2027, 1, 1))
  expect(stampChange(STAMP, local(2026, 12, 31, 23, 59))).toBe(local(2027, 1, 1))
  expect(stampChange(STAMP, local(2027, 1, 1))).toBeNull()
  expect(stampChange(STAMP, local(2027, 8, 1))).toBeNull()
  const past = local(2025, 12, 17, 14, 32)
  expect(stampChange(past, local(2026, 1, 2))).toBeNull()
  expect(stampChange(past, local(2025, 12, 31, 23, 59))).toBe(local(2026, 1, 1))
  expect(stampChange(past, local(2026, 6, 1))).toBeNull()
})

// Walks the change times from `from` on, up to the time `until`, and checks each: the text there differs from the text a millisecond before, and the text at the moment the
// walk was at is the text a millisecond before the change. Returns the change times, which the caller counts.
const walk = (stamp: number, from: number, until: number): number[] => {
  const changes: number[] = []
  for (let now = from; now < until; ) {
    const next = stampChange(stamp, now)
    if (next === null) break
    expect(next, `after ${now - stamp}`).toBeGreaterThan(now)
    expect(liveStamp(stamp, next - 1), `just before ${next - stamp}`).toBe(liveStamp(stamp, now))
    expect(liveStamp(stamp, next), `at ${next - stamp}`).not.toBe(liveStamp(stamp, next - 1))
    changes.push(next)
    now = next
  }
  return changes
}

test('a stamp on screen from its start changes 107 times in its first 48 hours: each minute of the first hour, each hour to the 48th, and the 48th', () => {
  const changes = walk(STAMP, STAMP, STAMP + 48 * HOUR)
  expect(changes).toHaveLength(107)
  expect(changes[0]).toBe(STAMP + MINUTE)
  expect(changes[58]).toBe(STAMP + 59 * MINUTE)
  expect(changes[59]).toBe(STAMP + HOUR)
  expect(changes[60]).toBe(STAMP + 2 * HOUR)
  expect(changes[105]).toBe(STAMP + 47 * HOUR)
  expect(changes[106]).toBe(STAMP + 48 * HOUR)
})

test('at every moment the live text changes at the next change time and at no moment before it, from a clock that went back to past the 48th hour', () => {
  for (let age = -3 * MINUTE; age <= 49 * HOUR; age += 29 * SECOND + 3) {
    const now = STAMP + age
    const next = stampChange(STAMP, now) as number
    expect(next, `at ${age}`).toBeGreaterThan(now)
    expect(liveStamp(STAMP, next - 1), `just before the change after ${age}`).toBe(liveStamp(STAMP, now))
    expect(liveStamp(STAMP, next), `at the change after ${age}`).not.toBe(liveStamp(STAMP, next - 1))
  }
})

test('either side of a local New Year the text changes exactly once for a stamp of the old year and never again, whatever the moment looked at', () => {
  const stamp = local(2026, 12, 20, 10, 0)
  const newYear = local(2027, 1, 1)
  const dated = stamp + 48 * HOUR
  const changes = walk(stamp, dated, local(2027, 1, 5))
  expect(changes).toEqual([newYear])
  expect(liveStamp(stamp, newYear - 1)).toBe('updated Dec 20 10:00')
  expect(liveStamp(stamp, newYear)).toBe('updated Dec 20 2026 10:00')
  for (let now = dated; now < local(2027, 1, 5); now += 37 * MINUTE) {
    const next = stampChange(stamp, now)
    expect(next, `${now}`).toBe(now < newYear ? newYear : null)
  }
})

test('whatever month the stamp is from, its text changes at the 48th hour and at the next local New Year, and at no other time from the 47th hour on', () => {
  for (let month = 1; month <= 12; month++) {
    const stamp = local(2026, month, 3, 1, 30)
    const changes = walk(stamp, stamp + 47 * HOUR, stamp + 400 * DAY)
    expect(changes[0], `${month}`).toBe(stamp + 48 * HOUR)
    expect(changes.slice(1), `${month}`).toEqual([local(2027, 1, 1)])
  }
})

test('the widest live text is 25 columns, within the 31 of the Agent TODO column at its floor of 32', () => {
  let widest = 0
  for (let month = 1; month <= 12; month++) {
    for (const day of [1, 9, 10, 28]) {
      const stamp = local(2025, month, day, 23, 59)
      for (const now of [stamp, stamp + 5 * MINUTE, stamp + 5 * HOUR, local(2025, 12, 31), local(2026, 6, 1)]) {
        const text = liveStamp(stamp, now)
        expect(displayColumns(text), text).toBeLessThanOrEqual(31)
        widest = Math.max(widest, displayColumns(text))
      }
    }
  }
  expect(widest).toBe(25)
  expect(liveStamp(local(2025, 12, 17, 14, 32), local(2026, 1, 2))).toBe('updated Dec 17 2025 14:32')
  expect(displayColumns('updated Dec 17 2025 14:32')).toBe(25)
})
