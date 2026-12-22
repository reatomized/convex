---
"@reatomized/convex": patch
"@reatomized/convex-storybook": patch
---

Update the Convex baseline and minimum peer dependency to 1.52.0. The sync
protocol is unchanged from 1.51.0.

Session IDs come from `crypto.getRandomValues`, since the server replays a
stored mutation result to anyone who presents the same session and request IDs.
Without it, as in React Native with no polyfill, the client warns once and uses
`Math.random`.

Reconnects start from a 3-second backoff, not 1 second, when a text search index
exceeds its in-memory limit.
