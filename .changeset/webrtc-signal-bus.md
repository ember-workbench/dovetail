---
'@dovetail-ts/server': minor
'@dovetail-ts/call': minor
---

A server with a bus sends a signal to a session on another server of the app as a `signal` bus
message (ADR 0033). The server of the sender makes the checks, and the server of the target gives
the signal only to a session of version 2 in the room. `PostgresServerBus` carries it with no
change. Update all the servers of an app before you turn `signals` on.
