---
'@dovetail-ts/core': minor
'@dovetail-ts/ember': minor
---

A file outbox (ADR 0044). `FileOutbox` of `@dovetail-ts/core` keeps files in IndexedDB until the
`send(file)` function of the app sends them: only the leader tab sends, a 4xx makes a file dead, and
each other error retries with backoff. `@dovetail-ts/ember` has the tracked service
`dovetail-outbox`, with the files, the counts, the progress and the events.
