---
"@reatomized/convex": patch
---

Mutations and actions no longer run as another account. A call queued offline
went out with whichever token the client held after reconnecting, so if another
account had signed in, for example in a second tab, the call ran as that
account. The client now rejects a call whose identity, the token's `iss` and
`sub`, is not the one it would be sent as. Signing in again as the same person
keeps the queue.

A session change while the client replaced a refused token left the socket
stopped until a reload. It reconnects now.
