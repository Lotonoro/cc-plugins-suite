// The names a reviewer is spawned under: the plugin's prefix and one first name of this list, drawn once at spawn. Lowercase letters only, none longer than eight, and none that reads as a role or as this plugin's own vocabulary (reviewer, auditor, worker, manager, main, agent), so a name does not read as a word of a brief, a note or a hand-back.
export const FIRST_NAMES: readonly [string, ...string[]] = [
  'abel', 'beth', 'carl', 'dana', 'eli', 'fay', 'gus', 'hana', 'ivan', 'jade', 'kai', 'lena', 'milo', 'nora', 'omar', 'pia',
  'quinn', 'rosa', 'sam', 'tess', 'uri', 'vera', 'wade', 'xena', 'yuri', 'zoe', 'adam', 'bruno', 'cora', 'dmitri', 'elsa', 'felix',
  'greta', 'hugo', 'iris', 'jules', 'kira', 'liam', 'maya', 'nico', 'olga', 'pablo', 'rita', 'stella', 'theo', 'una', 'viktor', 'wanda',
  'yosef', 'zara', 'anja', 'boris', 'clara', 'diego', 'emil', 'frida', 'gael', 'hilda', 'isla', 'joel', 'karl', 'lucia', 'mira', 'noel',
]

// The name the draw gives a reviewer, as `prefix` and a first name. `used` holds the names this conversation has spawned reviewers under and `shown` the names the agent list shows for any agent, which are in the process whatever conversation they belong to. The draw is among the names in neither; when none is left, among those not shown; when every name is shown, among the whole list. Each candidate takes an equal slice of `random`, in the list's order; a number outside [0, 1) takes the list's first name. Names are compared whole, so `auditor-sam-2` leaves out nothing.
export const drawName = (prefix: string, used: readonly string[], shown: readonly string[], random: number): string => {
  const all = FIRST_NAMES.map(first => `${prefix}${first}`)
  const pool = [all.filter(name => !used.includes(name) && !shown.includes(name)), all.filter(name => !shown.includes(name))].find(names => names.length > 0) ?? all
  return pool[Math.floor(random * pool.length)] ?? `${prefix}${FIRST_NAMES[0]}`
}
