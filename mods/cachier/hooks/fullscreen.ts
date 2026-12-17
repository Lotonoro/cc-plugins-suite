// What the person reads about fullscreen: on the main screen, where the terminal sends no mouse reports, the footer's clicks and hovers do
// nothing, so the status answer opens with a section that says so and how to turn fullscreen on. The rule for when it shows and its words are
// here; sections.ts lays it out first, and hint.ts draws its tone.
import { KEEPALIVE_COMMAND } from './command'
import { spanOf, type Stated } from './sections'

// The section's state and words. Its heading and first line are drawn in the warning tone, so it stands out; a setting or command is one span,
// so the wrap keeps it whole on a row.
export const FULLSCREEN: Stated = {
  state: 'off',
  tone: 'warning',
  lines: [
    "clicks and hovers don't work on this screen",
    `turn on UI interactions: ${spanOf('/tui fullscreen')}`,
    `or set ${spanOf('"tui": "fullscreen"')} in settings, or start with CLAUDE_CODE_NO_FLICKER=1`,
    'kept off by CLAUDE_CODE_NO_FLICKER=0, CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 or screen-reader mode',
    `until then this answer has every figure, and ${spanOf(`${KEEPALIVE_COMMAND} on|off`)} switches keepalive`,
  ],
}

// Whether a status run's answer opens with the section: the run's layout is the main screen, a terminal is attached (a headless run, which
// also says not fullscreen, lists none), and the run was not typed on the phone, which has no fullscreen to turn on and draws none of cachier's
// UI. The surfaces are asked only when the rest holds.
export const fullscreenOff = async (presentation: { isFullscreen: boolean }, origin: { kind: string }, surfaces: () => Promise<readonly string[]>): Promise<boolean> =>
  !presentation.isFullscreen && origin.kind !== 'bridge' && (await surfaces()).includes('terminal')
