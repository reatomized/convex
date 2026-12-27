/**
 * A client whose functions are handlers a test registers, for UI tests and
 * stories without a deployment. Query handlers run inside computeds, so a
 * handler that reads atoms re-runs when they change, and a mutation handler
 * that writes them updates every query that reads them. A mutation's
 * optimistic update shows while its handler's promise is pending.
 *
 * Handlers and state are per Reatom context, like the real client's.
 */
import {
  action,
  atom,
  computed,
  context,
  noop,
  peek,
  wrap,
  type Atom,
  type Computed,
} from "@reatom/core";
import {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  getFunctionName,
  PaginationOptions,
  PaginationResult,
  UserIdentity,
} from "convex/server";
import { ConvexError, convexToJson, jsonToConvex, Value } from "convex/values";
import { parseArgs } from "../../common/index.js";
import { jwtDecode } from "../../vendor/jwt-decode/index.js";
import { FunctionResult } from "../sync/function_result.js";
import {
  canonicalizeUdfPath,
  QueryToken,
  serializePaginatedPathAndArgs,
} from "../sync/udf_path_utils.js";
import type { AuthTokenFetcher } from "./auth.js";
import type {
  ConnectionState,
  QueryStatus,
  ReatomConvexClient,
  ReatomQuery,
} from "./client.js";
import { withConnectionHooks } from "./connection_hooks.js";
import { identityFromToken } from "./fake_auth.js";
import type { OptimisticLocalStore, OptimisticUpdate } from "convex/browser";
import { reatomPaginatedQuery, ReatomPaginatedQuery } from "./paginated.js";
import type { SocketState } from "./socket.js";

/**
 * Return it from a query handler to keep the query loading.
 *
 * @public
 */
export const loading: unique symbol = Symbol("loading");

/**
 * What a handler knows besides its arguments, like a function's `ctx.auth`.
 *
 * @public
 */
export type FunctionContext = {
  /**
   * The identity of the token the client authenticated with, or the one set on
   * `identity`; `null` without one.
   */
  readonly identity: UserIdentity | null;
};

/** @public */
export type QueryHandler<Query extends FunctionReference<"query">> = (
  args: FunctionArgs<Query>,
  ctx: FunctionContext,
) => FunctionReturnType<Query> | typeof loading;

/** @public */
export type MutationHandler<Mutation extends FunctionReference<"mutation">> = (
  args: FunctionArgs<Mutation>,
  ctx: FunctionContext,
) => FunctionReturnType<Mutation> | Promise<FunctionReturnType<Mutation>>;

/** @public */
export type ActionHandler<Action extends FunctionReference<"action">> = (
  args: FunctionArgs<Action>,
  ctx: FunctionContext,
) => FunctionReturnType<Action> | Promise<FunctionReturnType<Action>>;

type FunctionType = "query" | "mutation" | "action";
type AnyHandler = (args: any, ctx: FunctionContext) => unknown;
type Handlers = { readonly [Type in FunctionType]: Map<string, AnyHandler> };

const capitalized = { query: "Query", mutation: "Mutation", action: "Action" };

/**
 * A function called on a fake client without a handler. Reading such a query
 * throws it; calling such a mutation or action throws it before returning a
 * promise. The fake also logs it with `console.error` and lists it in
 * `unhandled`, since app code may catch the throw.
 *
 * @public
 */
export class MissingHandlerError extends Error {
  readonly type: FunctionType;
  readonly udfPath: string;

  constructor(type: FunctionType, udfPath: string) {
    const [module, name] = udfPath.split(":");
    const reference = ["api", ...module.split("/"), name].join(".");
    super(
      `No fake handler for ${type} ${udfPath}. Register one with handle${capitalized[type]}(${reference}, ...).`,
    );
    this.name = "MissingHandlerError";
    this.type = type;
    this.udfPath = udfPath;
  }
}

/**
 * A page of `items` for a paginated query handler. Cursors are offsets into
 * `items`, so an item inserted before a loaded page shifts the pages after it.
 *
 * @public
 */
export function paginate<T>(
  items: readonly T[],
  { cursor, numItems, endCursor }: PaginationOptions,
): PaginationResult<T> {
  const start = cursor === null ? 0 : Number(cursor);
  const end = Math.min(
    endCursor === undefined || endCursor === null
      ? start + numItems
      : Number(endCursor),
    items.length,
  );
  return {
    page: items.slice(start, end),
    isDone: end >= items.length,
    continueCursor: String(end),
  };
}

/**
 * A {@link ReatomConvexClient} that runs registered handlers instead of
 * talking to a deployment.
 *
 * @public
 */
export interface ReatomConvexClientFake extends ReatomConvexClient {
  /** Set by `setAuth` and `clearAuth`; settable to skip the token flow. */
  readonly isAuthenticated: Atom<boolean | null>;
  readonly isRefreshingAuth: Atom<boolean>;
  /**
   * The identity handlers see. `setAuth` sets it from the token's claims and
   * `clearAuth` resets it.
   */
  readonly identity: Atom<UserIdentity | null>;
  readonly socketState: Atom<SocketState>;
  /**
   * Whether `connectionState` reports an open socket, `true` by default.
   * Requests still run while it is `false`.
   */
  readonly connected: Atom<boolean>;
  /** Keep matching queries loading and calls pending until release. */
  hold<Ref extends FunctionReference<FunctionType>>(
    ref: Ref,
    match?: (args: FunctionArgs<Ref>) => boolean,
  ): () => void;
  /** Fail one matching handler invocation. */
  failNext<Ref extends FunctionReference<FunctionType>>(
    ref: Ref,
    error?: Error,
    match?: (args: FunctionArgs<Ref>) => boolean,
  ): void;
  /** Functions called without a handler in the current frame, once each. */
  readonly unhandled: readonly MissingHandlerError[];
  /**
   * Answer `query` with `handler`, replacing an earlier one. Queries using it
   * run it again. Call it inside a Reatom frame.
   */
  handleQuery<Query extends FunctionReference<"query">>(
    query: Query,
    handler: QueryHandler<Query>,
  ): void;
  handleMutation<Mutation extends FunctionReference<"mutation">>(
    mutation: Mutation,
    handler: MutationHandler<Mutation>,
  ): void;
  handleAction<Action extends FunctionReference<"action">>(
    action: Action,
    handler: ActionHandler<Action>,
  ): void;
}

type Outcome =
  | { status: "loading" }
  | { status: "success"; value: Value }
  | { status: "error"; error: Error };

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

const functionName = (ref: { toString(): string } | string): string =>
  canonicalizeUdfPath(
    typeof ref === "string" ? ref : getFunctionName(ref as any),
  );

/**
 * Create a fake client. Register handlers inside the frame that uses it:
 *
 * ```ts
 * const convex = reatomConvexClientFake();
 * const notes = atom<string[]>([], "notes");
 * convex.handleQuery(api.notes.list, () => notes());
 * convex.handleMutation(api.notes.add, ({ text }) => {
 *   notes.set((all) => [...all, text]);
 *   return null;
 * });
 * ```
 *
 * @param name - A prefix for the client's atom names.
 *
 * @public
 */
export function reatomConvexClientFake(
  name = "convex",
): ReatomConvexClientFake {
  const handlers = atom(
    (): Handlers => ({
      query: new Map(),
      mutation: new Map(),
      action: new Map(),
    }),
    `${name}._handlers`,
  );
  const identity = atom<UserIdentity | null>(null, `${name}.identity`);
  const isAuthenticated = atom<boolean | null>(
    false,
    `${name}.isAuthenticated`,
  );
  const isRefreshingAuth = atom(false, `${name}.isRefreshingAuth`);
  const authToken = atom<string | undefined>(undefined, `${name}.authToken`);
  /** Bumped by each `setAuth` and `clearAuth`, so a stale token is dropped. */
  const authVersion = atom(0, `${name}._authVersion`);
  const connected = atom(true, `${name}.connected`);
  const inflight = atom<
    ReadonlyArray<{ type: "mutation" | "action"; at: Date }>
  >([], `${name}._inflight`);

  const unhandled = atom((): MissingHandlerError[] => [], `${name}._unhandled`);
  const miss = (type: FunctionType, udfPath: string) => {
    const error = new MissingHandlerError(type, udfPath);
    const missing = peek(unhandled);
    if (!missing.some((seen) => seen.message === error.message)) {
      missing.push(error);
      // A second channel: app code may catch the throw and show it as a
      // server failure.
      // eslint-disable-next-line no-console
      console.error(error.message);
    }
    return error;
  };

  const register = (type: FunctionType, ref: unknown, handler: AnyHandler) => {
    const udfPath = functionName(ref as FunctionReference<FunctionType>);
    handlers.set((current) => ({
      ...current,
      [type]: new Map(current[type]).set(udfPath, handler),
    }));
  };

  const functionContext = (): FunctionContext => ({ identity: identity() });

  /** A handler's result as the client would receive it from the server. */
  const received = (type: FunctionType, udfPath: string, returned: unknown) => {
    try {
      return jsonToConvex(
        convexToJson((returned === undefined ? null : returned) as Value),
      );
    } catch (error) {
      throw new Error(
        `The fake ${type} handler for ${udfPath} returned a value Convex can't send: ${asError(error).message}`,
        { cause: error },
      );
    }
  };

  let nextTraceId = 0;
  const entries = new Map<string, ReatomQuery & { refresh: () => void }>();
  type Match = (path: string, args: Record<string, Value>) => boolean;
  type Hold = { matches: Match; promise: Promise<void> };
  type Failure = { matches: Match; error: Error };
  const controls = atom(
    () => ({
      holds: new Set<Hold>(),
      failures: new Set<Failure>(),
    }),
    `${name}._controls`,
  );
  const matcher = (
    ref: FunctionReference<FunctionType>,
    match?: (args: any) => boolean,
  ): Match => {
    const path = functionName(ref);
    return (udfPath, args) => path === udfPath && (!match || match(args));
  };
  const refreshMatching = (matches: Match) => {
    for (const entry of entries.values()) {
      if (matches(entry.udfPath, entry.args)) entry.refresh();
    }
  };
  const takeFailure = (path: string, args: Record<string, Value>) => {
    const { failures } = peek(controls);
    for (const failure of failures) {
      if (failure.matches(path, args)) {
        failures.delete(failure);
        return failure.error;
      }
    }
  };

  /** The handler outcomes of the queries in `entries`, without optimistic updates. */
  const outcomes = new Map<string, Computed<Outcome>>();
  const tokenOf = (udfPath: string, args: Record<string, Value>) =>
    JSON.stringify({ udfPath, args: convexToJson(args) }) as QueryToken;

  // Optimistic updates of pending mutations, applied in call order over the
  // handlers' current results, so they replay when those change, as the real
  // client replays them over server transitions.
  type Layer = { udfPath: string; args: Record<string, Value>; value: unknown };
  const pending = atom<ReadonlyArray<(store: OptimisticLocalStore) => void>>(
    [],
    `${name}._optimisticUpdates`,
  );
  /**
   * Bumped when a query opens while updates are pending, so they replay over
   * it: `entries` and `outcomes` are plain maps the overlay can't depend on.
   */
  const opened = atom(0, `${name}._openedQueries`);
  const NO_LAYERS: ReadonlyMap<string, Layer> = new Map();
  const handlerValue = (token: string) => {
    const current = outcomes.get(token)?.();
    return current?.status === "success" ? current.value : undefined;
  };
  const overlay = computed((): ReadonlyMap<string, Layer> => {
    const updates = pending();
    if (updates.length === 0) return NO_LAYERS;
    opened();
    const layers = new Map<string, Layer>();
    const valueOf = (token: string) =>
      layers.has(token) ? layers.get(token)!.value : handlerValue(token);
    const store = {
      getQuery: (query: unknown, args?: Record<string, Value>) =>
        valueOf(tokenOf(functionName(query as string), parseArgs(args))),
      getAllQueries: (query: unknown) => {
        const udfPath = functionName(query as string);
        const found: Array<{ args: Record<string, Value>; value: unknown }> =
          [];
        for (const [token, entry] of entries) {
          if (entry.udfPath === udfPath) {
            found.push({ args: entry.args, value: valueOf(token) });
          }
        }
        for (const [token, layer] of layers) {
          if (!entries.has(token) && layer.udfPath === udfPath) {
            found.push({ args: layer.args, value: layer.value });
          }
        }
        return found;
      },
      setQuery: (
        query: unknown,
        args: Record<string, Value>,
        value: unknown,
      ) => {
        const udfPath = functionName(query as string);
        const queryArgs = parseArgs(args);
        layers.set(tokenOf(udfPath, queryArgs), {
          udfPath,
          args: queryArgs,
          value,
        });
      },
    } as unknown as OptimisticLocalStore;
    for (const update of updates) update(store);
    return layers;
  }, `${name}._optimisticOverlay`);
  const queryEntry = (
    udfPath: string,
    args: Record<string, Value>,
  ): ReatomQuery => {
    const token = tokenOf(udfPath, args);
    const existing = entries.get(token);
    if (existing !== undefined) return existing;
    const trace = `${name}.query#${udfPath}#${nextTraceId++}`;
    const attempt = atom(0, `${trace}.attempt`);
    // Only injected errors expire when their last reader disconnects.
    const failureLifetime = atom(0, `${trace}.failureLifetime`).extend(
      withConnectionHooks(noop, () => {
        failureLifetime.set((n) => n + 1);
      }),
    );
    const handlerOutcome = computed((): Outcome => {
      attempt();
      const handler = handlers().query.get(udfPath);
      if (handler === undefined) throw miss("query", udfPath);
      let returned: unknown;
      try {
        for (const hold of peek(controls).holds) {
          if (hold.matches(udfPath, args)) return { status: "loading" };
        }
        const failure = takeFailure(udfPath, args);
        if (failure) {
          failureLifetime();
          return { status: "error", error: failure };
        }
        returned = handler(args, functionContext());
      } catch (error) {
        return { status: "error", error: asError(error) };
      }
      if (returned === loading) return { status: "loading" };
      if (returned instanceof Promise) {
        throw new Error(
          `The fake query handler for ${udfPath} returned a Promise. Query handlers are synchronous: return \`loading\` until an atom the handler reads changes.`,
        );
      }
      return {
        status: "success",
        value: received("query", udfPath, returned),
      };
    }, `${trace}.outcome`);
    outcomes.set(token, handlerOutcome);
    /** The handler's outcome under the optimistic updates of pending mutations. */
    const outcome = computed((): Outcome => {
      const layer = overlay().get(token);
      if (layer === undefined) return handlerOutcome();
      return layer.value === undefined
        ? { status: "loading" }
        : { status: "success", value: layer.value as Value };
    }, `${trace}.visible`);
    const refresh = () => {
      attempt.set((n) => n + 1);
    };
    const entry: ReatomQuery & { refresh: () => void } = {
      refresh,
      token,
      udfPath,
      args,
      retry: action(() => {
        if (outcome().status !== "error") return false;
        refresh();
        return true;
      }, `${trace}.retry`),
      result: computed((): FunctionResult | undefined => {
        const current = outcome();
        if (current.status === "loading") return undefined;
        if (current.status === "success") {
          return { success: true, value: current.value, logLines: [] };
        }
        const { error } = current;
        return {
          success: false,
          errorMessage: error.message,
          ...(error instanceof ConvexError
            ? { errorData: error.data as Value }
            : {}),
          logLines: [],
        };
      }, trace),
      data: computed(() => {
        const current = outcome();
        return current.status === "success" ? current.value : undefined;
      }, `${trace}.data`),
      error: computed(() => {
        const current = outcome();
        return current.status === "error" ? current.error : undefined;
      }, `${trace}.error`),
      status: computed((): QueryStatus => outcome().status, `${trace}.status`),
    };
    entries.set(token, entry);
    if (peek(pending).length > 0) opened.set((count) => count + 1);
    return entry;
  };

  const paginated = new Map<string, ReatomPaginatedQuery>();
  const paginatedQueryEntry = (
    udfPath: string,
    args: Record<string, Value>,
    options: { initialNumItems: number; id: number },
  ) => {
    const token = serializePaginatedPathAndArgs(udfPath, args, options);
    const existing = paginated.get(token);
    if (existing !== undefined) return existing;
    const created = reatomPaginatedQuery(
      (pageUdfPath, pageArgs, paginationOpts) =>
        queryEntry(pageUdfPath, { ...pageArgs, paginationOpts }),
      udfPath,
      args,
      options,
      `${name}.paginatedQuery#${udfPath}#${nextTraceId++}`,
      (first, previous) => {
        // Cached later pages must also run again if loadMore reaches them.
        for (const key of new Set([first, ...previous]))
          entries.get(key)!.refresh();
      },
    );
    paginated.set(token, created);
    return created;
  };

  const request = (type: "mutation" | "action") =>
    action(
      async (
        udfPath: string,
        handler: AnyHandler,
        args: Record<string, Value>,
        optimisticUpdate?: OptimisticUpdate<any>,
      ): Promise<any> => {
        const call = { type, at: new Date() };
        inflight.set((all) => [...all, call]);
        // The update shows while the handler's promise is pending; a
        // synchronous handler is its own result at once.
        const layer =
          optimisticUpdate &&
          ((store: OptimisticLocalStore) => optimisticUpdate(store, args));
        if (layer) pending.set((all) => [...all, layer]);
        const settle = () => {
          if (layer) pending.set((all) => all.filter((each) => each !== layer));
        };
        try {
          // The server gets its own copy of the arguments.
          const serverArgs = jsonToConvex(convexToJson(args));
          const waits = Array.from(peek(controls).holds)
            .filter((hold) => hold.matches(udfPath, args))
            .map((hold) => hold.promise);
          if (waits.length) await wrap(Promise.all(waits));
          const failure = takeFailure(udfPath, args);
          if (failure) throw failure;
          const returned = handler(serverArgs, functionContext());
          if (!(returned instanceof Promise)) settle();
          return received(type, udfPath, await wrap(Promise.resolve(returned)));
        } finally {
          settle();
          inflight.set((all) => all.filter((current) => current !== call));
        }
      },
      `${name}.${type}`,
    );
  const requests = { mutation: request("mutation"), action: request("action") };

  const call = (
    type: "mutation" | "action",
    ref: unknown,
    args: Record<string, Value> | undefined,
    optimisticUpdate?: OptimisticUpdate<any>,
  ) => {
    const udfPath = functionName(ref as string);
    const handler = peek(handlers)[type].get(udfPath);
    if (handler === undefined) throw miss(type, udfPath);
    return requests[type](udfPath, handler, parseArgs(args), optimisticUpdate);
  };

  const setAuth = action(
    (
      fetchToken: AuthTokenFetcher,
      onChange?: (isAuthenticated: boolean) => void,
      _onRefreshChange?: (isRefreshing: boolean) => void,
    ) => {
      const version = authVersion.set((current) => current + 1);
      isAuthenticated.set(null);
      isRefreshingAuth.set(false);
      // The fetch outlives the caller's frame, like the real client's flow.
      const accept = async () => {
        let token: string | null | undefined;
        try {
          token = await wrap(fetchToken({ forceRefreshToken: false }));
        } catch {
          token = null;
        }
        if (authVersion() !== version) return;
        if (token === null || token === undefined) {
          authToken.set(undefined);
          identity.set(null);
          isAuthenticated.set(false);
          onChange?.(false);
          return;
        }
        authToken.set(token);
        identity.set(identityFromToken(token));
        isAuthenticated.set(true);
        onChange?.(true);
      };
      void wrap(accept, context())();
    },
    `${name}.setAuth`,
  );

  const clearAuth = action(() => {
    authVersion.set((current) => current + 1);
    authToken.set(undefined);
    identity.set(null);
    isAuthenticated.set(false);
    isRefreshingAuth.set(false);
  }, `${name}.clearAuth`);

  const fake: ReatomConvexClientFake = {
    name,
    url: `fake:${name}`,
    connectionState: computed((): ConnectionState => {
      const calls = inflight();
      return {
        hasInflightRequests: calls.length > 0,
        isWebSocketConnected: connected(),
        timeOfOldestInflightRequest: calls[0]?.at ?? null,
        hasEverConnected: true,
        connectionCount: 1,
        connectionRetries: 0,
        inflightMutations: calls.filter(({ type }) => type === "mutation")
          .length,
        inflightActions: calls.filter(({ type }) => type === "action").length,
      };
    }, `${name}.connectionState`),
    isAuthenticated,
    isRefreshingAuth,
    authClaims: computed(() => {
      const token = authToken();
      if (token === undefined) return undefined;
      let decoded: Record<string, any>;
      try {
        decoded = jwtDecode(token);
      } catch {
        decoded = {};
      }
      return { token, decoded };
    }, `${name}.authClaims`),
    socketState: atom<SocketState>(
      { state: "ready", paused: "no" },
      `${name}.socketState`,
    ),
    identity,
    connected,
    get unhandled() {
      return peek(unhandled);
    },
    query: (query, args) =>
      queryEntry(
        functionName(query),
        parseArgs(args as Record<string, Value> | undefined),
      ) as ReatomQuery<any>,
    paginatedQuery: (query, args, options) =>
      paginatedQueryEntry(
        functionName(query),
        parseArgs(args as Record<string, Value>),
        { initialNumItems: options.initialNumItems, id: options.id ?? -1 },
      ) as ReatomPaginatedQuery<any>,
    mutation: (mutation, args, options) =>
      call(
        "mutation",
        mutation,
        args as Record<string, Value> | undefined,
        options?.optimisticUpdate,
      ),
    action: (action, args) =>
      call("action", action, args as Record<string, Value> | undefined),
    setAuth,
    clearAuth,
    close: action(() => Promise.resolve(), `${name}.close`),
    hold(ref, match) {
      const matches = matcher(ref, match);
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = { matches, promise };
      const { holds } = peek(controls);
      holds.add(hold);
      refreshMatching(matches);
      return wrap(() => {
        if (!holds.delete(hold)) return;
        release();
        refreshMatching(matches);
      });
    },
    failNext(ref, error = new Error("Request failed"), match) {
      const matches = matcher(ref, match);
      peek(controls).failures.add({ matches, error });
      refreshMatching(matches);
    },
    handleQuery: (query, handler) => register("query", query, handler),
    handleMutation: (mutation, handler) =>
      register("mutation", mutation, handler),
    handleAction: (action, handler) => register("action", action, handler),
  };
  return fake;
}
