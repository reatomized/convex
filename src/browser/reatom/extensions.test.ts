import {
  action,
  atom,
  computed,
  context,
  noop,
  withAbort,
  withActions,
  wrap,
  type Action,
  type Atom,
  type Computed,
} from "@reatom/core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  test,
  vi,
} from "vitest";
import {
  makeFunctionReference,
  type PaginationOptions,
  type PaginationResult,
} from "convex/server";
import type { OptimisticLocalStore } from "convex/browser";
import { ConvexError } from "convex/values";
import { reatomConvexClient, type ReatomQuery } from "./client.js";
import {
  reatomConvexMutation,
  updateQuery,
  updateStore,
  withConvexAction,
  withConvexMutation,
  withConvexPaginatedQuery,
  withConvexQuery,
  type ConvexPagePosition,
  type ConvexQueryStatus,
} from "./extensions.js";
import { clientOptions, FakeServer, settle } from "./parity_test_helpers.js";
import { loading, paginate, reatomConvexClientFake } from "./testing.js";

const URL = "https://happy-otter-123.convex.cloud";
const list = makeFunctionReference<"query", { tag?: string }, string[]>(
  "notes:list",
);
const get = makeFunctionReference<"query", { id: number }, string>("notes:get");
const add = makeFunctionReference<"mutation", { text: string }, string>(
  "notes:add",
);
const clear = makeFunctionReference<"mutation", Record<string, never>, null>(
  "notes:clear",
);
const send = makeFunctionReference<"action", { to: string }, string>(
  "mail:send",
);
const page = makeFunctionReference<
  "query",
  { tag: string; paginationOpts: PaginationOptions },
  PaginationResult<number>
>("notes:page");

let trace: unknown[];
let server: FakeServer;

beforeEach(() => {
  trace = [];
  server = new FakeServer(trace);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Mutations and actions the server received. */
const requests = () =>
  trace
    .filter((entry: any) => ["Mutation", "Action"].includes(entry.received))
    .map(({ received, udfPath, args }: any) => ({
      type: received,
      udfPath,
      args,
    }));

describe("withConvexQuery", () => {
  test("retries once for both readers and cancels an unsent Add", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const reader = () =>
      atom<{ id: number } | "skip">({ id: 1 }).extend(
        withConvexQuery(convex, get),
      );
    const a = reader();
    const b = reader();
    const stop = frame.run(() => a.data.subscribe(noop));
    const stopB = frame.run(() => b.data.subscribe(noop));
    await settle();
    server.open();
    const sent = vi.spyOn(server.socket, "send");
    const fail = () =>
      server.transition([["notes:get", { id: 1 }, { error: "failed" }]]);
    fail();
    frame.run(() => {
      expect(a.retry()).toBe(true);
      expect(b.status()).toBe("loading");
      expect(b.retry()).toBe(false);
    });
    await settle();
    expect(sent).toHaveBeenCalledOnce();
    expect(JSON.parse(sent.mock.calls[0][0]).modifications).toMatchObject([
      { type: "Remove", queryId: 0 },
      { type: "Add", queryId: 1, args: [{ id: 1 }] },
    ]);
    server.transition([["notes:get", { id: 1 }, { value: "fresh" }]]);
    frame.run(() => {
      expect([a.data(), b.data()]).toEqual(["fresh", "fresh"]);
      expect(a.retry()).toBe(false);
    });
    fail();
    frame.run(() => {
      a.retry();
      a.set({ id: 2 });
    });
    await settle();
    server.transition([["notes:get", { id: 1 }, { value: "other" }]]);
    frame.run(() => {
      expect(a.data()).toBeUndefined();
      expect(b.data()).toBe("other");
      a.set("skip");
      expect(a.retry()).toBe(false);
    });
    await settle();
    sent.mockClear();
    fail();
    frame.run(() => b.retry());
    stopB();
    stop();
    await settle();
    expect(sent).toHaveBeenCalledOnce();
    expect(JSON.parse(sent.mock.calls[0][0]).modifications).toMatchObject([
      { type: "Remove" },
    ]);
    expect(server.querySet()).toEqual([]);
    await frame.run(() => convex.close());
  });

  test("recomputes one failed handler for both readers", () => {
    context.start().run(() => {
      const convex = reatomConvexClientFake();
      let calls = 0;
      convex.handleQuery(get, () => {
        if (++calls === 1) throw new Error("failed");
        return "fresh";
      });
      const a = atom({ id: 1 }).extend(withConvexQuery(convex, get));
      const b = atom({ id: 1 }).extend(withConvexQuery(convex, get));
      expect(a.status()).toBe("error");
      expect(b.retry()).toBe(true);
      expect([a.data(), b.data()]).toEqual(["fresh", "fresh"]);
      expect(calls).toBe(2);
    });
  });

  test("ignores a delayed fake retry after switching arguments or disconnecting", async () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const ready = atom(false);
    const a = atom({ id: 1 }).extend(withConvexQuery(convex, get));
    const b = atom({ id: 1 }).extend(withConvexQuery(convex, get));
    const seen: unknown[] = [];
    const stop = frame.run(() => {
      convex.handleQuery(get, ({ id }) =>
        id === 1 && !ready() ? loading : String(id),
      );
      convex.failNext(get, new Error("failed"), ({ id }) => id === 1);
      a.data.subscribe(noop);
      return b.status.subscribe((status) => seen.push(status));
    });
    frame.run(() => {
      expect(a.retry()).toBe(true);
      expect(b.retry()).toBe(false);
      a.set({ id: 2 });
    });
    await settle();
    stop();
    frame.run(() => {
      ready.set(true);
      expect(a.data()).toBe("2");
    });
    await settle();
    expect(seen).toEqual(["error", "loading"]);
  });

  test("subscribes the atom's arguments and swaps them in one message", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const id = atom<number | null>(1, "id");
    const note = computed(() => {
      const current = id();
      return current === null ? "skip" : { id: current };
    }, "note").extend(withConvexQuery(convex, get));

    const seen: unknown[] = [];
    const unsubscribe = frame.run(() =>
      note.data.subscribe((value) => seen.push(value)),
    );
    await settle();
    server.open();
    expect(server.querySet()).toEqual([
      JSON.stringify({ udfPath: "notes:get", args: { id: 1 } }),
    ]);
    frame.run(() => {
      expect(note.status()).toBe("loading");
      expect(note.ready()).toBe(false);
    });

    server.transition([["notes:get", { id: 1 }, { value: "one" }]]);
    await settle();
    frame.run(() => {
      expect(note.data()).toBe("one");
      expect(note.status()).toBe("success");
      expect(note.ready()).toBe(true);
      expect(note.query()).toBe(convex.query(get, { id: 1 }));
    });

    const sent = vi.spyOn(server.socket, "send");
    frame.run(() => id.set(2));
    await settle();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sent.mock.calls[0][0]).modifications).toMatchObject([
      { type: "Add", args: [{ id: 2 }] },
      { type: "Remove" },
    ]);
    server.transition([["notes:get", { id: 2 }, { value: "two" }]]);
    await settle();

    frame.run(() => id.set(null));
    await settle();
    expect(server.querySet()).toEqual([]);
    frame.run(() => {
      expect(note.status()).toBe("skipped");
      expect(note.ready()).toBe(true);
      expect(note.query()).toBeUndefined();
      expect(note.data()).toBeUndefined();
    });
    expect(seen).toEqual([undefined, "one", undefined, "two", undefined]);

    unsubscribe();
    await frame.run(() => convex.close());
  });

  test("keeps a ConvexError a query failed with", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const notes = atom({ tag: "x" }, "notes").extend(
      withConvexQuery(convex, list),
    );
    frame.run(() => notes.error.subscribe(noop));
    await settle();
    server.open();
    server.transition([
      ["notes:list", { tag: "x" }, { error: "nope", errorData: { code: 1 } }],
    ]);
    frame.run(() => {
      expect(notes.status()).toBe("error");
      expect(notes.ready()).toBe(true);
      expect(notes.error()).toBeInstanceOf(ConvexError);
      expect((notes.error() as ConvexError<any>).data).toEqual({ code: 1 });
      expect(notes.data()).toBeUndefined();
    });
    await frame.run(() => convex.close());
  });

  test("reads the client from a function, so the client can change", () => {
    const frame = context.start();
    const first = reatomConvexClientFake();
    const second = reatomConvexClientFake();
    const client = atom(first, "client");
    frame.run(() => {
      first.handleQuery(list, () => ["first"]);
      second.handleQuery(list, () => ["second"]);
    });
    const notes = atom({}, "notes").extend(withConvexQuery(client, list));
    frame.run(() => {
      notes.data.subscribe(noop);
      expect(notes.data()).toEqual(["first"]);
      client.set(second);
      expect(notes.data()).toEqual(["second"]);
    });
  });

  test("follows a fake's handlers", () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const ready = atom(false, "ready");
    frame.run(() =>
      convex.handleQuery(get, ({ id }) => (ready() ? `note ${id}` : loading)),
    );
    const note = atom({ id: 1 }, "note").extend(withConvexQuery(convex, get));
    frame.run(() => {
      note.data.subscribe(noop);
      expect(note.status()).toBe("loading");
      ready.set(true);
      expect(note.data()).toBe("note 1");
      note.set({ id: 2 });
      expect(note.data()).toBe("note 2");
    });
  });

  test("refuses an atom that already has one of its atoms", () => {
    const convex = reatomConvexClientFake();
    const taken = atom({ id: 1 }, "taken").extend(() => ({ status: 1 }));
    expect(() => taken.extend(withConvexQuery(convex, get))).toThrow(
      "taken already has status",
    );
  });

  test("types the state, the arguments and the result", () => {
    const convex = reatomConvexClientFake();
    const note = atom({ id: 1 }, "note").extend(withConvexQuery(convex, get));
    expectTypeOf(note.data).toEqualTypeOf<Computed<string | undefined>>();
    expectTypeOf(note.status).toEqualTypeOf<Computed<ConvexQueryStatus>>();
    expectTypeOf(note.query).toEqualTypeOf<
      Computed<ReatomQuery<string> | undefined>
    >();
    // The atom keeps its own API.
    expectTypeOf(note).toMatchTypeOf<Atom<{ id: number }>>();
    expectTypeOf(
      computed(() => "skip" as const, "skipped").extend(
        withConvexQuery(convex, get),
      ).data,
    ).toEqualTypeOf<Computed<string | undefined>>();

    // Like Reatom's own extensions, a mismatch shows in the extended type.
    expectTypeOf(
      atom({}, "noId").extend(withConvexQuery(convex, get)),
    ).toHaveProperty("withConvexQuery_ERROR");
    expectTypeOf(
      atom({ id: "1" }, "wrongId").extend(withConvexQuery(convex, get)),
    ).toHaveProperty("withConvexQuery_ERROR");
  });
});

describe("withConvexPaginatedQuery", () => {
  test("drops both halves on restart and subscribes the next split", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const notes = frame.run(() =>
      convex.paginatedQuery(page, { tag: "a" }, { initialNumItems: 2 }),
    );
    frame.run(() => notes.state.subscribe(noop));
    await settle();
    server.open();
    const args = (cursor: string | null, endCursor?: string) => ({
      tag: "a",
      paginationOpts: {
        cursor,
        numItems: 2,
        id: -1,
        ...(endCursor ? { endCursor } : {}),
      },
    });
    const split = () =>
      server.transition([
        [
          "notes:page",
          args(null),
          {
            value: {
              page: [1, 2, 3, 4],
              isDone: false,
              continueCursor: "4",
              splitCursor: "2",
              pageStatus: "SplitRequired",
            },
          },
        ],
      ]);
    split();
    await settle();
    server.transition([
      [
        "notes:page",
        args(null, "2"),
        { value: { page: [1, 2], isDone: false, continueCursor: "2" } },
      ],
      [
        "notes:page",
        args("2", "4"),
        { value: { page: [3, 4], isDone: false, continueCursor: "4" } },
      ],
    ]);
    await settle();
    expect(server.querySet()).toHaveLength(2);
    frame.run(() => notes.restart());
    await settle();
    expect(server.querySet()).toHaveLength(1);
    split();
    await settle();
    expect(server.querySet()).toHaveLength(3);
    await frame.run(() => convex.close());
  });

  test("refreshes a failed later page shared by two lists", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const listOf = (initialNumItems: number) =>
      frame.run(() =>
        convex.paginatedQuery(page, { tag: "a" }, { initialNumItems }),
      );
    const a = listOf(2);
    const b = listOf(3);
    frame.run(() => {
      a.state.subscribe(noop);
      b.state.subscribe(noop);
    });
    await settle();
    server.open();
    const args = (numItems: number, cursor: string | null = null) => ({
      tag: "a",
      paginationOpts: { numItems, cursor, id: -1 },
    });
    const first = { value: { page: [1], isDone: false, continueCursor: "c" } };
    server.transition([
      ["notes:page", args(2), first],
      ["notes:page", args(3), first],
    ]);
    frame.run(() => {
      a.loadMore(1);
      b.loadMore(1);
    });
    await settle();
    server.transition([["notes:page", args(1, "c"), { error: "bad" }]]);
    frame.run(() => {
      expect(b.error()).toBeDefined();
      a.restart();
    });
    await settle();
    server.transition([["notes:page", args(2), first]]);
    frame.run(() => {
      a.loadMore(1);
      expect(a.error()).toBeUndefined();
      expect(b.status()).toBe("LoadingMore");
    });
    server.transition([
      [
        "notes:page",
        args(1, "c"),
        { value: { page: [2], isDone: true, continueCursor: "d" } },
      ],
    ]);
    frame.run(() => {
      expect(a.results()).toEqual([1, 2]);
      expect(b.results()).toEqual([1, 2]);
    });
    await frame.run(() => convex.close());
  });

  test("keeps the displayed items during restart with keepPreviousData", () => {
    context.start().run(() => {
      const convex = reatomConvexClientFake();
      convex.handleQuery(page, ({ paginationOpts }) =>
        paginate([1, 2], paginationOpts),
      );
      const notes = atom({ tag: "a" }).extend(
        withConvexPaginatedQuery(convex, page, {
          initialNumItems: 2,
          keepPreviousData: true,
        }),
      );
      expect(notes.results()).toEqual([1, 2]);
      const release = convex.hold(page);
      notes.restart();
      expect(notes.status()).toBe("LoadingFirstPage");
      expect(notes.results()).toEqual([1, 2]);
      release();
      expect(notes.status()).toBe("Exhausted");
    });
  });

  test("restarts at the original first page after a later error", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const notes = atom<{ tag: string } | "skip">({ tag: "a" }).extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 2, id: 7 }),
    );
    const first = {
      tag: "a",
      paginationOpts: { cursor: null, numItems: 2, id: 7 },
    };
    frame.run(() => notes.results.subscribe(noop));
    await settle();
    server.open();
    server.transition([
      [
        "notes:page",
        first,
        { value: paginate([1, 2, 3], first.paginationOpts) },
      ],
    ]);
    frame.run(() => notes.loadMore(1));
    await settle();
    server.transition([
      [
        "notes:page",
        { tag: "a", paginationOpts: { cursor: "2", numItems: 1, id: 7 } },
        { error: "failed" },
      ],
    ]);
    frame.run(() => {
      expect(notes.error()).toBeDefined();
      expect(notes.restart()).toBe(true);
      expect(notes.error()).toBeUndefined();
      expect(notes.results()).toEqual([]);
      expect(notes.status()).toBe("LoadingFirstPage");
    });
    await settle();
    expect(server.querySet()).toHaveLength(1);
    server.transition([
      ["notes:page", first, { value: paginate([4], first.paginationOpts) }],
    ]);
    frame.run(() => {
      expect(notes.results()).toEqual([4]);
      notes.set("skip");
      expect(notes.restart()).toBe(false);
    });
    await frame.run(() => convex.close());
  });

  test("restarts failed first and later pages on the fake", () => {
    context.start().run(() => {
      const convex = reatomConvexClientFake();
      const failed = new Set<string | null>();
      convex.handleQuery(page, ({ paginationOpts }) => {
        if (!failed.has(paginationOpts.cursor)) {
          failed.add(paginationOpts.cursor);
          throw new Error("failed");
        }
        return paginate([1, 2], paginationOpts);
      });
      const notes = convex.paginatedQuery(
        page,
        { tag: "a" },
        { initialNumItems: 1 },
      );
      expect(notes.error()).toBeDefined();
      notes.restart();
      expect(notes.results()).toEqual([1]);
      notes.loadMore(1);
      expect(notes.error()).toBeDefined();
      notes.restart();
      notes.loadMore(1);
      expect(notes.results()).toEqual([1, 2]);
    });
  });

  test("pages through the atom's arguments and skips", () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    frame.run(() =>
      convex.handleQuery(page, ({ tag, paginationOpts }) =>
        paginate(
          [1, 2, 3, 4, 5].filter((item) => tag === "all" || item % 2 === 1),
          paginationOpts,
        ),
      ),
    );
    const tag = atom<string | null>("all", "tag");
    const notes = computed(() => {
      const current = tag();
      return current === null ? "skip" : { tag: current };
    }, "notes").extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 2 }),
    );
    frame.run(() => {
      notes.results.subscribe(noop);
      expect(notes.results()).toEqual([1, 2]);
      expect(notes.status()).toBe("CanLoadMore");
      expect(notes.loadMore(2)).toBe(true);
      expect(notes.results()).toEqual([1, 2, 3, 4]);

      tag.set("odd");
      expect(notes.results()).toEqual([1, 3]);
      expect(notes.loadMore(5)).toBe(true);
      expect(notes.results()).toEqual([1, 3, 5]);
      expect(notes.status()).toBe("Exhausted");

      tag.set(null);
      expect(notes.status()).toBe("Skipped");
      expect(notes.results()).toEqual([]);
      expect(notes.query()).toBeUndefined();
      expect(notes.loadMore(2)).toBe(false);
    });
  });

  test.each([false, true])(
    "starts over once resubscribed, keepPreviousData: %s",
    async (keepPreviousData) => {
      const frame = context.start();
      const convex = reatomConvexClientFake();
      frame.run(() =>
        convex.handleQuery(page, ({ paginationOpts }) =>
          paginate([1, 2, 3], paginationOpts),
        ),
      );
      const notes = atom({ tag: "a" }, "notes").extend(
        withConvexPaginatedQuery(convex, page, {
          initialNumItems: 1,
          keepPreviousData,
        }),
      );
      let unsubscribe = frame.run(() => notes.results.subscribe(noop));
      frame.run(() => {
        expect(notes.loadMore(1)).toBe(true);
        expect(notes.results()).toEqual([1, 2]);
      });
      unsubscribe();
      await settle();
      unsubscribe = frame.run(() => notes.results.subscribe(noop));
      frame.run(() => {
        expect(notes.results()).toEqual([1]);
        expect(notes.loadMore(1)).toBe(true);
        expect(notes.results()).toEqual([1, 2]);
      });
      unsubscribe();
    },
  );

  test.each([false, true])(
    "starts over on arguments it left, keepPreviousData: %s",
    async (keepPreviousData) => {
      const frame = context.start();
      const convex = reatomConvexClientFake();
      frame.run(() =>
        convex.handleQuery(page, ({ tag, paginationOpts }) =>
          paginate(tag === "a" ? [1, 2, 3] : [4, 5, 6], paginationOpts),
        ),
      );
      const tag = atom("a", "tag");
      const notes = computed(() => ({ tag: tag() }), "notes").extend(
        withConvexPaginatedQuery(convex, page, {
          initialNumItems: 1,
          keepPreviousData,
        }),
      );
      const unsubscribe = frame.run(() => notes.results.subscribe(noop));
      frame.run(() => {
        expect(notes.loadMore(1)).toBe(true);
        expect(notes.results()).toEqual([1, 2]);
        tag.set("b");
        expect(notes.results()).toEqual([4]);
      });
      await settle();
      frame.run(() => {
        tag.set("a");
        expect(notes.results()).toEqual([1]);
      });
      unsubscribe();
    },
  );

  test("types the items and the arguments without paginationOpts", () => {
    const convex = reatomConvexClientFake();
    const notes = atom({ tag: "a" }, "notes").extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 1 }),
    );
    expectTypeOf(notes.results).toEqualTypeOf<Computed<number[]>>();
    expectTypeOf(notes.loadMore).toEqualTypeOf<
      Action<[numItems: number], boolean>
    >();
    expectTypeOf(
      atom({}, "noTag").extend(
        withConvexPaginatedQuery(convex, page, { initialNumItems: 1 }),
      ),
    ).toHaveProperty("withConvexPaginatedQuery_ERROR");
  });
});

test("passes typed arguments directly to a mutation action", async () => {
  const frame = context.start();
  const convex = reatomConvexClientFake();
  const save = reatomConvexMutation(() => convex, add, {
    optimisticUpdate: updateStore((_store, args) => {
      expectTypeOf(args).toEqualTypeOf<{ text: string }>();
      expect(args.text).toBe("hello");
    }),
  });
  expectTypeOf(save).parameters.toEqualTypeOf<[{ text: string }]>();
  expectTypeOf(save).returns.toEqualTypeOf<Promise<string>>();
  const result = frame.run(() => {
    convex.handleMutation(add, ({ text }) => text);
    const promise = save({ text: "hello" });
    expect(save.ready()).toBe(false);
    return promise;
  });
  await expect(result).resolves.toBe("hello");
  expect(frame.run(() => save.ready())).toBe(true);
});

describe("withConvexMutation", () => {
  test("runs the mutation with the arguments the action returns", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const notes = atom({}, "notes").extend(withConvexQuery(convex, list));
    const addNote = action(
      (text: string) => ({ text: text.trim() }),
      "addNote",
    ).extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: updateStore((store, { text }) => {
          const current = store.getQuery(list, {});
          if (current) store.setQuery(list, {}, [...current, text]);
        }),
      }),
    );
    frame.run(() => notes.data.subscribe(noop));
    await settle();
    server.open();
    server.transition([["notes:list", {}, { value: ["a"] }]]);

    const result = frame.run(() => addNote("  b "));
    frame.run(() => {
      expect(notes.data()).toEqual(["a", "b"]);
      expect(addNote.ready()).toBe(false);
      expect(addNote.pending()).toBe(1);
    });
    await settle();
    expect(requests()).toMatchObject([
      { type: "Mutation", udfPath: "notes:add", args: [{ text: "b" }] },
    ]);
    server.respond(0, { value: "id-b" });
    server.transition([["notes:list", {}, { value: ["a", "b"] }]]);
    await expect(result).resolves.toBe("id-b");
    frame.run(() => {
      expect(addNote.ready()).toBe(true);
      expect(addNote.error()).toBeUndefined();
      expect(notes.data()).toEqual(["a", "b"]);
    });
    await frame.run(() => convex.close());
  });

  test("a failed mutation rejects and lands in `error`", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withConvexMutation(convex, add),
    );
    const result = frame.run(() => addNote("b"));
    await settle();
    server.open();
    await settle();
    server.respond(0, { error: "Too long", errorData: { max: 1 } });
    await expect(result).rejects.toBeInstanceOf(ConvexError);
    frame.run(() => {
      expect(addNote.ready()).toBe(true);
      expect(addNote.error()).toBeInstanceOf(ConvexError);
      expect((addNote.error() as ConvexError<any>).data).toEqual({ max: 1 });
    });
    await frame.run(() => convex.close());
  });

  test("awaits arguments, and sends none when the action returns nothing", async () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const calls: unknown[] = [];
    frame.run(() => {
      convex.handleMutation(add, ({ text }) => {
        calls.push(text);
        return `id-${text}`;
      });
      convex.handleMutation(clear, (args) => {
        calls.push(args);
        return null;
      });
    });
    const upload = atom("", "upload");
    const addUploaded = action(async (name: string) => {
      await wrap(Promise.resolve());
      upload.set(name);
      return { text: `uploaded ${name}` };
    }, "addUploaded").extend(withConvexMutation(convex, add));
    const clearNotes = action(() => {}, "clearNotes").extend(
      withConvexMutation(() => convex, clear),
    );

    await expect(frame.run(() => addUploaded("a.png"))).resolves.toBe(
      "id-uploaded a.png",
    );
    await expect(frame.run(() => clearNotes())).resolves.toBeNull();
    expect(calls).toEqual(["uploaded a.png", {}]);
    frame.run(() => {
      expect(upload()).toBe("a.png");
      expect(addUploaded.ready()).toBe(true);
    });
  });

  test("types the action's parameters and result", () => {
    const convex = reatomConvexClientFake();
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withActions(() => ({ draft: () => "" })),
      withConvexMutation(convex, add),
    );
    expectTypeOf(addNote).parameters.toEqualTypeOf<[text: string]>();
    expectTypeOf(addNote).returns.toEqualTypeOf<Promise<string>>();
    expectTypeOf(addNote.onFulfill).parameter(0).toEqualTypeOf<string>();
    // Other extensions' properties stay.
    expectTypeOf(addNote.draft).toEqualTypeOf<Action<[], string>>();

    action(() => ({ body: "a" }), "wrongArgs").extend(
      // @ts-expect-error notes:add takes a text.
      withConvexMutation(convex, add),
    );
    action(() => {}, "noArgs").extend(
      // @ts-expect-error notes:add has a required argument.
      withConvexMutation(convex, add),
    );
    withConvexMutation(convex, add, {
      // @ts-expect-error The update gets the mutation's arguments.
      optimisticUpdate: updateStore((_store, { body }: { body: string }) => {
        void body;
      }),
    });
    withConvexMutation(convex, add, {
      // @ts-expect-error A store update goes through updateStore.
      optimisticUpdate: (_store: unknown, _args: { text: string }) => {},
    });
  });
});

describe("withConvexAction", () => {
  test("runs the action with the arguments the Reatom action returns", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const sendMail = action((to: string) => ({ to }), "sendMail").extend(
      withConvexAction(convex, send),
    );
    expectTypeOf(sendMail).returns.toEqualTypeOf<Promise<string>>();

    const sent = frame.run(() => sendMail("a@b.c"));
    await settle();
    server.open();
    await settle();
    expect(requests()).toMatchObject([
      { type: "Action", udfPath: "mail:send", args: [{ to: "a@b.c" }] },
    ]);
    frame.run(() => expect(sendMail.ready()).toBe(false));
    server.respond(0, { value: "queued" });
    await expect(sent).resolves.toBe("queued");
    frame.run(() => expect(sendMail.ready()).toBe(true));
    await frame.run(() => convex.close());
  });
});

describe("withConvexQuery on an action", () => {
  test("reads the query once and unsubscribes", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const loadNote = action((id: number) => ({ id }), "loadNote").extend(
      withConvexQuery(convex, get),
    );
    expectTypeOf(loadNote).returns.toEqualTypeOf<Promise<string>>();

    const loaded = frame.run(() => loadNote(1));
    frame.run(() => expect(loadNote.ready()).toBe(false));
    await settle();
    server.open();
    expect(server.querySet()).toEqual([
      JSON.stringify({ udfPath: "notes:get", args: { id: 1 } }),
    ]);
    server.transition([["notes:get", { id: 1 }, { value: "one" }]]);
    await expect(loaded).resolves.toBe("one");
    await settle();
    expect(server.querySet()).toEqual([]);
    frame.run(() => expect(loadNote.ready()).toBe(true));
    await frame.run(() => convex.close());
  });

  test("resolves with a result another reader holds", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const note = atom({ id: 1 }, "note").extend(withConvexQuery(convex, get));
    const loadNote = action((id: number) => ({ id }), "loadNote").extend(
      withConvexQuery(convex, get),
    );
    frame.run(() => note.data.subscribe(noop));
    await settle();
    server.open();
    server.transition([["notes:get", { id: 1 }, { value: "one" }]]);

    await expect(frame.run(() => loadNote(1))).resolves.toBe("one");
    await settle();
    // The atom's subscription stays.
    expect(server.querySet()).toHaveLength(1);
    await frame.run(() => convex.close());
  });

  test("rejects with the error the query failed with", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const loadNote = action((id: number) => ({ id }), "loadNote").extend(
      withConvexQuery(convex, get),
    );
    const loaded = frame.run(() => loadNote(1));
    await settle();
    server.open();
    server.transition([
      ["notes:get", { id: 1 }, { error: "missing", errorData: { id: 1 } }],
    ]);
    await expect(loaded).rejects.toBeInstanceOf(ConvexError);
    frame.run(() => {
      expect((loadNote.error() as ConvexError<any>).data).toEqual({ id: 1 });
    });
    await settle();
    expect(server.querySet()).toEqual([]);
    await frame.run(() => convex.close());
  });

  test("an abort rejects and unsubscribes before a result", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const loadNote = action((id: number) => ({ id }), "loadNote").extend(
      withConvexQuery(convex, get),
      withAbort(),
    );
    const loaded = frame.run(() => loadNote(1));
    await settle();
    server.open();
    expect(server.querySet()).toHaveLength(1);
    frame.run(() => loadNote.abort("cancelled"));
    await expect(loaded).rejects.toThrow();
    await settle();
    expect(server.querySet()).toEqual([]);
    await frame.run(() => convex.close());
  });

  test("an abort while arguments resolve subscribes nothing", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    let release!: () => void;
    const loadNote = action(async (id: number) => {
      await wrap(new Promise<void>((resolve) => (release = resolve)));
      return { id };
    }, "loadNote").extend(withConvexQuery(convex, get), withAbort());
    const loaded = frame.run(() => loadNote(1));
    frame.run(() => loadNote.abort("cancelled"));
    release();
    await expect(loaded).rejects.toThrow();
    await settle();
    // Nothing subscribed, so the client never connected.
    expect(() => server.socket).toThrow("no socket");
    await frame.run(() => convex.close());
  });

  test("checks what the action returns", () => {
    const convex = reatomConvexClientFake();
    expectTypeOf(
      action(() => ({ id: "1" }), "wrongId").extend(
        withConvexQuery(convex, get),
      ),
    ).toHaveProperty("withConvexQuery_ERROR");
    expectTypeOf(
      action(() => {}, "noArgs").extend(withConvexQuery(convex, list)),
    ).returns.toEqualTypeOf<Promise<string[]>>();
  });
});

describe("updateQuery", () => {
  test("updates a query atom's value while the mutation is pending", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const notes = atom({ tag: "a" }, "notes").extend(
      withConvexQuery(convex, list),
    );
    const other = atom({}, "other").extend(withConvexQuery(convex, list));
    const calls: unknown[] = [];
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: [
          updateStore((_store, args) => calls.push(args)),
          updateQuery(notes, (current, { text }) => [...current, text]),
        ],
      }),
    );
    frame.run(() => {
      notes.data.subscribe(noop);
      other.data.subscribe(noop);
    });
    await settle();
    server.open();
    server.transition([
      ["notes:list", { tag: "a" }, { value: ["a1"] }],
      ["notes:list", {}, { value: ["a1", "b1"] }],
    ]);

    const result = frame.run(() => addNote("a2"));
    frame.run(() => {
      expect(notes.data()).toEqual(["a1", "a2"]);
      // Only the atom's arguments change.
      expect(other.data()).toEqual(["a1", "b1"]);
    });
    expect(calls).toEqual([{ text: "a2" }]);
    await settle();
    server.respond(0, { value: "id" });
    server.transition([["notes:list", { tag: "a" }, { value: ["a1", "a2"] }]]);
    await expect(result).resolves.toBe("id");
    frame.run(() => expect(notes.data()).toEqual(["a1", "a2"]));
    await frame.run(() => convex.close());
  });

  test("updates each loaded page of a paginated atom", async () => {
    const frame = context.start();
    const convex = reatomConvexClient(URL, clientOptions(server));
    const pages = atom({ tag: "a" }, "pages").extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 2 }),
    );
    const addFirst = action(
      (n: number) => ({ text: String(n) }),
      "addFirst",
    ).extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: updateQuery(
          pages,
          (items, { text }, { first, last }) =>
            first
              ? [Number(text), ...items]
              : last
                ? [...items, -Number(text)]
                : items,
        ),
      }),
    );
    frame.run(() => pages.results.subscribe(noop));
    await settle();
    server.open();
    server.transition([
      [
        "notes:page",
        { tag: "a", paginationOpts: { cursor: null, numItems: 2, id: -1 } },
        { value: { page: [1, 2], isDone: false, continueCursor: "c" } },
      ],
    ]);
    frame.run(() => pages.loadMore(2));
    await settle();
    server.transition([
      [
        "notes:page",
        { tag: "a", paginationOpts: { cursor: "c", numItems: 2, id: -1 } },
        { value: { page: [3], isDone: true, continueCursor: "e" } },
      ],
    ]);

    void frame.run(() => addFirst(9));
    frame.run(() => expect(pages.results()).toEqual([9, 1, 2, 3, -9]));
    await frame.run(() => convex.close());
  });

  test("updates a fake's query while its handler is pending", async () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const stored = atom<string[]>([], "stored");
    let release!: () => void;
    frame.run(() => {
      convex.handleQuery(list, () => stored());
      convex.handleMutation(add, async ({ text }) => {
        await wrap(new Promise<void>((resolve) => (release = resolve)));
        stored.set((all) => [...all, text]);
        return text;
      });
    });
    const notes = atom({}, "notes").extend(withConvexQuery(convex, list));
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: updateQuery(notes, (current, { text }) => [
          ...current,
          `${text}?`,
        ]),
      }),
    );
    frame.run(() => notes.data.subscribe(noop));
    const done = frame.run(() => addNote("a"));
    frame.run(() => expect(notes.data()).toEqual(["a?"]));
    release();
    await expect(done).resolves.toBe("a");
    frame.run(() => expect(notes.data()).toEqual(["a"]));
  });

  test("binds the client and query arguments of the call, not of resolved arguments", async () => {
    const frame = context.start();
    const first = reatomConvexClientFake("first");
    const second = reatomConvexClientFake("second");
    const current = atom(first, "client");
    const id = atom(1, "id");
    const releases: Array<() => void> = [];
    frame.run(() => {
      for (const convex of [first, second]) {
        convex.handleQuery(
          get,
          ({ id }) => `${convex === first ? "first" : "second"} ${id}`,
        );
        convex.handleMutation(add, async ({ text }) => {
          await wrap(new Promise<void>((resolve) => releases.push(resolve)));
          return text;
        });
      }
    });
    const note = computed(() => ({ id: id() }), "note").extend(
      withConvexQuery(() => current(), get),
    );
    let resolveArgs!: (args: { text: string }) => void;
    const addNote = action(
      () => new Promise<{ text: string }>((resolve) => (resolveArgs = resolve)),
      "addNote",
    ).extend(
      withConvexMutation(() => current(), add, {
        optimisticUpdate: updateQuery(
          note,
          (value, { text }) => `${value} ${text}`,
        ),
      }),
    );
    const done = frame.run(() => addNote());
    frame.run(() => {
      current.set(second);
      id.set(2);
    });
    resolveArgs({ text: "optimistic" });
    await settle();
    frame.run(() => {
      expect(first.query(get, { id: 1 }).data()).toBe("first 1 optimistic");
      expect(note.data()).toBe("second 2");
    });
    expect(releases).toHaveLength(1);
    releases[0]();
    await expect(done).resolves.toBe("optimistic");
  });

  test("replays a fake's pending update over a query opened after another read", async () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    let release!: () => void;
    frame.run(() => {
      convex.handleQuery(list, ({ tag }) => [tag ?? "base"]);
      convex.handleQuery(get, ({ id }) => String(id));
      convex.handleMutation(add, async ({ text }) => {
        await wrap(new Promise<void>((resolve) => (release = resolve)));
        return text;
      });
    });
    const unrelated = atom({ id: 1 }, "unrelated").extend(
      withConvexQuery(convex, get),
    );
    const notes = atom({}, "notes").extend(withConvexQuery(convex, list));
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: updateStore((store, { text }) => {
          const current = store.getQuery(list, {});
          if (current !== undefined)
            store.setQuery(list, {}, [...current, text]);
        }),
      }),
    );
    frame.run(() => unrelated.data.subscribe(noop));
    const done = frame.run(() => addNote("optimistic"));
    frame.run(() => {
      expect(unrelated.data()).toBe("1");
      notes.data.subscribe(noop);
      expect(notes.data()).toEqual(["base", "optimistic"]);
    });
    release();
    await expect(done).resolves.toBe("optimistic");
    frame.run(() => expect(notes.data()).toEqual(["base"]));
  });

  test("leaves a skipped atom alone", async () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    frame.run(() => convex.handleMutation(add, ({ text }) => text));
    const notes = atom<{ tag: string } | "skip">("skip", "notes").extend(
      withConvexQuery(convex, list),
    );
    const update = vi.fn((current: string[]) => current);
    const addNote = action((text: string) => ({ text }), "addNote").extend(
      withConvexMutation(convex, add, {
        optimisticUpdate: updateQuery(notes, update),
      }),
    );
    await expect(frame.run(() => addNote("a"))).resolves.toBe("a");
    expect(update).not.toHaveBeenCalled();
  });

  test("takes only atoms extended with a query extension", () => {
    expect(() =>
      updateQuery(atom({}, "plain") as never, (current: unknown) => current),
    ).toThrow("updateQuery takes an atom extended with withConvexQuery");
  });

  test("types the value, the page and the mutation's arguments", () => {
    const convex = reatomConvexClientFake();
    const notes = atom({}, "notes").extend(withConvexQuery(convex, list));
    const pages = atom({ tag: "a" }, "pages").extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 1 }),
    );
    withConvexMutation(convex, add, {
      optimisticUpdate: [
        updateQuery(notes, (current, args) => {
          expectTypeOf(current).toEqualTypeOf<string[]>();
          expectTypeOf(args).toEqualTypeOf<{ text: string }>();
          return current;
        }),
        updateQuery(pages, (items, args, position) => {
          expectTypeOf(items).toEqualTypeOf<number[]>();
          expectTypeOf(args).toEqualTypeOf<{ text: string }>();
          expectTypeOf(position).toEqualTypeOf<ConvexPagePosition>();
          return items;
        }),
      ],
    });
    withConvexMutation(convex, add, {
      optimisticUpdate: updateStore((store, args) => {
        expectTypeOf(store).toEqualTypeOf<OptimisticLocalStore>();
        expectTypeOf(args).toEqualTypeOf<{ text: string }>();
      }),
    });
    withConvexMutation(convex, add, {
      // @ts-expect-error notes:list holds strings.
      optimisticUpdate: updateQuery(notes, () => [1]),
    });
  });

  test("rejects a name or type the mutation's arguments don't have", () => {
    const convex = reatomConvexClientFake();
    const notes = atom({}, "notes").extend(withConvexQuery(convex, list));
    const pages = atom({ tag: "a" }, "pages").extend(
      withConvexPaginatedQuery(convex, page, { initialNumItems: 1 }),
    );
    withConvexMutation(convex, add, {
      // @ts-expect-error notes:add takes `text`, not `body`.
      optimisticUpdate: updateQuery(notes, (current, { body }) => [
        ...current,
        String(body),
      ]),
    });
    withConvexMutation(convex, add, {
      optimisticUpdate: updateQuery(notes, (current, { text }) => {
        // @ts-expect-error `text` is a string.
        const length: number = text;
        return current.slice(length);
      }),
    });
    withConvexMutation(convex, add, {
      optimisticUpdate: [
        // @ts-expect-error notes:add takes `text`, not `body`.
        updateQuery(pages, (items, { body }) => [...items, Number(body)]),
        updateQuery(pages, (items, { text }) => {
          // @ts-expect-error `text` is a string.
          const n: number = text;
          return [...items, n];
        }),
        // @ts-expect-error notes:add takes `text`, not `body`.
        updateStore((_store, { body }) => void body),
      ],
    });
  });
});

describe("keepPreviousData", () => {
  test("keeps a query's value while the new arguments load", () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const ready = atom(new Set([1]), "ready");
    frame.run(() =>
      convex.handleQuery(get, ({ id }) =>
        ready().has(id) ? `note ${id}` : loading,
      ),
    );
    const id = atom<number | null>(1, "id");
    const args = computed(() => {
      const current = id();
      return current === null ? "skip" : { id: current };
    }, "args");
    const stable = args.extend(
      withConvexQuery(convex, get, { keepPreviousData: true }),
    );
    frame.run(() => {
      stable.data.subscribe(noop);
      expect(stable.data()).toBe("note 1");
      id.set(2);
      expect(stable.status()).toBe("loading");
      expect(stable.data()).toBe("note 1");
      ready.set(new Set([1, 2]));
      expect(stable.data()).toBe("note 2");
      // Skipping clears it.
      id.set(null);
      expect(stable.data()).toBeUndefined();
    });
  });

  test("keeps a paginated query's items while the first new page loads", () => {
    const frame = context.start();
    const convex = reatomConvexClientFake();
    const loaded = atom(new Set(["a"]), "loaded");
    frame.run(() =>
      convex.handleQuery(page, ({ tag, paginationOpts }) =>
        loaded().has(tag)
          ? paginate(tag === "a" ? [1, 2] : [3, 4], paginationOpts)
          : loading,
      ),
    );
    const tag = atom("a", "tag");
    const pages = computed(() => ({ tag: tag() }), "pages").extend(
      withConvexPaginatedQuery(convex, page, {
        initialNumItems: 5,
        keepPreviousData: true,
      }),
    );
    frame.run(() => {
      pages.results.subscribe(noop);
      expect(pages.results()).toEqual([1, 2]);
      tag.set("b");
      expect(pages.status()).toBe("LoadingFirstPage");
      expect(pages.results()).toEqual([1, 2]);
      loaded.set(new Set(["a", "b"]));
      expect(pages.results()).toEqual([3, 4]);
    });
  });
});
