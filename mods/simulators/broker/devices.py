"""The names of a run's device and of its scratch directory: pure, and one source for both.

A device's name is the broker's prefix and the identifier of the ticket the run waited as, so the
name alone says whose the device is: a sweep reads the ticket out of it, and nothing is written when
the device is made or when it ends. The ticket's scratch directory is the same name in a parent
directory (`/tmp` for a client), so it too is found from the ticket alone.

Nothing here touches a file or a process: the policy core imports it, and the directory itself is
made and removed by `broker.scratch`.
"""

from __future__ import annotations

import posixpath
import re
from typing import Dict, Mapping, Optional

from broker import protocol

_IDENTIFIER = re.compile(r"[0-9a-f]{%d}" % protocol.TICKET_ID_DIGITS)


def device_name(ticket_id: str) -> str:
    """The name the device of the run that waited as `ticket_id` must bear."""
    return protocol.DEVICE_PREFIX + ticket_id


def has_prefix(name: str) -> bool:
    """Whether `name` starts with the broker's prefix, which is what makes a device the broker's to touch."""
    return name.startswith(protocol.DEVICE_PREFIX)


def ticket_of(name: str) -> Optional[str]:
    """The identifier of the ticket `name` is the device name of, or None when it is no such name.

    A name is one only when it is the prefix and exactly an identifier: a prefixed name that is
    anything else belongs to no ticket the broker can find.
    """
    if not has_prefix(name):
        return None
    rest = name[len(protocol.DEVICE_PREFIX) :]
    return rest if _IDENTIFIER.fullmatch(rest) else None


def scratch_path(ticket_id: str, parent: str) -> str:
    """The scratch directory of the ticket: its device's name, in `parent`."""
    return posixpath.join(parent, device_name(ticket_id))


def is_under(parent: str, path: str) -> bool:
    """Whether `path`, once its dots are settled, is a place strictly inside `parent`.

    A path that is not absolute is under nothing, the parent itself is not under itself, and a path
    that climbs out and comes back in is judged by where it ends.
    """
    if not posixpath.isabs(path):
        return False
    inside = posixpath.normpath(path)
    base = posixpath.normpath(parent)
    return inside != base and inside.startswith(base.rstrip("/") + "/")


def removable_scratch(ticket_id: str, parent: str, allowed: str = protocol.SCRATCH_PARENT) -> Optional[str]:
    """The ticket's scratch directory as the sweep may remove it, or None when it may not.

    It may only when the path, once its dots are settled, is strictly inside `allowed`: whatever
    `parent` is, a path that leads out of the directory scratch directories are made in is never
    one to remove. The path returned is the settled one.
    """
    path = scratch_path(ticket_id, parent)
    return posixpath.normpath(path) if is_under(allowed, path) else None


def handoff(environ: Mapping[str, str], ticket_id: str, scratch: str) -> Dict[str, str]:
    """The environment of a run's command: the client's, with the four variables of the ticket set.

    A variable of the client's with one of these names is replaced, so a command that runs under a
    command that runs under the client is handed its own ticket's.
    """
    handed = dict(environ)
    handed[protocol.VARIABLE_DEVICE] = device_name(ticket_id)
    handed[protocol.VARIABLE_DEVICE_PREFIX] = protocol.DEVICE_PREFIX
    handed[protocol.VARIABLE_TICKET] = ticket_id
    handed[protocol.VARIABLE_SCRATCH] = scratch
    return handed
