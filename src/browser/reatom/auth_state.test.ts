import { atom, context, noop } from "@reatom/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { reatomAuthState, type AuthProvider } from "./auth_state.js";
import { reatomConvexClient } from "./client.js";
import {
  clientOptions,
  FakeServer,
  jwt,
  settle,
} from "./parity_test_helpers.js";

const URL = "https://happy-otter-123.convex.cloud";

let trace: unknown[];
let server: FakeServer;

beforeEach(() => {
  trace = [];
  server = new FakeServer(trace);
});

/** `Authenticate` messages the server received: the token's `sub`, or none. */
const authenticated = () =>
  trace
    .filter((entry: any) => entry.received === "Authenticate")
    .map((entry: any) =>
      entry.value
        ? JSON.parse(
            Buffer.from(entry.value.split(".")[1], "base64url").toString(),
          ).sub
        : entry.tokenType,
    );

const fakeProvider = (name: string) => {
  const isLoading = atom(false, `${name}.isLoading`);
  const session = atom<string | null>(null, `${name}.session`);
  /** Token fetches wait for this. */
  const network = { up: Promise.resolve() };
  const provider: AuthProvider = {
    isLoading,
    session,
    fetchToken: async () => {
      const sub = session();
      await network.up;
      return sub === null ? null : jwt({ sub });
    },
  };
  return { provider, isLoading, session, network };
};

test("follows the provider's session and the server's answer", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const { provider, isLoading, session } = fakeProvider("lib");
  frame.run(() => isLoading.set(true));
  const auth = reatomAuthState(convex, provider);
  const statuses: string[] = [];
  const unsubscribe = frame.run(() =>
    auth.status.subscribe((status) => statuses.push(status)),
  );

  frame.run(() => isLoading.set(false));
  await settle();
  // Signed out from the start: nothing to clear, so nothing connects.
  expect(server.sockets).toHaveLength(0);

  frame.run(() => session.set("alice"));
  await settle();
  server.open();
  await settle();
  frame.run(() => expect(auth.isLoading()).toBe(true));
  server.transition([]);
  await settle();
  frame.run(() => expect(auth.isAuthenticated()).toBe(true));

  frame.run(() => session.set("bob"));
  await settle();
  frame.run(() => expect(auth.status()).toBe("loading"));
  server.transition([]);
  await settle();

  frame.run(() => session.set(null));
  await settle();
  expect(statuses).toEqual([
    "loading",
    "unauthenticated",
    "loading",
    "authenticated",
    "loading",
    "authenticated",
    "unauthenticated",
  ]);
  expect(authenticated()).toEqual(["alice", "bob", "None"]);
  unsubscribe();
  await frame.run(() => convex.close());
});

test("a token the server refuses leaves the session rejected", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const session = atom<string | null>("alice", "session");
  let fetches = 0;
  const auth = reatomAuthState(convex, {
    isLoading: atom(false, "isLoading"),
    session,
    // The library has nothing better than the token the server refused.
    fetchToken: async () => (fetches++ === 0 ? jwt({ sub: "alice" }) : null),
  });
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  await settle();
  server.open();
  await settle();
  server.authError("issuer not configured", { authUpdateAttempted: true });
  await settle();
  frame.run(() => {
    expect(auth.status()).toBe("rejected");
    expect(auth.isLoading()).toBe(false);
    expect(auth.isAuthenticated()).toBe(false);
  });
  // The socket restarted without auth.
  server.open();
  unsubscribe();
  await frame.run(() => convex.close());
});

test("an atom of providers switches libraries", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const first = fakeProvider("first");
  const second = fakeProvider("second");
  frame.run(() => {
    first.session.set("alice");
    second.session.set("alice");
  });
  const active = atom(first.provider, "active");
  const auth = reatomAuthState(convex, active);
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  await settle();
  server.open();
  server.transition([]);
  await settle();
  frame.run(() => expect(auth.status()).toBe("authenticated"));

  // The same session id from another library is another session.
  frame.run(() => active.set(second.provider));
  frame.run(() => expect(auth.status()).toBe("loading"));
  await settle();
  server.transition([]);
  await settle();
  frame.run(() => expect(auth.status()).toBe("authenticated"));
  expect(authenticated()).toEqual(["alice", "alice"]);
  unsubscribe();
  await frame.run(() => convex.close());
});

test("isRefreshing is set while a refused token is replaced", async () => {
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  let release!: (token: string) => void;
  let fetches = 0;
  const auth = reatomAuthState(convex, {
    isLoading: atom(false, "isLoading"),
    session: atom<string | null>("alice", "session"),
    fetchToken: ({ forceRefreshToken }) =>
      forceRefreshToken && fetches++ > 0
        ? new Promise<string>((resolve) => (release = resolve))
        : Promise.resolve(jwt({ sub: "alice", n: fetches })),
  });
  const unsubscribe = frame.run(() => auth.isRefreshing.subscribe(noop));
  await settle();
  server.open();
  await settle();
  server.transition([]);
  await settle();
  // The fresh token from the initial refetch.
  server.transition([]);
  await settle();
  frame.run(() => expect(auth.status()).toBe("authenticated"));

  server.authError("expired", { authUpdateAttempted: false });
  await settle();
  frame.run(() => expect(auth.isRefreshing()).toBe(true));
  release(jwt({ sub: "alice", n: 2 }));
  await settle();
  server.sockets.length > 1 && server.open();
  await settle();
  server.transition([]);
  await settle();
  frame.run(() => {
    expect(auth.isRefreshing()).toBe(false);
    expect(auth.status()).toBe("authenticated");
  });
  unsubscribe();
  await frame.run(() => convex.close());
});

afterEach(() => {
  vi.useRealTimers();
});

/** Lets the reconnect backoff pass and completes the new socket's handshake. */
const reconnect = async () => {
  await vi.advanceTimersByTimeAsync(2000);
  expect(server.sockets).toHaveLength(2);
  server.open();
  await settle();
};

/** Signs `sub` in on an open connection. */
const connectAs = async (sub: string) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const frame = context.start();
  const convex = reatomConvexClient(URL, clientOptions(server));
  const { provider, session, network } = fakeProvider("lib");
  frame.run(() => session.set(sub));
  const auth = reatomAuthState(convex, provider);
  const unsubscribe = frame.run(() => auth.status.subscribe(noop));
  // Called before the first token arrives.
  const early = frame.run(() => convex.mutation("notes:early", {}));
  early.catch(noop);
  await settle();
  server.open();
  await settle();
  server.transition([]);
  await settle();
  frame.run(() => expect(auth.isAuthenticated()).toBe(true));
  const stop = async () => {
    unsubscribe();
    await frame.run(() => convex.close());
  };
  return { frame, convex, auth, session, network, early, stop };
};

/** Requests the server received since the trace was `from` entries long. */
const requestsSince = (from: number) =>
  trace
    .slice(from)
    .filter((entry: any) => ["Mutation", "Action"].includes(entry.received))
    .map((entry: any) => entry.udfPath);

test("requests of one identity are not sent as another", async () => {
  const { frame, convex, session, early, stop } = await connectAs("alice");
  const sent = frame.run(() => convex.mutation("notes:sent", {}));
  const reflected = frame.run(() => convex.mutation("notes:reflected", {}));
  server.respond(2, { value: "saved" });
  await settle();
  server.drop();
  await settle();
  const queued = frame.run(() => convex.mutation("notes:queued", {}));
  const approve = frame.run(() => convex.action("agents:approve", {}));
  const results = Promise.allSettled([early, sent, reflected, queued, approve]);
  const from = trace.length;

  frame.run(() => session.set("bob"));
  await settle();
  await reconnect();

  expect(authenticated().slice(-1)).toEqual(["bob"]);
  expect(requestsSince(from)).toEqual([]);
  // The new connection starts past the finished mutation.
  server.transition([]);
  expect(await results).toMatchObject([
    { reason: { message: expect.stringContaining("may have run") } },
    { reason: { message: expect.stringContaining("may have run") } },
    { value: "saved" },
    { reason: { message: expect.stringContaining("not sent") } },
    { reason: { message: expect.stringContaining("not sent") } },
  ]);
  await stop();
});

test("a call made while the next session's token loads waits for it", async () => {
  const { frame, convex, session, network, stop } = await connectAs("alice");
  server.drop();
  await settle();
  let up!: () => void;
  network.up = new Promise((resolve) => (up = resolve));
  frame.run(() => session.set("bob"));
  await settle();
  void frame.run(() => convex.mutation("notes:bobs", {}));
  const from = trace.length;
  await reconnect();
  expect(requestsSince(from)).toEqual([]);
  up();
  await settle();
  expect(authenticated()).toEqual(["alice", "bob"]);
  expect(requestsSince(from)).toEqual(["notes:bobs"]);
  await stop();
});

/** Token fetches that wait for the test to answer them. */
const heldFetches = () => {
  const fetches: Array<(token: string | null) => void> = [];
  const fetchToken = () =>
    new Promise<string | null>((resolve) => fetches.push(resolve));
  return { fetches, fetchToken };
};

test("a reauthentication from before a sign-in does not disturb it", async () => {
  const { frame, convex, stop } = await connectAs("alice");
  const { fetches, fetchToken } = heldFetches();
  const { socket } = server;
  let closed!: () => void;
  socket.close = () => {
    closed = () => socket.onclose?.({ code: 1000, reason: "" });
  };
  server.authError("expired", { authUpdateAttempted: false });
  frame.run(() => convex.setAuth(fetchToken));
  void frame.run(() => convex.mutation("notes:bobs", {}));
  fetches[0](null);
  await settle();
  closed();
  await settle();
  // Only the sign-in's own forced refetch is left to answer.
  expect(fetches).toHaveLength(2);
  const from = trace.length;
  fetches[1](jwt({ sub: "bob" }));
  await settle();
  await reconnect();
  expect(authenticated().slice(-1)).toEqual(["bob"]);
  expect(requestsSince(from).slice(-1)).toEqual(["notes:bobs"]);
  await stop();
});

test("a replaced sign-in does not release the next one's pause", async () => {
  const { frame, convex, stop } = await connectAs("alice");
  const { fetches, fetchToken } = heldFetches();
  frame.run(() => convex.setAuth(fetchToken));
  // No token, so the client forces a refetch, which the next sign-in replaces.
  fetches[0](null);
  await settle();
  frame.run(() => convex.setAuth(fetchToken));
  void frame.run(() => convex.mutation("notes:bobs", {}));
  const from = trace.length;
  fetches[1](null);
  await settle();
  expect(requestsSince(from)).toEqual([]);
  fetches[2](jwt({ sub: "bob" }));
  await settle();
  expect(authenticated().slice(-1)).toEqual(["bob"]);
  expect(requestsSince(from)).toEqual(["notes:bobs"]);
  await stop();
});

test("a failed token fetch signs out and reconnects", async () => {
  const { frame, auth, session, network, stop } = await connectAs("alice");
  server.drop();
  await settle();
  network.up = Promise.reject(new Error("offline"));
  frame.run(() => session.set("bob"));
  await settle();
  frame.run(() => expect(auth.status()).toBe("rejected"));
  const from = trace.length;
  await reconnect();
  expect(trace.slice(from)).toMatchObject([
    { socket: "constructed" },
    { received: "Connect" },
  ]);
  await stop();
});

test("requests survive a reconnect with a new token of the same identity", async () => {
  const { frame, convex, session, stop } = await connectAs("alice");
  server.drop();
  await settle();
  void frame.run(() => convex.mutation("notes:queued", {}));
  const from = trace.length;
  // Signed out and in again: another session, the same person.
  frame.run(() => session.set(null));
  await settle();
  frame.run(() => session.set("alice"));
  await settle();
  await reconnect();
  expect(requestsSince(from)).toEqual(["notes:early", "notes:queued"]);
  await stop();
});

test("a session change while a refused token is replaced reconnects", async () => {
  const { frame, auth, session, stop } = await connectAs("alice");
  server.authError("expired", { authUpdateAttempted: false });
  frame.run(() => session.set("bob"));
  await settle();
  await reconnect();
  server.transition([]);
  await settle();
  expect(authenticated().slice(-1)).toEqual(["bob"]);
  frame.run(() => expect(auth.isAuthenticated()).toBe(true));
  await stop();
});
