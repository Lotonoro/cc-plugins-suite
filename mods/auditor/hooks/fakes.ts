import type { Conversation, OpenReview } from '../types/index'

// A hand-made engine for the tests of the modules that take `$` as an argument (`boundary.ts`, `store.ts`, `catalog.ts`): the nouns a test gives, the debug log and the timers its calls leave. The test engine cannot make a hook's call reject or hang, so these tests call the module with this object. The model catalog fixture at the end and the reviewer transcript's API-error line are shared with the register tests, and `catalogfile.ts` holds the engine's own catalog file. The conversation a Stop is judged on and the review open on it are shared by the tests of `ping.ts` and `stop.ts`.

export type FakeTimer = { ms: number; fire: () => void; cancelled: boolean }
export type Fake = { $: any; logs: string[]; timers: FakeTimer[] }

// `nouns` replace the defaults: a `clock` of the test's own, say, one that throws.
export const fakeEngine = (nouns: Record<string, unknown> = {}): Fake => {
  const logs: string[] = []
  const timers: FakeTimer[] = []
  const $ = {
    ui: {
      log: (text: string): void => {
        logs.push(text)
      },
    },
    // A timer fires only when a test fires it; cancelling one marks it.
    clock: {
      after: (ms: number, fire: () => void): { cancel: () => void } => {
        const timer: FakeTimer = { ms, fire, cancelled: false }
        timers.push(timer)
        return {
          cancel: () => {
            timer.cancelled = true
          },
        }
      },
    },
    ...nouns,
  }
  return { $, logs, timers }
}

// A call no one answers.
export const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

// A reviewer transcript's API-error line, as the engine writes one (read on disk, engine 2.1.332): every key the engine writes, with values of the test's own. `error` is the engine's class, `apiError` its finer code where it has one, `text` the message in the line's one text block, `at` when the line was written.
export const apiErrorLine = (over: { error?: string; apiError?: string; text?: string; at?: string } = {}): string =>
  JSON.stringify({
    agentId: 'agent-test-0001',
    ...(over.apiError === undefined ? {} : { apiError: over.apiError }),
    cwd: '/work/project',
    entrypoint: 'cli',
    error: over.error ?? 'invalid_request',
    failedResponseHadNoToolCall: true,
    gitBranch: 'main',
    isApiErrorMessage: true,
    isSidechain: true,
    madeBy: 'other',
    message: {
      container: null,
      content: [{ text: over.text ?? 'Synthetic message: the request could not be completed.', type: 'text' }],
      context_management: null,
      diagnostics: null,
      id: 'msg-test-0001',
      model: '<synthetic>',
      role: 'assistant',
      stop_details: null,
      stop_reason: 'stop_sequence',
      stop_sequence: '',
      type: 'message',
      usage: {
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        fallback_credit: null,
        inference_geo: null,
        input_tokens: 0,
        iterations: null,
        output_tokens: 0,
        output_tokens_details: null,
        server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
        service_tier: null,
        speed: null,
      },
    },
    parentUuid: 'parent-test-0001',
    sessionId: 'session-test-0001',
    slug: 'test-slug',
    timestamp: over.at ?? '2026-12-02T10:00:05.000Z',
    type: 'assistant',
    userType: 'external',
    uuid: 'uuid-test-0001',
    version: '2.1.332',
  })

// Lets what is waiting on already-settled promises run.
export const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn++) await Promise.resolve()
}

// The conversation a Stop is judged on: the auditor on, the user's fourth own prompt the latest, no nudge and no review open, in a turn the user started with one entry recorded.
export const standing = (over: Partial<Conversation> = {}): Conversation =>
  ({ off: false, epoch: 2, prompts: 4, nudged: false, dispatchesAtPrompt: 0, review: undefined, turnStart: 'user', wake: { tasks: [], crons: 0 }, lastMessage: 'Done.', record: { blocks: ['[1] USER: fix the parser\n\n'] }, ...over }) as unknown as Conversation

// A review open with the note slot as given, numbered 3.
export const reviewing = (note?: string): OpenReview => ({ number: 3, record: [], dispatchedAt: 1, nothingWakes: true, ...(note === undefined ? {} : { note }) })

// The ids of the engine's model catalog cache as it was read once: 13, in the picker's order, which are the `id` of each model of `catalog.config.models` in the file `catalogfile.ts` holds.
export const CATALOG_IDS: readonly string[] = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6']

// The `name` the same file gives each of those ids, by id as the file lists it: 13 names, all distinct (the `short_name` is not one of them: five Opus versions share "Opus").
export const CATALOG_NAMES: Readonly<Record<string, string>> = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-fable-5-2': 'Fable 5.2',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-fable-5-1': 'Fable 5.1',
  'claude-haiku-4-5-20251001': 'Haiku 4.5',
  'claude-sonnet-5': 'Sonnet 5',
  'claude-opus-5': 'Opus 5',
  'claude-fable-5': 'Fable 5',
  'claude-opus-4-8': 'Opus 4.8',
  'claude-opus-4-7': 'Opus 4.7',
  'claude-opus-4-6': 'Opus 4.6',
  'claude-sonnet-4-6': 'Sonnet 4.6',
}

// A catalog file in the engine's shape, with a model for each of `ids`, each holding its id alone, or its id and the `name` that `names` (by id) holds for it, whatever that value is, and the alias targets, which are present and never read. `over` sets keys at the top of the file, and a key set to undefined leaves it out of the text: `{ fetchedAt: undefined }` is a file that does not say when it was fetched.
export const catalogFile = (ids: readonly string[] = CATALOG_IDS, over: Record<string, unknown> = {}, names: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({
    version: 2,
    fetchedAt: 1_794_728_996_752,
    staleAt: 1_794_731_126_951,
    catalog: { surface: 'cc', config: { id: 'cc', models: ids.map(id => (id in names ? { id, name: names[id] } : { id })), provider_alias_targets: { fable: { default: 'claude-fable-5-2' }, haiku: { default: 'claude-haiku-5-5' } } } },
    ...over,
  })
