---
'@dovetail-ts/crdt': minor
---

`records(handle, name)` gives ordered records and trees on a shared map, on each engine:
`put`, `patch`, `move`, `remove`, `children` and `parentOf`. `rankBetween` gives a string rank
between two ranks. A record with a deleted parent shows under the root, and a parent loop
breaks at its smallest id (ADR 0032).
