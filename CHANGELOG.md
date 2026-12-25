# @reatomized/convex

## 0.6.3

### Patch Changes

- ede9b57: Mutations and actions no longer run as another account. A call queued
  offline went out with whichever token the client held after reconnecting, so
  if another account had signed in, for example in a second tab, the call ran as
  that account. The client now rejects a call whose identity, the token's `iss`
  and `sub`, is not the one it would be sent as. Signing in again as the same
  person keeps the queue.

  A session change while the client replaced a refused token left the socket
  stopped until a reload. It reconnects now.

  `reatomBetterAuthProvider` no longer passes on a token of another session.
  After a sign-in in another tab, a token refresh authenticated the client as
  the new account while `session` and `data` still named the previous one.

## 0.6.2

### Patch Changes

- 6bbf7ea: Update the Convex baseline and minimum peer dependency to 1.52.0. The
  sync protocol is unchanged from 1.51.0.

  Session IDs come from `crypto.getRandomValues`, since the server replays a
  stored mutation result to anyone who presents the same session and request
  IDs. Without it, as in React Native with no polyfill, the client warns once
  and uses `Math.random`.

  Reconnects start from a 3-second backoff, not 1 second, when a text search
  index exceeds its in-memory limit.

## 0.6.1

### Patch Changes

- cf788f1: A paginated query read again after its last subscriber left starts
  over from the first page. It threw
  `Cannot read properties of null (reading 'keys')`, for example on remount or
  when `withConvexPaginatedQuery` arguments returned to earlier ones.

## 0.6.0

### Minor Changes

- 145c93d: `withConvexMutation`'s `optimisticUpdate` types the mutation's
  arguments in `updateQuery` on TypeScript 6 and 7, which typed them `any`.
  Breaking: `optimisticUpdate` no longer takes a bare `(store, args) => void`
  function; wrap it in the new `updateStore`:

  ```ts
  withConvexMutation(convex, api.notes.add, {
    optimisticUpdate: updateStore((store, { text }) => {
      // ...
    }),
  });
  ```

## 0.5.2

### Patch Changes

- ed7a747: Update the Convex baseline and minimum peer dependency to 1.51.0. The
  sync protocol and upstream client helpers are unchanged from 1.50.0.

## 0.5.1

### Patch Changes

- 6d9bb0c: Update the Convex baseline and minimum peer dependency to 1.50.0. The
  sync protocol and upstream client helpers are unchanged from 1.49.0.

## 0.5.0

### Minor Changes

- a9e9c4d: Add optional Reatom extensions over the client's calls.
  `withConvexQuery` and `withConvexPaginatedQuery` subscribe an atom whose state
  is the query's arguments, or `"skip"`, with `keepPreviousData` to hold the
  last value while new arguments load. `withConvexMutation`, `withConvexAction`
  and `withConvexQuery` make an action that returns the function's arguments
  call it, or read the query once, with `withAsync`'s state; an abort of a
  one-shot read unsubscribes its query. `updateQuery` turns a query atom into a
  typed optimistic update, page by page for paginated queries, bound to the
  atom's arguments when the action is called.

  `reatomConvexClientFake` shows a mutation's optimistic update until its
  handler's promise settles, as the real client does until the server answers.
  That includes queries opened during that time.

## 0.4.1

### Patch Changes

- 7b00fa0: `reatomBetterAuthProvider`'s `fetchToken` returns a token request
  already in flight for the session before its cached token, as
  `ConvexBetterAuthProvider` does, so a fetch during a refresh gets the new
  token rather than the one the server rejected.
- 422f2cf: `reatomBetterAuthProvider` keys Convex tokens by session, as
  `@convex-dev/better-auth` 0.13's `ConvexBetterAuthProvider` does. A token
  request started for one session no longer answers or caches for the next. An
  `initialToken` stands for the session in its `sessionId` claim: it isn't used
  for another session, and loading its own session keeps it without
  re-authenticating.

  `reatomConvexClientFake`'s error for a handler result Convex can't send
  carries the original error as its `cause`.

## 0.4.0

### Minor Changes

- 7228b01: Add reactive client and auth fakes under
  `@reatomized/convex/testing`, and the `@reatomized/convex-storybook` addon for
  typed story handlers and per-frame setup. Missing handlers fail stories even
  when the app catches the error.
