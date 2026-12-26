---
'@dovetail-ts/server': patch
---

Fixes in the Node server:

- An `onError` hook that throws no longer stops the connection or makes an unhandled rejection.
- `authorizeAwareness` must give an object. Another answer (`undefined`, `true`) refuses the state
  with `forbidden`. It sent a message that each client refused.
- The hello timeout does not close a connection whose `authenticate` hook is still in work.
- The rate limits stay correct when the clock of the host goes back.
- `listen` rejects when the port is in use. The error ended the process.
- The server ends the socket of an SSE client that does not read, 5 seconds after it closed the
  stream.
- `pgListener` gives the error of a failed first `LISTEN` to each caller of the channel.
