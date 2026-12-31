---
'@dovetail-ts/server': patch
---

`dovetail-django`: two `manage.py dovetail_webhooks` workers that ran at the same time sent the
same webhook two times. A worker now claims a delivery in the table before it sends it. In
`dovetail-sync`, `Webhooks.run_due` uses the new optional method `claim(id, now, until)` of a
store, and gives the number of attempts that it made.
