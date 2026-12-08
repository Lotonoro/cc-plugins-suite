import type { StandingQuote } from '../types/index'
import { clip, markedWindow, windowOf } from './record'

// The user's standing instructions to the worker, kept so that every brief can open with them. A reviewer is retired often and starts knowing only its brief, and a search of the transcript may bury a prompt given long ago, so a role the user assigned the worker would otherwise reach no reviewer. The plugin picks the prompts, not the model, so nothing is paraphrased.
//
// The match is a heuristic: a fixed list of phrases, read in any letter case and standing alone (`alone`), a curly apostrophe as a straight one. A role given in other words, or through a slash command, is missed silently; a pasted text that holds a phrase stands in for the user's own statement.

// A phrase's letters, each spelled out in both cases. The `i` flag would give them, but with `u` it also reads the long s as an s and a Greek iota as a combining mark.
const caseless = (phrase: string): string => phrase.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`)

// A phrase of the list standing alone: no part of a word touches it. `\b` is no use for it, since it reads only ASCII words. A word is made of letters of Latin script, accented or not, each with the combining marks it carries (a decomposed accent is the letter it is), and of ASCII digits and underscores, as `\b` reads them. A letter of another script is no part of a word: a phrase beside Chinese or Greek text stands alone.
const alone = (...phrases: string[]): RegExp => new RegExp(String.raw`(?<![0-9_]|\p{Script=Latin}\p{M}*)(?:${phrases.map(caseless).join('|')})(?![\p{Script=Latin}0-9_\p{M}])`, 'u')
const ROLE = alone('you are the', "you['’]re the", 'you are now', 'your role', 'your job is', 'act as')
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

// The quotes cut to their bounds: at most QUOTES_CAP, and SECTION_BYTES once rendered. The oldest standing quote goes first, then, with none left, the newest role quote; the first role quote stays.
const fitted = (quotes: readonly StandingQuote[]): StandingQuote[] => {
  const kept = [...quotes]
  while (kept.length > QUOTES_CAP || encoder.encode(renderStanding(kept)).length > SECTION_BYTES) {
    const oldest = kept.findIndex(q => !q.role)
    if (oldest >= 0) kept.splice(oldest, 1)
    else if (kept.length > 1) kept.pop()
    else break
  }
  return kept
}

// The quotes after the user's prompt `text` (`length`, its original length in characters, where the text was cut before it came here): as they were for a prompt with no trigger phrase. Otherwise the prompt's quote joins it, with two slots for role prompts: the first role prompt's quote stays, and a later one replaces the newest role quote, so one aside that holds a role phrase does not evict the assignment. The other slots hold the newest standing prompts. A prompt whose window (`windowOf`) repeats a kept quote's word for word, whatever either cut around it, takes no second slot: it replaces that quote as the newest, except the first role quote, which stays where it is, as it was quoted.
export const keep = (quotes: readonly StandingQuote[], text: string, length?: number): StandingQuote[] => {
  const quote = quoteOf(text, length)
  if (quote === undefined) return [...quotes]
  const window = windowOf(quote.text)
  const first = quotes.find(q => q.role)
  const stays = quotes.filter(q => q === first || (!(quote.role && q.role) && windowOf(q.text) !== window))
  return fitted(stays.some(q => windowOf(q.text) === window) ? stays : [...stays, quote])
}
