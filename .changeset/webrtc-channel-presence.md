---
'@dovetail-ts/call': minor
---

Add `ChannelPresence` and the `channelPresence` option of `meshCall` (WI-C4, ADR 0033): the
presence of a room also goes on the data channel of each link. It is off by default. The server
path stays, the user id comes only from the server, and a closed channel falls back to the server.
