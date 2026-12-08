// A list's stamp is the time of its last update, in epoch milliseconds. This module is the one place that turns a stamp into text, and it gives three things from the stamp and the time
// now: the live text the band draws, an age while the stamp is fresh, so a glance says how stale the list is; the printed text a command prints, a clock time, which a printout keeps true
// once it is on screen; and the time at which the live text next differs, which the refresh (refresh.ts) redraws at. The refresh never knows the tiers, so a change of format is a change here.
const MINUTE = 60_000
const HOUR = 60 * MINUTE
// The live text is an age under this, and the stamp's own date and time from it on: the 48 hours is the user's decision.
const DATED_FROM = 48 * HOUR

const PREFIX = 'updated '
// The months' names, a fixed English table: toLocaleString and Intl depend on the runtime's locale and data, so a text read through them could change width under the layout.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const pad = (n: number): string => String(n).padStart(2, '0')
// A time as the local clock reads it, zero-padded: `14:32`.
const clockOf = (at: Date): string => `${pad(at.getHours())}:${pad(at.getMinutes())}`

// The stamp's date and clock time, in local time: `Dec 5 14:32`, with the year after the day (`Dec 5 2025 14:32`) when the stamp's year is not the year of `now`, so a date from a past
// year is not read as a recent one.
const dated = (stamp: number, now: number): string => {
  const at = new Date(stamp)
  const year = at.getFullYear() === new Date(now).getFullYear() ? '' : ` ${at.getFullYear()}`
  return `${MONTHS[at.getMonth()]} ${at.getDate()}${year} ${clockOf(at)}`
}

// The live text: `updated just now` under a minute of age (an age below zero, a clock that went back, included), `updated 3m ago` under an hour, `updated 5h ago` under 48 hours, each age
// floored, and from 48 hours on the dated form, `updated Dec 5 14:32`. The widest it gets is `updated Dec 17 2025 14:32`, 25 columns.
export const liveStamp = (stamp: number, now: number): string => {
  const age = now - stamp
  if (age < MINUTE) return `${PREFIX}just now`
  if (age < HOUR) return `${PREFIX}${Math.floor(age / MINUTE)}m ago`
  if (age < DATED_FROM) return `${PREFIX}${Math.floor(age / HOUR)}h ago`
  return `${PREFIX}${dated(stamp, now)}`
}

// The printed text: `updated 14:32` when the stamp's local date is today's, else the dated form of the live text, the year included by the same rule. It names the stamp's own time and not
// its age, so it is as true on screen as when it was printed.
export const printedStamp = (stamp: number, now: number): string => {
  const at = new Date(stamp)
  const today = new Date(now)
  const isToday = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate()
  return `${PREFIX}${isToday ? clockOf(at) : dated(stamp, now)}`
}

// The time at which the live text would next differ from the one `now` gives, in epoch milliseconds: the next minute boundary of the stamp under an hour, the next hour boundary under 48
// hours, the 48th hour. A dated stamp from the current year changes at the next local New Year, when the year joins the text, and one from another year does not change again: null. A
// negative age changes at the stamp plus a minute. Always after `now`.
export const stampChange = (stamp: number, now: number): number | null => {
  const age = now - stamp
  if (age < MINUTE) return stamp + MINUTE
  if (age < HOUR) return stamp + (Math.floor(age / MINUTE) + 1) * MINUTE
  if (age < DATED_FROM) return stamp + (Math.floor(age / HOUR) + 1) * HOUR
  const year = new Date(now).getFullYear()
  return new Date(stamp).getFullYear() === year ? new Date(year + 1, 0, 1).getTime() : null
}
