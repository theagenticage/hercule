import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import { answerIpcMessage } from "./ipc/message";
import {
  AuthorizationUrlHasNoState,
  cancelWhenPageEnds,
  makeSignInReturnLayer,
  SIGN_IN_RETURN_LIFETIME_MILLISECONDS,
  SignInReturn,
} from "./sign-in-return";

/** The scopes of the services these tests built; each test's service lives until the test ends. */
const openScopes: Array<Scope.Closeable> = [];

afterEach(async () => {
  for (const scope of openScopes.splice(0)) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

/**
 * Builds the service with listeners that last `lifetimeMilliseconds`, and
 * returns it. Closing the scope is what quitting the app does.
 */
const openService = async (
  lifetimeMilliseconds: number = SIGN_IN_RETURN_LIFETIME_MILLISECONDS,
): Promise<{ service: SignInReturn["Service"]; quit: () => Promise<void> }> => {
  const scope = await Effect.runPromise(Scope.make());
  openScopes.push(scope);
  const context = await Effect.runPromise(
    Layer.buildWithScope(makeSignInReturnLayer(lifetimeMilliseconds), scope),
  );
  return {
    service: Context.get(context, SignInReturn),
    quit: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

/** Starts a listener and returns its id and the address of its redirect URI. */
const listenOn = async (service: SignInReturn["Service"]) => {
  const outcome = await Effect.runPromise(service.listen);
  if (outcome._tag !== "listening") throw new Error("the listener could not start");
  return { listenerId: outcome.listenerId, redirectUri: outcome.redirectUri };
};

/** Starts waiting for the sign-in with this `state`; the promise answers when the wait ends. */
const waitFor = (service: SignInReturn["Service"], listenerId: string, state: string) =>
  Effect.runPromise(service.wait(listenerId, `https://mcp.example/authorize?state=${state}`));

/** Reports whether something still accepts connections at `address`. */
const isListening = (address: string): Promise<boolean> =>
  fetch(address).then(
    () => true,
    () => false,
  );

describe("the browser's return", () => {
  it("listens on 127.0.0.1:/callback, receives matching query with security headers, and closes the port", async () => {
    const { service } = await openService();
    const { listenerId, redirectUri } = await listenOn(service);
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const waiting = waitFor(service, listenerId, "s1");

    const page = await fetch(`${redirectUri}?code=a%20b%2B&state=s1`);

    expect(await waiting).toEqual({ _tag: "received", callbackQuery: "code=a%20b%2B&state=s1" });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const body = await page.text();
    expect(body).toContain("You can close this tab and return to Hercule.");
    expect(body).not.toContain("Signed in");
    expect(body).not.toContain("<script");
    expect(await isListening(redirectUri)).toBe(false);
  });

  it("answers 404 before wait, on stray paths, wrong method/state, or invalid query, and keeps waiting", async () => {
    const { service } = await openService();
    const { listenerId, redirectUri } = await listenOn(service);
    expect((await fetch(`${redirectUri}?code=a&state=s1`)).status).toBe(404);

    const waiting = waitFor(service, listenerId, "s1");
    let ended = false;
    void waiting.then(() => {
      ended = true;
    });

    const origin = new URL(redirectUri).origin;
    const strays = [
      await fetch(`${origin}/`),
      await fetch(`${origin}/callback/more?state=s1`),
      await fetch(`${redirectUri}?code=a`),
      await fetch(`${redirectUri}?code=a&state=s2`),
      await fetch(`${redirectUri}?code=a&state=s1`, { method: "POST" }),
      await fetch(`${redirectUri}?state=s1&code=a&error=access_denied`),
    ];
    expect(strays.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404]);
    await Promise.all(strays.map((response) => response.text()));
    expect(ended).toBe(false);

    await fetch(`${redirectUri}?error=access_denied&state=s1`);
    expect(await waiting).toEqual({
      _tag: "received",
      callbackQuery: "error=access_denied&state=s1",
    });
  });
});

describe("cancelling", () => {
  it("cancels pending wait and closes port, ignores unknown ids, and handles cancelCurrent", async () => {
    const { service } = await openService();
    expect(await waitFor(service, "not-a-listener", "s1")).toEqual({ _tag: "cancelled" });
    await Effect.runPromise(service.cancelCurrent);

    const { listenerId, redirectUri } = await listenOn(service);
    await Effect.runPromise(service.cancel("not-a-listener"));
    expect(await isListening(redirectUri)).toBe(true);

    const waiting = waitFor(service, listenerId, "s1");
    await Effect.runPromise(service.cancel(listenerId));
    expect(await waiting).toEqual({ _tag: "cancelled" });
    expect(await isListening(redirectUri)).toBe(false);

    const next = await listenOn(service);
    const nextWaiting = waitFor(service, next.listenerId, "s2");
    await Effect.runPromise(service.cancelCurrent);
    expect(await nextWaiting).toEqual({ _tag: "cancelled" });
    expect(await isListening(next.redirectUri)).toBe(false);
  });

  it("replaces an existing or concurrently binding listener, and closes on quit", async () => {
    const { service, quit } = await openService();
    const first = await listenOn(service);
    const firstWaiting = waitFor(service, first.listenerId, "s1");

    const second = await listenOn(service);
    expect(await firstWaiting).toEqual({ _tag: "cancelled" });
    expect(await isListening(first.redirectUri)).toBe(false);
    expect(second.listenerId).not.toBe(first.listenerId);

    const [overtaken, winner] = await Promise.all([
      Effect.runPromise(service.listen),
      Effect.runPromise(service.listen),
    ]);
    expect(overtaken).toEqual({ _tag: "unavailable" });
    if (winner._tag !== "listening") throw new Error("the second listener could not start");

    const waiting = waitFor(service, winner.listenerId, "s2");
    await quit();
    expect(await waiting).toEqual({ _tag: "cancelled" });
    expect(await isListening(winner.redirectUri)).toBe(false);
  });
});

describe("the time limit", () => {
  it("closes idle and waiting listeners with timed-out when the browser does not return in time", async () => {
    const { service } = await openService(50);
    const idle = await listenOn(service);
    expect(await isListening(idle.redirectUri)).toBe(true);
    await vi.waitFor(async () => expect(await isListening(idle.redirectUri)).toBe(false));

    const waiting = await listenOn(service);
    expect(await waitFor(service, waiting.listenerId, "s1")).toEqual({ _tag: "timed-out" });
    expect(await isListening(waiting.redirectUri)).toBe(false);
  });
});

describe("a page that ends", () => {
  const openPage = () => {
    const page = new EventEmitter();
    const cancel = vi.fn();
    cancelWhenPageEnds(page, cancel);
    return { page, cancel };
  };

  it("cancels on destroy, renderer exit, or main-frame cross-document navigation only", () => {
    const destroyed = openPage();
    destroyed.page.emit("destroyed");
    const gone = openPage();
    gone.page.emit("render-process-gone");
    expect(destroyed.cancel).toHaveBeenCalledTimes(1);
    expect(gone.cancel).toHaveBeenCalledTimes(1);

    const nav = openPage();
    nav.page.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    nav.page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(nav.cancel).not.toHaveBeenCalled();

    nav.page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(nav.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("an authorization URL with no state", () => {
  it("is refused, because no return could match it", async () => {
    const { service } = await openService();
    const { listenerId } = await listenOn(service);

    const error = await Effect.runPromise(
      Effect.flip(service.wait(listenerId, "https://mcp.example/authorize?client_id=x")),
    );

    expect(error).toBeInstanceOf(AuthorizationUrlHasNoState);
  });
});

describe("signInReturn.wait as the renderer calls it", () => {
  const mainFrame = { origin: "app://hercule" };
  const AUTHORIZATION_URL = "https://mcp.example/authorize?state=sentinel-state";

  /**
   * Sends `signInReturn.wait` through `answerIpcMessage` to the real service,
   * the way the handler table in `ipc/index.ts` does. Returns the pending
   * reply, and the lines main logged so far.
   */
  const askToWait = (service: SignInReturn["Service"], listenerId: string) => {
    const logged: unknown[] = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      logged.push(message);
    });
    const reply = Effect.runPromise(
      answerIpcMessage(
        "signInReturn.wait",
        ({ listenerId: id, authorizationUrl }) => service.wait(id, authorizationUrl),
        {
          senderFrame: mainFrame,
          mainFrame,
          args: [{ listenerId, authorizationUrl: AUTHORIZATION_URL }],
        },
      ).pipe(Effect.provide(Logger.layer([logger]))),
    );
    return { reply, logged };
  };

  it("hands the query to the renderer only for the matching state, and logs none of a return without or with a wrong state", async () => {
    const consoleCalls: unknown[] = [];
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args);
      }),
    );
    try {
      const { service } = await openService();
      const { listenerId, redirectUri } = await listenOn(service);
      const { reply, logged } = askToWait(service, listenerId);
      let answered = false;
      void reply.then(() => {
        answered = true;
      });

      const noState = await fetch(`${redirectUri}?code=sentinel-code-1`);
      const wrongState = await fetch(`${redirectUri}?code=sentinel-code-2&state=sentinel-other`);
      await Promise.all([noState.text(), wrongState.text()]);

      expect([noState.status, wrongState.status]).toEqual([404, 404]);
      expect(answered).toBe(false);
      expect(JSON.stringify([logged, consoleCalls])).not.toContain("sentinel");

      await fetch(`${redirectUri}?code=sentinel-code-3&state=sentinel-state`);
      expect(await reply).toEqual({
        response: {
          _tag: "received",
          callbackQuery: "code=sentinel-code-3&state=sentinel-state",
        },
      });
      expect(JSON.stringify([logged, consoleCalls])).not.toContain("sentinel");
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });
});

describe("loading the listening code", () => {
  it("waits for the first sign-in: cancelling and quitting without one load nothing", async () => {
    vi.resetModules();
    const loadListening = vi.fn(async (importOriginal: () => Promise<unknown>) => importOriginal());
    vi.doMock("./sign-in-return-listener", loadListening);
    const scope = await Effect.runPromise(Scope.make());
    try {
      const fresh = await import("./sign-in-return");
      const context = await Effect.runPromise(
        Layer.buildWithScope(fresh.makeSignInReturnLayer(1000), scope),
      );
      const service = Context.get(context, fresh.SignInReturn);

      await Effect.runPromise(service.cancel("no-such-listener"));
      await Effect.runPromise(service.cancelCurrent);
      await Effect.runPromise(Scope.close(scope, Exit.void));
      expect(loadListening).not.toHaveBeenCalled();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      vi.doUnmock("./sign-in-return-listener");
      vi.resetModules();
    }
  });
});
