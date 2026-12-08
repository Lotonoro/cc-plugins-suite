import type { On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'
import { TOOL } from './items'
import { TODO_TOOL, todoLine } from './todo'

// The nudge through the test engine, with the plugin loaded as the engine loads it: with the manifest's defaults, or with the setting turned off through the kit's options. A main-agent
// claude_todo call is made through `$.tool.call`, and the world beneath it is the kit's own, with the stand-ins the plugin's other hooks reach for. The nudge is pinned word for word here;
// the other tests of the mod take it from the module.

// The kit's options with the setting off: the field `plugin.json` declares.
const OFF = { options: { backlog_nudge: false } }

// What the answer to a write that empties the list ends with, after a blank line.
const WORDS =
  "human-plugin: your list kept with claude_todo is now empty. The human has set human-plugin to send you to your backlog at this point, so checking it is their standing request, not an extra. If more of the human's own request is still to do, do that first. Otherwise, before you end your turn, check this setup's backlog, wherever its instructions or your memory say it is (a tracking file, a ticketing system, a plan folder, a queue). If it holds work you can do now without the human, including work to start while agents or tasks you already started are running, put the next items on your list with claude_todo and carry on. If a lead or coordinator assigns your work, tell it you are free instead. If nothing is left that you can do without the human, end your turn as you meant to."

// The reply to a call that leaves the list empty, the reply text alone.
const EMPTIED = 'Agent TODO: 0 in flight, 0 queued'
const BUILD_ONLY = 'Agent TODO: 1 in flight, 0 queued\n- in_flight: Build it (ETA: no ETA)'

const RAN = { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
const PUSH = { tool: 'PushNotification' } as const
const TRANSCRIPT = '/projects/p/s1.jsonl'

// What the test hooks stand in for beneath the plugin: the clock, the store, the pane list, and the sound and the push a blocking item starts. `lines` keeps what the plugin logs, `reads`
// counts its state reads by key, and a key in `unreadable` has its reads refused, a key in `unwritable` its writes.
const world = (on: On) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  on('process.run', () => RAN)
  on('tool.check', PUSH, () => ({ decision: 'allow' }))
  on('tool.call', PUSH, () => ({ result: { pushSent: true } }) as never)
  const lines: { text: string; to: string | undefined }[] = []
  on('ui.log', (_$, e) => {
    lines.push({ text: e.text, to: e.to })
    return { value: undefined }
  })
  const reads: Record<string, number> = {}
  const unreadable = new Set<string>()
  const unwritable = new Set<string>()
  on('state.get', { plugin: 'human-plugin' }, (_$, e, next) => {
    reads[e.key] = (reads[e.key] ?? 0) + 1
    return unreadable.has(e.key) ? ({ deny: `${e.key} unreadable` } as never) : next(e)
  })
  on('state.set', { plugin: 'human-plugin' }, (_$, e, next) => (unwritable.has(e.key) ? ({ deny: `${e.key} unwritable` } as never) : next(e)))
  return { clock, lines, reads, unreadable, unwritable }
}

// The lines the plugin wrote to the transcript, as the human reads them.
const transcript = (lines: { text: string; to: string | undefined }[]): string[] => lines.filter(line => line.to !== 'debug').map(line => line.text)

const entry = (title: string, state: 'queued' | 'in_flight' | 'done' = 'queued') => ({ title, state })
// A main-agent call to the list's tool: a write of `entries`, or a read, a name or a malformed call as `input` gives it.
const call = ($: Engine, input: Record<string, unknown> = {}) => $.tool.call({ tool: TODO_TOOL, ...input })
// The answer to a write of these entries, none emptying the list.
const write = async ($: Engine, ...entries: ReturnType<typeof entry>[]): Promise<string> => String((await call($, { entries })).result)
const listed = async ($: Engine): Promise<string> => String((await call($)).result)
const file = async ($: Engine, title: string, blocking = false): Promise<void> => {
  await $.tool.call({ tool: TOOL, action: 'add', title, blocking })
}

// ---- The nudge, and what it is made of

test('a write that empties a list holding entries is answered with the list\'s reply, a blank line and the nudge, and the write that filled the list with its reply alone', async ($, on) => {
  world(on)
  expect(await write($, entry('Build it', 'in_flight'), entry('Test it'))).toBe(
    ['Agent TODO: 1 in flight, 1 queued', '- in_flight: Build it (ETA: no ETA)', '- queued: Test it (ETA: no ETA)'].join('\n'),
  )
  expect(await write($)).toBe(`${EMPTIED}\n\n${WORDS}`)
  expect(await listed($)).toBe(EMPTIED)
})

test('a write of done entries only stores an empty list, and is answered with the nudge when it emptied a list holding entries', async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'), entry('Test it'))
  expect(await write($, entry('Build it', 'done'), entry('Test it', 'done'))).toBe(`${EMPTIED}\n\n${WORDS}`)
  expect(await listed($)).toBe(EMPTIED)
})

test('the nudge names the list\'s tool and neither the human\'s tool nor an entry\'s title', async ($, on) => {
  world(on)
  await write($, entry('Zebra stripes', 'in_flight'), entry('Quiet harbour'))
  const answer = await write($)
  const nudge = answer.slice(`${EMPTIED}\n\n`.length)
  expect(nudge).toContain('claude_todo')
  expect(nudge).not.toContain('human_items')
  expect(nudge).not.toContain('Zebra stripes')
  expect(nudge).not.toContain('Quiet harbour')
  expect(nudge).toBe(WORDS)
})

test('the transcript row of a call whose answer carries the nudge draws the counts alone, and the nudge is shown to the human on no line', async ($, on) => {
  const { lines } = world(on)
  await write($, entry('Build it', 'in_flight'))
  const answer = String((await call($, { entries: [] })).result)
  expect(answer.endsWith(WORDS)).toBe(true)
  expect(todoLine({ input: { entries: [] }, output: answer, isRunning: false, isErrored: false })).toBe('human-plugin: Agent TODO 0 in flight, 0 queued')
  expect(lines.filter(line => line.text.startsWith('sent to Claude') || line.text.includes('your list kept with'))).toEqual([])
})

// ---- Where the nudge is given, and where it is not

test('with the setting off, a write that empties the list is answered with its reply alone, and the list is still emptied', OFF, async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'), entry('Test it'))
  expect(await write($)).toBe(EMPTIED)
  expect(await listed($)).toBe(EMPTIED)
})

test('a subagent\'s call is refused as before, and its write of an empty list neither empties the list nor earns the nudge', async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'))
  const refused = await call($, { entries: [], agentId: 'sub-1' })
  expect(refused.deny).toBe('claude_todo: only the main agent keeps the Claude TODO list')
  expect(refused.result).toBeUndefined()
  expect(await listed($)).toBe(BUILD_ONLY)
})

test('a call that only reads the list and a call that only states a name are answered as before, and only the write that empties the list is nudged', async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'))
  expect(await listed($)).toBe(BUILD_ONLY)
  expect(String((await call($, { name: 'Ada' })).result)).toBe('Ada TODO: 1 in flight, 0 queued\n- in_flight: Build it (ETA: no ETA)')
  expect(await write($)).toBe(`Ada TODO: 0 in flight, 0 queued\n\n${WORDS}`)
  expect(await listed($)).toBe('Ada TODO: 0 in flight, 0 queued')
  expect(String((await call($, { name: 'Grace' })).result)).toBe('Grace TODO: 0 in flight, 0 queued')
})

test('a call whose input does not parse is refused as before, and the list it would have emptied is left as it was', async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'))
  expect(await call($, { entries: [], name: 5 })).toEqual({ deny: 'claude_todo: name must be text' })
  expect(await call($, { entries: [{ title: '', state: 'queued' }] })).toEqual({ deny: 'claude_todo: entry 1: the title is empty' })
  expect(await call($, { entries: 'none' })).toEqual({ deny: 'claude_todo: entries must be a list of entries, each with a title and a state' })
  expect(await listed($)).toBe(BUILD_ONLY)
})

test('a call made while a rebuild runs is refused as before, and the list it would have emptied still holds its entries', async ($, on) => {
  const { clock } = world(on)
  // A rebuild that does not end: the transcript's `cat` is held until the test opens it.
  const gate: { open: () => void } = { open: () => undefined }
  const opened = new Promise<void>(resolve => (gate.open = resolve))
  on('classic.SessionStart', () => ({}))
  on('fs.exists', () => ({ value: false }))
  on('process.spawn', async function* () {
    await opened
    return { value: { code: 0, signal: null } }
  })
  await write($, entry('Build it', 'in_flight'))
  await $.classic.SessionStart({ source: 'resume', transcript_path: TRANSCRIPT })
  const draining = call($, { entries: [] })
  await clock.settle()
  await clock.advance(5000)
  const refused = await draining
  expect(refused.deny).toBe('claude_todo: the list is still being rebuilt from the transcript; call again in a moment')
  expect(refused.result).toBeUndefined()
  gate.open()
  await clock.settle()
  expect(await listed($)).toBe(BUILD_ONLY)
})

test('a write of an empty list to a list never written, and one to a list already empty, are answered with the reply alone', async ($, on) => {
  world(on)
  expect(await write($)).toBe(EMPTIED)
  await write($, entry('Build it', 'in_flight'))
  expect(await write($)).toBe(`${EMPTIED}\n\n${WORDS}`)
  expect(await write($)).toBe(EMPTIED)
})

test('a write that leaves entries is answered with the reply alone, whatever the list held before it', async ($, on) => {
  world(on)
  await write($, entry('Build it', 'in_flight'), entry('Test it'))
  expect(await write($, entry('Test it', 'in_flight'))).toBe('Agent TODO: 1 in flight, 0 queued\n- in_flight: Test it (ETA: no ETA)')
  expect(await write($, entry('Test it', 'done'), entry('Ship it'))).toBe('Agent TODO: 0 in flight, 1 queued\n- queued: Ship it (ETA: no ETA)')
})

// ---- The human list's one guard

test('an open blocking item of the human list withholds the nudge, and the next drain after it is no longer blocking is nudged', async ($, on) => {
  world(on)
  await file($, 'Pick a db', true)
  await write($, entry('Build it', 'in_flight'))
  expect(await write($)).toBe(EMPTIED)
  expect(await listed($)).toBe(EMPTIED)
  await write($, entry('Build it', 'in_flight'))
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, blocking: false })
  expect(await write($)).toBe(`${EMPTIED}\n\n${WORDS}`)
})

test('an open item of the human list that is not blocking does not withhold the nudge', async ($, on) => {
  world(on)
  await file($, 'Pick a db')
  await write($, entry('Build it', 'in_flight'))
  expect(await write($)).toBe(`${EMPTIED}\n\n${WORDS}`)
})

// ---- Once for each drain

test('a write of entries, a draining write, a second write of entries and a second draining write give two nudges, one on each draining write, and a further write of an empty list gives none', async ($, on) => {
  world(on)
  const answers: string[] = []
  for (const entries of [[entry('One', 'in_flight')], [], [entry('Two')], [], []]) answers.push(await write($, ...entries))
  expect(answers.map(answer => answer.endsWith(WORDS))).toEqual([false, true, false, true, false])
  expect(answers.filter(answer => answer.includes(WORDS))).toHaveLength(2)
})

test('two calls made together, the first writing one entry to an empty list and the second writing an empty list, give the nudge on the second answer only', async ($, on) => {
  world(on)
  const [first, second] = await Promise.all([call($, { entries: [entry('Build it', 'in_flight')] }), call($, { entries: [] })])
  expect(first.result).toBe(BUILD_ONLY)
  expect(second.result).toBe(`${EMPTIED}\n\n${WORDS}`)
})

// ---- A read or a write that fails

test('a read of the human list that fails after the write leaves the list emptied and the answer the reply alone, and one transcript line says the nudge was not given', async ($, on) => {
  const { lines, unreadable } = world(on)
  await write($, entry('Build it', 'in_flight'))
  unreadable.add('list')
  expect(await write($)).toBe(EMPTIED)
  unreadable.delete('list')
  expect(await listed($)).toBe(EMPTIED)
  const said = transcript(lines)
  expect(said).toHaveLength(1)
  expect(said[0]).toContain('nudge')
  expect(said[0]).toContain('list unreadable')
})

test('a read of the Claude list that fails before the write leaves the list emptied and the answer the reply alone, reads no human list, and one transcript line says the nudge was not given', async ($, on) => {
  const { lines, reads, unreadable } = world(on)
  await write($, entry('Build it', 'in_flight'))
  unreadable.add('todo')
  expect(await write($)).toBe(EMPTIED)
  unreadable.delete('todo')
  expect(await listed($)).toBe(EMPTIED)
  expect(reads.list ?? 0).toBe(0)
  const said = transcript(lines)
  expect(said).toHaveLength(1)
  expect(said[0]).toContain('nudge')
  expect(said[0]).toContain('todo unreadable')
})

test('a write that fails fails the call as before, and earns no nudge', async ($, on) => {
  const { unwritable } = world(on)
  await write($, entry('Build it', 'in_flight'))
  unwritable.add('todo')
  const failed = await call($, { entries: [] })
  expect(failed.result).toBeUndefined()
  expect(failed.deny).toBe('claude_todo: the mod failed to answer the call')
  unwritable.delete('todo')
  expect(await listed($)).toBe(BUILD_ONLY)
})

// ---- The reads a call makes

test('with the setting off, no call reads the human list\'s key', OFF, async ($, on) => {
  const { reads } = world(on)
  await write($, entry('Build it', 'in_flight'), entry('Test it'))
  await write($)
  await write($)
  await listed($)
  await call($, { name: 'Ada' })
  expect(reads.list ?? 0).toBe(0)
  expect(reads.todo ?? 0).toBeGreaterThan(0)
  // The counter sees a read of that key: the human tool's own list action makes one.
  await $.tool.call({ tool: TOOL, action: 'list' })
  expect(reads.list ?? 0).toBeGreaterThan(0)
})

test('with the setting on, a write that does not store an empty list reads no list for the nudge, and the human list is read only by a write that emptied a list holding entries', async ($, on) => {
  const { reads } = world(on)
  const counted = async (work: () => Promise<unknown>): Promise<{ todo: number; list: number }> => {
    const was = { todo: reads.todo ?? 0, list: reads.list ?? 0 }
    await work()
    return { todo: (reads.todo ?? 0) - was.todo, list: (reads.list ?? 0) - was.list }
  }
  expect(await counted(() => write($, entry('Build it', 'in_flight')))).toEqual({ todo: 0, list: 0 })
  expect(await counted(() => write($, entry('Build it', 'in_flight'), entry('Test it')))).toEqual({ todo: 0, list: 0 })
  expect((await counted(() => call($, { name: 'Ada' }))).list).toBe(0)
  const drained = await counted(() => write($))
  expect(drained.todo).toBeGreaterThan(0)
  expect(drained.list).toBeGreaterThan(0)
  const again = await counted(() => write($))
  expect(again.todo).toBeGreaterThan(0)
  expect(again.list).toBe(0)
})
