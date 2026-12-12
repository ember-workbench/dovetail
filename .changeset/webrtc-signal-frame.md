---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/core': minor
'@dovetail-ts/conformance': minor
---

Add the `signal` frame (protocol version 2, ADR 0033). A server speaks version 2 only with the
new `signals` option, and relays a signal to one peer in the same room. The new `iceServers`
option puts STUN and TURN servers in `welcome`, and `turnCredentials` makes TURN REST
credentials. `Connection` gets `signal`, `canSignal` and `iceServers`. The conformance package
gets `signalCases()`.
