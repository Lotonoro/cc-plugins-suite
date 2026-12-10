import type { On, PromptComposeInput, SessionAppendInput, UiPane } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'
import { STEERING } from './steering'
import { displayColumns } from './columns'
import { TOOL } from './items'
import { headerLines, rowLayout, type Control, type RowLayout, type RowTexts } from './layout'
import { LIST_QUESTION, LIST_QUESTION_POINTER, LIST_TOASTS, TODO_TOOL } from './todo'
import { correctionText } from './restatement'

const FACTS: PromptComposeInput = {
  model: 'claude-opus-5-5',
  promptModel: 'claude-opus-5-5',
  surfaces: ['terminal'],
  tools: [],
  outputStyle: null,
  traits: [],
}

test('the tool allows itself and answers add, list and remove', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  expect((await $.tool.check({ tool: TOOL, input: { action: 'list' } })).decision).toBe('allow')
  const added = await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', blocking: true })
  expect(added.result).toBe('added #1')
  const listed = await $.tool.call({ tool: TOOL, action: 'list' })
  expect(String(listed.result)).toContain('Pick a db')
  const removed = await $.tool.call({ tool: TOOL, action: 'remove', id: 1 })
  expect(removed.result).toBe('removed #1')
})

test('append adds a section to a brief and answers with the id; a no-change update says so', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', detail: 'the question' })
  const appended = await $.tool.call({ tool: TOOL, action: 'append', id: 1, text: 'the options' })
  expect(appended.result).toBe('appended to #1')
  const same = await $.tool.call({ tool: TOOL, action: 'update', id: 1, title: 'Pick a db' })
  expect(same.result).toBe('no change to #1')
})

test('a malformed call is refused, and the steering section is the same before and after list changes', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  on('prompt.compose', () => ({ sections: [] }))
  const refused = await $.tool.call({ tool: TOOL, action: 'add' })
  expect(refused.deny).toContain('add needs a title')
  const before = (await $.prompt.compose(FACTS)).sections.find(s => s.id === STEERING.id)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Another ask' })
  const after = (await $.prompt.compose(FACTS)).sections.find(s => s.id === STEERING.id)
  expect(after?.text).toBe(before?.text)
  expect(after?.scope).toBe('session')
})

test('the steering section is byte-identical with an empty Claude list, one entry with an ETA, and several entries some with no ETA', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  on('prompt.compose', () => ({ sections: [] }))
  const steering = async () => (await $.prompt.compose(FACTS)).sections.find(s => s.id === STEERING.id)?.text
  const empty = await steering()
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }] })
  expect(await steering()).toBe(empty)
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'queued' }, { title: 'Ship', state: 'queued', eta: 'no ETA' }] })
  expect(await steering()).toBe(empty)
  expect(empty).toBe(STEERING.text)
})

test('the band\'s Claude column draws each row as its glyph, its title and its ETA', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'queued', eta: 'after tests' }] })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const tree = await ui.drawn()
  expect(shownOf(tree as El)).toContain('◐ Build it · ~10 min')
  expect(shownOf(tree as El)).toContain('○ Test it · after tests')
  // Each tail is a text of its own, dim with no colour and no key, as the terminal's table draws it.
  const tails = await ui.findAll({ type: 'Text', text: /^ · / })
  expect(tails.map(tail => [tail.key, tail.text, tail.props.color, tail.props.dimColor])).toEqual([[undefined, ' · ~10 min', undefined, true], [undefined, ' · after tests', undefined, true]])
})

const BAND_PROPS = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} }

test('the band draws the stamp of the last update, and draws it again when its text changes with no input: `updated just now` after an add, `1m ago` at the minute, `2m ago` at the next, `1h ago` at the hour', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const count = async (): Promise<string> => /" 1 open · updated [^"]*"/.exec(JSON.stringify(await ui.drawn()))?.[0] ?? 'no stamp'
  expect(await count()).toBe('" 1 open · updated just now "')
  await clock.advance(59_999)
  expect(await count()).toBe('" 1 open · updated just now "')
  await clock.advance(1)
  expect(await count()).toBe('" 1 open · updated 1m ago "')
  await clock.advance(60_000)
  expect(await count()).toBe('" 1 open · updated 2m ago "')
  await clock.advance(58 * 60_000)
  expect(await count()).toBe('" 1 open · updated 1h ago "')
})

test('an update moves the stamp the band draws, and a mark that is not an update does not: an add after ten minutes reads `just now`, and a title press that only clears the unread mark leaves it', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const count = async (): Promise<string> => /" \d+ open · updated [^"]*"/.exec(JSON.stringify(await ui.drawn()))?.[0] ?? 'no stamp'
  await clock.advance(10 * 60_000)
  expect(await count()).toBe('" 1 open · updated 10m ago "')
  await ui.press({ key: 'title-1' })
  expect(await count()).toBe('" 1 open · updated 10m ago "')
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache' })
  expect(await count()).toBe('" 2 open · updated just now "')
})

test('/todo prints the stamp first, the clock time of the last update and its date once the day has turned, and /todo <n> prints none', async ($, on) => {
  const clock = mock.clock(on, { now: new Date(2026, 11, 7, 14, 32).getTime() })
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const run = (args: string) => $.command.run({ command: 'todo', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect((await run('')).text).toBe('  updated 14:32\n  #1 non-blocking: Pick a db')
  await clock.advance(26 * 60 * 60_000)
  expect((await run('')).text).toBe('  updated Dec 7 14:32\n  #1 non-blocking: Pick a db')
  expect((await run('1')).text).not.toContain('updated')
  await $.tool.call({ tool: TOOL, action: 'remove', id: 1 })
  expect((await run('')).text).toBe('  updated 16:32\n  Nothing is on the list.')
})

test('a done press waits out the undo window and sends once; a second press inside the guard sends nothing', async ($, on) => {
  const sent: string[] = []
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'pg' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(300)
  await ui.press({ key: 'done-1' })
  await clock.advance(1700)
  expect(sent).toEqual([])
  await clock.advance(5000)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('#1 is done: Pick a db')
  await clock.advance(10000)
  expect(sent.length).toBe(1)
})

// The debug lines the mod logs, the notices it submits, and the list as the tool prints it: what a second press of the armed button is read by.
const sendNowKit = (on: On): { sent: string[]; debug: string[] } => {
  const sent: string[] = []
  const debug: string[] = []
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  on('ui.log', (_$, e, next) => {
    if (e.to === 'debug') debug.push(e.text)
    return next(e)
  })
  return { sent, debug }
}

test('a second press of the armed done button at 490 ms sends the notice at once, before any tick, and exactly once', async ($, on) => {
  const { sent, debug } = sendNowKit(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'pg' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(490)
  expect(sent).toEqual([])
  await ui.press({ key: 'done-1' })
  await clock.settle()
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('#1 is done: Pick a db')
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, done-pending')
  expect(debug.filter(line => line.includes('refused'))).toEqual([])
  expect(debug.filter(line => line.includes('send now #1 at 490: done-waiting -> done-pending'))).toHaveLength(1)
  // The notice is named for the press whose window ended (at 0), not for the second press that ended it (at 490).
  expect(debug.filter(line => line.includes('sent #1 for press ')).map(line => /press (-?\d+)/.exec(line)?.[1])).toEqual(['0'])
  await clock.advance(10000)
  expect(sent.length).toBe(1)
})

test('a second press of the armed done button at 489 ms sends nothing, leaves one refusal line for #1 in the debug log, and the window ends at the first tick at or after 3 s with one notice', async ($, on) => {
  const { sent, debug } = sendNowKit(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'pg' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(489)
  await ui.press({ key: 'done-1' })
  await clock.settle()
  expect(sent).toEqual([])
  const refusals = debug.filter(line => line.includes('refused'))
  expect(refusals).toHaveLength(1)
  expect(refusals[0]).toContain('send now #1 refused')
  expect(refusals[0]).toContain('done-waiting')
  expect(refusals[0]).toContain('489 ms')
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, done-waiting')
  await clock.advance(2510)
  expect(sent).toEqual([])
  await clock.advance(1)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('#1 is done: Pick a db')
  await clock.advance(10000)
  expect(sent.length).toBe(1)
})

test('a /todo 1 done window, due at once when it opens, is ended by the armed button\'s press before any tick has run: the notice goes at once, named for the command\'s press, and the first tick sends nothing', async ($, on) => {
  const { sent, debug } = sendNowKit(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'pg' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await $.command.run({ command: 'todo', args: '1 done', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  // The command's window counts from one window back, so it is due; only a tick ends it, and none has run.
  expect(sent).toEqual([])
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, done-waiting')
  await ui.press({ key: 'done-1' })
  await clock.settle()
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('#1 is done: Pick a db')
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, done-pending')
  expect(debug.filter(line => line.includes('refused'))).toEqual([])
  expect(debug.filter(line => line.includes('send now #1 at 0: done-waiting -> done-pending'))).toHaveLength(1)
  expect(debug.filter(line => line.includes('sent #1 for press ')).map(line => /press (-?\d+)/.exec(line)?.[1])).toEqual(['-3000'])
  await clock.advance(10000)
  expect(sent.length).toBe(1)
})

test('a yes pressed in the band and then undone by its undo button sends nothing, whatever time passes, and leaves the item open', async ($, on) => {
  const { sent } = sendNowKit(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Ship it?', yesno: true })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'yes-1' })
  await clock.advance(1000)
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, done-waiting')
  await ui.press({ key: 'undo-1' })
  await clock.advance(10000)
  expect(sent).toEqual([])
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 blocking, open: Ship it?')
})

test('each notice names the press that sent it, and a reopened item needs a new press to send again', async ($, on) => {
  const { submitted: sent } = turnEngine(on)
  const lines: string[] = []
  const shown: string[] = []
  on('ui.log', (_$, e, next) => {
    lines.push(e.text)
    if (e.to !== 'debug') shown.push(e.text)
    return next(e)
  })
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  on('process.run', () => RAN)
  on('tool.call', { tool: 'PushNotification' }, (_$, e) => ({ result: { message: e.message, pushSent: true } }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  await runAndEndTurn($)
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, note: 'recheck' })
  await clock.advance(60000)
  expect(sent.length).toBe(1)
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  await runAndEndTurn($)
  expect(sent.length).toBe(2)
  const pressTokens = lines
    .filter(l => l.endsWith('open -> done-waiting'))
    .map(l => /at (\d+)/.exec(l)?.[1])
  const sendTokens = lines.filter(l => l.includes('sent #1 for press ')).map(l => /press (\d+)/.exec(l)?.[1])
  expect(sendTokens).toEqual(pressTokens)
  expect(new Set(sendTokens).size).toBe(2)
  expect(shown).toEqual([])
})

const SOUND = '/System/Library/Sounds/Glass.aiff'
const RAN = { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }

test('a subagent call carries its agent id to the item: only the agent that filed an item removes it', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Sub ask', agentId: 'sub-1' })
  const other = await $.tool.call({ tool: TOOL, action: 'remove', id: 1, agentId: 'sub-2' })
  expect(String(other.deny)).toContain('filed by another agent')
  const own = await $.tool.call({ tool: TOOL, action: 'remove', id: 1, agentId: 'sub-1' })
  expect(own.result).toBe('removed #1')
})

test('every add saves the id counter to the plugin store, so a /clear whose carry fails still finds it', async ($, on) => {
  mock.clock(on)
  const saved: unknown[] = []
  on('store.get', () => ({ value: undefined }))
  on('store.set', (_$, e) => {
    if (e.key === 'next') saved.push(e.value)
    return { value: undefined }
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'One' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Two' })
  expect(saved).toEqual([2, 3])
})

test('a blocking add plays the sound and raises no toast; a non-blocking add raises neither', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const toasts: string[] = []
  const runs: string[][] = []
  on('ui.toast', (_$, e, next) => {
    toasts.push(e.text)
    return next(e)
  })
  on('process.run', (_$, e) => {
    runs.push([...e.argv])
    return RAN
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Plain ask' })
  expect(toasts).toEqual([])
  expect(runs).toEqual([])
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', blocking: true })
  expect(toasts).toEqual([])
  expect(runs).toEqual([['afplay', SOUND]])
})

test('an update that makes an open item blocking plays the sound once; an unmark, a no-op and a flip on a sent item play nothing', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const runs: string[][] = []
  on('process.run', (_$, e) => {
    runs.push([...e.argv])
    return RAN
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, blocking: true })
  expect(runs).toEqual([['afplay', SOUND]])
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, blocking: true })
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, blocking: false })
  expect(runs).toEqual([['afplay', SOUND]])
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  expect(await $.tool.call({ tool: TOOL, action: 'list' })).toMatchObject({ result: '#1 non-blocking, done-pending: Pick a db\n  you: pressed done' })
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, blocking: true })
  expect(runs).toEqual([['afplay', SOUND]])
})

test('a new item is unread until its title is pressed', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'First' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  expect(JSON.stringify(await ui.drawn())).toContain('• #1')
  await ui.press({ key: 'title-1' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Second' })
  const afterAdd = JSON.stringify(await ui.drawn())
  expect(afterAdd).toContain('• #2')
  expect(afterAdd).not.toContain('• #1')
  await ui.press({ key: 'title-2' })
  expect(JSON.stringify(await ui.drawn())).not.toContain('• #2')
})

test('no trace line reaches the band: press, sent and sound all go to the debug log', async ($, on) => {
  const sent: string[] = []
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  on('process.run', () => RAN)
  on('tool.call', { tool: 'PushNotification' }, (_$, e) => ({ result: { message: e.message, pushSent: true } }))
  const lines: string[] = []
  const shown: string[] = []
  on('ui.log', (_$, e, next) => {
    lines.push(e.text)
    if (e.to !== 'debug') shown.push(e.text)
    return next(e)
  })
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', blocking: true })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  expect(sent.length).toBe(1)
  for (const trace of ['done press #1 at', 'send now #1 refused', 'sent #1 for press', 'afplay exit 0']) {
    expect(lines.some(line => line.includes(trace))).toBe(true)
  }
  expect(shown).toEqual([])
})

// The session's rows, all refused beneath the plugins: nothing is kept, and the plugin's append comes back as a refusal.
const refusedRows = (on: On): { appended: () => readonly SessionAppendInput[] } => {
  on('session.append', () => ({ deny: 'refused by the test' }))
  return { appended: () => [] }
}

// A main-loop turn, with the test's hooks standing for the engine beneath the plugin. `submitted` the prompts the plugin
// submits, `rows` the rows the plugin appends.
// `refuse(n)` answers whether the plugin's n-th submit (counted from 1) is refused beneath it, as a settings block would.
// `appendFails` puts a refusal beneath the plugin's rows instead, so no row is kept.
const turnEngine = (on: On, refuse: (n: number) => boolean = () => false, appendFails = false) => {
  const submitted: string[] = []
  const rows = appendFails ? refusedRows(on) : mock.session(on)
  // The plugin's rows appended before each submit, so an order is checkable.
  const appendedAtSubmit: number[] = []
  on('prompt.submit', (_$, e) => {
    submitted.push(e.text)
    appendedAtSubmit.push(rows.appended().length)
    return refuse(submitted.length) ? { drop: 'refused by the test' } : { text: e.text }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.PostToolBatch', () => ({}))
  on('classic.Stop', () => ({}))
  return { submitted, rows, appendedAtSubmit }
}

// One model request of the main turn, read to its end through the plugins' turn.step hooks.
const step = async ($: Engine, index: number, agentId?: string) => {
  const stream = $.turn.step({ turnId: 't1', index, model: 'm', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) })
  for await (const _chunk of stream) continue
  return stream.result
}
const end = ($: Engine, reason: 'answer' | 'aborted' = 'answer', answer = '') =>
  $.turn.complete({ answer, durationMs: 1, isAborted: reason === 'aborted', turnId: 't1', reason })

// A done press on #1 whose undo window passes while the turn runs.
const pressedMidTurn = async ($: Engine, clock: { advance: (ms: number) => Promise<unknown> }) => {
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'pg' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await $.turn.start({ text: 'work', turnId: 't1' })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
}
// The turn an entered submit starts, and its end: what the engine does after the plugin's prompt.submit enters.
const runAndEndTurn = async ($: Engine) => {
  await $.turn.start({ text: '', turnId: 't1' })
  await end($)
}
const notices = (rows: { appended: () => readonly SessionAppendInput[] }) =>
  rows.appended().filter(r => JSON.stringify(r.message.content).includes('#1 is done: Pick a db'))

test('a press whose window ends during the final step is submitted once, as a turn of its own after the turn ends: the stop is not held', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await step($, 0)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(undefined)
  expect(notices(rows).length).toBe(0)
  await end($)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('#1 is done: Pick a db')
  await end($)
  expect(submitted.length).toBe(1)
})

test('a press whose window ends while tools run is appended when the batch ends, before the next request, and only once', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  expect(notices(rows).length).toBe(0)
  await $.classic.PostToolBatch({ tool_calls: [] })
  expect(notices(rows).length).toBe(1)
  await step($, 1)
  await $.classic.PostToolBatch({ tool_calls: [] })
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(undefined)
  await end($)
  expect(submitted).toEqual([])
  expect(notices(rows).length).toBe(1)
})

test('an interrupt starts no turn: a notice pending at it is held, and nothing is submitted', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await end($, 'aborted')
  expect(submitted).toEqual([])
  expect(notices(rows).length).toBe(0)
})

test('a notice appended before an interrupt is not sent again: its row is the one copy, and no turn starts', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await $.classic.PostToolBatch({ tool_calls: [] })
  await end($, 'aborted')
  expect(submitted).toEqual([])
  expect(notices(rows).length).toBe(1)
})

test('a subagent\'s batch end and step are not read points of the main turn', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await $.classic.PostToolBatch({ tool_calls: [], agent_id: 'sub-1' })
  expect(notices(rows).length).toBe(0)
  await $.classic.PostToolBatch({ tool_calls: [] })
  await step($, 2, 'sub-1')
  expect((await $.classic.Stop({ stop_hook_active: false, agent_id: 'sub-1' })).block).toBe(undefined)
  await end($, 'aborted')
  expect(submitted).toEqual([])
  expect(notices(rows).length).toBe(1)
})

test('a band title press opens the pane on that item, and never expands the band: a one-line detail is read in the pane', async ($, on) => {
  const opened: string[] = []
  const shown = new Set<string>()
  on('ui.open', (_$, e) => {
    opened.push(e.id)
    shown.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [...shown].map(id => ({ id, title: id, isShown: true, hasKeyboard: false, isFocused: false, isPlaced: true }) as UiPane) }))
  mock.clock(on)
  mock.store(on)
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', detail: 'Which store?\n\nMore context, read in the pane.' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Short one', detail: 'One line.' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'title-1' })
  expect(opened).toEqual(['human-items'])
  await ui.press({ key: 'title-2' })
  expect(JSON.stringify(await ui.drawn())).not.toContain('One line.')
  // The switch re-opens the pane with the new item's rows, and the band still does not grow.
  expect(opened).toEqual(['human-items', 'human-items'])
})

const rowsWith = (rows: { appended: () => readonly SessionAppendInput[] }, text: string) =>
  rows.appended().filter(r => JSON.stringify(r.message.content).includes(text))

test('two idle expiries before the turn starts make one turn: the first is submitted, the second rides that turn, each read once', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a cache' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await ui.press({ key: 'done-2' })
  await clock.advance(5000)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('#1 is done: Pick a db')
  expect(rowsWith(rows, '#2 is done: Pick a cache').length).toBe(0)
  await $.turn.start({ text: '', turnId: 't1' })
  await step($, 0)
  await end($)
  expect(submitted.length).toBe(1)
  expect(rowsWith(rows, '#1 is done: Pick a db').length).toBe(0)
  expect(rowsWith(rows, '#2 is done: Pick a cache').length).toBe(1)
})

test('a queued notice whose item the agent removed before the turn ends starts no turn', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await $.tool.call({ tool: TOOL, action: 'remove', id: 1 })
  await end($)
  expect(submitted).toEqual([])
  expect(notices(rows).length).toBe(0)
})

test('a turn-end submit that does not enter holds its notice, and the session is idle: the next press submits', async ($, on) => {
  const { submitted } = turnEngine(on, n => n === 1)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a cache' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await $.turn.start({ text: '', turnId: 't1' })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  await end($)
  expect(submitted.length).toBe(1)
  await ui.press({ key: 'done-2' })
  await clock.advance(5000)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('#2 is done: Pick a cache')
})

test('the undo window defaults to 3 seconds: a press shows a 3 s countdown when no option is given', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  expect(JSON.stringify(await ui.drawn())).toContain('[↶ 3s]')
})

test('a to-do with a brief shows no […] on its title; a decision with options does, since its answers are in the pane alone', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Approve the PR', detail: 'One line.' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db', options: [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }] })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  const drawn = JSON.stringify(await ui.drawn())
  expect(drawn).toContain('Approve the PR"')
  expect(drawn).not.toContain('Approve the PR […]')
  expect(drawn).toContain('Pick a db […]')
  expect(drawn).not.toContain('"key":"details"')
})

test('a notice the agent removes before its row is appended is not appended: press, the window ends mid-turn, remove, then the batch ends', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  await $.tool.call({ tool: TOOL, action: 'remove', id: 1 })
  await $.classic.PostToolBatch({ tool_calls: [] })
  expect(notices(rows).length).toBe(0)
  await end($)
  expect(submitted).toEqual([])
})

test('an append that reopens an item whose notice is still owed neither drops nor repeats it, and the reply sent from the reopened item is delivered after it', async ($, on) => {
  const { rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await pressedMidTurn($, clock)
  expect((await $.tool.call({ tool: TOOL, action: 'append', id: 1, text: 'one more thing' })).result).toBe('appended to #1')
  await $.classic.PostToolBatch({ tool_calls: [] })
  expect(notices(rows).length).toBe(1)
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  await pane.input({ key: 'reply-1', text: 'use sqlite' })
  await clock.advance(5000)
  await $.classic.PostToolBatch({ tool_calls: [] })
  const texts = notices(rows).map(textOf)
  expect(texts.length).toBe(2)
  expect(texts[0]).toContain('The human marked it done.')
  expect(texts[1]).toContain('The human replied on #1: use sqlite')
})

test('a notice queued while a turn starts is dropped when its item is removed before the turn\'s first request', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a cache' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  expect(submitted.length).toBe(1)
  await ui.press({ key: 'done-2' })
  await clock.advance(5000)
  await $.tool.call({ tool: TOOL, action: 'remove', id: 2 })
  await $.turn.start({ text: '', turnId: 't1' })
  expect(rowsWith(rows, '#2 is done: Pick a cache').length).toBe(0)
})

// The corrections the restatement check appends: each names the ids it corrects, and no other row does.
const RETRY = 'Set the retry limit for the sync-client retry policy'
const CACHE = 'Cache store for the reader'
const RETRY_TBD = "Retry limit: I left it as TBD, with a note not to ship the policy until it's set.\n\nAdded #1: what the retry limit should be."
const CACHE_UNDECIDED = 'Cache store for the reader is undecided, please pick one.'
const textOf = (row: SessionAppendInput) => row.message.content.flatMap(block => ('text' in block ? [block.text] : [])).join('')
const corrections = (rows: { appended: () => readonly SessionAppendInput[] }) => rows.appended().filter(row => textOf(row).includes('restated'))

test('a turn that ends restating an open item appends one short correction naming it, and leaves the system prompt alone', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  on('prompt.compose', () => ({ sections: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  const before = (await $.prompt.compose(FACTS)).sections.find(s => s.id === STEERING.id)
  await end($, 'answer', RETRY_TBD)
  expect(corrections(rows).length).toBe(1)
  const text = textOf(corrections(rows)[0] as SessionAppendInput)
  expect(text).toContain('#1')
  expect(text.split(/\s+/).length).toBeLessThanOrEqual(30)
  expect(text).not.toMatch(/#\d+ is done:/)
  expect(text).not.toMatch(/The human chose .+ on #\d+\./)
  expect(submitted).toEqual([])
  const after = (await $.prompt.compose(FACTS)).sections.find(s => s.id === STEERING.id)
  expect(after?.text).toBe(before?.text)
})

// The cued paragraph that names the item by its id: the pointer, not the cue, is what excuses it.
const COMPLIANT = 'Retry limit: I left it as TBD, with a note not to ship the policy until it is set. Added #1 for it.'

test('a compliant answer, one whose cued paragraph names the item by its id, appends nothing', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await end($, 'answer', COMPLIANT)
  expect(corrections(rows).length).toBe(0)
})

test('a correction the engine refuses is not recorded: the next turn restating the item is corrected', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  let refuseNext = true
  // A plugin's own rows carry the door `note`; a second session.append hook needs a matcher (the kit's mock.session has the first).
  on('session.append', { door: 'note' }, (_$, e, next) => {
    if (refuseNext && textOf(e as SessionAppendInput).includes('restated')) {
      refuseNext = false
      return { deny: 'refused by the test' }
    }
    return next(e)
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await end($, 'answer', RETRY_TBD)
  expect(corrections(rows).length).toBe(0)
  await end($, 'answer', RETRY_TBD)
  expect(corrections(rows).length).toBe(1)
})

test('a subagent turn appends no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.turn.complete({ answer: RETRY_TBD, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', agentId: 'sub-1' })
  expect(corrections(rows).length).toBe(0)
})

test('an interrupted turn appends no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await end($, 'aborted', RETRY_TBD)
  expect(corrections(rows).length).toBe(0)
})

test('a turn ending in an error appends no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.turn.complete({ answer: RETRY_TBD, durationMs: 1, isAborted: false, turnId: 't1', reason: 'error' })
  expect(corrections(rows).length).toBe(0)
})

test('a turn ending in a refusal appends no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.turn.complete({ answer: RETRY_TBD, durationMs: 1, isAborted: false, turnId: 't1', reason: 'refusal', refusal: { category: null, explanation: null } })
  expect(corrections(rows).length).toBe(0)
})

test('a turn with an empty answer appends no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await end($, 'answer', '')
  expect(corrections(rows).length).toBe(0)
})

test('an item is corrected once per conversation: a later turn restating it appends nothing, and one restating it with a new item names the new item alone', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.tool.call({ tool: TOOL, action: 'add', title: CACHE })
  await end($, 'answer', RETRY_TBD)
  expect(corrections(rows).length).toBe(1)
  await end($, 'answer', RETRY_TBD)
  expect(corrections(rows).length).toBe(1)
  await end($, 'answer', `${RETRY_TBD}\n\n${CACHE_UNDECIDED}`)
  expect(corrections(rows).length).toBe(2)
  const last = textOf(corrections(rows)[1] as SessionAppendInput)
  expect(last).toContain('#2')
  expect(last).not.toContain('#1')
})

test('a done press whose undo window ends mid-turn, then a turn end restating another open item: the correction is appended before the one submit, which carries the done notice', async ($, on) => {
  const { submitted, rows, appendedAtSubmit } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: CACHE })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await $.turn.start({ text: 'work', turnId: 't1' })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  expect(submitted).toEqual([])
  await end($, 'answer', CACHE_UNDECIDED)
  expect(corrections(rows).length).toBe(1)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('#1 is done: Pick a db')
  expect(appendedAtSubmit).toEqual([1])
  await end($, 'answer', CACHE_UNDECIDED)
  expect(submitted.length).toBe(1)
  expect(corrections(rows).length).toBe(1)
})

test('a correction the engine refuses is logged, and the turn end still submits the done notice', async ($, on) => {
  const { submitted } = turnEngine(on, () => false, true)
  const clock = mock.clock(on)
  mock.store(on)
  const logs: string[] = []
  on('ui.log', (_$, e, next) => {
    logs.push(e.text)
    return next(e)
  })
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: CACHE })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await $.turn.start({ text: 'work', turnId: 't1' })
  await ui.press({ key: 'done-1' })
  await clock.advance(5000)
  await end($, 'answer', CACHE_UNDECIDED)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('#1 is done: Pick a db')
  expect(logs.some(line => line.includes('a notice was refused') && line.includes('refused by the test'))).toBe(true)
})

test('a reply typed in the pane moves the pane on to the next open item once sent, and the agent\'s next append to the reply\'s item leaves the pane there, the item open and unread', async ($, on) => {
  const opened: string[] = []
  const shown = new Set<string>()
  on('ui.open', (_$, e) => {
    opened.push(e.id)
    shown.add(e.id)
    return { value: { isPlaced: true } }
  })
  // The engine drops a pane it is told to close, as it lists the panes: without this a close would leave the pane listed, and the test could not tell it was asked.
  on('ui.close', (_$, e) => {
    shown.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: [...shown].map(id => ({ id, title: id, isShown: true, hasKeyboard: false, isFocused: false, isPlaced: true }) as UiPane) }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache' })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  await band.press({ key: 'title-1' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  await pane.input({ key: 'reply-1', text: 'Use sqlite' })
  opened.length = 0
  expect([...shown]).toEqual(['human-items'])
  await clock.advance(5000)
  const moved = JSON.stringify(await pane.drawn())
  expect(moved).toContain('#2 non-blocking, open: Pick a cache')
  expect(moved).not.toContain('Pick a db')
  expect(opened).toEqual(['human-items'])
  expect([...shown]).toEqual(['human-items'])
  await $.tool.call({ tool: TOOL, action: 'append', id: 1, text: 'more' })
  const after = JSON.stringify(await pane.drawn())
  expect(after).toContain('#2 non-blocking, open: Pick a cache')
  expect(after).not.toContain('Pick a db')
  expect([...shown]).toEqual(['human-items'])
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('#1 non-blocking, open: Pick a db')
  expect(JSON.stringify(await band.drawn())).toContain('• #1')
  expect(opened).toEqual(['human-items'])
})

test('a reply typed into the terminal pane is sent through the undo window, and the agent is told it', async ($, on) => {
  const sent: string[] = []
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  await ui.input({ key: 'reply-1', text: 'Use sqlite' })
  await clock.advance(5000)
  expect(sent).toEqual([
    '#1 is done: Pick a db\nThe human replied on #1: Use sqlite\nIf that reply settles the ask, act on it, then remove the item. If the ask stands and you need more from the human, or they asked you something, append what you have to say to #1. If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item\'s earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange. After an append, or an update that sets something, the item is open for their next reply. Your own follow-up work never stays on the list.',
  ])
})

// A reply typed in the pane at 0, the pane showing the one item on the list, and its `send-1` pressed after `wait` ms.
const repliedInPane = async ($: Engine, on: On, wait: number) => {
  const { sent, debug } = sendNowKit(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  await pane.input({ key: 'reply-1', text: 'Use sqlite' })
  await clock.advance(wait)
  expect(sent).toEqual([])
  await pane.press({ key: 'send-1' })
  await clock.settle()
  return { sent, debug, clock, list: async () => String((await $.tool.call({ tool: TOOL, action: 'list' })).result) }
}

test('a typed reply\'s send now pressed at 490 ms sends the reply\'s notice at once, before any tick, and exactly once', async ($, on) => {
  const { sent, debug, clock, list } = await repliedInPane($, on, 490)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('The human replied on #1: Use sqlite')
  expect(await list()).toContain('#1 non-blocking, done-pending')
  expect(debug.filter(line => line.includes('refused'))).toEqual([])
  expect(debug.filter(line => line.includes('send now #1 at 490: done-waiting -> done-pending'))).toHaveLength(1)
  // The notice is named for the reply whose window ended (at 0), not for the press that ended it (at 490).
  expect(debug.filter(line => line.includes('sent #1 for press ')).map(line => /press (-?\d+)/.exec(line)?.[1])).toEqual(['0'])
  await clock.advance(10000)
  expect(sent).toHaveLength(1)
})

test('a typed reply\'s send now pressed at 489 ms sends nothing, leaves one refusal line for #1 in the debug log, and the window ends at the first tick at or after 3 s with one notice', async ($, on) => {
  const { sent, debug, clock, list } = await repliedInPane($, on, 489)
  expect(sent).toEqual([])
  const refusals = debug.filter(line => line.includes('refused'))
  expect(refusals).toHaveLength(1)
  expect(refusals[0]).toContain('send now #1 refused')
  expect(refusals[0]).toContain('done-waiting')
  expect(refusals[0]).toContain('489 ms')
  expect(await list()).toContain('#1 non-blocking, done-waiting')
  await clock.advance(2510)
  expect(sent).toEqual([])
  await clock.advance(1)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('The human replied on #1: Use sqlite')
  await clock.advance(10000)
  expect(sent).toHaveLength(1)
})

test('the pane drawn through the terminal\'s table while a typed reply\'s window is unchanged is the open item with its field\'s row taken by send now, the undo button and the reply, every button whole whatever the reply\'s length, and no other button holds a text', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 48, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  const kinds: [string, Record<string, unknown>][] = [
    ['a to-do', {}],
    ['a labelled to-do', { done: 'Ship it' }],
    ['a yes/no', { yesno: true }],
    ['a three-option decision', { options: [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }, { label: 'Use mysql' }] }],
  ]
  let id = 0
  for (const [name, extra] of kinds) {
    for (const text of ['Use sqlite for now', 'a reply much longer than the forty-eight columns of this pane '.repeat(4).trim()]) {
      id++
      await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', detail: 'Which store?', ...extra })
      const where = `${name}, a reply of ${text.length} characters`
      const rootOf = (tree: unknown): El => elementsOf(tree as El, 'Box').find(box => box.props?.key === `pane-${id}`) as El
      const open = rootOf(await pane.drawn())
      await pane.input({ key: `reply-${id}`, text })
      const replied = await pane.drawn()
      const root = rootOf(replied)
      // The one button that holds a text is send now, whole, in the one style; every other button is a label.
      const holders = elementsOf(replied as El, 'Button').filter(button => elementsOf(button, 'Text').length > 0)
      expect(holders.map(button => button.props?.key), where).toEqual([`send-${id}`])
      expect(shownOf(holders[0]), where).toBe('[send now]')
      expect(elementsOf(holders[0], 'Text')[0]?.props, where).toMatchObject({ color: 'green', bold: true, wrap: 'truncate-end' })
      // The last row: send now whole, the undo button whole, the reply in the one box that shrinks.
      const last = (root.children ?? []).at(-1) as El
      const [sendBox, undoBox, textBox, ...rest] = (last.children ?? []) as El[]
      expect(rest, where).toEqual([])
      expect([sendBox, undoBox, textBox].map(box => box?.props?.flexShrink), where).toEqual([0, 0, 1])
      expect(shownOf(sendBox), where).toBe('[send now]')
      expect(shownOf(undoBox), where).toBe(' [↶ 3s]')
      expect(elementsOf(undoBox, 'Button').map(button => button.props?.key), where).toEqual([`undo-${id}`])
      expect(shownOf(textBox), where).toBe(` ✓ replied: ${text}`)
      expect(elementsOf(textBox, 'Text')[0]?.props, where).toMatchObject({ color: 'green', bold: true, wrap: 'truncate-end' })
      // Every row above is the open item's, in its order and under its keys, and the field's is the only row that changed.
      const keys = (node: El): (string | undefined)[] => (node.children ?? []).map(child => (typeof child === 'string' ? undefined : child.props?.key))
      expect(keys(root).slice(0, -1), where).toEqual(keys(open).slice(0, -1))
      expect((root.children ?? []).length, where).toBe((open.children ?? []).length)
      await clock.advance(3000)
      await $.tool.call({ tool: TOOL, action: 'remove', id })
    }
  }
})

// The sentence that tells the agent how to re-ask an item whose ask has changed: a reply's notice, the steering, the tool description and the buttons note say it in these words.
const REASK = 'If the ask itself has changed, re-ask it with update: give its new title, detail and, for a decision, options, which replace its buttons whole. A re-ask, an update that changes both the title and the detail, clears the item\'s earlier exchange, so write the new detail as a standalone question that states the facts as known now, what that exchange settled included, and never points to, refers to or mentions the exchange.'

test('after a reply to a decision is sent, the agent\'s reframing append is answered with the buttons it left and the way to re-ask, a second append with none; the update that re-asks with four options redraws the pane and /todo with them, and the append after it is told nothing', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', detail: 'Which store?', options: [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }] })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  const buttons = async () => elementsOf((await pane.drawn()) as El, 'Button').filter(button => button.props?.key?.startsWith('answer-')).map(button => button.props?.label)
  const append = async (text: string) => (await $.tool.call({ tool: TOOL, action: 'append', id: 1, text })).result
  expect(await buttons()).toEqual(['[Use postgres (recommended)]', '[Use sqlite]'])
  await pane.input({ key: 'reply-1', text: 'What about scale?' })
  await clock.advance(5000)
  expect(await append('Scale changes the question. Pick one: 1. Sharded 2. Replicated 3. Managed 4. Keep sqlite')).toBe(
    `appended to #1 (its buttons are still [Use postgres (recommended)] [Use sqlite]. ${REASK})`,
  )
  // The pane still draws the old buttons, which the note named: only an update replaces them.
  expect(await buttons()).toEqual(['[Use postgres (recommended)]', '[Use sqlite]'])
  expect(await append('Say which you prefer.')).toBe('appended to #1')
  const four = [{ label: 'Sharded' }, { label: 'Replicated', recommended: true }, { label: 'Managed' }, { label: 'Keep sqlite' }]
  expect((await $.tool.call({ tool: TOOL, action: 'update', id: 1, title: 'Pick a store at scale', options: four })).result).toBe('updated #1')
  expect(await buttons()).toEqual(['[Replicated (recommended)]', '[Sharded]', '[Managed]', '[Keep sqlite]'])
  const printed = await $.command.run({ command: 'todo', args: '1', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(printed.text).toContain('  options:\n  1. Replicated (recommended)\n  2. Sharded\n  3. Managed\n  4. Keep sqlite\n')
  expect(await append('Replicated it is.')).toBe('appended to #1')
})

test('after a reply to a decision is sent, a re-ask with a new title, a new detail and four options is answered updated #1, the pane draws that question and its four buttons and none of the reply\'s words, and list prints no you: line', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', detail: 'Which store?', options: [{ label: 'Use sqlite' }, { label: 'Use postgres', recommended: true }] })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  const buttons = async () => elementsOf((await pane.drawn()) as El, 'Button').filter(button => button.props?.key?.startsWith('answer-')).map(button => button.props?.label)
  await pane.input({ key: 'reply-1', text: 'What about scale?' })
  await clock.advance(5000)
  // The reply is on the item before the re-ask: in the pane, and as a line of list.
  expect(JSON.stringify(await pane.drawn())).toContain('What about scale?')
  expect(String((await $.tool.call({ tool: TOOL, action: 'list' })).result)).toContain('  you: What about scale?')
  const four = [{ label: 'Sharded' }, { label: 'Replicated', recommended: true }, { label: 'Managed' }, { label: 'Keep sqlite' }]
  const reasked = await $.tool.call({ tool: TOOL, action: 'update', id: 1, title: 'Pick a store at scale', detail: 'Which store holds up at ten times the load?', options: four })
  expect(reasked.result).toBe('updated #1')
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('#1 non-blocking, open: Pick a store at scale')
  expect(drawn).toContain('Which store holds up at ten times the load?')
  expect(drawn).not.toContain('What about scale?')
  expect(await buttons()).toEqual(['[Replicated (recommended)]', '[Sharded]', '[Managed]', '[Keep sqlite]'])
  const listed = String((await $.tool.call({ tool: TOOL, action: 'list' })).result)
  expect(listed).toBe('#1 non-blocking, open: Pick a store at scale - Which store holds up at ten times the load?\n  option: Replicated (recommended)\n  option: Sharded\n  option: Managed\n  option: Keep sqlite')
  expect(listed).not.toContain('you:')
})

test('a re-ask of an open item the pane does not show leaves it unread in the band, and a re-ask of the item the pane shows is read at once', async ($, on) => {
  backlogRecord(on)
  const clock = mock.clock(on)
  mock.store(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db', detail: 'Which store?' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache', detail: 'Which cache?' })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  const drawn = async () => JSON.stringify(await band.drawn())
  // The pane shows #2 and then #1, reading each as it shows it, so the pane ends on #1 and the band marks neither item.
  await band.press({ key: 'title-2' })
  await band.press({ key: 'title-1' })
  expect(await drawn()).not.toMatch(/• #[12]/)
  await $.tool.call({ tool: TOOL, action: 'update', id: 2, title: 'Pick a cache store', detail: 'Which cache store holds up?' })
  await clock.advance(1)
  expect(await drawn()).toContain('• #2')
  expect(await drawn()).not.toContain('• #1')
  await $.tool.call({ tool: TOOL, action: 'update', id: 1, title: 'Pick a store at scale', detail: 'Which store holds up at ten times the load?' })
  await clock.advance(1)
  expect(await drawn()).toContain('• #2')
  expect(await drawn()).not.toContain('• #1')
})

// The restatement check reads the closing reply alone, and never sees the Claude list's writes. The write carries an open human item's topic
// and asks the human; only the reply decides whether the turn restated the item.
const CLAUDE_WRITE = [{ title: `Ask the human: ${RETRY}`, state: 'queued' }]

test('a turn whose Claude list write carries an open item\'s topic and whose closing reply neither carries it nor names the item raises no correction', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.tool.call({ tool: TODO_TOOL, entries: CLAUDE_WRITE })
  await end($, 'answer', 'The sync client is wired up and its tests pass.')
  expect(corrections(rows).length).toBe(0)
})

test('the same turn with a closing reply that restates the item\'s topic as an ask, without naming its id, raises the correction it raises with no Claude list write', async ($, on) => {
  const { rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: RETRY })
  await $.tool.call({ tool: TODO_TOOL, entries: CLAUDE_WRITE })
  const restating = `${RETRY} is undecided, please pick one.`
  await end($, 'answer', restating)
  expect(corrections(rows).length).toBe(1)
  expect(textOf(corrections(rows)[0] as SessionAppendInput)).toBe(correctionText([1]))
})

test('a band mounted at 120 columns draws the Claude column beside the human list once the agent writes the list, and drops it when the list is emptied', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  expect(JSON.stringify(await ui.drawn())).not.toContain('Agent TODO')
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const tree = await ui.drawn()
  expect(shownOf(tree as El)).toContain('Agent TODO 1 active, 1 queued')
  expect(shownOf(tree as El)).toContain('◐ Build it')
  // The widest row is `◐ Build it · no ETA`, 19 columns, so the column keeps its floor of 32 and the human list takes the rest of the 120.
  expect([boxes(tree).human?.props?.width, boxes(tree).column?.props?.width]).toEqual([88, 32])
  await $.tool.call({ tool: TODO_TOOL, entries: [] })
  expect(JSON.stringify(await ui.drawn())).not.toContain('Agent TODO')
})

// A drawn tree, as `drawn()` gives it, and the boxes a band lays side by side: the human list's, then the Claude column's.
type Drawn = { type: string; props?: { key?: string; width?: number; flexShrink?: number; paddingLeft?: number; paddingRight?: number; flexDirection?: string; label?: string }; children?: Drawn[] }
const boxes = (tree: unknown): { human: Drawn | undefined; column: Drawn | undefined } => {
  const [human, column] = (tree as Drawn).children ?? []
  return { human, column }
}

test('a band mounted at 96, 120 and 155 columns sets the human list\'s box and the Claude column\'s at the width rule\'s widths, the human box padded one column on its right and the Claude box one on its left; a list drawn alone has no padding', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 96 } })
  const checkBoxes = async (cases: readonly (readonly [number, number, number])[]): Promise<void> => {
    for (const [columns, human, claude] of cases) {
      await band.redraw({ ...BAND_PROPS, bodyColumns: columns })
      const tree = await band.drawn()
      expect((tree as Drawn).props?.width, `${columns}`).toBe(columns)
      const { human: left, column } = boxes(tree)
      expect(left?.props, `${columns}`).toMatchObject({ width: human, paddingRight: 1 })
      expect(left?.props?.paddingLeft, `${columns}`).toBeUndefined()
      expect(column?.props, `${columns}`).toMatchObject({ width: claude, paddingLeft: 1 })
      expect(column?.props?.paddingRight, `${columns}`).toBeUndefined()
    }
  }
  // The widest row is `◐ Build it · no ETA`, 19 columns, so the column keeps its floor of 32 at every band and the human list takes the rest.
  await checkBoxes([[96, 64, 32], [120, 88, 32], [155, 123, 32]])
  // A longer step gives the column the width its row needs, within the width it had: `◐ M16 run 1 and 2 with tuner · ~1 h` is 35 columns and its margin 36, and a row of 89 is cut at the 56 and 77 the column had.
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'M16 run 1 and 2 with tuner', state: 'in_flight', eta: '~1 h' }, { title: 'Test it', state: 'queued' }] })
  await checkBoxes([[96, 64, 32], [120, 84, 36], [155, 119, 36]])
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'x'.repeat(78), state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  await checkBoxes([[96, 64, 32], [120, 64, 56], [155, 78, 77]])
  // Under 96 columns the Claude column hides and the human list is drawn alone: no padding on any box.
  await band.redraw({ ...BAND_PROPS, bodyColumns: 90 })
  expect(JSON.stringify(await band.drawn())).not.toContain('padding')
})

test('the Claude column drawn alone, with no human items, keeps its whole box with no padding: as wide as its widest step row, 35 at 120 columns, and 32 at 40', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'M16 run 1 and 2 with tuner', state: 'in_flight', eta: '~1 h' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  for (const [columns, claude] of [[120, 35], [40, 32]] as const) {
    await band.redraw({ ...BAND_PROPS, bodyColumns: columns })
    const tree = await band.drawn()
    expect((tree as Drawn).children, `${columns}`).toHaveLength(1)
    expect((tree as Drawn).children?.[0]?.props, `${columns}`).toMatchObject({ width: claude })
    expect(JSON.stringify(tree), `${columns}`).not.toContain('padding')
  }
})

// The mod's pane as the engine keeps it: opened by the mod, listed by `ui.panes` while it is in the set, and dropped by the test as the engine would. The
// Pane drawing a test mounts says where the surface seated it.
const paneRecord = (on: On) => {
  const shown = new Set<string>()
  on('ui.open', (_$, e) => {
    shown.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [...shown].map(id => ({ id, title: id, isShown: true, hasKeyboard: false, isFocused: false, isPlaced: true }) as UiPane) }))
  return shown
}
const PANE_PROPS = { title: 'Items for you', isFocused: true, bodyColumns: 48, placement: 'dock' as 'dock' | 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} }
const within = (node: Drawn | undefined, text: string): boolean => JSON.stringify(node).includes(text)

test('a band of 52 columns draws the human list 20 wide beside the Claude column 32 wide once the mod\'s pane is open and its surface has drawn it as a dock, with no other event, and drops it when the engine no longer lists the pane', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const shown = paneRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Ship' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 52 } })
  expect(JSON.stringify(await band.drawn())).not.toContain('Agent TODO')
  // The press opens the pane. Until its drawing says where it sits, the band has no dock.
  await band.press({ key: 'title-1' })
  expect(JSON.stringify(await band.drawn())).not.toContain('Agent TODO')
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: PANE_PROPS })
  const { human, column } = boxes(await band.drawn())
  expect(human?.props?.width).toBe(20)
  expect(within(human, 'Ship')).toBe(true)
  expect(within(human, 'Agent TODO')).toBe(false)
  expect(column?.props?.width).toBe(32)
  expect(shownOf(column)).toContain('Agent TODO 1 active, 0 queued')
  // The pane seen as a dock stays one while it is open, drawn in another placement or not.
  await pane.redraw({ ...PANE_PROPS, placement: 'inline' })
  expect(within(boxes(await band.drawn()).column, 'Agent TODO')).toBe(true)
  // The engine drops the pane with no close the mod hears, and the band is drawn again at the width that gives.
  shown.clear()
  await band.redraw()
  expect(JSON.stringify(await band.drawn())).not.toContain('Agent TODO')
})

test('a close another plugin refuses leaves the pane docked: a band drawn alone while the close was in flight draws both lists again, with no other event', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const shown = paneRecord(on)
  let redraw: () => Promise<void> = async () => {}
  on('ui.close', async () => {
    // The engine's list does not show the pane while the close runs, and the band is drawn then.
    shown.delete('human-items')
    await redraw()
    shown.add('human-items')
    return { deny: 'kept open by another plugin' }
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 52 } })
  redraw = () => band.redraw()
  await band.press({ key: 'title-1' })
  await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: PANE_PROPS })
  expect(within(boxes(await band.drawn()).column, 'Agent TODO')).toBe(true)
  // A second press, on the item the pane shows, asks to close it.
  await band.press({ key: 'title-1' })
  expect(within(boxes(await band.drawn()).column, 'Agent TODO')).toBe(true)
})

// The band's rows as the terminal's element table gives them: nodes of `{ type, props, children }`, a Text's children its strings.
type El = { type?: string; props?: { key?: string; width?: number; flexShrink?: number; paddingLeft?: number; paddingRight?: number; flexDirection?: string; label?: string; color?: string; backgroundColor?: string; wrap?: string; dimColor?: boolean; bold?: boolean; plain?: boolean }; children?: (El | string)[] }
const elementsOf = (node: El | string | undefined, type: string): El[] =>
  node === undefined || typeof node === 'string' ? [] : [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap(child => elementsOf(child, type))]
// What a subtree shows: its text and its buttons' labels, in drawing order; a button with no label shows its children's text.
const shownOf = (node: El | string | undefined): string =>
  node === undefined ? '' : typeof node === 'string' ? node : node.type === 'Button' && node.props?.label !== undefined ? String(node.props.label) : (node.children ?? []).map(shownOf).join('')
const rowElement = (tree: unknown, id: number): El | undefined => elementsOf(tree as El, 'Box').find(box => box.props?.key === `item-${id}`)
// A row is one line: its cells are its prefix, its title and its control, side by side.
const cellsOf = (row: El): El[] => (row.children ?? []).filter((cell): cell is El => typeof cell !== 'string')

const UNDO3 = '[↶ 3s]'
const control = (before: string, answer = '', after = ''): Control => ({ before, answer, after })
// A pressed control as the band says it: its mark, the answer, and its undo button after a space when there is an answer.
const said = (answer: string, mark = '✓'): Control => control(`${mark} `, answer, answer === '' ? UNDO3 : ` ${UNDO3}`)
const REPLIED = control('✓ replied ', '', UNDO3)

// An id's five kinds of row as the sweep adds them, the decision first (the pane shows the first item), then a plain to-do, a to-do labelled at the maximum
// width, a yes/no, and a plain to-do whose title holds a line break, each with a title longer than the narrowest lists.
const SWEEP_TITLE = 'Review the deliberately long wrapping title of the first plain to-do item here and then some more words so that it is cut'
const SWEEP_BROKEN = 'Ask the owner first\nthen the one who wrote the long title that is cut in a narrow list'
const SWEEP_LABEL = 'Go with sqlite for cache'
const SWEEP_OPTION = 'Use sqlite for the cache'

// The armed controls a press of a to-do, a labelled to-do or a yes/no draws while its window is unchanged, in a row laid out at the ladder's first two rungs: the pressed
// button as the open control has it, the other mark of a yes/no as blank cells of its width (so the undo button starts on one column whichever mark was pressed), then a
// space and the undo button.
const ARMED_PLAIN = control('[✓]', '', ` ${UNDO3}`)
const ARMED_LABELLED = control('[✓ ', SWEEP_LABEL, `] ${UNDO3}`)
const ARMED_YES = control('[✓]    ', '', ` ${UNDO3}`)
const ARMED_NO = control('    [✗]', '', ` ${UNDO3}`)

// A kind of row: the title it is added with, its marker after the title, its open control, the controls its press can say (the armed ones among them, which the
// layout reserves), the index of the one the sweep presses, whether the sweep then replaces that press with a reply, and the armed control its press draws (none for a
// decision, which the band has no buttons for) with the label of its pressed button (`#`: the cut label). `openKeys`: the keys of the open control's buttons, and `markKey`:
// the key the pressed control's button and the sent row's check are drawn under (`#`: the id).
type SweepKind = {
  name: string
  title: string
  marker: string
  open: Control
  pressed: Control[]
  answered: number
  replies: boolean
  armed: Control | null
  armedLabel: string
  openKeys: string[]
  markKey: string
}
const SWEEP_KINDS: SweepKind[] = [
  { name: 'a decision', title: SWEEP_TITLE, marker: ' […]', open: control(''), pressed: [said(SWEEP_OPTION), said('Use postgres'), REPLIED], answered: 0, replies: true, armed: null, armedLabel: '', openKeys: [], markKey: 'done-#' },
  { name: 'a plain to-do', title: SWEEP_TITLE, marker: '', open: control('[✓]'), pressed: [said(''), REPLIED, ARMED_PLAIN], answered: 0, replies: false, armed: ARMED_PLAIN, armedLabel: '[✓]', openKeys: ['done-#'], markKey: 'done-#' },
  {
    name: 'a labelled to-do',
    title: SWEEP_TITLE,
    marker: '',
    open: control('[✓ ', SWEEP_LABEL, ']'),
    pressed: [said(SWEEP_LABEL), REPLIED, ARMED_LABELLED],
    answered: 0,
    replies: false,
    armed: ARMED_LABELLED,
    armedLabel: '[✓ #]',
    openKeys: ['done-#'],
    markKey: 'done-#',
  },
  {
    name: 'a yes/no',
    title: SWEEP_TITLE,
    marker: '',
    open: control('[✓] [✗]'),
    pressed: [said('yes'), said('no', '✗'), REPLIED, ARMED_YES, ARMED_NO],
    answered: 0,
    replies: false,
    armed: ARMED_YES,
    armedLabel: '[✓]',
    openKeys: ['yes-#', 'no-#'],
    markKey: 'yes-#',
  },
  {
    name: 'a plain to-do with a line break in its title',
    title: SWEEP_BROKEN,
    marker: '',
    open: control('[✓]'),
    pressed: [said(''), REPLIED, ARMED_PLAIN],
    answered: 0,
    replies: false,
    armed: ARMED_PLAIN,
    armedLabel: '[✓]',
    openKeys: ['done-#'],
    markKey: 'done-#',
  },
]
type Phase = 'open' | 'pressed' | 'replied' | 'sent'

// The row's texts for the layout, from the kind and the digits of its id: the line break in a title is one space.
const textsOf = (kind: SweepKind, id: number): RowTexts => ({
  prefix: `  #${id} `,
  title: kind.title.replace(/\s*\n\s*/g, ' '),
  marker: kind.marker,
  open: kind.open,
  pressed: kind.pressed,
  squeezed: `✓ ${UNDO3}`,
  sent: '✓ sent',
})

// A title cut by hand at its room, ASCII: whole, or the start that leaves a column for the ellipsis, a decision's marker kept whole after it where the room
// holds both.
const labelBy = (title: string, marker: string, room: number): string => {
  if (title.length + marker.length <= room) return title + marker
  if (marker !== '' && room >= marker.length + 1) return `${title.slice(0, room - marker.length - 1)}…${marker}`
  return `${title}${marker}`.slice(0, room - 1) + '…'
}

// What the control shows after its space in a phase: the open control, an armed one with its label cut as the open control's is, a pressed one with its answer cut to the
// layout's answer box (the squeezed `✓ [↶ 3s]` where the layout squeezes), the reply, or `✓ sent`.
const controlShows = (kind: SweepKind, phase: Phase, laid: RowLayout): string => {
  if (phase === 'sent') return '✓ sent'
  if (phase === 'open') return `${kind.open.before}${laid.open.text}${kind.open.after}`
  if (laid.rung === 3) return `✓ ${UNDO3}`
  if (kind.armed !== null) return `${kind.armed.before}${laid.pressed[kind.pressed.indexOf(kind.armed)]?.text}${kind.armed.after}`
  const at = phase === 'replied' && kind.replies ? kind.pressed.indexOf(REPLIED) : kind.answered
  const one = kind.pressed[at] as Control
  return `${one.before}${laid.pressed[at]?.text}${one.after}`
}

// What a row drew in its open phase, which every later phase draws again: a press, an undo and the window's end move neither the title's label nor the
// control cell's width. Keyed by the drawing (the ids and the band) and the row's id.
type Drawing = Map<string, { label: string; control: number }>

// Each row of a band drawn through the terminal's table at `layout` columns of room, as one line of three cells: the prefix, the title's button in a box that
// shrinks, and the control's cell of the layout's width at its start; and the pieces add up to the layout. `rungs` collects the rung of the ladder each row drew at.
// `squeezed`: the list is a squeezed one, whose rows start the ladder at its third rung. No button holds a text, save the pressed button of an armed row (a pressed
// to-do or yes/no at the ladder's first two rungs), whose one text child is its label, green bold and set never to wrap; its buttons are the open key's and the undo
// button under `undo-<id>`, and a sent row keeps both keys, drawn `✓ sent`.
const checkSweepRows = (tree: unknown, layout: number, ids: Record<string, number>, phase: Phase, drawing: string, first: Drawing, rungs: Set<number>, squeezed = false): void => {
  const where = `${phase}, ${drawing}`
  const armedButtons = new Set<El>()
  for (const kind of SWEEP_KINDS) {
    const id = ids[kind.name] as number
    const name = `${where}, ${kind.name} #${id}`
    const row = rowElement(tree, id)
    expect(row, name).toBeDefined()
    expect(row?.props?.flexDirection, name).toBeUndefined()
    const cells = cellsOf(row as El)
    expect(cells.map(cell => cell.type), name).toEqual(['Box', 'Box', 'Box'])
    const [prefix, titleCell, controlCell] = cells as [El, El, El]
    const prefixColumns = displayColumns(shownOf(prefix))
    expect(prefix.props, name).toMatchObject({ flexShrink: 0 })
    expect(prefixColumns, name).toBe(String(id).length + 4)
    const texts = textsOf(kind, id)
    const laid = rowLayout(texts, layout, squeezed)
    rungs.add(laid.rung)
    // The title: its button in a box that shrinks, the button's label the one-line title cut to the room the prefix and the control cell leave it.
    expect(titleCell.props, name).toMatchObject({ flexShrink: 1 })
    expect((titleCell.children ?? []).map(child => (typeof child === 'string' ? child : child.type)), name).toEqual(['Button'])
    const label = shownOf(titleCell)
    expect(elementsOf(titleCell, 'Button')[0]?.props?.key, name).toBe(`title-${id}`)
    expect(label, name).toBe(laid.title)
    expect(label, name).toBe(labelBy(texts.title, texts.marker, laid.room))
    expect(displayColumns(label), name).toBeLessThanOrEqual(laid.room)
    // The control cell: the layout's width, never shrunk; the pieces add up to the list's layout width.
    expect(controlCell.props, name).toMatchObject({ flexShrink: 0, width: laid.control })
    expect(prefixColumns + laid.room + Number(controlCell.props?.width), name).toBe(layout)
    if (phase === 'open') first.set(`${drawing}, #${id}`, { label, control: laid.control })
    else expect(first.get(`${drawing}, #${id}`), name).toEqual({ label, control: laid.control })
    // The state's control after one space at the cell's start; a decision still open draws none.
    const want = controlShows(kind, phase, laid)
    const kids = controlCell.children ?? []
    if (want === '') {
      expect(kids, name).toEqual([])
    } else {
      expect(shownOf(kids[0]), name).toBe(' ')
      expect(shownOf(controlCell), name).toBe(` ${want}`)
      expect(displayColumns(shownOf(controlCell)), name).toBeLessThanOrEqual(laid.control)
    }
    // An open labelled to-do is one button, its label `[✓ `, the cut label and `]`.
    if (phase === 'open' && kind.open.answer !== '') {
      const buttons = elementsOf(controlCell, 'Button')
      expect(buttons.map(button => button.props?.label), name).toEqual([`${kind.open.before}${laid.open.text}${kind.open.after}`])
    }
    // The buttons of the control cell, by key: the open control's; an armed row's pressed button under the open key, then the undo button; a pressed text's undo button alone;
    // a sent row's check under the key its pressed control was drawn under, then `sent` under the undo key.
    const armed = (phase === 'pressed' || phase === 'replied') && kind.armed !== null && laid.rung !== 3
    const keysOf = (templates: string[]): string[] => templates.map(template => template.replace('#', String(id)))
    const buttons = elementsOf(controlCell, 'Button')
    const wantKeys = phase === 'open' ? keysOf(kind.openKeys) : phase === 'sent' || armed ? keysOf([kind.markKey, 'undo-#']) : keysOf(['undo-#'])
    expect(
      buttons.map(button => button.props?.key),
      name,
    ).toEqual(wantKeys)
    if (phase === 'sent') {
      expect(
        buttons.map(button => [button.props?.label, button.props?.dimColor]),
        name,
      ).toEqual([['✓', true], ['sent', true]])
    }
    // A pressed answer sits in a box of the layout's answer width holding the cut answer; the squeezed control, a reply and `✓ sent` have none. An armed row has the one box
    // of its pressed button, as wide as the label and never shrunk, and the button's one text child.
    const at = phase === 'replied' && kind.replies ? kind.pressed.indexOf(REPLIED) : kind.answered
    const answered = phase === 'pressed' || phase === 'replied' ? (kind.pressed[at] as Control).answer !== '' && laid.rung !== 3 && kind.armed === null : false
    const answerBoxes = elementsOf(controlCell, 'Box').filter(box => box !== controlCell && box.props?.width !== undefined)
    if (armed) {
      const label = kind.armedLabel.replace('#', laid.open.text)
      const pressedButton = buttons[0] as El
      armedButtons.add(pressedButton)
      expect(answerBoxes.length, name).toBe(1)
      expect(answerBoxes[0]?.props, name).toMatchObject({ width: displayColumns(label), flexShrink: 0 })
      expect(answerBoxes[0]?.children, name).toEqual([pressedButton])
      expect(pressedButton.props?.plain, name).toBe(true)
      expect(pressedButton.children, name).toHaveLength(1)
      const text = (pressedButton.children ?? [])[0] as El
      expect(text.type, name).toBe('Text')
      expect(text.props, name).toMatchObject({ color: 'green', bold: true, wrap: 'truncate-end' })
      expect(shownOf(text), name).toBe(label)
    } else if (answered) {
      expect(answerBoxes.length, name).toBe(1)
      expect(answerBoxes[0]?.props, name).toMatchObject({ width: laid.pressed[at]?.box, flexShrink: 0 })
      expect(shownOf(answerBoxes[0]), name).toBe(laid.pressed[at]?.text)
    } else {
      expect(answerBoxes, name).toEqual([])
    }
  }
  // No button holds a text but an armed row's pressed button.
  for (const button of elementsOf(tree as El, 'Button')) {
    if (elementsOf(button, 'Text').length > 0) expect(armedButtons.has(button), `${where}: ${String(button.props?.key)} holds a text and is no armed control`).toBe(true)
  }
}

// Ids up to `to` taken by items that are then removed, so the next add gets id `to`.
const skipIds = async ($: Engine, from: number, to: number): Promise<void> => {
  for (let id = from; id < to; id++) await $.tool.call({ tool: TOOL, action: 'add', title: 'skipped' })
  for (let id = from; id < to; id++) await $.tool.call({ tool: TOOL, action: 'remove', id })
}

test('the band drawn through the terminal\'s table, with every kind of control at an id of one to three digits, open, pressed, replied and sent, draws each row as one line of its prefix, its title cut to its room and a control cell of one width in every state, in lists of 20 to 155 columns', { timeoutMs: 60000 }, async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const tall = { ...BAND_PROPS, maxRows: 400, scroll: { offset: 0, bodyRows: 400 } }
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: tall })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { title: 'Items for you', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  const widths = [20, 21, 22, 23, 24, 31, 40, 52, 56, 63, 64, 70, 95, 96, 97, 105, 120, 155]
  const firstDrawn: Drawing = new Map()
  const rungs = new Set<number>()
  let next = 1
  for (const first of [1, 10, 100]) {
    await skipIds($, next, first)
    const ids = Object.fromEntries(SWEEP_KINDS.map((kind, k) => [kind.name, first + k]))
    const [decision, plain, labelled, yesno, broken] = SWEEP_KINDS.map(kind => ids[kind.name] as number) as [number, number, number, number, number]
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, options: [{ label: SWEEP_OPTION, recommended: true }, { label: 'Use postgres' }] })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, done: SWEEP_LABEL })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, yesno: true })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_BROKEN })
    next = first + SWEEP_KINDS.length
    const check = async (phase: Phase): Promise<void> => {
      for (const columns of widths) {
        await band.redraw({ ...tall, bodyColumns: columns })
        const tree = await band.drawn()
        const drawing = `ids from ${first}, band of ${columns}`
        const where = `${phase}, ${drawing}`
        // Two lists from 96 columns, each box at the width rule's, the human one padded on its right and the Claude one on its left; below that the human
        // list alone, with no width and no padding of its own. The list's widest row is `◐ Build it · no ETA`, 19 columns, so the column is its floor of 32.
        const column = 32
        const twoLists = columns >= 96
        if (twoLists) {
          const { human, column: claude } = boxes(tree)
          expect((tree as Drawn).props?.width, where).toBe(columns)
          expect(human?.props, where).toMatchObject({ width: columns - column, paddingRight: 1 })
          expect(claude?.props, where).toMatchObject({ width: column, paddingLeft: 1 })
        } else {
          expect((tree as Drawn).props?.width, where).toBeUndefined()
          expect((tree as Drawn).props?.paddingRight, where).toBeUndefined()
        }
        checkSweepRows(tree, twoLists ? columns - column - 1 : columns, ids, phase, drawing, firstDrawn, rungs)
      }
    }
    await check('open')
    // The three band controls pressed, and the decision's option pressed in the pane: each says its answer beside its undo button.
    await band.press({ key: `done-${plain}` })
    await band.press({ key: `done-${labelled}` })
    await band.press({ key: `yes-${yesno}` })
    await band.press({ key: `done-${broken}` })
    await pane.press({ key: `answer-${decision}-0` })
    await check('pressed')
    // The decision's press undone and replaced by a reply typed in the pane, which a pressed control names as `✓ replied`.
    await band.press({ key: `undo-${decision}` })
    await pane.input({ key: `reply-${decision}`, text: 'Not yet' })
    await check('replied')
    // The windows end: every press is sent.
    await clock.advance(3000)
    await check('sent')
    for (let id = first; id < next; id++) await $.tool.call({ tool: TOOL, action: 'remove', id })
  }
  // The lists run from rows that keep every control whole to rows squeezed to the mark and the undo button.
  expect([...rungs].sort()).toEqual([1, 2, 3])
})

test('the summary row drawn through the terminal\'s table is one line cut at the list\'s layout width with an ellipsis, in its warning box, with the count of what the rows left folded', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  for (let k = 1; k <= 8; k++) await $.tool.call({ tool: TOOL, action: 'add', title: `Blocking ask ${k}`, blocking: true })
  for (let k = 1; k <= 3; k++) await $.tool.call({ tool: TOOL, action: 'add', title: `Other ask ${k}` })
  const props = { ...BAND_PROPS, maxRows: 9 }
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props })
  for (const columns of [20, 22, 23, 24, 25, 26, 30, 40, 80, 120]) {
    await band.redraw({ ...props, bodyColumns: columns })
    const tree = await band.drawn()
    const where = `band of ${columns}`
    // The header takes the lines its count wraps to beside the chip, the stamp of the last add after the counts (`just now`: the clock has not moved), the summary one: the rest of the 9 rows
    // are items, the blocking ones first. The stamped count wraps to 5 lines at 20 columns, which leaves 3 items, and to one from 40.
    const shown = elementsOf(tree as El, 'Box').filter(box => String(box.props?.key).startsWith('item-')).length
    expect(shown, where).toBe(9 - headerLines(' Human TODO ', ' 11 open · updated just now ', columns) - 1)
    expect(shown, where).toBeGreaterThanOrEqual(3)
    const more = elementsOf(tree as El, 'Button').find(button => button.props?.key === 'band-more')
    const summary = `+${8 - shown} blocking · +3 more […]`
    const label = more?.props?.label
    expect(label, where).toBe(summary.length <= columns ? summary : `${summary.slice(0, columns - 1)}…`)
    expect(displayColumns(String(label)), where).toBeLessThanOrEqual(columns)
    const holder = elementsOf(tree as El, 'Box').find(box => (box.children ?? []).some(child => typeof child !== 'string' && child.props?.key === 'band-more'))
    expect(holder?.props?.backgroundColor, where).toBe('warning')
    expect(elementsOf(more, 'Text'), where).toEqual([])
  }
})

test('a band mounted at 104 columns draws each row as one line in the 69 columns its list of 70 keeps: the prefix, a title cut to the room the control column leaves it, and the control cell, and a press moves neither', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', term: 'Mr Longest Term Ever', title: 'Review the deliberately long wrapping title of the first plain to-do item here' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Second to-do with a labelled control and a wrapping title too', done: 'Approve the migration ok' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Is the third item a yes or no question that wraps', yesno: true })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a decision with options that wraps as well', options: [{ label: 'Alpha', recommended: true }, { label: 'Beta' }] })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Writing the probe step', state: 'in_flight' }, { title: 'Second step in flight', state: 'in_flight' }, { title: 'Queued one', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 104 } })
  const cells = async (id: number): Promise<El[]> => cellsOf(rowElement(await band.drawn(), id) as El)
  const tree = await band.drawn()
  // The rows were captured in a human list of 70 columns. The Claude column is as wide as its widest row needs, `◐ Writing the probe step · no ETA`, 33 columns, and the one column it keeps
  // empty: 34, which leaves the list of 70 in a band of 104.
  expect(boxes(tree).human?.props).toMatchObject({ width: 70, paddingRight: 1 })
  expect(boxes(tree).column?.props).toMatchObject({ width: 34, paddingLeft: 1 })
  // The unread mark and the id take 5. #1, #3 and #4 have a control column of 17 (the reply's `✓ replied [↶ 3s]` and the space before it), leaving their
  // titles 47 of the 69. #2's label of 24 columns makes its armed control `[✓ Approve the migration ok] [↶ 3s]`, so 36 with the space, leaving its title 28.
  const want: [number, number, string][] = [
    [1, 17, 'Review the deliberately long wrapping title of…'],
    [2, 36, 'Second to-do with a labelle…'],
    [3, 17, 'Is the third item a yes or no question that wr…'],
    [4, 17, 'Pick a decision with options that wraps as… […]'],
  ]
  for (const [id, controlColumn, label] of want) {
    const [prefix, title, controlCell] = (await cells(id)) as [El, El, El]
    expect(displayColumns(shownOf(prefix)), `#${id}`).toBe(5)
    expect(controlCell.props?.width, `#${id}`).toBe(controlColumn)
    expect(shownOf(title), `#${id}`).toBe(label)
    expect(5 + displayColumns(label) + controlColumn, `#${id}`).toBe(69)
  }
  expect(shownOf((await cells(2))[2])).toBe(' [✓ Approve the migration ok]')
  // Pressed, #2's armed control is its label in the button the press was made on, beside the undo button; its title and its control cell are as they were.
  await band.press({ key: 'done-2' })
  const pressed = (await cells(2)) as [El, El, El]
  expect(shownOf(pressed[1])).toBe('Second to-do with a labelle…')
  expect(pressed[2].props?.width).toBe(36)
  expect(shownOf(pressed[2])).toBe(' [✓ Approve the migration ok] [↶ 3s]')
  expect(elementsOf(pressed[2], 'Button').map(button => button.props?.key)).toEqual(['done-2', 'undo-2'])
})

test('a band mounted at 40 columns counts a family of four as 2 columns: a title of families gets the room the layout gives and is cut at a whole family, and a pressed answer of one family gets a box 2 columns wide', async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466)
  await $.tool.call({ tool: TOOL, action: 'add', title: family.repeat(20), done: family })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 40 } })
  const cells = async (): Promise<El[]> => cellsOf(rowElement(await band.drawn(), 1) as El)
  // The prefix takes 5; the title keeps the 40 less the prefix and the control column, and shows as many whole families as leave a column for the ellipsis.
  const [, title, controlCell] = (await cells()) as [El, El, El]
  const room = 40 - 5 - Number(controlCell.props?.width)
  expect(shownOf(title)).toBe(`${family.repeat(Math.floor((room - 1) / 2))}…`)
  expect(displayColumns(shownOf(title))).toBe(2 * Math.floor((room - 1) / 2) + 1)
  // Pressed, the armed control is the label in the pressed button's box, which counts the family as 2 columns and the brackets and the check as 4 more; the title and the
  // control cell are as they were.
  await band.press({ key: 'done-1' })
  const armed = (await cells()) as [El, El, El]
  expect(shownOf(armed[1])).toBe(shownOf(title))
  expect(armed[2].props?.width).toBe(controlCell.props?.width)
  const armedBox = elementsOf(armed[2], 'Box').find(one => one !== armed[2] && one.props?.width !== undefined)
  expect(armedBox?.props?.width).toBe(6)
  expect(shownOf(armedBox)).toBe(`[✓ ${family}]`)
  // Once the agent adds a turn to the window it is a changed one, whose control is the pressed text: the answer in a box 2 columns wide.
  await $.tool.call({ tool: TOOL, action: 'append', id: 1, text: 'It needs a file.' })
  const pressed = (await cells()) as [El, El, El]
  const box = elementsOf(pressed[2], 'Box').find(one => one !== pressed[2] && one.props?.width !== undefined)
  expect(box?.props?.width).toBe(2)
  expect(shownOf(box)).toBe(family)
})

test('beside the docked pane the band drawn through the terminal\'s table in bands of 52 to 95 columns squeezes the human list: every kind of control at an id of one to three digits, open, pressed, replied and sent, draws each row as one line of its prefix, its title cut to its room and a control cell of one width in every state, every pressed control its mark and undo button, under a header of two lines; at 96 the same rows are not squeezed', { timeoutMs: 60000 }, async ($, on) => {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const clock = mock.clock(on)
  mock.store(on)
  paneRecord(on)
  // An item that stays open, so the pane has an item to move on to as the sweep's windows end, and so stays open in the dock.
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Anchor' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const tall = { ...BAND_PROPS, maxRows: 400, scroll: { offset: 0, bodyRows: 400 } }
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...tall, bodyColumns: 52 } })
  // The press opens the pane, and the pane's drawing as a dock is what lets the band draw both lists at 52.
  await band.press({ key: 'title-1' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: PANE_PROPS })
  const widths = [52, 53, 56, 63, 64, 70, 95, 96]
  const firstDrawn: Drawing = new Map()
  const squeezedRungs = new Set<number>()
  const otherRungs = new Set<number>()
  let next = 2
  for (const first of [2, 10, 100]) {
    await skipIds($, next, first)
    const ids = Object.fromEntries(SWEEP_KINDS.map((kind, k) => [kind.name, first + k]))
    const [decision, plain, labelled, yesno, broken] = SWEEP_KINDS.map(kind => ids[kind.name] as number) as [number, number, number, number, number]
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, options: [{ label: SWEEP_OPTION, recommended: true }, { label: 'Use postgres' }] })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, done: SWEEP_LABEL })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, yesno: true })
    await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_BROKEN })
    next = first + SWEEP_KINDS.length
    const check = async (phase: Phase): Promise<void> => {
      for (const columns of widths) {
        await band.redraw({ ...tall, bodyColumns: columns })
        const tree = await band.drawn()
        const drawing = `ids from ${first}, band of ${columns}`
        const where = `${phase}, ${drawing}`
        // Both lists at every width here, the pane being docked: each box at the width rule's, the human one padded on its right and the Claude one on its left. The list's widest row is
        // `◐ Build it · no ETA`, 19 columns, so the column is its floor of 32.
        const column = 32
        const { human, column: claude } = boxes(tree)
        expect((tree as Drawn).props?.width, where).toBe(columns)
        expect(human?.props, where).toMatchObject({ width: columns - column, paddingRight: 1 })
        expect(claude?.props, where).toMatchObject({ width: column, paddingLeft: 1 })
        // Under 96 the human list is squeezed, and its header is the chip on one line and the count under it, each set to cut at its end.
        const squeezed = columns < 96
        const header = human?.children?.[0]
        if (squeezed) {
          expect(header?.props?.flexDirection, where).toBe('column')
          expect(header?.children, where).toHaveLength(2)
          expect(shownOf(header?.children?.[0]), where).toBe(' Human TODO ')
          expect(shownOf(header?.children?.[1]), where).toMatch(/^ \d+ open/)
          for (const line of header?.children ?? []) expect(JSON.stringify(line), where).toContain('"wrap":"truncate-end"')
        } else {
          expect(header?.props?.flexDirection, where).toBeUndefined()
          expect(JSON.stringify(header), where).not.toContain('"wrap"')
        }
        checkSweepRows(tree, columns - column - 1, ids, phase, drawing, firstDrawn, squeezed ? squeezedRungs : otherRungs, squeezed)
      }
    }
    await check('open')
    // Pressed, the decision's option in the pane (the band's title opens the decision there first), and replied, as the sweep above does.
    await band.press({ key: `title-${decision}` })
    await band.press({ key: `done-${plain}` })
    await band.press({ key: `done-${labelled}` })
    await band.press({ key: `yes-${yesno}` })
    await band.press({ key: `done-${broken}` })
    await pane.press({ key: `answer-${decision}-0` })
    await check('pressed')
    await band.press({ key: `undo-${decision}` })
    await pane.input({ key: `reply-${decision}`, text: 'Not yet' })
    await check('replied')
    await clock.advance(3000)
    // The window that ends on the decision the pane shows moves the pane on to the anchor, the one item left open. The pane's record keeps a pane it is told to close, so
    // the band drawn beside it would not tell a close from a move; the pane's own drawing does.
    expect(JSON.stringify(await pane.drawn())).toContain('#1 non-blocking, open: Anchor')
    await check('sent')
    for (let id = first; id < next; id++) await $.tool.call({ tool: TOOL, action: 'remove', id })
  }
  // Every row of a band under 96 is at the ladder's third rung, and the rows at 96 are not.
  expect([...squeezedRungs]).toEqual([3])
  expect(otherRungs.has(3)).toBe(false)
})

test('beside the docked pane a band the engine gives 3, 2 or 1 rows draws its header as two lines and the summary row, as the chip alone and the summary row on its warning fill, or as the chip alone, the stamped Claude column folding the list one row earlier than it did', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  paneRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Ship the cache layer for everyone', blocking: true })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }] })
  const props = { ...BAND_PROPS, bodyColumns: 52 }
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props })
  await band.press({ key: 'title-1' })
  await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: PANE_PROPS })
  const check = async (maxRows: number, lines: number, hasSummary: boolean): Promise<void> => {
    await band.redraw({ ...props, maxRows })
    const tree = await band.drawn()
    const where = `maxRows ${maxRows}`
    const { human } = boxes(tree)
    expect(human?.props?.width, where).toBe(20)
    expect(human?.children?.[0]?.children, where).toHaveLength(lines)
    expect(human?.children?.length, where).toBe(hasSummary ? 2 : 1)
    expect(elementsOf(tree as El, 'Button').filter(button => String(button.props?.key).startsWith('title-')), where).toEqual([])
    const more = elementsOf(tree as El, 'Button').find(button => button.props?.key === 'band-more')
    expect(more?.props?.label, where).toBe(hasSummary ? '+1 blocking · +1 m…' : undefined)
    const holder = elementsOf(tree as El, 'Box').find(box => (box.children ?? []).some(child => typeof child !== 'string' && child.props?.key === 'band-more'))
    expect(holder?.props?.backgroundColor, where).toBe(hasSummary ? 'warning' : undefined)
  }
  // The column is its header, its stamp and one in-flight row, 3 lines: no taller than 3 rows, so the list folds to them, and taller than 2, so it folds one row earlier, to the chip alone with no room for the summary.
  await check(3, 2, true)
  await check(2, 1, false)
  await check(1, 1, false)
  // A queued step's line makes the column 4 lines, taller than 3 rows: the list folds to 2, the chip alone and the summary row.
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  await check(3, 1, true)
})

// The mod's pane as the engine keeps it, with every open request the mod makes kept whole and every close: the Claude list's view is the one pane id again, with another
// title and rows.
type Asked = { id: string; title?: string; rows?: number; focus?: true }
const backlogRecord = (on: On) => {
  const shown = new Set<string>()
  const opens: Asked[] = []
  const closes: string[] = []
  on('ui.open', (_$, e) => {
    opens.push({ id: e.id, title: e.title, rows: e.rows, focus: e.focus })
    shown.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    closes.push(e.id)
    shown.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: [...shown].map(id => ({ id, title: id, isShown: true, hasKeyboard: false, isFocused: false, isPlaced: true }) as UiPane) }))
  return { shown, opens, closes }
}
const CLAUDE_PANE = { ...PANE_PROPS, title: 'Agent TODO', bodyColumns: 48 }
// A backlog item's row as the Pane draws it, part by part: whether the part shrinks, and its texts with their colour, wrap and dim. The glyph does not shrink and takes its state's colour; the title gives way, is set
// to cut at its end and is dim when the item is queued; the ETA tail is dim and does not shrink.
const partsOf = (row: El): unknown[] => (row.children as El[]).map(part => [part.props?.flexShrink, elementsOf(part, 'Text').map(text => [shownOf(text), text.props?.color, text.props?.wrap, text.props?.dimColor])])
const backlogRow = (state: 'in_flight' | 'queued', title: string, tail: string): unknown[] => [
  [0, [state === 'in_flight' ? ['◐', 'suggestion', undefined, undefined] : ['○', 'planMode', undefined, undefined]]],
  [1, [[` ${title}`, undefined, 'truncate-end', state === 'queued' ? true : undefined]]],
  [0, [[tail, undefined, undefined, true]]],
]

test('a press on the band\'s Claude counts and on +N queued each opens the pane on the Claude list, titled Agent TODO, with a row for the header, one for the stamp and one for each item, and the keyboard; the Pane drawn through the terminal\'s table is a header line, the stamp\'s line and a row for each item, a glyph, a title set to cut at its end and its dim ETA tail, and no control but the stamp\'s button', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const { shown, opens } = backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, ...[1, 2, 3, 4, 5].map(k => ({ title: `Queued ${k}`, state: 'queued' }))] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  for (const key of ['claude-header', 'claude-queued']) {
    await band.press({ key })
    expect(opens, key).toEqual([{ id: 'human-items', title: 'Agent TODO', rows: 8, focus: true }])
    // The engine drops the pane with no close the mod hears, and the band is drawn again: the next press opens it afresh.
    shown.clear()
    opens.length = 0
    await band.redraw()
  }
  await band.press({ key: 'claude-header' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  const tree = (await pane.drawn()) as El
  const [header, stamp, ...rows] = (tree.children ?? []) as El[]
  expect([shownOf(header), header?.props?.wrap]).toEqual(['Agent TODO 1 in flight, 5 queued', 'truncate-end'])
  // The write stamped the list, and the Pane draws the stamp on the line under the header, as a plain, dim button.
  expect(shownOf(stamp)).toBe('updated just now')
  expect(elementsOf(stamp, 'Button').map(button => [button.props?.key, button.props?.plain, button.props?.dimColor])).toEqual([['backlog-stamp', true, true]])
  expect(rows.map(partsOf)).toEqual([backlogRow('in_flight', 'Build it', ' · ~10 min'), ...[1, 2, 3, 4, 5].map(k => backlogRow('queued', `Queued ${k}`, ' · no ETA'))])
  expect(elementsOf(tree, 'Button').map(button => button.props?.key)).toEqual(['backlog-stamp'])
  expect(elementsOf(tree, 'Input')).toEqual([])
})

test('the Pane cuts a backlog row\'s ETA tail to the body it is given and leaves a long ETA whole in a wide body', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Long title '.repeat(7), state: 'in_flight', eta: '漢'.repeat(30) }, { title: 'Long title '.repeat(7), state: 'queued', eta: '~10 min' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'claude-header' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  const rows = async (): Promise<El[]> => (((await pane.drawn()) as El).children as El[]).slice(2)
  // A row's parts are the glyph's box, the title's box and the tail's box, which is left out where no ETA character fits: the head is the first two, the tail the third.
  const heads = async (): Promise<string[]> => (await rows()).map(row => `${shownOf(row.children?.[0])}${shownOf(row.children?.[1])}`)
  const tails = async (): Promise<string[][]> => (await rows()).map(row => elementsOf(row.children?.[2], 'Text').map(text => shownOf(text)))
  expect(await tails()).toEqual([[` · ${'漢'.repeat(16)}…`], [' · ~10 min']])
  expect(await heads()).toEqual([`◐ ${'Long title '.repeat(7).trim()}`, `○ ${'Long title '.repeat(7).trim()}`])
  await pane.redraw({ ...CLAUDE_PANE, bodyColumns: 97 })
  expect(await tails()).toEqual([[` · ${'漢'.repeat(30)}`], [' · ~10 min']])
  await pane.redraw({ ...CLAUDE_PANE, bodyColumns: 14 })
  expect(await tails()).toEqual([[], []])
})

test('with the pane open on the Claude list the Pane draws each ETA and the band\'s Claude column draws each row as its glyph, its title and its ETA', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'queued', eta: 'after tests' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'claude-header' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  const inPane = JSON.stringify(await pane.drawn())
  expect(inPane).toContain('~10 min')
  expect(inPane).toContain('after tests')
  await band.redraw()
  const column = boxes(await band.drawn()).column
  expect(shownOf(column)).toContain('◐ Build it · ~10 min')
  expect(shownOf(column)).toContain('○ Test it · after tests')
})

test('the band\'s Claude column has a button for its counts, one for its stamp and one for +N queued, and its rows are a glyph text, a title text and a tail text with no address, so two rows with one title are two title texts; a long title is cut with an ellipsis within the column, and the stamp and +N queued are dim', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  backlogRecord(on)
  // Four human items: the column's header and three in-flight rows leave it one line for its queued rows, which are two, so `+2 queued` draws.
  for (const title of ['Pick a db', 'Pick a cache', 'Pick a queue', 'Pick a host']) await $.tool.call({ tool: TOOL, action: 'add', title })
  const long = 'x'.repeat(60)
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Same title', state: 'in_flight' }, { title: 'Same title', state: 'in_flight' }, { title: long, state: 'in_flight' }, { title: 'Later', state: 'queued' }, { title: 'Latest', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 96 } })
  const buttons = elementsOf((await band.drawn()) as El, 'Button').filter(button => String(button.props?.key).startsWith('claude-'))
  expect(buttons.map(button => button.props?.key)).toEqual(['claude-header', 'claude-stamp', 'claude-queued'])
  // The column is 32 wide with one column kept empty: 31 columns of text, the heading's 12 and the counts' 19.
  expect(buttons.map(button => button.props?.label)).toEqual(['3 active, 2 queued', 'updated just now', '+2 queued'])
  expect(buttons.map(button => button.props?.dimColor)).toEqual([undefined, true, true])
  // The glyphs, the titles and the tails are texts found by their text, each with no key, and no element answers at the address a row had. The long title's 21 columns are the 31 less the glyph's and the tail's.
  const glyphs = await band.findAll({ type: 'Text', text: '◐' })
  expect(glyphs.map(glyph => [glyph.key, glyph.text, glyph.props.color, glyph.props.dimColor])).toEqual(Array.from({ length: 3 }, () => [undefined, '◐', 'suggestion', undefined]))
  const titles = await band.findAll({ type: 'Text', text: /^ (Same title|x+…)$/ })
  expect(titles.map(title => [title.key, title.text, title.props.color, title.props.dimColor])).toEqual([[undefined, ' Same title', undefined, undefined], [undefined, ' Same title', undefined, undefined], [undefined, ` ${'x'.repeat(19)}…`, undefined, undefined]])
  const tails = await band.findAll({ type: 'Text', text: ' · no ETA' })
  expect(tails.map(tail => [tail.key, tail.text, tail.props.color, tail.props.dimColor])).toEqual(Array.from({ length: 3 }, () => [undefined, ' · no ETA', undefined, true]))
  expect(await band.find({ key: 'claude-row-0' })).toBeUndefined()
})

test('the band\'s Claude column draws a step in flight with a coloured glyph and a title of the normal colour, and a queued step with a glyph of its own colour and a dim title, none of them with a key', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  // Four human items: the column's header, the line of its stamp and one in-flight row leave it two lines for its queued rows, which are two, so both draw.
  for (const title of ['Pick a db', 'Pick a cache', 'Pick a queue', 'Pick a host']) await $.tool.call({ tool: TOOL, action: 'add', title })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }, { title: 'Ship it', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const glyphs = await band.findAll({ type: 'Text', text: /^[◐○]$/ })
  expect(glyphs.map(glyph => [glyph.key, glyph.text, glyph.props.color, glyph.props.dimColor])).toEqual([
    [undefined, '◐', 'suggestion', undefined],
    [undefined, '○', 'planMode', undefined],
    [undefined, '○', 'planMode', undefined],
  ])
  const titles = await band.findAll({ type: 'Text', text: /^ (Build|Test|Ship) it$/ })
  expect(titles.map(title => [title.key, title.text, title.props.color, title.props.dimColor])).toEqual([
    [undefined, ' Build it', undefined, undefined],
    [undefined, ' Test it', undefined, true],
    [undefined, ' Ship it', undefined, true],
  ])
})

test('one pane serves the human item and the Claude list: a press on the Claude column while the pane shows an item, and a press on a human title while it shows the list, each switch it in place, and the engine lists one pane', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const { shown, opens, closes } = backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'in_flight' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'title-1' })
  await band.press({ key: 'claude-header' })
  await band.press({ key: 'title-2' })
  await band.press({ key: 'claude-header' })
  expect(opens.map(o => o.title)).toEqual(['Items for you', 'Agent TODO', 'Items for you', 'Agent TODO'])
  expect(opens.map(o => o.id)).toEqual(['human-items', 'human-items', 'human-items', 'human-items'])
  expect([...shown]).toEqual(['human-items'])
  expect(closes).toEqual([])
  // A press on the Claude column while the pane shows the Claude list closes it.
  await band.press({ key: 'claude-header' })
  expect(closes).toEqual(['human-items'])
  expect([...shown]).toEqual([])
})

test('with the pane on the Claude list, a write that adds items asks again for the rows and the Pane drawn follows it, one that keeps the number of items asks nothing, and one that empties the list closes the pane', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const { shown, opens, closes } = backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'claude-header' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  // Each line is the text of a child of the pane's root: the header, the stamp's line, or an item's head and its tail.
  const lines = async (): Promise<string[]> => (((await pane.drawn()) as El).children ?? []).map(line => shownOf(line))
  expect(opens.map(o => o.rows)).toEqual([4])
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'queued' }, { title: 'Ship it', state: 'queued' }, { title: 'Tell them', state: 'queued' }] })
  expect(opens.map(o => o.rows)).toEqual([4, 6])
  expect(await lines()).toEqual(['Agent TODO 1 in flight, 3 queued', 'updated just now', '◐ Build it · ~10 min', '○ Test it · no ETA', '○ Ship it · no ETA', '○ Tell them · no ETA'])
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'in_flight', eta: 'after tests' }, { title: 'Ship it', state: 'queued' }, { title: 'Tell them', state: 'queued' }] })
  expect(opens).toHaveLength(2)
  expect(await lines()).toEqual(['Agent TODO 2 in flight, 2 queued', 'updated just now', '◐ Build it · ~10 min', '◐ Test it · after tests', '○ Ship it · no ETA', '○ Tell them · no ETA'])
  await $.tool.call({ tool: TODO_TOOL, entries: [] })
  expect(closes).toEqual(['human-items'])
  expect([...shown]).toEqual([])
})

test('a call that only names the list redraws the band and the pane with no other event, and asks the pane again with the new title; a blank name takes the heading back', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const { opens } = backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  expect(shownOf((await band.drawn()) as El)).toContain('Agent TODO 1 active, 1 queued')
  await band.press({ key: 'claude-header' })
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  const header = async (): Promise<string> => shownOf(((await pane.drawn()) as El).children?.[0] as El)
  expect(await header()).toBe('Agent TODO 1 in flight, 1 queued')
  expect(opens.map(o => o.title)).toEqual(['Agent TODO'])
  // The call writes no entry and starts no count over: the views and the title take the name from it alone.
  const named = await $.tool.call({ tool: TODO_TOOL, name: 'Ada' })
  expect(String(named.result).split('\n')[0]).toBe('Ada TODO: 1 in flight, 1 queued')
  expect(shownOf((await band.drawn()) as El)).toContain('Ada TODO 1 active, 1 queued')
  expect(await header()).toBe('Ada TODO 1 in flight, 1 queued')
  expect(opens.map(o => [o.title, o.rows])).toEqual([['Agent TODO', 4], ['Ada TODO', 4]])
  await $.tool.call({ tool: TODO_TOOL, name: '  ' })
  expect(shownOf((await band.drawn()) as El)).toContain('Agent TODO 1 active, 1 queued')
  expect(await header()).toBe('Agent TODO 1 in flight, 1 queued')
  expect(opens.map(o => o.title)).toEqual(['Agent TODO', 'Ada TODO', 'Agent TODO'])
})

test('a name of 60 columns heads the Claude column cut to the 7 columns its words and counts leave it at a band of 96, the counts whole and pressable, and the pane\'s header line cut the same way in its body', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const { opens } = backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, name: 'x'.repeat(60), entries: [{ title: 'Build it', state: 'in_flight' }, { title: 'Test it', state: 'queued' }, { title: 'Ship it', state: 'queued' }] })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 96 } })
  const head = boxes(await band.drawn()).column?.children?.[0]
  expect(shownOf(head as El)).toBe('xxxxxx… TODO 1 active, 2 queued')
  expect(elementsOf(head as El, 'Button').map(button => [button.props?.key, button.props?.label])).toEqual([['claude-header', '1 active, 2 queued']])
  await band.press({ key: 'claude-header' })
  expect(opens).toEqual([{ id: 'human-items', title: `${'x'.repeat(60)} TODO`, rows: 5, focus: true }])
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: { ...CLAUDE_PANE, title: `${'x'.repeat(60)} TODO` } })
  expect(shownOf((((await pane.drawn()) as El).children ?? [])[0] as El)).toBe(`${'x'.repeat(20)}… TODO 1 in flight, 2 queued`)
})

// The Agent TODO's stamp, through the engine: the time of the agent's last write of the list, on a line under the Claude column's header and under the pane's header, and printed by `/claude-todo`.
const WRITTEN = [{ title: 'Build it', state: 'in_flight', eta: '~10 min' }, { title: 'Test it', state: 'queued' }]

test('the band\'s Claude column draws the stamp of the agent\'s last write on a line under its header, and draws it again when its text changes with no input; the same list written again reads just now', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  // Five human items, a list of six lines, so the column has the room for its rows beside them.
  for (const title of ['Pick a db', 'Pick a cache', 'Pick a queue', 'Pick a host', 'Pick a name']) await $.tool.call({ tool: TOOL, action: 'add', title })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const lines = async (): Promise<string[]> => (boxes(await ui.drawn()).column?.children ?? []).map(line => shownOf(line))
  expect(await lines()).toEqual(['Agent TODO 1 active, 1 queued', 'updated just now', '◐ Build it · ~10 min', '○ Test it · no ETA'])
  await clock.advance(59_999)
  expect((await lines())[1]).toBe('updated just now')
  await clock.advance(1)
  expect((await lines())[1]).toBe('updated 1m ago')
  await clock.advance(59 * 60_000)
  expect((await lines())[1]).toBe('updated 1h ago')
  // The agent writes the same list again: its stamp is that call's time, and the column is as it was just after the first write.
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  expect(await lines()).toEqual(['Agent TODO 1 active, 1 queued', 'updated just now', '◐ Build it · ~10 min', '○ Test it · no ETA'])
  // A call that only reads the list or names it is no write, and leaves the stamp to age.
  await clock.advance(5 * 60_000)
  await $.tool.call({ tool: TODO_TOOL })
  await $.tool.call({ tool: TODO_TOOL, name: 'Ada' })
  expect((await lines())[1]).toBe('updated 5m ago')
})

test('the column alone, at 96 and at 140 columns, is one line taller with the stamp: its header, the stamp and its rows, and the band\'s lines are its fold count', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  for (const columns of [96, 140]) {
    await $.tool.call({ tool: TODO_TOOL, entries: [] })
    const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: columns } })
    await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
    const column = ((await ui.drawn()) as Drawn).children?.[0]
    expect(column?.props?.width, `${columns}`).toBe(32)
    expect((column?.children ?? []).map(line => shownOf(line)), `${columns}`).toEqual(['Agent TODO 1 active, 1 queued', 'updated just now', '◐ Build it · ~10 min', '○ Test it · no ETA'])
    await ui.unmount()
  }
})

test('the pane on the Claude list draws the stamp under its header and draws it again as its text changes with no band drawn: the Pane\'s own draw asks for the stamp\'s next change', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  backlogRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'claude-header' })
  await band.unmount()
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  const lines = async (): Promise<string[]> => (((await pane.drawn()) as El).children ?? []).map(line => shownOf(line))
  expect(await lines()).toEqual(['Agent TODO 1 in flight, 1 queued', 'updated just now', '◐ Build it · ~10 min', '○ Test it · no ETA'])
  await clock.advance(60_000)
  expect((await lines())[1]).toBe('updated 1m ago')
  await clock.advance(59 * 60_000)
  expect((await lines())[1]).toBe('updated 1h ago')
  // A body narrower than the text, `updated 1h ago` of 14 columns, leaves the row blank, with no character of the stamp.
  await pane.redraw({ ...CLAUDE_PANE, bodyColumns: 13 })
  expect((await lines())[1]).toBe('')
})

// A press of the stamp, through the engine: it asks the main agent the question todo.ts words, whether its list is current, and toasts what it did. The toasts the plugin raises, as the engine hears them.
const toastsOf = (on: On): string[] => {
  const toasts: string[] = []
  on('ui.toast', (_$, e, next) => {
    toasts.push(e.text)
    return next(e)
  })
  return toasts
}
const questionRows = (rows: { appended: () => readonly SessionAppendInput[] }) => rows.appended().filter(r => JSON.stringify(r.message.content).includes(LIST_QUESTION))

test('a press on the column\'s stamp line while the session is idle submits the question once as a prompt of its own and toasts that Claude was asked; the press moves no stamp, and the agent\'s write of the list, unchanged, does', async ($, on) => {
  const { submitted } = turnEngine(on)
  const clock = mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const toasts = toastsOf(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  await clock.advance(5 * 60_000)
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  const lines = async (): Promise<string[]> => (boxes(await band.drawn()).column?.children ?? []).map(line => shownOf(line))
  expect((await lines())[1]).toBe('updated 5m ago')
  await band.press({ key: 'claude-stamp' })
  expect(submitted).toEqual([LIST_QUESTION])
  expect(toasts).toEqual([LIST_TOASTS.asked])
  expect((await lines())[1]).toBe('updated 5m ago')
  // The engine starts the turn the prompt entered, and the agent writes its list again, as it was.
  await $.turn.start({ text: LIST_QUESTION, turnId: 't1' })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  expect((await lines())[1]).toBe('updated just now')
  expect(submitted).toEqual([LIST_QUESTION])
})

test('a press while a turn runs appends the question as one row the human sees as sent, and a second press before the agent has read it toasts that Claude was already asked and appends nothing more; the turn\'s end points to the row once', async ($, on) => {
  const { submitted, rows } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const toasts = toastsOf(on)
  const sent: string[] = []
  on('ui.log', (_$, e, next) => {
    if (e.to !== 'debug') sent.push(e.text)
    return next(e)
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await $.turn.start({ text: 'work', turnId: 't1' })
  await band.press({ key: 'claude-stamp' })
  await band.press({ key: 'claude-stamp' })
  expect(toasts).toEqual([LIST_TOASTS.asked, LIST_TOASTS.waiting])
  expect(submitted).toEqual([])
  expect(questionRows(rows)).toEqual([])
  await $.classic.PostToolBatch({ tool_calls: [] })
  expect(questionRows(rows).length).toBe(1)
  expect(sent).toEqual([`sent to Claude: ${LIST_QUESTION}`])
  // Appended and not yet read: a press says so, and appends nothing.
  await band.press({ key: 'claude-stamp' })
  expect(toasts).toEqual([LIST_TOASTS.asked, LIST_TOASTS.waiting, LIST_TOASTS.waiting])
  expect(questionRows(rows).length).toBe(1)
  // The turn's end submits the pointer line alone.
  await end($)
  expect(submitted).toEqual([LIST_QUESTION_POINTER])
  expect(questionRows(rows).length).toBe(1)
})

test('a press on the pane\'s stamp row asks the same question, and a press after the question was delivered asks it again', async ($, on) => {
  const { submitted } = turnEngine(on)
  mock.clock(on)
  mock.store(on)
  backlogRecord(on)
  const toasts = toastsOf(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 120 } })
  await band.press({ key: 'claude-header' })
  await band.unmount()
  const pane = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'Pane', requestId: 'human-items', props: CLAUDE_PANE })
  await pane.press({ key: 'backlog-stamp' })
  expect(submitted).toEqual([LIST_QUESTION])
  expect(toasts).toEqual([LIST_TOASTS.asked])
  // The turn the prompt started has read the question and ended with no write of the list: the next press asks again.
  await runAndEndTurn($)
  await pane.press({ key: 'backlog-stamp' })
  expect(submitted).toEqual([LIST_QUESTION, LIST_QUESTION])
  expect(toasts).toEqual([LIST_TOASTS.asked, LIST_TOASTS.asked])
})

test('/claude-todo prints the stamp right after the line that names the list, the clock time of the last write and its date once the day has turned, and after the empty line when the agent emptied the list', async ($, on) => {
  const clock = mock.clock(on, { now: new Date(2026, 11, 7, 14, 32).getTime() })
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  const run = (args = '') => $.command.run({ command: 'claude-todo', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  // Written by no call yet: no stamp to print.
  expect((await run()).text).toBe('  The Agent TODO list is empty.')
  await $.tool.call({ tool: TODO_TOOL, entries: WRITTEN })
  expect((await run()).text).toBe(['  Agent TODO: 1 in flight, 1 queued', '  updated 14:32', '  in flight:', '    ◐ Build it · ~10 min', '  queued:', '    ○ Test it · no ETA'].join('\n'))
  await clock.advance(26 * 60 * 60_000)
  expect(((await run()).text ?? '').split('\n').slice(0, 2)).toEqual(['  Agent TODO: 1 in flight, 1 queued', '  updated Dec 7 14:32'])
  await $.tool.call({ tool: TODO_TOOL, entries: [] })
  expect((await run()).text).toBe('  The Agent TODO list is empty.\n  updated 16:32')
})

// Every line of a human list drawn alone at 1 to 25 columns and at 27, 28 and 40, in the band's tree: each to-do row is one row of cells whose prefix, title and control add up to the width at most, a row
// too narrow for its control draws none and its title's label fits its room, and the header is one row of the chip and the count from the chip's width plus one and the chip and the
// count on rows of their own below it. The presses are made at 120 columns, where every control is drawn, and the rows drawn again narrow. The ids of four digits are built once
// (`skipIds` is slow) and both terms run off that build, the sweep's items added and removed again for each, so their ids stay four digits.
const TERM_20 = 'abcdefghij'.repeat(2)
const TERMS: [string, string | undefined, string][] = [['the default term', undefined, ' Human TODO '], ['a 20-column term', TERM_20, ` ${TERM_20} TODO `]]
for (const [first, terms, digits] of [[2, [TERMS[0]], 'one digit'], [2, [TERMS[1]], 'one digit'], [1000, TERMS, 'four digits']] as [number, typeof TERMS, string][]) {
  test(`the band drawn alone with ${terms.map(([name]) => name).join(' and with ')} at 1 to 25 columns and at 27, 28 and 40, open, pressed and sent, draws no row or header line wider than the list, at an id of ${digits}`, { timeoutMs: first === 2 ? 5000 : 60000 }, async ($, on) => {
    on('prompt.submit', (_$, e) => ({ text: e.text }))
    const clock = mock.clock(on)
    mock.store(on)
    on('ui.panes', () => ({ value: [] }))
    // An item that stays open, so the band draws before the sweep's items are added, then the ids up to the sweep's.
    await $.tool.call({ tool: TOOL, action: 'add', title: 'Anchor', ...(terms[0]?.[1] === undefined ? {} : { term: terms[0][1] }) })
    await skipIds($, 2, first)
    const tall = { ...BAND_PROPS, maxRows: 400, scroll: { offset: 0, bodyRows: 400 } }
    const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...tall, bodyColumns: 120 } })
    let bare = 0
    for (const [pass, [, term, chip]] of terms.entries()) {
      if (pass > 0 && term !== undefined) await $.tool.call({ tool: TOOL, action: 'update', id: 1, term })
      const base = first + pass * SWEEP_KINDS.length
      const ids = Object.fromEntries(SWEEP_KINDS.map((kind, k) => [kind.name, base + k]))
      const [, plain, labelled, yesno, broken] = SWEEP_KINDS.map(kind => ids[kind.name] as number) as [number, number, number, number, number]
      await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, options: [{ label: SWEEP_OPTION, recommended: true }, { label: 'Use postgres' }] })
      await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE })
      await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, done: SWEEP_LABEL })
      await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_TITLE, yesno: true })
      await $.tool.call({ tool: TOOL, action: 'add', title: SWEEP_BROKEN })
      const check = async (phase: Phase): Promise<void> => {
        for (const columns of [...Array.from({ length: 25 }, (_, k) => k + 1), 27, 28, 40]) {
          await band.redraw({ ...tall, bodyColumns: columns })
          const tree = await band.drawn()
          const where = `${phase}, ids from ${base}, band of ${columns}`
          const header = cellsOf(tree as El)[0]
          if (columns > displayColumns(chip)) {
            expect(header?.props?.flexDirection, where).toBeUndefined()
            expect(header?.children, where).toHaveLength(2)
          } else {
            expect(header?.props?.flexDirection, where).toBe('column')
            expect(header?.children, where).toHaveLength(2)
            for (const line of header?.children ?? []) {
              expect(JSON.stringify(line), where).toContain('"wrap":"truncate-end"')
              expect(elementsOf(line, 'Text'), where).toHaveLength(1)
            }
          }
          for (const kind of SWEEP_KINDS) {
            const id = ids[kind.name] as number
            const name = `${where}, ${kind.name} #${id}`
            const row = rowElement(tree, id)
            expect(row, name).toBeDefined()
            const cells = cellsOf(row as El)
            const laid = rowLayout(textsOf(kind, id), columns)
            const titleCell = cells.find(cell => elementsOf(cell, 'Button').some(button => button.props?.key === `title-${id}`)) as El
            const [prefix, control] = [cells.find(cell => cell !== titleCell && cell.props?.width === undefined), cells.find(cell => cell.props?.width !== undefined)]
            expect(cells, name).toHaveLength(1 + Number(laid.drawsPrefix) + Number(laid.drawsControl))
            expect(prefix !== undefined, name).toBe(laid.drawsPrefix)
            expect(control !== undefined, name).toBe(laid.drawsControl)
            if (!laid.drawsControl) bare++
            const label = shownOf(titleCell)
            expect(displayColumns(label), name).toBeLessThanOrEqual(laid.room)
            expect(displayColumns(shownOf(prefix)) + displayColumns(label) + Number(control?.props?.width ?? 0), name).toBeLessThanOrEqual(columns)
            if (control !== undefined) expect(displayColumns(shownOf(control)), name).toBeLessThanOrEqual(Number(control.props?.width))
          }
        }
        await band.redraw({ ...tall, bodyColumns: 120 })
      }
      await check('open')
      await band.press({ key: `done-${plain}` })
      await band.press({ key: `done-${labelled}` })
      await band.press({ key: `yes-${yesno}` })
      await band.press({ key: `done-${broken}` })
      await check('pressed')
      await clock.advance(3000)
      await check('sent')
      for (let id = base; id < base + SWEEP_KINDS.length; id++) await $.tool.call({ tool: TOOL, action: 'remove', id })
    }
    // Rows without a control were drawn.
    expect(bare).toBeGreaterThan(0)
  })
}

test('a press on a row\'s title opens the pane on the item where the row draws no control, and where it draws no prefix either', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const shown = paneRecord(on)
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a database for the cache' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a queue for the jobs' })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: { ...BAND_PROPS, bodyColumns: 80 } })
  // An id of one digit has a prefix of 5: a row of 8 draws it and no control, a row of 4 draws the title alone.
  for (const [id, columns] of [[1, 8], [2, 4]] as const) {
    await band.redraw({ ...BAND_PROPS, bodyColumns: columns })
    const row = rowElement(await band.drawn(), id)
    expect(cellsOf(row as El), `band of ${columns}`).toHaveLength(columns === 8 ? 2 : 1)
    shown.delete('human-items')
    await band.press({ key: `title-${id}` })
    expect(shown.has('human-items'), `band of ${columns}`).toBe(true)
  }
})

test('a press on the title of an unread item, with the pane shut, reads that item alone: the other unread item keeps its mark', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.panes', () => ({ value: [] }))
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'First' })
  await $.tool.call({ tool: TOOL, action: 'add', blocking: true, title: 'Second' })
  const ui = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  const before = JSON.stringify(await ui.drawn())
  expect(before).toContain('• #1')
  expect(before).toContain('• #2')
  await ui.press({ key: 'title-1' })
  const after = JSON.stringify(await ui.drawn())
  expect(after).toContain('• #2')
  expect(after).not.toContain('• #1')
})

// The band's rows that draw the open mark, `▸` in the suggestion colour, as the terminal's table has them.
const markedRowIds = (tree: unknown): number[] =>
  elementsOf(tree as El, 'Box')
    .filter(box => String(box.props?.key).startsWith('item-') && elementsOf(box, 'Text').some(text => text.props?.color === 'suggestion' && shownOf(text) === '▸'))
    .map(box => Number(String(box.props?.key).slice('item-'.length)))

test('the band marks the row whose title press closes the pane as the pane opens, switches and closes, with no redraw but the ones the mod asks for; a close a hook beneath refuses or keeps open leaves the mark where it was', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const shown = paneRecord(on)
  // What the engine beneath the mod does with its close: drops the pane, or another plugin's hook refuses it or answers for it and leaves it open.
  let closing: 'drop' | 'refuse' | 'keep' = 'drop'
  on('ui.close', (_$, e) => {
    if (closing === 'refuse') return { deny: 'kept open by another plugin' }
    if (closing === 'drop') shown.delete(e.id)
    return { value: undefined }
  })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a db' })
  await $.tool.call({ tool: TOOL, action: 'add', title: 'Pick a cache' })
  const band = await $.ui.mount({ plugin: 'human-plugin', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  expect(markedRowIds(await band.drawn())).toEqual([])
  await band.press({ key: 'title-2' })
  expect(markedRowIds(await band.drawn())).toEqual([2])
  await band.press({ key: 'title-1' })
  expect(markedRowIds(await band.drawn())).toEqual([1])
  await band.press({ key: 'title-1' })
  expect(markedRowIds(await band.drawn())).toEqual([])
  expect(shown.size).toBe(0)
  // A press on the open item's title asks to close the pane, and a hook beneath refuses it or answers for it and leaves it open: the pane is still open, and so is the mark.
  for (const answer of ['refuse', 'keep'] as const) {
    await band.press({ key: 'title-2' })
    expect(markedRowIds(await band.drawn()), answer).toEqual([2])
    closing = answer
    await band.press({ key: 'title-2' })
    expect(shown.size, answer).toBe(1)
    expect(markedRowIds(await band.drawn()), answer).toEqual([2])
    closing = 'drop'
    await band.press({ key: 'title-2' })
    expect(markedRowIds(await band.drawn()), answer).toEqual([])
  }
})
