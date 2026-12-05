"""What the broker publishes, in one place.

`LOCK-PROTOCOL.md` states the lock family the broker shares with pango's `sim-lock.sh`, and
`PROTOCOL.md` states the client contract. The conformance test reads both files and fails when
one of them differs from a constant here. A `{name}` in a text below stands for the value the
broker puts there, where the script's own texts write `%s` or `${name}`. The two functions at the
end put a number into the published words of a wait, beside the texts they make them from.
"""

from __future__ import annotations

from typing import Optional

# The protocol's version, which `PROTOCOL.md` states. A change to the state directory's layout, or to
# the form or the place of a record that an earlier client reads or writes, is a breaking change, and
# raises it. A record, a file or a directory that no earlier client reads or writes is an addition,
# which keeps it: JOINED_VERSION_1 below joined version 1 so. A field added to a record an earlier
# client reads, the last decision and the configuration included, is a breaking change, since that
# client refuses a field it does not list: version 2 added the configuration's KEY_LEASE_CAP. A new
# value of a field of a record an earlier client reads is one too, since that client reads the record
# as one that cannot be read: version 3 added the lease's DISPOSITION_SHUTDOWN. A field that only the
# records of that new value have, as LEASE_BOOTED_AT, is a part of the form version 3 gave them and
# adds nothing to it. An option of a command line that no record carries, WAIT_LIMIT_OPTION, changes none
# of this state, and keeps the version. A file that no earlier client reads or writes is an addition even
# when a record that an earlier client reads takes a value from it, so long as that record keeps its form
# and its place: PLACES_FILE is one, and a ticket that takes the arrival of a place has the fields of any
# ticket and an arrival that is an epoch second. JOINED_VERSION_3 below lists it.
PROTOCOL_VERSION = 3

# The exit codes of a client command. 75, 124, 126 and 127 are the script's, and
# LOCK-PROTOCOL.md section 5.5 binds them. 64 and 78 follow sysexits.h's EX_USAGE and EX_CONFIG,
# as the script's 75 follows EX_TEMPFAIL.
EXIT_USAGE = 64
EXIT_TIMEOUT = 75
EXIT_CONFIG = 78
EXIT_FAMILY_DISAGREES = 79
EXIT_RUN_LIMIT = 124
EXIT_CANNOT_EXECUTE = 126
EXIT_NOT_FOUND = 127

# The script's defaults, which LOCK-PROTOCOL.md section 1 lists.
DEFAULT_MAX_RUNS = 3
DEFAULT_MIN_IDLE_PERCENT = 50
DEFAULT_SETTLE_SECONDS = 90
# The script's default lock, which it takes when SIM_LOCK_FILE is unset or empty (LOCK-PROTOCOL.md
# section 2). On that lock's family the script refuses a MAX_RUNS other than DEFAULT_MAX_RUNS, and
# a shared root of the broker is refused the same; a root there must be shared, since the script's
# callers use its files (section 4).
DEFAULT_LOCK_FILE = "/tmp/pango-sim-test.flock"
# The slot count's default on a machine of `cores` is max(SLOT_FLOOR, cores // CORES_PER_SLOT),
# and on a family shared with the script it is capped at the script's MAX_RUNS.
SLOT_FLOOR = 3
CORES_PER_SLOT = 4
# The limits a configuration's whole numbers keep to: "at most 7 digits" and "at most 3 digits".
MAX_SETTLE_SECONDS = 9_999_999
MAX_MIN_IDLE_PERCENT = 999
# The lease cap: how long a lease lasts from its start or its latest renewal, in seconds, and the
# range the configuration holds it to.
DEFAULT_LEASE_CAP_SECONDS = 3600
MIN_LEASE_CAP_SECONDS = 60
MAX_LEASE_CAP_SECONDS = 86400

# The state root's layout. `PROTOCOL.md` states it.
DEFAULT_ROOT_PARTS = ("Library", "Application Support", "claude-simulators")
CONFIG_FILE = "config.json"
FAMILY_DIRECTORY = "family"
FAMILY_FILE = "lock"
STATE_DIRECTORY = "state"

# The configuration's settings, in the order the file lists them.
KEY_FAMILY = "family"
KEY_SHARED = "shared"
KEY_MAX_RUNS = "max_runs"
KEY_SLOTS = "slots"
KEY_SETTLE = "settle_seconds"
KEY_MIN_IDLE = "min_idle_percent"
KEY_LEASE_CAP = "lease_cap_seconds"
CONFIG_KEYS = (KEY_FAMILY, KEY_SHARED, KEY_MAX_RUNS, KEY_SLOTS, KEY_SETTLE, KEY_MIN_IDLE, KEY_LEASE_CAP)
# The setting that version 2 added to the configuration, which is a breaking change: `PROTOCOL.md`'s
# "Version" says so, with its migration and its drain.
CHANGED_VERSION_2 = KEY_LEASE_CAP

# The last-decision record: one JSON object in the state directory, written under the gate by the
# waiter that made the decision.
LAST_DECISION_FILE = "last-decision.json"
DECISION_ADMIT = "admit"
DECISION_WAIT = "wait"
RECORD_DECISION = "decision"
RECORD_REASON = "reason"
RECORD_SLOT = "slot"  # the slot taken, or null for a wait
RECORD_AT = "at"  # the epoch second of the decision
RECORD_KEYS = (RECORD_DECISION, RECORD_REASON, RECORD_SLOT, RECORD_AT)

# The queue. A run waits as a ticket, one JSON record in the state directory's `tickets` directory,
# named by the ticket's identifier and held under a flock by the process that made it (and then by
# the run's wrapper) for as long as the ticket lives. `PROTOCOL.md` states all of it.
CLASS_INTERACTIVE = "interactive"
CLASS_BATCH = "batch"
CLASSES = (CLASS_INTERACTIVE, CLASS_BATCH)
KIND_TEST = "test"  # the kind of a run the `run` verb makes, which is a batch run
KIND_STARTUP = "startup"  # the kind of a run `drive start` makes, which is an interactive run
TICKETS_DIRECTORY = "tickets"
TICKET_SUFFIX = ".json"
TICKET_ID_DIGITS = 12  # a ticket's identifier is that many lowercase hexadecimal digits, at random
TICKET_ID = "id"
TICKET_CLASS = "class"
TICKET_KIND = "kind"
TICKET_SESSION = "session"
TICKET_PROJECT = "project"
TICKET_CWD = "cwd"
TICKET_COMMAND = "command"
TICKET_DEVICE = "device"  # the device the ticket targets, or null
TICKET_NEEDS_SLOT = "needs_slot"
TICKET_ARRIVED = "arrived"  # the epoch second the ticket was made, or the arrival of the place it took
TICKET_POLLED = "polled"  # the epoch second of its client's latest poll: the second it was made until the first
TICKET_SLOT = "slot"  # the slot the ticket was granted, or null while it waits
TICKET_GRANTED = "granted"  # the epoch second of the grant, or null while it waits
TICKET_KEYS = (
    TICKET_ID,
    TICKET_CLASS,
    TICKET_KIND,
    TICKET_SESSION,
    TICKET_PROJECT,
    TICKET_CWD,
    TICKET_COMMAND,
    TICKET_DEVICE,
    TICKET_NEEDS_SLOT,
    TICKET_ARRIVED,
    TICKET_POLLED,
    TICKET_SLOT,
    TICKET_GRANTED,
)
# The history, one JSON object in the state directory: the latest grants, which the order reads for
# each project's and each session's last turn, and the latest lengths of the runs of each kind,
# which the estimates read.
HISTORY_FILE = "history.json"
HISTORY_GRANTS = "grants"
HISTORY_RUNS = "runs"
HISTORY_GRANTS_KEPT = 200
HISTORY_RUNS_KEPT = 20  # of each kind
GRANT_AT = "at"
GRANT_CLASS = "class"
GRANT_PROJECT = "project"
GRANT_SESSION = "session"
GRANT_ARRIVED = "arrived"  # when the ticket that was granted arrived: its `arrived`, a place's if it took one
GRANT_KEYS = (GRANT_AT, GRANT_CLASS, GRANT_PROJECT, GRANT_SESSION, GRANT_ARRIVED)
# The places, one JSON object in the state directory: the places that the calls which gave up keep for the calls
# that are run again, each of which a ticket of the same session, project, class and kind takes while it is live
# (`PROTOCOL.md`'s "A kept place"). A place is live before its end and not at it or after it.
PLACES_FILE = "places.json"
PLACES = "places"
PLACE_SESSION = "session"
PLACE_PROJECT = "project"
PLACE_CLASS = "class"
PLACE_KIND = "kind"
PLACE_ARRIVED = "arrived"  # the arrival of the ticket whose call gave up
PLACE_UNTIL = "until"  # the epoch second the place is kept to
PLACE_KEYS = (PLACE_SESSION, PLACE_PROJECT, PLACE_CLASS, PLACE_KIND, PLACE_ARRIVED, PLACE_UNTIL)
PLACE_GRACE_SECONDS = 120  # how long a place is kept, from the second it is kept
# A batch ticket that has waited this many seconds, and has seen an interactive ticket that arrived
# after it granted a slot, goes ahead of every ticket that has not.
AGING_SECONDS = 600
# A kind has an estimate once its history holds this many runs.
MIN_HISTORY_RUNS = 3

# What `status --json` prints: one object, whose fields these are. The option that asks for it is
# the verb's only one.
STATUS_JSON_OPTION = "--json"
STATUS_ROOT = "state_root"
STATUS_FAMILY = "family"
STATUS_NOW = "now"  # the epoch second of the reading, which the arrival times and the held times are read against
STATUS_LOAD = "load"
STATUS_SLOTS = "slots"
STATUS_QUEUE = "queue"
STATUS_LEASES = "leases"  # each an object of the fields of a lease's record, LEASE_KEYS
STATUS_UNREADABLE = "unreadable"
STATUS_DECISION = "last_decision"
STATUS_KEYS = (
    STATUS_ROOT,
    STATUS_FAMILY,
    STATUS_NOW,
    STATUS_LOAD,
    STATUS_SLOTS,
    STATUS_QUEUE,
    STATUS_LEASES,
    STATUS_UNREADABLE,
    STATUS_DECISION,
)
LOAD_CPU = "cpu_idle_percent"  # null when it could not be measured
LOAD_MEMORY = "memory_free_percent"  # null when it could not be measured
LOAD_KEYS = (LOAD_CPU, LOAD_MEMORY)
SLOT_NUMBER = "slot"
SLOT_HOLDER = "holder"
SLOT_TICKET = "ticket"  # the identifier of the broker's ticket that holds the slot, or null
SLOT_KIND = "kind"  # that ticket's kind, or null
SLOT_SECONDS = "seconds"  # how long the holder has held the slot, or null when that is not known
SLOT_OWNER = "owner"  # the slot's owner record, or null when it has none
SLOT_KEYS = (SLOT_NUMBER, SLOT_HOLDER, SLOT_TICKET, SLOT_KIND, SLOT_SECONDS, SLOT_OWNER)
HOLDER_FREE = "free"
HOLDER_BROKER = "broker"
HOLDER_SCRIPT = "sim-lock.sh"
HOLDERS = (HOLDER_FREE, HOLDER_BROKER, HOLDER_SCRIPT)
# A queued ticket: its record's fields that name the run, then its standing in the order.
QUEUE_PLACE = "place"  # counted from 1, or null for a ticket in no place of the order
QUEUE_REASON = "reason"
QUEUE_ESTIMATE = "estimate"  # seconds, or null while there is no estimate yet
QUEUE_OVERDUE = "overdue"  # true when the estimate is 0 and no slot is free: the holder is late
QUEUE_KEYS = (
    TICKET_ID,
    TICKET_CLASS,
    TICKET_KIND,
    TICKET_SESSION,
    TICKET_PROJECT,
    TICKET_CWD,
    TICKET_COMMAND,
    TICKET_ARRIVED,
    QUEUE_PLACE,
    QUEUE_REASON,
    QUEUE_ESTIMATE,
    QUEUE_OVERDUE,
)
UNREADABLE_ALIVE = "alive"  # whether a process holds the record's flock: never, for the history
UNREADABLE_REASON = "reason"
UNREADABLE_KEYS = (TICKET_ID, UNREADABLE_ALIVE, UNREADABLE_REASON)
# What the history, read as empty because it is no history, is called where it is listed among the
# unreadable records: its path, which no ticket's identifier can be, since a name has no `/`.
UNREADABLE_HISTORY = f"{STATE_DIRECTORY}/{HISTORY_FILE}"

# The devices a run's command creates. The client hands the command the name its device must bear,
# which is the prefix and the ticket's identifier, so that the name alone ties the device to the
# ticket; and a directory of the ticket's own for what the device keeps beside it. `PROTOCOL.md`
# states all of it.
DEVICE_PREFIX = "claude-sim-"
VARIABLE_DEVICE = "CLAUDE_SIMULATORS_DEVICE"
VARIABLE_DEVICE_PREFIX = "CLAUDE_SIMULATORS_DEVICE_PREFIX"
VARIABLE_TICKET = "CLAUDE_SIMULATORS_TICKET"
VARIABLE_SCRATCH = "CLAUDE_SIMULATORS_SCRATCH"
HANDED_VARIABLES = (VARIABLE_DEVICE, VARIABLE_DEVICE_PREFIX, VARIABLE_TICKET, VARIABLE_SCRATCH)
# The scratch directory is the device's name in this directory, and its path is at most
# SCRATCH_PATH_LIMIT bytes, which leaves the difference from the 103 bytes that macOS allows a Unix
# socket path for the names of the files a skill keeps in it: 40.
SCRATCH_PARENT = "/tmp"
SCRATCH_PATH_LIMIT = 63
SOCKET_PATH_LIMIT = 103

# The leases. A lease keeps a device past its ticket until a deadline: one JSON record for each device,
# in the state directory's `leases` directory, named by the device, and changed only under the flock
# on the lease lock. `PROTOCOL.md` states all of it.
LEASES_DIRECTORY = "leases"
LEASE_SUFFIX = ".json"
LEASE_LOCK_FILE = "lease.lock"
LEASE_LOCK_WAIT_SECONDS = 10  # how long a change waits for the lease lock, which is held for a few file operations
LEASE_DEVICE = "device"
LEASE_TICKET = "ticket"  # the ticket the lease came from
LEASE_SESSION = "session"
LEASE_CWD = "cwd"
LEASE_COMMAND = "command"
LEASE_DEADLINE = "deadline"  # the epoch second the lease runs to: it is live until then, and not at it
LEASE_DISPOSITION = "disposition"  # what the sweep does with the device once the lease is not live
LEASE_KEYS = (
    LEASE_DEVICE,
    LEASE_TICKET,
    LEASE_SESSION,
    LEASE_CWD,
    LEASE_COMMAND,
    LEASE_DEADLINE,
    LEASE_DISPOSITION,
)
# The field that only a lease whose disposition is `shutdown` has: the time the listing gave as the device's
# last boot when the lease was released, which the shutdown of the release record is held to. A lease of the
# disposition `delete` has the fields of LEASE_KEYS and no other, as it did in version 2.
LEASE_BOOTED_AT = "booted_at"
LEASE_KEYS_SHUTDOWN = (*LEASE_KEYS, LEASE_BOOTED_AT)
# The fields of a simulator's listing that give the time it was last booted, in the order they are read: the
# first one a listing has is the boot time. The listing of Xcode 27.2 has `lastUsedAt`, which each boot sets, and
# no `lastBootedAt`.
LISTING_BOOT_TIME_KEYS = ("lastBootedAt", "lastUsedAt")
DISPOSITION_DELETE = "delete"  # the disposition of a drive: the device is deleted
DISPOSITION_SHUTDOWN = "shutdown"  # the disposition of an attach: the device is shut down, and never deleted
DISPOSITIONS = (DISPOSITION_DELETE, DISPOSITION_SHUTDOWN)
# The disposition that version 3 added to a lease's, which is a breaking change: `PROTOCOL.md`'s "Version"
# says so, with its migration and its drain.
CHANGED_VERSION_3 = DISPOSITION_SHUTDOWN
# How long a device that an attach lease kept stays booted once the lease has ended, in seconds: the
# deadline of the release record that the end leaves, which an attach may take over until then.
RELEASE_SECONDS = 1800
# What a record in the leases directory that is no lease is called where `status --json` lists it among
# the unreadable records: its path, which no ticket's identifier can be, as for the history.
UNREADABLE_LEASE = f"{STATE_DIRECTORY}/{LEASES_DIRECTORY}/{{name}}{LEASE_SUFFIX}"

# The sweep deletes the devices of tickets that are dead, and shuts down the device that a release record
# kept until its deadline passed. A device is of one of these tools, which a line of the deletion log
# names, and is deleted or shut down for one of these reasons. A simulator is listed in a state, of which
# the sweep acts on these two only.
TOOL_SIMCTL = "simctl"
TOOL_EMULATOR = "emulator"
TOOLS = (TOOL_SIMCTL, TOOL_EMULATOR)
STATE_BOOTED = "Booted"
STATE_SHUTDOWN = "Shutdown"
DELETION_DEAD_TICKET = "dead ticket"
DELETION_LEASE_EXPIRED = "lease past its deadline"  # a device that a lease kept until its deadline passed
DELETION_DRIVE_END = "drive end"  # a device whose lease `drive end` made due
SHUTDOWN_RELEASE_EXPIRED = "release past its deadline"  # a device a release record kept booted, past its deadline
DELETION_RETRY = "retry"  # a deletion or a shutdown that the sweep before had logged as failed
# The reasons `PROTOCOL.md` lists: the first three are a deletion's, the fourth a shutdown's, the last either's.
DELETION_REASONS = (
    DELETION_DEAD_TICKET,
    DELETION_LEASE_EXPIRED,
    DELETION_DRIVE_END,
    SHUTDOWN_RELEASE_EXPIRED,
    DELETION_RETRY,
)
# The seconds a call of a device tool may take before it is killed: a listing, each deletion and each shutdown.
LISTING_TIMEOUT_SECONDS = 10
DELETION_TIMEOUT_SECONDS = 60
SHUTDOWN_TIMEOUT_SECONDS = 60
# The sweep's files in the state directory: the lock a sweep holds, and two logs, each of which is
# JSON objects, one to a line, and keeps its latest lines only.
SWEEP_LOCK_FILE = "sweep.lock"
DELETION_LOG_FILE = "deletions.log"
DELETION_LOG_KEPT = 1000
SWEEP_LOG_FILE = "sweep.log"
SWEEP_LOG_KEPT = 200
# The paths in the state root that joined version 1 as additions, which `PROTOCOL.md`'s "Version"
# lists: the queue's tickets and its history, and the sweep's lock and its two logs, none of which an
# earlier client reads or writes.
JOINED_VERSION_1 = (
    f"{STATE_DIRECTORY}/{TICKETS_DIRECTORY}",
    f"{STATE_DIRECTORY}/{HISTORY_FILE}",
    f"{STATE_DIRECTORY}/{SWEEP_LOCK_FILE}",
    f"{STATE_DIRECTORY}/{DELETION_LOG_FILE}",
    f"{STATE_DIRECTORY}/{SWEEP_LOG_FILE}",
)
# The paths in the state root that joined version 2 as additions: the lease records and the lock
# they are changed under, which no client of version 1 reads or writes.
JOINED_VERSION_2 = (
    f"{STATE_DIRECTORY}/{LEASES_DIRECTORY}",
    f"{STATE_DIRECTORY}/{LEASE_LOCK_FILE}",
)
# The path in the state root that joined version 3 as an addition: the places a call that gave up keeps, which no
# earlier client reads or writes.
JOINED_VERSION_3 = (f"{STATE_DIRECTORY}/{PLACES_FILE}",)
# A line of the deletion log: when the broker started the deletion or the shutdown, what it did, how that
# ended, to which device of which tool, why, and, for one that did not end well, what the tool said.
LOG_AT = "at"  # the epoch second
LOG_ACTION = "action"
LOG_RESULT = "result"
LOG_TOOL = "tool"
LOG_DEVICE = "device"
LOG_REASON = "reason"
LOG_DETAIL = "detail"
DELETION_KEYS = (LOG_AT, LOG_ACTION, LOG_RESULT, LOG_TOOL, LOG_DEVICE, LOG_REASON, LOG_DETAIL)
ACTION_DELETE = "delete"
ACTION_SHUTDOWN = "shutdown"
ACTIONS = (ACTION_DELETE, ACTION_SHUTDOWN)
RESULT_DELETED = "deleted"
RESULT_SHUT_DOWN = "shut down"
RESULT_FAILED = "failed"
RESULT_TIMED_OUT = "timed out"
DELETION_RESULTS = (RESULT_DELETED, RESULT_FAILED, RESULT_TIMED_OUT, RESULT_SHUT_DOWN)
# What a line of each action may end in: a deletion in `deleted`, a shutdown in `shut down`, and either in
# the two ways it fails.
ACTION_RESULTS = {
    ACTION_DELETE: (RESULT_DELETED, RESULT_FAILED, RESULT_TIMED_OUT),
    ACTION_SHUTDOWN: (RESULT_SHUT_DOWN, RESULT_FAILED, RESULT_TIMED_OUT),
}
# A line of the sweep log: when, what happened, and what a reader needs of it. What happened is a
# client starting a sweep, whose detail is the process id of the sweep it started and so is
# DETAIL_PID followed by that number, or a sweep stopping or leaving something it meant to end,
# whose detail is a sentence.
LOG_EVENT = "event"
SWEEP_LOG_KEYS = (LOG_AT, LOG_EVENT, LOG_DETAIL)
DETAIL_PID = "pid="
EVENT_STARTED = "sweep started"
EVENT_LISTING_FAILED = "listing failed"
EVENT_RECORD_UNREADABLE = "record unreadable"
EVENT_LEASE_CHANGED = "lease changed"  # a device left alone: its lease changed after the sweep read it
EVENT_LEFT_BOOTED = "device left booted"  # a device left booted: its boot time is not the one its record kept
EVENT_SCRATCH_KEPT = "scratch directory not removed"
EVENT_RECORD_KEPT = "record not removed"
EVENT_FAILED = "sweep failed"
SWEEP_EVENTS = (  # the events `PROTOCOL.md` lists
    EVENT_STARTED,
    EVENT_LISTING_FAILED,
    EVENT_RECORD_UNREADABLE,
    EVENT_LEASE_CHANGED,
    EVENT_LEFT_BOOTED,
    EVENT_SCRATCH_KEPT,
    EVENT_RECORD_KEPT,
    EVENT_FAILED,
)

# The timing of a waiting run. These are constants and no setting: the script's own.
POLL_SECONDS = 10
# A waiting ticket whose latest poll is more than this many poll periods old is passed over: its
# client may be stopped or hung, with the ticket's flock held, and nobody waits behind it. A poll
# period is the sleep after a failed attempt, and polls start a period plus the attempt's own time
# apart, that of a CPU sample and of a wait for the gate (LOCK-PROTOCOL.md section 5.6): the count
# leaves room for that time.
PASSED_OVER_POLLS = 6
PASSED_OVER_SECONDS = PASSED_OVER_POLLS * POLL_SECONDS
TIMEOUT_SECONDS = 3600
RUN_LIMIT_SECONDS = 3600
STATUS_SECONDS = 300
KILL_GRACE_SECONDS = 10
# The option that gives a call of `run`, `drive start` or `drive attach` its own limit on the wait for its grant, in
# whole seconds, in place of the timeout: it can end a wait sooner than the timeout does and never later, so the
# timeout is the most it takes. It is an option of the command line alone, and no record carries it.
WAIT_LIMIT_OPTION = "--wait-limit"
MIN_WAIT_LIMIT_SECONDS = 1
MAX_WAIT_LIMIT_SECONDS = TIMEOUT_SECONDS

# What a waiting run prints on stderr. LOCK-PROTOCOL.md section 5.1 binds these three lines with
# their prefix, which clients quote, and the holders listed under the first, each indented.
MESSAGE_PREFIX = "sim-lock: "
LINE_WAITING = MESSAGE_PREFIX + "waiting for a simulator run slot: {reason}; running now:"
LINE_STILL_WAITING = MESSAGE_PREFIX + "still waiting after {waited}s: {reason}"
LINE_GAVE_UP = MESSAGE_PREFIX + "gave up after {waited}s: {reason}"
HOLDER_INDENT = "  "
# The broker's own line after the holders, once, when a run first waits: its ticket, its place in the
# order and what it can say of the wait. The script has no such line, so nothing binds its text.
LINE_TICKET = MESSAGE_PREFIX + "ticket {id}: place {place}, {estimate}"
# A ticket that is in no place of the order, since it waits for a device that is held, says these two when
# it first waits, in place of the first and of the third: it waits for no slot, so no holders of slots
# are listed. Its repeats and its giving up are the lines above.
LINE_WAITING_UNPLACED = MESSAGE_PREFIX + "waiting: {reason}"
LINE_TICKET_UNPLACED = MESSAGE_PREFIX + "ticket {id}: no place in the queue while the device is held"
ESTIMATE_UNKNOWN = "no estimate yet"
ESTIMATE_NOW = "a slot is free"  # a slot is free, and the checks and the turn are what the run waits for
ESTIMATE_OVERDUE = "any moment now"  # every slot is held, and the run that frees first is late
ESTIMATE_KNOWN = "about {duration} to wait"
# What a run says, once, when it ends and the length of the run could not be put in the history: the
# command's status is the run's, whatever this line says.
LINE_NOT_RECORDED = MESSAGE_PREFIX + "the length of the run was not recorded: {reason}"
# What a call says, once each, when the places that only advise could not be used: a ticket that could not take a place
# is made with its own arrival, and a call that could not keep the place of its ticket gives up as it would have.
LINE_PLACE_NOT_TAKEN = MESSAGE_PREFIX + "no place was taken, and the ticket arrives now: {reason}"
LINE_PLACE_NOT_KEPT = MESSAGE_PREFIX + "the place of the ticket was not kept: {reason}"

# What a state root with no configuration says, once, before its first waiting line: it runs on the
# broker's own defaults, its own family included. The plan says that such a root says so; the text
# is the broker's, and LOCK-PROTOCOL.md does not bind it.
NOTICE_UNCONFIGURED = (
    MESSAGE_PREFIX
    + "no configuration at {config}; the broker's own defaults apply, with the family {family}"
)

# The wrapper's own lines on stderr. LOCK-PROTOCOL.md section 5.5 does not bind them: the script's
# second line names a variable the broker does not read, so the broker's names the limit in seconds.
LINE_CANNOT_START = MESSAGE_PREFIX + "{command}: {reason}"
LINE_RUN_LIMIT = (
    MESSAGE_PREFIX
    + "command ran over the run limit of {limit}s and was killed; "
    + "its simulator may still be booted, so delete it"
)
# The same limit, for the boot of `drive attach`: the simulator is the user's, and is never to be deleted.
LINE_BOOT_LIMIT = (
    MESSAGE_PREFIX
    + "command ran over the run limit of {limit}s and was killed; "
    + "the simulator is not leased, and is left as it is"
)

# The client's verbs. The first word of a command line is one of these, or a request for the usage.
VERB_RUN = "run"
VERB_CONFIGURE = "configure"
VERB_STATUS = "status"
VERB_SWEEP = "sweep"
VERB_HELP = "help"
HELP_FLAGS = ("-h", "--help")
# The sweep verb waits this long for another sweep to end, or with the option takes the sweep lock
# only if it is free and says nothing when it is not. Its exit status is 0 when every step finished,
# EXIT_SWEEP plus the steps that did not when a sweep ran, and EXIT_SWEEP_NOT_RUN when none did.
SWEEP_WAIT_SECONDS = 60
SWEEP_NO_WAIT_OPTION = "--no-wait"
EXIT_SWEEP = 80
STEP_LISTING = 1  # a tool's listing failed or timed out, so the sweep knew nothing of its devices
STEP_DELETIONS = 2  # a device the sweep meant to delete, or to shut down, is still there
STEP_REMOVALS = 4  # a record or a scratch directory the sweep meant to remove, or a lease to release, is still there
SWEEP_STEPS = (STEP_LISTING, STEP_DELETIONS, STEP_REMOVALS)
EXIT_SWEEP_NOT_RUN = 88

# The drive verbs, which `PROTOCOL.md` states. `drive start` runs its command as the startup of a
# device and, when the command succeeds, makes the device's lease; `drive attach` leases a device that
# exists already, booting it first when it is not booted; `drive renew` moves the lease's deadline;
# `drive end` makes it due and runs a sweep. A lease is named by its device. The verbs print these lines
# on stdout, one to a line, and `drive start` and `drive attach` print theirs in this order.
VERB_DRIVE = "drive"
DRIVE_START = "start"
DRIVE_ATTACH = "attach"
DRIVE_RENEW = "renew"
DRIVE_END = "end"
DRIVE_ACTIONS = (DRIVE_START, DRIVE_ATTACH, DRIVE_RENEW, DRIVE_END)
LINE_DRIVE_DEVICE = "device: {device}"
LINE_DRIVE_NAME = "name: {name}"
LINE_DRIVE_SCRATCH = "scratch: {scratch}"
LINE_DRIVE_LEASE = "lease: {lease}"
LINE_DRIVE_DEADLINE = "deadline: {deadline}"
DRIVE_START_LINES = (LINE_DRIVE_DEVICE, LINE_DRIVE_SCRATCH, LINE_DRIVE_LEASE, LINE_DRIVE_DEADLINE)
DRIVE_ATTACH_LINES = (LINE_DRIVE_DEVICE, LINE_DRIVE_NAME, LINE_DRIVE_LEASE, LINE_DRIVE_DEADLINE)
# What `drive attach` refuses with, before it makes a ticket, and what it exits with when it stops waiting for
# the device's holder. Neither code is one of the sweep's, 80 to 88, or the other drive verbs', 89 and 90.
EXIT_ATTACH_REFUSED = 91
EXIT_ATTACH_HELD = 92
TEXT_ATTACH_PREFIXED = (
    "the simulator {name} ({identifier}) bears the prefix {prefix}: it is one the broker made, which a sweep "
    "deletes, and is not attached"
)
TEXT_ATTACH_AMBIGUOUS = "{count} simulators are named {name}: attach one by its identifier, one of {identifiers}"
TEXT_ATTACH_NONE = "no simulator has the identifier or the name {argument}"
TEXT_ATTACH_UNLISTED = "the simulators cannot be listed: {reason}"
TEXT_ATTACH_NO_TOOL = "no tool lists simulators"
# How long the command that boots the device may run under the wrapper before it is killed, which is the run
# limit of that run: a boot takes about 25 seconds.
BOOT_TIMEOUT_SECONDS = 120
# What a drive verb refuses with. Neither code is in the sweep's range, 80 to 88.
EXIT_RECLAIMED = 89  # `drive renew` or `drive end` found no live lease of the name it was given
EXIT_NOT_ENDED = 90  # `drive end` made its lease due, and the lease is still there
TEXT_NOT_LIVE = "the lease {lease} is not live: its deadline has passed, or none was made"
LINE_NOT_LIVE = MESSAGE_PREFIX + TEXT_NOT_LIVE
TEXT_NOT_ENDED = "the lease {lease} is due and its device stays until the next sweep: {reason}"
LINE_NOT_ENDED = MESSAGE_PREFIX + TEXT_NOT_ENDED
# The reasons the last line gives: the sweep that `drive end` runs did not take the sweep lock in
# SWEEP_WAIT_SECONDS, or it ran and the lease is still there.
NOT_ENDED_NO_SWEEP = "another sweep held the sweep lock for {seconds}s"
NOT_ENDED_LEFT = "the sweep did not end it"
# What `drive start` refuses with, before it waits for a slot, on a state root whose configuration is
# missing or does not name the lease cap. Only a configuration that names it keeps a client of version 1
# off the root, and that client's sweep reads no lease: it would delete the device of one. The refusal
# exits EXIT_CONFIG, the default of a refusal.
TEXT_LEASE_CAP_NOT_NAMED = (
    "nothing was run: {config} is missing or does not name "
    + KEY_LEASE_CAP
    + ", so a client of version 1 may still use this state root, and its sweep would delete a leased device; run "
    + VERB_CONFIGURE
    + " first"
)
LINE_LEASE_CAP_NOT_NAMED = MESSAGE_PREFIX + TEXT_LEASE_CAP_NOT_NAMED

# The client's environment, which the dispatcher alone reads. A variable set to nothing counts as
# unset. The session's identifier names the session a run belongs to, for the queue's order.
HOME_VARIABLE = "HOME"
PWD_VARIABLE = "PWD"
STATE_ROOT_SETTING = "CLAUDE_SIMULATORS_STATE_ROOT"
FAMILY_VARIABLE = "SIM_LOCK_FILE"
SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID"
IGNORED_VARIABLE_PREFIX = "SIM_LOCK_"

# What a client says on stderr when its environment sets `sim-lock.sh`'s knobs, which it does not
# read: one line, naming each variable in name order, before anything else the verb prints. The text
# is the broker's, and LOCK-PROTOCOL.md does not bind it.
LINE_IGNORED = (
    MESSAGE_PREFIX
    + "ignoring {names}: the broker takes its settings from the state root's configuration, "
    + "never from the environment"
)

# The reasons a run waits, in the order the checks run. The first four are the script's, and
# LOCK-PROTOCOL.md section 3 binds their texts.
REASON_ALL_HELD = "all {slots} run slots are held"
REASON_SETTLING = "a run started less than {settle}s ago"
REASON_BUSY = "the CPU is {idle}% idle and a run needs {min_idle}%"
REASON_UNMEASURABLE = "the CPU's idle percentage cannot be measured"
# The broker's own: the script has no timeout on its measurement, and a sample that outlasts the
# adapter's is a reason to wait, lone run or not, never the unmeasurable case.
REASON_SAMPLE_TIMED_OUT = "the CPU sample timed out after {seconds}s"
# What the last-decision record says when the checks passed.
REASON_ADMITTED = "the checks passed"
# The queue's own, which follow the slots and the settle time in the order of the checks: a ticket
# that is not first in the order waits for the ones ahead of it, and says what the first waits for
# when the last decision is a wait. The status gives the first ticket the third when the checks it
# makes with a sample of its own would let that ticket start.
REASON_BEHIND = "{ahead} ahead in the queue"
REASON_BEHIND_THE_FIRST = "{ahead} ahead in the queue, and the first waits: {reason}"
REASON_NEXT_POLL = "its next poll decides"
# The status's alone, for a ticket in no place of the order: its client has stopped polling.
REASON_PASSED_OVER = "its client has not polled for {seconds}s, so it is passed over"
# What a ticket that waits for a device that is held says, in the order the device can be held: by a
# session whose lease runs to `{deadline}`, the epoch second; by a session that has no lease yet, since
# it is starting the device; and by a lease that is past its deadline, which a sweep has yet to carry
# out the end of. A ticket that waits for a held device is in no place of the order and waits for this
# alone, before every check of a slot.
REASON_DEVICE_HELD = "the device is held by session {session} until {deadline}"
REASON_DEVICE_BOOTING = "the device is held by session {session}, which is booting it"
REASON_DEVICE_ENDED = "the lease on the device has ended, and a sweep has not carried out its end"

# The owner record's form: one line written to the taken slot's `.owner` file (LOCK-PROTOCOL.md
# section 2.3). `started` is the local time of the admission, in the form below, with no zone.
OWNER_RECORD = "pid={pid} slot={slot} cwd={cwd} started={started} command={command}"
OWNER_TIME_FORMAT = "%Y-%m-%dT%H:%M:%S"


def duration_text(seconds: int) -> str:
    """A length of time in whole seconds as a person reads it: `45s`, `2m05s`, `1h02m`."""
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m{seconds % 60:02d}s"
    return f"{seconds // 3600}h{seconds % 3600 // 60:02d}m"


def estimate_text(estimate: Optional[int], overdue: bool) -> str:
    """What a ticket says of its wait, from its estimate in seconds (None: no estimate yet).

    An estimate of 0 is a slot that is free, unless `overdue` says that every slot is held and the
    holder that frees first has held its slot past the median length of its kind's runs.
    """
    if estimate is None:
        return ESTIMATE_UNKNOWN
    if estimate == 0:
        return ESTIMATE_OVERDUE if overdue else ESTIMATE_NOW
    return ESTIMATE_KNOWN.format(duration=duration_text(estimate))
