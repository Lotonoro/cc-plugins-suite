import { describe, expect, test } from 'claude-code/testing'
import { ARGUMENT_HINT, COMMAND, DESCRIPTION, KEEPALIVE_COMMAND, LIST, parseRequest, printRequest } from './command'
import { SPAN_SPACE, WRAP } from './sections'

describe('the command name', () => {
  test('the command is cachier, and every keepalive form starts with it', () => {
    expect(COMMAND).toBe('cachier')
    expect(KEEPALIVE_COMMAND).toBe('/cachier keepalive')
  })
})

describe('printRequest: the request the best-setup sentence names, as the parser reads it', () => {
  test('off, and on with and without a count', () => {
    expect(printRequest({ kind: 'off' })).toBe('/cachier keepalive off')
    expect(printRequest({ kind: 'on', leadMs: 15000, count: null })).toBe('/cachier keepalive on 15')
    expect(printRequest({ kind: 'on', leadMs: 15000, count: 2 })).toBe('/cachier keepalive on 15 2')
  })

  test('default on, default off and default auto', () => {
    expect(printRequest({ kind: 'default', mode: 'on' })).toBe('/cachier keepalive default on')
    expect(printRequest({ kind: 'default', mode: 'off' })).toBe('/cachier keepalive default off')
    expect(printRequest({ kind: 'default', mode: 'auto' })).toBe('/cachier keepalive default auto')
    for (const mode of ['on', 'off', 'auto'] as const) {
      expect(parseRequest(printRequest({ kind: 'default', mode }).slice('/cachier'.length))).toEqual({ kind: 'default', mode })
    }
  })

  test('the parser given a printed request returns it unchanged', () => {
    const args = (text: string) => text.slice('/cachier'.length)
    for (const lead of ['15', '300', '15.5', '1.005']) {
      for (const count of ['', ' 2']) {
        const request = parseRequest(`keepalive on ${lead}${count}`)
        if (request.kind !== 'on') throw new Error(`not an on request: ${lead}${count}`)
        expect(parseRequest(args(printRequest(request)))).toEqual(request)
      }
    }
    expect(parseRequest(args(printRequest({ kind: 'off' })))).toEqual({ kind: 'off' })
  })
})

describe('parseRequest', () => {
  test('a bare call lists the commands, status reads the status, and keepalive off and on are the two toggles', () => {
    expect(parseRequest('')).toEqual({ kind: 'list' })
    expect(parseRequest('status')).toEqual({ kind: 'status' })
    expect(parseRequest('keepalive off')).toEqual({ kind: 'off' })
    expect(parseRequest('keepalive on 60 3')).toEqual({ kind: 'on', leadMs: 60000, count: 3 })
  })

  test('enabling without a lead is refused, and without a count sends the break-even count', () => {
    expect(parseRequest('keepalive on 60')).toEqual({ kind: 'on', leadMs: 60000, count: null })
    for (const bad of ['on', 'on x 3', 'on -5 3', 'on 0 3', 'on 60 0', 'on 60 2.5', 'on 60 3 extra', 'bogus']) {
      expect(parseRequest(`keepalive ${bad}`)).toEqual({ kind: 'list' })
    }
  })

  test('default takes on, off or auto, nothing else', () => {
    expect(parseRequest('keepalive default on')).toEqual({ kind: 'default', mode: 'on' })
    expect(parseRequest('keepalive default off')).toEqual({ kind: 'default', mode: 'off' })
    expect(parseRequest('keepalive default auto')).toEqual({ kind: 'default', mode: 'auto' })
    for (const bad of ['default', 'default Auto', 'default automatic', 'default on 3', 'default auto 3', 'default on|off|auto']) expect(parseRequest(`keepalive ${bad}`)).toEqual({ kind: 'list' })
  })

  test('a lead is in seconds and may be fractional', () => {
    expect(parseRequest('keepalive on 1.5 2')).toEqual({ kind: 'on', leadMs: 1500, count: 2 })
  })

  test('an input that is no valid command is the list, as a bare call is: the keepalive group alone, an unknown word, status with an argument, a unit', () => {
    for (const bad of ['keepalive', 'foo', 'status extra', 'status keepalive', 'unit dollars', 'unit', 'help', 'Status', 'KEEPALIVE off', 'keepalive status']) {
      expect(parseRequest(bad)).toEqual({ kind: 'list' })
    }
  })

  test('the keepalive words are the group\'s own: they are no command of their own under the name', () => {
    for (const bare of ['off', 'on 60', 'on 60 2', 'default on', 'default off', 'default auto']) expect(parseRequest(bare)).toEqual({ kind: 'list' })
  })

  test('any run of whitespace separates the words, and one before the first or after the last is nothing', () => {
    expect(parseRequest('  keepalive \t on   60  2 ')).toEqual({ kind: 'on', leadMs: 60000, count: 2 })
    expect(parseRequest(' status ')).toEqual({ kind: 'status' })
    expect(parseRequest('   ')).toEqual({ kind: 'list' })
  })
})

// The list as rows, and as one line of words, so a sentence the wrap broke across rows is matched whole.
const ROWS = LIST.split('\n')
const FLAT = LIST.split(/\s+/).join(' ')

describe('LIST: what a call that names no command answers', () => {
  test('the rows: a heading, then each command with what it does beneath it', () => {
    expect(ROWS).toEqual([
      'cachier commands:',
      '  /cachier status',
      '    Show the cache, keepalive, session, advice',
      '    and settings figures.',
      '  /cachier keepalive on <lead_s> [count]',
      '    Turn keepalive on for this session. <lead_s>',
      '    is how many seconds before the cache lapses',
      '    a refresh is sent; [count] pins how many',
      '    refreshes a pause sends. With no count, each',
      '    run sends the count learned from your',
      '    pauses, else the break-even count.',
      '  /cachier keepalive off',
      '    Turn keepalive off for this session.',
      '  /cachier keepalive default on|off|auto',
      '    Set the default, the mode new sessions start',
      '    in; this session stays as it is.',
    ])
  })

  test('it names the status command, the keepalive commands and what each does, the count each run sends and the mode new sessions start in', () => {
    for (const form of ['/cachier status', '/cachier keepalive on <lead_s> [count]', '/cachier keepalive off', '/cachier keepalive default on|off|auto']) {
      expect(LIST).toContain(form)
    }
    expect(FLAT).toContain('/cachier status Show the cache, keepalive, session, advice and settings figures.')
    expect(FLAT).toContain('<lead_s> is how many seconds before the cache lapses a refresh is sent')
    expect(FLAT).toContain('[count] pins how many refreshes a pause sends')
    expect(FLAT).toContain('With no count, each run sends the count learned from your pauses, else the break-even count.')
    expect(FLAT).toContain('Set the default, the mode new sessions start in')
  })

  test('no row is wider than the 48 columns of the status answer, and a command form is never split across two rows', () => {
    expect(Math.max(...ROWS.map((row) => row.length))).toBeLessThanOrEqual(WRAP)
    const forms = ROWS.filter((row) => row.startsWith('  /')).map((row) => row.trim())
    expect(forms).toHaveLength(4)
    for (const form of forms) expect(ROWS.filter((row) => row.includes(form))).toHaveLength(1)
  })

  test('it is plain text with plain spaces, and names no unit form', () => {
    expect(LIST).not.toContain(SPAN_SPACE)
    expect(LIST).not.toContain('unit')
  })

  test('each form it names is one the parser reads, with a lead and a count filled in, in the order the list gives them', () => {
    const forms = ROWS.filter((row) => row.startsWith('  /')).map((row) => row.trim())
    const filled = forms.map((form) => form.replace('<lead_s>', '30').replace('[count]', '2').replace('on|off|auto', 'on'))
    expect(filled.map((form) => parseRequest(form.slice(`/${COMMAND}`.length)).kind)).toEqual(['status', 'on', 'off', 'default'])
  })
})

describe('the registered description and argument hint', () => {
  test('both name the status and keepalive subcommands, and the description says a bare call lists what is available', () => {
    for (const text of [DESCRIPTION, ARGUMENT_HINT]) {
      expect(text).toContain('status')
      expect(text).toContain('keepalive')
    }
    expect(DESCRIPTION).toContain('A bare call lists what is available')
  })

  test('the argument hint spells each form with the list\'s placeholders', () => {
    expect(ARGUMENT_HINT).toBe('status | keepalive on <lead_s> [count] | keepalive off | keepalive default on|off|auto')
  })
})
