# cachier

**Ca-ching!** Let’s see if keeping your cache warm knocks a few tokens off the bill.

Cachier can keep Claude Code’s prompt cache warm while you’re away. A cheap
refresh can save you the cost of rebuilding the cache when you return.
By default, Cachier measures cache costs and switches keepalive on or off
itself when your own pauses show it would save you money, and says so.

## How it works

Claude Code gives you two built-in cache lifetimes (TTLs), five minutes and
one hour. With keepalive on, Cachier sends a refresh shortly before expiry.
A refresh costs a cache read and buys another full TTL. If the cache
goes cold, the next request may have to write the context again.

With keepalive enabled, Cachier starts with the *ski rental* rule. A refresh
rents more time, and the buy price is the extra cost of returning to a cold
cache. Cachier caps refresh spending at that price. In the classic model,
this break-even rule costs at most twice what you’d pay if you knew how long
the pause would last. [Purohit et al., NeurIPS 2018](https://proceedings.neurips.cc/paper/2018/file/73a427badebe0e32caa2e1fc7530b7f3-Paper.pdf)

### What keepalive costs

For 250,000 cached tokens on Opus 5.5, a five-minute cache write costs $1.25,
a one-hour write costs $2.00, and a cache read costs $0.05.
[Anthropic API pricing](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)

- **Five-minute TTL.** At break-even, 24 refreshes plus the read on return cost
  the same as a cold rebuild. With the default 15-second lead, those
  refreshes can keep the cache warm for nearly two hours.
- **One-hour TTL.** The break-even budget is 39 refreshes, enough to cover more
  than a day. After a 25-hour pause, 25 refreshes plus the read on return can
  still cost less than a cold rebuild.

Cachier compares these four setups. The example includes the initial write,
any refreshes, and a cache read or rebuild on return. It assumes the same
context throughout. The keepalive examples use the default lead and assume
refreshes run through the pause.

| Cache lifetime | Pause | Keepalive off | Keepalive on | Savings with keepalive |
| --- | --- | ---: | ---: | ---: |
| 5 min | 45 min | $2.50 | **$1.75** | 30% |
| 5 min | 90 min | $2.50 | $2.20 | 12% |
| 1 hour | 90 min | $4.00 | **$2.10** | 47.5% |
| 1 hour | 25 hours | $4.00 | **$3.30** | 17.5% |

Savings use keepalive off at the same cache lifetime as the baseline.
Bold marks the lowest cost shown for each pause.

At 45 minutes, nine refreshes cost less than the $0.75 premium for a one-hour
write. At 90 minutes, the one-hour cache needs just one refresh. If you stay
away longer than the refresh budget, you can pay for both refreshes and a
rebuild.

### Advice based on your pauses

Cachier learns from your pauses and switches from break-even only when a
learned strategy does better on pauses it held out. It also prices all
four setups against your recorded pauses and shows what to change when the
savings make it worth switching. For an unpinned refresh count, advice and
auto replay the learning rule at each pause, using only pauses that had
ended before it began. This estimates how the learning policy would have
performed, not how today's fitted count would have priced its training data.

### Auto: keepalive that switches itself

Auto is the default: a new install, and any install that never set the plugin’s
`keepalive_default` option, runs it. To turn it off, run
`/cachier keepalive default off`.

Under auto, new sessions start with keepalive off, as Claude Code behaves
without Cachier. At each prompt of yours, Cachier prices
keepalive on against keepalive off over your recorded pauses at the cache
lifetime you are on, and switches to the state that would have cost less. It
switches only when the saving is at least a cent and at least a twentieth of
what the state it leaves cost, the same bar the advice uses, and it says so
each time with a notice that names the saving and the pauses behind it. It does
not switch keepalive on while your pauses in this hour show that no refresh
would be sent, and decides again at your next prompt.

Until the pauses can be priced, auto changes nothing. It needs a reading of the
cache, a price for the model, and five pauses that can be priced; the Keepalive
section of the pane says which it is waiting for. It never changes the cache
lifetime, which stays your setting. The figures come from your own past pauses,
so a switch is an expectation, not a guarantee. Click the pie, or run
`/cachier keepalive on` or `/cachier keepalive off`, and auto stops switching
for the rest of that session. The next session starts under auto again.

## Get started

Run this at a Claude Code prompt.

```text
/plugin install cachier --marketplace Lotonoro/cc-plugins-suite
```

To try a local clone for one session, run `claude --plugin-dir mods/cachier`
from the repository root.

## Use it

- **Check the cache.** The footer pie shows how much time is left. Hover over the
  countdown to compare the cost of a refresh with the cost of a rebuild. Click
  the countdown or status to open the details pane. Once a cache exists, a
  compaction, or a model switch before the cache expires, leaves it cold: the
  empty pie reads `cold` until your next prompt starts a new cache, or, where
  Cachier could not read the cache's lifetime, until it reads your next reply.
- **Read the Cache line.** The pane and `/cachier status` say whether the cache
  is warm, expired or cold. A cold cache names what reset it:
  `cold: reset by model switch`, `cold: reset by compaction` or
  `cold: reset by /clear`.
- **Read the last reply and the cache use.** This session opens with how much
  of your last reply came from the cache and how much it wrote, with the cause
  and the rewrite's cost when it missed, then the session's cache use: its share
  from the cache, and what reads, writes and uncached input cost.
- **Read the advice.** Open the pane or run `/cachier status` to see session
  totals, cache misses with what each cause cost to rewrite, and any
  recommended setup. Message timestamps give you a quick sense of how long each
  phase took.
- **Control refreshes.** Click the pie to toggle keepalive for this session. Run
  `/cachier keepalive on <lead_s> [count]` to choose how early to refresh and
  optionally pin a refresh count. Use `/cachier keepalive off` to stop it or
  `/cachier keepalive default on|off|auto` to set the default for future sessions.
  When a pause uses up its refresh budget, keepalive waits for your next prompt.
  If a refresh fails, keepalive stops, the status line says why, and your next
  prompt restarts it. After a model switch on a warm cache, a compaction or
  `/clear`, keepalive stays on with nothing to count: the Keepalive section and
  `/cachier keepalive on` say which one it was, unless a stop of its own stands,
  and refreshes resume once your next reply writes a new cache.
- **List the commands.** Run `/cachier` with nothing after it to see what is
  available and what each command does.

## Settings and limits

- **Cache lifetime.** Set `promptCacheTtl` to `"5m"` or `"1h"` in Claude
  Code’s settings and start a new session to use the recommended lifetime.
- **Cost display.** Set the plugin’s `cost_unit` option to `dollars` or
  `tokens` in `/config` to choose the unit. Dollar estimates use API list
  prices or the rates you supply in `~/.claude/cachier/prices.json`. A model
  with no price shows in tokens.
- **Daily rest.** Cachier learns your daily rest from your pauses, whether
  keepalive is on or off. It acts on the rest only while keepalive is on:
  during that rest, once a day, after 30 minutes with no prompt in any
  session, it stops refreshes until your next prompt. It also compacts a
  conversation of 60,000 tokens or more, as `/compact` does, and your next
  prompt doesn’t undo that. On a one-hour cache it stops only when that saves
  money. Set the plugin’s `overnight` option to `off` to disable both.
- **Surfaces.** The footer and pane are designed for the terminal. Their clicks
  and hovers need Claude Code’s fullscreen view; on the main screen they do
  nothing, and `/cachier status` opens with the steps to turn fullscreen on.
  With Remote Control, keepalive continues in the host session. The pane does
  not draw there, so `/cachier status` gives its figures, and an answer to a
  command typed on the phone leaves the fullscreen steps out.

For implementation details, see [refresh scheduling](hooks/keepalive.ts),
[setup recommendations](hooks/advice.ts), [overnight behavior](hooks/nightstep.ts),
and the [plugin settings](.claude-plugin/plugin.json).

## Developing

Run the tests with `claude plugin test mods/cachier`. A test that runs past bun’s
5-second default fails with “timed out after 5000 ms”, and the CI runner is about
3.3 times slower than a quiet Mac, so a test that takes 1.5 seconds or more
locally can pass here and fail there. Give it the kit’s per-test option,
`test(name, { timeoutMs: 60000 }, body)`, or `{ options, timeoutMs: 60000 }` where
the test already passes options.

Type-check from any checkout, with no engine session needed, by running the gate's check against the
committed engine types: `FLEA_PLUGIN_TYPES="$PWD/.github/plugin-types" mods/cachier/check` from the repository root.
`tsc -p mods/cachier` needs the types the engine writes under `.claude-plugin/types` when it loads the mod.
