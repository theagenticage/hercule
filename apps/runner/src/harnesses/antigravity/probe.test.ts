/**
 * Tests the probe of an Antigravity account through the Harness Adapter: what
 * it reports for a signed-in account, a signed-out one, an account it cannot
 * trust and every failure, and that it keeps one conversation per Harness Home
 * and resumes it instead of making a new one each time. The messages of the
 * account checks, how the `agy` process is opened and the rest of the
 * sign-in are tested with `agy.ts`. A fake `agy` answers from the recording of
 * a signed-in account and writes the files and worker logs a real one writes.
 * The real `agy` is never started.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import { TestClock } from "effect/testing";
import { answerWith, type HarnessScript } from "@hercule/acp/testing";
import type { ProbeResult } from "@hercule/protocol";
import { PROBE_DEADLINE } from "../probe";
import { cleanupHomes, createScratchHome, settle, waitUntil } from "../testing";
import { makeAntigravityAdapter } from "./adapter";
import { APP_DATA_DIR } from "./harness-home";
import {
  AGY_VERSION,
  BINARY,
  CONVERSATION,
  HELD_BY_GOOGLE_LINE,
  FILE_STORAGE_LINE,
  KEYRING_LINE,
  PLAN_LABEL,
  SIGNED_IN_EMAIL,
  answerNewSession,
  buildContext,
  buildFakeAgy,
  createSignedInHome,
  listHomeFiles,
  noAnswer,
  refuse,
  writeToken,
  type FakeAgy,
  type FakeAgyOptions,
} from "./fake-agy.testing";

afterEach(() => {
  cleanupHomes();
});

const OTHER_CONVERSATION = "11111111-2222-4333-8444-555555555555";

const probeWith = (home: string, fake: FakeAgy): Effect.Effect<ProbeResult> =>
  makeAntigravityAdapter(fake).probe(buildContext(home), { readUsage: false });

const probeAccount = (home: string, fake: FakeAgy): Promise<ProbeResult> =>
  Effect.runPromise(probeWith(home, fake));

const isRoot = process.getuid?.() === 0;

/**
 * Runs the probe on the test clock. Starts it, waits until the fake `agy` has
 * received `method`, runs `whenWaiting` there, and returns the probe's result.
 */
const probeUntilWaiting = (
  home: string,
  fake: FakeAgy,
  method: string,
  whenWaiting: Effect.Effect<void>,
): Promise<ProbeResult> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const probing = yield* Effect.forkChild(probeWith(home, fake));
      yield* Effect.promise(() =>
        waitUntil(`received ${method}`, () => receivedMethods(fake).includes(method)),
      );
      yield* whenWaiting;
      return yield* Fiber.join(probing);
    }).pipe(Effect.provide(TestClock.layer())),
  );

/** Returns the methods the first process of the fake received, in order. */
const receivedMethods = (fake: FakeAgy): ReadonlyArray<string | undefined> =>
  fake.spawns[0]?.harness.received.map((message) => message.method) ?? [];

const storedIdPath = (home: string): string => join(home, "hercule-probe-conversation");

const readStoredId = (home: string): string => readFileSync(storedIdPath(home), "utf8");

/** Makes a fake `agy` for a new signed-in Harness Home, and returns the home too. */
const setUp = (options: FakeAgyOptions = {}): { readonly home: string; readonly fake: FakeAgy } => {
  const home = createSignedInHome();
  return { home, fake: buildFakeAgy(home, options) };
};

describe("a signed-in account", () => {
  it("reports who is signed in, the plan, the models and the version", async () => {
    const { home, fake } = setUp();

    const result = await probeAccount(home, fake);

    expect(result.harnessVersion).toBe(AGY_VERSION);
    expect(result.auth).toEqual({ status: "ok", identity: SIGNED_IN_EMAIL, planLabel: PLAN_LABEL });
    expect(result.models).toHaveLength(5);
    expect(result.models.find((model) => model.isDefault)?.slug).toBe("gemini-4-hydrogen");
    expect(result.usage).toBeNull();
  });

  it("makes one conversation in one fixed folder, stores its id, keeps it, and sends no prompt", async () => {
    const { home, fake } = setUp();

    await probeAccount(home, fake);

    const folder = join(home, "hercule-probe");
    expect(receivedMethods(fake)).toEqual(
      expect.arrayContaining(["initialize", "authenticate", "session/new", "session/close"]),
    );
    expect(receivedMethods(fake)).not.toContain("session/resume");
    expect(receivedMethods(fake)).not.toContain("session/prompt");
    expect(fake.spawns[0]!.cwd).toBe(folder);
    expect(
      fake.spawns[0]!.harness.received.find((message) => message.method === "session/new")?.params,
    ).toMatchObject({ cwd: folder, mcpServers: [] });
    expect(readStoredId(home)).toBe(`${CONVERSATION}\n`);
    expect(existsSync(join(home, APP_DATA_DIR, "conversations", `${CONVERSATION}.db`))).toBe(true);
    expect(fake.spawns[0]!.hasExited).toBe(true);
  });

  it("resumes the kept conversation the next time, and adds nothing to the Harness Home", async () => {
    const { home, fake } = setUp();
    await probeAccount(home, fake);
    const afterFirst = listHomeFiles(home);
    const second = buildFakeAgy(home);

    const result = await probeAccount(home, second);

    expect(receivedMethods(second)).toContain("session/resume");
    expect(receivedMethods(second)).not.toContain("session/new");
    expect(
      second.spawns[0]!.harness.received.find((message) => message.method === "session/resume")
        ?.params,
    ).toMatchObject({ sessionId: CONVERSATION, cwd: join(home, "hercule-probe") });
    expect(result.auth.status).toBe("ok");
    expect(result.models).toHaveLength(5);
    expect(listHomeFiles(home)).toEqual(afterFirst);
  });

  it("makes a new conversation and replaces the stored id when agy refuses to resume the stored one", async () => {
    const { home, fake } = setUp();
    writeFileSync(storedIdPath(home), `${OTHER_CONVERSATION}\n`);

    const result = await probeAccount(home, fake);

    expect(receivedMethods(fake)).toEqual(
      expect.arrayContaining(["session/resume", "session/new"]),
    );
    expect(result.auth.status).toBe("ok");
    expect(readStoredId(home)).toBe(`${CONVERSATION}\n`);
  });

  it("treats a stored file that is not a UUID as no conversation", async () => {
    const { home, fake } = setUp();
    writeFileSync(storedIdPath(home), "not-a-uuid\n");

    const result = await probeAccount(home, fake);

    expect(receivedMethods(fake)).not.toContain("session/resume");
    expect(result.auth.status).toBe("ok");
    expect(readStoredId(home)).toBe(`${CONVERSATION}\n`);
  });

  it("still reports the models when the process never answers session/close", async () => {
    const { home, fake } = setUp({ scripts: { "session/close": noAnswer } });

    const result = await probeUntilWaiting(
      home,
      fake,
      "session/close",
      TestClock.adjust(Duration.seconds(2)),
    );

    expect(result.auth.status).toBe("ok");
    expect(result.models).not.toEqual([]);
  });

  it("is ok with no version when agy --version fails", async () => {
    const { home, fake } = setUp({ version: null });

    const result = await probeAccount(home, fake);

    expect(result.harnessVersion).toBeNull();
    expect(result.auth.status).toBe("ok");
  });

  it("is ok with no version, within the deadline, when agy --version never ends", async () => {
    const { home, fake } = setUp({ hangVersion: true });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const probing = yield* Effect.forkChild(probeWith(home, fake));
        // Advancing the test clock fires the account's deadline as well as the
        // version's, so wait for the account's work to be done. Its last
        // cleanup, after the process has stopped, removes the log folder; only
        // the second read of the login file comes after that.
        yield* Effect.promise(() =>
          waitUntil(
            "removed the log folder",
            () =>
              fake.spawns[0]?.hasExited === true &&
              !readdirSync(home).some((name) => name.startsWith("hercule-log-")),
          ),
        );
        yield* Effect.promise(settle);
        yield* TestClock.adjust(PROBE_DEADLINE);
        return yield* Fiber.join(probing);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result.harnessVersion).toBeNull();
    expect(result.auth.status).toBe("ok");
  });

  it("declines what agy asks while the account is checked, and logs it without the message's raw text", async () => {
    const warnings: Array<string> = [];
    const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });
    const { home, fake } = setUp({
      scripts: {
        "session/new": (call, harness) => [
          {
            jsonrpc: "2.0",
            id: 777,
            method: "session/request_permission",
            params: {
              sessionId: CONVERSATION,
              toolCall: { toolCallId: "call-1", title: "Run a command" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            },
          },
          {
            jsonrpc: "2.0",
            method: "vendor/unknown_notice",
            params: { secret: "hunter2" },
          },
          ...answerNewSession(home)(call, harness),
        ],
      },
    });

    const result = await Effect.runPromise(
      probeWith(home, fake).pipe(Effect.provide(Logger.layer([collecting]))),
    );
    // The reset of the owned home paths logs its own warnings first.
    const noticeWarnings = () => warnings.filter((line) => line.includes("vendor/unknown_notice"));
    await waitUntil(
      "answered the request and logged the message",
      () =>
        fake.spawns[0]!.harness.received.some((message) => message.id === 777) &&
        noticeWarnings().length > 0,
    );

    expect(result.auth.status).toBe("ok");
    expect(fake.spawns[0]!.harness.received.find((message) => message.id === 777)?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(noticeWarnings()).toHaveLength(1);
    expect(warnings.join("\n")).not.toContain("hunter2");
  });
});

describe("a stored conversation that cannot be resumed", () => {
  const storedConversation = (script: Parameters<typeof setUp>[0]) => {
    const { home, fake } = setUp(script);
    writeFileSync(storedIdPath(home), `${CONVERSATION}\n`);
    return { home, fake };
  };

  const unreadableResume: HarnessScript = answerWith({
    sessionId: CONVERSATION,
    configOptions: [{ id: "model", name: "Model", type: "not-a-type", currentValue: "x" }],
  });
  const closingResume: HarnessScript = (_call, harness) => {
    harness.end();
    return [];
  };

  it("fails the probe and keeps the stored id when resume is unreadable, closes, fails, times out, or needs auth", async () => {
    for (const [label, script] of [
      ["is unreadable", unreadableResume],
      ["ends the connection", closingResume],
    ] as const) {
      const { home, fake } = storedConversation({ scripts: { "session/resume": script } });
      const result = await probeAccount(home, fake);
      expect(result.auth.status, label).toBe("error");
      expect(receivedMethods(fake), label).not.toContain("session/new");
      expect(readStoredId(home), label).toBe(`${CONVERSATION}\n`);
    }

    const refused = storedConversation({
      scripts: { "session/resume": refuse(-32601, "Method not found: session/resume") },
    });
    const refusedRes = await probeAccount(refused.home, refused.fake);
    expect(refusedRes.auth.status).toBe("error");
    expect(refusedRes.auth.message).toContain("Method not found: session/resume");
    expect(receivedMethods(refused.fake)).not.toContain("session/new");
    expect(readStoredId(refused.home)).toBe(`${CONVERSATION}\n`);

    const slow = storedConversation({ scripts: { "session/resume": noAnswer } });
    const slowRes = await probeUntilWaiting(
      slow.home,
      slow.fake,
      "session/resume",
      TestClock.adjust(PROBE_DEADLINE),
    );
    expect(slowRes.auth.status).toBe("error");
    expect(receivedMethods(slow.fake)).not.toContain("session/new");
    expect(readStoredId(slow.home)).toBe(`${CONVERSATION}\n`);

    const unauth = storedConversation({
      scripts: { "session/resume": refuse(-32000, "Authentication required") },
    });
    const unauthRes = await probeAccount(unauth.home, unauth.fake);
    expect(unauthRes.auth).toEqual({ status: "unauthenticated" });
    expect(receivedMethods(unauth.fake)).not.toContain("session/new");
    expect(readStoredId(unauth.home)).toBe(`${CONVERSATION}\n`);
  });
});

describe("a signed-out account, and the failures that only look like one", () => {
  it("distinguishes signed-out homes, session/new refusals, and spawn ENOENT", async () => {
    const signedOutHome = createScratchHome("agy-probe");
    const signedOutFake = buildFakeAgy(signedOutHome);
    expect(await probeAccount(signedOutHome, signedOutFake)).toEqual({
      harnessVersion: AGY_VERSION,
      auth: { status: "unauthenticated" },
      models: [],
      usage: null,
    });
    expect(signedOutFake.spawns).toHaveLength(0);

    for (const [label, code, text, status] of [
      [
        "-32000 with 'Authentication required'",
        -32000,
        "Authentication required",
        "unauthenticated",
      ],
      ["-32000 with other words", -32000, "Something else broke", "error"],
      ["-32603 with 'Authentication required'", -32603, "Authentication required", "error"],
      ["-32602", -32602, "Unknown model ID: x", "error"],
    ] as const) {
      const { home, fake } = setUp({ scripts: { "session/new": refuse(code, text) } });
      const result = await probeAccount(home, fake);
      expect(result.auth.status, label).toBe(status);
      expect(result.harnessVersion, label).toBe(AGY_VERSION);
      expect(fake.spawns[0]!.hasExited, label).toBe(true);
    }

    const enoent = setUp({
      throws: Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
    });
    const enoentRes = await probeAccount(enoent.home, enoent.fake);
    expect(enoentRes.auth.status).toBe("error");
    expect(enoentRes.harnessVersion).toBe(AGY_VERSION);
  });
});

describe("an account the probe cannot trust", () => {
  it("reports error for missing plan (held or unknown), empty models, missing/changed identity, and untrusted worker logs", async () => {
    const held = setUp({
      scripts: { authenticate: answerWith({}) },
      workerLogs: { "session/new": `${FILE_STORAGE_LINE}\n${HELD_BY_GOOGLE_LINE}` },
    });
    const heldRes = await probeAccount(held.home, held.fake);
    expect(heldRes.auth.status).toBe("error");
    expect(heldRes.auth.message).toContain("Google is holding this account until it is verified");
    expect(heldRes.models).toEqual([]);
    expect(readStoredId(held.home)).toBe(`${CONVERSATION}\n`);

    const noPlan = setUp({ scripts: { authenticate: answerWith({}) } });
    const noPlanRes = await probeAccount(noPlan.home, noPlan.fake);
    expect(noPlanRes.auth.status).toBe("error");
    expect(noPlanRes.auth.message).toContain("reported no plan for this account");
    expect(noPlanRes.models).toEqual([]);

    for (const [label, configOptions] of [
      ["no model option", []],
      [
        "a model option whose only choice has an empty value",
        [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "",
            options: [{ value: "", name: "Nothing" }],
          },
        ],
      ],
    ] as const) {
      const { home, fake } = setUp({
        scripts: { "session/new": answerWith({ sessionId: CONVERSATION, configOptions }) },
      });
      const result = await probeAccount(home, fake);
      expect(result.auth.status, label).toBe("error");
      expect(result.auth.message, label).toContain("listed no models");
      expect(result.models, label).toEqual([]);
    }

    const nobodyHome = createScratchHome("agy-probe");
    writeToken(nobodyHome, undefined);
    const nobodyRes = await probeAccount(nobodyHome, buildFakeAgy(nobodyHome));
    expect(nobodyRes.auth).toEqual({
      status: "error",
      message: "Could not read who is signed in to Antigravity. Sign in again on this runner.",
    });
    expect(nobodyRes.models).toEqual([]);

    const swapped = setUp({
      scripts: {
        "session/close": (call, harness) => {
          writeToken(swapped.home, "bob@example.com");
          return answerWith({})(call, harness);
        },
      },
    });
    const swappedRes = await probeAccount(swapped.home, swapped.fake);
    expect(swappedRes.auth).toEqual({
      status: "error",
      message: "Someone signed in to Antigravity while the account was checked. Check it again.",
    });
    expect(swappedRes.models).toEqual([]);

    const keyring = setUp({ workerLogs: { "session/new": KEYRING_LINE } });
    const keyringRes = await probeAccount(keyring.home, keyring.fake);
    const next = buildFakeAgy(keyring.home);
    const nextRes = await probeAccount(keyring.home, next);
    expect(keyringRes.auth.status).toBe("error");
    expect(keyringRes.models).toEqual([]);
    expect(readStoredId(keyring.home)).toBe(`${CONVERSATION}\n`);
    expect(receivedMethods(next)).not.toContain("session/new");
    expect(nextRes.auth.status).toBe("ok");

    const noLog = setUp({ workerLogs: { "session/new": [] } });
    writeFileSync(storedIdPath(noLog.home), `${OTHER_CONVERSATION}\n`);
    const noLogRes = await probeAccount(noLog.home, noLog.fake);
    expect(receivedMethods(noLog.fake)).toEqual(
      expect.arrayContaining(["session/resume", "session/new"]),
    );
    expect(noLogRes.auth.status).toBe("error");
  });
});

describe("a probe that cannot keep its conversation", () => {
  const expectFailedBeforeOpening = (result: ProbeResult, fake: FakeAgy, message: RegExp) => {
    expect(result.auth.status).toBe("error");
    expect(result.auth.message).toMatch(message);
    expect(fake.spawns).toHaveLength(0);
  };

  it("fails on unreadable/symlinked stored file or working folder, failed id save, or non-UUID sessionId", async () => {
    for (const [label, prepare] of [
      ["a folder", (path: string) => mkdirSync(path)],
      ["a link", (path: string) => symlinkSync(join(path, "..", "elsewhere"), path)],
    ] as const) {
      const { home, fake } = setUp();
      writeFileSync(join(home, "elsewhere"), `${CONVERSATION}\n`);
      prepare(storedIdPath(home));
      const result = await probeAccount(home, fake);
      expectFailedBeforeOpening(
        result,
        fake,
        /^Could not read the conversation of the Antigravity check/,
      );
      expect(result.auth.status, label).toBe("error");
    }

    const linkedWork = setUp();
    symlinkSync(createScratchHome("agy-elsewhere"), join(linkedWork.home, "hercule-probe"));
    expectFailedBeforeOpening(
      await probeAccount(linkedWork.home, linkedWork.fake),
      linkedWork.fake,
      /^Could not make the working folder for the Antigravity check/,
    );

    const unwritable = setUp({
      scripts: {
        "session/new": (call, harness) => {
          mkdirSync(join(storedIdPath(unwritable.home), "inside"), { recursive: true });
          return answerNewSession(unwritable.home)(call, harness);
        },
      },
    });
    const unwritableRes = await probeAccount(unwritable.home, unwritable.fake);
    expect(unwritableRes.auth.status).toBe("error");
    expect(unwritableRes.auth.message).toMatch(
      /^Could not remember the conversation of the Antigravity check on this runner: /,
    );
    expect(receivedMethods(unwritable.fake)).toContain("session/new");

    const badUuid = setUp({
      scripts: { "session/new": answerWith({ sessionId: "../brain/x" }) },
    });
    const badUuidRes = await probeAccount(badUuid.home, badUuid.fake);
    expect(badUuidRes.auth.status).toBe("error");
    expect(badUuidRes.auth.message).toContain("not a UUID");
    expect(existsSync(storedIdPath(badUuid.home))).toBe(false);
  });

  it.skipIf(isRoot)(
    "fails before it opens a conversation when nobody may read the stored file",
    async () => {
      const { home, fake } = setUp();
      writeFileSync(storedIdPath(home), `${CONVERSATION}\n`);
      chmodSync(storedIdPath(home), 0o000);

      const result = await probeAccount(home, fake);

      chmodSync(storedIdPath(home), 0o600);
      expectFailedBeforeOpening(result, fake, /permission denied\.$/);
    },
  );
});

describe("a probe that takes too long", () => {
  it("is an error when session/new never answers, and stops the process", async () => {
    const { home, fake } = setUp({ scripts: { "session/new": noAnswer } });

    const result = await probeUntilWaiting(
      home,
      fake,
      "session/new",
      TestClock.adjust(PROBE_DEADLINE),
    );

    expect(result.auth).toEqual({
      status: "error",
      message: "Antigravity did not answer within 15 seconds.",
    });
    expect(result.harnessVersion).toBe(AGY_VERSION);
    expect(fake.spawns[0]!.hasExited).toBe(true);
    expect(existsSync(storedIdPath(home))).toBe(false);
  });
});

describe("the usage read", () => {
  /** An answer of `agy usage --json` with a Gemini five-hour window 25% used. */
  const USAGE_ANSWER = {
    code: 0,
    stdout: JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.75 },
              ],
            },
          ],
        },
      },
    }),
    stderr: "",
  };

  const probeWithUsage = (home: string, fake: FakeAgy): Promise<ProbeResult> =>
    Effect.runPromise(makeAntigravityAdapter(fake).probe(buildContext(home), { readUsage: true }));

  /** Returns the commands `agy usage` was run with. */
  const listUsageRuns = (fake: FakeAgy): ReadonlyArray<ReadonlyArray<string>> =>
    fake.ran.filter((command) => command[1] === "usage");

  it("reads the Gemini quota of a signed-in account, after the account was checked", async () => {
    const { home, fake } = setUp({
      usage: () => {
        // The account's conversation is closed before the usage read starts.
        expect(fake.spawns[0]!.hasExited).toBe(true);
        return Effect.succeed(USAGE_ANSWER);
      },
    });

    const result = await probeWithUsage(home, fake);

    expect(result.auth.status).toBe("ok");
    expect(result.models).toHaveLength(5);
    expect(result.usage).toEqual([
      expect.objectContaining({
        kind: "window",
        window: "five-hour",
        usedPercent: 25,
        hit: false,
        scope: "gemini",
      }),
    ]);
    expect(listUsageRuns(fake)).toEqual([[BINARY, "usage", "--json"]]);
  });

  it("is not made when the probe was not asked for usage", async () => {
    const { home, fake } = setUp({ usage: () => Effect.succeed(USAGE_ANSWER) });

    const result = await probeAccount(home, fake);

    expect(result.usage).toBeNull();
    expect(listUsageRuns(fake)).toEqual([]);
  });

  it("is not made for an account that is not signed in, or that the probe cannot use", async () => {
    const signedOut = createScratchHome("agy-probe");
    const signedOutFake = buildFakeAgy(signedOut, { usage: () => Effect.succeed(USAGE_ANSWER) });
    const { home, fake } = setUp({
      workerLogs: { authenticate: KEYRING_LINE },
      usage: () => Effect.succeed(USAGE_ANSWER),
    });

    const results = [
      await probeWithUsage(signedOut, signedOutFake),
      await probeWithUsage(home, fake),
    ];

    expect(results.map((result) => [result.auth.status, result.usage])).toEqual([
      ["unauthenticated", null],
      ["error", null],
    ]);
    expect([...listUsageRuns(signedOutFake), ...listUsageRuns(fake)]).toEqual([]);
  });

  it("keeps the account and the models, with no usage, when agy usage fails", async () => {
    const { home, fake } = setUp({
      usage: () => Effect.succeed({ code: 1, stdout: "", stderr: "Error: no network" }),
    });

    const result = await probeWithUsage(home, fake);

    expect(result.auth).toEqual({ status: "ok", identity: SIGNED_IN_EMAIL, planLabel: PLAN_LABEL });
    expect(result.models).toHaveLength(5);
    expect(result.usage).toBeNull();
  });

  it("keeps the account and the models, with no usage, when agy usage takes longer than 5 seconds", async () => {
    const { home, fake } = setUp({ usage: () => Effect.never });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const probing = yield* Effect.forkChild(
          makeAntigravityAdapter(fake).probe(buildContext(home), { readUsage: true }),
        );
        yield* Effect.promise(() =>
          waitUntil("agy usage ran", () => listUsageRuns(fake).length === 1),
        );
        yield* TestClock.adjust(Duration.seconds(5));
        return yield* Fiber.join(probing);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result.auth.status).toBe("ok");
    expect(result.models).toHaveLength(5);
    expect(result.usage).toBeNull();
  });
});
