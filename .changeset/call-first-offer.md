---
'@dovetail-ts/call': patch
---

Fix: a call through a server with real latency no longer stops at the start. When two people
joined at the same time, both sides sent an offer, and Chrome could not answer after the polite
side rolled back its offer ("Failed to start SCTP transport"). Now only the impolite side sends
the first offer. The polite side sends an offer of its own after its first answer, if it has
tracks.
