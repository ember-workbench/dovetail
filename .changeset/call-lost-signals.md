---
'@dovetail-ts/call': patch
---

Fixes for calls that did not connect:

- `meshCall` shows a person in the call only after `join()`. A peer sent its first offer to a person
  in the lobby, the offer was lost, and the two never connected.
- The mesh sends an open offer and its candidates again when the connection to the server opens
  again, or when the peer comes back with a new session.
- A person who waited for a place in a full call connects when another person leaves.
- `onLeave` of `Call` runs also when the server cannot carry calls, so the presence loses the call
  fields. A connected call that moves to such a server goes to `reconnecting`.
- `ChannelPresence` counts the messages of each channel, so a peer that loads its page again with
  the same peer id is not ignored.
- `PeerLink` drops a second answer to one offer, and a stream with the name of an `Object` method
  gets no kind.
