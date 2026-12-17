import type { StandingQuote } from '../types/index'
import { clip, markedWindow, readWindow, windowOf } from './record'

// The user's standing instructions to the worker, kept so that every brief can open with them. A reviewer is retired often and starts knowing only its brief, and a search of the transcript may bury a prompt given long ago, so a role the user assigned the worker would otherwise reach no reviewer. The plugin picks the prompts, not the model, so nothing is paraphrased.
//
// The match is a heuristic: a fixed list of phrases, read in any letter case and standing alone (`alone`), a curly apostrophe as a straight one. A role given in other words, or through a slash command, is missed silently; a pasted text that holds a phrase stands in for the user's own statement.

// A phrase's letters, each spelled out in both cases. The `i` flag would give them, but with `u` it also reads the long s as an s and a Greek iota as a combining mark.
export const caseless = (phrase: string): string => phrase.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`)

// The characters of a word, and the combining marks it carries, as the bodies of regex classes: a word is made of letters of Latin script, accented or not, and of ASCII digits and underscores, as `\b` reads them, each with the marks it carries (a decomposed accent is the letter it is). A letter of another script is no part of a word. The scan of the transcript (transcript.ts) sweeps both classes into classes of perl, to find the first role prompt by the same edges.
export const WORD_CLASS = String.raw`0-9_\p{Script=Latin}`
export const MARK_CLASS = String.raw`\p{M}`

// A phrase of the list standing alone: no part of a word touches it. `\b` is no use for it, since it reads only ASCII words. A phrase beside Chinese or Greek text stands alone.
const alone = (...phrases: string[]): RegExp => new RegExp(String.raw`(?<![${WORD_CLASS}][${MARK_CLASS}]*)(?:${phrases.map(caseless).join('|')})(?![${WORD_CLASS}${MARK_CLASS}])`, 'u')
// The phrases that state the worker's role. The scan of the transcript spells the same ones for perl.
export const ROLE_PHRASES: readonly string[] = ['you are the', "you['’]re the", 'you are now', 'your role', 'your job is', 'act as']
const ROLE = alone(...ROLE_PHRASES)
const STANDING = alone('from now on', 'going forward', 'for the rest of this session', 'until i say otherwise', 'standing instructions?')

// How many quotes are kept at most, how many characters a quote keeps before the phrase it is cut around and from it on, and how many a `/auditor state` line shows of it.
const QUOTES_CAP = 4
const BEFORE_CHARS = 100
const AFTER_CHARS = 200
const LINE_CHARS = 120

// The section's cap in UTF-8 bytes, its heading included: it rides every brief. The heading leaves room for one full quote of four-byte characters, so the first role quote always fits.
const SECTION_BYTES = 1_600

const HEADING = "The user's standing instructions to the worker, quoted from the prompts the user submitted to it, oldest first. They stand until the user changes them; where two quotes that state the worker's role conflict, the later one governs. A cut is marked with the count of characters it left out:"

const encoder = new TextEncoder()
const bytesOf = (text: string): number => encoder.encode(text).length

// The section a brief opens with: the heading, then each quote on a line of its own, oldest first. No quotes give none. A quote is one line (`quoteOf`), so none can read as a new section.
export const renderStanding = (quotes: readonly StandingQuote[]): string => (quotes.length === 0 ? '' : [HEADING, ...quotes.map(q => `- ${q.text}`)].join('\n'))

// The lines `/auditor state` adds: each quote on a line of its own, its kind first, clipped to LINE_CHARS characters.
export const printStanding = (quotes: readonly StandingQuote[]): string[] => quotes.map(q => `${q.role ? 'role' : 'standing'} quote: ${clip(q.text, LINE_CHARS)}`)

// The quote a prompt gives, or none when it holds no trigger phrase: a window of the BEFORE_CHARS characters before the phrase it is cut around and the AFTER_CHARS from its start, folded to one line, the characters left out on each side counted (`markedWindow`) from the prompt's original length. A role prompt is cut around its first role phrase, whatever standing phrase comes before it, so that its quote shows the role it is classed by; any other prompt around its first standing phrase. The window is a prompt's text itself, in the user's words. `length` is that original length where `text` was cut before it came here.
const quoteOf = (text: string, length: number | undefined): StandingQuote | undefined => {
  const role = ROLE.test(text)
  const found = text.search(role ? ROLE : STANDING)
  if (found < 0) return undefined
  const chars = Array.from(text)
  const at = Array.from(text.slice(0, found)).length
  const start = Math.max(0, at - BEFORE_CHARS)
  const end = Math.min(chars.length, at + AFTER_CHARS)
  const raw = chars.slice(start, end).join('')
  const window = raw.replace(/\s+/g, ' ').trim()
  // White space the trim takes from a cut side is left out there too, so it joins that side's count; at an uncut side it is the prompt's own edge, and no mark names it.
  const after = (length ?? chars.length) - end
  const before = start > 0 ? start + raw.length - raw.trimStart().length : 0
  return { role, text: markedWindow(before, window, after > 0 ? after + raw.length - raw.trimEnd().length : 0) }
}

// The quote cut to fit SECTION_BYTES alone: its window loses its end, and the characters lost, the white space that then ends the window among them, join the count after it, so that the marks still say what was cut. The window has the room the cap leaves beside the heading and both marks at their longest, the count after as if the whole window were cut, so the quote fits whatever the digits of its counts.
const cutToFit = (quote: StandingQuote): StandingQuote => {
  const { before, window, after } = readWindow(quote.text)
  const chars = Array.from(window)
  const room = SECTION_BYTES - bytesOf(renderStanding([{ ...quote, text: markedWindow(Math.max(before, 1), '', Math.max(after + chars.length, 1)) }]))
  // The first character that takes the window past its room ends what it keeps.
  let size = 0
  const over = chars.findIndex(char => (size += bytesOf(char)) > room)
  const kept = (over < 0 ? chars : chars.slice(0, over)).join('').trimEnd()
  return { ...quote, text: markedWindow(before, kept, after + chars.length - Array.from(kept).length) }
}

// The quotes cut to their bounds: at most QUOTES_CAP, and SECTION_BYTES once rendered. The oldest standing quote goes first, then, with none left, the newest role quote; the first role quote stays, and is cut to fit (`cutToFit`) where it alone is over the cap, which no prompt's quote is.
const fitted = (quotes: readonly StandingQuote[]): StandingQuote[] => {
  const kept = [...quotes]
  while (kept.length > QUOTES_CAP || bytesOf(renderStanding(kept)) > SECTION_BYTES) {
    const oldest = kept.findIndex(q => !q.role)
    if (oldest >= 0) kept.splice(oldest, 1)
    else if (kept.length > 1) kept.pop()
    else return kept.map(cutToFit)
  }
  return kept
}

// The quotes after `quote` joins them as the newest, bounds not yet applied, with two slots for role prompts: the first role prompt's quote stays, and a later one replaces the newest role quote, so one aside that holds a role phrase does not evict the assignment. The other slots hold the newest standing prompts. A quote whose window (`windowOf`) repeats a kept quote's word for word, whatever either cut around it, takes no second slot: it replaces that quote as the newest, except the first role quote, which stays where it is, as it was quoted.
const joined = (quotes: readonly StandingQuote[], quote: StandingQuote): StandingQuote[] => {
  const window = windowOf(quote.text)
  const first = quotes.find(q => q.role)
  const stays = quotes.filter(q => q === first || (!(quote.role && q.role) && windowOf(q.text) !== window))
  return stays.some(q => windowOf(q.text) === window) ? stays : [...stays, quote]
}

// The quotes after `quote` joins them (`joined`), cut to their bounds.
const add = (quotes: readonly StandingQuote[], quote: StandingQuote): StandingQuote[] => fitted(joined(quotes, quote))

// The quotes after the user's prompt `text` (`length`, its original length in characters, where the text was cut before it came here): as they were for a prompt with no trigger phrase. Otherwise the prompt's quote joins them (`add`).
export const keep = (quotes: readonly StandingQuote[], text: string, length?: number): StandingQuote[] => {
  const quote = quoteOf(text, length)
  return quote === undefined ? [...quotes] : add(quotes, quote)
}

// The quotes after a session start read `prompts` back from the transcript: the user's prompts from before the start, oldest first, each kept as `keep` keeps it. `quotes` are what the live path kept while the transcript was being read, so they come after the prompts: each joins as the newest (`joined`). A prompt both hold takes one slot, the newest; a role prompt the user gave meanwhile governs. The bounds apply once, to the quotes merged, not to each one joined: the transcript may hold the prompts `quotes` were made from, and a second role quote that a later one then drops (the first role, given again) must not take the slot of an older instruction. With the cap over it is the oldest prompt read back that goes.
export const readBack = (quotes: readonly StandingQuote[], prompts: readonly { text: string; length: number }[]): StandingQuote[] =>
  fitted(quotes.reduce(joined, prompts.reduce<StandingQuote[]>((older, p) => keep(older, p.text, p.length), [])))
