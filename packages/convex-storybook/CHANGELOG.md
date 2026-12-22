# @reatomized/convex-storybook

## 0.1.5

### Patch Changes

- 6bbf7ea: Update the Convex baseline and minimum peer dependency to 1.52.0. The
  sync protocol is unchanged from 1.51.0.

  Session IDs come from `crypto.getRandomValues`, since the server replays a
  stored mutation result to anyone who presents the same session and request
  IDs. Without it, as in React Native with no polyfill, the client warns once
  and uses `Math.random`.

  Reconnects start from a 3-second backoff, not 1 second, when a text search
  index exceeds its in-memory limit.

- Updated dependencies [6bbf7ea]
  - @reatomized/convex@0.6.2

## 0.1.4

### Patch Changes

- Updated dependencies [145c93d]
  - @reatomized/convex@0.6.0

## 0.1.3

### Patch Changes

- ed7a747: Update the Convex baseline and minimum peer dependency to 1.51.0. The
  sync protocol and upstream client helpers are unchanged from 1.50.0.
- Updated dependencies [ed7a747]
  - @reatomized/convex@0.5.2

## 0.1.2

### Patch Changes

- 6d9bb0c: Update the Convex baseline and minimum peer dependency to 1.50.0. The
  sync protocol and upstream client helpers are unchanged from 1.49.0.
- Updated dependencies [6d9bb0c]
  - @reatomized/convex@0.5.1

## 0.1.1

### Patch Changes

- Updated dependencies [a9e9c4d]
  - @reatomized/convex@0.5.0

## 0.1.0

### Minor Changes

- 7228b01: Add reactive client and auth fakes under
  `@reatomized/convex/testing`, and the `@reatomized/convex-storybook` addon for
  typed story handlers and per-frame setup. Missing handlers fail stories even
  when the app catches the error.

### Patch Changes

- Updated dependencies [7228b01]
  - @reatomized/convex@0.4.0
