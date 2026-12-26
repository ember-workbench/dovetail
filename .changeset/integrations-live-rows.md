---
'@dovetail-ts/integrations': patch
---

Fixes in the Lattice, Benchdog and Switchyard bindings:

- `liveRows` gives an `add` for a row that comes back after its delete. It gave an `update`, and
  the grid did not have the row. Each subscriber of one source now gets the same transactions.
- `notifyApprovals` and `notifySchedules` send an error of `approvers` or `recipients` to
  `onError`. The error rejected the write, but the store had the change already.
- `transitionLog` with `limit: 0` keeps no entry. It kept each one.
