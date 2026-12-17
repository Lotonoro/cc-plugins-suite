import { describe, expect, test } from 'claude-code/testing'
import { FULLSCREEN, fullscreenOff } from './fullscreen'
import { layoutOf, SPAN_SPACE, type Snapshot } from './sections'

const EMPTY: Snapshot = { cache: [], keepalive: { state: 'off', tone: 'gone', lines: [] }, session: [], advice: [], settings: [] }

describe('the fullscreen section: what does not work on the main screen, and how to turn fullscreen on', () => {
  test('wrapped at the answer\'s 48 columns, it reads as the user worded it, each command and setting whole on a row', () => {
    const rows = layoutOf({ ...EMPTY, fullscreen: FULLSCREEN }).map((row) => row.text)
    expect(rows.slice(0, rows.indexOf(''))).toEqual([
      'Fullscreen  off',
      "  clicks and hovers don't work on this screen",
      '  turn on UI interactions: /tui fullscreen',
      '  or set "tui": "fullscreen" in settings, or',
      '    start with CLAUDE_CODE_NO_FLICKER=1',
      '  kept off by CLAUDE_CODE_NO_FLICKER=0,',
      '    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 or',
      '    screen-reader mode',
      '  until then this answer has every figure, and',
      '    /cachier keepalive on|off switches keepalive',
    ])
    expect(rows.some((row) => row.includes(SPAN_SPACE))).toBe(false)
  })
})

describe('fullscreenOff: the section shows for a main-screen run with a terminal attached, not typed on the phone', () => {
  const MAIN = { isFullscreen: false }
  const FULL = { isFullscreen: true }
  const COMPOSER = { kind: 'composer' }
  const listed = (surfaces: string[]) => async () => surfaces

  test('a main-screen run with a terminal listed shows it, beside a phone too', async () => {
    expect(await fullscreenOff(MAIN, COMPOSER, listed(['terminal']))).toBe(true)
    expect(await fullscreenOff(MAIN, COMPOSER, listed(['terminal', 'mobile']))).toBe(true)
    expect(await fullscreenOff(MAIN, { kind: 'plugin' }, listed(['terminal']))).toBe(true)
  })

  test('a fullscreen run, a run with no terminal listed (headless, or a remote surface alone) and a run from the phone do not', async () => {
    expect(await fullscreenOff(FULL, COMPOSER, listed(['terminal']))).toBe(false)
    expect(await fullscreenOff(MAIN, COMPOSER, listed([]))).toBe(false)
    expect(await fullscreenOff(MAIN, COMPOSER, listed(['mobile']))).toBe(false)
    expect(await fullscreenOff(MAIN, { kind: 'bridge' }, listed(['terminal']))).toBe(false)
  })
})
