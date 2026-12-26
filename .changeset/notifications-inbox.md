---
'@dovetail-ts/notifications': patch
---

Fixes in the inbox and the activity feed:

- A mark all read in another tab sends one count request. It sent one for each unread notification
  that was not loaded.
- A retry of a count request that failed removes the error of the inbox.
- A mark all read that fails keeps an archive, or a read time of another tab, that the server
  acked in the meantime.
- "Mark as read" in the All tab moves the focus to the Archive button of the row.
- `describeGroup` counts each target one time: three edits of one note give "ana edited note a",
  not "ana edited 3 notes".
