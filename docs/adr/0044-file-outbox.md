# 0044: A file outbox in IndexedDB

Status: proposed (2026-12-26)

## Context

The write queue (ADR 0005) keeps the changes of records until the server has them. It does not
keep files. A user who takes a photo or a video with no network loses it when the page reloads,
or the app must write its own store, retry and leader code.

A file is not a store write. It is large, it goes to a place that only the app knows (its own
server, or a signed URL of a storage service), and it needs progress.

## Decisions

- **`FileOutbox` is in `@dovetail-ts/core`, next to `WriteQueue`.** `@dovetail-ts/ember` has the
  tracked service `dovetail-outbox`. The outbox needs no `Connection`, so an app can use it with
  no Dovetail server.
- **The app gives the sender.** `send(file, { signal, onProgress })` is a function of the app.
  Dovetail stores the files, calls the sender and retries. The file leaves the outbox when the
  promise of the sender resolves.
- **Only the leader tab sends.** Web Locks choose it, as for the write queue, with a lock of its
  own. The tabs share the state over a `BroadcastChannel`. The files go one at a time.
- **An error with a `status` of 400 to 499 makes the file dead at once.** The UI can retry or
  discard it. Each other error (a network error, a 5xx) retries with the backoff of the write
  queue, for as long as the file is in the outbox. The `online` event ends each backoff wait.
  While a file waits for its backoff, the outbox sends the next file, so one bad file does not
  stop the others.
- **One request for each file.** After a failure or a reload, the file starts again from the
  beginning. There are no chunks.
- **`add()` rejects with an `OutboxQuotaError` when the storage is full.** The files of one
  `add()` go in one transaction: the outbox has all of them, or none.
- **The state has a list of the files, the counts and the progress.** The events are `onSent`,
  `onDead` and `onBatchDrained`. Each tab gets each event. `state.leader` is true in one tab, for
  work that must occur one time.
- **Each file has a batch id.** `onBatchDrained` runs when the last file of the batch leaves the
  outbox. A dead file is in the outbox, so its batch does not drain until a retry succeeds or the
  UI discards the file. The transaction that removes a file also counts the rest of its batch, so
  the event occurs one time.
- **The blob goes from IndexedDB in the same transaction as the record, at once after the send.**
  A small record of each sent file stays in memory, until the page reloads.
- **A database of its own: `dovetail-outbox`.** ADR 0030 gives the reason. A new store in the
  database `dovetail` needs version 2, and the open of version 2 waits until each old tab closes.
- **Two stores: `files` and `blobs`.** A read of the list does not load the blobs.

## Alternatives

- **An upload client in Dovetail.** Each app has a different server, different auth and different
  signed URLs. A function is smaller and fits them all.
- **Background Sync in a Service Worker.** Safari does not have it (ADR 0005), so the page must be
  open to send.
- **Chunks that can resume.** They need a protocol with the server. The sender can add them
  later, with no change of the outbox.
- **One order for all files, as in the write queue.** A file does not depend on another file.

## Consequences

- A page can close after the server has the file and before the outbox removes it. The next page
  then sends the file again. `file.id` stays the same, so the server can use it to find a
  duplicate.
- A sender that never settles stops the outbox. The sender must have a timeout.
- A 408 or a 429 is a 4xx, so it makes the file dead. A sender that wants a retry throws an error
  with no `status` for it.
- A browser can delete the data of a site that the user does not visit. Safari does this after 7
  days without use. The app can ask for `navigator.storage.persist()`.
- `onBatchDrained` does not run again after a reload. A page that closes between the last send and
  the event loses the event.
