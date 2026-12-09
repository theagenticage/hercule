import { describe, expect, it, vi } from "vitest";
import { buildErrorBody, createApiStub, type Answer } from "./api-stub";
import { createClient } from "./client";
import {
  decideOAuthReturnPath,
  readClientValues,
  readFinishFailure,
  readPastedReturn,
  readTypedValue,
  startLocalReturnSignIn,
} from "./connection-oauth-return";
import type { ConnectionType } from "./connection-types";
import { ApiError, ConnectionError } from "./errors";
import type { BrowserSignInPort } from "./mcp-servers/browser-sign-in";

const buildType = (overrides: Partial<ConnectionType>): ConnectionType => ({
  type: "p/t",
  displayName: "T",
  pluginName: "P",
  setup: [{ kind: "oauth" }],
  hasPublicClient: false,
  clientSetupFields: [],
  registeredRedirectUris: [],
  feeds: [],
  ...overrides,
});

const CREATED_CLIENT = buildType({
  hasPublicClient: true,
  clientSetupFields: [{ name: "configurationToken", label: "Configuration token" }],
  registeredRedirectUris: [
    "http://127.0.0.1/oauth/callback",
    "http://localhost/oauth/callback",
    "http://127.0.0.1/callback",
  ],
});

const SHIPPED_CLIENT = buildType({
  hasPublicClient: true,
  registeredRedirectUris: [
    "http://127.0.0.1:4937/oauth/callback",
    "http://localhost:4937/oauth/callback",
  ],
});

const OWN_CLIENT = buildType({});

describe("OAuth return path, client values, pasted returns, and finish failures", () => {
  it("decides return paths and reads client values safely without prototype pollution", () => {
    expect(decideOAuthReturnPath(CREATED_CLIENT, "desktop")).toBe("local-listener");
    expect(decideOAuthReturnPath(SHIPPED_CLIENT, "desktop")).toBe("controller-callback");
    expect(decideOAuthReturnPath(OWN_CLIENT, "desktop")).toBe("controller-callback");
    expect(decideOAuthReturnPath(CREATED_CLIENT, "web")).toBe("pasted-address");
    expect(decideOAuthReturnPath(SHIPPED_CLIENT, "web")).toBe("controller-callback");
    expect(decideOAuthReturnPath(OWN_CLIENT, "web")).toBe("controller-callback");

    expect(
      readClientValues(CREATED_CLIENT, { configurationToken: "xoxe.xoxp-1", stale: "x" }),
    ).toEqual({ configurationToken: "xoxe.xoxp-1" });
    expect(readClientValues(CREATED_CLIENT, {})).toBeUndefined();
    expect(readClientValues(CREATED_CLIENT, { configurationToken: "  " })).toBeUndefined();
    expect(readClientValues(OWN_CLIENT, { configurationToken: "x" })).toBeUndefined();

    const odd = buildType({
      clientSetupFields: [
        { name: "constructor", label: "Constructor" },
        { name: "__proto__", label: "Prototype" },
        { name: "toString", label: "To string" },
      ],
    });
    expect(readClientValues(odd, {})).toBeUndefined();
    const oddTyped = Object.fromEntries([
      ["constructor", "a"],
      ["__proto__", "b"],
      ["toString", "c"],
    ]) as Record<string, string>;
    const oddValues = readClientValues(odd, oddTyped);
    expect(Object.keys(oddValues ?? {})).toEqual(["constructor", "__proto__", "toString"]);
    expect(Object.getPrototypeOf(oddValues)).toBe(Object.prototype);
    expect(JSON.stringify(oddValues)).toBe('{"constructor":"a","__proto__":"b","toString":"c"}');

    const typed = Object.fromEntries([["token", "abc"]]) as Record<string, string>;
    expect(readTypedValue(typed, "token")).toBe("abc");
    expect(readTypedValue(typed, "other")).toBe("");
    expect(readTypedValue(typed, "constructor")).toBe("");
    expect(readTypedValue(typed, "__proto__")).toBe("");
  });

  it("validates pasted redirect returns and classifies finish failures", () => {
    const ownUrl = "https://slack.example/authorize?client_id=c&state=own-state";
    const address = "http://127.0.0.1:51234/callback?code=c-1&state=own-state";
    expect(readPastedReturn(ownUrl, `  ${address}\n`)).toEqual({
      kind: "callback",
      callbackQuery: address,
    });
    expect(readPastedReturn(ownUrl, "?code=c-1&state=own-state")).toEqual({
      kind: "callback",
      callbackQuery: "?code=c-1&state=own-state",
    });
    expect(
      readPastedReturn(ownUrl, "http://127.0.0.1:51234/callback?code=c-1&state=other-state"),
    ).toEqual({
      kind: "refused",
      message:
        "This address is from another sign-in: paste the address the browser ended on for this one.",
    });
    const invalid = readPastedReturn(ownUrl, "not an address");
    expect(invalid.kind).toBe("refused");
    expect((invalid as { message: string }).message).toContain(
      "That is not what the browser ended on",
    );

    expect(
      readFinishFailure(
        new ConnectionError({
          operation: "connection.read",
          url: "http://127.0.0.1:4937",
          reason: "cannot connect to http://127.0.0.1:4937",
          cause: new Error("down"),
        }),
      ),
    ).toEqual({
      kind: "retry",
      message: "The controller could not be reached, so the sign-in is not finished. Try again.",
    });
    expect(readFinishFailure(new ApiError("internal", "boom"))).toEqual({
      kind: "retry",
      message: "The controller failed while finishing the sign-in. Try again.",
    });
    expect(readFinishFailure(new ApiError("invalid_state", "Slack refused the code."))).toEqual({
      kind: "refused",
      message: "Slack refused the code.",
    });
    expect(readFinishFailure(new ApiError("validation", "Not a redirect answer."))).toEqual({
      kind: "refused",
      message: "Not a redirect answer.",
    });
  });
});

describe("startLocalReturnSignIn", () => {
  const AUTHORIZATION_URL = "https://slack.example/authorize?state=s1";
  const LISTENING = {
    kind: "listening" as const,
    listenerId: "l-1",
    redirectUri: "http://127.0.0.1:51234/callback",
  };

  const buildPort = (
    outcome: Awaited<ReturnType<BrowserSignInPort["wait"]>> | Error,
    listen: BrowserSignInPort["listen"] = () => Promise.resolve(LISTENING),
  ) => ({
    listen,
    wait: vi.fn((): ReturnType<BrowserSignInPort["wait"]> =>
      outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome),
    ),
    cancel: vi.fn((): Promise<void> => Promise.resolve()),
    open: vi.fn((): Promise<void> => Promise.resolve()),
  });

  const buildHost = (port: BrowserSignInPort | undefined, answer?: Answer) => {
    const api = createApiStub({
      "POST /api/v1/oauth/start": answer ?? { body: { authorizationUrl: AUTHORIZATION_URL } },
    });
    const client = createClient({ baseUrl: "http://127.0.0.1:4937", fetch: api.fetch });
    return { host: { client, port }, calls: api.calls };
  };
  const live = new AbortController().signal;

  it("starts sign-in via listener or paste fallback, opens browser, and handles reconnects and wait outcomes", async () => {
    const receivedPort = buildPort({ kind: "received", callbackQuery: "code=c&state=s1" });
    const receivedHost = buildHost(receivedPort);
    const signIn = await startLocalReturnSignIn(
      receivedHost.host,
      { type: "slack/slack", clientValues: { configurationToken: "not-a-real-token" } },
      live,
    );
    expect(receivedHost.calls.map((call) => call.body)).toEqual([
      {
        type: "slack/slack",
        clientValues: { configurationToken: "not-a-real-token" },
        redirectUri: "http://127.0.0.1:51234/callback",
      },
    ]);
    expect(signIn.returnBy).toBe("listener");
    expect(signIn.authorizationUrl).toBe(AUTHORIZATION_URL);
    expect(await signIn.awaitReturn()).toEqual({
      kind: "received",
      callbackQuery: "code=c&state=s1",
    });
    expect(receivedPort.wait).toHaveBeenCalledWith("l-1", AUTHORIZATION_URL);

    // Open page & refusal
    await signIn.openPage();
    expect(receivedPort.open).toHaveBeenCalledWith(AUTHORIZATION_URL);
    receivedPort.open.mockRejectedValueOnce(new Error("No browser is set."));
    await expect(signIn.openPage()).rejects.toThrow("No browser is set.");

    // Reconnect sends connectionId without clientValues
    const reconnectHost = buildHost(buildPort({ kind: "cancelled" }));
    await startLocalReturnSignIn(
      reconnectHost.host,
      { type: "slack/slack", connectionId: "01a06d02-7700-7000-8000-000000000002" },
      live,
    );
    expect(reconnectHost.calls[0]?.body).toEqual({
      type: "slack/slack",
      connectionId: "01a06d02-7700-7000-8000-000000000002",
      redirectUri: "http://127.0.0.1:51234/callback",
    });

    // Paste fallback when unavailable or no port
    const cannotListen = buildPort({ kind: "cancelled" }, () =>
      Promise.resolve({ kind: "unavailable" }),
    );
    for (const port of [cannotListen, undefined]) {
      const { host, calls } = buildHost(port);
      const pasteSignIn = await startLocalReturnSignIn(host, { type: "slack/slack" }, live);
      expect(pasteSignIn.returnBy).toBe("paste");
      expect((calls[0]?.body as { redirectUri: string }).redirectUri).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
      );
      expect(await pasteSignIn.awaitReturn()).toEqual({
        kind: "stopped",
        message: "The app stopped waiting for the browser. Start again.",
      });
    }

    // Timeout and wait error
    const timedOut = await startLocalReturnSignIn(
      buildHost(buildPort({ kind: "timed-out" })).host,
      { type: "slack/slack" },
      live,
    );
    expect(await timedOut.awaitReturn()).toEqual({
      kind: "stopped",
      message: "The browser did not come back within 10 minutes. Start again.",
    });
    const broken = await startLocalReturnSignIn(
      buildHost(buildPort(new Error("The window went away."))).host,
      { type: "slack/slack" },
      live,
    );
    expect(await broken.awaitReturn()).toEqual({
      kind: "stopped",
      message: "The window went away.",
    });
  });

  it("cancels the listener on abort (after start, during start, during listen) and on start refusal", async () => {
    // Abort after start
    const afterPort = buildPort({ kind: "cancelled" });
    const afterAbort = new AbortController();
    const afterSignIn = await startLocalReturnSignIn(
      buildHost(afterPort).host,
      { type: "slack/slack" },
      afterAbort.signal,
    );
    afterAbort.abort();
    afterAbort.abort();
    expect(afterPort.cancel).toHaveBeenCalledTimes(1);
    expect(afterPort.cancel).toHaveBeenCalledWith("l-1");
    expect((await afterSignIn.awaitReturn()).kind).toBe("stopped");
    expect(afterPort.wait).not.toHaveBeenCalled();

    // Abort while controller start is in flight
    const inflightPort = buildPort({ kind: "cancelled" });
    const inflightAbort = new AbortController();
    let answerStart: (answer: Answer) => void = () => undefined;
    const inflightApi = createApiStub({
      "POST /api/v1/oauth/start": () =>
        new Promise<Answer>((resolve) => {
          answerStart = resolve;
        }),
    });
    const inflightClient = createClient({
      baseUrl: "http://127.0.0.1:4937",
      fetch: inflightApi.fetch,
    });
    const inflightStarted = startLocalReturnSignIn(
      { client: inflightClient, port: inflightPort },
      { type: "slack/slack" },
      inflightAbort.signal,
    );
    await vi.waitFor(() => {
      expect(inflightApi.calls).toHaveLength(1);
    });
    inflightAbort.abort();
    expect(inflightPort.cancel).toHaveBeenCalledWith("l-1");
    answerStart({ body: { authorizationUrl: AUTHORIZATION_URL } });
    await expect(inflightStarted).rejects.toThrow();
    expect(inflightPort.cancel).toHaveBeenCalledTimes(1);

    // Abort while port.listen is in flight
    const listenAbort = new AbortController();
    let listened: (outcome: Awaited<ReturnType<BrowserSignInPort["listen"]>>) => void = () =>
      undefined;
    const listenPort = buildPort(
      { kind: "cancelled" },
      () =>
        new Promise((resolve) => {
          listened = resolve;
        }),
    );
    const listenHost = buildHost(listenPort);
    const listenStarted = startLocalReturnSignIn(
      listenHost.host,
      { type: "slack/slack" },
      listenAbort.signal,
    );
    listenAbort.abort();
    listened(LISTENING);
    await expect(listenStarted).rejects.toThrow();
    expect(listenPort.cancel).toHaveBeenCalledWith("l-1");
    expect(listenHost.calls).toHaveLength(0);

    // Start refused by controller
    const refusedPort = buildPort({ kind: "cancelled" });
    const refusedHost = buildHost(refusedPort, {
      status: 400,
      body: buildErrorBody("validation", "This configuration token has expired. Make a new one."),
    });
    await expect(
      startLocalReturnSignIn(refusedHost.host, { type: "slack/slack" }, live),
    ).rejects.toThrow("This configuration token has expired. Make a new one.");
    expect(refusedPort.cancel).toHaveBeenCalledWith("l-1");
  });
});
