"""Reads the two protocol files and compares what they publish with the broker's code.

`lock_protocol_differences` and `client_protocol_differences` take a file's text and return one
line for each place where it differs from `broker.protocol` or from what the broker's own classes
give: an exit code, a reason or message text, a record form, a default, a file name. An empty list
means the file and the code agree. They take the text, not the path, so a test can hand them a copy
with one thing changed and see that the change is found.

A file's structure is compared too: a table that lost a row, a section that was renamed or a text
that cannot be found is a difference, so no check passes by finding nothing.

In a protocol file's text, `%s`, `${name}` and `{name}` stand for the value put there, and the code
writes each as `{name}`: the files' names for them are mapped to the code's below.
"""

from __future__ import annotations

import json
import os
import re
from typing import Callable, Dict, List, Mapping, Sequence, Tuple

from broker import emulators, machine, protocol, simctl
from broker.family import Family

DIRECTORY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCK_PROTOCOL = os.path.join(DIRECTORY, "LOCK-PROTOCOL.md")
CLIENT_PROTOCOL = os.path.join(DIRECTORY, "PROTOCOL.md")

# The names the script's texts give the values in a reason, and the code's names for them.
REASON_VALUES = {
    "MAX_RUNS": "slots",
    "SETTLE_SECONDS": "settle",
    "idle": "idle",
    "MIN_IDLE_PERCENT": "min_idle",
}
SAMPLE_LOCK = "/sample/lock"

Row = List[str]


class Missing(Exception):
    """The file lacks a section, a table, a row or a text that a check looks for."""


def read(path: str) -> str:
    with open(path, encoding="utf-8") as handle:
        return handle.read()


# Reading the Markdown ---------------------------------------------------------------------------

_HEADING = re.compile(r"^(#+)\s+(.*)$")
_SPAN = re.compile(r"`([^`]+)`")


def section(text: str, title: str) -> str:
    """The text under the heading whose title starts with `title`, to the next heading above it."""
    lines = text.splitlines()
    start = level = -1
    in_fence = False
    for index, line in enumerate(lines):
        if line.startswith("```"):
            in_fence = not in_fence
        found = None if in_fence else _HEADING.match(line)
        if found is None:
            continue
        if start < 0 and found.group(2).startswith(title):
            start, level = index + 1, len(found.group(1))
        elif start >= 0 and len(found.group(1)) <= level:
            return "\n".join(lines[start:index])
    if start < 0:
        raise Missing(f"no section titled {title!r}")
    return "\n".join(lines[start:])


def tables(block: str) -> List[List[Row]]:
    """The rows of each table in `block`, in order, each without its header and its rule."""
    found: List[List[Row]] = []
    rows: List[Row] = []
    for line in block.splitlines():
        if line.startswith("|"):
            rows.append([cell.strip() for cell in line.strip().strip("|").split("|")])
        elif rows:
            found.append(rows[2:])
            rows = []
    if rows:
        found.append(rows[2:])
    return found


def first_table(block: str, minimum_rows: int = 1) -> List[Row]:
    """The rows of the first table in `block`, without its header and its rule."""
    found = tables(block)
    body = found[0] if found else []
    if len(body) < minimum_rows:
        raise Missing(f"a table of at least {minimum_rows} rows was expected, and {len(body)} found")
    return body


def flat(block: str) -> str:
    """The text of `block` on one line, its line breaks and runs of spaces made single spaces."""
    return " ".join(block.split())


def spans(cell: str) -> List[str]:
    """The code spans of a table cell."""
    return _SPAN.findall(cell)


def span_of(cell: str) -> str:
    found = spans(cell)
    if not found:
        raise Missing(f"no code span in {cell!r}")
    return found[0]


def whole_number(cell: str) -> int:
    if not cell.isdigit():
        raise Missing(f"{cell!r} is not a whole number")
    return int(cell)


def fill(text: str, names: Sequence[str]) -> str:
    """`text` with each `%s`, in order, written as `{name}` with the next of `names`."""
    parts = text.split("%s")
    if len(parts) != len(names) + 1:
        raise Missing(f"{text!r} has {len(parts) - 1} values, and {len(names)} were expected")
    return parts[0] + "".join("{" + name + "}" + rest for name, rest in zip(names, parts[1:]))


def named(text: str, names: Mapping[str, str]) -> str:
    """`text` with each `${name}` written as `{code's name}`."""

    def rename(match: "re.Match[str]") -> str:
        if match.group(1) not in names:
            raise Missing(f"{match.group(0)} in {text!r} is a value the code does not name")
        return "{" + names[match.group(1)] + "}"

    return re.sub(r"\$\{(\w+)\}", rename, text)


def by_phrase(cell: str, phrases: Mapping[str, str]) -> str:
    """The one name whose phrase `cell` contains."""
    found = [name for phrase, name in phrases.items() if phrase in cell]
    if len(found) != 1:
        raise Missing(f"{cell!r} should match one row of the code's, and matches {found}")
    return found[0]


def keyed(rows: Sequence[Tuple[str, object]], what: str, found: List[str]) -> Dict[str, object]:
    """`rows` as a mapping, reporting a key that two rows give."""
    mapping: Dict[str, object] = {}
    for key, value in rows:
        if key in mapping:
            found.append(f"{what}: {key!r} is given twice")
        mapping[key] = value
    return mapping


def compare(
    found: List[str], what: str, doc: Mapping[str, object], code: Mapping[str, object]
) -> None:
    """Reports each key only one side has, and each value the two sides give differently."""
    for key in sorted(set(doc) - set(code)):
        found.append(f"{what}: the file has {key!r}, which the code does not")
    for key in sorted(set(code) - set(doc)):
        found.append(f"{what}: the code has {key!r}, which the file does not")
    for key in sorted(set(doc) & set(code)):
        if doc[key] != code[key]:
            found.append(f"{what} {key}: the file says {doc[key]!r}, the code {code[key]!r}")


# What the code gives, for the checks to compare ---------------------------------------------------

EXIT_NAMES = (
    "EXIT_USAGE",
    "EXIT_TIMEOUT",
    "EXIT_CONFIG",
    "EXIT_FAMILY_DISAGREES",
    "EXIT_RUN_LIMIT",
    "EXIT_CANNOT_EXECUTE",
    "EXIT_NOT_FOUND",
)


def exit_codes(table: Sequence[Row], phrases: Mapping[str, str], what: str) -> List[str]:
    """Each numeric row of an exit-code table against the constant its "When" cell describes."""
    found: List[str] = []
    rows = [
        (by_phrase(row[1], phrases), whole_number(row[0])) for row in table if row[0].isdigit()
    ]
    doc = keyed(rows, what, found)
    compare(found, what, doc, {name: getattr(protocol, name) for name in phrases.values()})
    firsts = {row[0] for row in table}
    for form in ("128+N", "the command's own status"):
        if form not in firsts:
            found.append(f"{what}: no row for {form!r}")
    return found


# The checks of LOCK-PROTOCOL.md -------------------------------------------------------------------


def check_lock_defaults(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "1. Settings"), 8)
    doc = keyed([(r[0].split(",")[0].strip(), whole_number(r[2])) for r in rows], "section 1", found)
    code = {
        "MAX_RUNS": protocol.DEFAULT_MAX_RUNS,
        "MIN_IDLE_PERCENT": protocol.DEFAULT_MIN_IDLE_PERCENT,
        "SETTLE_SECONDS": protocol.DEFAULT_SETTLE_SECONDS,
        "POLL_SECONDS": protocol.POLL_SECONDS,
        "TIMEOUT_SECONDS": protocol.TIMEOUT_SECONDS,
        "RUN_LIMIT_SECONDS": protocol.RUN_LIMIT_SECONDS,
        "STATUS_SECONDS": protocol.STATUS_SECONDS,
        "KILL_GRACE_SECONDS": protocol.KILL_GRACE_SECONDS,
    }
    compare(found, "section 1 default", doc, code)
    for row in rows:
        for variable in spans(row[1]):
            if not variable.startswith(protocol.IGNORED_VARIABLE_PREFIX):
                found.append(f"section 1: {variable} lacks the prefix {protocol.IGNORED_VARIABLE_PREFIX}")
    return found


def check_lock_files(text: str) -> List[str]:
    found: List[str] = []
    family = Family(SAMPLE_LOCK, slots=3, window=3)
    kinds = set()
    for row in first_table(section(text, "2. The lock family"), 5):
        for name in spans(row[0]):
            kind, path = _family_file(family, name)
            kinds.add(kind)
            if name.replace("<lock>", SAMPLE_LOCK) != path:
                found.append(f"section 2 {name}: the file's path differs from the code's {path!r}")
    for kind in ("slot", "gate", "last-start", "owner"):
        if kind not in kinds:
            found.append(f"section 2: no file of the kind {kind!r}")
    return found


def _family_file(family: Family, name: str) -> Tuple[str, str]:
    """The kind of a family file the protocol names, and the path the code gives that kind."""
    if name == "<lock>":
        return "slot", family.slot_path(0)
    if name == "<lock>.gate":
        return "gate", family.gate_path
    if name == "<lock>.last-start":
        return "last-start", family.last_start_path
    if name == "<lock>.owner":
        return "owner", family.owner_path(0)
    slot = re.fullmatch(r"<lock>\.(\d+)", name)
    if slot:
        return "slot", family.slot_path(int(slot.group(1)))
    owner = re.fullmatch(r"<lock>\.(\d+)\.owner", name)
    if owner:
        return "owner", family.owner_path(int(owner.group(1)))
    raise Missing(f"section 2 names {name!r}, which is no file the code knows")


def default_lock(text: str) -> str:
    """The path section 2 gives as the script's default lock."""
    flat = " ".join(section(text, "2. The lock family").split())
    found = re.search(r"`(/[^`]+)` when that is unset or empty", flat)
    if found is None:
        raise Missing("section 2 gives no default lock")
    return found.group(1)


def default_lock_count(text: str) -> int:
    """The one MAX_RUNS section 4 says the script keeps on the default lock's family."""
    flat = " ".join(section(text, "4. The shared-slot rule").split())
    found = re.search(r"refuses a `SIM_LOCK_MAX_RUNS` other than (\d+)", flat)
    if found is None:
        raise Missing("section 4 gives no count that the default lock's family keeps")
    return int(found.group(1))


def family_files(text: str, lock: str) -> List[str]:
    """Each file of a family at `lock` that section 2's table names, with `<lock>` filled in."""
    rows = first_table(section(text, "2. The lock family"), 5)
    return [name.replace("<lock>", lock) for row in rows for name in spans(row[0])]


def says_default_locks_family_must_be_shared(text: str) -> bool:
    """Whether section 4 says that a family in the default lock's family must be shared."""
    return "a family in it must be shared" in " ".join(section(text, "4. The shared-slot rule").split())


def check_lock_default_family(text: str) -> List[str]:
    found: List[str] = []
    compare(found, "the default lock's", {"path": default_lock(text)}, {"path": protocol.DEFAULT_LOCK_FILE})
    compare(
        found,
        "the default lock's",
        {"count": default_lock_count(text)},
        {"count": protocol.DEFAULT_MAX_RUNS},
    )
    if not says_default_locks_family_must_be_shared(text):
        found.append("the default lock's sharing: section 4 does not say that a family in its family must be shared")
    return found


def check_lock_owner_record(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "2.3 The records")
    form = re.search(r"one line, `([^`]+)`", block)
    if form is None:
        raise Missing("section 2.3 gives no owner record form")
    record = fill(form.group(1), ("pid", "slot", "cwd", "started", "command"))
    compare(found, "owner record", {"form": record}, {"form": protocol.OWNER_RECORD})
    stamp = re.search(r"date '\+([^']+)'", block)
    if stamp is None:
        raise Missing("section 2.3 gives no time format")
    compare(found, "owner record", {"time": stamp.group(1)}, {"time": protocol.OWNER_TIME_FORMAT})
    return found


def check_lock_reasons(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "3. Admission"), 5)
    doc = keyed(
        [(f"check {r[0]}", named(span_of(r[2]), REASON_VALUES)) for r in rows], "section 3", found
    )
    code = {
        "check 1": protocol.REASON_ALL_HELD,
        "check 2": protocol.REASON_SETTLING,
        "check 3": protocol.REASON_BUSY,
        "check 4": protocol.REASON_UNMEASURABLE,
        "check 5": protocol.REASON_ALL_HELD,
    }
    compare(found, "section 3 reason", doc, code)
    return found


def check_lock_iostat(text: str) -> List[str]:
    found: List[str] = []
    command = re.search(r"`(iostat [^`]+)`", section(text, "3.1 The CPU sample"))
    if command is None:
        raise Missing("section 3.1 gives no iostat command")
    compare(found, "the CPU sample", {"command": command.group(1)}, {"command": " ".join(machine.IOSTAT)})
    return found


def check_lock_fallback_decided(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "3.2 The unmeasurable-idle fallback")
    if "#546" not in block:
        found.append("section 3.2 does not name the pango PR that decided the fallback")
    if "provisional" in text.lower():
        found.append("the file still calls something provisional")
    return found


def check_lock_waiting_lines(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "5.1 Waiting"), 3)
    phrases = {
        "the first failed attempt": "waiting",
        "repeat mark": "still waiting",
        "TIMEOUT_SECONDS": "gave up",
    }
    names = {
        "waiting": ("reason",),
        "still waiting": ("waited", "reason"),
        "gave up": ("waited", "reason"),
    }
    doc = keyed(
        [
            (by_phrase(r[0], phrases), fill(span_of(r[1]), names[by_phrase(r[0], phrases)]))
            for r in rows
        ],
        "section 5.1",
        found,
    )
    code = {
        "waiting": protocol.LINE_WAITING,
        "still waiting": protocol.LINE_STILL_WAITING,
        "gave up": protocol.LINE_GAVE_UP,
    }
    compare(found, "section 5.1 line", doc, code)
    return found


def check_lock_exit_codes(text: str) -> List[str]:
    phrases = {
        "the wait reached": "EXIT_TIMEOUT",
        "ran over RUN_LIMIT_SECONDS": "EXIT_RUN_LIMIT",
        "ENOENT": "EXIT_NOT_FOUND",
        "any other operating-system error": "EXIT_CANNOT_EXECUTE",
    }
    return exit_codes(first_table(section(text, "5.5 Exit codes"), 6), phrases, "section 5.5 exit")


# What section 5.6 binds the broker's order to, one clause each, as the section words them. The
# script gives no waiter precedence, so these are constraints on the broker and no facts about the
# script; the conformance cases of "Order among waiters" drive the broker through each of them.
ORDER_CONSTRAINTS = (
    "the broker applies its order under the gate, in the same hold as the admission checks",
    "a waiter that is not first writes its ticket's poll time, reads the records, probes each slot and ticket, "
    "and leaves, taking no sample",
    "admission still follows sections 2 and 3",
    "the broker never holds a slot, and holds the gate only for one try, never across a waiter's wait, "
    "so a script waiter can take any free slot",
)


def order_constraints(text: str) -> List[str]:
    """The clauses of the constraints on the broker that section 5.6 lists, in its order."""
    paragraph = re.search(
        r"Constraints on the broker, not facts about the script: (.*)\.$",
        flat(section(text, "5.6 Order among waiters")),
    )
    if paragraph is None:
        raise Missing("section 5.6 lists no constraints on the broker")
    return [clause.strip().removeprefix("and ") for clause in paragraph.group(1).split(";")]


def check_lock_order(text: str) -> List[str]:
    found: List[str] = []
    doc = {str(number): clause for number, clause in enumerate(order_constraints(text), start=1)}
    code = {str(number): clause for number, clause in enumerate(ORDER_CONSTRAINTS, start=1)}
    compare(found, "section 5.6 constraint", doc, code)
    return found


LOCK_CHECKS: Tuple[Callable[[str], List[str]], ...] = (
    check_lock_defaults,
    check_lock_files,
    check_lock_default_family,
    check_lock_owner_record,
    check_lock_reasons,
    check_lock_iostat,
    check_lock_fallback_decided,
    check_lock_waiting_lines,
    check_lock_exit_codes,
    check_lock_order,
)

# The checks of PROTOCOL.md --------------------------------------------------------------------------

# What the "Version" section says of the move from version 1 to version 2, sentence by sentence, in the
# words it says it in: the rule, and the words. The setting and the exit code are the code's. A case in
# `test_conformance_version` drives each. No client of version 1 is in this tree, so what a statement says
# of one is driven with the broker's own loader, writer and sweep, given what version 1 had: the settings
# it listed and wrote, and a store that holds no lease. The rule of the wait limit is driven by a case in
# `test_conformance_wait_limit`, and those of the kept place, the last, by cases in `test_conformance_places`.
VERSION_RULES = {
    "the setting is one that version 1's configuration has not, and its addition is a breaking change": (
        f"`{protocol.CHANGED_VERSION_2}`, which version 1's has not, and that is a breaking change."
    ),
    "a client of version 2 reads a file of version 1 as the setting's default, and configure of version 2 writes it": (
        "It needs no migration: a client of version 2 reads a file of version 1, which leaves the setting out, "
        "as the setting's default, and `configure` of version 2 writes it."
    ),
    "a client of version 1 refuses a file that names the setting, and exits with the code of a configuration it cannot use, naming it": (
        "The drain is the refusal: a client of version 1 refuses a file that names the setting, and exits "
        f"{protocol.EXIT_CONFIG} naming it,"
    ),
    "a root that a client of version 2 has configured is closed to every verb of a client of version 1 but configure": (
        "so a root that a client of version 2 has configured is closed to every verb of a client of version 1 "
        "but `configure`,"
    ),
    "the configure of a client of version 1 reads no file and writes the configuration over, without the setting": (
        "which reads no file and writes the configuration over, without the setting."
    ),
    "a root with no configuration is not closed, and a client of version 1 runs on it with the broker's own defaults": (
        "A root with no configuration is not closed: a client of version 1 runs on it with the broker's own defaults."
    ),
    "a root whose file is of version 1 is not closed either": (
        "Nor is a root whose file is of version 1, which that client reads as it always did."
    ),
    "the sweep of a client of version 1 reads no lease, so it deletes the device of a dead ticket whatever lease names it": (
        "That client's sweep reads no lease, so it deletes the device of a dead ticket whatever lease names it."
    ),
    "a client of version 2 makes a lease only on a root whose configuration names the setting, which configure writes": (
        "A client of version 2 therefore makes a lease only on a root whose configuration names the setting, "
        "which `configure` of version 2 writes:"
    ),
    "a drive start on any other root is refused before it waits for a slot, runs its command or starts a sweep": (
        "a `drive start` on any other root is refused, before it waits for a slot, runs its command or starts a sweep,"
    ),
    "that refusal exits with the code of a configuration it cannot use and the line that says to run configure first": (
        f"and exits {protocol.EXIT_CONFIG} with the line of \"Lines on stderr\" that says to run `configure` first."
    ),
    "a value added to a field of a lease is a breaking change, since an earlier client reads the lease as a record it cannot read": (
        "So is a value added to a field of a lease: an earlier client reads the lease as a record that cannot be read."
    ),
    "the value version 3 added is one that version 2's disposition has not": (
        f"a lease's `disposition` may be `{protocol.CHANGED_VERSION_3}`, which version 2's may not,"
    ),
    "a lease of that disposition that no session holds is kept as a release record": (
        "and a lease of that disposition that no session holds is kept as a release record"
    ),
    "that is a breaking change, since a client of version 2 reads such a lease as a record it cannot read": (
        "That is a breaking change, since a client of version 2 reads such a lease as a record that cannot be "
        "read as a lease."
    ),
    "a record of version 2 is a record of version 3, so there is no migration": (
        "It needs no migration: a record of version 2 is a record of version 3."
    ),
    "a client of version 2 lists the record among the unreadable records": (
        "The drain is that reading: a client of version 2 lists the record among the unreadable records"
    ),
    "a client of version 2 leaves the device of such a record alone and never clears the record": (
        ", leaves the device it names alone, and never clears it."
    ),
    "a lease of the disposition shutdown has one field more than version 2's, as a part of the form of version 3, and a lease of the disposition delete is the record version 2 made": (
        "A lease of that disposition has one field more than a lease of version 2 has, "
        f"`{protocol.LEASE_BOOTED_AT}`, as a part of the form that version 3 gives it: it adds nothing to what the "
        f"change breaks, and a lease whose disposition is `{protocol.DISPOSITION_DELETE}` has no such field and is the "
        "record version 2 made."
    ),
    "the lines of the deletion log of the action shutdown are an addition, which a client of version 2 passes over": (
        f"The deletion log also gets lines of the action `{protocol.ACTION_SHUTDOWN}`, which are an addition: a client "
        "of version 2 reads the lines of the action it writes, and passes over the rest."
    ),
    "the event of the sweep log that version 3 added is an addition, since no client reads a line of the log by its event": (
        f"The sweep log also gets the event `{protocol.EVENT_LEFT_BOOTED}`, which is an addition too: no client reads a "
        "line of the sweep log by its event."
    ),
    "the wait limit keeps the version and is neither an addition nor a breaking change, a word of the command line that no record carries and that adds no record, file or directory to the state root and changes none": (
        f"The `{protocol.WAIT_LIMIT_OPTION}` option of \"Verbs\" keeps the version, and is neither an addition nor a "
        "breaking change: it is a word of the command line that no record carries, and it adds no record, file or "
        "directory to the state root and changes none, so a client that has it and one that has not share a root as "
        "they did before."
    ),
    "the kept place keeps the version and is an addition": (
        'The kept place of "A kept place" keeps the version and is an addition.'
    ),
    "its file is one that no earlier client reads or writes": (
        f"Its file, `{protocol.STATE_DIRECTORY}/{protocol.PLACES_FILE}`, is a file that no earlier client reads or writes,"
    ),
    "it leaves every record an earlier client reads or writes as it was, in form and in place": (
        "and it leaves every record an earlier client does read or write as it was, in form and in place:"
    ),
    "a ticket that takes a place has the fields of any ticket and an arrival that is an epoch second, which an earlier client reads as the arrival of any other ticket": (
        "a ticket that takes a place has the fields of any ticket and an `arrived` that is an epoch second, which an "
        "earlier client reads as the arrival of any other ticket."
    ),
    "it needs no migration or drain": "So it needs no migration or drain.",
    "a client that predates it keeps no place, takes none and leaves the file as it finds it": (
        "A client that predates it keeps no place, takes none and leaves the file as it finds it,"
    ),
    "a client that has it reads a root with no such file as a root with no places": (
        "and a client that has it reads a root with no such file as a root with no places."
    ),
}


def check_client_version(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "Version")
    stated = re.search(r"The protocol's version is (\d+)\.", block)
    if stated is None:
        raise Missing("no version is stated")
    compare(found, "the version", {"number": int(stated.group(1))}, {"number": protocol.PROTOCOL_VERSION})
    joined = re.search(r"Joined in version 1: (.*?)\.(?: |$)", flat(block))
    if joined is None:
        raise Missing("the version's section does not say what joined version 1")
    compare(
        found,
        "joined in version 1",
        {"paths": tuple(spans(joined.group(1)))},
        {"paths": protocol.JOINED_VERSION_1},
    )
    joined_two = re.search(r"Joined in version 2: (.*?)\.(?: |$)", flat(block))
    if joined_two is None:
        raise Missing("the version's section does not say what joined version 2")
    compare(
        found,
        "joined in version 2",
        {"paths": tuple(spans(joined_two.group(1)))},
        {"paths": protocol.JOINED_VERSION_2},
    )
    joined_three = re.search(r"Joined in version 3: (.*?)\.(?: |$)", flat(block))
    if joined_three is None:
        raise Missing("the version's section does not say what joined version 3")
    compare(
        found,
        "joined in version 3",
        {"paths": tuple(spans(joined_three.group(1)))},
        {"paths": protocol.JOINED_VERSION_3},
    )
    changed = re.search(r"Changed in version 2: the configuration has the setting `(\w+)`", flat(block))
    if changed is None:
        raise Missing("the version's section does not say what version 2 changed in the configuration")
    compare(
        found,
        "changed in version 2",
        {"setting": changed.group(1)},
        {"setting": protocol.CHANGED_VERSION_2},
    )
    changed_three = re.search(r"Changed in version 3: a lease's `disposition` may be `(\w+)`", flat(block))
    if changed_three is None:
        raise Missing("the version's section does not say what version 3 changed in a lease")
    compare(
        found,
        "changed in version 3",
        {"disposition": changed_three.group(1)},
        {"disposition": protocol.CHANGED_VERSION_3},
    )
    prose = flat(block)
    for rule, words in VERSION_RULES.items():
        if words not in prose:
            found.append(f"the version's section does not say that {rule}: {words!r}")
    return found


DRIVE_VERBS = tuple(f"{protocol.VERB_DRIVE} {action}" for action in protocol.DRIVE_ACTIONS)
DRIVE_START_VERB = f"{protocol.VERB_DRIVE} {protocol.DRIVE_START}"
DRIVE_ATTACH_VERB = f"{protocol.VERB_DRIVE} {protocol.DRIVE_ATTACH}"
DRIVE_END_VERB = f"{protocol.VERB_DRIVE} {protocol.DRIVE_END}"
# What the row of `drive start`, and that of `drive attach`, say of a state root whose configuration does not name
# the lease cap.
DRIVE_START_REFUSED = (
    f"on a state root whose configuration does not name `{protocol.KEY_LEASE_CAP}` it is refused first"
)


def _verb_of(usage: str) -> str:
    """A verb's name from its row of "Verbs": the first word of its usage, and for `drive` its action too."""
    words = usage.split()
    return " ".join(words[:2]) if words[0] == protocol.VERB_DRIVE else words[0]


def check_client_verbs(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "Verbs"), 9)
    usage = {_verb_of(span_of(row[0])): row for row in rows}
    code_verbs = {
        protocol.VERB_RUN,
        protocol.VERB_CONFIGURE,
        protocol.VERB_STATUS,
        protocol.VERB_SWEEP,
        protocol.VERB_HELP,
        *DRIVE_VERBS,
    }
    compare(found, "verb", {v: True for v in usage}, {v: True for v in code_verbs})
    runs = {
        protocol.VERB_RUN: (protocol.CLASS_BATCH, protocol.KIND_TEST),
        DRIVE_START_VERB: (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP),
        DRIVE_ATTACH_VERB: (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP),
    }
    for verb, wanted in runs.items():
        if verb in usage:
            made = re.search(r"as an? (\w+) run of kind `(\w+)`", usage[verb][1])
            if made is None:
                raise Missing(f"the row of {verb} does not say what run it makes of its command")
            compare(found, f"the run of {verb}", {"class and kind": made.groups()}, {"class and kind": wanted})
    for verb in (DRIVE_START_VERB, DRIVE_ATTACH_VERB):
        if verb in usage and DRIVE_START_REFUSED not in usage[verb][1]:
            found.append(
                f"the row of {verb} does not say that it is refused first when the cap is not named: "
                f"{DRIVE_START_REFUSED!r}"
            )
    if DRIVE_END_VERB in usage:
        waits = re.search(r"waiting up to (\d+) seconds", usage[DRIVE_END_VERB][1])
        if waits is None:
            raise Missing("the row of drive end does not say how long it waits for a sweep")
        compare(found, "drive end wait", {"seconds": int(waits.group(1))}, {"seconds": protocol.SWEEP_WAIT_SECONDS})
    if protocol.VERB_CONFIGURE in usage:
        options = set(re.findall(r"--[a-z-]+", span_of(usage[protocol.VERB_CONFIGURE][0])))
        wanted = {"--" + key.replace("_", "-") for key in protocol.CONFIG_KEYS}
        compare(found, "configure option", {o: True for o in options}, {o: True for o in wanted})
    if protocol.VERB_STATUS in usage:
        options = set(re.findall(r"--[a-z-]+", span_of(usage[protocol.VERB_STATUS][0])))
        compare(found, "status option", {o: True for o in options}, {protocol.STATUS_JSON_OPTION: True})
        if "the leases" not in usage[protocol.VERB_STATUS][1]:
            found.append("the row of status does not say that it prints the leases")
    if protocol.VERB_SWEEP in usage:
        options = set(re.findall(r"--[a-z-]+", span_of(usage[protocol.VERB_SWEEP][0])))
        compare(found, "sweep option", {o: True for o in options}, {protocol.SWEEP_NO_WAIT_OPTION: True})
        waits = re.search(r"waits up to (\d+) seconds", usage[protocol.VERB_SWEEP][1])
        if waits is None:
            raise Missing("the sweep verb's row does not say how long it waits")
        compare(found, "sweep wait", {"seconds": int(waits.group(1))}, {"seconds": protocol.SWEEP_WAIT_SECONDS})
    if protocol.VERB_HELP in usage:
        compare(
            found,
            "help flags",
            {"flags": tuple(spans(usage[protocol.VERB_HELP][1]))},
            {"flags": protocol.HELP_FLAGS},
        )
    return found


# What the verbs' section says of the wait limit, in the words it says it in: the rule, and the words. The option,
# the range, the default, the exit code and the line are the code's, which `check_client_wait_limit` compares. A case
# in `test_conformance_wait_limit` drives each.
WAIT_LIMIT_OPTION = protocol.WAIT_LIMIT_OPTION
WAIT_LIMIT_RULES = {
    "the three verbs that wait for a grant take the option, which is the most seconds the call waits for its grant": (
        f"`run`, `drive start` and `drive attach` take one option, `{WAIT_LIMIT_OPTION} SECONDS`, which is the most "
        "seconds the call waits for its grant."
    ),
    "the option is the first word after the verb, and after start or attach for drive": (
        "It is the first word after the verb, after `start` or `attach` for `drive`:"
    ),
    "the option after a `--`, or after the first word of a command, is a word of the command": (
        f"a `{WAIT_LIMIT_OPTION}` after a `--`, or after the first word of a command, is a word of the command,"
    ),
    "the option after the device of an attach is refused": "and one after the device of an attach is refused.",
    "a first word that begins with the option and an equals sign is never the command, and is a usage error that names the form to write": (
        f"A first word that begins with `{WAIT_LIMIT_OPTION}=`, as `{WAIT_LIMIT_OPTION}=5` does, is never the command: "
        f"it is a usage error that names the form to write, `{WAIT_LIMIT_OPTION} SECONDS`, with the number as a word "
        "of its own."
    ),
    "the value is written with the digits 0 to 9 and nothing else": (
        "written with the digits 0 to 9 and nothing else, and"
    ),
    "an option with no value, another text or a number out of range is a usage error": (
        f"a `{WAIT_LIMIT_OPTION}` with no value, with any other text, or with a number out of that range is a usage "
        "error, which exits"
    ),
    "the usage error is made before the environment is read": (
        " before the environment is read. Without the option the limit is the timeout,"
    ),
    "without the option the limit is the timeout, which is the most the option allows": (
        " seconds, which is the most the option allows."
    ),
    "the option is of the command line alone: no variable and no setting gives it": (
        "The option is a word of the command line alone: no environment variable and no setting of the configuration "
        "gives it."
    ),
    "the wait limit takes the timeout's place": "The wait limit takes the timeout's place.",
    "the seconds count from the first attempt of the call, and are read after each attempt that failed": (
        "The seconds count from the first attempt of the call, and are read after each attempt that failed,"
    ),
    "a call that waits again waits for what is left of its limit": (
        "so a call that waits again, as a `drive attach` does when a lease takes the simulator between two waits, waits "
        "for what is left of its limit."
    ),
    "the limit counts the call's time from its first attempt, including any time spent between waits, so that a wait that begins with the limit used up gives up at its first failed attempt": (
        "The limit counts the call's time from its first attempt, including any time spent between waits, such as the "
        "boot of an attach that finds its simulator held again: a wait that begins with the limit used up gives up at "
        "its first failed attempt."
    ),
    "the line of a repeat says the seconds counted at its attempt, from the first attempt of the call, in a second wait as in the first": (
        f"The line of a repeat, `{protocol.LINE_STILL_WAITING}`, says the seconds counted at its attempt, from the "
        "first attempt of the call, in a second wait as in the first;"
    ),
    "the marks of the repeats are those of the lock protocol, taken from the first attempt of each wait": (
        "its marks are those of `LOCK-PROTOCOL.md` section 5.1, taken from the first attempt of each wait."
    ),
    "the wait gives up after the first failed attempt at which the seconds counted have reached the limit": (
        "The wait gives up after the first failed attempt at which the seconds counted have reached the limit,"
    ),
    "a limit that is not a multiple of the poll period ends the wait at the next poll after it": (
        "so a limit that is not a multiple of the poll period ends the wait at the next poll after it."
    ),
    "a call that gives up prints the line of giving up, with the seconds counted at that attempt": (
        f"A call that gives up prints the line of giving up, `{protocol.LINE_GAVE_UP}`, where `{{waited}}` is the "
        "seconds counted at that attempt."
    ),
    "the ticket of a call that gives up is let go and so is dead": (
        "Its ticket is let go and so is dead (see \"The queue\"),"
    ),
    "a call that gives up runs nothing": "it runs nothing,",
    "a call that gives up exits with the code of a wait that reached the timeout, or of an attach that gave up": (
        "and it exits with the code of \"Exit codes\" for a wait that reached the timeout, or for an attach that gave up "
        "(see \"Attaching a device\")."
    ),
    "an attempt that takes a slot or clears a ticket that needs none is a grant, whatever the seconds counted are": (
        "An attempt that takes a slot, or clears a ticket that needs none, is a grant whatever the seconds counted are, "
        "and the call goes on."
    ),
    "the wait limit bounds the wait and nothing after it": "The wait limit bounds the wait and nothing after it:",
    "a command that has been granted its slot runs to the run limit": (
        "a command that has been granted its slot runs to the run limit,"
    ),
    "the boot of an attach runs to its own limit": "and the boot of an attach to its own limit.",
}

# What the attach's section says of the wait limit, in the words it says it in: the rule, and the words.
WAIT_LIMIT_ATTACH_RULES = {
    "an attach counts its wait limit from its first attempt over all its waits": (
        "An attach that has a wait limit (see \"Verbs\") counts it from its first attempt over all its waits,"
    ),
    "its wait ends at the first of the limit and the bound, when it has one": (
        "and its wait ends at the first of the limit and the bound, when it has one."
    ),
    "when the limit ends the wait the attach leases nothing and prints the line of giving up": (
        "When the limit ends the wait the attach leases nothing and prints the line of giving up,"
    ),
    "the attach exits with the code of an attach that gave up when the simulator was held at its last attempt, and with the code of the timeout when it was not": (
        "and it exits with the code of \"Exit codes\" for an attach that gave up when the simulator was held at its last "
        "attempt, and with the code of the timeout when it was not."
    ),
    "the boot of a simulator that is not booted runs under its own limit, whatever the wait limit is": (
        "The boot of a simulator that is not booted runs under its own limit, whatever the wait limit is."
    ),
}

# What the rows of the two exit codes that the wait limit can end a wait with say of it, in the words they say it in:
# the code, the rule and the words.
WAIT_LIMIT_EXIT_RULES = {
    protocol.EXIT_TIMEOUT: (
        "the wait limit ends a wait with the code of the timeout",
        "the wait reached the timeout, or the wait limit of the call, and the command did not run",
    ),
    protocol.EXIT_ATTACH_HELD: (
        "the wait limit ends an attach's wait for a held simulator with the code of an attach that gave up",
        ", or at the wait limit of the call when that came first, and leased nothing",
    ),
}

WAIT_LIMIT_CONFIGURATION_WORDS = (
    "a call takes its own limit on its wait, in place of the timeout, from its command line alone (see \"Verbs\")."
)

# What the stderr lines' section says of the waiting lines of a call that has a wait limit.
WAIT_LIMIT_LINES_WORDS = (
    "with the seconds of the last two counted as \"Verbs\" says for a call that has a wait limit."
)


def check_client_wait_limit(text: str) -> List[str]:
    """The wait limit's option, range, default and line against the code, and what the file says of it in words."""
    found: List[str] = []
    verbs = section(text, "Verbs")
    prose = flat(verbs)
    for rule, words in WAIT_LIMIT_RULES.items():
        if words not in prose:
            found.append(f"the verbs' section does not say of the wait limit that {rule}: {words!r}")
    attach = flat(section(text, "Attaching a device"))
    for rule, words in WAIT_LIMIT_ATTACH_RULES.items():
        if words not in attach:
            found.append(f"the attach's section does not say of the wait limit that {rule}: {words!r}")
    if WAIT_LIMIT_CONFIGURATION_WORDS not in flat(section(text, "The configuration")):
        found.append(
            f"the configuration's section does not say that a call may give its own wait limit: "
            f"{WAIT_LIMIT_CONFIGURATION_WORDS!r}"
        )
    if WAIT_LIMIT_LINES_WORDS not in flat(section(text, "Lines on stderr")):
        found.append(
            f"the stderr lines' section does not say how a wait limit counts the seconds of the waiting lines: "
            f"{WAIT_LIMIT_LINES_WORDS!r}"
        )
    exits = first_table(section(text, "Exit codes"), 15)
    for code, (rule, words) in WAIT_LIMIT_EXIT_RULES.items():
        rows = [row for row in exits if row[0] == str(code)]
        if len(rows) != 1:
            found.append(f"exit {code}: one row was expected, and {len(rows)} found")
        elif words not in rows[0][1]:
            found.append(f"exit {code}: the row does not say that {rule}: {words!r}")
    stated: Dict[str, Tuple[str, object]] = {
        "option": (r"take one option, `(--[a-z-]+) SECONDS`", WAIT_LIMIT_OPTION),
        "least": (r"`SECONDS` is a whole number from (\d+) to \d+", protocol.MIN_WAIT_LIMIT_SECONDS),
        "most": (r"`SECONDS` is a whole number from \d+ to (\d+)", protocol.MAX_WAIT_LIMIT_SECONDS),
        "default": (r"Without the option the limit is the timeout, (\d+) seconds", protocol.TIMEOUT_SECONDS),
        "usage code": (r"is a usage error, which exits (\d+)", protocol.EXIT_USAGE),
        "line": (r"the line of giving up, `([^`]+)`", protocol.LINE_GAVE_UP),
    }
    shown: Dict[str, object] = {}
    for name, (pattern, wanted) in stated.items():
        match = re.search(pattern, prose)
        if match is None:
            found.append(f"wait limit {name}: the verbs' section says nothing like {pattern!r}")
        else:
            shown[name] = int(match.group(1)) if isinstance(wanted, int) else match.group(1)
    compare(found, "wait limit", shown, {name: wanted for name, (_, wanted) in stated.items() if name in shown})
    takes = {
        protocol.VERB_RUN: True,
        DRIVE_START_VERB: True,
        DRIVE_ATTACH_VERB: True,
        f"{protocol.VERB_DRIVE} {protocol.DRIVE_RENEW}": False,
        DRIVE_END_VERB: False,
    }
    usage = {_verb_of(span_of(row[0])): span_of(row[0]) for row in first_table(verbs, 9)}
    options = {
        verb: set(re.findall(r"--[a-z-]+", usage[verb])) for verb in takes if verb in usage
    }
    compare(
        found,
        "wait limit option of a verb",
        {verb: sorted(shown_options) for verb, shown_options in options.items()},
        {verb: [WAIT_LIMIT_OPTION] if wanted else [] for verb, wanted in takes.items() if verb in usage},
    )
    return found


def check_client_environment(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "The environment"), 6)
    variables = {span_of(row[0]): row for row in rows}
    code = {
        protocol.STATE_ROOT_SETTING,
        protocol.HOME_VARIABLE,
        protocol.PWD_VARIABLE,
        protocol.SESSION_VARIABLE,
        protocol.FAMILY_VARIABLE,
        protocol.IGNORED_VARIABLE_PREFIX + "*",
    }
    compare(found, "variable", {v: True for v in variables}, {v: True for v in code})
    session = variables.get(protocol.SESSION_VARIABLE)
    if session is not None and "parent process" not in session[1]:
        found.append("the session variable's row does not say that the parent process stands in for it")
    home = variables.get(protocol.HOME_VARIABLE)
    if home is not None:
        compare(
            found,
            "the default state root",
            {"path": spans(home[1])[0] if spans(home[1]) else None},
            {"path": "/".join(protocol.DEFAULT_ROOT_PARTS)},
        )
    family = variables.get(protocol.FAMILY_VARIABLE)
    if family is not None and str(protocol.EXIT_FAMILY_DISAGREES) not in family[1]:
        found.append(f"the family variable's row does not give the code {protocol.EXIT_FAMILY_DISAGREES}")
    return found


def check_client_root(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "The state root"), 12)
    code = {
        protocol.CONFIG_FILE,
        f"{protocol.FAMILY_DIRECTORY}/{protocol.FAMILY_FILE}",
        protocol.STATE_DIRECTORY,
        f"{protocol.STATE_DIRECTORY}/{protocol.LAST_DECISION_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.TICKETS_DIRECTORY}",
        f"{protocol.STATE_DIRECTORY}/{protocol.HISTORY_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.PLACES_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.SWEEP_LOCK_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.DELETION_LOG_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.SWEEP_LOG_FILE}",
        f"{protocol.STATE_DIRECTORY}/{protocol.LEASES_DIRECTORY}",
        f"{protocol.STATE_DIRECTORY}/{protocol.LEASE_LOCK_FILE}",
    }
    compare(found, "root path", {span_of(r[0]): True for r in rows}, {p: True for p in code})
    return found


def check_client_exit_codes(text: str) -> List[str]:
    phrases = {
        "is not one the client takes": "EXIT_USAGE",
        "the wait reached": "EXIT_TIMEOUT",
        "cannot be read, written or used": "EXIT_CONFIG",
        "is not the state root's family": "EXIT_FAMILY_DISAGREES",
        "ran over the run limit": "EXIT_RUN_LIMIT",
        "other than a missing file": "EXIT_CANNOT_EXECUTE",
        "a file is missing": "EXIT_NOT_FOUND",
        "ran no sweep": "EXIT_SWEEP_NOT_RUN",
        "found no live lease": "EXIT_RECLAIMED",
        "is still there after its sweep": "EXIT_NOT_ENDED",
        "refused its simulator": "EXIT_ATTACH_REFUSED",
        "gave up waiting": "EXIT_ATTACH_HELD",
    }
    table = first_table(section(text, "Exit codes"), 15)
    found = exit_codes(table, phrases, "exit")
    config = [row for row in table if row[0] == str(protocol.EXIT_CONFIG)]
    if config and "scratch directory cannot be made" not in config[0][1]:
        found.append(f"exit {protocol.EXIT_CONFIG}: the row does not name a scratch directory that cannot be made")
    refused = (
        "a `drive start` or a `drive attach` found a state root whose configuration does not name the lease cap"
    )
    if config and refused not in config[0][1]:
        found.append(
            f"exit {protocol.EXIT_CONFIG}: the row does not name a drive start or a drive attach that finds the lease "
            "cap not named"
        )
    found.extend(_sweep_exit_codes(table))
    found.extend(_drive_exit_codes(table))
    found.extend(_attach_exit_codes(table))
    return found


def _drive_exit_codes(table: Sequence[Row]) -> List[str]:
    """What the row of the code of a `drive end` that left its lease says of the wait for the sweep lock."""
    rows = [row for row in table if "is still there after its sweep" in row[1]]
    if len(rows) != 1:
        raise Missing(f"one row of the code of a lease that is still there was expected, and {len(rows)} found")
    waits = re.search(r"no sweep took the sweep lock in (\d+) seconds", rows[0][1])
    if waits is None:
        raise Missing("the row of the code of a lease that is still there does not say how long the sweep lock was waited for")
    found: List[str] = []
    compare(found, "drive end wait in its code", {"seconds": int(waits.group(1))}, {"seconds": protocol.SWEEP_WAIT_SECONDS})
    return found


def _attach_exit_codes(table: Sequence[Row]) -> List[str]:
    """What the rows of the two codes of a `drive attach` say: the sweep it waits after a lease's deadline, and what
    the code of a lease that is left says of a release record."""
    rows = [row for row in table if "gave up waiting" in row[1]]
    if len(rows) != 1:
        raise Missing(f"one row of the code of an attach that gave up was expected, and {len(rows)} found")
    waits = re.search(r"one sweep \((\d+) seconds\) after the deadline", rows[0][1])
    if waits is None:
        raise Missing("the row of the code of an attach that gave up does not say how long after the deadline it waits")
    found: List[str] = []
    compare(found, "attach wait in its code", {"seconds": int(waits.group(1))}, {"seconds": protocol.SWEEP_WAIT_SECONDS})
    left = [row for row in table if "is still there after its sweep" in row[1]]
    if left and "unless the record has become a release record" not in left[0][1]:
        found.append(f"exit {protocol.EXIT_NOT_ENDED}: the row does not say that a release record is no lease that is left")
    return found


# What the sweep's row of the exit codes says of the steps that a shutdown and a release do not finish, in the words
# it says it in: the rule, and the words. A case in `test_conformance_shutdown` drives each.
SWEEP_EXIT_RULES = {
    "a deletion or a shutdown that did not happen is the deletion step": (
        f"plus {protocol.STEP_DELETIONS} when a deletion or a shutdown it meant to make did not happen"
    ),
    "a lease that is not released is a record that is still there": (
        f"and plus {protocol.STEP_REMOVALS} when a record or a scratch directory it meant to remove, or a lease it "
        "meant to release, is still there"
    ),
}


def _sweep_exit_codes(table: Sequence[Row]) -> List[str]:
    """The one row that gives a range of codes, the sweep's, against the steps the code gives bits to."""
    found: List[str] = []
    ranges = [row for row in table if re.fullmatch(r"\d+ to \d+", row[0])]
    if len(ranges) != 1:
        raise Missing(f"one row of a range of codes was expected, and {len(ranges)} found")
    row = ranges[0]
    low, high = (int(number) for number in row[0].split(" to "))
    everything = protocol.EXIT_SWEEP + sum(protocol.SWEEP_STEPS)
    compare(found, "sweep exit codes", {"range": (low, high)}, {"range": (protocol.EXIT_SWEEP + 1, everything)})
    stated = {
        "base": (r"did not finish: (\d+) plus", protocol.EXIT_SWEEP),
        "listing": (r"plus (\d+) when a listing", protocol.STEP_LISTING),
        "deletions": (r"plus (\d+) when a deletion", protocol.STEP_DELETIONS),
        "removals": (r"plus (\d+) when a record", protocol.STEP_REMOVALS),
        "nothing finished": (r"exits (\d+)$", everything),
    }
    doc: Dict[str, object] = {}
    for name, (pattern, _) in stated.items():
        number = re.search(pattern, row[1])
        if number is None:
            raise Missing(f"the sweep's row of exit codes gives no number for its {name}")
        doc[name] = int(number.group(1))
    compare(found, "sweep step", doc, {name: number for name, (_, number) in stated.items()})
    for rule, words in SWEEP_EXIT_RULES.items():
        if words not in flat(row[1]):
            found.append(f"the sweep's row of exit codes does not say that {rule}: {words!r}")
    return found


def check_client_devices(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "The name and the scratch directory")
    prose = flat(block)
    name = re.search(
        r"is the prefix `([^`]+)` and the identifier of the run's ticket, which is (\d+) lowercase hexadecimal digits",
        prose,
    )
    if name is None:
        raise Missing("the name of a device is not described")
    compare(
        found,
        "device name",
        {"prefix": name.group(1), "digits": int(name.group(2))},
        {"prefix": protocol.DEVICE_PREFIX, "digits": protocol.TICKET_ID_DIGITS},
    )
    parent = re.search(r"scratch directory is the device's name in `([^`]+)`", prose)
    if parent is None:
        raise Missing("the scratch directory's place is not described")
    compare(found, "scratch parent", {"path": parent.group(1)}, {"path": protocol.SCRATCH_PARENT})
    limits = re.search(r"at most (\d+) bytes, so that at least (\d+) of the (\d+) bytes", prose)
    if limits is None:
        raise Missing("the scratch path's length is not limited")
    compare(
        found,
        "scratch path",
        {"limit": int(limits.group(1)), "room": int(limits.group(2)), "socket": int(limits.group(3))},
        {
            "limit": protocol.SCRATCH_PATH_LIMIT,
            "room": protocol.SOCKET_PATH_LIMIT - protocol.SCRATCH_PATH_LIMIT,
            "socket": protocol.SOCKET_PATH_LIMIT,
        },
    )
    rows = first_table(block, len(protocol.HANDED_VARIABLES))
    listed = [span_of(row[0]) for row in rows]
    if listed != list(protocol.HANDED_VARIABLES):
        found.append(f"handed variables are listed as {listed}, and the code hands {list(protocol.HANDED_VARIABLES)}")
    for row in rows:
        if span_of(row[0]) == protocol.VARIABLE_DEVICE_PREFIX and spans(row[1]) != [protocol.DEVICE_PREFIX]:
            found.append(f"the row of {protocol.VARIABLE_DEVICE_PREFIX} gives {spans(row[1])}, not the device prefix")
    return found


# What the file says of a lease that has no number in it for a check to compare: the rule, and the
# words the file states it in. A case in `test_conformance_leases` drives each.
LEASE_RULES = {
    "a lease is live before its deadline and not at it": (
        "is live while the time is before its deadline, and is not live at its deadline or after it"
    ),
    "a lease that is not live is never made live again": "is never made live again",
    "the time of a change is read once the lock is held": "is read once the lock is held",
    "a record is replaced whole": "A record is replaced whole",
    "a device has one lease": "A device is given one lease",
    "a record that cannot be read is changed by no client": "no change touches a record that cannot be read as a lease",
}

# What the leases' section says of a lease whose disposition is `shutdown` and of the release record it
# becomes, in the words it says it in: the rule, and the words. A case in `test_conformance_attach` drives each.
SHUTDOWN_LEASE_RULES = {
    "a lease of the disposition shutdown keeps a device that is not the broker's to delete": (
        "keeps a device that is not the broker's to delete: one that existed before the lease did, which bears no "
        "prefix, and which is shut down and never deleted"
    ),
    "such a lease that is not live is released, not cleared, with the lock held and only when it is the record that was read": (
        "When such a lease is not live it is not cleared but released, with the flock on "
        f"`{protocol.STATE_DIRECTORY}/{protocol.LEASE_LOCK_FILE}` held, if it is still the record that was read, into a "
        "release record"
    ),
    "a release record is a lease of the same device that no session holds, with empty fields and an empty command": (
        "A release record is a lease of the same device that no session holds: its `ticket`, `session` and `cwd` are "
        "empty strings, its `command` is an empty list, its `disposition` is "
        f"`{protocol.DISPOSITION_SHUTDOWN}`"
    ),
    "a lease of the disposition shutdown has a field that the other has not, which is empty while a session holds the lease and in a release record is the device's boot time": (
        f"A lease of this disposition has a field that a lease of the other has not, `{protocol.LEASE_BOOTED_AT}`: it is "
        "an empty string while a session holds the lease, and in a release record it is the time the listing gave for "
        "the device's last boot when the record was made (see \"The sweep\")"
    ),
    "while a release record is live a client that makes a lease of the device takes it over whole, with the lock held, and the device needs no start": (
        "While a release record is live the device is left as it is, and a client that makes a lease of that device "
        "takes the record over, with the lock held, replacing it whole; the device needs no start"
    ),
    "a release record that is not live is not taken over, so that a take-over and a shutdown never meet": (
        "A release record that is not live is not taken over, however little time has passed since its deadline: "
        "from the deadline on only a sweep acts on it, so that a take-over and a shutdown never meet"
    ),
    "a lease that a session holds is not taken over, live or not": (
        "A lease that a session holds is not taken over either, live or not: it stands in the way until it has been "
        "released"
    ),
    "a release record is no lease to renew or to end": (
        "A release record is no lease to renew or to end: a `drive renew` or a `drive end` of its device finds no "
        "live lease"
    ),
    "a lease of that disposition whose device is gone is cleared, as any lease that is not live is": (
        "A lease of this disposition whose device is gone is cleared, as any lease that is not live is"
    ),
}

# What the leases' section says of the drive verbs and a lease, in the words it says it in: the rule, and
# the words. A case in `test_conformance_drive` drives each.
DRIVE_RULES = {
    "a drive start makes its lease once its command has exited 0": "Once its command has exited 0,",
    "it makes the lease before the client lets the ticket go": (
        "and before the client lets the run's ticket go, it writes the lease of the run's device"
    ),
    "the lease's ticket, session, cwd and command are the ticket's": (
        "`ticket`, `session`, `cwd` and `command` are the ticket's"
    ),
    "the lease's disposition is the one that deletes": "its `disposition` is `delete`",
    "the lease's deadline is the cap from the time the client makes it": (
        f"its deadline is the lease cap, the setting `{protocol.KEY_LEASE_CAP}`, from the time the client makes it"
    ),
    "the ticket owns the device until the lease does": "the ticket's flock until the lease is there, and the lease after",
    "a command that exits with another status leaves no lease": (
        "A command that exits with any other status leaves no lease, and its device is the device of a dead ticket"
    ),
    "a lease holds no slot": "A lease holds no slot, so the run's slot is free again once its command has ended",
    "a renewal moves the deadline to the cap from now": (
        "`drive renew` moves the deadline of a live lease to the lease cap from now"
    ),
    "an end makes a live lease due and runs a sweep": (
        "`drive end` makes a live lease due, by setting its deadline to now, and runs a sweep"
    ),
    "the sweep of an end deletes the device and clears the lease": "which deletes the lease's device and clears the lease",
    "an end is made when the lease's record is gone, whichever sweep removed it": (
        "it exits 0 when the lease's record is gone afterwards, whichever sweep removed it"
    ),
    "a lease that an end left is due and is renewed by no one": (
        "stays due like any lease that is not live, so no renewal revives it and the next sweep carries out its end"
    ),
    "neither verb waits for a slot": "Neither verb waits for a slot",
    "a lease that is not live, or none at all, is refused in the same way": (
        "Each refuses a lease that is not live, whether or not a sweep has cleared its record, and a name that no "
        "lease was made for, in the same way"
    ),
    "a drive start is refused on a root whose configuration is missing or does not name the lease cap": (
        "`drive start` is refused on a state root whose configuration is missing or does not name "
        f"`{protocol.KEY_LEASE_CAP}`, and makes no lease there"
    ),
    "neither a drive renew nor a drive end is refused for a configuration that does not name the lease cap": (
        "Neither is refused for a configuration that does not name the lease cap"
    ),
    "a drive attach is refused on such a root in the same way, before it waits for anything": (
        "A `drive attach` is refused there in the same way, before it waits for anything"
    ),
}


def check_client_leases(text: str) -> List[str]:
    found: List[str] = []
    prose = flat(section(text, "Leases"))
    stated: Dict[str, Tuple[str, object]] = {
        "lock": (r"with the flock on `([^`]+)` held", f"{protocol.STATE_DIRECTORY}/{protocol.LEASE_LOCK_FILE}"),
        "wait": (r"waits for the lock for up to (\d+) seconds", protocol.LEASE_LOCK_WAIT_SECONDS),
        "release": (r"its deadline is (\d+) seconds from the time the lock is held", protocol.RELEASE_SECONDS),
    }
    doc: Dict[str, object] = {}
    for name, (pattern, wanted) in stated.items():
        number = re.search(pattern, prose)
        if number is None:
            raise Missing(f"the leases' section says nothing like {pattern!r}")
        doc[name] = int(number.group(1)) if isinstance(wanted, int) else number.group(1)
    compare(found, "leases", doc, {name: wanted for name, (_, wanted) in stated.items()})
    for rule, words in {**LEASE_RULES, **DRIVE_RULES, **SHUTDOWN_LEASE_RULES}.items():
        if words not in prose:
            found.append(f"the leases' section does not say that {rule}: {words!r}")
    return found


# What the section of the attach says of it, in the words it says it in: the rule, and the words. A case in
# `test_conformance_attach_verb` drives each, except those of a client that is killed and of what a boot writes, which
# need a client of their own and are driven in `test_attach_process`.
ATTACH_RULES = {
    "the lease of an attach is one of the shutdown disposition, and the simulator is never deleted": (
        f"Its lease is one whose disposition is `{protocol.DISPOSITION_SHUTDOWN}` (see \"Leases\"), so the broker shuts "
        "the simulator down some time after the lease has ended, and never deletes it"
    ),
    "the device is an identifier in any letter case or a name, and the identifier is taken first": (
        "`DEVICE` is the identifier of a simulator, in any letter case, or its name. The attach reads the listing that "
        "a sweep reads (see \"The sweep\"), and takes the simulator that has the identifier, or else the one that bears "
        "the name"
    ),
    "a simulator with the prefix, a name two bear, one that none has and a listing that fails are refused": (
        f"It refuses a simulator whose name has the prefix `{protocol.DEVICE_PREFIX}`, which is one the broker made and a "
        "sweep deletes; a name that two simulators bear, which it asks to be given as an identifier; a `DEVICE` that is "
        "neither the identifier nor the name of a simulator; and a listing that does not come"
    ),
    "a refusal leases nothing, exits with its code and prints one line of the prefix and one of the texts": (
        "A refusal leases nothing, exits with the code of \"Exit codes\" for an attach that is refused, and prints one "
        "line on stderr, `sim-lock: ` and one of these texts"
    ),
    "the first look is made before a ticket or a sweep": (
        "The first look at the simulator is made before the attach makes a ticket or starts a sweep"
    ),
    "the texts name a simulator as the listing gives it, the identifiers in its order joined by a comma, and the device as given": (
        "In these texts `{name}` and `{identifier}` are a simulator's name and identifier as the listing gives them, "
        "`{prefix}` is the prefix, `{identifiers}` are the identifiers of the simulators that bear the name, in the "
        "order of the listing and joined by `, `, `{count}` is their number, `{argument}` is `DEVICE` as it was given, "
        "and `{reason}` is what the failed listing said"
    ),
    "the ticket names the device by its identifier as the listing gives it": (
        "in a ticket whose `device` is the simulator's identifier as the listing gives it"
    ),
    "the ticket needs a slot unless the simulator is booted": (
        f"The ticket's `needs_slot` is `false` when the listing shows the simulator `{protocol.STATE_BOOTED}`, and "
        "`true` when it shows it in any other state"
    ),
    "a simulator that is booted waits for its holder alone, with no slot and no CPU sample": (
        "for its holder alone, taking no slot and no CPU sample"
    ),
    "a simulator that is no longer booted once its holder is gone is waited for again as one that is not": (
        "Once nobody holds it the attach lists the simulators again, and a simulator that is no longer booted, because a "
        "sweep has shut it down meanwhile, is waited for again as one that is not"
    ),
    "a simulator that is not booted waits for its holder and then for a slot": (
        "A simulator that is not booted is waited for as any interactive run is, for its holder and then for a slot"
    ),
    "the boot runs under the slot and the wrapper as a drive start's command does": (
        "Once the ticket is admitted its command runs under the slot and the wrapper, as a `drive start`'s does"
    ),
    "the lease is made when the boot has exited 0, with the slot and the ticket still held": (
        "When the command exits 0 the attach makes its lease with the slot and the ticket still held, so that the "
        "simulator has an owner at every moment, as a drive's device has"
    ),
    "a boot that exits with another status leaves no lease and its status is the attach's": (
        "A boot that exits with another status leaves no lease, and its status is the attach's"
    ),
    "a boot over its limit is killed, and the wrapper says so in the line for the boot of an attach": (
        "A boot that runs over its limit is killed, and the wrapper says so with the line of \"Lines on stderr\" for the "
        "boot of an attach, which does not tell its reader to delete the simulator"
    ),
    "a client that is killed while the boot runs leaves the slot and the ticket held until the boot has ended, makes no lease, and the simulator it booted stays booted and is shut down by no sweep": (
        "A client that is killed while the boot runs leaves the slot and the ticket held until the boot has ended, as "
        "for any run, and makes no lease: the simulator that the boot leaves booted has none, stays booted, and is shut "
        "down by no sweep, since a sweep shuts down only the device of a release record"
    ),
    "the lease is made by taking the simulator over, and has the fields the file gives it": (
        "the attach makes its lease by taking the simulator over, with the lease lock held. The lease's `device` is the "
        "simulator's identifier, its `ticket`, `session`, `cwd` and `command` are the ticket's, its `disposition` is "
        f"`{protocol.DISPOSITION_SHUTDOWN}`, and its deadline is the lease cap from the time the attach makes it"
    ),
    "a release record that is live is replaced whole and the simulator needs no boot": (
        "A release record that is live is replaced whole, and the simulator needs no boot for it"
    ),
    "a record in the way sends the attach back to wait in a ticket of its own": (
        "A lease that a session holds, and a release record that has reached its deadline, are in the way (see "
        "\"Leases\"): the attach then waits for the simulator again, in a ticket of its own, as it did at first"
    ),
    "the wait for a lease is bounded": (
        "The wait for a lease is bounded, so that a holder that renews for ever cannot hold an attach for ever"
    ),
    "the bound is one sweep after the first deadline, or after the time the lease was found past it, and renewals move nothing": (
        "after the lease's deadline as it was when the attach first found the simulator held, or after the time the "
        "attach found the lease past its deadline, and the renewals that come later move it nowhere"
    ),
    "a simulator that a ticket is booting has no deadline and is waited for to the timeout": (
        "A simulator that a ticket is booting has no deadline: its attach waits as long as a run waits for a slot"
    ),
    "an attach that waits for a lease past its deadline starts a sweep at each attempt after the first": (
        "An attach that waits for a lease that is past its deadline starts a sweep at each of its attempts after the "
        "first (see \"The sweep\"), which carries out the end of the lease"
    ),
    "a bound that is reached leaves nothing leased and exits with the code for an attach that gave up": (
        "When the bound is reached with the simulator still held the attach leases nothing, and exits with the code of "
        "\"Exit codes\" for an attach that gave up, after the line of giving up that a run's wait prints, whose reason is "
        "the one the last attempt waited with (see \"Reasons\"): for a lease that is live it names the session that "
        "holds the simulator and the deadline its lease runs to"
    ),
    "a wait that reaches the timeout for a slot with the simulator free exits with the timeout's code": (
        "A wait that reaches the timeout for a slot, with the simulator free, exits with the code of the timeout, as a "
        "run's does"
    ),
    "a lease that is made prints the lines and exits 0": (
        "When the lease is made the attach prints the lines of \"Lines on stdout\" and exits 0"
    ),
    "a renewal moves the deadline of the lease as it moves any lease's": (
        "`drive renew` moves the deadline of its lease as it moves any lease's"
    ),
    "an end makes the lease due and the sweep releases it, the simulator staying booted and listed while the record is live": (
        "`drive end` makes the lease due, and the sweep that it runs releases the lease into a release record (see \"The "
        "sweep\"): the simulator stays booted and listed for as long as the record is live, and an attach of it in that "
        "time takes the record over with no boot"
    ),
    "once the record is not live the next sweep shuts the simulator down, clears the record and deletes nothing, unless the simulator was booted again since": (
        "Once the record is not live the next sweep shuts the simulator down, clears the record and deletes nothing, "
        "unless the simulator was booted again since (see \"The sweep\")"
    ),
    "a lease that is not live is released whichever of an end and a sweep carries out its end": (
        "A lease that is not live is released in the same way whichever of a `drive end` and a sweep carries out its end"
    ),
    "a simulator that no one has attached is left as it was found": (
        "A simulator that no one has attached is left as it was found: no sweep shuts it down or deletes it"
    ),
}

# The words of the table of the attach's refusals that name the row, against the text of the code each gives.
ATTACH_REFUSALS = {
    "bears the prefix": ("prefixed", protocol.TEXT_ATTACH_PREFIXED),
    "two simulators bear the name": ("ambiguous", protocol.TEXT_ATTACH_AMBIGUOUS),
    "no simulator has the identifier": ("none", protocol.TEXT_ATTACH_NONE),
    "cannot be listed": ("unlisted", protocol.TEXT_ATTACH_UNLISTED),
    "no tool lists simulators": ("no tool", protocol.TEXT_ATTACH_NO_TOOL),
}


def check_client_attach(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "Attaching a device")
    prose = flat(block)
    for rule, words in ATTACH_RULES.items():
        if words not in prose:
            found.append(f"the attach's section does not say that {rule}: {words!r}")
    phrases = {phrase: name for phrase, (name, _) in ATTACH_REFUSALS.items()}
    doc = keyed([(by_phrase(row[0], phrases), span_of(row[1])) for row in first_table(block, len(phrases))], "attach refusal", found)
    compare(found, "attach refusal", doc, {name: shown for name, shown in ATTACH_REFUSALS.values()})
    stated: Dict[str, Tuple[str, object]] = {
        "boot limit": (r"for no longer than (\d+) seconds", protocol.BOOT_TIMEOUT_SECONDS),
        "sweep": (r"The bound is one sweep, (\d+) seconds, after", protocol.SWEEP_WAIT_SECONDS),
        "timeout": (r"until the timeout of (\d+) seconds", protocol.TIMEOUT_SECONDS),
        "command": (
            r"whose command is `([^`]+)`",
            " ".join([*simctl.COMMAND, simctl.BOOTSTATUS, "{identifier}", simctl.BOOT_FLAG]),
        ),
    }
    shown: Dict[str, object] = {}
    for name, (pattern, wanted) in stated.items():
        match = re.search(pattern, prose)
        if match is None:
            raise Missing(f"the attach's section says nothing like {pattern!r}")
        shown[name] = int(match.group(1)) if isinstance(wanted, int) else match.group(1)
    compare(found, "attach", shown, {name: wanted for name, (_, wanted) in stated.items()})
    made = re.search(r"An attach waits as an? (\w+) run of kind `(\w+)`", prose)
    if made is None:
        raise Missing("the attach's section does not say what run an attach makes")
    compare(
        found,
        "the run of an attach",
        {"class and kind": made.groups()},
        {"class and kind": (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP)},
    )
    return found


# What the sweep's section says of a lease, in the words it says it in: the rule, and the words. A case
# in `test_conformance_leases` drives each.
SWEEP_LEASE_RULES = {
    "a lease that is live keeps a device": "and no lease that is live names it",
    "the device of a lease that is live is left": "the device of a lease that is live;",
    "a device whose lease cannot be read is left and logged": "A device whose lease's record cannot be read is left and logged in the same way",
    "the leases are read after the records and before the listing": "and then the leases, before it lists the devices",
    "the device of a lease that is not live is deleted once its ticket is dead": "A device whose lease is not live is deleted once its ticket is dead",
    "a device whose lease is not live has the reason of its deadline, or of the end of its drive when the end's own sweep deletes it": (
        "and the deletion log gives the reason `lease past its deadline`, or `drive end` for the lease that the end of its "
        "drive made due when the sweep that the end runs is the one that deletes the device"
    ),
    "a sweep that gets to the device before the end's own gives the reason of the deadline": (
        "A sweep that gets to the device first, once the end has made the lease due, gives the reason "
        "`lease past its deadline` all the same"
    ),
    "the time is read after the leases": "reads the time after it has read the leases",
    "a lease is read again before its device is deleted": (
        "before it deletes the device of a lease it reads the lease's record again, with the lease lock held"
    ),
    "a lease that changed keeps its device and its record": "it leaves the device and the lease, says so in the sweep log",
    "a lease that changed is a deletion that did not happen": "counts the deletion among those that did not happen",
    "a lease that is not live is cleared once its device is gone": "A lease that is not live and whose device is not in the latest listing is cleared first",
    "a lease is cleared only when it is the record that was read": "if it is still the record the sweep read",
    "a ticket that a lease names is not retired": "unless a lease that is live or one that cannot be read names it",
    "a record that cannot be read is never cleared": "is never retired or cleared",
}

# What the sweep's section says of the leases of a shutdown and of what a sweep shuts down, in the words it says
# it in: the rule, and the words. A case in `test_conformance_shutdown` drives each.
SWEEP_SHUTDOWN_RULES = {
    "a sweep also ends the leases of attached devices, releasing them and shutting down the device of a release record unless it was booted again, and deletes no such device": (
        "A sweep also ends the leases of attached devices: it releases them, and shuts down the device of a release "
        "record once its deadline has passed, unless the device has been booted again since, and it deletes no such "
        "device"
    ),
    "a sweep never deletes the device that a lease of the disposition shutdown names, whatever it is called": (
        f"and never one that a lease whose disposition is `{protocol.DISPOSITION_SHUTDOWN}` names, whatever it is called"
    ),
    "a listing that fails ends the sweep before it deletes, shuts down or releases anything": (
        "each end the sweep before it deletes, shuts down or releases anything"
    ),
    "the end of a lease of the disposition shutdown is no deletion": (
        f"The end of a lease whose disposition is `{protocol.DISPOSITION_SHUTDOWN}` is no deletion"
    ),
    "such a lease that is not live, with its device in the listing, is released whatever state the device is in": (
        "When such a lease is not live and its device is in the listing, whatever state the device is in, the sweep "
        "releases the lease"
    ),
    "a release reads the lease's record again with the lock held and replaces it by a release record that keeps the device as it is, and its boot time": (
        "it reads the lease's record again, with the lease lock held, and when that is still the record it read, it "
        "replaces it by a release record, which keeps the device as it is, and the device's boot time (see below)"
    ),
    "a lease that changed before its release is left, said so in the sweep log, and counted among the records not removed": (
        "When that is not the record it read, it leaves the lease, says so in the sweep log, and counts the release "
        "among the records it did not remove"
    ),
    "a release record that is not live has its device shut down when the listing shows it booted with the boot time the record kept": (
        f"A release record that is not live has its device shut down when the listing shows the device "
        f"`{protocol.STATE_BOOTED}` and gives the boot time that the record kept"
    ),
    "the record is read again, with the lock held, before the device is shut down": (
        "Before the sweep shuts the device down it reads the record again, with the lease lock held"
    ),
    "a record that changed keeps its device and its record and counts a shutdown that did not happen": (
        "it leaves the device and the record, says so in the sweep log, and counts the shutdown among the deletions "
        "that did not happen"
    ),
    "a shutdown that fails or times out leaves the device booted and the record, and the next sweep tries it again": (
        "A shutdown that fails or times out leaves the device booted and the record in place, and the next sweep "
        "tries it again"
    ),
    "a device in a state other than booted and shutdown keeps its record for the next sweep": (
        f"A device that the listing shows in a state other than `{protocol.STATE_BOOTED}` and `{protocol.STATE_SHUTDOWN}`, "
        "as one that is starting or stopping is, is left with its record for the next sweep"
    ),
    "a sweep shuts down no device but the one of a release record that is not live": (
        "A sweep shuts down no device but one that a release record that is not live names: not a booted device that "
        "no lease names, and not one whose lease a session holds or whose release record is live"
    ),
    "the boot time of a simulator is the text of its entry's lastBootedAt or else its lastUsedAt, as the listing wrote it": (
        f"The boot time of a simulator is the text of `{protocol.LISTING_BOOT_TIME_KEYS[0]}` in its entry of the "
        f"listing or, when the entry has no such text, of `{protocol.LISTING_BOOT_TIME_KEYS[1]}`, as the listing wrote it"
    ),
    "two boot times are the same when their texts are, and a sweep reads none as a time": (
        "Two boot times are the same when their texts are the same, and a sweep reads none as a time"
    ),
    "a simulator whose entry has neither as a text has no boot time, which is the same as no other, a missing one included": (
        "A simulator whose entry has neither as a text has no boot time, and no boot time is the same as another, a "
        "missing one included"
    ),
    "a device listed booted whose release record is not live is left booted when its boot time is not the one the record kept or either has none, and the record is cleared with the lock held and the sweep log says so": (
        f"A device that the listing shows `{protocol.STATE_BOOTED}`, whose release record is not live, is left booted "
        "when its boot time is not the one the record kept, and when it has none or the record kept none: it was "
        "booted again after the record was made, or a sweep cannot tell that it was not, and it is not the sweep's to "
        "shut down. The sweep says so in the sweep log and clears the record, with the lease lock held, if it is still "
        "the record it read"
    ),
    "the boot time guards against shutting down a device that someone booted again, and has limits": (
        "The boot time guards against shutting down a device that someone booted again, and has limits"
    ),
    "a boot after the deadline of an attach's lease and before the sweep that releases it is the boot the record keeps, and the device is shut down once the record is not live": (
        "A boot that someone makes after the deadline of an attach's lease and before the sweep that releases the lease "
        "is the boot that the release record keeps: the device is shut down once the record is not live"
    ),
    "a boot in the seconds between a sweep's listing and its call of the shutdown is not seen, and the device is shut down": (
        "A boot in the seconds between a sweep's listing and its call of the shutdown is not seen, and the device is "
        "shut down"
    ),
    "a boot time that changes while the device stays booted, from its use, is the same as a boot to the sweep, which leaves the device booted and clears the record": (
        "A boot time that changes while the device stays booted, from its use and not from a boot, is the same as a "
        "boot to the sweep: it leaves the device booted and clears the record, so that the guard errs toward leaving "
        "a device booted"
    ),
    "the sweep reads the states booted and shutdown only": (
        f"of which the sweep reads `{protocol.STATE_BOOTED}` and `{protocol.STATE_SHUTDOWN}` only"
    ),
    "the shutdown names the device's identifier and no other target": (
        "with the identifier its listing gave it and no other target, though the tool also takes `all` and `booted`"
    ),
    "an emulator is never shut down": "an emulator is never shut down",
    "a sweep that has deleted a device or shut one down lists again": (
        "When a sweep has deleted a device or shut one down it lists again"
    ),
    "a release record that is not live is cleared when the latest listing shows its device shut down": (
        "A release record that is not live is cleared in the same way when the latest listing shows its device "
        f"`{protocol.STATE_SHUTDOWN}`"
    ),
    "each deletion and each shutdown is logged in the deletion log": "Each deletion and each shutdown is logged in",
}


# What the sweep's section says of the verbs that start a sweep and the one that runs it, in the words it
# says it in: the rule, and the words. A case in `test_conformance_drive` drives each.
SWEEP_START_RULES = {
    "a run and a drive start start a sweep after their first attempt": (
        "A `run` or a `drive start` starts one after its first attempt to take a slot has ended and what the "
        "attempt printed is out"
    ),
    "status and a drive renew start one after their output": "`status` and `drive renew` start one after their output",
    "a drive attach starts one after its first attempt and after each later one that finds its lease past its deadline": (
        "A `drive attach` starts one after its first attempt, whether or not the attempt takes a slot, and another "
        "after each later attempt that finds the lease it waits for past its deadline"
    ),
    "a drive renew or a drive end that finds no live lease starts one after its line": (
        "A `drive renew` or a `drive end` that finds no live lease starts one after its line on stderr"
    ),
    "a drive end runs a sweep and starts none after it": "and so does `drive end`, which starts none after it",
    "the sweep of a drive end waits for the lock as the sweep verb does": (
        "the sweep that `drive end` runs waits in the same way"
    ),
}


def check_client_sweep(text: str) -> List[str]:
    found: List[str] = []
    prose = flat(section(text, "The sweep"))
    for rule, words in {**SWEEP_LEASE_RULES, **SWEEP_SHUTDOWN_RULES, **SWEEP_START_RULES}.items():
        if words not in prose:
            found.append(f"the sweep does not say that {rule}: {words!r}")
    stated: Dict[str, Tuple[str, object]] = {
        "lock": (r"holds the flock on `([^`]+)`", f"{protocol.STATE_DIRECTORY}/{protocol.SWEEP_LOCK_FILE}"),
        "wait": (r"waits for the lock for up to (\d+) seconds", protocol.SWEEP_WAIT_SECONDS),
        "listing timeout": (r"a listing after (\d+) seconds", protocol.LISTING_TIMEOUT_SECONDS),
        "deletion timeout": (r"a deletion after (\d+) seconds", protocol.DELETION_TIMEOUT_SECONDS),
        "shutdown timeout": (r"a shutdown after (\d+) seconds", protocol.SHUTDOWN_TIMEOUT_SECONDS),
    }
    doc: Dict[str, object] = {}
    for name, (pattern, wanted) in stated.items():
        number = re.search(pattern, prose)
        if number is None:
            raise Missing(f"the sweep says nothing like {pattern!r}")
        doc[name] = int(number.group(1)) if isinstance(wanted, int) else number.group(1)
    compare(found, "sweep", doc, {name: wanted for name, (_, wanted) in stated.items()})
    listing = re.search(r"`(xcrun simctl [^`]+)` lists the simulators, and `(ps [^`]+)` lists the processes", prose)
    if listing is None:
        raise Missing("the sweep does not name the commands that list the devices")
    compare(
        found,
        "sweep listing",
        {"simulators": listing.group(1), "processes": listing.group(2)},
        {
            "simulators": " ".join([*simctl.COMMAND, *simctl.LIST]),
            "processes": " ".join([*emulators.PS, *emulators.LIST]),
        },
    )
    deleting = re.search(r"deleted by `([^`]+)` with the identifier", prose)
    if deleting is None:
        raise Missing("the sweep does not name the command that deletes a simulator")
    compare(
        found,
        "sweep deletion",
        {"simulator": deleting.group(1)},
        {"simulator": " ".join([*simctl.COMMAND, simctl.DELETE])},
    )
    shutting = re.search(r"shut down by `([^`]+)` with the identifier", prose)
    if shutting is None:
        raise Missing("the sweep does not name the command that shuts down a simulator")
    compare(
        found,
        "sweep shutdown",
        {"simulator": shutting.group(1)},
        {"simulator": " ".join([*simctl.COMMAND, simctl.SHUTDOWN])},
    )
    emulator = re.search(
        r"starts with a program named `([^`]+)`, or with a program whose name starts with `([^`]+)`, "
        r"by any path that has no space in it, and has `([^`]+)` and then the device's name",
        prose,
    )
    if emulator is None:
        raise Missing("the sweep does not say what the command of an emulator is")
    compare(
        found,
        "emulator command",
        {"names": emulator.group(1, 2), "option": emulator.group(3)},
        {"names": (emulators.LAUNCHER, emulators.MACHINE_PREFIX), "option": emulators.AVD_OPTION},
    )
    return found


def check_client_configuration(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "The configuration"), len(protocol.CONFIG_KEYS))
    by_key = {span_of(row[0]): row for row in rows}
    compare(
        found,
        "setting",
        {key: True for key in by_key},
        {key: True for key in protocol.CONFIG_KEYS},
    )
    if list(by_key) != list(protocol.CONFIG_KEYS):
        found.append(f"settings are listed in the order {list(by_key)}, not {list(protocol.CONFIG_KEYS)}")
    defaults = {
        protocol.KEY_MAX_RUNS: protocol.DEFAULT_MAX_RUNS,
        protocol.KEY_SETTLE: protocol.DEFAULT_SETTLE_SECONDS,
        protocol.KEY_MIN_IDLE: protocol.DEFAULT_MIN_IDLE_PERCENT,
        protocol.KEY_LEASE_CAP: protocol.DEFAULT_LEASE_CAP_SECONDS,
    }
    compare(
        found,
        "default",
        {key: whole_number(by_key[key][2]) for key in defaults if key in by_key},
        {key: value for key, value in defaults.items() if key in by_key},
    )
    if protocol.KEY_FAMILY in by_key:
        compare(
            found,
            "default family",
            {"path": span_of(by_key[protocol.KEY_FAMILY][2])},
            {"path": f"{protocol.FAMILY_DIRECTORY}/{protocol.FAMILY_FILE}"},
        )
    if protocol.KEY_SLOTS in by_key:
        floor = re.search(r"max\((\d+), cores / (\d+)\)", by_key[protocol.KEY_SLOTS][2])
        if floor is None:
            raise Missing("the slots' default is not max(N, cores / M)")
        compare(
            found,
            "default slots",
            {"floor and cores per slot": (int(floor.group(1)), int(floor.group(2)))},
            {"floor and cores per slot": (protocol.SLOT_FLOOR, protocol.CORES_PER_SLOT)},
        )
    for key, limit in (
        (protocol.KEY_SETTLE, protocol.MAX_SETTLE_SECONDS),
        (protocol.KEY_MIN_IDLE, protocol.MAX_MIN_IDLE_PERCENT),
    ):
        if key not in by_key:
            continue
        digits = re.search(r"at most (\d+) digits", by_key[key][3])
        if digits is None:
            raise Missing(f"the range of {key} does not say how many digits")
        compare(found, "largest", {key: 10 ** int(digits.group(1)) - 1}, {key: limit})
    if protocol.KEY_LEASE_CAP in by_key:
        bounds = re.search(r"from (\d+) to (\d+)", by_key[protocol.KEY_LEASE_CAP][3])
        if bounds is None:
            raise Missing("the range of the lease cap is not 'from N to M'")
        compare(
            found,
            "lease cap range",
            {"bounds": (int(bounds.group(1)), int(bounds.group(2)))},
            {"bounds": (protocol.MIN_LEASE_CAP_SECONDS, protocol.MAX_LEASE_CAP_SECONDS)},
        )
    return found


def check_client_last_decision(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "The last decision"), len(protocol.RECORD_KEYS))
    fields = {span_of(row[0]): row for row in rows}
    if list(fields) != list(protocol.RECORD_KEYS):
        found.append(f"fields are listed as {list(fields)}, and the code writes {list(protocol.RECORD_KEYS)}")
    values = {
        protocol.RECORD_DECISION: [protocol.DECISION_ADMIT, protocol.DECISION_WAIT],
        protocol.RECORD_SLOT: ["null"],
    }
    for field, wanted in values.items():
        if field in fields and spans(fields[field][1]) != wanted:
            found.append(f"the field {field!r} says {spans(fields[field][1])}, and the code {wanted}")
    reason = fields.get(protocol.RECORD_REASON)
    if reason is not None and protocol.REASON_ADMITTED not in spans(reason[1]):
        found.append(f"the field 'reason' does not give {protocol.REASON_ADMITTED!r}")
    return found


# What the queue says of a ticket that names a device or needs no slot, in the words it says it in: the
# rule, and the words. A case in `test_conformance_device_queue` drives each.
QUEUE_DEVICE_RULES = {
    "a ticket waits for the device it names": "waits for the device as well as for its place",
    "a ticket that needs no slot waits for none": "a ticket whose `needs_slot` is `false` waits for no slot",
    "a lease holds its device until a sweep has carried out its end": (
        "while a lease keeps it, to the lease's deadline and until a sweep has carried out the end of the lease"
    ),
    "a ticket with its slot that names a device is starting it": (
        "while a ticket that has its slot and names the device is starting it"
    ),
    "a release record holds its device from its deadline": (
        "and from its deadline, until a sweep has shut the device down, by a release record"
    ),
    "a release record whose deadline has not come holds nothing": (
        "A release record whose deadline has not come holds nothing, since the next attach takes it over"
    ),
    "a ticket for a held device is in no place of the order": (
        "is in no place of the order, as one that is passed over is"
    ),
    "it waits for the holder alone": (
        "it waits for the holder alone, so no check of a slot, of the settle time or of the CPU is made for it, "
        "whatever the slots are"
    ),
    "every other ticket is placed as if it were not there": (
        "every other ticket is placed, estimated and admitted as if it were not there"
    ),
    "it keeps what its arrival gives it": (
        "It keeps what its arrival gives it, so it is in the order again at its first poll after its device is free"
    ),
    "a ticket that needs no slot is cleared": (
        "is cleared at its first poll with its device free, whatever the slots, the settle time and the CPU are"
    ),
    "a cleared ticket takes and writes nothing of a grant": (
        "it takes no slot, and no grant, history, last start or owner record is written for it"
    ),
    "the status lists the tickets in no place after the others": (
        "lists the tickets that are in no place after those that are, the oldest first"
    ),
}


def check_client_queue(text: str) -> List[str]:
    found: List[str] = []
    block = flat(section(text, "The queue"))
    for rule, words in QUEUE_DEVICE_RULES.items():
        if words not in block:
            found.append(f"the queue does not say that {rule}: {words!r}")
    stated = {
        "poll": (r"start (\d+) seconds plus the attempt's own time apart", protocol.POLL_SECONDS),
        "passed-over polls": (r"more than (\d+) poll periods", protocol.PASSED_OVER_POLLS),
        "passed-over seconds": (r"poll periods \((\d+) seconds\)", protocol.PASSED_OVER_SECONDS),
        "aging": (r"has waited (\d+) seconds", protocol.AGING_SECONDS),
        "history needed": (r"at least (\d+) runs of its kind", protocol.MIN_HISTORY_RUNS),
    }
    doc: Dict[str, object] = {}
    for name, (pattern, _) in stated.items():
        number = re.search(pattern, block)
        if number is None:
            raise Missing(f"the queue gives no number for its {name}")
        doc[name] = int(number.group(1))
    compare(found, "the queue's number", doc, {name: number for name, (_, number) in stated.items()})
    classes = re.search(r"of a class, `(\w+)` or `(\w+)`", block)
    if classes is None:
        raise Missing("the queue names no classes")
    compare(found, "class", {"names": classes.groups()}, {"names": protocol.CLASSES})
    section(text, "The order")
    section(text, "Estimates")
    if protocol.SESSION_VARIABLE not in section(text, "Session and project"):
        found.append(f"the session's section does not name {protocol.SESSION_VARIABLE}")
    return found


def check_client_ticket(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "A ticket")
    rows = first_table(block, len(protocol.TICKET_KEYS))
    fields = {span_of(row[0]): row for row in rows}
    if [span_of(row[0]) for row in rows] != list(protocol.TICKET_KEYS):
        found.append(f"ticket fields are listed as {list(fields)}, and the code writes {list(protocol.TICKET_KEYS)}")
    values = {
        protocol.TICKET_CLASS: list(protocol.CLASSES),
        protocol.TICKET_NEEDS_SLOT: ["true", "false"],
    }
    for field, wanted in values.items():
        if field in fields and spans(fields[field][1]) != wanted:
            found.append(f"the ticket field {field!r} says {spans(fields[field][1])}, and the code {wanted}")
    for field in (protocol.TICKET_DEVICE, protocol.TICKET_SLOT, protocol.TICKET_GRANTED):
        if field in fields and "null" not in spans(fields[field][1]):
            found.append(f"the ticket field {field!r} does not say when it is null")
    digits = re.search(r"(\d+) lowercase hexadecimal digits", flat(block))
    if digits is None:
        raise Missing("the ticket's identifier is not described")
    compare(found, "ticket identifier", {"digits": int(digits.group(1))}, {"digits": protocol.TICKET_ID_DIGITS})
    return found


def check_client_history(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "The history"), 2)
    fields = {span_of(row[0]): row for row in rows}
    wanted = [protocol.HISTORY_GRANTS, protocol.HISTORY_RUNS]
    if list(fields) != wanted:
        found.append(f"history fields are listed as {list(fields)}, and the code writes {wanted}")
    kept = {
        protocol.HISTORY_GRANTS: (r"latest (\d+) grants", protocol.HISTORY_GRANTS_KEPT),
        protocol.HISTORY_RUNS: (r"latest (\d+) runs", protocol.HISTORY_RUNS_KEPT),
    }
    for field, (pattern, count) in kept.items():
        if field not in fields:
            continue
        number = re.search(pattern, fields[field][1])
        if number is None:
            raise Missing(f"the history's {field} do not say how many are kept")
        compare(found, "history kept", {field: int(number.group(1))}, {field: count})
    grants = fields.get(protocol.HISTORY_GRANTS)
    if grants is not None and spans(grants[1]) != list(protocol.GRANT_KEYS):
        found.append(f"a grant is listed as {spans(grants[1])}, and the code writes {list(protocol.GRANT_KEYS)}")
    return found


# What the queue's section says of a kept place, in the words it says it in: the rule, and the words. The seconds a
# place is kept for, the timeout that bounds the age of an arrival taken and the exit codes of a call that cannot keep
# a place are the code's, in the words. A case in `test_conformance_places` drives each.
PLACE_RULES = {
    "a call that gives up keeps the place of its ticket, and the ticket of a call that is run again takes it": (
        "A call that gives up therefore keeps the place of its ticket, and the ticket of a call that is run again "
        "takes it."
    ),
    "a call keeps the place of its ticket when it prints the line of giving up, whether its wait limit, the timeout or the bound of an attach ended the wait, and in no other case": (
        'A call keeps the place of its ticket when it prints the line of giving up (see "Verbs"), whether its wait '
        "limit, the timeout or the bound of an attach ended the wait, and in no other case:"
    ),
    "a ticket that is granted a slot or cleared keeps no place, and neither does one whose client is ended by a signal or by an error": (
        "a ticket that is granted a slot or cleared keeps none, and neither does one whose client is ended by a "
        "signal or by an error."
    ),
    "a place has the session, the project, the class, the kind and the arrival of the ticket, and an end that comes the grace seconds after the second it is kept, which the call reads once it holds the gate": (
        "A place has the session, the project, the class and the kind of the ticket, its `arrived` and an `until`, "
        f"which is {protocol.PLACE_GRACE_SECONDS} seconds after the second the place is kept, which the call reads "
        "once it holds the gate."
    ),
    "a place is live before its end and is not live at it or after it": (
        "A place is live before its `until` and is not live at it or after it."
    ),
    "a ticket that is made while a live place has its session, project, class and kind takes the arrival of the place as its own, and the place is gone, so a place serves one ticket": (
        "A ticket that is made while a live place has its session, project, class and kind takes the `arrived` of "
        "the place as its own, and the place is gone, so a place serves one ticket."
    ),
    "a place that differs in the session, the project, the class or the kind is not taken": (
        "A place that differs in any of the four is not taken, and the project is one of them, so a session's runs "
        "in two projects each keep their own."
    ),
    "of several live places that have the four, the ticket takes the earliest arrival, and the one kept first when two have the same": (
        "When more than one live place has the four, the ticket takes the one with the earliest `arrived`, and the "
        "one kept first when two have the same."
    ),
    "the polled field of a ticket that took a place is the second it was made": (
        "The ticket's `polled` is the second it was made, as any ticket's is."
    ),
    "the arrival that a ticket took is the one that the order and the history read, and the one that the place of a call that gives up again keeps": (
        "The `arrived` that a ticket took is the one that the order and the history read, and the one that the place "
        "of a call that gives up again keeps, so a run that is run again at each limit ages and ranks as its first "
        "ticket would have."
    ),
    "a ticket takes no arrival older than a wait can be: the later of the arrival of the place and the second the timeout before it is made": (
        "A ticket takes no `arrived` that is older than a wait can be: it takes the later of the `arrived` of the "
        f"place and the second {protocol.TIMEOUT_SECONDS} seconds before it is made, {protocol.TIMEOUT_SECONDS} "
        "seconds being the timeout, so a run that is run again at once, for hours, carries its first `arrived` for "
        "the timeout and no longer."
    ),
    "the places are read and written under the gate, and a ticket takes its place in the hold of the gate that makes it": (
        "The places are read and written under the gate, and a ticket takes its place in the same hold of the gate "
        "that makes it."
    ),
    "a write leaves out the places that are not live, and a place that is not live is taken by no ticket whether or not it was left out": (
        "A write leaves out the places that are not live, and a place that is not live is taken by no ticket "
        "whether or not it has been left out."
    ),
    "no sweep reads or removes a place, and the status lists none": (
        "No sweep reads or removes a place, and the status lists none."
    ),
    "when the session variable is unset the session is the parent process, so a call that is run again takes the place of one that gave up only when both have the same parent process": (
        f"When `{protocol.SESSION_VARIABLE}` is unset the session is the client's parent process (see \"Session and "
        "project\"), so a call that is run again takes the place of one that gave up only when both calls have the "
        "same parent process."
    ),
    "a place that a ticket takes is out of the file before the ticket is made, so a ticket that cannot then be made takes the place with it": (
        "A place that a ticket takes is out of the file before the ticket is made, so a ticket that cannot then be "
        "made, as when the directory of the tickets cannot be written, takes the place with it: the call exits "
        f"{protocol.EXIT_CONFIG}, and the call that is run again arrives when its own ticket is made."
    ),
    "the places only advise, and a file of them that cannot be used stops no call": (
        "The places only advise, and a file of them that cannot be used stops no call."
    ),
    "a call that cannot keep the place of its ticket prints one line after the line of giving up and exits as it would have if it had kept it": (
        "A call that cannot keep the place of its ticket, because the file cannot be read or written, prints one line "
        '(see "Lines on stderr") after the line of giving up, and exits as it would have if it had kept it: '
        f"{protocol.EXIT_TIMEOUT}, or {protocol.EXIT_ATTACH_HELD} for an attach."
    ),
    "a ticket that cannot take a place prints one line when it is made and arrives when it is made, as it would with no place": (
        "A ticket that cannot take a place, for the same reason, prints one line when it is made and arrives when it "
        "is made, as it would with no place."
    ),
}

# What the verbs' section, the places' section and the cells of the ticket's and the history's tables say of a kept
# place, in the words they say it in. A case in `test_conformance_places` drives each.
PLACE_VERBS_WORDS = (
    'A call that gives up keeps the place of its ticket for a call that is run again to take (see "A kept place").'
)
PLACE_RECORD_RULES = {
    "the places are one JSON object, written whole under the gate by the client that keeps a place and by the one that takes it, and read under the gate by every client that makes a ticket": (
        "One JSON object, written whole under the gate by the client that keeps a place and by the one that takes "
        'it, and read under the gate by every client that makes a ticket (see "A kept place").'
    ),
    "a file that is not JSON, or not of this form, is read as no places, and the next write replaces it whole": (
        "A file that is not JSON, or not of this form, is read as no places, and the next write replaces it whole."
    ),
    "a file that cannot be read or written at all stops no client, which says so in a line that names the file and goes on": (
        "A file that cannot be read or written at all, as a directory in its place cannot be, stops no client: the "
        'client that meets it says so in a line that names the file (see "Lines on stderr") and goes on, as "A kept '
        'place" says.'
    ),
}
PLACE_LINES_WORDS = "`{reason}` of the two lines about the places names the file and says what the system said of it."
PLACE_ARRIVED_WORDS = 'or the `arrived` of the place it took (see "A kept place")'
PLACE_GRANT_WORDS = "`arrived` (the arrival of its ticket)"


def check_client_places(text: str) -> List[str]:
    """What the file says of a kept place, in the queue's section, the verbs', the places' and the two tables'."""
    found: List[str] = []
    prose = flat(section(text, "A kept place"))
    for rule, words in PLACE_RULES.items():
        if words not in prose:
            found.append(f"the kept place's section does not say that {rule}: {words!r}")
    if PLACE_VERBS_WORDS not in flat(section(text, "Verbs")):
        found.append(f"the verbs' section does not say that a call that gives up keeps the place of its ticket: {PLACE_VERBS_WORDS!r}")
    record = section(text, "The places")
    for rule, words in PLACE_RECORD_RULES.items():
        if words not in flat(record):
            found.append(f"the places' section does not say that {rule}: {words!r}")
    rows = first_table(record)
    if [span_of(row[0]) for row in rows] != [protocol.PLACES]:
        found.append(f"the places are listed as {[span_of(row[0]) for row in rows]}, and the code writes {[protocol.PLACES]}")
    elif spans(rows[0][1]) != list(protocol.PLACE_KEYS):
        found.append(f"a place is listed as {spans(rows[0][1])}, and the code writes {list(protocol.PLACE_KEYS)}")
    ticket = {span_of(row[0]): row for row in first_table(section(text, "A ticket"), len(protocol.TICKET_KEYS))}
    arrived = ticket.get(protocol.TICKET_ARRIVED)
    if arrived is not None and PLACE_ARRIVED_WORDS not in arrived[1]:
        found.append(f"the ticket's field 'arrived' does not say that it may be that of a place it took: {PLACE_ARRIVED_WORDS!r}")
    grants = {span_of(row[0]): row for row in first_table(section(text, "The history"), 2)}.get(protocol.HISTORY_GRANTS)
    if grants is not None and PLACE_GRANT_WORDS not in grants[1]:
        found.append(f"the history's grants do not say that a grant's arrival is that of its ticket: {PLACE_GRANT_WORDS!r}")
    return found


def _example_lines(block: str, what: str) -> List[object]:
    """The lines of the JSON example in `block`, each parsed; the example holds one object to a line."""
    example = re.search(r"```json\n(.*?)\n```", block, re.DOTALL)
    if example is None:
        raise Missing(f"{what} has no example")
    lines: List[object] = []
    for line in example.group(1).splitlines():
        try:
            lines.append(json.loads(line))
        except ValueError as err:
            raise Missing(f"a line of the example of {what} is not JSON: {err}") from err
    return lines


def _log_lines(
    found: List[str],
    what: str,
    lines: Sequence[object],
    keys: Sequence[str],
    allowed: Mapping[str, Sequence[str]],
    first: int = 1,
) -> None:
    """Notes each line of a log's example whose keys are not the code's, or whose value is not one the file lists.

    The lines are numbered from `first`, so that a caller that gives them one at a time names the line they are."""
    for number, line in enumerate(lines, first):
        if not isinstance(line, dict) or list(line) != list(keys):
            shown = list(line) if isinstance(line, dict) else line
            found.append(f"{what} example, line {number}: its keys are {shown!r}, and the code's {list(keys)}")
            continue
        for key, values in allowed.items():
            if line[key] not in values:
                found.append(f"{what} example, line {number}: {key} {line[key]!r} is none of {list(values)}")


# What the deletion log's table says of when the reason for the end of a drive is given, in the words it says
# it in. A case in `test_conformance_drive` drives it, and the sweep's section says the rest of it.
DRIVE_END_REASON = "the lease is the one that the end of its drive made due, and the sweep is the one that the end ran"
# What its rows say of when a shutdown is given the reason of a release record that is past its deadline, and of
# when a deletion or a shutdown is given the reason of a retry, in the words they say it in.
RELEASE_REASON = (
    f"the device was listed `{protocol.STATE_BOOTED}`, and the release record that kept it was not live when the sweep "
    "read the time"
)
RETRY_REASON = (
    f"the latest line of the log of the same action for the device says `{protocol.RESULT_FAILED}` or "
    f"`{protocol.RESULT_TIMED_OUT}`"
)

# What the deletion log's text says of which results and which reasons go with which action, in the words it
# says it in: the rule, and the words. A case in `test_conformance_shutdown` drives each.
LOG_ACTION_RULES = {
    "a line of the action delete has the result deleted, failed or timed out": (
        f"A line of the action `{protocol.ACTION_DELETE}` has the result `{protocol.RESULT_DELETED}`, "
        f"`{protocol.RESULT_FAILED}` or `{protocol.RESULT_TIMED_OUT}`."
    ),
    "a line of the action shutdown has the result shut down, failed or timed out, and the tool simctl": (
        f"A line of the action `{protocol.ACTION_SHUTDOWN}` has the result `{protocol.RESULT_SHUT_DOWN}`, "
        f"`{protocol.RESULT_FAILED}` or `{protocol.RESULT_TIMED_OUT}`, and the tool `{protocol.TOOL_SIMCTL}`."
    ),
    "the reasons of a line of each action, and the retry that is the reason of either": (
        f"The reasons `{protocol.DELETION_DEAD_TICKET}`, `{protocol.DELETION_LEASE_EXPIRED}` and "
        f"`{protocol.DELETION_DRIVE_END}` are those of a line of the action `{protocol.ACTION_DELETE}`, and "
        f"`{protocol.SHUTDOWN_RELEASE_EXPIRED}` is that of a line of the action `{protocol.ACTION_SHUTDOWN}`. "
        f"`{protocol.DELETION_RETRY}` is the reason of a line of either action."
    ),
}

# The reasons of a line of each action, which a line of the log's example and each line a sweep writes keeps to.
REASONS_OF_ACTION = {
    protocol.ACTION_DELETE: (
        protocol.DELETION_DEAD_TICKET,
        protocol.DELETION_LEASE_EXPIRED,
        protocol.DELETION_DRIVE_END,
        protocol.DELETION_RETRY,
    ),
    protocol.ACTION_SHUTDOWN: (protocol.SHUTDOWN_RELEASE_EXPIRED, protocol.DELETION_RETRY),
}


def check_client_deletion_log(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "The deletion log")
    parts = tables(block)
    if len(parts) < 2:
        raise Missing(f"two tables were expected, and {len(parts)} found")
    fields = {span_of(row[0]): row for row in parts[0]}
    if list(fields) != list(protocol.DELETION_KEYS):
        found.append(f"deletion log fields are listed as {list(fields)}, and the code writes {list(protocol.DELETION_KEYS)}")
    for field, wanted in (
        (protocol.LOG_ACTION, list(protocol.ACTIONS)),
        (protocol.LOG_RESULT, list(protocol.DELETION_RESULTS)),
        (protocol.LOG_TOOL, list(protocol.TOOLS)),
    ):
        if field in fields and spans(fields[field][1]) != wanted:
            found.append(f"the deletion log field {field!r} says {spans(fields[field][1])}, and the code {wanted}")
    detail = fields.get(protocol.LOG_DETAIL)
    if detail is not None and "null" not in spans(detail[1]):
        found.append("the deletion log's detail does not say when it is null")
    reasons = [span_of(row[0]) for row in parts[1]]
    if reasons != list(protocol.DELETION_REASONS):
        found.append(f"deletion reasons are listed as {reasons}, and the code gives {list(protocol.DELETION_REASONS)}")
    for row in parts[1]:
        if span_of(row[0]) == protocol.DELETION_DRIVE_END and DRIVE_END_REASON not in flat(row[1]):
            found.append(f"the deletion log's reason {protocol.DELETION_DRIVE_END!r} is not given when {DRIVE_END_REASON!r}")
        if span_of(row[0]) == protocol.SHUTDOWN_RELEASE_EXPIRED and RELEASE_REASON not in flat(row[1]):
            found.append(f"the deletion log's reason {protocol.SHUTDOWN_RELEASE_EXPIRED!r} is not given when {RELEASE_REASON!r}")
        if span_of(row[0]) == protocol.DELETION_RETRY and RETRY_REASON not in flat(row[1]):
            found.append(f"the deletion log's reason {protocol.DELETION_RETRY!r} is not given when {RETRY_REASON!r}")
    prose = flat(block)
    for rule, words in LOG_ACTION_RULES.items():
        if words not in prose:
            found.append(f"the deletion log does not say that {rule}: {words!r}")
    kept = re.search(r"latest (\d+) lines", prose)
    if kept is None:
        raise Missing("the deletion log does not say how many lines it keeps")
    compare(found, "deletion log kept", {"lines": int(kept.group(1))}, {"lines": protocol.DELETION_LOG_KEPT})
    lines = _example_lines(block, "the deletion log")
    _log_lines(
        found,
        "deletion log",
        lines,
        protocol.DELETION_KEYS,
        {
            protocol.LOG_ACTION: protocol.ACTIONS,
            protocol.LOG_RESULT: protocol.DELETION_RESULTS,
            protocol.LOG_TOOL: protocol.TOOLS,
            protocol.LOG_REASON: protocol.DELETION_REASONS,
        },
    )
    for number, line in enumerate(lines, 1):
        if isinstance(line, dict):
            found.extend(f"deletion log example, line {number}: {problem}" for problem in log_line_problems(line))
    shown = {line.get(protocol.LOG_ACTION) for line in lines if isinstance(line, dict)}
    for action in protocol.ACTIONS:
        if action not in shown:
            found.append(f"the deletion log example shows no line of the action {action!r}")
    return found


def log_line_problems(line: Mapping[str, object]) -> List[str]:
    """Where a line of the deletion log, in the file's example or one a sweep wrote, is not of the form the file gives.

    A line of an action ends in a result and gives a reason that belong to it, a shutdown is of a simulator, and the
    detail is null exactly when the deletion or the shutdown ended well.
    """
    found: List[str] = []
    action, result = str(line.get(protocol.LOG_ACTION)), line.get(protocol.LOG_RESULT)
    if result not in protocol.ACTION_RESULTS.get(action, ()):
        found.append(f"the result {result!r} is not one of the action {action!r}")
    if line.get(protocol.LOG_REASON) not in REASONS_OF_ACTION.get(action, ()):
        found.append(f"the reason {line.get(protocol.LOG_REASON)!r} is not one of the action {action!r}")
    if action == protocol.ACTION_SHUTDOWN and line.get(protocol.LOG_TOOL) != protocol.TOOL_SIMCTL:
        found.append(f"a shutdown is of a simulator, and its tool is {line.get(protocol.LOG_TOOL)!r}")
    if (line.get(protocol.LOG_DETAIL) is None) != (result in (protocol.RESULT_DELETED, protocol.RESULT_SHUT_DOWN)):
        found.append("its detail is null only for a deletion or a shutdown that ended well")
    return found


def check_client_sweep_log(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "The sweep log")
    parts = tables(block)
    if len(parts) < 2:
        raise Missing(f"two tables were expected, and {len(parts)} found")
    fields = {span_of(row[0]): row for row in parts[0]}
    if list(fields) != list(protocol.SWEEP_LOG_KEYS):
        found.append(f"sweep log fields are listed as {list(fields)}, and the code writes {list(protocol.SWEEP_LOG_KEYS)}")
    detail = fields.get(protocol.LOG_DETAIL)
    if detail is not None and spans(detail[1])[:2] != [protocol.EVENT_STARTED, protocol.DETAIL_PID]:
        found.append(f"the sweep log's detail says {spans(detail[1])[:2]}, and the code gives a start {protocol.DETAIL_PID!r}")
    events = [span_of(row[0]) for row in parts[1]]
    if events != list(protocol.SWEEP_EVENTS):
        found.append(f"sweep events are listed as {events}, and the code gives {list(protocol.SWEEP_EVENTS)}")
    kept = re.search(r"latest (\d+) lines", flat(block))
    if kept is None:
        raise Missing("the sweep log does not say how many lines it keeps")
    compare(found, "sweep log kept", {"lines": int(kept.group(1))}, {"lines": protocol.SWEEP_LOG_KEPT})
    lines = _example_lines(block, "the sweep log")
    _log_lines(found, "sweep log", lines, protocol.SWEEP_LOG_KEYS, {protocol.LOG_EVENT: protocol.SWEEP_EVENTS})
    for number, line in enumerate(lines, 1):
        if (
            isinstance(line, dict)
            and line.get(protocol.LOG_EVENT) == protocol.EVENT_STARTED
            and not re.fullmatch(re.escape(protocol.DETAIL_PID) + r"\d+", str(line.get(protocol.LOG_DETAIL)))
        ):
            found.append(f"sweep log example, line {number}: a start's detail is {protocol.DETAIL_PID!r} and an id")
    return found


def check_client_lease(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "A lease")
    rows = first_table(block, len(protocol.LEASE_KEYS_SHUTDOWN))
    fields = {span_of(row[0]): row for row in rows}
    if [span_of(row[0]) for row in rows] != list(protocol.LEASE_KEYS_SHUTDOWN):
        found.append(
            f"lease fields are listed as {list(fields)}, and the code writes {list(protocol.LEASE_KEYS_SHUTDOWN)}"
        )
    booted = fields.get(protocol.LEASE_BOOTED_AT)
    only = f"only for a lease whose `{protocol.LEASE_DISPOSITION}` is `{protocol.DISPOSITION_SHUTDOWN}`"
    if booted is not None and not flat(booted[1]).startswith(only):
        found.append(f"the lease field {protocol.LEASE_BOOTED_AT!r} does not say that it is {only!r}")
    disposition = fields.get(protocol.LEASE_DISPOSITION)
    if disposition is not None and spans(disposition[1]) != list(protocol.DISPOSITIONS):
        found.append(
            f"the lease field {protocol.LEASE_DISPOSITION!r} says {spans(disposition[1])}, and the code {list(protocol.DISPOSITIONS)}"
        )
    device = fields.get(protocol.LEASE_DEVICE)
    named_by = (
        f"the device's name for a lease whose disposition is `{protocol.DISPOSITION_DELETE}`, and the identifier the "
        f"simulator tool lists the device by for one whose disposition is `{protocol.DISPOSITION_SHUTDOWN}`"
    )
    if device is not None and named_by not in flat(device[1]):
        found.append(f"the lease field {protocol.LEASE_DEVICE!r} does not say what names a device: {named_by!r}")
    lines = _example_lines(block, "a lease")
    if not lines:
        raise Missing("the example of a lease shows none")
    for number, line in enumerate(lines, 1):
        kept = protocol.LEASE_KEYS_SHUTDOWN if _is_shutdown(line) else protocol.LEASE_KEYS
        _log_lines(found, "lease", [line], kept, {protocol.LEASE_DISPOSITION: protocol.DISPOSITIONS}, number)
        found.extend(f"lease example, line {number}: {problem}" for problem in lease_form_problems(line))
        found.extend(f"lease example, line {number}: {problem}" for problem in boot_time_problems(line))
    shown = {line.get(protocol.LEASE_DISPOSITION) for line in lines if isinstance(line, dict)}
    for disposition in protocol.DISPOSITIONS:
        if disposition not in shown:
            found.append(f"the lease example shows no lease of the disposition {disposition!r}")
    if not any(isinstance(line, dict) and is_release_record(line) for line in lines):
        found.append("the lease example shows no release record")
    return found


def is_release_record(lease: Mapping[str, object]) -> bool:
    """Whether a lease as the file gives it is a release record: a lease of a shutdown that no session holds."""
    return lease.get(protocol.LEASE_DISPOSITION) == protocol.DISPOSITION_SHUTDOWN and lease.get(protocol.LEASE_SESSION) == ""


def _is_shutdown(lease: object) -> bool:
    """Whether a line of the lease example is a lease of the disposition `shutdown`, which has a field more."""
    return isinstance(lease, dict) and lease.get(protocol.LEASE_DISPOSITION) == protocol.DISPOSITION_SHUTDOWN


def boot_time_problems(lease: object) -> List[str]:
    """Where a lease record the file gives has a boot time that is not of the form the file describes: it is a text, and
    empty while a session holds the lease."""
    if not isinstance(lease, dict) or not _is_shutdown(lease):
        return []
    booted_at = lease.get(protocol.LEASE_BOOTED_AT)
    if not isinstance(booted_at, str):
        return [f"its {protocol.LEASE_BOOTED_AT!r} is not a string"]
    if lease.get(protocol.LEASE_SESSION) and booted_at:
        return [f"a session holds it and its {protocol.LEASE_BOOTED_AT!r} is not empty"]
    return []


def lease_form_problems(lease: object) -> List[str]:
    """Where a lease the file gives, in its example or in the status's, is not of the form the file describes.

    A lease of a drive is of a device that bears the prefix and the identifier of its ticket. A lease of a shutdown
    is of a device that bears none, and is a release record exactly when no session holds it, which is when
    its ticket, working directory and command are empty too.
    """
    if not isinstance(lease, dict):
        return []
    found: List[str] = []
    device = str(lease.get(protocol.LEASE_DEVICE))
    disposition = lease.get(protocol.LEASE_DISPOSITION)
    if disposition == protocol.DISPOSITION_DELETE and device != protocol.DEVICE_PREFIX + str(lease.get(protocol.LEASE_TICKET)):
        found.append("its device is not the prefix and its ticket's identifier")
    if disposition == protocol.DISPOSITION_SHUTDOWN:
        if device.startswith(protocol.DEVICE_PREFIX):
            found.append(f"its disposition is {disposition!r} and its device bears the prefix")
        empty = [lease.get(key) in ("", []) for key in (protocol.LEASE_SESSION, protocol.LEASE_TICKET, protocol.LEASE_CWD, protocol.LEASE_COMMAND)]
        if any(empty) != all(empty):
            found.append("its session, ticket, cwd and command are not all empty or all given")
    return found


def _keys(found: List[str], what: str, data: object, code: Sequence[str]) -> None:
    """Notes an object of the status example whose keys are not the code's, in the code's order."""
    keys = list(data) if isinstance(data, dict) else data
    if keys != list(code):
        found.append(f"status example {what}: its keys are {keys!r}, and the code's {list(code)}")


# What the status object's section says of the leases, in the words it says it in: the rule, and the
# words. A case in `test_conformance` drives each.
STATUS_RULES = {
    "the leases are read after the gate is let go and take no lock": (
        "The leases are read after the gate is let go, and take no lock"
    ),
    "the verb changes no lease": "so it changes no ticket's place and no lease",
    "the times of the leases are read against the time of the reading": (
        "the times of the tickets, the slots and the leases are read against"
    ),
    "the leases are listed in the order of the devices' names": "in the order of the devices' names",
    "the unreadable records are the tickets', the history and the leases', in that order": (
        "and every record in the leases directory that cannot be read as a lease, in that order"
    ),
    "an unreadable record is not alive for the history or for a lease's record": (
        "and for the history and for a lease's record"
    ),
}


def check_client_status(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "The status object")
    parts = tables(block)
    if len(parts) < 5:
        raise Missing(f"five tables were expected, and {len(parts)} found")
    for what, table, code in (
        ("object", parts[0], protocol.STATUS_KEYS),
        ("slot", parts[1], protocol.SLOT_KEYS),
        ("queued ticket", parts[2], protocol.QUEUE_KEYS),
        ("lease", parts[3], protocol.LEASE_KEYS),
        ("unreadable record", parts[4], protocol.UNREADABLE_KEYS),
    ):
        listed = [name for row in table for name in spans(row[0])]
        if listed != list(code):
            found.append(f"status {what}: the file lists {listed}, and the code {list(code)}")
    prose = flat(block)
    for rule, words in STATUS_RULES.items():
        if words not in prose:
            found.append(f"the status object does not say that {rule}: {words!r}")
    top = {span_of(row[0]): row for row in parts[0]}
    load = top.get(protocol.STATUS_LOAD)
    if load is not None and spans(load[1]) != [*protocol.LOAD_KEYS, "null"]:
        found.append(f"status load says {spans(load[1])}, and the code {[*protocol.LOAD_KEYS, 'null']}")
    holder = {span_of(row[0]): row for row in parts[1]}.get(protocol.SLOT_HOLDER)
    if holder is not None and spans(holder[1]) != list(protocol.HOLDERS):
        found.append(f"status holder says {spans(holder[1])}, and the code {list(protocol.HOLDERS)}")
    queued = {span_of(row[0]): row for row in parts[2]}
    for field, wanted in (
        (protocol.QUEUE_PLACE, ["null"]),
        (protocol.QUEUE_ESTIMATE, ["null"]),
        (protocol.QUEUE_OVERDUE, ["true", "false"]),
    ):
        if field in queued and spans(queued[field][1]) != wanted:
            found.append(f"status queued {field} says {spans(queued[field][1])}, and the code {wanted}")
    unreadable = {span_of(row[0]): row for row in parts[4]}
    alive = unreadable.get(protocol.UNREADABLE_ALIVE)
    if alive is not None and spans(alive[1]) != ["true", "false"]:
        found.append(f"status alive says {spans(alive[1])}, and the code ['true', 'false']")
    identifier = unreadable.get(protocol.TICKET_ID)
    if identifier is not None:
        for what, form in (("the history", protocol.UNREADABLE_HISTORY), ("a lease's record", protocol.UNREADABLE_LEASE)):
            if form not in spans(identifier[1]):
                found.append(f"status unreadable id does not give {form!r} for {what}")
    example = re.search(r"```json\n(.*?)\n```", block, re.DOTALL)
    if example is None:
        raise Missing("the status object has no example")
    try:
        data = json.loads(example.group(1))
    except ValueError as err:
        found.append(f"status example: it is not JSON: {err}")
        return found
    members = data if isinstance(data, dict) else {}
    _keys(found, "object", data, protocol.STATUS_KEYS)
    _keys(found, "load", members.get(protocol.STATUS_LOAD), protocol.LOAD_KEYS)
    _keys(found, "last decision", members.get(protocol.STATUS_DECISION), protocol.RECORD_KEYS)
    for what, key, code in (
        ("slot", protocol.STATUS_SLOTS, protocol.SLOT_KEYS),
        ("queued ticket", protocol.STATUS_QUEUE, protocol.QUEUE_KEYS),
        ("lease", protocol.STATUS_LEASES, protocol.LEASE_KEYS),
        ("unreadable record", protocol.STATUS_UNREADABLE, protocol.UNREADABLE_KEYS),
    ):
        shown = members.get(key)
        if not isinstance(shown, list) or not shown:
            found.append(f"status example {what}: the example shows none")
            continue
        for entry in shown:
            _keys(found, what, entry, code)
    for slot in members.get(protocol.STATUS_SLOTS) or []:
        if isinstance(slot, dict) and slot.get(protocol.SLOT_HOLDER) not in protocol.HOLDERS:
            found.append(f"status example holder: {slot.get(protocol.SLOT_HOLDER)!r} is none of {list(protocol.HOLDERS)}")
    for lease in members.get(protocol.STATUS_LEASES) or []:
        found.extend(f"status example lease: {problem}" for problem in lease_form_problems(lease))
        if isinstance(lease, dict) and lease.get(protocol.LEASE_DISPOSITION) not in protocol.DISPOSITIONS:
            found.append(
                f"status example lease: its disposition {lease.get(protocol.LEASE_DISPOSITION)!r} is none of {list(protocol.DISPOSITIONS)}"
            )
    before, after = protocol.UNREADABLE_LEASE.split("{name}")
    records = [
        record.get(protocol.TICKET_ID)
        for record in members.get(protocol.STATUS_UNREADABLE) or []
        if isinstance(record, dict)
    ]
    if not any(
        isinstance(record, str) and record.startswith(before) and record.endswith(after) and "/" not in record[len(before) : -len(after)]
        for record in records
    ):
        found.append(f"status example: no unreadable record is a lease's, named {protocol.UNREADABLE_LEASE!r}")
    return found


def check_client_reasons(text: str) -> List[str]:
    found: List[str] = []
    rows = first_table(section(text, "Reasons"), 8)
    phrases = {
        "outlasted the machine adapter's timeout": "sample timeout",
        "is not a wait or there is none": "behind",
        "is a wait": "behind the first",
        "the status shows the first ticket": "next poll",
        "is passed over": "passed over",
        "that a lease keeps": "device held",
        "that a ticket with a slot is starting": "device booting",
        "has reached its deadline": "device ended",
    }
    doc = keyed([(by_phrase(r[0], phrases), span_of(r[1])) for r in rows], "reason", found)
    code = {
        "sample timeout": protocol.REASON_SAMPLE_TIMED_OUT,
        "behind": protocol.REASON_BEHIND,
        "behind the first": protocol.REASON_BEHIND_THE_FIRST,
        "next poll": protocol.REASON_NEXT_POLL,
        "passed over": protocol.REASON_PASSED_OVER,
        "device held": protocol.REASON_DEVICE_HELD,
        "device booting": protocol.REASON_DEVICE_BOOTING,
        "device ended": protocol.REASON_DEVICE_ENDED,
    }
    compare(found, "reason", doc, code)
    return found


# What the section of the lines on stdout says of them, in the words it says it in: the rule, and the
# words. A case in `test_conformance_drive` drives each.
STDOUT_RULES = {
    "what a drive start's command wrote comes before the lines": "and what it wrote comes before them",
    "the device line is the name of the run's device": "`{device}` is the name of the run's device",
    "the scratch line is the ticket's scratch directory": "`{scratch}` is the ticket's scratch directory",
    "the lease line is the name the other verbs take, which is the device's": (
        "`{lease}` is the name that `drive renew` and `drive end` take, which is the device's"
    ),
    "the deadline line is the epoch second the lease runs to, as its record gives it": (
        "`{deadline}` is the epoch second the lease runs to, as the lease's record gives it"
    ),
    "a drive start whose command failed prints no line": (
        "A `drive start` whose command exits with another status prints no line"
    ),
    "a drive renew that is refused prints no line": "nor does a `drive renew` that is refused",
    "a drive end prints none on stdout": "and a `drive end` prints none on stdout",
}

# What the same section says of the lines of a `drive attach`, in the words it says it in: the rule, and the words.
# A case in `test_conformance_attach_verb` drives each, except that of what a boot wrote, which needs a client of its
# own and is driven in `test_attach_process`.
ATTACH_STDOUT_RULES = {
    "the device line is the simulator's identifier as the listing gives it": (
        "For a `drive attach`, `{device}` is the simulator's identifier, as the listing gives it"
    ),
    "the name line is the simulator's name": "`{name}` is the simulator's name",
    "the lease line is its identifier too, which is the name the other verbs take": (
        "`{lease}` is its identifier too, which is the name that `drive renew` and `drive end` take"
    ),
    "what the boot command wrote comes before the lines": "What the boot command wrote comes before the lines",
    "a drive attach that is refused, gives up or whose boot failed prints no line": (
        "A `drive attach` that is refused, that gives up, or whose boot exits with another status prints no line"
    ),
}


def check_client_stdout(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "Lines on stdout")
    rows = first_table(block, 3)
    phrases = {"`drive start`": "drive start", "`drive attach`": "drive attach", "`drive renew`": "drive renew"}
    doc = keyed([(by_phrase(r[0], phrases), tuple(spans(r[1]))) for r in rows], "stdout", found)
    code = {
        "drive start": protocol.DRIVE_START_LINES,
        "drive attach": protocol.DRIVE_ATTACH_LINES,
        "drive renew": (protocol.LINE_DRIVE_DEADLINE,),
    }
    compare(found, "stdout lines", doc, code)
    prose = flat(block)
    for rule, words in {**STDOUT_RULES, **ATTACH_STDOUT_RULES}.items():
        if words not in prose:
            found.append(f"the lines on stdout do not say that {rule}: {words!r}")
    return found


def check_client_lines(text: str) -> List[str]:
    found: List[str] = []
    block = section(text, "Lines on stderr")
    rows = first_table(block, 14)
    phrases = {
        "SIM_LOCK_*": "ignored",
        "has no configuration": "unconfigured",
        "the first failed attempt": "ticket",
        "in place of the waiting line": "unplaced waiting",
        "in place of the line of its place": "unplaced ticket",
        "cannot be started": "cannot start",
        "ran over the run limit": "run limit",
        "ran over its limit": "boot limit",
        "could not be put in the history": "not recorded",
        "could not take a place": "place not taken",
        "could not keep the place": "place not kept",
        "found no live lease": "not live",
        "is still there after its sweep": "not ended",
        "does not name": "cap not named",
    }
    doc = keyed([(by_phrase(r[0], phrases), span_of(r[1])) for r in rows], "stderr", found)
    code = {
        "ignored": protocol.LINE_IGNORED,
        "unconfigured": protocol.NOTICE_UNCONFIGURED,
        "ticket": protocol.LINE_TICKET,
        "unplaced waiting": protocol.LINE_WAITING_UNPLACED,
        "unplaced ticket": protocol.LINE_TICKET_UNPLACED,
        "cannot start": protocol.LINE_CANNOT_START,
        "run limit": protocol.LINE_RUN_LIMIT,
        "boot limit": protocol.LINE_BOOT_LIMIT,
        "not recorded": protocol.LINE_NOT_RECORDED,
        "place not taken": protocol.LINE_PLACE_NOT_TAKEN,
        "place not kept": protocol.LINE_PLACE_NOT_KEPT,
        "not live": protocol.LINE_NOT_LIVE,
        "not ended": protocol.LINE_NOT_ENDED,
        "cap not named": protocol.LINE_LEASE_CAP_NOT_NAMED,
    }
    compare(found, "line", doc, code)
    prose = flat(block)
    if PLACE_LINES_WORDS not in prose:
        found.append(f"the lines do not say what the reason of the lines about the places is: {PLACE_LINES_WORDS!r}")
    reasons = re.search(
        r"`\{reason\}` of the last line is `([^`]+)` when no sweep took the lock, where `\{seconds\}` is .*? "
        r"and `([^`]+)` when a sweep ran",
        prose,
    )
    if reasons is None:
        raise Missing("the lines do not say what {reason} of the line of a drive end that left its lease is")
    compare(
        found,
        "reason a drive end left its lease",
        {"forms": reasons.groups()},
        {"forms": (protocol.NOT_ENDED_NO_SWEEP, protocol.NOT_ENDED_LEFT)},
    )
    forms = re.search(r"`\{estimate\}` is `([^`]+)`, `([^`]+)`, `([^`]+)` or `([^`]+)`", prose)
    if forms is None:
        raise Missing("the lines do not say what {estimate} is")
    compare(
        found,
        "estimate",
        {"forms": forms.groups()},
        {
            "forms": (
                protocol.ESTIMATE_UNKNOWN,
                protocol.ESTIMATE_NOW,
                protocol.ESTIMATE_OVERDUE,
                protocol.ESTIMATE_KNOWN,
            )
        },
    )
    lengths = re.findall(r"`(\w+)` for (\d+) seconds", prose)
    if len(lengths) < 3:
        raise Missing(f"three examples of a {{duration}} were expected, and {len(lengths)} found")
    compare(
        found,
        "duration",
        {seconds: written for written, seconds in lengths},
        {seconds: protocol.duration_text(int(seconds)) for _, seconds in lengths},
    )
    return found


CLIENT_CHECKS: Tuple[Callable[[str], List[str]], ...] = (
    check_client_version,
    check_client_verbs,
    check_client_wait_limit,
    check_client_environment,
    check_client_root,
    check_client_queue,
    check_client_devices,
    check_client_leases,
    check_client_attach,
    check_client_sweep,
    check_client_exit_codes,
    check_client_stdout,
    check_client_configuration,
    check_client_last_decision,
    check_client_ticket,
    check_client_history,
    check_client_places,
    check_client_deletion_log,
    check_client_sweep_log,
    check_client_lease,
    check_client_status,
    check_client_reasons,
    check_client_lines,
)


def _differences(checks: Sequence[Callable[[str], List[str]]], text: str) -> List[str]:
    found: List[str] = []
    for check in checks:
        try:
            found.extend(check(text))
        except Missing as err:
            found.append(f"{check.__name__}: {err}")
    return found


def lock_protocol_differences(text: str) -> List[str]:
    """Where the text of LOCK-PROTOCOL.md differs from the code."""
    return _differences(LOCK_CHECKS, text)


def client_protocol_differences(text: str) -> List[str]:
    """Where the text of PROTOCOL.md differs from the code."""
    return _differences(CLIENT_CHECKS, text)
