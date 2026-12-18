// The command's decisions, pure: its name, what its arguments mean, the forms printed for it, and the list a call that names no command
// answers with. register.ts holds the registration and runs the action a request names; nothing here reads the engine. The `status`
// answer is the sections sections.ts lays out, opened on the main screen by the fullscreen one; the list is laid out here, at the same width.
import type { Mode } from './keepalive'
import { spanOf, WRAP, wrapLine } from './sections'

// The command's name: the registration and the matcher use it, and every form printed for the command starts with it.
export const COMMAND = 'cachier'

// What every keepalive form starts with.
export const KEEPALIVE_COMMAND = `/${COMMAND} keepalive`

export type Request =
  | { kind: 'status' }
  | { kind: 'off' }
  | { kind: 'on'; leadMs: number; count: number | null }
  | { kind: 'default'; mode: Mode }
  | { kind: 'list' }

const SECONDS = /^\d+(\.\d+)?$/
const WHOLE = /^\d+$/

// The keepalive arguments, after the word `keepalive`: `off` turns it off, `on <lead seconds> [count]` turns it on, and `default on|off|auto`
// sets the mode new sessions start in. The lead is required; the count pins the refreshes, and without it each run sends the count learned
// from your pauses, else the break-even count.
const keepaliveRequest = (parts: string[]): Request => {
  if (parts.length === 1 && parts[0] === 'off') return { kind: 'off' }
  if (parts.length === 2 && parts[0] === 'default' && (parts[1] === 'on' || parts[1] === 'off' || parts[1] === 'auto')) return { kind: 'default', mode: parts[1] }
  if ((parts.length === 2 || parts.length === 3) && parts[0] === 'on') {
    const [, lead = '', count] = parts
    const pinned = count === undefined || (WHOLE.test(count) && Number(count) > 0)
    if (SECONDS.test(lead) && Number(lead) > 0 && pinned) {
      return { kind: 'on', leadMs: Number(lead) * 1000, count: count === undefined ? null : Number(count) }
    }
  }
  return { kind: 'list' }
}

// The command's arguments: `status` shows the status, `keepalive ...` is a keepalive request, and any other input, none at all included, is
// the list.
export const parseRequest = (args: string): Request => {
  const [word, ...rest] = args.split(/\s+/).filter((p) => p !== '')
  if (word === 'status' && rest.length === 0) return { kind: 'status' }
  if (word === 'keepalive') return keepaliveRequest(rest)
  return { kind: 'list' }
}

// The text of an `on`, `off` or `default` request, as parseRequest reads it back: the lead is the milliseconds over the parser's 1000,
// printed as JavaScript prints the number, which reads back to the same milliseconds for any lead that is a number of seconds times 1000.
export const printRequest = (request: Extract<Request, { kind: 'on' | 'off' | 'default' }>): string =>
  request.kind === 'off'
    ? `${KEEPALIVE_COMMAND} off`
    : request.kind === 'default'
      ? `${KEEPALIVE_COMMAND} default ${request.mode}`
      : `${KEEPALIVE_COMMAND} on ${request.leadMs / 1000}${request.count === null ? '' : ` ${request.count}`}`

// Each command the list names, with what it does, in the order the list gives them. A form is one span, so a wrap never splits it.
const ENTRIES: readonly { form: string; does: string }[] = [
  { form: `/${COMMAND} status`, does: 'Show the cache, keepalive, session, advice and settings figures.' },
  {
    form: `${KEEPALIVE_COMMAND} on <lead_s> [count]`,
    does: 'Turn keepalive on for this session. <lead_s> is how many seconds before the cache lapses a refresh is sent; [count] pins how many refreshes a pause sends. With no count, each run sends the count learned from your pauses, else the break-even count.',
  },
  { form: `${KEEPALIVE_COMMAND} off`, does: 'Turn keepalive off for this session.' },
  { form: `${KEEPALIVE_COMMAND} default on|off|auto`, does: 'Set the default, the mode new sessions start in; this session stays as it is.' },
]

// What a call that names no command answers: each command on a row of its own with what it does beneath it, wrapped at the status answer's width.
export const LIST = [`${COMMAND} commands:`, ...ENTRIES.flatMap(({ form, does }) => [...wrapLine(spanOf(form)), ...wrapLine(does, WRAP, '    ')])].join('\n')

// What the engine's command menu shows beside the name: what a call lists, and the forms the list names, less the name.
export const DESCRIPTION = 'A bare call lists what is available: status shows the figures, keepalive refreshes the prompt cache before it lapses.'
export const ARGUMENT_HINT = ENTRIES.map(({ form }) => form.slice(`/${COMMAND} `.length)).join(' | ')
