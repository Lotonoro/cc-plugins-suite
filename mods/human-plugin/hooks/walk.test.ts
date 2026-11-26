import { expect, test } from 'claude-code/testing'
import { ALREADY_ASKING, NOTHING_OPEN, type DoRun } from './commands'
import { doneNotice, pointerText, type Form } from './done'
import { act } from './items'
import { carryHeld, endTurn, handOver, offer, pending, reset, startTurn } from './turns'
import { endWalk, observeAsked, walk, walkDo } from './walk'
import { pressAnswer, stopTicker } from './windows'
import type { Item, Store } from '../types'

// The walk driven with a hand-built `$`: the kit has no way to script a person's answer to `$.ui.ask`, so the `$` here answers each dialog from a script, and
// before a dialog returns it hands the plugin's own tool.call observer the call and a result, as the engine does (the observer's hook sees the result first).
// The state holds a real list, so the guarded write, its window and its tick run against it.

const WINDOW = 3000
const base: Item = {
  id: 0, title: '', detail: '', blocking: false, createdAt: 0, state: 'open', pressedAt: null, note: null, agent: null, unread: false, posed: false,
  options: [], answer: null, yesno: false, replied: false, doneLabel: null, thread: [], windowTurns: [], windowChanged: false,
}
const made = (id: number, extra: Partial<Item> = {}): Item => ({ ...base, id, title: `Item ${id}`, detail: `Brief ${id}.`, ...extra })
const SQLITE = { label: 'Use sqlite', description: '', recommended: false }
const POSTGRES = { label: 'Use postgres', description: 'Shared', recommended: true }
// A decision: in the pane's order its options are Use postgres (recommended), then Use sqlite.
const pick = (id: number, extra: Partial<Item> = {}): Item => made(id, { title: `Pick ${id}`, options: [SQLITE, POSTGRES], ...extra })

type Edit = (id: number, change: (item: Item) => Item) => void
type Values = { list: Store }
type Step = {
  // What the dialog gives back, or the message it is rejected with.
  gives: string | { rejects: string }
  // What the observer is handed before the dialog returns: the result of an answer (the default), an auto-continued one, one for another question, or nothing.
  seen?: 'answered' | 'auto' | 'other' | 'none'
  // The call (made from the question asked) and the result the observer is handed, in place of the ones the scripted answer makes.
  observed?: { call: (question: string) => unknown; result: unknown }
  // Runs while the dialog is open: the list changes as the agent or the person may change it.
  during?: (edit: Edit, values: Values) => void
  // The dialog stays open until this settles.
  wait?: Promise<void>
}
// A timer the mod started: its wait, and whether it is a one-shot (`after`), which runs once and is gone, or a tick (`every`).
type Tick = { fn: () => unknown; ms: number; once: boolean }
type Asked = { question: string; options: readonly string[]; header: string | undefined }

const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

// Lets pending work run until `done` holds. The bound makes a walk that never gets there fail its test's next check instead of hanging it.
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 40 && !done(); i++) await settle()
}

const walkEnv = (items: Item[], steps: Step[]) => {
  const values: { list: Store; selection: null } = { list: { items, next: items.length + 1, term: null }, selection: null }
  const clock = { now: 0 }
  const timers: Tick[] = []
  const debug: string[] = []
  const shown: string[] = []
  const submitted: unknown[] = []
  const asked: Asked[] = []
  // A read of the list that throws once, when the list is as the predicate says (the predicate may have effects of its own, and one that sets another predicate leaves
  // that one armed, so the next read breaks as well).
  const breakGet: { when: ((list: Store) => boolean) | null } = { when: null }
  // The next read of the list waits for this to settle, and is answered with the list as it stands then: a read kept in flight while the test goes on.
  const slowGet: { until: Promise<void> | null } = { until: null }
  // What the host does besides the usual: the clock refuses to arm a one-shot timer, and the engine refuses (a drop) or fails (a throw) a prompt the mod submits.
  const refuse: { arm: Error | null; submit: { drop: string } | { throws: Error } | null } = { arm: null, submit: null }
  const stop = (timer: Tick): void => {
    const at = timers.indexOf(timer)
    if (at >= 0) timers.splice(at, 1)
  }
  const edit: Edit = (id, change) => {
    values.list = { ...values.list, items: values.list.items.map(it => (it.id === id ? change(it) : it)) }
  }
  const dollar: { ui: { ask: (question: string, options: { options: readonly string[]; header?: string }) => Promise<string> } & Record<string, unknown> } & Record<string, unknown> = {
    state: {
      get: async (ref: { key: string }) => {
        const when = breakGet.when
        if (when !== null && when(values.list)) {
          if (breakGet.when === when) breakGet.when = null
          throw new Error('list unreadable')
        }
        const held = slowGet.until
        if (held !== null) {
          slowGet.until = null
          await held
        }
        return { value: values[ref.key as 'list' | 'selection'], version: 1 }
      },
      set: async (ref: { key: string }, value: unknown) => {
        values[ref.key as 'list' | 'selection'] = value as never
        return { isSet: true, version: 2 }
      },
    },
    store: { get: async () => undefined, set: async () => {} },
    clock: {
      now: async () => clock.now,
      // A one-shot timer keeps its wait, runs once and is gone, and a cancel takes it out.
      after: (ms: number, fn: () => unknown) => {
        if (refuse.arm !== null) throw refuse.arm
        const timer: Tick = {
          ms,
          once: true,
          fn: () => {
            stop(timer)
            return fn()
          },
        }
        timers.push(timer)
        return { cancel: () => stop(timer) }
      },
      every: (ms: number, fn: () => unknown) => {
        const timer: Tick = { ms, once: false, fn }
        timers.push(timer)
        return { cancel: () => stop(timer) }
      },
    },
    ui: {
      invalidate: () => {},
      log: (text: string, options?: { to?: string }) => void (options?.to === 'debug' ? debug : shown).push(text),
      open: async () => ({ isPlaced: true }),
      close: async () => {},
      panes: async () => [],
      ask: async (question: string, options: { options: readonly string[]; header?: string }) => {
        const step = steps[asked.length]
        asked.push({ question, options: options.options, header: options.header })
        if (step === undefined) throw new Error('an ask nobody scripted')
        step.during?.(edit, values)
        await step.wait
        const rejects = typeof step.gives === 'object'
        const answer = typeof step.gives === 'string' ? step.gives : step.gives.rejects
        const seen = step.seen ?? 'answered'
        if (step.observed !== undefined) {
          observeAsked(dollar as never, step.observed.call(question), step.observed.result)
        } else if (seen !== 'none') {
          const carried = seen === 'other' ? `${question} (another)` : question
          const call = { tool: 'AskUserQuestion', questions: [{ question: carried, header: options.header, options: options.options.map(label => ({ label })), multiSelect: false }] }
          const result = rejects
            ? { ref: 'r', result: `Error: ${answer}`, text: `Error: ${answer}`, isError: true }
            : { ref: 'r', result: { questions: call.questions, answers: { [carried]: answer }, ...(seen === 'auto' ? { afkTimeoutMs: 20000 } : {}) }, text: answer, isReadOnly: true }
          observeAsked(dollar as never, call, result)
        }
        if (rejects) throw new Error(answer)
        return answer
      },
    },
    prompt: {
      submit: async (e: unknown) => {
        submitted.push(e)
        if (refuse.submit === null) return {}
        if ('throws' in refuse.submit) throw refuse.submit.throws
        return { drop: refuse.submit.drop }
      },
    },
  }
  return { env: dollar as never, values, clock, timers, debug, shown, submitted, asked, steps, breakGet, slowGet, refuse }
}

// A walk starts from nothing: the modules keep the walk's flag, the undo ticker and the turn's notices between tests.
const fresh = (): void => {
  endWalk()
  stopTicker()
  reset()
}

// The clock moves to `at`, and each timer the mod has started runs once there, in the order they were armed: a tick ends the undo windows whose time has run out,
// and a one-shot timer (the walk's release) runs and is gone. `only` runs the ticks or the one-shots alone, so a test can let the ticks settle before the release.
const tickAt = async (timers: Tick[], clock: { now: number }, at: number, only?: 'ticks' | 'one-shots'): Promise<void> => {
  clock.now = at
  for (const timer of [...timers]) if (only === undefined || timer.once === (only === 'one-shots')) await timer.fn()
  await settle()
}
// The waits of the one-shot timers pending: the walk's release, one at most.
const oneShots = (timers: Tick[]): number[] => timers.filter(timer => timer.once).map(timer => timer.ms)
// The append of a turn's read point, which keeps each row it is handed.
const appendTo = (into: string[]) => async (text: string): Promise<boolean> => {
  into.push(text)
  return true
}

const lines = (text: string): string[] => text.split('\n')
const itemOf = (values: Values, id: number): Item => values.list.items.find(it => it.id === id) as Item
// The walk's own debug lines: its records and its asks.
const walkLines = (debug: string[]): string[] => debug.filter(line => line.startsWith('human-plugin: walk '))
const without = (values: Values, id: number): void => void (values.list = { ...values.list, items: values.list.items.filter(it => it.id !== id) })

test('a walk asks about the first open item, blocking first: the summary and the position open the text, the header is the item\'s number and the labels follow', async () => {
  fresh()
  const { env, asked } = walkEnv([made(1), pick(2, { blocking: true }), made(3)], [{ gives: 'Stop' }])
  await walk(env, WINDOW)
  expect(asked).toHaveLength(1)
  expect(asked[0]?.header).toBe('#2')
  expect(asked[0]?.options).toEqual(['Use postgres', 'Use sqlite', 'Stop', 'Skip'])
  expect(lines(asked[0]?.question ?? '').slice(0, 3)).toEqual([
    '1 blocking and 2 non-blocking items are open.',
    'They are asked one at a time: items a walk has not yet shown you, or that have changed since, come first, and blocking items first within each group. Each answer is written to the list as you give it and reaches the agent when the walk ends. Stop, stop typed under Other, or closing the question ends the walk; Skip passes over an item. What you have not answered stays on the list.',
    '▶ 1 of 3 — #2 blocking: Pick 2',
  ])
})

test('the walk asks one open item of each of the four kinds in the ranking: not shown and blocking, not shown, shown and blocking, shown; the numbers run against it', async () => {
  fresh()
  const { env, asked } = walkEnv([made(1, { posed: true }), made(2, { posed: true, blocking: true }), made(3), made(4, { blocking: true })], [{ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' }])
  await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#4', '#3', '#2', '#1'])
  expect(lines(asked[0]?.question ?? '')[2]).toBe('▶ 1 of 4 — #4 blocking: Item 4')
  expect(lines(asked[3]?.question ?? '')[1]).toBe('▶ 4 of 4 — #1 non-blocking: Item 1')
})

test('the questions come blocking first and then by id, each opening with the previous item\'s outcome line', async () => {
  fresh()
  const { env, asked } = walkEnv([made(1), made(2), made(3, { blocking: true })], [{ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' }])
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#3', '#1', '#2'])
  expect(lines(asked[1]?.question ?? '').slice(0, 2)).toEqual(['skipped #3', '▶ 2 of 3 — #1 non-blocking: Item 1'])
  expect(lines(asked[2]?.question ?? '').slice(0, 2)).toEqual(['skipped #1', '▶ 3 of 3 — #2 non-blocking: Item 2'])
  expect(text).toBe(
    [
      '  skipped #2',
      '  It asked about every open item.',
      '  The walk sent nothing; when it ended, 3 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
})

test('a question\'s position line is the only line that opens with the marker: the first question\'s summary and the skipped line that leads a later one carry none', async () => {
  fresh()
  const { env, asked } = walkEnv([made(1), made(2)], [{ gives: 'Skip' }, { gives: 'Skip' }])
  await walk(env, WINDOW)
  expect(asked).toHaveLength(2)
  const [first, second] = asked.map(a => lines(a.question))
  expect(first?.filter(line => line.startsWith('▶'))).toEqual(['▶ 1 of 2 — #1 non-blocking: Item 1'])
  expect(second?.[0]).toBe('skipped #1')
  expect(second?.filter(line => line.startsWith('▶'))).toEqual(['▶ 2 of 2 — #2 non-blocking: Item 2'])
})

test('with nothing open the walk asks nothing and says so', async () => {
  fresh()
  const { env, asked } = walkEnv([made(1, { state: 'done-pending', answer: 'done' }), made(2, { state: 'done-waiting', pressedAt: 0, answer: 'done' })], [])
  expect(await walk(env, WINDOW)).toBe(NOTHING_OPEN)
  expect(asked).toEqual([])
  expect(await walk(walkEnv([], []).env, WINDOW)).toBe(NOTHING_OPEN)
})

test('a second walk while one is asking says so and asks nothing; once the first ends, a new walk asks', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, asked, steps } = walkEnv([made(1)], [{ gives: 'Skip', wait: gate }])
  const first = walk(env, WINDOW)
  await settle()
  expect(asked).toHaveLength(1)
  expect(await walk(env, WINDOW)).toBe(ALREADY_ASKING)
  expect(asked).toHaveLength(1)
  release()
  expect(await first).toContain('It asked about every open item.')
  steps.push({ gives: 'Skip' })
  expect(await walk(env, WINDOW)).toContain('It asked about every open item.')
  expect(asked).toHaveLength(2)
})

test('a walk that fails before it asks anything lets the next walk start', async () => {
  fresh()
  const { env, breakGet, asked } = walkEnv([made(1)], [{ gives: 'Skip' }])
  breakGet.when = () => true
  expect(await walk(env, WINDOW)).toContain('It stopped on an error, which was logged.')
  expect(asked).toEqual([])
  expect(await walk(env, WINDOW)).toContain('It asked about every open item.')
  expect(asked).toHaveLength(1)
})

test('an item filed while the walk asks is asked in the band\'s order, one removed is not asked, and no item is asked twice', async () => {
  fresh()
  const { env, asked } = walkEnv(
    [made(1), made(2), made(3)],
    [
      { gives: 'Skip', during: (_edit, values) => void (values.list = { ...values.list, items: [...values.list.items.filter(it => it.id !== 3), made(4, { blocking: true })] }) },
      { gives: 'Skip' },
      { gives: 'Skip' },
    ],
  )
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#4', '#2'])
  expect(lines(asked[1]?.question ?? '')[1]).toBe('▶ 2 of 3 — #4 blocking: Item 4')
  expect(text).toContain('It asked about every open item.')
})

test('an item whose write was refused is not asked a second time in the same walk, and the next walk asks it', async () => {
  fresh()
  const { env, asked, values, steps } = walkEnv(
    [made(1), made(2)],
    [{ gives: 'Done', during: edit => edit(1, it => ({ ...it, title: 'Retitled' })) }, { gives: 'Skip' }],
  )
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2'])
  expect(lines(asked[1]?.question ?? '')[0]).toBe('#1 changed while it was shown, so nothing was sent.')
  expect(text).toContain('The walk sent nothing; when it ended, 2 items were still open.')
  expect(itemOf(values, 1)).toMatchObject({ state: 'open', title: 'Retitled' })
  steps.push({ gives: 'Skip' }, { gives: 'Skip' })
  await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2', '#1', '#2'])
})

test('an item the agent reopens after the walk answered it is not asked a second time in the same walk', async () => {
  fresh()
  const { env, asked, values } = walkEnv(
    [made(1), made(2)],
    [
      { gives: 'Done' },
      {
        gives: 'Skip',
        // The answer to #1 is sent and the agent answers back: the item is open again with the exchange in its thread.
        during: edit => edit(1, it => ({ ...it, state: 'open', pressedAt: null, answer: null, thread: [{ speaker: 'human', words: 'pressed done' }, { speaker: 'agent', words: 'Again?' }] })),
      },
    ],
  )
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2'])
  expect(itemOf(values, 1).state).toBe('open')
  expect(text).toContain('It asked about every open item.')
  expect(text).toContain('The walk sent 1 answer; when it ended, 2 items were still open.')
})

test('each answer label writes its form through the path /todo <n> <form> takes: the same list and, a tick later, the same notice', async () => {
  const cases: [string, Item, Form, string][] = [
    ['an option', pick(3), { kind: 'option', n: 2 }, 'Use sqlite'],
    ['the recommended option', pick(3), { kind: 'option', n: 1 }, 'Use postgres'],
    ['a yes', made(3, { yesno: true }), { kind: 'yes' }, 'Yes'],
    ['a no', made(3, { yesno: true }), { kind: 'no' }, 'No'],
    ['a done', made(3), { kind: 'done' }, 'Done'],
    ['a labelled done', made(3, { doneLabel: 'Ship it' }), { kind: 'done' }, 'Ship it'],
    ['a reply', made(3), { kind: 'reply', text: 'Use sqlite\nnot postgres' }, '  Use sqlite\nnot postgres  '],
    ['an option typed by its number', pick(3), { kind: 'option', n: 2 }, '2'],
    ['a yes typed in lower case', made(3, { yesno: true }), { kind: 'yes' }, 'yes'],
  ]
  for (const [name, item, form, gives] of cases) {
    fresh()
    const typed = walkEnv([item], [])
    typed.clock.now = 1000
    await pressAnswer(typed.env, '3', form, WINDOW)
    await tickAt(typed.timers, typed.clock, 1000)

    fresh()
    const walked = walkEnv([item], [{ gives }])
    walked.clock.now = 1000
    await walk(walked.env, WINDOW)
    await tickAt(walked.timers, walked.clock, 1000)

    // The walk marks the item posed before it writes the answer, which the typed form does not: the two lists are the same but for that mark.
    expect([name, { ...walked.values.list, items: walked.values.list.items.map(it => ({ ...it, posed: false })) }]).toEqual([name, typed.values.list])
    expect([name, walked.submitted]).toEqual([name, typed.submitted])
    expect(walked.submitted).toHaveLength(1)
    expect(walked.values.list.items[0]).toMatchObject({ state: 'done-pending', unread: false, posed: true })
    expect(typed.values.list.items[0]?.posed).toBe(false)
  }
})

test('each answer waits for the first tick, with no window of its own, and has a notice of its own', async () => {
  fresh()
  const { env, values, clock, timers, submitted } = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Done' }])
  clock.now = 1000
  await walk(env, WINDOW)
  expect(values.list.items.map(it => it.state)).toEqual(['done-waiting', 'done-waiting'])
  expect(submitted).toEqual([])
  await tickAt(timers, clock, 1000)
  expect(values.list.items.map(it => it.state)).toEqual(['done-pending', 'done-pending'])
  // The first notice starts a turn of its own; the second waits for that turn's next read point.
  expect(submitted).toEqual([{ text: doneNotice(itemOf(values, 1)) }])
  expect(pending().waiting).toEqual([{ id: 2, text: doneNotice(itemOf(values, 2)) }])
})

test('showing an item clears its unread mark, and the marks of the items not shown stay', async () => {
  fresh()
  const both = walkEnv([made(1, { unread: true }), made(2, { unread: true })], [{ gives: 'Skip' }, { gives: 'Stop' }])
  await walk(both.env, WINDOW)
  expect(both.values.list.items.map(it => it.unread)).toEqual([false, false])
  fresh()
  const first = walkEnv([made(1, { unread: true }), made(2, { unread: true })], [{ gives: 'Stop' }])
  await walk(first.env, WINDOW)
  expect(first.values.list.items.map(it => it.unread)).toEqual([false, true])
})

test('a skip writes no answer and goes on; a blank answer skips', async () => {
  fresh()
  const { env, values, asked } = walkEnv([made(1), made(2)], [{ gives: 'Skip' }, { gives: '   ' }])
  const text = await walk(env, WINDOW)
  expect(asked).toHaveLength(2)
  expect(values.list.items.map(it => it.state)).toEqual(['open', 'open'])
  // Each item was shown, so each is posed.
  expect(values.list.items.map(it => it.posed)).toEqual([true, true])
  expect(text.startsWith('  skipped #2\n')).toBe(true)
  expect(text).toContain('The walk sent nothing; when it ended, 2 items were still open.')
})

test('Stop ends the walk with its reason and the count of what was sent; the answers written before it stay', async () => {
  fresh()
  const { env, values, debug, asked } = walkEnv([pick(1, { blocking: true }), made(2), made(3)], [{ gives: 'Use sqlite' }, { gives: 'Skip' }, { gives: 'Stop' }])
  const text = await walk(env, WINDOW)
  expect(asked).toHaveLength(3)
  expect(text).toBe(['  It ended on Stop.', '  The walk sent 1 answer; when it ended, 2 items were still open. /todo answer asks about any item still open.'].join('\n'))
  expect(itemOf(values, 1)).toMatchObject({ state: 'done-waiting', answer: 'Use sqlite' })
  expect(values.list.items.slice(1).map(it => it.state)).toEqual(['open', 'open'])
  // The question Stop was chosen on was shown, so its item is posed with the others.
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, true])
  expect(lines(asked[1]?.question ?? '')[0]).toBe('answered #1 with Use sqlite')
  expect(debug).toContain('human-plugin: walk ask #3: label "Stop"; record matched; stopped')
})

test('a stop typed under Other ends the walk too, in any case', async () => {
  fresh()
  const { env, values } = walkEnv([made(1)], [{ gives: ' STOP ' }])
  expect(await walk(env, WINDOW)).toContain('It ended on Stop.')
  expect(values.list.items[0]?.state).toBe('open')
})

test('a reply typed under Other is written as the reply form, trimmed; text that is one answer\'s label ignoring case writes that answer', async () => {
  fresh()
  const reply = walkEnv([made(1)], [{ gives: '  use sqlite, please  ' }])
  await walk(reply.env, WINDOW)
  expect(reply.values.list.items[0]).toMatchObject({ state: 'done-waiting', answer: 'use sqlite, please', replied: true })
  fresh()
  const label = walkEnv([made(1, { yesno: true })], [{ gives: 'YES' }])
  await walk(label.env, WINDOW)
  expect(label.values.list.items[0]).toMatchObject({ state: 'done-waiting', answer: 'yes', replied: false })
})

test('an item changed while its question was up takes no answer: nothing is written and the next question opens with the changed line', async () => {
  const changes: [string, Item, Step['during']][] = [
    ['a new title', made(1), edit => edit(1, it => ({ ...it, title: 'Something else' }))],
    ['a changed done label', made(1), edit => edit(1, it => ({ ...it, doneLabel: 'Ship it' }))],
    ['relabelled options', pick(1), edit => edit(1, it => ({ ...it, options: [SQLITE, { ...POSTGRES, label: 'Use mysql' }] }))],
    ['reordered options', pick(1), edit => edit(1, it => ({ ...it, options: [{ ...SQLITE, recommended: true }, { ...POSTGRES, recommended: false }] }))],
    ['an answer sent elsewhere', made(1), edit => edit(1, it => ({ ...it, state: 'done-pending', answer: 'done' }))],
    ['an agent append after an answer', made(1), edit => edit(1, it => ({ ...it, thread: [{ speaker: 'human', words: 'Use sqlite' }, { speaker: 'agent', words: 'Which version?' }] }))],
  ]
  for (const [name, item, during] of changes) {
    fresh()
    const label = item.options.length > 0 ? 'Use sqlite' : 'Done'
    const { env, values, asked, debug } = walkEnv([item, made(2)], [{ gives: label, during }, { gives: 'Stop' }])
    const text = await walk(env, WINDOW)
    expect([name, asked.map(a => a.header)]).toEqual([name, ['#1', '#2']])
    expect([name, lines(asked[1]?.question ?? '')[0]]).toEqual([name, '#1 changed while it was shown, so nothing was sent.'])
    expect([name, values.list.items.some(it => it.state === 'done-waiting')]).toEqual([name, false])
    expect([name, text.includes('The walk sent nothing;')]).toEqual([name, true])
    expect(debug).toContain(`human-plugin: walk ask #1: label "${label}"; record matched; refused as changed`)
    // The changed item's new content was not what the person saw, so it is not posed; the item asked after it, which Stop ended on, is.
    expect([name, values.list.items.map(it => it.posed)]).toEqual([name, [false, true]])
  }
})

test('an item the agent removed while its question was up is reported as gone, and the next question opens with that line', async () => {
  fresh()
  const { env, debug, asked } = walkEnv([made(1), made(2)], [{ gives: 'Done', during: (_edit, values) => without(values, 1) }, { gives: 'Stop' }])
  await walk(env, WINDOW)
  expect(debug).toContain('human-plugin: walk ask #1: label "Done"; record matched; left the list')
  expect(lines(asked[1]?.question ?? '')[0]).toBe('#1 left the list while it was shown, so nothing was sent.')
})

test('a note edit, a brief edit and an agent append to an item never answered leave the answer written', async () => {
  fresh()
  const { env, values } = walkEnv(
    [made(1)],
    [{ gives: 'Done', during: edit => edit(1, it => ({ ...it, note: 'A new note', detail: `${it.detail}\n\nAppended by the agent`, unread: true })) }],
  )
  const text = await walk(env, WINDOW)
  // The answer is written, but the item's brief and note changed while the question was up, so the item as it now reads is not what the person saw: it is not posed.
  expect(itemOf(values, 1)).toMatchObject({ state: 'done-waiting', note: 'A new note', unread: false, posed: false })
  expect(text).toBe(
    ['  answered #1 with done', '  It asked about every open item.', '  The walk sent 1 answer; when it ended, nothing was left open.'].join('\n'),
  )
})

test('a rejected dialog (closed, expired or refused) ends the walk: no answer is written for its item, which is posed, the earlier answers stay, its message is logged, and the end text names the item', async () => {
  fresh()
  const { env, values, debug, asked } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: { rejects: 'The user dismissed the question' } }])
  const text = await walk(env, WINDOW)
  expect(asked).toHaveLength(2)
  expect(values.list.items.map(it => it.state)).toEqual(['done-waiting', 'open', 'open'])
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, false])
  expect(text).toBe(
    [
      '  It ended when the question on #2 was closed, timed out or refused; nothing was sent for it. /todo 2 <form> answers it while it is open.',
      '  The walk sent 1 answer; when it ended, 2 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(debug).toContain('human-plugin: walk ask #2: rejected: The user dismissed the question; record matched; closed')
})

test('a rejected dialog ends the walk: the answer before it is written and its notice released at the walk\'s end, the item is left open and unchanged but read and posed, and no item after it is asked', async () => {
  fresh()
  const { env, values, clock, timers, submitted, asked } = walkEnv(
    [made(1), made(2, { unread: true }), made(3)],
    [{ gives: 'Done' }, { gives: { rejects: 'The user dismissed the question' } }],
  )
  clock.now = 1000
  await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2'])
  expect(values.list.items.map(it => it.state)).toEqual(['done-waiting', 'open', 'open'])
  // No answer is written for the closed item: it is as it was, its unread mark aside, which showing its question cleared, and its posed mark, which the question shown set.
  expect(itemOf(values, 2)).toEqual(made(2, { posed: true }))
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([{ text: doneNotice(itemOf(values, 1)) }])
  expect(pending()).toEqual({ held: [], waiting: [] })
})

test('a walk whose first dialog is rejected, whatever the message says, asks nothing more, writes no answer, owes no notice, and ends naming the item, which is posed, the other items still open, unread and unposed', async () => {
  for (const message of ['The user dismissed the question', 'no answer (No response after 20s — the user may be away from keyboard.)', 'the dialog was closed or refused']) {
    fresh()
    const { env, values, clock, timers, submitted, debug, asked } = walkEnv(
      [made(1, { unread: true }), made(2, { unread: true }), made(3, { blocking: true, unread: true })],
      [{ gives: { rejects: message } }],
    )
    clock.now = 1000
    const text = await walk(env, WINDOW)
    expect([message, asked.map(a => a.header)]).toEqual([message, ['#3']])
    expect([message, text]).toEqual([
      message,
      [
        '  It ended when the question on #3 was closed, timed out or refused; nothing was sent for it. /todo 3 <form> answers it while it is open.',
        '  The walk sent nothing; when it ended, 3 items were still open. /todo answer asks about any item still open.',
      ].join('\n'),
    ])
    // The rejection's message is for the debug line alone.
    expect(text).not.toContain(message)
    expect([message, values.list.items.map(it => [it.state, it.unread, it.posed])]).toEqual([message, [['open', true, false], ['open', true, false], ['open', false, true]]])
    expect(debug.filter(line => line.startsWith('human-plugin: walk ask '))).toEqual([`human-plugin: walk ask #3: rejected: ${message}; record matched; closed`])
    // No answer was written, so no undo window waits and no tick runs: the one timer is the walk's release, which finds nothing owed.
    expect(timers.map(timer => [timer.once, timer.ms])).toEqual([[true, 1000]])
    await tickAt(timers, clock, 1000)
    expect(submitted).toEqual([])
    expect(pending()).toEqual({ held: [], waiting: [] })
    expect(timers).toEqual([])
    expect(offer({ id: 9, text: 'after' })).toBe('submit')
  }
})

test('a skipped item, then a dialog that resolves with afkTimeoutMs: the walk ends with the auto-continue text, asks no item after it, and counts the skipped item as still open', async () => {
  fresh()
  const { env, values, asked } = walkEnv(
    [made(1), made(2), made(3), made(4)],
    [{ gives: 'Done' }, { gives: 'Skip' }, { gives: 'Done', seen: 'auto' }],
  )
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2', '#3'])
  expect(lines(asked[2]?.question ?? '')[0]).toBe('skipped #2')
  expect(values.list.items.map(it => it.state)).toEqual(['done-waiting', 'open', 'open', 'open'])
  // The question the engine answered for the absent person was not seen, so #3 is not posed; the two before it were shown.
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, false, false])
  expect(text).toBe(
    [
      '  It ended when the question auto-continued while you were away; nothing was sent for #3.',
      '  The walk sent 1 answer; when it ended, 3 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
})

test('a walk after a walk that ended on a rejected dialog asks that item after the items no walk has shown, and then in its place in the ranking', async () => {
  fresh()
  const { env, asked, steps } = walkEnv(
    [made(1), made(2, { blocking: true }), made(3)],
    [{ gives: { rejects: 'The user dismissed the question' } }],
  )
  await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#2'])
  steps.push({ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' })
  await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#2', '#1', '#3', '#2'])
})

test('after a walk that skipped item A and was closed on item B, a new walk asks the first item no walk has shown, and asks A and B after every such item, in the ranking', async () => {
  fresh()
  const { env, values, asked, steps } = walkEnv(
    [made(1, { blocking: true }), made(2), made(3), made(4, { blocking: true })],
    [{ gives: 'Skip' }, { gives: { rejects: 'The user dismissed the question' } }],
  )
  await walk(env, WINDOW)
  // A is #1, skipped, and B is #4, closed: both blocking, so the first walk asked them before the others.
  expect(asked.map(a => a.header)).toEqual(['#1', '#4'])
  expect(values.list.items.map(it => it.posed)).toEqual([true, false, false, true])
  steps.push({ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' })
  await walk(env, WINDOW)
  expect(asked.map(a => a.header).slice(2)).toEqual(['#2', '#3', '#1', '#4'])
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, true, true])
})

test('a result that carries afkTimeoutMs writes nothing and ends with the auto-continue text; its record line says present', async () => {
  fresh()
  const { env, values, debug } = walkEnv([made(1), made(2)], [{ gives: 'Done', seen: 'auto' }])
  const text = await walk(env, WINDOW)
  expect(values.list.items.map(it => it.state)).toEqual(['open', 'open'])
  expect(values.list.items.map(it => it.posed)).toEqual([false, false])
  expect(text).toBe(
    [
      '  It ended when the question auto-continued while you were away; nothing was sent for #1.',
      '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(debug).toEqual(['human-plugin: walk record for #1: afkTimeoutMs present', 'human-plugin: walk ask #1: label "Done"; record matched; not written'])
})

test('a rejected dialog whose record carries afkTimeoutMs writes nothing and ends the walk as closed like any rejection, not as auto-continued; its message is logged, and no item after it is asked', async () => {
  fresh()
  const message = 'no answer (No response after 20s — the user may be away from keyboard.)'
  const asking = (question: string): unknown => ({ questions: [{ question }] })
  const { env, values, debug, asked } = walkEnv(
    [made(1), made(2)],
    [{ gives: { rejects: message }, observed: { call: asking, result: { result: { afkTimeoutMs: 20000 } } } }],
  )
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1'])
  expect(values.list.items.map(it => it.state)).toEqual(['open', 'open'])
  // The exemption comes before the mark a rejection sets: the person was away, so the question was not seen.
  expect(values.list.items.map(it => it.posed)).toEqual([false, false])
  expect(text).toBe(
    [
      '  It ended when the question on #1 was closed, timed out or refused; nothing was sent for it. /todo 1 <form> answers it while it is open.',
      '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(walkLines(debug)).toEqual(['human-plugin: walk record for #1: afkTimeoutMs present', `human-plugin: walk ask #1: rejected: ${message}; record matched; closed`])
})

test('a result that carries afkTimeoutMs marks nothing even when its record is of another question: the walk ends as one that cannot be confirmed, and the item stays unposed', async () => {
  fresh()
  const other = (question: string): unknown => ({ questions: [{ question: `${question} (another)` }] })
  const { env, values, debug } = walkEnv([made(1), made(2)], [{ gives: 'Done', observed: { call: other, result: { result: { afkTimeoutMs: 20000 } } } }])
  const text = await walk(env, WINDOW)
  expect(lines(text)[0]).toBe('  It ended because the answer to #1 could not be confirmed as yours; nothing was sent, and this was logged.')
  expect(values.list.items.map(it => [it.state, it.posed])).toEqual([['open', false], ['open', false]])
  expect(debug).toContain('human-plugin: walk ask #1: label "Done"; record other question; not written')
})

// The walk reads a rejected dialog before it reads the record of the call, so the record decides nothing about a rejection: the observer saw none, or one for another question.
for (const [seen, state, what] of [
  ['none', 'missing', 'the observer made no record of it'],
  ['other', 'other question', "the observer's record is of another question"],
] as const) {
  test(`a rejected dialog ends the walk as closed when ${what}, not as one that cannot be confirmed: the ask line ends record ${state}; closed`, async () => {
    fresh()
    const message = 'The user dismissed the question'
    const { env, values, debug, asked } = walkEnv([made(1), made(2)], [{ gives: { rejects: message }, seen }])
    const text = await walk(env, WINDOW)
    expect(asked.map(a => a.header)).toEqual(['#1'])
    expect(values.list.items.map(it => it.state)).toEqual(['open', 'open'])
    // A record that is missing, or of another question, carries no afkTimeoutMs: the rejection marks the item posed.
    expect(values.list.items.map(it => it.posed)).toEqual([true, false])
    expect(text).toBe(
      [
        '  It ended when the question on #1 was closed, timed out or refused; nothing was sent for it. /todo 1 <form> answers it while it is open.',
        '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
      ].join('\n'),
    )
    expect(debug).toContain(`human-plugin: walk ask #1: rejected: ${message}; record ${state}; closed`)
  })
}

test('an answer the observer saw no result for, or only a result for another question, writes no answer, ends as one that cannot be confirmed, marks its item posed, and logs a line', async () => {
  for (const [seen, state] of [['none', 'missing'], ['other', 'other question']] as const) {
    fresh()
    const { env, values, debug } = walkEnv([made(1), made(2)], [{ gives: 'Done', seen }])
    const text = await walk(env, WINDOW)
    expect([seen, values.list.items.map(it => it.state)]).toEqual([seen, ['open', 'open']])
    expect([seen, values.list.items.map(it => it.posed)]).toEqual([seen, [true, false]])
    expect(text).toBe(
      [
        '  It ended because the answer to #1 could not be confirmed as yours; nothing was sent, and this was logged.',
        '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
      ].join('\n'),
    )
    expect(debug).toContain(`human-plugin: walk ask #1: label "Done"; record ${state}; not written`)
  }
})

test('the observer records nothing while no walk is asking', () => {
  fresh()
  const { env, debug } = walkEnv([], [])
  observeAsked(env, { questions: [{ question: 'Which?' }] }, { result: { answers: {} } })
  expect(debug).toEqual([])
})

test('the observer makes no record of a call it cannot read: the walk then cannot confirm the answer', async () => {
  const unreadable = [undefined, null, 'Which?', 7, {}, { questions: 'Which?' }, { questions: [] }, { questions: [null] }, { questions: [{ question: 7 }] }]
  for (const call of unreadable) {
    fresh()
    const { env, values, debug } = walkEnv([made(1)], [{ gives: 'Done', observed: { call: () => call, result: { result: { answers: {} } } } }])
    expect(await walk(env, WINDOW)).toContain('could not be confirmed as yours')
    expect(values.list.items[0]?.state).toBe('open')
    // No record says the person was away, so the question counts as shown.
    expect(values.list.items[0]?.posed).toBe(true)
    expect(debug.filter(line => line.includes('walk record'))).toEqual([])
  }
})

test('the observer reads afkTimeoutMs from an object result only: it is present when the result carries a value for it, absent otherwise', async () => {
  const asking = (question: string): unknown => ({ questions: [{ question }] })
  const absent = [undefined, null, 'Error: dismissed', { result: 'Error: dismissed' }, { result: { answers: {} } }, { result: { afkTimeoutMs: undefined } }]
  const present = [{ result: { afkTimeoutMs: 20000 } }, { result: { afkTimeoutMs: 0 } }, { result: { afkTimeoutMs: null } }]
  for (const result of absent) {
    fresh()
    const { env, values, debug } = walkEnv([made(1)], [{ gives: 'Done', observed: { call: asking, result } }])
    await walk(env, WINDOW)
    expect([result, values.list.items[0]?.state]).toEqual([result, 'done-waiting'])
    expect([result, values.list.items[0]?.posed]).toEqual([result, true])
    expect(debug).toContain('human-plugin: walk record for #1: afkTimeoutMs absent')
  }
  for (const result of present) {
    fresh()
    const { env, values, debug } = walkEnv([made(1)], [{ gives: 'Done', observed: { call: asking, result } }])
    expect(await walk(env, WINDOW)).toContain('It ended when the question auto-continued while you were away')
    expect([result, values.list.items[0]?.state]).toEqual([result, 'open'])
    expect([result, values.list.items[0]?.posed]).toEqual([result, false])
    expect(debug).toContain('human-plugin: walk record for #1: afkTimeoutMs present')
  }
})

test('a throw after an answer was written ends with the error reason, counts the written answer, and logs the error', async () => {
  fresh()
  const { env, values, shown, breakGet } = walkEnv([made(1), made(2)], [{ gives: 'Done' }])
  breakGet.when = list => list.items.some(it => it.state === 'done-waiting')
  const text = await walk(env, WINDOW)
  expect(text).toBe(
    [
      '  answered #1 with done',
      '  It stopped on an error, which was logged.',
      '  The walk sent 1 answer; when it ended, 1 item was still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(itemOf(values, 1).state).toBe('done-waiting')
  expect(shown.filter(line => line.startsWith('human-plugin: the walk stopped on an error: '))).toHaveLength(1)
  expect(shown.join('\n')).toContain('list unreadable')
})

test('a throw from the read of the list for the end text, after an answer was written, ends with the error reason and the sent count, logs the error, and leaves the answer written', async () => {
  fresh()
  const { env, values, shown, breakGet } = walkEnv([made(1)], [{ gives: 'Done' }])
  // Two reads of the list follow the answer: the loop's, which finds nothing left to ask about, and the end text's, which throws.
  let reads = 0
  breakGet.when = list => list.items.some(it => it.state === 'done-waiting') && ++reads === 2
  const text = await walk(env, WINDOW)
  expect(text).toBe(
    [
      '  answered #1 with done',
      '  It stopped on an error, which was logged.',
      '  The walk sent 1 answer; /todo shows what is still open.',
    ].join('\n'),
  )
  expect(itemOf(values, 1).state).toBe('done-waiting')
  expect(shown.filter(line => line.startsWith('human-plugin: the walk stopped on an error: '))).toHaveLength(1)
  expect(shown.join('\n')).toContain('list unreadable')
})

test('a throw from the read of the list for the end text, after the last item was skipped or its question closed, ends with the error reason: the skipped line, if any, and the sent count stand, and /todo shows what is still open', async () => {
  const errored = ['  It stopped on an error, which was logged.', '  The walk sent nothing; /todo shows what is still open.']
  // The posed write's read of the list is the first to follow a dialog. After a Skip two more follow it: the loop's, which finds nothing left to ask about, and the end
  // text's, which throws. A rejection ends the walk at once, so the end text's read is the only one after the posed write's.
  for (const [how, gives, reads, expected] of [
    ['a Skip', 'Skip', 3, ['  skipped #1', ...errored]],
    ['a rejected dialog', { rejects: 'The user dismissed the question' }, 2, errored],
  ] as const) {
    fresh()
    let armed = false
    let count = 0
    const { env, values, shown, breakGet } = walkEnv([made(1)], [{ gives, during: () => void (armed = true) }])
    breakGet.when = () => armed && ++count === reads
    const text = await walk(env, WINDOW)
    expect([how, text]).toEqual([how, expected.join('\n')])
    expect([how, itemOf(values, 1).state]).toEqual([how, 'open'])
    expect(shown.filter(line => line.startsWith('human-plugin: the walk stopped on an error: '))).toHaveLength(1)
  }
})

test('a walk whose session ended writes and asks nothing more, whatever its open dialog returns, and says so', async () => {
  for (const gives of ['Done', { rejects: 'The user dismissed the question' }, 'Stop'] as const) {
    fresh()
    let release = (): void => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const { env, values, asked, debug } = walkEnv([made(1), made(2)], [{ gives, wait: gate }])
    const running = walk(env, WINDOW)
    await settle()
    endWalk()
    // The new session's list: an item filed after the /clear takes the number the old walk's item had.
    values.list = { items: [made(1, { title: 'Filed after the clear' })], next: 2, term: null }
    release()
    const text = await running
    expect(asked).toHaveLength(1)
    expect(values.list.items).toEqual([made(1, { title: 'Filed after the clear' })])
    expect(lines(text)[0]).toBe('  It ended with its session; nothing more was asked or sent.')
    expect(walkLines(debug).pop()?.endsWith('; session ended')).toBe(true)
  }
})

test('a session that ends after the dialog returns and before the answer\'s list update runs writes no answer, leaves the list as the posed write left it, and ends the walk with its session\'s reason line', async () => {
  fresh()
  const items = [made(1), made(2)]
  let armed = false
  let reads = 0
  const { env, values, timers, submitted, debug, breakGet } = walkEnv(items, [{ gives: 'Done', during: () => void (armed = true) }])
  // The first read of the list once the dialog has returned is the posed write's update; the second is the guarded answer write's own update, which the walk reaches after
  // its last check of its session. The session ends as the second is answered.
  breakGet.when = () => {
    if (!armed || ++reads < 2) return false
    armed = false
    endWalk()
    return false
  }
  const text = await walk(env, WINDOW)
  expect(values.list).toEqual({ items: [made(1, { posed: true }), made(2)], next: 3, term: null })
  expect(timers).toEqual([])
  expect(submitted).toEqual([])
  expect(text).toBe(
    [
      '  It ended with its session; nothing more was asked or sent.',
      '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(debug).toContain('human-plugin: walk ask #1: label "Done"; record matched; session ended')
})

test('a write the guard refuses because the session ended starts no ticker: an earlier answer left in its undo window is not ended afterwards, and no notice is sent', async () => {
  fresh()
  let armed = false
  let reads = 0
  const { env, values, clock, timers, submitted, debug, breakGet } = walkEnv(
    [made(1), made(2)],
    [{ gives: 'Done' }, { gives: 'Done', during: () => void (armed = true) }],
  )
  clock.now = 1000
  // The session ends as its end hook ends it, stopping the ticker and releasing the walk's flag, at the second read of the list once the second dialog has returned (the
  // first is the posed write's), which is the guarded answer write's own update. The first answer is by then in its undo window, and the first tick would end it.
  breakGet.when = () => {
    if (!armed || ++reads < 2) return false
    armed = false
    stopTicker()
    endWalk()
    return false
  }
  const text = await walk(env, WINDOW)
  expect(text).toBe(
    [
      '  It ended with its session; nothing more was asked or sent.',
      '  The walk sent 1 answer; when it ended, 1 item was still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(debug).toContain('human-plugin: walk ask #2: label "Done"; record matched; session ended')
  expect(timers).toEqual([])
  await tickAt(timers, clock, 1000)
  expect(values.list.items.map(it => it.state)).toEqual(['done-waiting', 'open'])
  expect(submitted).toEqual([])
})

test('a walk started after a session ended keeps its flag when the old walk settles, so a third walk is told one is asking', async () => {
  fresh()
  let releaseOld = (): void => {}
  let releaseNew = (): void => {}
  const gateOld = new Promise<void>(resolve => (releaseOld = resolve))
  const gateNew = new Promise<void>(resolve => (releaseNew = resolve))
  const { env, asked } = walkEnv([made(1)], [{ gives: 'Skip', wait: gateOld }, { gives: 'Skip', wait: gateNew }])
  const old = walk(env, WINDOW)
  await settle()
  endWalk()
  const newer = walk(env, WINDOW)
  await settle()
  expect(asked).toHaveLength(2)
  releaseOld()
  expect(await old).toContain('It ended with its session')
  expect(await walk(env, WINDOW)).toBe(ALREADY_ASKING)
  expect(asked).toHaveLength(2)
  releaseNew()
  expect(await newer).toContain('It asked about every open item.')
})

test('a session that ends between two questions ends the walk before it asks again, and the outcome of the last answer is in its text', async () => {
  fresh()
  let armed = false
  let reads = 0
  const { env, asked, breakGet } = walkEnv([made(1), made(2)], [{ gives: 'Skip', during: () => void (armed = true) }, { gives: 'Skip' }])
  // The read of the list that comes before the second question, the second since the dialog returned (the first is the posed write's), finds the session over.
  breakGet.when = () => {
    if (!armed || ++reads < 2) return false
    armed = false
    endWalk()
    return false
  }
  const text = await walk(env, WINDOW)
  expect(asked).toHaveLength(1)
  expect(lines(text).slice(0, 2)).toEqual(['  skipped #1', '  It ended with its session; nothing more was asked or sent.'])
})

// The posed mark: a walk sets it on the item whose question it showed, once the dialog has returned and before the answer is read or written. These tests read it off the
// list the walk leaves; the guard of its write (the session, and the item as shown) is tested at the reads of the list that the write makes.
const SHOWN: [string, Item, Step][] = [
  ['an option', pick(1), { gives: 'Use sqlite' }],
  ['a done', made(1), { gives: 'Done' }],
  ['a reply typed under Other', made(1), { gives: 'Use sqlite, please' }],
  ['Skip', made(1), { gives: 'Skip' }],
  ['Stop', made(1), { gives: 'Stop' }],
  ['a stop typed under Other', made(1), { gives: ' STOP ' }],
  ['blank text', made(1), { gives: '   ' }],
  ['a rejected dialog', made(1), { gives: { rejects: 'The user dismissed the question' } }],
  ['a rejected dialog the observer made no record of', made(1), { gives: { rejects: 'The user dismissed the question' }, seen: 'none' }],
  ['a rejected dialog whose record is of another question', made(1), { gives: { rejects: 'The user dismissed the question' }, seen: 'other' }],
  ['an answer the observer made no record of', made(1), { gives: 'Done', seen: 'none' }],
  ['an answer whose record is of another question', made(1), { gives: 'Done', seen: 'other' }],
]

test('every result whose record carries no afkTimeoutMs marks the item its question showed posed: an answer, Skip, Stop, blank text, a rejection, and an answer that cannot be confirmed', async () => {
  for (const [name, item, step] of SHOWN) {
    fresh()
    const { env, values } = walkEnv([item], [step])
    await walk(env, WINDOW)
    expect([name, itemOf(values, 1).posed]).toEqual([name, true])
  }
})

test('an item the walk answered is posed and in its undo window, and the mark leaves the answer as the same path writes it', async () => {
  for (const [name, item, gives] of [['an option', pick(1), 'Use sqlite'], ['a done', made(1), 'Done'], ['a reply', made(1), 'Use sqlite, please']] as const) {
    fresh()
    const { env, values } = walkEnv([item], [{ gives }])
    await walk(env, WINDOW)
    expect([name, itemOf(values, 1).state, itemOf(values, 1).posed]).toEqual([name, 'done-waiting', true])
  }
})

test('the mark is written first, in a write of its own, while the item is still open and as the question showed it, and only then is the answer written', async () => {
  fresh()
  let armed = false
  const seen: Item[] = []
  const { env, values, breakGet } = walkEnv([made(1)], [{ gives: 'Done', during: () => void (armed = true) }])
  breakGet.when = list => {
    if (armed) seen.push(list.items[0] as Item)
    return false
  }
  await walk(env, WINDOW)
  // The reads of the list once the dialog has returned: the mark's own (nothing written yet), the answer write's (the mark is in, the answer is not), the loop's and the end text's.
  expect(seen.map(it => [it.posed, it.state])).toEqual([[false, 'open'], [true, 'open'], [true, 'done-waiting'], [true, 'done-waiting']])
  expect(itemOf(values, 1)).toMatchObject({ posed: true, state: 'done-waiting' })
})

test('a result that carries afkTimeoutMs leaves its item unposed whatever else it says, resolved or rejected, and the items asked before it keep the mark their questions set', async () => {
  const asking = (question: string): unknown => ({ questions: [{ question }] })
  const another = (question: string): unknown => ({ questions: [{ question: `${question} (another)` }] })
  const away = { result: { afkTimeoutMs: 20000 } }
  const results: [string, Step][] = [
    ['an answer', { gives: 'Done', seen: 'auto' }],
    ['Skip', { gives: 'Skip', seen: 'auto' }],
    ['Stop', { gives: 'Stop', seen: 'auto' }],
    ['a rejection', { gives: { rejects: 'no answer (No response after 20s)' }, observed: { call: asking, result: away } }],
    ['a rejection whose record is of another question', { gives: { rejects: 'no answer (No response after 20s)' }, observed: { call: another, result: away } }],
    ['an answer whose record is of another question', { gives: 'Done', observed: { call: another, result: away } }],
  ]
  for (const [name, step] of results) {
    fresh()
    const { env, values } = walkEnv([made(1), made(2)], [{ gives: 'Skip' }, step])
    await walk(env, WINDOW)
    expect([name, values.list.items.map(it => it.posed)]).toEqual([name, [true, false]])
  }
})

test('a walk whose session ended before its dialog returned marks nothing, whatever the dialog returns, though the list now holds an item of the same number and content', async () => {
  for (const gives of ['Skip', 'Done', 'Stop', { rejects: 'The user dismissed the question' }] as const) {
    fresh()
    let release = (): void => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const { env, values } = walkEnv([made(1)], [{ gives, wait: gate }])
    const running = walk(env, WINDOW)
    await settle()
    endWalk()
    // The new session's list: an item filed after the /clear takes the number the old walk's item had, and reads as it did.
    values.list = { items: [made(1)], next: 2, term: null }
    release()
    await running
    expect([gives, values.list]).toEqual([gives, { items: [made(1)], next: 2, term: null }])
  }
})

test('a session that ends after the dialog returned and before the mark\'s list update runs marks nothing, though the list that update reads holds an item of the same number and content', async () => {
  fresh()
  let armed = false
  const { env, values, timers, submitted, breakGet } = walkEnv([made(1)], [{ gives: 'Skip', during: () => void (armed = true) }])
  // The first read of the list once the dialog has returned is the mark's own update, which the walk reaches after its last check of its session. The session ends as that read is
  // answered, and the list it is answered with is the next session's.
  breakGet.when = () => {
    if (!armed) return false
    armed = false
    endWalk()
    values.list = { items: [made(1)], next: 2, term: null }
    return false
  }
  const text = await walk(env, WINDOW)
  expect(values.list).toEqual({ items: [made(1)], next: 2, term: null })
  expect(lines(text)).toContain('  It ended with its session; nothing more was asked or sent.')
  expect(submitted).toEqual([])
  expect(timers.filter(timer => !timer.once)).toEqual([])
})

test('an item the agent changes while its dialog is open stays unposed when the dialog returns, whether or not an earlier walk had shown it: the change cleared the mark, and its new content was not shown', async () => {
  for (const [name, item] of [['an item no walk had shown', made(1)], ['an item an earlier walk had shown', made(1, { posed: true })]] as const) {
    fresh()
    const appends: Step['during'] = (_edit, values) => {
      const out = act(values.list, { action: 'append', id: 1, text: 'Which version?' }, { agent: null, now: 0 })
      if ('deny' in out) throw new Error(out.deny)
      values.list = out.store
    }
    const { env, values } = walkEnv([item], [{ gives: 'Skip', during: appends }])
    await walk(env, WINDOW)
    expect([name, itemOf(values, 1).detail]).toEqual([name, 'Brief 1.\n\nWhich version?'])
    expect([name, itemOf(values, 1).posed]).toEqual([name, false])
  }
})

test('an item the agent changes after a walk showed it is asked before the items that walk showed, and the next walk marks it again', async () => {
  fresh()
  const { env, values, asked, steps } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' }])
  await walk(env, WINDOW)
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, true])
  const out = act(values.list, { action: 'update', id: 3, title: 'Retitled' }, { agent: null, now: 0 })
  if ('deny' in out) throw new Error(out.deny)
  values.list = out.store
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, false])
  steps.push({ gives: 'Skip' }, { gives: 'Skip' }, { gives: 'Skip' })
  await walk(env, WINDOW)
  expect(asked.slice(3).map(a => a.header)).toEqual(['#3', '#1', '#2'])
  expect(values.list.items.map(it => it.posed)).toEqual([true, true, true])
})

test('a posed write that fails is logged as one row and the walk goes on: the item stays unposed, and the next question is asked', async () => {
  fresh()
  let armed = false
  const { env, values, shown, asked, breakGet } = walkEnv([made(1), made(2)], [{ gives: 'Skip', during: () => void (armed = true) }, { gives: 'Skip' }])
  // The first read of the list once the dialog has returned is the mark's, and it throws once.
  breakGet.when = () => {
    if (!armed) return false
    armed = false
    return true
  }
  const text = await walk(env, WINDOW)
  expect(asked.map(a => a.header)).toEqual(['#1', '#2'])
  expect(values.list.items.map(it => it.posed)).toEqual([false, true])
  expect(shown).toEqual(['human-plugin: the posed mark of #1 was not set: Error: list unreadable'])
  expect(text).toContain('It asked about every open item.')
})

test('an answer whose posed write failed is still read and written, and the item stays unposed', async () => {
  fresh()
  let armed = false
  const { env, values, shown, breakGet } = walkEnv([made(1)], [{ gives: 'Done', during: () => void (armed = true) }])
  breakGet.when = () => {
    if (!armed) return false
    armed = false
    return true
  }
  const text = await walk(env, WINDOW)
  expect(itemOf(values, 1)).toMatchObject({ state: 'done-waiting', posed: false })
  expect(shown).toEqual(['human-plugin: the posed mark of #1 was not set: Error: list unreadable'])
  expect(text).toContain('The walk sent 1 answer; when it ended, nothing was left open.')
})

test('the debug lines word every return and every outcome, and none holds a reply\'s text', async () => {
  fresh()
  const secret = 'a reply that must not be logged'
  const { env, debug } = walkEnv([made(1), pick(2), made(3), made(4)], [{ gives: 'Done' }, { gives: 'Use postgres' }, { gives: secret }, { gives: '' }])
  await walk(env, WINDOW)
  expect(walkLines(debug)).toEqual([
    'human-plugin: walk record for #1: afkTimeoutMs absent',
    'human-plugin: walk ask #1: label "Done"; record matched; written',
    'human-plugin: walk record for #2: afkTimeoutMs absent',
    'human-plugin: walk ask #2: label "Use postgres"; record matched; written',
    'human-plugin: walk record for #3: afkTimeoutMs absent',
    `human-plugin: walk ask #3: text of ${secret.length} characters; record matched; written`,
    'human-plugin: walk record for #4: afkTimeoutMs absent',
    'human-plugin: walk ask #4: blank; record matched; skipped',
  ])
  expect(debug.join('\n')).not.toContain(secret)
})

// While a walk asks, no submit is tried (turns.ts): the engine refuses one made while the walk's command hook is in flight. The walk switches that on in the step it
// claims its session. Its end arms a one-shot timer, the release, and the hold lasts until that timer has run: the submit is made once the walk's hook has settled.
test('a tick that ends an answer\'s window while the walk is still asking submits nothing: the notice waits, its debug line says so, and the walk\'s end submits nothing either: its release does, when its timer fires', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, debug, asked } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Stop', wait: gate }])
  clock.now = 1000
  const running = walk(env, WINDOW)
  await until(() => asked.length === 2)
  await tickAt(timers, clock, 1000)
  expect(itemOf(values, 1).state).toBe('done-pending')
  expect(submitted).toEqual([])
  expect(pending()).toEqual({ held: [], waiting: [{ id: 1, text: doneNotice(itemOf(values, 1)) }] })
  expect(debug.filter(line => line.startsWith('human-plugin: sent #1 '))).toEqual([`human-plugin: sent #1 for press ${1000 - WINDOW} kept for the walk's release or the next turn`])
  // The session is idle: a second notice is kept too, not queued for a turn that is not running.
  expect(offer({ id: 2, text: 'while asking' })).toBe('walk')
  release()
  await running
  // The walk has returned and its release waits for its timer: the hold is still on, and nothing is submitted.
  expect(submitted).toEqual([])
  expect(offer({ id: 3, text: 'after the walk' })).toBe('walk')
  expect(oneShots(timers)).toEqual([1000])
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([{ text: [doneNotice(itemOf(values, 1)), 'while asking', 'after the walk'].join('\n\n') }])
  expect(pending()).toEqual({ held: [], waiting: [] })
  // The prompt is starting a turn: a notice offered after the release goes to that turn.
  expect(offer({ id: 3, text: 'later' })).toBe('queued')
})

test('with a turn running when the walk starts, a tick that ends an answer\'s window sends the notice to that turn\'s read point, as it does without a walk', async () => {
  fresh()
  startTurn()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, debug, asked } = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Stop', wait: gate }])
  clock.now = 1000
  const running = walk(env, WINDOW)
  await until(() => asked.length === 2)
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([])
  expect(debug.filter(line => line.startsWith('human-plugin: sent #1 '))).toEqual([`human-plugin: sent #1 for press ${1000 - WINDOW} to the running turn`])
  const appended: string[] = []
  await handOver(
    async text => {
      appended.push(text)
      return true
    },
    async () => () => true,
  )
  expect(appended).toEqual([doneNotice(itemOf(values, 1))])
  release()
  await running
})

test('every way a walk ends arms the release: a notice offered while it asked or after it ended waits, and once the release has run the next one takes the idle path', async () => {
  const ends: [string, Item[], Step[], boolean][] = [
    ['Stop', [made(1)], [{ gives: 'Stop' }], false],
    ['every open item asked', [made(1)], [{ gives: 'Skip' }], false],
    ['an answer written', [made(1)], [{ gives: 'Done' }], false],
    ['a closed dialog', [made(1)], [{ gives: { rejects: 'The user dismissed the question' } }], false],
    ['an answer that cannot be confirmed', [made(1)], [{ gives: 'Done', seen: 'none' }], false],
    ['an auto-continued question', [made(1)], [{ gives: 'Done', seen: 'auto' }], false],
    ['nothing open', [], [], false],
    ['an error', [made(1)], [], true],
  ]
  for (const [name, items, steps, throws] of ends) {
    fresh()
    const { env, breakGet, clock, timers, submitted } = walkEnv(items, steps)
    // The walk's first read of the list comes after it has claimed its session, so a notice offered there is offered while it asks.
    const probed: string[] = []
    breakGet.when = () => {
      if (probed.length === 0) probed.push(offer({ id: 8, text: 'while asking' }))
      return throws
    }
    await walk(env, WINDOW)
    // The release waits for its one-second timer, and the hold is on until it has run. None of these notices is for an item on the list, so the release delivers none.
    const armed = oneShots(timers)
    const kept = offer({ id: 9, text: 'after the walk' })
    await tickAt(timers, clock, 0, 'one-shots')
    expect([name, probed, armed, kept, submitted, offer({ id: 10, text: 'after the release' })]).toEqual([name, ['walk'], [1000], 'walk', [], 'submit'])
  }
})

test('a walk told that one is already asking arms nothing and leaves the first walk\'s hold on: the first walk\'s end arms the release that ends it', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, asked, clock, timers } = walkEnv([made(1)], [{ gives: 'Skip', wait: gate }])
  const first = walk(env, WINDOW)
  await until(() => asked.length === 1)
  expect(await walk(env, WINDOW)).toBe(ALREADY_ASKING)
  expect(oneShots(timers)).toEqual([])
  expect(offer({ id: 8, text: 'while asking' })).toBe('walk')
  release()
  await first
  expect(oneShots(timers)).toEqual([1000])
  expect(offer({ id: 9, text: 'after' })).toBe('walk')
  await tickAt(timers, clock, 0, 'one-shots')
  expect(offer({ id: 10, text: 'after the release' })).toBe('submit')
})

test('a walk that settles after its session ended arms no release and leaves the hold of a newer walk on; the newer walk\'s end arms its release, which ends it', async () => {
  fresh()
  let releaseOld = (): void => {}
  let releaseNew = (): void => {}
  const gateOld = new Promise<void>(resolve => (releaseOld = resolve))
  const gateNew = new Promise<void>(resolve => (releaseNew = resolve))
  const { env, asked, clock, timers } = walkEnv([made(1)], [{ gives: 'Skip', wait: gateOld }, { gives: 'Skip', wait: gateNew }])
  const old = walk(env, WINDOW)
  await until(() => asked.length === 1)
  // The session's end, as its end hook makes it.
  reset()
  endWalk()
  const newer = walk(env, WINDOW)
  await until(() => asked.length === 2)
  releaseOld()
  expect(await old).toContain('It ended with its session')
  expect(oneShots(timers)).toEqual([])
  expect(offer({ id: 8, text: 'while the newer walk asks' })).toBe('walk')
  releaseNew()
  await newer
  expect(oneShots(timers)).toEqual([1000])
  expect(offer({ id: 9, text: 'after' })).toBe('walk')
  await tickAt(timers, clock, 0, 'one-shots')
  expect(offer({ id: 10, text: 'after the release' })).toBe('submit')
})

test('a walk that settles after its session ended clears neither the hold nor the release of a newer walk that has already ended', async () => {
  fresh()
  let releaseOld = (): void => {}
  const gateOld = new Promise<void>(resolve => (releaseOld = resolve))
  const { env, asked, clock, timers } = walkEnv([made(1)], [{ gives: 'Skip', wait: gateOld }, { gives: 'Skip' }])
  const old = walk(env, WINDOW)
  await until(() => asked.length === 1)
  reset()
  endWalk()
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  releaseOld()
  expect(await old).toContain('It ended with its session')
  expect(oneShots(timers)).toEqual([1000])
  expect(offer({ id: 8, text: 'after' })).toBe('walk')
  await tickAt(timers, clock, 0, 'one-shots')
  expect(offer({ id: 9, text: 'after the release' })).toBe('submit')
})

// The release: one second after a walk's end, once its hook has settled, a one-shot timer submits what the walk left owed as one prompt.
test('a walk that wrote answers arms one one-shot timer of one second at its end and submits nothing before it fires; it then submits one prompt carrying the notice of each written answer whose item is still on the list, each once', async () => {
  fresh()
  const { env, values, clock, timers, submitted, debug } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Done' }, { gives: 'Done' }])
  clock.now = 1000
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  expect(submitted).toEqual([])
  // The tick ends the answers' windows while the hold is on, so their notices wait; the agent removes #2 before the release.
  await tickAt(timers, clock, 1000, 'ticks')
  await until(() => pending().waiting.length === 3)
  expect(submitted).toEqual([])
  // No walk is asking by then, and the debug line of each notice still says it is kept for the release.
  expect(debug.filter(line => line.startsWith('human-plugin: sent #')).map(line => line.replace(/ for press -?\d+/, ''))).toEqual(
    [1, 2, 3].map(id => `human-plugin: sent #${id} kept for the walk's release or the next turn`),
  )
  without(values, 2)
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: [1, 3].map(id => doneNotice(itemOf(values, id))).join('\n\n') }])
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(debug.filter(line => line.startsWith('human-plugin: released '))).toEqual(["human-plugin: released at the walk's end: notices for #1, #3"])
  expect(debug.filter(line => line.includes('via submit'))).toEqual([])
  // The release's prompt starts a turn: a notice offered after it goes to that turn.
  expect(offer({ id: 1, text: 'later' })).toBe('queued')
})

test('a walk that wrote an answer before a rejected question submits once at its end, the same wait: one prompt carrying the notice of the written answer, and none for the closed item or one after it', async () => {
  fresh()
  const { env, values, clock, timers, submitted } = walkEnv(
    [made(1), made(2), made(3)],
    [{ gives: 'Done' }, { gives: { rejects: 'The user dismissed the question' } }, { gives: 'Done' }],
  )
  clock.now = 1000
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: doneNotice(itemOf(values, 1)) }])
})

test('a walk with nothing owed at its end submits nothing when its release fires, logs no release line, and ends the hold', async () => {
  fresh()
  const { env, clock, timers, submitted, debug } = walkEnv([made(1), made(2)], [{ gives: 'Skip' }, { gives: 'Stop' }])
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([])
  expect(debug.filter(line => line.startsWith('human-plugin: released '))).toEqual([])
  expect(offer({ id: 9, text: 'after' })).toBe('submit')
})

test('a walk that wrote nothing, started while a turn ran whose end came during it, submits once a second after its end: the pointer to the notices that turn appended, then the notices it left waiting', async () => {
  fresh()
  startTurn()
  offer({ id: 1, text: '#1 is done: a' })
  await handOver(async () => true, async () => () => true)
  offer({ id: 2, text: '#2 is done: b' })
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, clock, timers, submitted, debug, asked } = walkEnv([made(1), made(2)], [{ gives: 'Stop', wait: gate }])
  const running = walk(env, WINDOW)
  await until(() => asked.length === 1)
  expect(endTurn('t1', false, () => true)).toBe(null)
  release()
  await running
  expect(submitted).toEqual([])
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([{ text: `${pointerText([1])}\n\n#2 is done: b` }])
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(debug.filter(line => line.startsWith('human-plugin: released '))).toEqual(["human-plugin: released at the walk's end: a pointer to #1, then notices for #2"])
})

test('a walk whose one-shot timer cannot be armed returns the end text it would have returned, logs the failure as one row and ends the hold: a notice offered after it takes the idle path, and the next turn appends the walk\'s owed notices once each', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, shown, asked, refuse } = walkEnv(
    [made(1), made(2), made(3)],
    [{ gives: 'Done' }, { gives: 'Done' }, { gives: 'Stop', wait: gate }],
  )
  refuse.arm = new Error('the clock refuses it')
  clock.now = 1000
  const running = walk(env, WINDOW)
  await until(() => asked.length === 3)
  await tickAt(timers, clock, 1000)
  await until(() => pending().waiting.length === 2)
  release()
  expect(await running).toBe(['  It ended on Stop.', '  The walk sent 2 answers; when it ended, 1 item was still open. /todo answer asks about any item still open.'].join('\n'))
  expect(shown).toHaveLength(1)
  expect(shown[0]).toContain("human-plugin: the notices the walk left could not be released at its end, so they wait for the next turn: Error: the clock refuses it")
  expect(oneShots(timers)).toEqual([])
  expect(submitted).toEqual([])
  expect(pending().waiting.map(notice => notice.id)).toEqual([1, 2])
  // The hold is off: a notice offered after the walk takes the idle path.
  expect(offer({ id: 3, text: 'after the walk' })).toBe('submit')
  // The next turn to start appends the walk's owed notices once each.
  startTurn()
  const appended: string[] = []
  await handOver(appendTo(appended), async () => () => true)
  await handOver(appendTo(appended), async () => () => true)
  expect(appended).toEqual([1, 2].map(id => doneNotice(itemOf(values, id))))
})

test('a walk whose release cannot be armed takes an earlier walk\'s pending release away and does not restore it: that walk\'s notices wait for the next turn, with the hold off', async () => {
  fresh()
  const { env, clock, timers, submitted, steps, refuse } = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  expect(oneShots(timers)).toEqual([1000])
  expect(pending().waiting.map(notice => notice.id)).toEqual([1])
  refuse.arm = new Error('the clock refuses it')
  steps.push({ gives: 'Stop' })
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([])
  expect(offer({ id: 2, text: 'after' })).toBe('submit')
  expect(submitted).toEqual([])
  expect(pending().waiting.map(notice => notice.id)).toEqual([1])
})

type Prompt = { origin: { kind: string }; context?: readonly string[] }
test('a release the engine refuses or that fails holds its notices for the human\'s next prompt, which carries each once, and the failure is logged as one row', async () => {
  for (const [how, refusal, row] of [
    ['a refusal', { drop: 'a hook refused it' }, 'human-plugin: a notice was not entered: a hook refused it'],
    ['a throw', { throws: new Error('the submit failed') }, 'human-plugin: Error: the submit failed'],
  ] as const) {
    fresh()
    const { env, values, clock, timers, submitted, shown, refuse } = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Done' }])
    refuse.submit = refusal
    clock.now = 1000
    await walk(env, WINDOW)
    await tickAt(timers, clock, 1000, 'ticks')
    await tickAt(timers, clock, 1000, 'one-shots')
    const notices = [1, 2].map(id => ({ id, text: doneNotice(itemOf(values, id)) }))
    expect([how, submitted]).toEqual([how, [{ text: notices.map(notice => notice.text).join('\n\n') }]])
    expect([how, shown]).toEqual([how, [row]])
    expect([how, pending()]).toEqual([how, { held: notices, waiting: [] }])
    // The session is idle again, and the human's next prompt carries each notice once.
    const seen: (readonly string[] | undefined)[] = []
    const next = async (e: Prompt): Promise<{ drop?: unknown }> => {
      seen.push(e.context)
      return {}
    }
    await carryHeld<Prompt, { drop?: unknown }>({ origin: { kind: 'composer' } }, next, () => true)
    await carryHeld<Prompt, { drop?: unknown }>({ origin: { kind: 'composer' } }, next, () => true)
    expect([how, seen]).toEqual([how, [[notices.map(notice => notice.text).join('\n\n')], undefined]])
    expect([how, offer({ id: 9, text: 'after' })]).toEqual([how, 'submit'])
  }
})

test('a release whose list read fails ends the hold and delivers the owed notices unchecked, logging the failure; with nothing owed it delivers nothing, and a notice offered after it takes the idle path', async () => {
  fresh()
  const owed = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Done' }])
  owed.clock.now = 1000
  await walk(owed.env, WINDOW)
  await tickAt(owed.timers, owed.clock, 1000, 'ticks')
  const texts = [1, 2].map(id => doneNotice(itemOf(owed.values, id)))
  // The agent removes #2, and the list cannot be read for the release: nothing checks the notice of #2, which is delivered with the other.
  without(owed.values, 2)
  owed.breakGet.when = () => true
  await tickAt(owed.timers, owed.clock, 1000, 'one-shots')
  expect(owed.submitted).toEqual([{ text: texts.join('\n\n') }])
  expect(owed.shown).toHaveLength(1)
  expect(owed.shown[0]).toContain("human-plugin: the list could not be read before the walk's notices were released, so they are released unchecked: Error: list unreadable")
  // The prompt starts a turn: a notice offered after the release goes to it.
  expect(offer({ id: 9, text: 'after' })).toBe('queued')

  fresh()
  const none = walkEnv([made(1)], [{ gives: 'Skip' }])
  await walk(none.env, WINDOW)
  none.breakGet.when = () => true
  await tickAt(none.timers, none.clock, 1000)
  expect(none.submitted).toEqual([])
  expect(none.shown).toHaveLength(1)
  expect(offer({ id: 9, text: 'after' })).toBe('submit')
})

test('a release that finds a turn running submits nothing: that turn takes the waiting notices, and its end submits what it leaves, a notice offered after the release among it', async () => {
  fresh()
  const { env, values, clock, timers, submitted } = walkEnv([made(1), made(2)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  expect(pending().waiting.map(notice => notice.id)).toEqual([1])
  // The human's prompt starts a turn before the release runs.
  startTurn()
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([])
  const appended: string[] = []
  await handOver(appendTo(appended), async () => () => true)
  expect(appended).toEqual([doneNotice(itemOf(values, 1))])
  expect(offer({ id: 2, text: 'after the release' })).toBe('queued')
  expect(endTurn('t1', false, () => true)?.text).toBe(`${pointerText([1])}\n\nafter the release`)
})

test('the notices an interrupt held, before the walk or during it, are not in the release\'s prompt, nor is a pointer to the interrupted turn\'s appended notices: the human\'s next prompt carries each once', async () => {
  fresh()
  // Held before the walk: a turn interrupted with a notice waiting.
  startTurn()
  offer({ id: 3, text: '#3 is done: before' })
  expect(endTurn('t0', true, () => true)).toBe(null)
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, asked } = walkEnv([made(1), made(2), made(3), made(4)], [{ gives: 'Done', wait: gate }, { gives: 'Stop' }])
  clock.now = 1000
  const running = walk(env, WINDOW)
  await until(() => asked.length === 1)
  // Held during the walk: a turn that appended a notice (whose pointer is dropped) and left another waiting is interrupted.
  startTurn()
  offer({ id: 4, text: '#4 is done: appended' })
  await handOver(async () => true, async () => () => true)
  offer({ id: 4, text: '#4 is done: during' })
  expect(endTurn('t1', true, () => true)).toBe(null)
  // The walk writes an answer after the interrupt, and its notice is released like any other.
  release()
  await running
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: doneNotice(itemOf(values, 1)) }])
  expect(pending().held).toEqual([{ id: 3, text: '#3 is done: before' }, { id: 4, text: '#4 is done: during' }])
  const seen: (readonly string[] | undefined)[] = []
  const next = async (e: Prompt): Promise<{ drop?: unknown }> => {
    seen.push(e.context)
    return {}
  }
  await carryHeld<Prompt, { drop?: unknown }>({ origin: { kind: 'composer' } }, next, () => true)
  await carryHeld<Prompt, { drop?: unknown }>({ origin: { kind: 'composer' } }, next, () => true)
  expect(seen).toEqual([['#3 is done: before\n\n#4 is done: during'], undefined])
})

test('a walk whose only owed notices are held ones submits nothing at its end, and they stay for the human\'s next prompt', async () => {
  fresh()
  startTurn()
  offer({ id: 1, text: '#1 is done: held' })
  expect(endTurn('t0', true, () => true)).toBe(null)
  const { env, clock, timers, submitted } = walkEnv([made(1)], [{ gives: 'Stop' }])
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([])
  expect(pending()).toEqual({ held: [{ id: 1, text: '#1 is done: held' }], waiting: [] })
})

test('a session that ends between a walk\'s end and its release cancels the release: nothing is submitted in either session, and the hold is gone', async () => {
  fresh()
  const { env, clock, timers, submitted } = walkEnv([made(1)], [{ gives: 'Done' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  expect(pending().waiting.map(notice => notice.id)).toEqual([1])
  // The session's end, as its end hook makes it.
  reset()
  stopTicker()
  endWalk()
  expect(oneShots(timers)).toEqual([])
  await tickAt(timers, clock, 1000)
  expect(submitted).toEqual([])
  expect(offer({ id: 2, text: 'in the new session' })).toBe('submit')
})

test('a session that ends while the release\'s list read is in flight leads to no submit, and leaves the new session as it is', async () => {
  fresh()
  const { env, clock, timers, submitted, breakGet } = walkEnv([made(1)], [{ gives: 'Done' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  expect(pending().waiting.map(notice => notice.id)).toEqual([1])
  // The release's read of the list is the next one: the session ends as that read is answered, too late for the timer's cancel.
  breakGet.when = () => {
    breakGet.when = null
    reset()
    endWalk()
    return false
  }
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([])
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(offer({ id: 2, text: 'in the new session' })).toBe('submit')
})

test('a newer walk asking when the older walk\'s release fires: nothing is submitted, the newer walk\'s hold stays on, and the newer walk\'s end releases both walks\' notices once', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, asked, steps } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  // The newer walk asks #3 first, which no walk has shown: the older walk's Stop showed #2, so #2 comes after it.
  steps.push({ gives: 'Done', wait: gate }, { gives: 'Stop' })
  const second = walk(env, WINDOW)
  await until(() => asked.length === 3)
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([])
  expect(offer({ id: 2, text: 'while the newer walk asks' })).toBe('walk')
  release()
  await second
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: [doneNotice(itemOf(values, 1)), 'while the newer walk asks', doneNotice(itemOf(values, 3))].join('\n\n') }])
})

test('a walk started while an older release\'s list read is in flight: the older release submits nothing, the newer walk\'s hold stays on, and its end releases both walks\' notices once', async () => {
  fresh()
  let release = (): void => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  const { env, values, clock, timers, submitted, steps, breakGet } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  // The newer walk asks #3 first, which no walk has shown: the older walk's Stop showed #2, so #2 comes after it.
  steps.push({ gives: 'Done', wait: gate }, { gives: 'Stop' })
  let second: Promise<string> = Promise.resolve('')
  // The release's read of the list is the next one: the newer walk claims its session as that read is answered.
  breakGet.when = () => {
    breakGet.when = null
    second = walk(env, WINDOW)
    return false
  }
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([])
  expect(offer({ id: 2, text: 'while the newer walk asks' })).toBe('walk')
  release()
  await second
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: [doneNotice(itemOf(values, 1)), 'while the newer walk asks', doneNotice(itemOf(values, 3))].join('\n\n') }])
})

test('a walk started and ended while an older release\'s list read is in flight takes the older release\'s place: the older one submits nothing, and the newer walk\'s release carries both walks\' notices', async () => {
  fresh()
  let answer = (): void => {}
  const slow = new Promise<void>(resolve => (answer = resolve))
  const { env, values, clock, timers, submitted, steps, slowGet } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  await tickAt(timers, clock, 1000, 'ticks')
  // The newer walk asks #3 first, which no walk has shown: the older walk's Stop showed #2, so #2 comes after it.
  steps.push({ gives: 'Done' }, { gives: 'Stop' })
  // The release's read of the list waits, and a newer walk asks and ends meanwhile.
  slowGet.until = slow
  await tickAt(timers, clock, 1000, 'one-shots')
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  answer()
  await settle()
  expect(submitted).toEqual([])
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: [1, 3].map(id => doneNotice(itemOf(values, id))).join('\n\n') }])
})

test('two walks that end within a second arm one release between them: the second walk\'s end takes the first walk\'s timer away, and one prompt carries both walks\' notices', async () => {
  fresh()
  const { env, values, clock, timers, submitted, steps } = walkEnv([made(1), made(2), made(3)], [{ gives: 'Done' }, { gives: 'Stop' }])
  clock.now = 1000
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  // The second walk asks #3 first, which no walk has shown: the first walk's Stop showed #2, so #2 comes after it.
  steps.push({ gives: 'Done' }, { gives: 'Stop' })
  await walk(env, WINDOW)
  expect(oneShots(timers)).toEqual([1000])
  await tickAt(timers, clock, 1000, 'ticks')
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: [1, 3].map(id => doneNotice(itemOf(values, id))).join('\n\n') }])
})

// The ask about one item (`/do <n>`, walkDo): the walk's frame, which looks the item the number names up in place of taking the next in the ranking, asks one question about it, and ends
// with the walk's end text, or refuses an item that is not open with the line `/todo <n> <form>` gives for that state.

// The run `/do <n>` hands the walk, for the digits the parse read.
const one = (digits: string): DoRun => ({ kind: 'one', digits })
// Three items open: #7, which the ask names and which is blocking, #3 and #9. Each is unread, and a walk has shown #9, so a mark that moves shows.
const SEVEN = (): Item[] => [made(3, { unread: true }), made(7, { blocking: true, unread: true }), made(9, { unread: true, posed: true })]
const ASKED_ONLY = '  It asked only about #7.'
const THREE_OPEN = '  The walk sent nothing; when it ended, 3 items were still open. /todo answer asks about any item still open.'
const NO_SUCH = '  There is no such item.'

test('an ask about one item asks one question, about the item it names whatever its place in the ranking: its header is the item\'s number, it opens with the item\'s position line, which has no count, and it has no summary', async () => {
  for (const [digits, position] of [['7', '▶ #7 blocking: Item 7'], ['3', '▶ #3 non-blocking: Item 3'], ['9', '▶ #9 non-blocking: Item 9']] as const) {
    fresh()
    const { env, asked } = walkEnv([made(3), made(7, { blocking: true }), made(9, { posed: true })], [{ gives: 'Stop' }])
    await walkDo(env, WINDOW, one(digits))
    expect([digits, asked.length]).toEqual([digits, 1])
    expect([digits, asked[0]?.header]).toEqual([digits, `#${digits}`])
    expect([digits, lines(asked[0]?.question ?? '')]).toEqual([
      digits,
      [position, '  brief:', `  Brief ${digits}.`, 'Under Other: type a reply, or skip to pass, or stop to end.', `Done with #${digits}?`],
    ])
  }
})

test('the question of an ask about one item is the walk\'s own question for that item but for its opening: what follows its position line, and its labels, are the same', async () => {
  const items: [string, Item][] = [
    ['a to-do with a note and an agent turn', made(7, { blocking: true, note: 'A note.', thread: [{ speaker: 'agent', words: 'Which one?' }] })],
    ['a decision', pick(7, { blocking: true })],
    ['a yes/no', made(7, { blocking: true, yesno: true })],
    ['a labelled to-do', made(7, { blocking: true, doneLabel: 'Ship it' })],
  ]
  for (const [name, item] of items) {
    fresh()
    const walked = walkEnv([made(3), item, made(9)], [{ gives: 'Stop' }])
    await walk(walked.env, WINDOW)
    fresh()
    const alone = walkEnv([made(3), item, made(9)], [{ gives: 'Stop' }])
    await walkDo(alone.env, WINDOW, one('7'))
    // The walk asks the blocking #7 first, and its question opens with the summary's two lines and the position line; the ask's opens with its position line alone.
    expect([name, walked.asked[0]?.header, alone.asked[0]?.header]).toEqual([name, '#7', '#7'])
    expect([name, lines(alone.asked[0]?.question ?? '').slice(1)]).toEqual([name, lines(walked.asked[0]?.question ?? '').slice(3)])
    expect([name, alone.asked[0]?.options]).toEqual([name, walked.asked[0]?.options])
  }
})

test('an answer ends the ask with the outcome line, the line that it asked only about the item, and the count: the item is in its undo window, read and posed, and the other items\' marks stand', async () => {
  fresh()
  const { env, values, asked } = walkEnv(SEVEN(), [{ gives: 'Done' }])
  const text = await walkDo(env, WINDOW, one('7'))
  expect(asked).toHaveLength(1)
  expect(text).toBe(
    ['  answered #7 with done', ASKED_ONLY, '  The walk sent 1 answer; when it ended, 2 items were still open. /todo answer asks about any item still open.'].join('\n'),
  )
  expect(itemOf(values, 7)).toMatchObject({ state: 'done-waiting', unread: false, posed: true })
  expect([itemOf(values, 3), itemOf(values, 9)]).toEqual([SEVEN()[0], SEVEN()[2]])
})

test('a Skip, or skip typed under Other, ends the ask with the skipped line: nothing is written, and the item is open, read and posed', async () => {
  for (const gives of ['Skip', ' skip ']) {
    fresh()
    const { env, values } = walkEnv(SEVEN(), [{ gives }])
    const text = await walkDo(env, WINDOW, one('7'))
    expect([gives, text]).toEqual([gives, ['  skipped #7', ASKED_ONLY, THREE_OPEN].join('\n')])
    expect([gives, itemOf(values, 7)]).toEqual([gives, made(7, { blocking: true, posed: true })])
    expect([gives, itemOf(values, 3), itemOf(values, 9)]).toEqual([gives, SEVEN()[0], SEVEN()[2]])
  }
})

test('Stop, or stop typed under Other, ends the ask on Stop: nothing is written, and the item is open, read and posed', async () => {
  for (const gives of ['Stop', ' STOP ']) {
    fresh()
    const { env, values } = walkEnv(SEVEN(), [{ gives }])
    const text = await walkDo(env, WINDOW, one('7'))
    expect([gives, text]).toEqual([gives, ['  It ended on Stop.', THREE_OPEN].join('\n')])
    expect([gives, itemOf(values, 7)]).toEqual([gives, made(7, { blocking: true, posed: true })])
    expect([gives, itemOf(values, 3), itemOf(values, 9)]).toEqual([gives, SEVEN()[0], SEVEN()[2]])
  }
})

test('with the item the only one open, an answer ends the ask with nothing left open', async () => {
  fresh()
  const { env } = walkEnv([made(7, { blocking: true })], [{ gives: 'Done' }])
  expect(await walkDo(env, WINDOW, one('7'))).toBe(['  answered #7 with done', ASKED_ONLY, '  The walk sent 1 answer; when it ended, nothing was left open.'].join('\n'))
})

test('a reply typed under Other is written as the reply form, and text that is one answer\'s label ignoring case writes that answer, as in the walk', async () => {
  fresh()
  const reply = walkEnv([made(7)], [{ gives: '  use sqlite, please  ' }])
  const text = await walkDo(reply.env, WINDOW, one('7'))
  expect(itemOf(reply.values, 7)).toMatchObject({ state: 'done-waiting', answer: 'use sqlite, please', replied: true })
  expect(lines(text)[0]).toBe('  answered #7 with use sqlite, please')
  fresh()
  const label = walkEnv([made(7, { yesno: true })], [{ gives: 'YES' }])
  await walkDo(label.env, WINDOW, one('7'))
  expect(itemOf(label.values, 7)).toMatchObject({ state: 'done-waiting', answer: 'yes', replied: false })
})

test('an item changed while its question was up takes no answer, and one that left the list is reported as gone: each ends the ask with its line, the line that it asked only about the item, and the count', async () => {
  fresh()
  const changed = walkEnv(SEVEN(), [{ gives: 'Done', during: edit => edit(7, it => ({ ...it, title: 'Something else' })) }])
  expect(await walkDo(changed.env, WINDOW, one('7'))).toBe(['  #7 changed while it was shown, so nothing was sent.', ASKED_ONLY, THREE_OPEN].join('\n'))
  expect(itemOf(changed.values, 7)).toMatchObject({ state: 'open', title: 'Something else' })
  fresh()
  const removed = walkEnv(SEVEN(), [{ gives: 'Done', during: (_edit, values) => without(values, 7) }])
  expect(await walkDo(removed.env, WINDOW, one('7'))).toBe(
    [
      '  #7 left the list while it was shown, so nothing was sent.',
      ASKED_ONLY,
      '  The walk sent nothing; when it ended, 2 items were still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
})

test('a rejected dialog ends the ask as closed, naming the item and how to answer it: nothing is written, and the item is open, read and posed', async () => {
  fresh()
  const { env, values } = walkEnv(SEVEN(), [{ gives: { rejects: 'The user dismissed the question' } }])
  expect(await walkDo(env, WINDOW, one('7'))).toBe(
    [
      '  It ended when the question on #7 was closed, timed out or refused; nothing was sent for it. /todo 7 <form> answers it while it is open.',
      THREE_OPEN,
    ].join('\n'),
  )
  expect(itemOf(values, 7)).toEqual(made(7, { blocking: true, posed: true }))
})

test('a result that carries afkTimeoutMs ends the ask as auto-continued: nothing is written, and the item is open, read and not posed', async () => {
  fresh()
  const { env, values } = walkEnv(SEVEN(), [{ gives: 'Done', seen: 'auto' }])
  expect(await walkDo(env, WINDOW, one('7'))).toBe(
    ['  It ended when the question auto-continued while you were away; nothing was sent for #7.', THREE_OPEN].join('\n'),
  )
  expect(itemOf(values, 7)).toEqual(made(7, { blocking: true }))
})

test('an answer the observer recorded no result for ends the ask as one that cannot be confirmed: nothing is written, and the item is open, read and posed', async () => {
  fresh()
  const { env, values } = walkEnv(SEVEN(), [{ gives: 'Done', seen: 'none' }])
  expect(await walkDo(env, WINDOW, one('7'))).toBe(
    ['  It ended because the answer to #7 could not be confirmed as yours; nothing was sent, and this was logged.', THREE_OPEN].join('\n'),
  )
  expect(itemOf(values, 7)).toEqual(made(7, { blocking: true, posed: true }))
})

test('an ask about an item that is not open returns the refusal /todo <n> <form> gives for that state: nothing is asked or written, every mark stands, and no count follows', async () => {
  const list = (): Item[] => [
    made(3, { unread: true }),
    made(5, { state: 'done-pending', answer: 'done', unread: true }),
    made(6, { state: 'done-waiting', pressedAt: 0, answer: 'done', unread: true, posed: true }),
    made(7, { blocking: true, unread: true }),
  ]
  for (const [digits, refusal] of [['4', NO_SUCH], ['0', NO_SUCH], ['5', '  #5 is already sent.'], ['6', '  #6 is not open: its undo window is running.']] as const) {
    fresh()
    const { env, values, asked } = walkEnv(list(), [])
    expect([digits, await walkDo(env, WINDOW, one(digits))]).toEqual([digits, refusal])
    expect([digits, asked]).toEqual([digits, []])
    expect([digits, values.list.items]).toEqual([digits, list()])
  }
})

test('an ask about an item on a list with nothing open, or with no item at all, is refused by the item\'s state, and never as nothing being open to answer', async () => {
  fresh()
  expect(await walkDo(walkEnv([], []).env, WINDOW, one('7'))).toBe(NO_SUCH)
  fresh()
  expect(await walkDo(walkEnv([made(5, { state: 'done-pending', answer: 'done' })], []).env, WINDOW, one('5'))).toBe('  #5 is already sent.')
})

test('the whole-walk value runs the walk: the same questions, writes and end text as walk, for the same list and answers', async () => {
  const ran: { asked: string[]; text: string; list: Store }[] = []
  for (const start of [walk, (env: never, windowMs: number) => walkDo(env, windowMs, { kind: 'walk' })]) {
    fresh()
    const { env, values, asked } = walkEnv([made(1), made(2, { blocking: true }), made(3)], [{ gives: 'Done' }, { gives: 'Skip' }, { gives: 'Stop' }])
    const text = await start(env, WINDOW)
    ran.push({ asked: asked.map(a => a.question), text, list: values.list })
  }
  expect(ran[0]?.asked).toHaveLength(3)
  expect(ran[1]).toEqual(ran[0])
})

test('an ask about one item and a walk are never both asking: whichever started first, the second is told a walk is already asking, asks and arms nothing, and leaves the first\'s hold on; once the first has ended, the next one asks', async () => {
  const runs = {
    walk: (env: never) => walk(env, WINDOW),
    'the whole walk by walkDo': (env: never) => walkDo(env, WINDOW, { kind: 'walk' }),
    'the ask about #7': (env: never) => walkDo(env, WINDOW, one('7')),
    'the ask about #3': (env: never) => walkDo(env, WINDOW, one('3')),
  }
  const pairs: [keyof typeof runs, keyof typeof runs][] = [
    ['walk', 'the ask about #7'],
    ['the whole walk by walkDo', 'the ask about #7'],
    ['the ask about #7', 'walk'],
    ['the ask about #7', 'the whole walk by walkDo'],
    ['the ask about #7', 'the ask about #3'],
  ]
  for (const [first, second] of pairs) {
    fresh()
    let release = (): void => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const { env, asked, clock, timers, steps } = walkEnv([made(3), made(7)], [{ gives: 'Stop', wait: gate }])
    const running = runs[first](env)
    await until(() => asked.length === 1)
    expect([first, second, await runs[second](env)]).toEqual([first, second, ALREADY_ASKING])
    expect([first, second, asked.length, oneShots(timers)]).toEqual([first, second, 1, []])
    expect([first, second, offer({ id: 8, text: 'while asking' })]).toEqual([first, second, 'walk'])
    release()
    await running
    expect([first, second, oneShots(timers)]).toEqual([first, second, [1000]])
    steps.push({ gives: 'Stop' })
    expect([first, second, lines(await runs[second](env))[0]]).toEqual([first, second, '  It ended on Stop.'])
    expect([first, second, asked.length]).toEqual([first, second, 2])
    await tickAt(timers, clock, 0, 'one-shots')
    expect([first, second, offer({ id: 10, text: 'after the release' })]).toEqual([first, second, 'submit'])
  }
})

test('an ask about one item that wrote an answer arms the one release a walk arms: nothing is submitted before it fires, and when it fires one prompt carries the item\'s notice', async () => {
  fresh()
  const { env, values, clock, timers, submitted } = walkEnv(SEVEN(), [{ gives: 'Done' }])
  clock.now = 1000
  await walkDo(env, WINDOW, one('7'))
  expect(oneShots(timers)).toEqual([1000])
  expect(submitted).toEqual([])
  await tickAt(timers, clock, 1000, 'ticks')
  expect(submitted).toEqual([])
  expect(pending().waiting).toEqual([{ id: 7, text: doneNotice(itemOf(values, 7)) }])
  await tickAt(timers, clock, 1000, 'one-shots')
  expect(submitted).toEqual([{ text: doneNotice(itemOf(values, 7)) }])
  expect(pending()).toEqual({ held: [], waiting: [] })
  expect(offer({ id: 9, text: 'later' })).toBe('queued')
})

test('an ask about one item that wrote nothing, or was refused, owes no notice: its release submits nothing when it fires, and the hold ends', async () => {
  const cases: [string, Item[], Step[], string][] = [
    ['a Skip', SEVEN(), [{ gives: 'Skip' }], '7'],
    ['Stop', SEVEN(), [{ gives: 'Stop' }], '7'],
    ['a closed dialog', SEVEN(), [{ gives: { rejects: 'The user dismissed the question' } }], '7'],
    ['a number no item has', SEVEN(), [], '4'],
    ['a sent item', [made(5, { state: 'done-pending', answer: 'done' })], [], '5'],
    ['an item in its undo window', [made(6, { state: 'done-waiting', pressedAt: 0, answer: 'done' })], [], '6'],
  ]
  for (const [name, items, steps, digits] of cases) {
    fresh()
    const { env, clock, timers, submitted } = walkEnv(items, steps)
    await walkDo(env, WINDOW, one(digits))
    // The release is armed, and it submits nothing when it fires: no notice is owed.
    expect([name, oneShots(timers)]).toEqual([name, [1000]])
    await tickAt(timers, clock, 0, 'one-shots')
    expect([name, submitted]).toEqual([name, []])
    // The hold has ended: a notice offered now takes the idle path.
    expect([name, offer({ id: 9, text: 'after the release' })]).toEqual([name, 'submit'])
  }
})

test('a throw from the lookup\'s read of the list ends the ask with the error reason and the count, logs the error, and lets the next walk start; when the count\'s read fails too, the count line points to /todo', async () => {
  fresh()
  const counted = walkEnv(SEVEN(), [])
  counted.breakGet.when = () => true
  expect(await walkDo(counted.env, WINDOW, one('7'))).toBe(['  It stopped on an error, which was logged.', THREE_OPEN].join('\n'))
  expect(counted.asked).toEqual([])
  expect(counted.shown.filter(line => line.startsWith('human-plugin: the walk stopped on an error: '))).toHaveLength(1)
  counted.steps.push({ gives: 'Stop' })
  expect(await walkDo(counted.env, WINDOW, one('7'))).toBe(['  It ended on Stop.', THREE_OPEN].join('\n'))

  fresh()
  const uncounted = walkEnv(SEVEN(), [])
  // The lookup's read throws, and the read for the count that follows it throws as well.
  uncounted.breakGet.when = () => {
    uncounted.breakGet.when = () => true
    return true
  }
  expect(await walkDo(uncounted.env, WINDOW, one('7'))).toBe(['  It stopped on an error, which was logged.', '  The walk sent nothing; /todo shows what is still open.'].join('\n'))
  expect(uncounted.shown.filter(line => line.startsWith('human-plugin: the walk stopped on an error: '))).toHaveLength(2)
  uncounted.steps.push({ gives: 'Stop' })
  expect(await walkDo(uncounted.env, WINDOW, one('7'))).toContain('It ended on Stop.')
})

test('a session that ends while the lookup\'s read of the list is in flight opens no dialog and leaves the new session\'s list as it is: the ask ends with its session\'s reason and a count of the list as it then stands, and arms no release', async () => {
  fresh()
  const { env, values, timers, submitted, asked, breakGet } = walkEnv(SEVEN(), [{ gives: 'Done' }])
  // The new session's list holds an item of the number the ask names, which a dialog opened without the session's check would be about.
  const next: Store = { items: [made(7, { title: 'Filed after the clear' })], next: 8, term: null }
  // The session ends as the lookup's read is answered, and the list it is answered with is the next session's.
  breakGet.when = () => {
    breakGet.when = null
    endWalk()
    values.list = next
    return false
  }
  const text = await walkDo(env, WINDOW, one('7'))
  expect(text).toBe(
    [
      '  It ended with its session; nothing more was asked or sent.',
      '  The walk sent nothing; when it ended, 1 item was still open. /todo answer asks about any item still open.',
    ].join('\n'),
  )
  expect(asked).toEqual([])
  expect(values.list).toEqual(next)
  expect(oneShots(timers)).toEqual([])
  expect(submitted).toEqual([])
})

test('a session that ends while the ask\'s dialog is open ends the ask with its session\'s reason and a count, whatever the dialog returns: nothing is written, and no release is armed', async () => {
  for (const gives of ['Done', { rejects: 'The user dismissed the question' }, 'Stop'] as const) {
    fresh()
    let release = (): void => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const { env, values, asked, timers, debug } = walkEnv(SEVEN(), [{ gives, wait: gate }])
    const running = walkDo(env, WINDOW, one('7'))
    await settle()
    endWalk()
    // The new session's list: an item filed after the /clear takes the number the old ask named.
    const next: Store = { items: [made(7, { title: 'Filed after the clear' })], next: 8, term: null }
    values.list = next
    release()
    const text = await running
    expect([gives, text]).toEqual([
      gives,
      [
        '  It ended with its session; nothing more was asked or sent.',
        '  The walk sent nothing; when it ended, 1 item was still open. /todo answer asks about any item still open.',
      ].join('\n'),
    ])
    expect([gives, asked.length, values.list, oneShots(timers)]).toEqual([gives, 1, next, []])
    expect(walkLines(debug).pop()?.endsWith('; session ended')).toBe(true)
  }
})

test('an ask about one item writes the debug lines of the walk and none of its own: the record of its dialog, its answer\'s window as a dialog answer, and the ask line', async () => {
  fresh()
  const { env, debug, clock } = walkEnv(SEVEN(), [{ gives: 'Done' }])
  clock.now = 1000
  await walkDo(env, WINDOW, one('7'))
  expect(debug).toEqual([
    'human-plugin: walk record for #7: afkTimeoutMs absent',
    'human-plugin: dialog answer #7 at -2000: open -> done-waiting',
    'human-plugin: walk ask #7: label "Done"; record matched; written',
  ])
})
