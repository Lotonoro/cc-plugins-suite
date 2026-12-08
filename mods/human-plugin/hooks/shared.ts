import { atom, read, update, type EngineInterface } from 'claude-code'
import type { Store } from '../types'
import { EMPTY, carryNext, laterStamp, normalizeStore, sameItems, withStamp } from './items'

// The list lives in $.state (a hot reload keeps it). Its reference is declared here, with literal plugin and key, where the
// engine's scan of the state calls can read it.
const LIST = { plugin: 'human-plugin', key: 'list' } as const
const list = atom(LIST, EMPTY)

// The one door to the list. A stored list may hold items an older release wrote (see normalizeItem), so every read and update goes
// through the normalizer here. A read's copy is in memory only, so a draw can read it; an update writes what it returns.
// Every helper that takes $ is a function declaration, not an arrow: past an import the engine follows $ only into a declaration.
export async function readList($: EngineInterface): Promise<Store> {
  return normalizeStore(await read($, list))
}

// An update of the list is stamped here, in the write that makes it, so the stamp and the content it stamps never disagree and no writer has a stamp to keep. The clock is read before
// the update, whose change is synchronous (it runs again when the version moved), and every write reads it, since whether the change altered content is known only inside the update.
// The stamp is set from the list before the change, whatever stamp the change returns: a change that altered an item's content (sameItems) gets the later of that list's stamp and the
// clock, so a clock set back never moves it earlier, and any other change keeps the list's own, none included. A change that builds its store fresh therefore neither unstamps nor misstamps.
export async function updateList($: EngineInterface, change: (store: Store) => Store) {
  const now = await $.clock.now()
  return update($, list, raw => {
    const before = normalizeStore(raw)
    const after = change(before)
    return withStamp(after, sameItems(before.items, after.items) ? before.stamp : laterStamp(before.stamp, now))
  })
}

// The list written whole, for the writes that state their own stamp and read no clock: a rebuild's merge (the replay's stamp is the time of a transcript row, not now) and a /clear's
// clear, whose store has none. What the change returns is what is written.
export function rewriteList($: EngineInterface, change: (store: Store) => Store) {
  return update($, list, raw => change(normalizeStore(raw)))
}

// Work nothing awaits (a press's, a rebuild, a submit at a turn's end): a failure is shown in the log rather than lost.
export function inBackground($: EngineInterface, work: Promise<unknown>): void {
  void work.catch((err: unknown) => $.ui.log(`human-plugin: ${String(err)}`))
}

// The list written whole, for a /clear whose carry failed: it is emptied, and the counter the store kept is carried (session.end). The write
// is here, beside LIST, since the engine reads a state write's reference from the file that makes the write.
export async function emptyList($: EngineInterface, saved: unknown): Promise<void> {
  await $.state.set(LIST, carryNext(EMPTY, saved))
}
