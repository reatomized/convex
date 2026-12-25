// @vitest-environment happy-dom
// @vitest-environment-options {"url": "https://app.example/notes"}
import { context, noop } from "@reatom/core";
import { beforeEach, expect, test, vi } from "vitest";
import { reatomAuthState } from "./auth_state.js";
import {
  reatomBetterAuthProvider,
  type BetterAuthClient,
} from "./better_auth.js";
import { reatomConvexClient } from "./client.js";
import {
  clientOptions,
  FakeServer,
  jwt,
  settle,
} from "./parity_test_helpers.js";

const URL = "https://happy-otter-123.convex.cloud";

type SessionState = ReturnType<BetterAuthClient["useSession"]["get"]>;

/** A better-auth client whose session and requests the test drives. */
const fakeClient = () => {
  let value: SessionState = { data: null, isPending: true };
  const listeners = new Set<(value: SessionState) => void>();
  const tokenRequests: Array<(token: string | null) => void> = [];
  const client = {
    useSession: {
      get: () => value,
      subscribe(listener: (value: SessionState) => void) {
        listeners.add(listener);
        listener(value);
        return () => listeners.delete(listener);
      },
    },
    convex: {
      token: () =>
        new Promise<{ data: { token: string | null } }>((resolve) =>
          tokenRequests.push((token) => resolve({ data: { token } })),
        ),
    },
    getSession: vi.fn(async () => null),
    crossDomain: {
      oneTimeToken: {
        verify: vi.fn(async ({ token }: { token: string }) => ({
          data: { session: { token: `session-for-${token}` } },
        })),
      },
    },
    updateSession: vi.fn(),
  } satisfies BetterAuthClient;
  return {
    client,
    tokenRequests,
    setSession(next: SessionState) {
      value = next;
      for (const listener of listeners) listener(next);
    },
  };
};

let trace: any[];
let server: FakeServer;

beforeEach(() => {
  trace = [];
  server = new FakeServer(trace);
  history.replaceState(null, "", "/notes");
});

test("follows the session store and caches the Convex token", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  const auth = reatomAuthState(convex, provider);
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  frame.run(() => expect(auth.status()).toBe("loading"));
  // Connect hooks run after the subscription.
  await settle();

  fake.setSession({ data: null, isPending: false });
  frame.run(() => expect(auth.status()).toBe("unauthenticated"));

  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  await settle();
  const token = jwt({ sub: "user1" });
  fake.tokenRequests.shift()!(token);
  await settle();
  server.open();
  await settle();
  server.transition([]);
  await settle();
  // Once the server accepts the first token, the client fetches a fresh one.
  fake.tokenRequests.shift()!(jwt({ sub: "user1", n: 2 }));
  await settle();
  server.transition([]);
  await settle();
  frame.run(() => {
    expect(auth.status()).toBe("authenticated");
    expect(provider.token()).toBe(jwt({ sub: "user1", n: 2 }));
  });
  expect(
    await frame.run(() => provider.fetchToken({ forceRefreshToken: false })),
  ).toBe(jwt({ sub: "user1", n: 2 }));
  expect(fake.tokenRequests).toHaveLength(0);

  fake.setSession({ data: null, isPending: false });
  await settle();
  frame.run(() => {
    expect(auth.status()).toBe("unauthenticated");
    expect(provider.token()).toBeNull();
  });
  unsubscribe();
  await frame.run(() => convex.close());
});

test("shares one request among unforced fetches", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client);
  const tokens = frame.run(() => [
    provider.fetchToken({ forceRefreshToken: false }),
    provider.fetchToken({ forceRefreshToken: false }),
  ]);
  expect(fake.tokenRequests).toHaveLength(1);
  fake.tokenRequests.shift()!("t1");
  expect(await Promise.all(tokens)).toEqual(["t1", "t1"]);
});

test("another session drops the cached token", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  frame.run(() => provider.session.subscribe(noop));
  await settle();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const first = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  fake.tokenRequests.shift()!("alice");
  expect(await first).toBe("alice");

  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  const second = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  expect(fake.tokenRequests).toHaveLength(1);
  fake.tokenRequests.shift()!("bob");
  expect(await second).toBe("bob");
});

test("an initial token stands in until the session loads", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client, {
    initialToken: "ssr",
  });
  frame.run(() => {
    provider.session.subscribe(noop);
    expect(provider.isLoading()).toBe(false);
    expect(provider.session()).toBe("initialToken");
  });
  expect(
    await frame.run(() => provider.fetchToken({ forceRefreshToken: false })),
  ).toBe("ssr");
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  frame.run(() => expect(provider.session()).toBe("s1"));
});

test("trades a one-time token from the URL for the session", async () => {
  history.replaceState(null, "", "/notes?ott=abc&tab=1");
  const frame = context.start();
  const fake = fakeClient();
  const replaceURL = vi.fn();
  const provider = reatomBetterAuthProvider(fake.client, { replaceURL });
  frame.run(() => provider.isLoading.subscribe(noop));
  frame.run(() => expect(provider.isLoading()).toBe(true));
  await settle();
  expect(replaceURL).toHaveBeenCalledWith(
    new globalThis.URL("https://app.example/notes?tab=1"),
  );
  expect(fake.client.crossDomain.oneTimeToken.verify).toHaveBeenCalledWith({
    token: "abc",
  });
  expect(fake.client.getSession).toHaveBeenCalledWith({
    fetchOptions: { headers: { Authorization: "Bearer session-for-abc" } },
  });
  expect(fake.client.updateSession).toHaveBeenCalled();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  frame.run(() => expect(provider.isLoading()).toBe(false));
});

test("a refused one-time token lands in completeSignIn.error", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.client.crossDomain.oneTimeToken.verify.mockResolvedValueOnce({
    data: null,
    error: { message: "Invalid token" },
  } as never);
  const provider = reatomBetterAuthProvider(fake.client);
  await expect(
    frame.run(() => provider.completeSignIn("used")),
  ).rejects.toThrow("Invalid token");
  frame.run(() =>
    expect(provider.completeSignIn.error()?.message).toBe("Invalid token"),
  );
});

test("data follows the session store", () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  fake.setSession({
    data: { session: { id: "s1" }, user: { email: "a@b.c" } } as never,
    isPending: false,
  });
  frame.run(() => {
    provider.data.subscribe(noop);
    expect(provider.data()).toMatchObject({ user: { email: "a@b.c" } });
  });
});

test("one-time token completion survives reconnect", async () => {
  history.replaceState(null, "", "/notes?ott=abc&tab=1");
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  const unsubscribe = frame.run(() => provider.isLoading.subscribe(noop));
  unsubscribe();
  const stop = frame.run(() => provider.isLoading.subscribe(noop));
  await settle();
  expect(location.search).toBe("?tab=1");
  expect(fake.client.crossDomain.oneTimeToken.verify).toHaveBeenCalledTimes(1);
  expect(fake.client.getSession).toHaveBeenCalledTimes(1);
  expect(fake.client.updateSession).toHaveBeenCalledTimes(1);
  stop();
});

test("a request from the previous session doesn't answer for the next", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  frame.run(() => provider.session.subscribe(noop));
  await settle();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const first = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );

  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  const second = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  expect(fake.tokenRequests).toHaveLength(2);
  fake.tokenRequests.shift()!("alice");
  expect(await first).toBe("alice");
  frame.run(() => expect(provider.token()).toBeNull());
  fake.tokenRequests.shift()!("bob");
  expect(await second).toBe("bob");
  frame.run(() => expect(provider.token()).toBe("bob"));
});

test("an initial token for another session is dropped when the session loads", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client, {
    initialToken: jwt({ sub: "user1", sessionId: "s1" }),
  });
  frame.run(() => provider.session.subscribe(noop));
  await settle();
  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  frame.run(() => expect(provider.token()).toBeNull());
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(1);
});

test("hydrating the initial token's session keeps the token and session", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const fake = fakeClient();
  const initialToken = jwt({ sub: "user1", sessionId: "s1" });
  const provider = reatomBetterAuthProvider(fake.client, { initialToken });
  const auth = reatomAuthState(convex, provider);
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  await settle();
  server.open();
  await settle();
  server.transition([]);
  await settle();
  frame.run(() => expect(provider.session()).toBe("s1"));

  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  await settle();
  frame.run(() => {
    expect(provider.session()).toBe("s1");
    expect(provider.token()).toBe(initialToken);
    expect(auth.status()).toBe("authenticated");
  });
  expect(
    trace.filter((entry) => entry.received === "Authenticate"),
  ).toHaveLength(1);
  unsubscribe();
  await frame.run(() => convex.close());
});

test("an initial token for another session isn't sent for a loaded session", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const fake = fakeClient();
  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client, {
    initialToken: jwt({ sub: "user1", sessionId: "s1" }),
  });
  const auth = reatomAuthState(convex, provider);
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  await settle();
  expect(fake.tokenRequests).toHaveLength(1);
  fake.tokenRequests.shift()!(jwt({ sub: "user2", sessionId: "s2" }));
  await settle();
  server.open();
  await settle();
  expect(
    trace
      .filter((entry) => entry.received === "Authenticate")
      .map((entry) => entry.value),
  ).toEqual([jwt({ sub: "user2", sessionId: "s2" })]);
  unsubscribe();
  await frame.run(() => convex.close());
});

test("an initial token is checked against the store's current session", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const initialToken = jwt({ sub: "user1", sessionId: "s1" });
  const provider = reatomBetterAuthProvider(fake.client, { initialToken });
  expect(
    await frame.run(() => provider.fetchToken({ forceRefreshToken: false })),
  ).toBe(initialToken);
  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(1);
});

test("a request for one session isn't shared with the next", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client);
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  fake.setSession({ data: { session: { id: "s2" } }, isPending: false });
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(2);
});

test("an initial token isn't used once the store is signed out", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.setSession({ data: null, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client, {
    initialToken: jwt({ sub: "user1", sessionId: "s1" }),
  });
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(1);
});

test("a request from before sign-out isn't shared after it", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  fake.setSession({ data: null, isPending: false });
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(2);
});

test("requests aren't shared while the session loads", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client);
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(2);
});

test("requests aren't shared while signed out", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.setSession({ data: null, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client);
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  void frame.run(() => provider.fetchToken({ forceRefreshToken: false }));
  expect(fake.tokenRequests).toHaveLength(2);
});

test("an unforced fetch waits for a refresh over the cached token", async () => {
  const frame = context.start();
  const fake = fakeClient();
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const provider = reatomBetterAuthProvider(fake.client);
  const first = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  fake.tokenRequests.shift()!("rejected");
  expect(await first).toBe("rejected");

  const refresh = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: true }),
  );
  const unforced = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  expect(fake.tokenRequests).toHaveLength(1);
  fake.tokenRequests.shift()!("fresh");
  expect(await Promise.all([refresh, unforced])).toEqual(["fresh", "fresh"]);
});

test("a refresh of the initial token outlasts its session's hydration", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const provider = reatomBetterAuthProvider(fake.client, {
    initialToken: jwt({ sub: "user1", sessionId: "s1" }),
  });
  const refresh = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: true }),
  );
  fake.setSession({ data: { session: { id: "s1" } }, isPending: false });
  const unforced = frame.run(() =>
    provider.fetchToken({ forceRefreshToken: false }),
  );
  expect(fake.tokenRequests).toHaveLength(1);
  const fresh = jwt({ sub: "user1", sessionId: "s1", n: 2 });
  fake.tokenRequests.shift()!(fresh);
  expect(await Promise.all([refresh, unforced])).toEqual([fresh, fresh]);
});

test("another tab's sign-in switches the session before the token", async () => {
  const frame = context.start();
  const fake = fakeClient();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const auth = reatomAuthState(convex, reatomBetterAuthProvider(fake.client));
  const signedIn = (id: string) => ({
    data: { session: { id } },
    isPending: false,
    refetch: async () => fake.setSession(signedIn("bobs")),
  });
  fake.setSession(signedIn("alices"));
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  await settle();
  const alice = { sub: "alice", sessionId: "alices" };
  fake.tokenRequests.shift()!(jwt(alice));
  await settle();
  server.open();
  await settle();
  server.transition([]);
  await settle();

  // The shared cookie is Bob's by the time Alice's tab refreshes its token.
  fake.tokenRequests.shift()!(jwt({ sub: "bob", sessionId: "bobs" }));
  await settle();
  const subs = () =>
    trace
      .filter((entry) => entry.received === "Authenticate" && entry.value)
      .map(
        (entry) =>
          JSON.parse(
            Buffer.from(entry.value.split(".")[1], "base64url").toString(),
          ).sub,
      );
  expect(subs()).toEqual(["alice"]);
  frame.run(() => expect(auth.status()).toBe("loading"));

  fake.tokenRequests.shift()!(jwt({ sub: "bob", sessionId: "bobs" }));
  await settle();
  expect(subs()).toEqual(["alice", "bob"]);
  unsubscribe();
  await frame.run(() => convex.close());
});
