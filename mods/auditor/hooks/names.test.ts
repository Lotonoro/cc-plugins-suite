import { describe, expect, test } from 'claude-code/testing'
import { FIRST_NAMES, drawName } from './names'

const PREFIX = 'auditor-'
const named = (first: string): string => `${PREFIX}${first}`
// Every name the draw can give, in the list's order.
const ALL = FIRST_NAMES.map(named)
const [FIRST = '', SECOND = '', THIRD = '', FOURTH = ''] = ALL
// The random number just below 1, the largest `Math.random` gives.
const JUST_BELOW_ONE = 1 - Number.EPSILON / 2

describe('the first names', () => {
  test('the list holds 64 distinct names, lowercase letters only, none longer than eight', () => {
    expect(FIRST_NAMES.length).toBe(64)
    expect(new Set(FIRST_NAMES).size).toBe(64)
    for (const first of FIRST_NAMES) expect(first).toMatch(/^[a-z]{1,8}$/)
  })

  test('no name reads as a role or as the plugin\'s own vocabulary', () => {
    for (const word of ['reviewer', 'auditor', 'worker', 'manager', 'main', 'agent']) {
      expect(FIRST_NAMES.filter(first => first.includes(word))).toEqual([])
    }
  })
})

describe('the draw', () => {
  test('with nothing left out, random 0 gives the first name and a number just below 1 the last', () => {
    expect(drawName(PREFIX, [], [], 0)).toBe(FIRST)
    expect(drawName(PREFIX, [], [], JUST_BELOW_ONE)).toBe(named(FIRST_NAMES[FIRST_NAMES.length - 1] ?? ''))
  })

  test('a name this conversation used and a name the agent list shows are both left out', () => {
    expect(drawName(PREFIX, [THIRD], [FIRST, SECOND], 0)).toBe(FOURTH)
  })

  test('the pick is uniform on the random number: each of the candidates takes an equal slice of it, in the list\'s order', () => {
    const [a = '', b = '', c = '', d = ''] = ALL.slice(10, 14)
    const left = ALL.filter(name => ![a, b, c, d].includes(name))
    expect([0, 0.25, 0.5, 0.75].map(random => drawName(PREFIX, left, [], random))).toEqual([a, b, c, d])
    expect([0.2499, 0.4999, 0.7499, JUST_BELOW_ONE].map(random => drawName(PREFIX, left, [], random))).toEqual([a, b, c, d])
  })

  test('with every list name used, the names the agent list shows are still left out', () => {
    const free = ALL[9] ?? ''
    for (const random of [0, 0.5, JUST_BELOW_ONE]) expect(drawName(PREFIX, ALL, ALL.filter(name => name !== free), random)).toBe(free)
  })

  test('with every list name used and some shown, the pick is among the names not shown', () => {
    const shown = ALL.slice(0, 60)
    const drawn = [0, 0.3, 0.6, JUST_BELOW_ONE].map(random => drawName(PREFIX, ALL, shown, random))
    expect(drawn.filter(name => shown.includes(name))).toEqual([])
    expect(drawn.every(name => ALL.includes(name))).toBe(true)
  })

  test('with every list name shown, the pick is a list name, whether or not it was used', () => {
    expect(drawName(PREFIX, [], ALL, 0)).toBe(FIRST)
    expect(drawName(PREFIX, ALL, ALL, JUST_BELOW_ONE)).toBe(ALL[ALL.length - 1])
  })

  test('only an exact name is left out: a listed name that begins with a list name leaves that name in', () => {
    expect(drawName(PREFIX, [], [`${FIRST}-2`], 0)).toBe(FIRST)
    expect(drawName(PREFIX, [`${FIRST}-2`], [], 0)).toBe(FIRST)
  })

  test('the name is the prefix given, then a first name', () => {
    expect(drawName('team-', [], [], 0)).toBe(`team-${FIRST_NAMES[0]}`)
  })

  test('every random number gives a name of the list, one outside [0, 1) the first name of the list', () => {
    for (let i = 0; i <= 100; i++) expect(ALL.includes(drawName(PREFIX, [], [], Math.min(i / 100, JUST_BELOW_ONE)))).toBe(true)
    for (const random of [-0.5, 1, 7, Number.NaN]) expect(drawName(PREFIX, [FIRST], [SECOND], random)).toBe(FIRST)
  })
})
