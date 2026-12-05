# The client contract

What a client of the simulator broker sees: its verbs, the environment it reads, the state root it
keeps, the queue its runs wait in, the codes it exits with and the lines it prints. The lock family
the broker shares with pango's `scripts/sim-lock.sh` is `LOCK-PROTOCOL.md`'s, which pango-core
reviews; this file is the broker's own and changes with the broker. A test reads both files and
fails when a code, a text or a record field in either differs from the broker's code.

A text in a code span is exact. In such a text `{name}` stands for the value the client puts there.

## Version

The protocol's version is 3.

An addition is a record, a file or a directory that no earlier client reads or writes, and that
leaves every record an earlier client does read or write as it was, in form and in place.
An addition keeps the version and needs no migration or drain: a client that meets the added state
treats it by the contract that added it, and a client that predates it ignores it. Every other change
to the layout of the state directory, or to the form of a record that a client reads or writes, is a
breaking change, and its migration or drain is decided with that change. A field added to
the last decision or to the configuration is one: an earlier client refuses either with a field it
does not list. So is a value added to a field of a lease: an earlier client reads the lease as a
record that cannot be read.

Joined in version 1: `state/tickets` and `state/history.json`, which the queue keeps, and
`state/sweep.lock`, `state/deletions.log` and `state/sweep.log`, which the sweep keeps.

Joined in version 2: `state/leases` and `state/lease.lock`, which the leases keep.

Joined in version 3: `state/places.json`, which the kept places keep.

Changed in version 2: the configuration has the setting `lease_cap_seconds`, which version 1's has
not, and that is a breaking change. It needs no migration: a client of version 2 reads a file of
version 1, which leaves the setting out, as the setting's default, and `configure` of version 2
writes it. The drain is the refusal: a client of version 1 refuses a file that names the setting,
and exits 78 naming it, so a root that a client of version 2 has configured is closed to every verb
of a client of version 1 but `configure`, which reads no file and writes the configuration over,
without the setting. A root with no configuration is not closed: a client of version 1 runs on it
with the broker's own defaults. Nor is a root whose file is of version 1, which that client reads as
it always did. That client's sweep reads no lease, so it deletes the device of a dead ticket
whatever lease names it. A client of version 2 therefore makes a lease only on a root whose
configuration names the setting, which `configure` of version 2 writes: a `drive start` on any other
root is refused, before it waits for a slot, runs its command or starts a sweep, and exits 78 with
the line of "Lines on stderr" that says to run `configure` first.

Changed in version 3: a lease's `disposition` may be `shutdown`, which version 2's may not, and a
lease of that disposition that no session holds is kept as a release record (see "Leases"). That is a
breaking change, since a client of version 2 reads such a lease as a record that cannot be read as a
lease. It needs no migration: a record of version 2 is a record of version 3. The drain is that
reading: a client of version 2 lists the record among the unreadable records, leaves the device it
names alone, and never clears it. A lease of that disposition has one field more than a lease of
version 2 has, `booted_at`, as a part of the form that version 3 gives it: it adds nothing to what
the change breaks, and a lease whose disposition is `delete` has no such field and is the record
version 2 made. The deletion log also gets lines of the action `shutdown`, which are an addition: a
client of version 2 reads the lines of the action it writes, and passes over the rest. The sweep log
also gets the event `device left booted`, which is an addition too: no client reads a line of the
sweep log by its event.

The `--wait-limit` option of "Verbs" keeps the version, and is neither an addition nor a breaking
change: it is a word of the command line that no record carries, and it adds no record, file or
directory to the state root and changes none, so a client that has it and one that has not share a
root as they did before.

The kept place of "A kept place" keeps the version and is an addition. Its file, `state/places.json`,
is a file that no earlier client reads or writes, and it leaves every record an earlier client does read
or write as it was, in form and in place: a ticket that takes a place has the fields of any ticket and
an `arrived` that is an epoch second, which an earlier client reads as the arrival of any other ticket.
So it needs no migration or drain. A client that predates it keeps no place, takes none and leaves the
file as it finds it, and a client that has it reads a root with no such file as a root with no places.

## Verbs

Every verb enters through one dispatcher, which reads the command line before it reads anything
else, so a command line that is wrong is refused whatever the environment holds.

| Verb | What it does |
|---|---|
| `run [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]` | waits in the queue for a simulator run slot as a batch run of kind `test`, runs the command under it, and exits with the command's status; everything that follows `run`, its wait limit if it has one, and a `--` if it has one, is the command |
| `drive start [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]` | waits in the queue for a simulator run slot as an interactive run of kind `startup`, runs the command under it, and exits with the command's status; when the command exits 0 it makes the lease of the run's device (see "Leases") and prints the lines of "Lines on stdout"; on a state root whose configuration does not name `lease_cap_seconds` it is refused first (see "Version"); everything that follows `start`, its wait limit if it has one, and a `--` if it has one, is the command |
| `drive attach [--wait-limit SECONDS] DEVICE` | leases DEVICE, a simulator that exists already, once nobody holds it: DEVICE is the simulator's identifier or its name (see "Attaching a device"); it waits in the queue as an interactive run of kind `startup`, takes a slot and boots the simulator only when the simulator is not booted, makes the lease of the simulator (see "Leases") and prints the lines of "Lines on stdout"; on a state root whose configuration does not name `lease_cap_seconds` it is refused first (see "Version") |
| `drive renew LEASE` | moves the deadline of the live lease named LEASE to the lease cap from now and prints it; it waits for no slot, and exits with the code of "Exit codes" for a lease that is not live when no live lease has that name |
| `drive end LEASE` | makes the live lease named LEASE due and runs a sweep, which deletes the lease's device and clears the lease, or releases the lease of an attach and leaves its device (see "Leases"), waiting up to 60 seconds for a sweep that is running; it waits for no slot, exits 0 when no lease is left afterwards, which is when the lease's record is gone or has become a release record, and otherwise exits with the code of "Exit codes" for a lease that is not live or for one that is still there |
| `configure [--family PATH] [--shared] [--max-runs N] [--slots N] [--settle-seconds N] [--min-idle-percent N] [--lease-cap-seconds N]` | writes the state root's whole configuration from its options and the defaults, reading no existing file, then reads the new one back and tries the family's lock files without blocking |
| `status [--json]` | prints the state root and its family, the load, the slots and who holds them, the queue with each waiting run's place, reason and estimate, the leases, and the last admission decision; with `--json` it prints the one JSON object that "The status object" describes |
| `sweep [--no-wait]` | deletes the devices of runs that are over and retires their tickets (see "The sweep"), and returns once a sweep has run; it waits up to 60 seconds for a sweep that is running, and with `--no-wait` it does not wait; it exits with the code of "Exit codes" that names the steps it did not finish |
| `help` | prints the usage; `-h` and `--help` do the same |

`run`, `drive start` and `drive attach` take one option, `--wait-limit SECONDS`, which is the most seconds
the call waits for its grant. It is the first word after the verb, after `start` or `attach` for `drive`:
a `--wait-limit` after a `--`, or after the first word of a command, is a word of the command, and one
after the device of an attach is refused. A first word that begins with `--wait-limit=`, as
`--wait-limit=5` does, is never the command: it is a usage error that names the form to write,
`--wait-limit SECONDS`, with the number as a word of its own.
`SECONDS` is a whole number from 1 to 3600, written with the
digits 0 to 9 and nothing else, and a `--wait-limit` with no value, with any other text, or with a number
out of that range is a usage error, which exits 64 before the environment is read. Without the option the
limit is the timeout, 3600 seconds, which is the most the option allows. The option is a word of the
command line alone: no environment variable and no setting of the configuration gives it.

The wait limit takes the timeout's place. The seconds count from the first attempt of the call, and are
read after each attempt that failed, so a call that waits again, as a `drive attach` does when a lease
takes the simulator between two waits, waits for what is left of its limit. The limit counts the call's
time from its first attempt, including any time spent between waits, such as the boot of an attach that
finds its simulator held again: a wait that begins with the limit used up gives up at its first failed
attempt. The line of a repeat, `sim-lock: still waiting after {waited}s: {reason}`, says the seconds
counted at its attempt, from the first attempt of the call, in a second wait as in the first; its marks
are those of `LOCK-PROTOCOL.md` section 5.1, taken from the first attempt of each wait. The wait gives up after the
first failed attempt at which the seconds counted have reached the limit, so a limit that is not a
multiple of the poll period ends the wait at the next poll after it. A call that gives up prints the line
of giving up, `sim-lock: gave up after {waited}s: {reason}`, where `{waited}` is the seconds counted at that
attempt. Its ticket is let go and so is dead (see "The queue"), it runs nothing, and it exits with the code
of "Exit codes" for a wait that reached the timeout, or for an attach that gave up (see "Attaching a
device"). A call that gives up keeps the place of its ticket for a call that is run again to take (see
"A kept place"). An attempt that takes a slot, or clears a ticket that needs none, is a grant whatever the seconds
counted are, and the call goes on. The wait limit bounds the wait and nothing after it: a command that has
been granted its slot runs to the run limit, and the boot of an attach to its own limit.

The options of `configure` are the configuration's settings, each written with `--` and with `-` for
`_`. The text `configure` prints, the text `status` prints without `--json`, and the lines that
`sweep`, and the sweep that `drive end` runs, print on stderr for what they left undone, are for a
reader and no part of this contract; the sweep log and the deletion log are the record of the last.

## The environment

The dispatcher alone reads the environment. A variable set to nothing counts as unset, and a
variable not named here is not read.

| Variable | What the client does with it |
|---|---|
| `CLAUDE_SIMULATORS_STATE_ROOT` | names the state root; a relative path is made absolute from the working directory |
| `HOME` | locates the default state root, which is `Library/Application Support/claude-simulators` in it, made absolute as the setting's path is; when `HOME` is unset the account's home directory stands in |
| `PWD` | names the working directory the slot's owner record shows, as `sim-lock.sh` records its shell's `$PWD`, when it is an absolute path to the directory the client is in; any other value is not believed, and the record shows the directory the client is in |
| `CLAUDE_CODE_SESSION_ID` | names the session a run belongs to, which the queue's order reads; when it is unset the session is the client's parent process, so the runs one parent starts are one session |
| `SIM_LOCK_FILE` | is the family the client was given: a state root whose family is another runs nothing and the client exits 79; `configure` ignores it |
| any other `SIM_LOCK_*` | is a setting of `sim-lock.sh` that the broker does not read, and a line on stderr names it |

## The state root

A directory with a configuration and one state directory.

| Path in the root | What it is |
|---|---|
| `config.json` | the configuration |
| `family/lock` | the lock family's path, slot 0, unless the configuration names another |
| `state` | the state directory |
| `state/last-decision.json` | the last admission decision |
| `state/tickets` | the directory of the tickets, one `<id>.json` record for each |
| `state/history.json` | the latest grants and run lengths, which the order and the estimates read |
| `state/places.json` | the places that calls which gave up kept, which the tickets of their reruns take |
| `state/sweep.lock` | the lock that the sweep that is running holds |
| `state/deletions.log` | the deletions that sweeps started, one JSON object to a line |
| `state/sweep.log` | what the sweeps, and the clients that started them, had to say, one JSON object to a line |
| `state/leases` | the directory of the leases, one `<device>.json` record for each |
| `state/lease.lock` | the lock that a lease's record is changed under |

A root with no configuration runs on the broker's own defaults, its own family included, and says
so once, before its first waiting line.

## The queue

A run waits as a ticket, and every run of the broker waits in one order. A run is of a class,
`interactive` or `batch`, and of a kind that names what it does, such as `test` or `startup`; the
verbs table gives the class and the kind that each verb makes of its command.

A ticket is a record in `state/tickets` (see "A ticket") and lives while some process holds a flock
on its file. The client holds it while it waits, and passes it on to the run's wrapper, so the ticket
lives as long as the client or the command does: a client that is killed while it waits drops its
ticket, a client that is killed after its command started keeps it until the command ends, and a
daemon the command leaves behind does not hold it. A ticket whose flock nobody holds is dead, and
is in no place of the order from the next reading of the queue.

A waiter's polls are its attempts, which start 10 seconds plus the attempt's own time apart
(`LOCK-PROTOCOL.md` section 5.6); those 10 seconds are a poll period. Every waiter reads the queue
under the gate at its own poll, and applies the order and the admission checks in the same hold of
the gate. In that hold it writes the time of the poll into its ticket's `polled` field before it
reads the queue, so a ticket is never passed over at its own poll. The ticket first in the order
alone takes the CPU sample, once the checks that come before it have passed, and writes the last
decision at each wait; a ticket behind it reads the records, probes each slot and ticket, says what
it waits for and leaves, taking no sample, no slot and no write of the last decision. The gate is
therefore held for a sample by the first ticket only, however many wait, and a waiter holds neither
the gate nor a slot while it sleeps. A ticket that is admitted takes its slot in the same hold of the
gate, and a take that finds no broker slot free, though the checks passed, is a wait with the reason
of check 1 of `LOCK-PROTOCOL.md` section 3 (check 5 there): the same process keeps waiting, and its
ticket stays first.

A ticket that waits for a slot and whose `polled` is more than 6 poll periods (60 seconds) before
the reading is passed over: its client may be stopped or hung with the flock held, and no run waits
behind a client that does not poll. A poll period does not count the attempt's own time, that of a
sample and of a wait for the gate, and the threshold is sized to leave room for it. A ticket that is
passed over is in no place of the order, as a dead ticket is, so it goes ahead of no ticket and no
estimate counts it, but it keeps its record and its flock, and it is in its place again at its own
next poll. The status lists it.

A ticket whose `device` names a device waits for the device as well as for its place, and a ticket whose
`needs_slot` is `false` waits for no slot. A device is held while a lease keeps it, to the lease's deadline
and until a sweep has carried out the end of the lease; while a ticket that has its slot and names the
device is starting it; and from its deadline, until a sweep has shut the device down, by a release record
(see "Leases"). A release record whose deadline has not come holds nothing, since the next attach takes it
over. A ticket that waits for a device that is held is in no place of the order, as one that is passed over
is: it waits for the holder alone, so no check of a slot, of the settle time or of the CPU is made for it,
whatever the slots are, and every other ticket is placed, estimated and admitted as if it were not there.
It keeps what its arrival gives it, so it is in the order again at its first poll after its device is free,
where its class, its project and its session put it. A ticket that needs no slot is in no place of the order
either, and is cleared at its first poll with its device free, whatever the slots, the settle time and the
CPU are: it takes no slot, and no grant, history, last start or owner record is written for it. The status
lists the tickets that are in no place after those that are, the oldest first.

Runs of `sim-lock.sh` are not in the queue. They share the slots through the flocks and the gate,
and take any slot that is free when their attempt reaches the gate, as often as a broker waiter
polls, so neither side takes the freed slots systematically.

### The order

The order is the order the grants will come in, found by making them one at a time. The next grant
goes to the first of these that applies:

1. a batch ticket that has aged, the one that arrived first;
2. an interactive ticket, before a batch ticket;
3. within a class, the ticket whose project was granted a slot the least recently, a project that
   was never granted one counting as granted before all the others;
4. then the ticket whose session was granted a slot the least recently, counted in the same way;
5. then the ticket that arrived first, and when two arrived in the same second, the one whose
   identifier sorts first.

A grant counts for its project and its session as the latest, whichever class it was made to, so a
project with three tickets takes its second turn after the other projects have had theirs.

A batch ticket has aged when it has waited 600 seconds since it arrived and an interactive ticket
that arrived after it has been granted a slot. An aged ticket goes ahead of every ticket
that has not aged, the oldest first, so a stream of interactive tickets cannot keep a batch ticket
from its turn. A batch ticket that no interactive ticket went ahead of does not age.

### A kept place

A run that its caller runs again at each wait limit makes a new ticket each time, and a ticket arrives
when it is made, so the run starts again at each limit: it would age only if one wait lasted as long as
aging takes, and it would lose the place in the order that the arrival of its first ticket gave it. A
call that gives up therefore keeps the place of its ticket, and the ticket of a call that is run again
takes it.

A call keeps the place of its ticket when it prints the line of giving up (see "Verbs"), whether its wait
limit, the timeout or the bound of an attach ended the wait, and in no other case: a ticket that is
granted a slot or cleared keeps none, and neither does one whose client is ended by a signal or by an
error. A place has the session, the project, the class and the kind of the ticket, its `arrived` and an
`until`, which is 120 seconds after the second the place is kept, which the call reads once it holds
the gate. A place is live before its `until` and is not live at it or after it.

A ticket that is made while a live place has its session, project, class and kind takes the `arrived` of
the place as its own, and the place is gone, so a place serves one ticket. A place that differs in any of
the four is not taken, and the project is one of them, so a session's runs in two projects each keep
their own. When more than one live place has the four, the ticket takes the one with the earliest
`arrived`, and the one kept first when two have the same. The ticket's `polled` is the second it was made,
as any ticket's is. The `arrived` that a ticket took is the one that the order and the history read, and
the one that the place of a call that gives up again keeps, so a run that is run again at each limit ages
and ranks as its first ticket would have. A ticket takes no `arrived` that is older than a wait can be:
it takes the later of the `arrived` of the place and the second 3600 seconds before it is made, 3600
seconds being the timeout, so a run that is run again at once, for hours, carries its first `arrived` for
the timeout and no longer.

The places are read and written under the gate, and a ticket takes its place in the same hold of the gate
that makes it. A write leaves out the places that are not live, and a place that is not live is taken by
no ticket whether or not it has been left out. No sweep reads or removes a place, and the status lists
none. When `CLAUDE_CODE_SESSION_ID` is unset the session is the client's parent process (see "Session and
project"), so a call that is run again takes the place of one that gave up only when both calls have the
same parent process.

A place that a ticket takes is out of the file before the ticket is made, so a ticket that cannot then be
made, as when the directory of the tickets cannot be written, takes the place with it: the call exits 78,
and the call that is run again arrives when its own ticket is made.

The places only advise, and a file of them that cannot be used stops no call. A call that cannot keep the
place of its ticket, because the file cannot be read or written, prints one line (see "Lines on stderr")
after the line of giving up, and exits as it would have if it had kept it: 75, or 92 for an attach. A
ticket that cannot take a place, for the same reason, prints one line when it is made and arrives when it
is made, as it would with no place.

### Estimates

An estimate is the seconds until a slot frees for the ticket, and the broker makes it from its own
history and from nothing else. A free slot frees now. A slot that a run of the broker holds frees
when the run has lasted the median length of runs of its kind; a run that has lasted that long or
longer is late, and its slot frees now, as far as the broker can tell. Each ticket in the order, from
the first, takes the slot that frees first, a free slot before a late one, and holds it for the
median length of its kind; its estimate is the time that slot frees.

An estimate of 0 is of a slot that is free or of one whose run is late. A waiting run prints the
first as `a slot is free` and the second as `any moment now`, and the status marks the second with
`overdue`, so that no run is told a slot is free while every slot is held.

A median needs at least 3 runs of its kind in the history. A slot that a run of a kind with fewer
holds, and a slot that `sim-lock.sh` holds, free at a time the broker cannot know. A ticket has no
estimate, which the status shows as `null` and a waiting run prints as `no estimate yet`, when such a
slot could free before the slot the ticket would take, and a ticket behind one that has none has
none. No default length ships.

### Session and project

A run's session is the value of `CLAUDE_CODE_SESSION_ID`, or, when that is unset, the identifier of
the client's parent process. A run's project is the common git directory of the repository its
working directory is in, so the worktrees of one repository are one project and a submodule is a
project of its own; a working directory outside any repository is a project of its own, named by its
path with every link resolved.

## Devices

A device is a simulator or an emulator that a run's command makes. The client hands each run the
name its device must bear and a directory of its own, so that the device a killed run leaves behind
can be found afterwards from its name alone.

### The name and the scratch directory

The name a run's device bears is the prefix `claude-sim-` and the identifier of the run's ticket,
which is 12 lowercase hexadecimal digits chosen at random. The name alone ties the device to the
ticket: nothing is written when the device is made or when it ends. A device whose name has the
prefix and anything but an identifier after it is tied to no ticket.

The ticket's scratch directory is the device's name in `/tmp`. The client makes it, for the user
alone, once the ticket is admitted and before the command starts, and leaves it when the run ends.
Its path is at most 63 bytes, so that at least 40 of the 103 bytes a Unix socket path may hold are
left for the names of the files in it.

The command is started in the client's environment with these four variables set, replacing any
of the same names:

| Variable | Value |
|---|---|
| `CLAUDE_SIMULATORS_DEVICE` | the name to make the device under |
| `CLAUDE_SIMULATORS_DEVICE_PREFIX` | the prefix, `claude-sim-` |
| `CLAUDE_SIMULATORS_TICKET` | the ticket's identifier |
| `CLAUDE_SIMULATORS_SCRATCH` | the ticket's scratch directory |

### Leases

A lease keeps a device until its deadline, whether the device's ticket is alive or not. Its record is
one file in `state/leases`, named by the device (see "A lease").

A lease is live while the time is before its deadline, and is not live at its deadline or after it. A
lease that is not live is never made live again: a client that would move the deadline of one finds
it reclaimed, whether or not a sweep has yet carried out its end.

A record is changed with the flock on `state/lease.lock` held, and the time that the change compares
with the deadline is read once the lock is held, so a change that finds a lease live is made before
any later change finds it not. A change waits for the lock for up to 10 seconds, and one that cannot
take it fails and names the lock. A record is replaced whole, so a reader that takes no lock reads
the old record or the new one. A device is given one lease: a record that is there, live or not,
readable or not, is refused a second one, and no change touches a record that cannot be read as a
lease.

`drive start` makes a lease. Once its command has exited 0, and before the client lets the run's
ticket go, it writes the lease of the run's device: the lease's `ticket`, `session`, `cwd` and
`command` are the ticket's, its `disposition` is `delete`, and its deadline is the lease cap, the
setting `lease_cap_seconds`, from the time the client makes it. The device so has an owner at every
moment: the ticket's flock until the lease is there, and the lease after. A command that exits with
any other status leaves no lease, and its device is the device of a dead ticket. A lease holds no
slot, so the run's slot is free again once its command has ended.

`drive start` is refused on a state root whose configuration is missing or does not name
`lease_cap_seconds`, and makes no lease there (see "Version"). A `drive attach` is refused there in
the same way, before it waits for anything.

`drive renew` moves the deadline of a live lease to the lease cap from now. `drive end` makes a live
lease due, by setting its deadline to now, and runs a sweep, which deletes the lease's device and
clears the lease; it exits 0 when the lease's record is gone afterwards, whichever sweep removed it.
A lease that `drive end` made due and that is still there stays due like any lease that is not live,
so no renewal revives it and the next sweep carries out its end. Neither verb waits for a slot. Each
refuses a lease that is not live, whether or not a sweep has cleared its record, and a name that no
lease was made for, in the same way: with a line on stderr and the code of "Exit codes" for a lease
that is not live. Neither is refused for a configuration that does not name the lease cap.

A lease whose `disposition` is `shutdown` keeps a device that is not the broker's to delete: one that
existed before the lease did, which bears no prefix, and which is shut down and never deleted. When
such a lease is not live it is not cleared but released, with the flock on `state/lease.lock` held, if
it is still the record that was read, into a release record. A release record is a lease of the same
device that no session holds: its `ticket`, `session` and `cwd` are empty strings, its `command` is an
empty list, its `disposition` is `shutdown`, and its deadline is 1800 seconds from the time the lock
is held. A lease of this disposition has a field that a lease of the other has not, `booted_at`: it is
an empty string while a session holds the lease, and in a release record it is the time the listing
gave for the device's last boot when the record was made (see "The sweep"). While a release record is
live the device is left as it is, and a client that makes a lease of that device
takes the record over, with the lock held, replacing it whole; the device needs no start.
A release record that is not live is not taken over, however little time has passed since its
deadline: from the deadline on only a sweep acts on it, so that a take-over and a shutdown never meet.
A lease that a session holds is not taken over either, live or not: it stands in the way until it has
been released. A release record is no lease to renew or to end: a `drive renew` or a `drive end` of its
device finds no live lease. A lease of this disposition whose device is gone is cleared, as any lease
that is not live is (see "The sweep"). `drive attach` makes such a lease (see "Attaching a device").

### Attaching a device

`drive attach DEVICE` leases a simulator that exists already and is somebody's to keep, such as one
that is signed in to an account. Its lease is one whose disposition is `shutdown` (see "Leases"), so
the broker shuts the simulator down some time after the lease has ended, and never deletes it.

`DEVICE` is the identifier of a simulator, in any letter case, or its name. The attach reads the
listing that a sweep reads (see "The sweep"), and takes the simulator that has the identifier, or else
the one that bears the name. It refuses a simulator whose name has the prefix `claude-sim-`, which is
one the broker made and a sweep deletes; a name that two simulators bear, which it asks to be given as
an identifier; a `DEVICE` that is neither the identifier nor the name of a simulator; and a listing
that does not come. A refusal leases nothing, exits with the code of "Exit codes" for an attach that is
refused, and prints one line on stderr, `sim-lock: ` and one of these texts. The first look at the
simulator is made before the attach makes a ticket or starts a sweep.

| When | Text |
|---|---|
| the simulator bears the prefix | `the simulator {name} ({identifier}) bears the prefix {prefix}: it is one the broker made, which a sweep deletes, and is not attached` |
| two simulators bear the name | `{count} simulators are named {name}: attach one by its identifier, one of {identifiers}` |
| no simulator has the identifier or the name | `no simulator has the identifier or the name {argument}` |
| the simulators cannot be listed | `the simulators cannot be listed: {reason}` |
| no tool lists simulators | `no tool lists simulators` |

In these texts `{name}` and `{identifier}` are a simulator's name and identifier as the listing gives
them, `{prefix}` is the prefix, `{identifiers}` are the identifiers of the simulators that bear the
name, in the order of the listing and joined by `, `, `{count}` is their number, `{argument}` is
`DEVICE` as it was given, and `{reason}` is what the failed listing said.

An attach waits as an interactive run of kind `startup`, in a ticket whose `device` is the simulator's
identifier as the listing gives it and whose command is `xcrun simctl bootstatus {identifier} -b`,
which boots a simulator that is not booted and returns once it is. The ticket's `needs_slot` is
`false` when the listing shows the simulator `Booted`, and `true` when it shows it in any other state.

A simulator that is booted is waited for as a ticket that needs no slot waits (see "The queue"): for
its holder alone, taking no slot and no CPU sample. Once nobody holds it the attach lists the
simulators again, and a simulator that is no longer booted, because a sweep has shut it down
meanwhile, is waited for again as one that is not.

A simulator that is not booted is waited for as any interactive run is, for its holder and then for a
slot. Once the ticket is admitted its command runs under the slot and the wrapper, as a `drive
start`'s does, for no longer than 120 seconds. When the command exits 0 the attach makes its lease with
the slot and the ticket still held, so that the simulator has an owner at every moment, as a drive's
device has. A boot that exits with another status leaves no lease, and its status is the attach's. A
boot that runs over its limit is killed, and the wrapper says so with the line of "Lines on stderr"
for the boot of an attach, which does not tell its reader to delete the simulator. A client that is
killed while the boot runs leaves the slot and the ticket held until the boot has ended, as for any
run, and makes no lease: the simulator that the boot leaves booted has none, stays booted, and is
shut down by no sweep, since a sweep shuts down only the device of a release record.

Once nobody holds the simulator and it is booted, the attach makes its lease by taking the simulator
over, with the lease lock held. The lease's `device` is the simulator's identifier, its `ticket`,
`session`, `cwd` and `command` are the ticket's, its `disposition` is `shutdown`, and its deadline is
the lease cap from the time the attach makes it. A release record that is live is replaced whole, and
the simulator needs no boot for it. A lease that a session holds, and a release record that has
reached its deadline, are in the way (see "Leases"): the attach then waits for the simulator again, in
a ticket of its own, as it did at first.

The wait for a lease is bounded, so that a holder that renews for ever cannot hold an attach for ever.
The bound is one sweep, 60 seconds, after the lease's deadline as it was when the attach first found
the simulator held, or after the time the attach found the lease past its deadline, and the renewals
that come later move it nowhere. A simulator that a ticket is booting has no deadline: its attach
waits as long as a run waits for a slot, until the timeout of 3600 seconds. An attach that waits for a
lease that is past its deadline starts a sweep at each of its attempts after the first (see "The
sweep"), which carries out the end of the lease. When the bound is reached with the simulator still
held the attach leases nothing, and exits with the code of "Exit codes" for an attach that gave up,
after the line of giving up that a run's wait prints, whose reason is the one the last attempt waited
with (see "Reasons"): for a lease that is live it names the session that holds the simulator and the
deadline its lease runs to. A wait that reaches the timeout for a slot, with the simulator free,
exits with the code of the timeout, as a run's does.

An attach that has a wait limit (see "Verbs") counts it from its first attempt over all its waits, and
its wait ends at the first of the limit and the bound, when it has one. When the limit ends the wait the
attach leases nothing and prints the line of giving up, and it exits with the code of "Exit codes" for an
attach that gave up when the simulator was held at its last attempt, and with the code of the timeout
when it was not. The boot of a simulator that is not booted runs under its own limit, whatever the wait
limit is.

When the lease is made the attach prints the lines of "Lines on stdout" and exits 0. `drive renew`
moves the deadline of its lease as it moves any lease's. `drive end` makes the lease due, and the sweep
that it runs releases the lease into a release record (see "The sweep"): the simulator stays booted and
listed for as long as the record is live, and an attach of it in that time takes the record over with
no boot. Once the record is not live the next sweep shuts the simulator down, clears the record and
deletes nothing, unless the simulator was booted again since (see "The sweep").
A lease that is not live is released in the same way whichever of a `drive end` and a sweep carries
out its end. A simulator that no one has attached is left as it was found: no sweep shuts
it down or deletes it.

### The sweep

A sweep deletes the devices that runs left behind, and retires a run's ticket once its devices are
gone. A `run` or a `drive start` starts one after its first attempt to take a slot has ended and what
the attempt printed is out, and `status` and `drive renew` start one after their output. A
`drive renew` or a `drive end` that finds no live lease starts one after its line on stderr. A
`drive attach` starts one after its first attempt, whether or not the attempt takes a slot, and
another after each later attempt that finds the lease it waits for past its deadline (see
"Attaching a device"). The
`sweep` verb runs one and returns when it has, and so does `drive end`, which starts none after it. A
sweep that a client starts is a process of its own, in a session of its own, which the client does not
wait for and which holds none of the client's streams, slots or tickets, so it delays no ticket's
line, no slot and no command. A sweep never fails a command: what goes wrong in one is logged and
ends it, and the status of a command is the command's own. A sweep also ends the leases of attached
devices: it releases them, and shuts down the device of a release record once its deadline has
passed, unless the device has been booted again since, and it deletes no such device.

One sweep runs at a time in a state root: it holds the flock on `state/sweep.lock`. A sweep that a
client starts tries the lock once, and ends at once when another sweep holds it. The `sweep` verb
waits for the lock for up to 60 seconds, and the sweep that `drive end` runs waits in the same way.

A sweep deletes a device only when its name is the prefix and the identifier of a ticket whose record
is in this state root and whose flock nobody holds, and no lease that is live names it. It never
deletes a device whose name lacks the prefix, and never one that a lease whose disposition is
`shutdown` names, whatever it is called. It leaves the device of a ticket that is alive; the
device of a lease that is live; a device whose name has the prefix and anything but an identifier
after it; the device of a ticket with no record in this state root, which is another root's; and the
device of a ticket whose record cannot be read, which counts as alive and is logged. A device whose
lease's record cannot be read is left and logged in the same way. It reads the records, under the
gate, and then the leases, before it lists the devices, and it calls no tool while it holds the gate,
so a ticket that was alive when the records were read keeps its record, its devices and its scratch
directory whatever has happened since.

A device whose lease is not live is deleted once its ticket is dead, as the device of a dead ticket
is, and the deletion log gives the reason `lease past its deadline`, or `drive end` for the lease
that the end of its drive made due when the sweep that the end runs is the one that deletes the
device. A sweep that gets to the device first, once the end has made the lease due, gives the reason
`lease past its deadline` all the same. The sweep reads the time after it has read the leases, and
before it deletes the device of a lease it reads the lease's record again, with the lease lock held:
when that is not the record it read, it leaves the device and the lease, says so in the sweep log,
and counts the deletion among those that did not happen.

The end of a lease whose disposition is `shutdown` is no deletion. When such a lease is not live and
its device is in the listing, whatever state the device is in, the sweep releases the lease: it reads
the lease's record again, with the lease lock held, and when that is still the record it read, it
replaces it by a release record, which keeps the device as it is, and the device's boot time (see
below). When that is not the record it
read, it leaves the lease, says so in the sweep log, and counts the release among the records it did
not remove.

A release record that is not live has its device shut down when the listing shows the device
`Booted` and gives the boot time that the record kept. Before the sweep shuts the device down
it reads the record again, with the lease lock held, and when that is not the record it read, it
leaves the device and the record, says so in the sweep log,
and counts the shutdown among the deletions that did not happen. A shutdown that fails or times out
leaves the device booted and the record in place, and the next sweep tries it again. A device that
the listing shows in a state other than `Booted` and `Shutdown`, as one that is starting or stopping
is, is left with its record for the next sweep. A sweep shuts down no device but one that a release
record that is not live names: not a booted device that no lease names, and not one whose lease a
session holds or whose release record is live.

The boot time of a simulator is the text of `lastBootedAt` in its entry of the listing or, when the
entry has no such text, of `lastUsedAt`, as the listing wrote it. Two boot times are the same when
their texts are the same, and a sweep reads none as a time. A simulator whose entry has neither as a
text has no boot time, and no boot time is the same as another, a missing one included.

A device that the listing shows `Booted`, whose release record is not live, is left booted when its
boot time is not the one the record kept, and when it has none or the record kept none: it was booted
again after the record was made, or a sweep cannot tell that it was not, and it is not the sweep's to
shut down. The sweep says so in the sweep log and clears the record, with the lease lock held, if it
is still the record it read.

The boot time guards against shutting down a device that someone booted again, and has limits. A boot
that someone makes after the deadline of an attach's lease and before the sweep that releases the
lease is the boot that the release record keeps: the device is shut down once the record is not live.
A boot in the seconds between a sweep's listing and its call of the shutdown is not seen, and the
device is shut down. A boot time that changes while the device stays booted, from its use and not
from a boot, is the same as a boot to the sweep: it leaves the device booted and clears the record, so
that the guard errs toward leaving a device booted.

The devices come from two tools, which the sweep finds by name on the client's `PATH`.
`xcrun simctl list devices --json` lists the simulators, and `ps -axww -o pid=,lstart=,command=`
lists the processes, among them the emulators. An emulator is a process whose command
starts with a program named `emulator`, or with a program whose name starts with `qemu-system-`,
by any path that has no space in it, and has `-avd` and then the device's name among its
arguments. The table shows a command's path and its arguments alike, joined by spaces, so a
program whose path has a space in it is not found. A simulator is deleted by `xcrun simctl delete`
with the identifier its listing gave it, and an emulator by TERM to its process, and KILL if it
stays, each sent once its process has been read again by its identifier, just before the signal,
and has the start time and the name it was listed with. A read that fails sends no signal and
fails the deletion. An emulator whose process has ended, though its parent has not yet collected
it, counts as stopped. A listing gives the state each simulator is in, of which the sweep reads
`Booted` and `Shutdown` only. A simulator that a release record names is shut down by
`xcrun simctl shutdown` with the identifier its listing gave it and no other target, though the tool
also takes `all` and `booted`; an emulator is never shut down. A call of a tool that outlasts its time
is killed with its process group and reaped: a listing after 10 seconds, a deletion after 60 seconds
and a shutdown after 60 seconds.

A tool that is not there, a listing that fails and a listing that times out each end the sweep before
it deletes, shuts down or releases anything, and the sweep log says why: a listing that failed is never
read as no devices. A deletion that fails or times out leaves the device listed and the records of its
ticket and of its lease in place, and the next sweep tries it again.

When a sweep has deleted a device or shut one down it lists again.
A lease that is not live and whose device is not in the latest listing is cleared first:
its record is removed with the lease lock held, if it is still the record the sweep read. A release
record that is not live is cleared in the same way when the latest listing shows its device
`Shutdown`. A dead ticket none of whose devices is in the latest listing is then
retired, unless a lease that is live or one that cannot be read names it: its scratch directory is
removed, and then its record, under the gate, if its flock is still free. A scratch directory that
is not under `/tmp` is never removed. A directory under `/tmp` that cannot be removed keeps its
ticket's record. A record that cannot be read is never retired or cleared. Each deletion and each
shutdown is logged in `state/deletions.log`, and what else a sweep or the start of one has to say in
`state/sweep.log` (see "Records").

The `sweep` verb exits 0 when every step finished. "Exit codes" gives its codes for the steps that
did not finish, and for a sweep that did not run.

## Exit codes

A client command exits with one of these. A command that itself exits with one of the codes below
leaves the run with that status, so the status alone does not show that the broker produced it: the
broker's own line on stderr does.

| Exit | When |
|---|---|
| 64 | the command line is not one the client takes |
| 75 | the wait reached the timeout, or the wait limit of the call, and the command did not run |
| 78 | a configuration, a lock file or a record cannot be read, written or used, or a ticket's scratch directory cannot be made; or a `drive start` or a `drive attach` found a state root whose configuration does not name the lease cap, and nothing was run |
| 79 | the family the client was given is not the state root's family, and nothing was run |
| 81 to 87 | the `sweep` verb ran a sweep, and some of its steps did not finish: 80 plus 1 when a listing failed or timed out, plus 2 when a deletion or a shutdown it meant to make did not happen, and plus 4 when a record or a scratch directory it meant to remove, or a lease it meant to release, is still there; a sweep that stopped at its first listing, or could not go on at all, finished none of them and exits 87 |
| 88 | the `sweep` verb ran no sweep, because another sweep held the sweep lock for the whole wait |
| 89 | `drive renew` or `drive end` found no live lease of the name it was given: the lease's deadline has passed, whether or not a sweep has cleared its record, or no lease was made for the name |
| 90 | `drive end` made its lease due and the lease's record is still there after its sweep, unless the record has become a release record: no sweep took the sweep lock in 60 seconds, or one ran and did not end the device |
| 91 | `drive attach` refused its simulator and leased nothing: the simulator bears the prefix, two simulators bear its name, no simulator has its identifier or its name, or the simulators cannot be listed |
| 92 | `drive attach` gave up waiting for a simulator that stayed held, one sweep (60 seconds) after the deadline of the lease that held it when the attach first found it held, or at the timeout of the wait for a simulator that a ticket was booting, or at the wait limit of the call when that came first, and leased nothing |
| 124 | the command ran over the run limit and was killed |
| 126 | starting the command failed with an operating-system error other than a missing file, such as permission denied |
| 127 | starting the command failed because a file is missing: the command is not found, or the interpreter named on its first line is not |
| 128+N | signal N killed the command |
| the command's own status | in every other case |

The wrapper is the process the client starts to run and watch the command. A wrapper that cannot be
started is a refusal: the client exits 126 and says so. One that starts and then fails inside, as an
import error makes it, ends with Python's traceback on stderr and status 1, or 120 when stderr
cannot be written either. A command may exit with any status, so the table has no row for this, and
the traceback is what shows it.

## Records

### The configuration, `config.json`

One JSON object. `configure` writes every setting; a file that leaves one out takes its default.
A setting that is not listed, or a value out of its range, makes the loader refuse the file, and a
client that meets such a file exits 78 naming it.

| Setting | What it is | Default | Range |
|---|---|---|---|
| `family` | the lock family's path | `family/lock` in the root | an absolute path with no NUL byte, no `..` component, no character that has no valid bytes in the file system's encoding (every lone surrogate is one), and not itself a symbolic link (a directory in it may be one); a `..` after a directory that is not there yet names another directory once `configure` has made it, and opening a link that dangles makes the file it points to; a shared family whose directory is not there, `<lock>.gate/lock` of the default lock at 3 for one, is accepted, and the verify step of `configure` then fails with the configuration written, as it does for any shared family |
| `shared` | whether `sim-lock.sh` uses the family too | `false` | `true` or `false`, and `true` for a family in `sim-lock.sh`'s default lock's family: one whose canonical path, letter case aside, begins with the default lock's, or that is the same file as the lock (`LOCK-PROTOCOL.md` section 4) |
| `max_runs` | on a shared family, the MAX_RUNS that the script's callers use | 3 | a positive whole number, and 3 on a shared family in `sim-lock.sh`'s default lock's family (the `shared` row) |
| `slots` | the number of slots the broker takes | `max(3, cores / 4)`, at most `max_runs` on a shared family | a positive whole number, at most `max_runs` on a shared family |
| `settle_seconds` | from the last start to a start beside another run | 90 | a whole number of at most 7 digits |
| `min_idle_percent` | the idle CPU a run needs | 50 | a whole number of at most 3 digits |
| `lease_cap_seconds` | how long a lease lasts from its start or its latest renewal | 3600 | a whole number from 60 to 86400 |

The timeout, the run limit, the repeat, the poll and the kill grace are constants, `LOCK-PROTOCOL.md`'s
defaults, and no setting; a call takes its own limit on its wait, in place of the timeout, from its command
line alone (see "Verbs").

### The last decision, `state/last-decision.json`

One JSON object, written whole under the gate and read under the gate. The waiter that is admitted
writes it, and so does the ticket that is first in the order at each wait; a ticket behind the first
reads it, to say what the first waits for, and writes nothing.

| Field | Value |
|---|---|
| `decision` | `admit` or `wait` |
| `reason` | the reason the run waits, or `the checks passed` when it was admitted |
| `slot` | the slot taken, or `null` for a wait |
| `at` | the epoch second of the decision |

### A ticket, `state/tickets/<id>.json`

One JSON object, in a file named by the ticket's identifier: 12 lowercase hexadecimal digits, chosen
at random. A ticket is made under the gate, in three steps that leave no reader a record whose flock
is not yet held: the record is written under a temporary name that begins with a dot, its flock is
taken, and only then is it renamed into place. At each poll the client writes `polled` into the same
file, under the gate, and when the ticket is granted a slot it writes `slot` and `granted` the same
way: the whole record, in place, keeping the flock. The record of a dead ticket stays where it is
until a sweep retires it, once the ticket's devices are gone (see "The sweep"), so the directory
holds one record for each run that has not been retired.

| Field | Value |
|---|---|
| `id` | the identifier, which is the file's name without its `.json` |
| `class` | `interactive` or `batch` |
| `kind` | the kind of the run, which its estimate is made by |
| `session` | the session the run belongs to |
| `project` | the project the run belongs to |
| `cwd` | the working directory of the run |
| `command` | the command line, a list of strings |
| `device` | the device the run targets, which the ticket waits for to be free (see "The queue"), or `null` for a run with none |
| `needs_slot` | `true` for a ticket that waits for a slot, `false` for one that waits for none |
| `arrived` | the epoch second the ticket was made, or the `arrived` of the place it took (see "A kept place") |
| `polled` | the epoch second of the latest poll of the ticket's client, which is the second the ticket was made until its first poll |
| `slot` | the slot the ticket was granted, or `null` while it waits |
| `granted` | the epoch second of the grant, or `null` while it waits |

A record that cannot be read as a ticket is not one the order can place: it is not JSON, or it lacks
a field or has one more, or a field is of the wrong form, or its `id` is not its file's name. It is
in no place of the order, so its maker waits behind every ticket that can be read and no ticket waits
for it. The status lists it, with the reason and whether its flock is held.

### The history, `state/history.json`

One JSON object, written whole under the gate, by the client that is granted a slot and by the
client whose command has ended, and read under the gate. The order and the estimates read it, and a
run does without it: a record that is not JSON, or not of this form, is read as an empty history,
and the next write replaces it whole. The status lists it among the unreadable records. A history
that cannot be opened or read at all, as a directory in its place cannot be, makes the client that
meets it exit 78, naming the file.

| Field | Value |
|---|---|
| `grants` | the latest 200 grants, oldest first, each an object of `at` (the epoch second of the grant), `class`, `project`, `session` and `arrived` (the arrival of its ticket) |
| `runs` | an object from each kind to the lengths in whole seconds of its latest 20 runs, oldest first |

A length is the seconds from the grant to the end of the command. The client records it when its
command ends, so a run whose client is gone leaves none, and a client that cannot record one says so
(see "Lines on stderr") and leaves the command's status as the run's.

### The places, `state/places.json`

One JSON object, written whole under the gate by the client that keeps a place and by the one that takes
it, and read under the gate by every client that makes a ticket (see "A kept place"). A file that is not
JSON, or not of this form, is read as no places, and the next write replaces it whole. A file that cannot
be read or written at all, as a directory in its place cannot be, stops no client: the client that meets
it says so in a line that names the file (see "Lines on stderr") and goes on, as "A kept place" says.

| Field | Value |
|---|---|
| `places` | the places kept, in the order they were kept, each an object of `session`, `project`, `class`, `kind`, `arrived` (the arrival of the ticket whose call gave up) and `until` (the epoch second the place is kept to) |

### The deletion log, `state/deletions.log`

A file of JSON objects, one to a line, in the order they were written, of which the latest 1000 lines
are kept. A sweep adds a line for each deletion and each shutdown it starts, whether it ends well or
not.

| Field | Value |
|---|---|
| `at` | the epoch second the sweep started the deletion or the shutdown |
| `action` | `delete` or `shutdown` |
| `result` | `deleted`, `failed`, `timed out` or `shut down` |
| `tool` | `simctl` for a simulator, `emulator` for an emulator |
| `device` | the device's name |
| `reason` | why the sweep deleted the device or shut it down: a reason of the next table |
| `detail` | what the tool said, for a deletion or a shutdown that did not end well, and `null` for one that did |

A line of the action `delete` has the result `deleted`, `failed` or `timed out`. A line of the action
`shutdown` has the result `shut down`, `failed` or `timed out`, and the tool `simctl`.

| Reason | When |
|---|---|
| `dead ticket` | the device's ticket was dead when the sweep read the records, and no lease named the device |
| `lease past its deadline` | the device's ticket was dead, and its lease was not live when the sweep read the time |
| `drive end` | as the last, and the lease is the one that the end of its drive made due, and the sweep is the one that the end ran |
| `release past its deadline` | the device was listed `Booted`, and the release record that kept it was not live when the sweep read the time |
| `retry` | the latest line of the log of the same action for the device says `failed` or `timed out`, whatever reason it gives; a retry gives this reason in place of the one the device had |

The reasons `dead ticket`, `lease past its deadline` and `drive end` are those of a line of the action
`delete`, and `release past its deadline` is that of a line of the action `shutdown`. `retry` is the
reason of a line of either action.

For example, with a simulator deleted at once, an emulator whose first deletion timed out and whose
second one ended well, a simulator whose lease passed its deadline, an emulator whose drive ended, a
device shut down once its release record had passed its deadline, and a device whose first shutdown
timed out and whose second ended well:

```json
{"at": 1795716004, "action": "delete", "result": "deleted", "tool": "simctl", "device": "claude-sim-3f9a0c5d7e21", "reason": "dead ticket", "detail": null}
{"at": 1795716004, "action": "delete", "result": "timed out", "tool": "emulator", "device": "claude-sim-b81c4e6a09d3", "reason": "dead ticket", "detail": "timed out after 60s"}
{"at": 1795716131, "action": "delete", "result": "deleted", "tool": "emulator", "device": "claude-sim-b81c4e6a09d3", "reason": "retry", "detail": null}
{"at": 1795719601, "action": "delete", "result": "deleted", "tool": "simctl", "device": "claude-sim-9d41c7a2e0b5", "reason": "lease past its deadline", "detail": null}
{"at": 1795719700, "action": "delete", "result": "deleted", "tool": "emulator", "device": "claude-sim-0a1b2c3d4e5f", "reason": "drive end", "detail": null}
{"at": 1795721401, "action": "shutdown", "result": "shut down", "tool": "simctl", "device": "my-device", "reason": "release past its deadline", "detail": null}
{"at": 1795721402, "action": "shutdown", "result": "timed out", "tool": "simctl", "device": "my-other-device", "reason": "release past its deadline", "detail": "timed out after 60s"}
{"at": 1795721533, "action": "shutdown", "result": "shut down", "tool": "simctl", "device": "my-other-device", "reason": "retry", "detail": null}
```

### The sweep log, `state/sweep.log`

A file of JSON objects, one to a line, in the order they were written, of which the latest 200 lines
are kept. A client adds a line when it starts a sweep, and a sweep adds one for each thing it has to
say.

| Field | Value |
|---|---|
| `at` | the epoch second of the line |
| `event` | what the line is about: an event of the next table |
| `detail` | for `sweep started`, `pid=` and the process id of the sweep the client started; for any other event, a sentence for a reader |

| Event | When |
|---|---|
| `sweep started` | a client started a sweep, in a process of its own |
| `listing failed` | a tool was not there, or its listing failed or timed out, so the sweep went no further; or the listing after the deletions and the shutdowns did, so no record was removed |
| `record unreadable` | a device was left alone because the record of its ticket, or of its lease, cannot be read |
| `lease changed` | a device was left alone because its lease was not the record the sweep read when it came to delete the device or to shut it down |
| `device left booted` | a simulator whose release record is not live was left booted, and the record cleared, because its boot time is not the one the record kept, or it has none, or the record kept none |
| `scratch directory not removed` | a scratch directory under `/tmp` could not be removed, so its record stays |
| `record not removed` | a record, a ticket's or a lease's, could not be removed, or a lease could not be released, or its ticket turned out to be alive |
| `sweep failed` | the sweep could not go on: its lock or the records could not be used |

For example, with a sweep that a client started, one that found no listing, one that left a
device whose lease had changed, and one that left a simulator booted that someone had booted again:

```json
{"at": 1795716002, "event": "sweep started", "detail": "pid=41377"}
{"at": 1795716003, "event": "listing failed", "detail": "simctl: timed out after 10s; nothing is deleted"}
{"at": 1795719601, "event": "lease changed", "detail": "claude-sim-9d41c7a2e0b5 is left alone: its lease changed after the sweep read it"}
{"at": 1795721405, "event": "device left booted", "detail": "my-device is left booted: its boot time is 2026-11-26T19:12:09Z and its release record kept 2026-11-26T17:41:07Z"}
```

### A lease, `state/leases/<device>.json`

One JSON object, in a file named by the device and `.json`, made and changed whole under
`state/lease.lock` (see "Leases").

| Field | Value |
|---|---|
| `device` | the device the lease keeps, which is the file's name without its `.json`: the device's name for a lease whose disposition is `delete`, and the identifier the simulator tool lists the device by for one whose disposition is `shutdown` |
| `ticket` | the identifier of the ticket of the run that made the lease, and an empty string for a release record |
| `session` | the session the lease belongs to, and an empty string for a release record |
| `cwd` | the working directory of the client that made the lease, and an empty string for a release record |
| `command` | the command line of the run that made the lease, a list of strings, and an empty list for a release record |
| `deadline` | the epoch second the lease runs to: it is live until then, and not at it |
| `disposition` | what the sweep does with the device once the lease is not live: `delete` or `shutdown` |
| `booted_at` | only for a lease whose `disposition` is `shutdown`: an empty string while a session holds the lease, and for a release record the boot time the listing gave for the device when the lease was released, as the listing wrote it, or an empty string when it gave none |

A record that cannot be read as a lease is not one the sweep acts on: it is not JSON, or it lacks a
field its disposition has or has one more, or a field is of the wrong form, or its `disposition` is
none of the two, or its `device` is not its file's name.

For example, with a lease on the device of a run's ticket, the lease of a device that existed
already, and the release record that lease becomes (the device's identifiers are illustrative):

```json
{"device": "claude-sim-9d41c7a2e0b5", "ticket": "9d41c7a2e0b5", "session": "6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f", "cwd": "/work/app", "command": ["xcrun", "simctl", "create"], "deadline": 1795719600, "disposition": "delete"}
{"device": "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64", "ticket": "b81c4e6a09d3", "session": "6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f", "cwd": "/work/app", "command": ["xcrun", "simctl", "bootstatus", "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64", "-b"], "deadline": 1795719600, "disposition": "shutdown", "booted_at": ""}
{"device": "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64", "ticket": "", "session": "", "cwd": "", "command": [], "deadline": 1795721400, "disposition": "shutdown", "booted_at": "2026-11-26T17:41:07Z"}
```

### The status object, `status --json`

One JSON object, indented, and a line end after it. The slots, the tickets, the history and the last
decision are read together, under one hold of the gate. The load is a sample the verb takes itself
before that, outside the gate, as a sample takes a second and only the first waiter's may hold the
gate for one. The leases are read after the gate is let go, and take no lock (see "Leases"). The verb
decides nothing and writes nothing, so it changes no ticket's place and no lease.

| Field | Value |
|---|---|
| `state_root` | the state root's path |
| `family` | the lock family's path |
| `now` | the epoch second of the reading, which the times of the tickets, the slots and the leases are read against |
| `load` | an object of `cpu_idle_percent` and `memory_free_percent`, each a percent, or `null` when it could not be measured |
| `slots` | every slot of the family's window, in order, each an object of the fields of a slot |
| `queue` | every ticket that waits, in the order of the queue, then the tickets that are in no place of it, the oldest first, each an object of the fields of a queued ticket |
| `leases` | every lease in the leases directory, in the order of the devices' names, each an object of the fields of a lease |
| `unreadable` | every record in the tickets directory that cannot be read as a ticket, the history when it cannot be read as one, and every record in the leases directory that cannot be read as a lease, in that order, each an object of the fields of an unreadable record |
| `last_decision` | the last decision, an object of the fields of that record, or `null` when there is none |

The fields of a slot:

| Field | Value |
|---|---|
| `slot` | the slot's number, from 0 |
| `holder` | `free`, or `broker` when a ticket of the broker's holds it, or `sim-lock.sh` for any other slot that is held |
| `ticket` | the identifier of the ticket that holds the slot of a `broker` holder, and `null` for any other |
| `kind` | that ticket's kind, and `null` for any other |
| `seconds` | how long the holder has held the slot, or `null` when that is not known; for a `sim-lock.sh` holder it is read from the `started` time of the slot's owner record |
| `owner` | the slot's owner record, as `LOCK-PROTOCOL.md` section 2.3 gives it, or `null` when it has none |

The fields of a queued ticket:

| Field | Value |
|---|---|
| `id`, `class`, `kind`, `session`, `project`, `cwd`, `command`, `arrived` | the field of the same name in the ticket's record |
| `place` | the ticket's place in the order, counted from 1, or `null` for a ticket that is in no place of it: one that is passed over, one that waits for a device that is held, or one that needs no slot |
| `reason` | what the ticket waits for if the first ticket polled now with the sample of `load`: a reason of the next section |
| `estimate` | the seconds until a slot frees for the ticket, or `null` for no estimate, as for a ticket that is in no place |
| `overdue` | `true` when the estimate is 0 because the slot the ticket takes is held by a run that is late, and `false` otherwise |

The fields of a lease:

| Field | Value |
|---|---|
| `device`, `ticket`, `session`, `cwd`, `command`, `deadline`, `disposition` | the field of the same name in the lease's record |

The fields of an unreadable record:

| Field | Value |
|---|---|
| `id` | the record's identifier, which is its file's name without its `.json`, or `state/history.json` for the history, or `state/leases/{name}.json` for a record of the leases directory, where `{name}` is its file's name without its `.json` |
| `alive` | `true` when a process holds the record's flock, `false` when none does, and for the history and for a lease's record |
| `reason` | why the record cannot be read, in words for a reader |

For example, with a run of the broker and a run of `sim-lock.sh` holding two slots, one batch run
waiting for the CPU, another whose client has stopped polling, a lease that has an hour to run, a dead
record in the tickets directory that is not JSON, and a history and a record in the leases directory
that are not JSON either (the values are illustrative, and the owner records show the machine's local
time):

```json
{
  "state_root": "/srv/claude-simulators",
  "family": "/srv/claude-simulators/family/lock",
  "now": 1795716000,
  "load": {
    "cpu_idle_percent": 38,
    "memory_free_percent": 41
  },
  "slots": [
    {
      "slot": 0,
      "holder": "broker",
      "ticket": "3f9a0c5d7e21",
      "kind": "test",
      "seconds": 95,
      "owner": "pid=41231 slot=0 cwd=/work/app started=2026-11-26T17:58:25 command=xcodebuild test"
    },
    {
      "slot": 1,
      "holder": "sim-lock.sh",
      "ticket": null,
      "kind": null,
      "seconds": 310,
      "owner": "pid=41233 slot=1 cwd=/work/other started=2026-11-26T17:54:50 command=xcodebuild test"
    },
    {
      "slot": 2,
      "holder": "free",
      "ticket": null,
      "kind": null,
      "seconds": null,
      "owner": null
    }
  ],
  "queue": [
    {
      "id": "b81c4e6a09d3",
      "class": "batch",
      "kind": "test",
      "session": "6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f",
      "project": "/work/app/.git",
      "cwd": "/work/app",
      "command": ["xcodebuild", "test"],
      "arrived": 1795715950,
      "place": 1,
      "reason": "the CPU is 38% idle and a run needs 50%",
      "estimate": 0,
      "overdue": false
    },
    {
      "id": "d52e7f10a4b8",
      "class": "batch",
      "kind": "test",
      "session": "6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f",
      "project": "/work/app/.git",
      "cwd": "/work/app",
      "command": ["xcodebuild", "test"],
      "arrived": 1795715700,
      "place": null,
      "reason": "its client has not polled for 300s, so it is passed over",
      "estimate": null,
      "overdue": false
    }
  ],
  "leases": [
    {
      "device": "claude-sim-9d41c7a2e0b5",
      "ticket": "9d41c7a2e0b5",
      "session": "6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f",
      "cwd": "/work/app",
      "command": ["xcrun", "simctl", "create"],
      "deadline": 1795719600,
      "disposition": "delete"
    }
  ],
  "unreadable": [
    {
      "id": "0a1b2c3d4e5f",
      "alive": false,
      "reason": "is not JSON"
    },
    {
      "id": "state/history.json",
      "alive": false,
      "reason": "is not JSON"
    },
    {
      "id": "state/leases/claude-sim-0a1b2c3d4e5f.json",
      "alive": false,
      "reason": "is not JSON"
    }
  ],
  "last_decision": {
    "decision": "wait",
    "reason": "the CPU is 38% idle and a run needs 50%",
    "slot": null,
    "at": 1795715990
  }
}
```

## Reasons

The reasons a run waits are `LOCK-PROTOCOL.md` section 3's. The broker adds these. The first is for a
CPU sample that outlasts the machine adapter's timeout. That is not the unmeasurable case of
`LOCK-PROTOCOL.md` section 3.2: the script has no timeout and would still be waiting on `iostat`,
which overruns only on a badly loaded Mac, so a run waits with this reason whether or not it is
alone. The next two are the queue's: they come after checks 1 and 2 of that section, which every
ticket waits for alike, and before the CPU check, which only the first ticket makes. `{ahead}` is
the number of tickets before the ticket in the order, and `{reason}` is what the last decision says
the first waits for. The next two are the status's: the first is for the first ticket, and for a
ticket that needs no slot and whose device is free, and the second for a ticket that is passed over,
where `{seconds}` is the time since its client last polled. The last three are for a ticket that waits
for a device that is held (see "The queue"), in the order that a device can be held: `{session}` is the
session of the lease that keeps it, or of the ticket that is starting it, and `{deadline}` is the epoch
second the lease runs to. A ticket says the first of them that applies, before every check of a slot.

| When | Text |
|---|---|
| the CPU sample outlasted the machine adapter's timeout | `the CPU sample timed out after {seconds}s` |
| the ticket is not first in the order, and the last decision is not a wait or there is none | `{ahead} ahead in the queue` |
| the ticket is not first in the order, and the last decision is a wait | `{ahead} ahead in the queue, and the first waits: {reason}` |
| the status shows the first ticket, and the checks it makes with the sample of its own would let that ticket start; or a ticket that needs no slot and whose device is free | `its next poll decides` |
| the status shows a ticket that is passed over | `its client has not polled for {seconds}s, so it is passed over` |
| the ticket waits for a device that a lease keeps, before its deadline | `the device is held by session {session} until {deadline}` |
| the ticket waits for a device that a ticket with a slot is starting | `the device is held by session {session}, which is booting it` |
| the ticket waits for a device whose lease or release record has reached its deadline, and no sweep has carried out its end | `the lease on the device has ended, and a sweep has not carried out its end` |

## Lines on stdout

The `drive` verbs print these lines, one to a line, each once what it says is done. The command of a
`drive start` writes to the same stream, and what it wrote comes before them.

| When | Text |
|---|---|
| `drive start`, once its command has exited 0 and its lease is made | `device: {device}`, `scratch: {scratch}`, `lease: {lease}` and `deadline: {deadline}`, in this order |
| `drive attach`, once its lease is made | `device: {device}`, `name: {name}`, `lease: {lease}` and `deadline: {deadline}`, in this order |
| `drive renew`, once the deadline is moved | `deadline: {deadline}` |

`{device}` is the name of the run's device, `{scratch}` is the ticket's scratch directory, `{lease}` is
the name that `drive renew` and `drive end` take, which is the device's, and `{deadline}` is the epoch
second the lease runs to, as the lease's record gives it. A `drive start` whose command exits with
another status prints no line, nor does a `drive renew` that is refused, and a `drive end` prints none
on stdout.

For a `drive attach`, `{device}` is the simulator's identifier, as the listing gives it, `{name}` is the
simulator's name, and `{lease}` is its identifier too, which is the name that `drive renew` and
`drive end` take. What the boot command wrote comes before the lines. A `drive attach` that is refused,
that gives up, or whose boot exits with another status prints no line.

## Lines on stderr

The three waiting lines and the holders under the first are `LOCK-PROTOCOL.md` section 5.1's, with the
seconds of the last two counted as "Verbs" says for a call that has a wait limit. A
refusal prints one line, `sim-lock: ` and its reason, and exits with its code from the table above;
a usage error then prints the usage. The broker's own lines are these.

| When | Text |
|---|---|
| the environment sets `SIM_LOCK_*` variables the client ignores, before anything else the verb prints; the names are in name order | `sim-lock: ignoring {names}: the broker takes its settings from the state root's configuration, never from the environment` |
| the state root has no configuration, once, before the first waiting line | `sim-lock: no configuration at {config}; the broker's own defaults apply, with the family {family}` |
| the first failed attempt of a run, once, after the holders | `sim-lock: ticket {id}: place {place}, {estimate}` |
| a ticket in no place of the order waits at its first attempt, once, in place of the waiting line and the holders: it waits for a device, and for no slot | `sim-lock: waiting: {reason}` |
| the same ticket, once, after that line, in place of the line of its place | `sim-lock: ticket {id}: no place in the queue while the device is held` |
| the command cannot be started | `sim-lock: {command}: {reason}` |
| the command ran over the run limit | `sim-lock: command ran over the run limit of {limit}s and was killed; its simulator may still be booted, so delete it` |
| the boot of a `drive attach` ran over its limit | `sim-lock: command ran over the run limit of {limit}s and was killed; the simulator is not leased, and is left as it is` |
| the command has ended and the length of the run could not be put in the history; the status of the run is the command's | `sim-lock: the length of the run was not recorded: {reason}` |
| a ticket could not take a place (see "A kept place"), once, when it is made, before any line of its first attempt; the ticket arrives when it is made | `sim-lock: no place was taken, and the ticket arrives now: {reason}` |
| a call that gave up could not keep the place of its ticket (see "A kept place"), once, after the line of giving up; the call exits as it would have | `sim-lock: the place of the ticket was not kept: {reason}` |
| `drive renew` or `drive end` found no live lease of the name it was given | `sim-lock: the lease {lease} is not live: its deadline has passed, or none was made` |
| `drive end` made its lease due and the lease's record is still there after its sweep, after the lines of the sweep | `sim-lock: the lease {lease} is due and its device stays until the next sweep: {reason}` |
| `drive start` or `drive attach` found a state root whose configuration is missing or does not name `lease_cap_seconds`, before it waited for a slot | `sim-lock: nothing was run: {config} is missing or does not name lease_cap_seconds, so a client of version 1 may still use this state root, and its sweep would delete a leased device; run configure first` |

`{reason}` of the last line is `another sweep held the sweep lock for {seconds}s` when no sweep took the
lock, where `{seconds}` is the time `drive end` waited for it, and `the sweep did not end it` when a
sweep ran. `{reason}` of the two lines about the places names the file and says what the system said of
it.

`{estimate}` is `no estimate yet`, `a slot is free`, `any moment now` or `about {duration} to wait`.
`a slot is free` is for a slot that is free, and `any moment now` for a slot whose run is late (see
"Estimates"). `{duration}` is `45s` for 45 seconds, `2m05s` for 125 seconds and `1h02m` for 3720
seconds: whole seconds under a minute, minutes and seconds under an hour, and hours and minutes from
an hour on.
