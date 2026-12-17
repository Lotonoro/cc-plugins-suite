import { describe, expect, test } from 'claude-code/testing'
import type { StandingQuote } from '../types/index'
import { markedWindow, windowOf } from './record'
import { keep, printStanding, readBack, renderStanding } from './standing'

const role = (text: string): StandingQuote => ({ role: true, text })
const instruction = (text: string): StandingQuote => ({ role: false, text })
const texts = (quotes: readonly StandingQuote[]): string[] => quotes.map(q => q.text)
const bytes = (text: string): number => new TextEncoder().encode(text).length

// The quotes the user's prompts leave, the first prompt first.
const after = (...prompts: string[]): StandingQuote[] => prompts.reduce<StandingQuote[]>((quotes, prompt) => keep(quotes, prompt), [])

// The one quote a prompt leaves where none was kept.
const quoteOf = (prompt: string): StandingQuote => keep([], prompt)[0] as StandingQuote

// A prompt that holds `trigger` once, far enough into a long text that its quote is a full window: 100 characters before the phrase and 200 from it, both sides cut.
const long = (trigger: string, filler: string): string => `${filler.repeat(150)} ${trigger} ${filler.repeat(400)}`

const MANAGER = 'You are the manager of acme.'
const ASIDE = 'you are the one who broke it'
const REVIEWER = 'Your role is now the reviewer of acme.'
const ROLE_PHRASES = ['you are the', "you're the", 'you are now', 'your role', 'your job is', 'act as']
const STANDING_PHRASES = ['from now on', 'going forward', 'for the rest of this session', 'until I say otherwise', 'standing instruction']
const SECTION_BYTES = 1_600

const headingOf = (quotes: readonly StandingQuote[]): string => renderStanding(quotes).split('\n')[0] ?? ''

describe('a user prompt is kept by the phrase it holds', () => {
  test('a prompt that states the worker\'s role is kept as a role quote, in the user\'s own words', () => {
    expect(after('You are the manager of acme')).toEqual([role('You are the manager of acme')])
  })

  test('a prompt that holds no trigger phrase leaves the quotes as they were, and so does an empty one', () => {
    const held = after(MANAGER, 'From now on, answer in French.')
    expect(keep(held, 'fix the parser')).toEqual(held)
    expect(keep(held, '')).toEqual(held)
    expect(keep([], 'fix the parser')).toEqual([])
  })

  test('every role phrase of the list marks a role quote and every standing phrase a standing one, in any letter case', () => {
    const variants = (phrase: string): string[] => [phrase, phrase.toUpperCase(), `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}`, phrase.toLowerCase()]
    for (const [phrases, isRole] of [[ROLE_PHRASES, true], [STANDING_PHRASES, false]] as const) {
      for (const phrase of phrases) {
        for (const variant of variants(phrase)) {
          const prompt = `Please note: ${variant} acme.`
          expect(after(prompt)).toEqual([{ role: isRole, text: prompt }])
        }
      }
    }
  })

  test('a curly apostrophe reads as a straight one', () => {
    expect(after('Remember: you’re the manager of acme.')).toEqual([role('Remember: you’re the manager of acme.')])
    expect(after('REMEMBER: YOU’RE THE MANAGER.')).toEqual([role('REMEMBER: YOU’RE THE MANAGER.')])
  })

  test('a standing instruction is kept in the plural too', () => {
    expect(after('Standing instructions: run the tests first.')).toEqual([instruction('Standing instructions: run the tests first.')])
  })

  test('"always" and "never" alone are no trigger', () => {
    expect(after('Always run the tests.', 'Never push to main.', 'ALWAYS ask first, NEVER guess.')).toEqual([])
  })

  test('a phrase is matched at word boundaries: inside a longer word it is no trigger', () => {
    const inside = ['you are theory of everything', 'we react as one', 'an outstanding instruction', 'from now onward', 'cutting your roles', 'this sets back your job isolation']
    for (const prompt of inside) expect(after(prompt)).toEqual([])
  })

  test('a phrase touching a digit or an underscore is no trigger, with a combining mark on it or without', () => {
    const touching = ['2act as', 'act as2', '_act as', 'act as_', 'you are the_', 'from now on2', '2\u{301}act as', '_\u{301}act as', '2\u{328}\u{301}act as', 'act as2\u{301}']
    for (const prompt of touching) expect(after(prompt)).toEqual([])
  })

  test('a combining mark on something that is no part of a word does not keep a phrase from standing alone', () => {
    const beside = ['请\u{301}act as', 'x \u{301}act as', '.\u{301}act as', '\u{301}act as', '2\u{301} act as']
    for (const prompt of beside) expect(after(prompt)).toEqual([role(prompt)])
  })

  test('a phrase touching an accented letter of Latin script is no trigger, on either side and however the accent is written', () => {
    const touching = ['éact as', 'Éact as', 'ñact as', 'łact as', 'your roleé', 'you are theé', 'act asü', 'from now onñ', 'going forwardé', 'standing instructioné', 'standing instructionsé', 'éyou’re the', 'you’re theé', 'e\u{301}act as', 'act ase\u{301}', 'act as\u{301}']
    for (const prompt of touching) expect(after(prompt)).toEqual([])
  })

  test('a phrase beside a letter or a digit of another script is a trigger', () => {
    const beside = ['请act as一个翻译', 'あact asい', 'Приветact asжжж', 'αact asα', 'act asΙωάννης', 'שלוםact asשלום', '😀act as😀', '٣act as', 'act as３']
    for (const prompt of beside) expect(after(prompt)).toEqual([role(prompt)])
  })

  test('a phrase is read letter by letter, not by case folding: the long s is no s', () => {
    expect(after('act aſ', 'your job iſ')).toEqual([])
  })

  test('a prompt that holds both classes is a role prompt, whichever phrase comes first', () => {
    expect(after('From now on you are the reviewer.')).toEqual([role('From now on you are the reviewer.')])
    expect(after('You are the reviewer, from now on.')).toEqual([role('You are the reviewer, from now on.')])
  })

  test('a quote is on one line: every run of white space, a blank line included, is one space', () => {
    expect(after('You are the\n\nmanager   of\tacme.\n')).toEqual([role('You are the manager of acme.')])
  })
})

describe('a quote is a window around the first role phrase of a role prompt, and around the first standing phrase of any other', () => {
  test('a 2,000-character prompt whose phrase starts at character 1,201 keeps the 100 characters before it and the 200 from it, each cut named by its side', () => {
    const prompt = `${'x'.repeat(1199)} you are the ${'y'.repeat(788)}`
    expect(Array.from(prompt).length).toBe(2000)
    expect(Array.from(prompt).slice(1200, 1211).join('')).toBe('you are the')
    const window = `${'x'.repeat(99)} you are the ${'y'.repeat(188)}`
    expect(Array.from(window).length).toBe(300)
    expect(after(prompt)).toEqual([role(`…+1100 characters before ${window} …+600 characters after`)])
  })

  test('a phrase near the start cuts nothing before it, and a short prompt is kept whole with no mark', () => {
    const near = `You are the manager. ${'z'.repeat(500)}`
    expect(after(near)).toEqual([role(`${near.slice(0, 200)} …+${near.length - 200} characters after`)])
    expect(after('You are the manager. Be brief.')).toEqual([role('You are the manager. Be brief.')])
  })

  test('a role prompt that opens with a standing phrase is cut around its first role phrase, so its quote shows the role it is classed by', () => {
    const prompt = `Going forward, keep it short. ${'x'.repeat(300)} you are the release manager of acme. ${'y'.repeat(300)}`
    const window = `${'x'.repeat(99)} you are the release manager of acme. ${'y'.repeat(163)}`
    expect(quoteOf(prompt)).toEqual(role(`…+231 characters before ${window} …+137 characters after`))
  })

  test('a role prompt is cut around its first role phrase, whatever follows it: a standing phrase or a second role phrase after it is left outside the window', () => {
    const gap = 'g'.repeat(300)
    for (const later of ['going forward', 'you are the one who broke it']) {
      const quote = quoteOf(`Your role is the manager of acme. ${gap} ${later} ${gap}`)
      expect(quote.role).toBe(true)
      expect(quote.text.startsWith('Your role is the manager of acme. ')).toBe(true)
      expect(quote.text).not.toContain(later)
    }
  })

  test('a prompt with no role phrase is cut around its first standing phrase, a second one after it left outside the window', () => {
    const quote = quoteOf(`${'x'.repeat(150)} from now on, use tabs. ${'g'.repeat(300)} going forward, no semicolons.`)
    expect(quote.role).toBe(false)
    expect(quote.text).toContain('from now on, use tabs.')
    expect(quote.text).not.toContain('going forward')
  })

  test('white space the window starts or ends on at a cut side is counted in that side\'s mark, not dropped from it', () => {
    const prompt = `${'x'.repeat(200)}   ${'w'.repeat(97)} you are the ${'y'.repeat(185)}   ${'z'.repeat(50)}`
    const window = `${'w'.repeat(97)} you are the ${'y'.repeat(185)}`
    expect(quoteOf(prompt)).toEqual(role(`…+203 characters before ${window} …+53 characters after`))
  })

  test('characters are code points: a surrogate pair is one character before the phrase and after it', () => {
    const prompt = `${'😀'.repeat(150)} you are the ${'😀'.repeat(300)}`
    expect(quoteOf(prompt)).toEqual(role(`…+51 characters before ${'😀'.repeat(99)} you are the ${'😀'.repeat(188)} …+112 characters after`))
  })

  test('a prompt given clipped with its original length is kept as the whole prompt is, the cut counted from the original', () => {
    const whole = `${'x'.repeat(1199)} you are the ${'y'.repeat(10_000 - 1212)}`
    expect(Array.from(whole).length).toBe(10_000)
    const clipped = Array.from(whole).slice(0, 8000).join('')
    expect(keep([], clipped, 10_000)).toEqual(keep([], whole))
    expect(keep([], clipped, 10_000)[0]?.text.endsWith(' …+8600 characters after')).toBe(true)
  })
})

describe('the slots for the quotes', () => {
  test('a role prompt followed by an aside that holds a role phrase keeps both, the role prompt first', () => {
    expect(after(MANAGER, ASIDE)).toEqual([role(MANAGER), role(ASIDE)])
  })

  test('a third role prompt replaces the second, and the first stays', () => {
    expect(after(MANAGER, ASIDE, REVIEWER)).toEqual([role(MANAGER), role(REVIEWER)])
  })

  test('a role prompt that repeats the first word for word leaves it the only role quote, however many asides came between', () => {
    expect(after(MANAGER, ASIDE, MANAGER)).toEqual([role(MANAGER)])
    expect(after(MANAGER, MANAGER)).toEqual([role(MANAGER)])
    expect(after(MANAGER, ASIDE, MANAGER, REVIEWER)).toEqual([role(MANAGER), role(REVIEWER)])
  })

  test('a single role prompt followed by five "from now on" prompts keeps the role prompt and the three newest', () => {
    const prompts = [1, 2, 3, 4, 5].map(n => `From now on, rule ${n}.`)
    expect(after(MANAGER, ...prompts)).toEqual([role(MANAGER), instruction('From now on, rule 3.'), instruction('From now on, rule 4.'), instruction('From now on, rule 5.')])
  })

  test('with no role prompt the standing prompts take every slot: the four newest of six', () => {
    const prompts = [1, 2, 3, 4, 5, 6].map(n => `From now on, rule ${n}.`)
    expect(texts(after(...prompts))).toEqual(['From now on, rule 3.', 'From now on, rule 4.', 'From now on, rule 5.', 'From now on, rule 6.'])
  })

  test('four quotes in all: a second role quote takes a slot from the standing ones, the oldest of them leaving', () => {
    const rules = [1, 2, 3].map(n => `From now on, rule ${n}.`)
    expect(texts(after(...rules, MANAGER))).toEqual([...rules, MANAGER])
    expect(texts(after(...rules, MANAGER, ASIDE))).toEqual(['From now on, rule 2.', 'From now on, rule 3.', MANAGER, ASIDE])
    expect(texts(after(...rules, MANAGER, ASIDE, 'From now on, rule 4.'))).toEqual(['From now on, rule 3.', MANAGER, ASIDE, 'From now on, rule 4.'])
  })

  test('the quotes stay in the order the prompts came, a role quote among the standing ones', () => {
    expect(after('From now on, rule 1.', MANAGER, 'From now on, rule 2.')).toEqual([instruction('From now on, rule 1.'), role(MANAGER), instruction('From now on, rule 2.')])
  })

  test('a prompt that repeats a standing quote word for word replaces it, as the newest, and takes no second slot', () => {
    expect(after('From now on, use tabs.', 'From now on, use spaces.', 'From now on, use tabs.')).toEqual([instruction('From now on, use spaces.'), instruction('From now on, use tabs.')])
    expect(texts(after(...Array.from({ length: 6 }, () => 'From now on, use tabs.')))).toEqual(['From now on, use tabs.'])
  })

  test('two prompts that differ only outside the window are one quote', () => {
    const lead = `${'x'.repeat(150)} from now on ${'a'.repeat(188)}`
    expect(after(`${lead}${'b'.repeat(100)}`, `${lead}${'c'.repeat(100)}`)).toHaveLength(1)
  })

  test('two role prompts that open with the same standing sentence but state different roles are two quotes', () => {
    const opening = `Going forward, keep it short. ${'x'.repeat(300)}`
    const manager = `${opening} you are the manager of acme.`
    const reviewer = `${opening} you are the reviewer of acme.`
    expect(after(manager, reviewer)).toEqual([quoteOf(manager), quoteOf(reviewer)])
  })

  test('two prompts whose windows match but whose lengths differ outside them are one quote, the newer with its own counts', () => {
    const lead = `${'x'.repeat(150)} from now on ${'a'.repeat(188)}`
    const longer = `${'y'.repeat(50)}${lead}${'b'.repeat(500)}`
    expect(after(`${lead}${'b'.repeat(100)}`, longer)).toEqual([quoteOf(longer)])
  })

  test('a prompt that begins with words that read as a cut mark is no repeat of the prompt that holds the words after them', () => {
    const rule = 'From now on, use tabs.'
    const quoted = `…+5 characters before ${rule}`
    expect(after(rule, quoted)).toEqual([instruction(rule), instruction(markedWindow(0, quoted, 0))])
  })

  test('a window that starts with words that read as a mark is one quote, whether its prompt was cut before them or began with them', () => {
    const lead = `…+3 characters before ${'w'.repeat(77)} `
    const words = `${lead}from now on ${'a'.repeat(188)}`
    expect(Array.from(lead).length).toBe(100)
    const cut = `${'x'.repeat(50)}${words}${'b'.repeat(40)}`
    expect(quoteOf(cut).text).toBe(`…+50 characters before ${words} …+40 characters after`)
    expect(after(cut, words)).toEqual([instruction(markedWindow(0, words, 0))])
  })

  test('the quotes given are not changed: keep answers a new list', () => {
    const held = after(MANAGER)
    const next = keep(held, 'From now on, rule 1.')
    expect(held).toEqual([role(MANAGER)])
    expect(next).toEqual([role(MANAGER), instruction('From now on, rule 1.')])
  })
})

describe('the prompts read back from the transcript, and the quotes the live path kept while it was read', () => {
  const TABS = 'From now on, use tabs.'
  const TESTS = 'From now on, run the tests first.'
  const SHORT = 'From now on, keep answers short.'
  const ENGLISH = 'From now on, write in English.'
  const FRENCH = 'From now on, answer in French.'
  // The prompts a scan reads, the oldest first, each with its length in characters.
  const read = (...prompts: string[]) => prompts.map(text => ({ text, length: Array.from(text).length }))

  test('with no quote kept meanwhile, the prompts leave the quotes the live path would have kept for them, in order', () => {
    expect(readBack([], read(MANAGER, TABS, ASIDE, TESTS))).toEqual(after(MANAGER, TABS, ASIDE, TESTS))
    expect(readBack([], read())).toEqual([])
  })

  test('with no prompt read back, the quotes kept meanwhile stand as they were, in a new list', () => {
    const held = [role(MANAGER), instruction(TABS)]
    const kept = readBack(held, read())
    expect(kept).toEqual([role(MANAGER), instruction(TABS)])
    expect(kept).not.toBe(held)
    expect(readBack(held, read('fix the parser'))).toEqual(held)
  })

  test('a prompt kept meanwhile is the newest quote: with the cap over, it is the oldest prompt read back that goes', () => {
    expect(readBack([instruction(FRENCH)], read(TABS, TESTS, SHORT, ENGLISH))).toEqual([instruction(TESTS), instruction(SHORT), instruction(ENGLISH), instruction(FRENCH)])
  })

  test('the quotes kept meanwhile follow the prompts read back in the order they were kept', () => {
    expect(readBack([instruction(SHORT), instruction(ENGLISH)], read(MANAGER, TABS))).toEqual([role(MANAGER), instruction(TABS), instruction(SHORT), instruction(ENGLISH)])
  })

  test('a role prompt given meanwhile governs: it takes the second role slot, after the first role prompt read back, and replaces a second one', () => {
    expect(readBack([role(REVIEWER)], read(MANAGER))).toEqual([role(MANAGER), role(REVIEWER)])
    expect(readBack([role(REVIEWER)], read(MANAGER, ASIDE))).toEqual([role(MANAGER), role(REVIEWER)])
  })

  test('a role prompt given meanwhile is the first role quote where the prompts read back hold none', () => {
    expect(readBack([role(MANAGER)], read(TABS))).toEqual([instruction(TABS), role(MANAGER)])
    expect(readBack([role(MANAGER), instruction(SHORT)], read(TABS, TESTS))).toEqual([instruction(TABS), instruction(TESTS), role(MANAGER), instruction(SHORT)])
  })

  test('a prompt both hold takes one slot, as the newest, and the first role prompt both hold stays where it is', () => {
    expect(readBack([instruction(TABS)], read(MANAGER, TABS, TESTS))).toEqual([role(MANAGER), instruction(TESTS), instruction(TABS)])
    expect(readBack([role(MANAGER)], read(MANAGER, TABS))).toEqual([role(MANAGER), instruction(TABS)])
    expect(readBack([role(MANAGER), instruction(TABS)], read(MANAGER, TABS))).toEqual([role(MANAGER), instruction(TABS)])
  })

  test('the cap holds for the quotes merged, not after each one kept meanwhile: a second role that the first role, given again, drops takes no slot from the instructions read back', () => {
    // The user gave a second role, the first role again and one more instruction while the scan ran, and the scan read them as well: it holds the quotes a live path would, in four slots.
    const prompts = [MANAGER, FRENCH, TABS, REVIEWER, MANAGER, TESTS]
    expect(after(...prompts)).toEqual([role(MANAGER), instruction(FRENCH), instruction(TABS), instruction(TESTS)])
    expect(readBack(after(REVIEWER, MANAGER, TESTS), read(...prompts))).toEqual(after(...prompts))
  })

  test('the same prompts read back again leave the same quotes, though the first role quote may then come before an older instruction', () => {
    const prompts = [FRENCH, MANAGER, TABS, TESTS]
    const once = readBack(after(TABS, TESTS), read(...prompts))
    const again = readBack(once, read(...prompts))
    expect(texts(again).sort()).toEqual(texts(once).sort())
    expect(again.map(q => q.role).sort()).toEqual(once.map(q => q.role).sort())
  })

  test('the section stays within its cap in bytes: the quotes kept meanwhile stay, and the oldest standing quote read back is what leaves', () => {
    const prompts = [long('you are the', 'a'), long('from now on', 'b'), long('from now on', 'c'), long('from now on', 'd')]
    const [first, second, third, fourth] = prompts.map(quoteOf) as [StandingQuote, StandingQuote, StandingQuote, StandingQuote]
    const kept = readBack([third, fourth], read(...prompts.slice(0, 2)))
    expect(kept).toEqual([first, third, fourth])
    expect(bytes(renderStanding(kept))).toBeLessThanOrEqual(SECTION_BYTES)
    expect(texts(kept)).not.toContain(second.text)
  })

  test('the quotes given are not changed', () => {
    const held = [role(REVIEWER)]
    const prompts = read(MANAGER, TABS)
    readBack(held, prompts)
    expect(held).toEqual([role(REVIEWER)])
    expect(prompts).toEqual(read(MANAGER, TABS))
  })
})

describe('the section is at most 1,600 bytes, heading included', () => {
  const size = (quotes: readonly StandingQuote[]): number => bytes(renderStanding(quotes))
  type Four = [StandingQuote, StandingQuote, StandingQuote, StandingQuote]

  test('four full-length quotes in plain text are over it, and the oldest standing one is what leaves', () => {
    const prompts = [long('you are the', 'a'), long('from now on', 'b'), long('from now on', 'c'), long('from now on', 'd')]
    const [first, second, third, fourth] = prompts.map(quoteOf) as Four
    expect(size([first, second, third, fourth])).toBeGreaterThan(SECTION_BYTES)
    expect(size([first, third, fourth])).toBeLessThanOrEqual(SECTION_BYTES)
    expect(after(...prompts)).toEqual([first, third, fourth])
  })

  test('three full-length quotes in plain text fit', () => {
    const kept = after(long('you are the', 'a'), long('from now on', 'b'), long('from now on', 'c'))
    expect(kept).toHaveLength(3)
    expect(size(kept)).toBeLessThanOrEqual(SECTION_BYTES)
  })

  test('the first role quote fits beside the heading even in characters of four bytes, and nothing of that size fits beside it', () => {
    const prompts = [long('you are the', '😀'), long('your role', '😁'), long('from now on', '😂')]
    const [first, second, standing] = prompts.map(quoteOf) as Four
    expect(first.role).toBe(true)
    expect(size([first])).toBeLessThanOrEqual(SECTION_BYTES)
    expect(size([first, second])).toBeGreaterThan(SECTION_BYTES)
    expect(size([first, standing])).toBeGreaterThan(SECTION_BYTES)
    expect(after(...prompts.slice(0, 2))).toEqual([first])
    expect(after(prompts[0] ?? '', prompts[2] ?? '')).toEqual([first])
    expect(after(...prompts)).toEqual([first])
  })

  test('standing quotes go before the newest role quote, which stays while it fits without them', () => {
    const middle = (filler: string): string => `${filler.repeat(60)} from now on ${filler.repeat(60)}`
    const prompts = [MANAGER, middle('😀'), middle('😁'), `${'😂'.repeat(40)} your role ${'😂'.repeat(400)}`]
    const [first, one, two, newest] = prompts.map(quoteOf) as Four
    expect(size([first, one, two])).toBeLessThanOrEqual(SECTION_BYTES)
    expect(size([first, two, newest])).toBeGreaterThan(SECTION_BYTES)
    expect(size([first, newest])).toBeLessThanOrEqual(SECTION_BYTES)
    expect(after(...prompts)).toEqual([first, newest])
  })

  test('a first role quote that alone is over it, as no prompt gives, is cut to fit: its window loses its end, and the mark after it counts what was cut', () => {
    const huge = role(markedWindow(40, 'x'.repeat(5000), 60))
    expect(size([huge])).toBeGreaterThan(SECTION_BYTES)
    for (const prompt of ['From now on, use tabs.', REVIEWER]) {
      const kept = keep([huge], prompt)
      const window = windowOf(kept[0]?.text ?? '')
      expect(kept).toEqual([role(markedWindow(40, window, 60 + 5000 - window.length))])
      expect('x'.repeat(5000).startsWith(window)).toBe(true)
      expect(size(kept)).toBe(SECTION_BYTES)
    }
  })

  test('the cut keeps whole characters of four bytes, and white space it leaves ending the window joins the count after it', () => {
    const emoji = keep([role(markedWindow(7, '😀'.repeat(2000), 0))], 'From now on, use tabs.')
    const window = windowOf(emoji[0]?.text ?? '')
    expect(window).toBe('😀'.repeat(Array.from(window).length))
    expect(emoji).toEqual([role(markedWindow(7, window, 2000 - Array.from(window).length))])
    expect(size(emoji)).toBeLessThanOrEqual(SECTION_BYTES)
    expect(size(emoji)).toBeGreaterThan(SECTION_BYTES - 4)

    const spaced = keep([role(`${'x'.repeat(1000)}${' '.repeat(2000)}${'y'.repeat(2000)}`)], 'From now on, use tabs.')
    expect(spaced).toEqual([role(markedWindow(0, 'x'.repeat(1000), 4000))])
  })

  test('the cut comes last: a standing quote or a newer role quote that is over it goes whole, and the first role quote stays whole while it fits', () => {
    const huge = 'x'.repeat(5000)
    expect(keep([instruction(huge)], 'From now on, use tabs.')).toEqual([instruction('From now on, use tabs.')])
    expect(keep([role(MANAGER), role(huge)], 'From now on, use tabs.')).toEqual([role(MANAGER)])
  })
})

describe('renderStanding', () => {
  test('no quotes render nothing', () => {
    expect(renderStanding([])).toBe('')
  })

  test('the heading says whose words the quotes are, that they stand until the user changes them, and that the later of two role quotes governs', () => {
    const heading = headingOf([role(MANAGER)])
    expect(heading).toContain("The user's standing instructions to the worker")
    expect(heading).toContain('quoted from the prompts the user submitted to it')
    expect(heading).toContain('oldest first')
    expect(heading).toContain('They stand until the user changes them')
    expect(heading).toContain("where two quotes that state the worker's role conflict, the later one governs")
  })

  test('the heading is followed by each quote on a line of its own, in order', () => {
    const quotes = [role(MANAGER), instruction('From now on, use tabs.')]
    expect(renderStanding(quotes)).toBe(`${headingOf(quotes)}\n- ${MANAGER}\n- From now on, use tabs.`)
  })

  test('a prompt with a blank line in it renders as a quote on one line', () => {
    const rendered = renderStanding(after('You are the\n\nmanager of acme.\n\nBe brief.'))
    expect(rendered.split('\n')).toEqual([headingOf([role(MANAGER)]), '- You are the manager of acme. Be brief.'])
    expect(rendered).not.toContain('\n\n')
  })

  test('the heading is short enough that one full-length quote of four-byte characters still fits under the cap', () => {
    expect(bytes(headingOf([role(MANAGER)]))).toBeLessThanOrEqual(300)
  })
})

describe('printStanding', () => {
  test('no quotes print no line', () => {
    expect(printStanding([])).toEqual([])
  })

  test('each quote is one line, labelled by its kind, in the order they are kept', () => {
    expect(printStanding([role(MANAGER), instruction('From now on, use tabs.')])).toEqual([`role quote: ${MANAGER}`, 'standing quote: From now on, use tabs.'])
  })

  test('a line is clipped to 120 characters, with the count cut', () => {
    expect(printStanding([instruction('a'.repeat(150))])).toEqual([`standing quote: ${'a'.repeat(120)} …+30 characters`])
    expect(printStanding([instruction('a'.repeat(120))])).toEqual([`standing quote: ${'a'.repeat(120)}`])
  })
})
