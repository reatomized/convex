/**
 * The `@reatomized/convex/better-auth` entry: a better-auth session for
 * `reatomAuthState`, like `@convex-dev/better-auth/react`'s
 * `ConvexBetterAuthProvider`. Sign in and out through the better-auth client
 * itself; its session store tells this provider.
 */
import {
  abortVar,
  action,
  atom,
  computed,
  peek,
  withAsync,
  withConnectHook,
  wrap,
  type Action,
  type AsyncExt,
  type AtomLike,
  type Computed,
} from "@reatom/core";
import type { AuthTokenFetcher } from "./auth.js";
import type { AuthProvider } from "./auth_state.js";

export type { AuthProvider } from "./auth_state.js";

type SessionState = {
  data: { session?: { id: string } | null | undefined } | null;
  isPending: boolean;
  refetch?: () => Promise<unknown>;
};
type SessionData<Client extends BetterAuthClient> = ReturnType<
  Client["useSession"]["get"]
>["data"];

/** The better-auth session id that the convex plugin puts in its JWTs. */
const tokenSessionId = (token: string): string | undefined => {
  try {
    const { sessionId } = JSON.parse(
      atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
    );
    return typeof sessionId === "string" ? sessionId : undefined;
  } catch {
    return undefined;
  }
};

/**
 * What the provider uses of a client from better-auth's `createAuthClient`
 * (`better-auth/client`) with `@convex-dev/better-auth`'s `convexClient()`
 * plugin, and `crossDomainClient()` when the Convex site is another origin.
 *
 * @public
 */
export type BetterAuthClient = {
  /** A nanostores store of the session. */
  useSession: {
    get(): SessionState;
    subscribe(listener: (value: SessionState) => void): () => void;
  };
  convex: {
    token(options: { fetchOptions: { throw: false } }): Promise<{
      data?: { token?: string | null | undefined } | null | undefined;
    }>;
  };
  getSession(options?: {
    fetchOptions?: { headers?: Record<string, string> };
  }): Promise<unknown>;
  crossDomain?: {
    oneTimeToken: {
      verify(args: { token: string }): Promise<{
        data?:
          | { session?: { token: string } | null | undefined }
          | null
          | undefined;
        error?: { message?: string | undefined } | null | undefined;
      }>;
    };
  };
  updateSession?(): void;
};

/** @public */
export type BetterAuthOptions = {
  /**
   * A Convex token from server rendering, used until the session loads and
   * kept if its `sessionId` claim names the loaded session.
   */
  initialToken?: string | null;
  /**
   * Whether an `ott` query param on start is a one-time token to sign in with;
   * `true` by default. Only `crossDomainClient()` sends one.
   */
  shouldHandleOneTimeToken?: boolean;
  /** Drops `ott` from the address; `history.replaceState` by default. */
  replaceURL?: (url: URL) => void | Promise<void>;
};

/** @public */
export type ReatomBetterAuth<Data = SessionState["data"]> = AuthProvider & {
  /** The session store's data: the session and user, `null` when signed out. */
  readonly data: Computed<Data>;
  /** The last Convex token, `null` without one. */
  readonly token: AtomLike<string | null, []>;
  /**
   * Trades the one-time token a cross-domain OAuth redirect comes back with
   * for the session. Runs on start for an `ott` in the URL; call it when the
   * app takes the token from the URL itself. Its `error` holds a failed trade.
   */
  readonly completeSignIn: Action<[oneTimeToken: string], Promise<void>> &
    AsyncExt<[oneTimeToken: string], void>;
};

/**
 * With `crossDomainClient()`, an OAuth sign-in comes back with a one-time
 * token in the `ott` query param; the provider trades it for the session.
 *
 * ```ts
 * const authClient = createAuthClient({
 *   baseURL: import.meta.env.VITE_CONVEX_SITE_URL,
 *   plugins: [convexClient(), crossDomainClient()],
 * });
 * const auth = reatomAuthState(convex, reatomBetterAuthProvider(authClient));
 * await authClient.signIn.email({ email, password });
 * ```
 *
 * @public
 */
export function reatomBetterAuthProvider<Client extends BetterAuthClient>(
  authClient: Client,
  options: BetterAuthOptions = {},
  name = "betterAuth",
): ReatomBetterAuth<SessionData<Client>> {
  const token = atom<string | null>(
    options.initialToken ?? null,
    `${name}.token`,
  );
  // Boxed, so the atom holds the request rather than its result.
  const pending = atom<{
    request: Promise<string | null>;
    session: string | undefined;
  } | null>(null, `${name}._pending`);

  const state = atom(
    () =>
      authClient.useSession.get() as ReturnType<Client["useSession"]["get"]>,
    `${name}.sessionState`,
  ).extend(
    withConnectHook((target) => {
      void abortVar.spawn(start);
      return authClient.useSession.subscribe(
        wrap((value: SessionState) => {
          const cached = peek(token);
          const owner =
            peek(target).data?.session?.id ??
            (cached ? tokenSessionId(cached) : undefined);
          target.set(value as ReturnType<Client["useSession"]["get"]>);
          if (value.isPending) return;
          // Tokens, cached or requested, of another session are dropped.
          const id = value.data?.session?.id;
          if (!id || id !== owner) {
            token.set(null);
            pending.set(null);
          }
        }),
      );
    }),
  );

  const completeSignIn = action(async (oneTimeToken: string) => {
    // better-auth's client answers every property, so a missing plugin shows
    // up as a failed request rather than an undefined `crossDomain`.
    const result = await wrap(
      authClient.crossDomain!.oneTimeToken.verify({ token: oneTimeToken }),
    );
    const session = result.data?.session;
    if (!session)
      throw new Error(result.error?.message ?? "Invalid one-time token");
    await wrap(
      authClient.getSession({
        fetchOptions: { headers: { Authorization: `Bearer ${session.token}` } },
      }),
    );
    authClient.updateSession?.();
  }, `${name}.completeSignIn`).extend(withAsync());

  const started = atom(false, `${name}._started`);
  const start = action(async () => {
    if (peek(started)) return;
    started.set(true);
    if (
      options.shouldHandleOneTimeToken === false ||
      typeof location === "undefined"
    )
      return;
    const url = new URL(location.href);
    const ott = url.searchParams.get("ott");
    if (!ott) return;
    url.searchParams.delete("ott");
    await wrap(
      (
        options.replaceURL ??
        ((next: URL) => history.replaceState({}, "", next))
      )(url),
    );
    try {
      await wrap(completeSignIn(ott));
    } catch {
      // Kept in `completeSignIn.error()`.
    }
  }, `${name}._start`);

  /**
   * A token from the server, `null` for another session's: a sign-in in another
   * tab changes the cookie before this tab's store hears of it. The store then
   * reloads, and its new session asks for a token of its own. `cachedOwner` is
   * the session while the store loads.
   */
  const requestToken = async (cachedOwner: string | undefined) => {
    const { data } = await authClient.convex
      .token({ fetchOptions: { throw: false } })
      .catch(() => ({ data: null }));
    if (!data?.token) return null;
    const owner = tokenSessionId(data.token);
    const store = authClient.useSession.get();
    const id = store.data?.session?.id ?? cachedOwner;
    if (!owner || !id || owner === id) return data.token;
    await store.refetch?.();
    return null;
  };

  const fetchToken: AuthTokenFetcher = action(
    async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
      // The store can change before its listener runs.
      const store = authClient.useSession.get();
      const id = store.data?.session?.id;
      const cached = token();
      const owner = cached ? tokenSessionId(cached) : undefined;
      // A request answers for the loaded session, or while the store loads
      // for the cached token's; signed out, for none. It comes first, as it
      // may be replacing a rejected cached token.
      const session = store.isPending ? owner : id;
      const inFlight = peek(pending);
      if (
        inFlight &&
        !forceRefreshToken &&
        session &&
        inFlight.session === session
      )
        return await wrap(inFlight.request);
      // A cached token stands in while the store loads, and then must be the
      // loaded session's.
      if (
        cached &&
        !forceRefreshToken &&
        (store.isPending || (id && (!owner || owner === id)))
      )
        return cached;
      const request = requestToken(owner);
      const box = { request, session };
      pending.set(box);
      try {
        const value = await wrap(request);
        if (peek(pending) === box) token.set(value);
        return value;
      } finally {
        if (peek(pending) === box) pending.set(null);
      }
    },
    `${name}.fetchToken`,
  );

  return {
    isLoading: computed(
      () => (state().isPending && token() === null) || !completeSignIn.ready(),
      `${name}.isLoading`,
    ),
    data: computed(() => state().data, `${name}.data`),
    // A token from server rendering stands in until the session loads.
    session: computed(() => {
      const id = state().data?.session?.id;
      if (id) return id;
      const initial = token();
      return initial === null
        ? null
        : (tokenSessionId(initial) ?? "initialToken");
    }, `${name}.session`),
    fetchToken,
    token,
    completeSignIn,
  };
}
