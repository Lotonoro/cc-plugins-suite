# simulators

The simulator broker that the Claude sessions of one machine share: one queue for the simulators and emulators, and
one set of verbs to wait for a slot, run a command under it, lease a device and sweep up the devices that runs leave
behind. What a client sees is in [`broker/PROTOCOL.md`](broker/PROTOCOL.md). The lock family the broker shares with
the older shell script is in [`broker/LOCK-PROTOCOL.md`](broker/LOCK-PROTOCOL.md).

`./check` runs the broker's tests and the conformance suite against both files, on fakes and scratch state roots, and
checks the numbers and names this README gives against the broker's own. It starts no simulator and no emulator.

## A persistent device the user keeps

Some devices are the user's and not a run's: a simulator that is signed in to an account, say, which no session can
sign in again and no sweep may delete. The pattern is a persistent device that the user keeps, which one session at a
time borrows with `drive attach`.

1. The user makes the device once: a plain iPhone simulator, booted, and signed in by hand. Its name is the user's, and
   it must not begin with `claude-sim-`, which the broker keeps for the devices it makes itself and deletes. The
   examples here call it `my-device`.
2. A session leases it by its name or its identifier:

   ```
   broker drive attach my-device
   ```

   The verb waits until nobody holds the device, and when the device is shut down it also waits for a slot and boots
   it. It then prints the device's identifier and its name, the lease's name, which is the identifier again, and the
   deadline. When two simulators bear one name the verb refuses it and asks for the identifier of one of them, and
   a device whose name begins with the prefix it always refuses. A refusal leases nothing and exits with code 91.
3. A second session that attaches meanwhile waits for the first, and `broker status` says whose session holds the
   device. When the first session's lease ends, the second takes the device over. When the first keeps renewing, the
   second gives up and exits with code 92, one sweep after the deadline the first lease had when the second began to
   wait.
4. The session moves the deadline with `broker drive renew LEASE` and lets the lease go with
   `broker drive end LEASE`. A lease whose session has gone ends at its deadline.
5. When a lease ends, the device stays booted for 30 minutes, so that the next session's attach finds it ready and
   boots nothing. After that, the next sweep shuts it down, unless the device has been booted again in the meantime:
   the sweep tells by the time of the device's last boot, and leaves such a device booted ("The sweep" in
   `broker/PROTOCOL.md` says where that fails). A shutdown keeps the device's data: the broker never erases or deletes
   an attached device.

A device that no session attached is left as it is, in whatever state, by every sweep: only the end of an attach
shuts a device down. A second persistent device, `my-other-device` say, is leased on its own, since a lease is kept
under the device's identifier, and the lease of one never holds the other.
