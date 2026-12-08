import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ControllerConnection,
  makeControllerConnectionLayer,
  parseControllerAddress,
  parseControllerUrl,
} from "./controller-connection";
import { StoredToken } from "./stored-token";
import {
  type FakeHttpServer,
  makeFakeMainWindow,
  makeTemporarySettingsFile,
  nodeFetchWithoutRedirects,
  startFakeHttpServer,
  type TemporarySettingsFile,
} from "./testing";

describe("parseControllerUrl", () => {
  it("normalizes valid http/https origins (whitespace, case, default ports, trailing slash, IPv6)", () => {
    const valid: ReadonlyArray<readonly [string, string]> = [
      ["http://127.0.0.1:4937/", "http://127.0.0.1:4937"],
      ["  HTTP://Hercule.Example.COM:80  ", "http://hercule.example.com"],
      ["https://hercule.example.com:443/", "https://hercule.example.com"],
      ["https://hercule.example.com:8443", "https://hercule.example.com:8443"],
      ["http://[::1]:4937", "http://[::1]:4937"],
    ];
    for (const [text, origin] of valid) {
      expect(parseControllerUrl(text), text).toBe(origin);
    }
  });

  it("refuses empty strings, non-http(s) schemes, credentials, paths, queries, and fragments", () => {
    const invalid = [
      "",
      "127.0.0.1:4937",
      "ftp://hercule.example.com",
      "ws://127.0.0.1:4937",
      "app://hercule",
      "file:///Users/me",
      "http://me:secret@127.0.0.1:4937",
      "http://127.0.0.1:4937/api",
      "http://127.0.0.1:4937/?",
      "http://127.0.0.1:4937#",
    ];
    for (const text of invalid) {
      expect(parseControllerUrl(text), text).toBeNull();
    }
  });
});

describe("parseControllerAddress", () => {
  it("parses bare origins and /setup?token=... URLs", () => {
    expect(parseControllerAddress("http://127.0.0.1:4937")).toEqual({
      origin: "http://127.0.0.1:4937",
      setupToken: null,
    });
    expect(parseControllerAddress(" HTTPS://Hercule.Example.com:443/setup?token=a%2Bb ")).toEqual({
      origin: "https://hercule.example.com",
      setupToken: "a+b",
    });
  });

  it("refuses malformed setup URLs, extra/missing/duplicate params, credentials, and non-http schemes", () => {
    const invalid = [
      "",
      "http://127.0.0.1:4937/login?token=abc",
      "http://127.0.0.1:4937/setup",
      "http://127.0.0.1:4937/setup?token=",
      "http://127.0.0.1:4937/setup?token=abc&next=x",
      "http://127.0.0.1:4937/setup?token=abc&token=def",
      "http://127.0.0.1:4937/setup?token=abc#top",
      "http://me@127.0.0.1:4937/setup?token=abc",
      "ftp://127.0.0.1:4937/setup?token=abc",
    ];
    for (const text of invalid) {
      expect(parseControllerAddress(text), text).toBeNull();
    }
  });
});

describe("ControllerConnection", () => {
  let settingsFile: TemporarySettingsFile;
  let server: FakeHttpServer;
  let origin: string;
  /** How many requests the fake controller received. */
  let requestCount: number;
  /** Whether the fake controller is set up. */
  let setUp: boolean;
  /** Where the fake controller redirects the setup read, or null when it answers it. */
  let redirectTo: string | null;

  beforeEach(() => {
    settingsFile = makeTemporarySettingsFile();
    return settingsFile.remove;
  });

  beforeEach(async () => {
    requestCount = 0;
    setUp = true;
    redirectTo = null;
    server = await startFakeHttpServer((request, response) => {
      requestCount++;
      const allowsApp = { "access-control-allow-origin": "app://hercule" };
      if (request.method === "OPTIONS") {
        response
          .writeHead(204, {
            ...allowsApp,
            "access-control-allow-methods": "DELETE, GET, PATCH, POST, PUT",
            "access-control-allow-headers": "authorization, content-type",
          })
          .end();
      } else if (redirectTo !== null) {
        response.writeHead(301, { location: redirectTo }).end();
      } else {
        response
          .writeHead(200, { ...allowsApp, "content-type": "application/json" })
          .end(JSON.stringify({ complete: setUp }));
      }
    });
    origin = server.origin;
    return server.close;
  });

  /**
   * Runs `program` on a connection service built on the temporary settings
   * file, with fakes of the stored token and the window. Returns what
   * `program` returned, each token written, and how many times the window
   * reloaded.
   */
  const runOnConnection = async <A>(
    program: (connection: ControllerConnection["Service"]) => Effect.Effect<A>,
  ) => {
    const tokenWrites: Array<string | null> = [];
    const storedToken = Layer.succeed(StoredToken)({
      read: Effect.succeed(null),
      write: (token) =>
        Effect.sync(() => {
          tokenWrites.push(token);
        }),
    });
    const window = makeFakeMainWindow();
    const layer = makeControllerConnectionLayer(nodeFetchWithoutRedirects).pipe(
      Layer.provide(Layer.mergeAll(settingsFile.layer, storedToken, window.layer)),
    );
    const outcome = await Effect.runPromise(
      Effect.provide(ControllerConnection.use(program), layer),
    );
    const reloads = window.calls.filter((call) => call === "reload").length;
    return { outcome, tokenWrites, reloads };
  };

  /** Saves `input`; see runOnConnection. */
  const save = (input: string) => runOnConnection((connection) => connection.save(input));

  const readFileObject = (): unknown => JSON.parse(readFileSync(settingsFile.path, "utf8"));

  describe("save", () => {
    it("signs the user out, saves the origin of a ready controller, and reloads the window", async () => {
      writeFileSync(
        settingsFile.path,
        JSON.stringify({ controllerUrl: "http://127.0.0.1:1", token: "AAEC" }),
      );
      expect(await save(` ${origin.toUpperCase()}/ `)).toEqual({
        outcome: { _tag: "Saved", origin },
        tokenWrites: [null],
        reloads: 1,
      });
      expect(readFileObject()).toEqual({ controllerUrl: origin });
    });

    it("keeps the user signed in when the ready controller is the one already saved", async () => {
      writeFileSync(settingsFile.path, JSON.stringify({ controllerUrl: origin, token: "AAEC" }));
      expect(await save(origin)).toEqual({
        outcome: { _tag: "Saved", origin },
        tokenWrites: [],
        reloads: 1,
      });
      expect(readFileObject()).toEqual({ controllerUrl: origin, token: "AAEC" });
    });

    it("refuses an invalid URL without a request, and saves nothing", async () => {
      expect(await save(`${origin}/api`)).toEqual({
        outcome: { _tag: "InvalidAddress" },
        tokenWrites: [],
        reloads: 0,
      });
      expect(requestCount).toBe(0);
      expect(() => readFileSync(settingsFile.path)).toThrow();
    });

    it("saves the setup URL of an incomplete controller with a single-use token, and ignores tokens when already set up", async () => {
      setUp = false;
      const incomplete = await runOnConnection((connection) =>
        Effect.gen(function* () {
          const saved = yield* connection.save(`${origin}/setup?token=abc`);
          const tokens = [
            yield* connection.takePastedSetupToken("http://127.0.0.1:1"),
            yield* connection.takePastedSetupToken(origin),
            yield* connection.takePastedSetupToken(origin),
          ];
          return { saved, tokens };
        }),
      );
      expect(incomplete.outcome).toEqual({
        saved: { _tag: "Saved", origin },
        tokens: [null, "abc", null],
      });
      expect(incomplete.reloads).toBe(1);
      expect(readFileObject()).toEqual({ controllerUrl: origin });

      setUp = true;
      const alreadySetUp = await runOnConnection((connection) =>
        Effect.gen(function* () {
          const saved = yield* connection.save(`${origin}/setup?token=abc`);
          return { saved, token: yield* connection.takePastedSetupToken(origin) };
        }),
      );
      expect(alreadySetUp.outcome).toEqual({ saved: { _tag: "Saved", origin }, token: null });
    });

    it("returns check failures without saving or keeping a setup token", async () => {
      setUp = false;
      redirectTo = "https://hercule.example.com/api/v1/setup";
      const { outcome, tokenWrites, reloads } = await runOnConnection((connection) =>
        Effect.gen(function* () {
          const saved = yield* connection.save(`${origin}/setup?token=abc`);
          return { saved, token: yield* connection.takePastedSetupToken(origin) };
        }),
      );
      expect(outcome).toEqual({
        saved: { _tag: "Redirected", origin, targetOrigin: "https://hercule.example.com" },
        token: null,
      });
      expect(tokenWrites).toEqual([]);
      expect(reloads).toBe(0);
      expect(() => readFileSync(settingsFile.path)).toThrow();
    });
  });

  describe("check", () => {
    it("returns Ready, SetupIncomplete, or Unreachable without saving anything", async () => {
      for (const [tag, complete] of [
        ["Ready", true],
        ["SetupIncomplete", false],
      ] as const) {
        setUp = complete;
        expect(await runOnConnection((connection) => connection.check(origin))).toEqual({
          outcome: { _tag: tag },
          tokenWrites: [],
          reloads: 0,
        });
        expect(() => readFileSync(settingsFile.path)).toThrow();
      }

      await server.close();
      expect((await runOnConnection((connection) => connection.check(origin))).outcome).toEqual({
        _tag: "Unreachable",
      });
    });
  });

  describe("saveAndReload", () => {
    it("saves without a request, reloads, and signs out only when the origin changed", async () => {
      writeFileSync(
        settingsFile.path,
        JSON.stringify({ controllerUrl: "http://127.0.0.1:1", token: "AAEC" }),
      );
      expect(await runOnConnection((connection) => connection.saveAndReload(origin))).toEqual({
        outcome: undefined,
        tokenWrites: [null],
        reloads: 1,
      });
      expect(requestCount).toBe(0);
      expect(readFileObject()).toEqual({ controllerUrl: origin });

      writeFileSync(settingsFile.path, JSON.stringify({ controllerUrl: origin, token: "AAEC" }));
      expect(await runOnConnection((connection) => connection.saveAndReload(origin))).toEqual({
        outcome: undefined,
        tokenWrites: [],
        reloads: 1,
      });
      expect(readFileObject()).toEqual({ controllerUrl: origin, token: "AAEC" });
    });
  });
});
