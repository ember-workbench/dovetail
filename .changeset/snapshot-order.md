---
'@dovetail-ts/server': patch
---

`dovetail-django` and `dovetail-rails`: a member that joined a room could keep an old record. When a
change came while the server read the snapshot of the room, the change went out before the older
snapshot. The change now goes out after the snapshot, as in the other servers.
