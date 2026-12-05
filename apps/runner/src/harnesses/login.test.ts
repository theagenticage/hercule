/**
 * Tests logging a Provider Account in, with a stubbed spawn function. The
 * vendor's `claude auth login` prints a URL, then waits on stdin for the code
 * the user pastes back from the browser.
 */
import { unrecordedFolders } from "../recorded-folders.testing";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Duration, Effect, Fiber, Queue } from "effect";
import { TestClock } from "effect/testing";
import { claudeCode } from "./claude-code";
import { codex } from "./codex/adapter";
import {
  COMPLAINT_GRACE,
  LOGIN_CODE_LIFETIME,
  LOGIN_IDLE,
  makeLogins,
  type LoginAnswer,
  type LoginChild,
  type LoginSpawn,
} from "./login";
import type { HarnessAdapter, HarnessRunnerContext } from "./index";
import { NO_CONTROLLER_UPLOADER } from "./testing";

const ACCOUNT_ID = "0199e0e7-0000-7000-8000-00000000000a";

/** The request id of the `loginStart` that starts a test's login. */
const REQUEST = "0199e0e7-0000-7000-8000-0000000000a1";

const CONTEXT: HarnessRunnerContext = {
  cwd: null,
  attachmentsDir: null,
  editMarks: null,
  attachmentUploader: NO_CONTROLLER_UPLOADER,
  home: `/var/hercule/runner/providers/${ACCOUNT_ID}`,
  binary: "/usr/local/bin/claude",
  env: { PATH: "/usr/local/bin:/usr/bin", HOME: "/home/rogier" },
  modelArgument: "{model}",
  credentialVariables: [],
  // Not read by a probe, an install or a login. The context type requires it
  // for the sessions this adapter also hosts.
  herculeTool: {
    orientation: "",
    skill: "",
    claudePluginDir: "/var/hercule/runner/storage/claude-plugin",
  },
  recordedFolders: unrecordedFolders,
};

const URL_ONE = "https://claude.ai/oauth/authorize?code=challenge-one";
const URL_TWO = "https://claude.ai/oauth/authorize?code=challenge-two";

const INVALID = "Invalid code. Please make sure the full code was copied.";

const createPipe = () => {
  const chunks: Array<string> = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const streamChunks = async function* (): AsyncIterable<string> {
    for (;;) {
      while (chunks.length > 0) yield chunks.shift()!;
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return {
    stream: streamChunks(),
    write: (text: string) => {
      chunks.push(text);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
  };
};

interface Fake {
  readonly child: LoginChild;
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Makes the child print to stdout (`says`) or to stderr (`complains`). */
  readonly says: (line: string) => void;
  readonly complains: (line: string) => void;
  readonly stdin: ReadonlyArray<string>;
  readonly exit: (code: number) => void;
  /** Reports the exit but leaves stdout and stderr open, as a pipe a grandchild still holds. */
  readonly exitWithOutputOpen: (code: number) => void;
  readonly closeOutput: () => void;
  readonly killed: () => boolean;
  /** The signals the child was sent, in order. */
  readonly signals: ReadonlyArray<string | undefined>;
}

/** How a fake child answers a signal. */
interface KillBehavior {
  /** The child exits only for SIGKILL, as a process that ignores SIGTERM. */
  readonly ignoresTerm?: boolean;
  /** The exit code of a killed child. */
  readonly exitCode?: number;
}

const createMachine = (behavior: KillBehavior = {}) => {
  const children: Array<Fake> = [];
  const spawn: LoginSpawn = (command, env) => {
    const out = createPipe();
    const err = createPipe();
    const stdin: Array<string> = [];
    let settle: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
      settle = resolve;
    });
    let killed = false;
    const signals: Array<string | undefined> = [];
    const endChild = (code: number): void => {
      out.end();
      err.end();
      settle(code);
    };
    const child: LoginChild = {
      stdout: out.stream,
      stderr: err.stream,
      write: (text) => stdin.push(text),
      // A killed child's pipes may not close before it exits, so this fake
      // never closes them. That checks the login code does not rely on the
      // pipes closing after a kill.
      kill: (signal) => {
        killed = true;
        signals.push(signal);
        if (behavior.ignoresTerm !== true || signal === "SIGKILL") settle(behavior.exitCode ?? 143);
      },
      exited,
    };
    children.push({
      child,
      command,
      env,
      stdin,
      says: out.write,
      complains: err.write,
      exit: endChild,
      exitWithOutputOpen: settle,
      closeOutput: () => {
        out.end();
        err.end();
      },
      killed: () => killed,
      signals,
    });
    return child;
  };
  return { spawn, children };
};

const run = <A>(effect: Effect.Effect<A>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, TestClock.layer()));

describe("starting a login", () => {
  it("spawns the vendor's login against the account's own Harness Home", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]!.says(`Opening browser to sign in…\n${URL_ONE}\n`);
        });
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginUrl", url: URL_ONE });
    const started = children[0]!;
    expect(started.command.join(" ")).toContain("auth login");
    expect(started.command[0]).toBe(CONTEXT.binary);
    expect(started.env["CLAUDE_CONFIG_DIR"]).toBe(CONTEXT.home);
    expect(started.env["HOME"]).toBe(CONTEXT.env["HOME"]);
    // A browser launch that succeeds makes the CLI switch to a localhost
    // callback, which a browser on another machine can never reach.
    expect(started.env["BROWSER"]).toBe("false");
  });

  it("returns the first URL and ignores anything the child prints after it", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]!.says(`${URL_ONE}\n${URL_TWO}\nPaste code here if prompted > `);
        });
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginUrl", url: URL_ONE });
  });

  it("extracts the URL from the terminal hyperlink the vendor prints it in", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          // OSC 8 hyperlink: the target URL is inside the escape sequence, next to a visible copy.
          children[0]!.says(`\u001b]8;;${URL_ONE}\u0007${URL_ONE}\u001b]8;;\u0007\n`);
        });
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginUrl", url: URL_ONE });
  });

  it("kills the previous login for the same account", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const second = await run(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(first);

        const next = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[1]!.says(`${URL_TWO}\n`));
        return yield* Fiber.join(next);
      }),
    );

    // A pasted code only works with the URL of the child that printed it, so
    // only one login per account can be waiting.
    expect(children[0]!.killed()).toBe(true);
    expect(second).toEqual({ _tag: "loginUrl", url: URL_TWO });
  });

  it("leaves a running login alone when the request asks for a method the harness does not support", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);
    const signInOnly: HarnessAdapter = {
      ...claudeCode,
      login: { ...claudeCode.login!, methods: ["sign-in"] },
    };

    const answer = await run(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, signInOnly, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(first);

        return yield* driver.start(REQUEST, ACCOUNT_ID, signInOnly, CONTEXT, "create-token");
      }),
    );

    expect(answer).toEqual({
      _tag: "loginFailed",
      message: "The harness claude-code/claude-code cannot create a token in this runner build",
    });
    expect(children).toHaveLength(1);
    expect(children[0]!.killed()).toBe(false);
  });

  it("fails with the child's stderr output when it exits without printing a URL", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]!.complains("claude: could not reach platform.claude.com\n");
          children[0]!.exit(1);
        });
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toMatchObject({ _tag: "loginFailed" });
    expect((answer as { message: string }).message).toContain("could not reach");
  });
});

describe("submitting a login code", () => {
  const startLogin = (driver: ReturnType<typeof makeLogins>, children: ReadonlyArray<Fake>) =>
    Effect.gen(function* () {
      const starting = yield* Effect.forkChild(
        driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
      );
      yield* TestClock.adjust(Duration.zero);
      yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\nPaste code here if prompted > `));
      yield* Fiber.join(starting);
    });

  it("writes the code to the child's stdin and reports success when the child exits with 0", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children);
        const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "the-pasted-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.exit(0));
        return yield* Fiber.join(submitting);
      }),
    );

    // The code ends with a newline because the CLI reads a whole line. Without
    // it the child would wait forever for a code it has already been given.
    expect(children[0]!.stdin.join("")).toBe("the-pasted-code\n");
    expect(answer).toEqual({ _tag: "loginResult", ok: true });
  });

  it("returns the CLI's error message and keeps the child running for another try", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const [refused, accepted] = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children);

        const first = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "half-a-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.complains(`${INVALID}\n`));
        // A stderr line counts as a rejected code once the child is still running after the grace
        // period.
        yield* TestClock.adjust(COMPLAINT_GRACE);
        const refused = yield* Fiber.join(first);

        const second = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "the-whole-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.exit(0));
        return [refused, yield* Fiber.join(second)] as const;
      }),
    );

    expect(refused).toMatchObject({ _tag: "loginResult", ok: false });
    expect((refused as { message: string }).message).toContain("Invalid code");
    expect(children[0]!.killed()).toBe(false);
    expect(children[0]!.stdin.join("")).toBe("half-a-code\nthe-whole-code\n");
    expect(accepted).toEqual({ _tag: "loginResult", ok: true });
  });

  it("fails a submit when no login is in progress", async () => {
    const { spawn, children } = createMachine();

    const answer = await run(makeLogins(spawn).submit(ACCOUNT_ID, "a-code"));

    expect(answer).toMatchObject({ _tag: "loginFailed" });
    expect((answer as { message: string }).message).toContain("no login in progress");
    expect(children).toEqual([]);
  });

  it("kills a login left idle too long, and fails a later submit", async () => {
    expect(Duration.toMinutes(LOGIN_IDLE)).toBe(10);
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children);
        // Without the idle timeout, a browser tab closed on the URL would leave
        // the CLI blocked on stdin for as long as the daemon runs.
        yield* TestClock.adjust(LOGIN_IDLE);
        return yield* driver.submit(ACCOUNT_ID, "a-code-from-yesterday");
      }),
    );

    expect(children[0]!.killed()).toBe(true);
    expect(answer).toMatchObject({ _tag: "loginFailed" });
  });
});

describe("more than one login at a time", () => {
  it("does not let a replaced login kill the login that replaced it", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    // For example two tabs, or the Sessions button and the Fleet row: the first
    // start is still waiting for a URL when the second arrives.
    const [first, second] = await run(
      Effect.gen(function* () {
        const one = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        const two = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[1]!.says(`${URL_TWO}\n`));
        return [yield* Fiber.join(one), yield* Fiber.join(two)] as const;
      }),
    );

    expect(first).toMatchObject({ _tag: "loginFailed" });
    expect(second).toEqual({ _tag: "loginUrl", url: URL_TWO });
    expect(children[1]!.killed()).toBe(false);

    const answer = await run(
      Effect.gen(function* () {
        const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "the-whole-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[1]!.exit(0));
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginResult", ok: true });
  });

  it("ends the logins it is holding when the runner stops", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        // A vendor blocked on stdin does not notice that the daemon has stopped,
        // and it would keep waiting for a credential.
        yield* driver.stopAll;
      }),
    );

    expect(children[0]!.killed()).toBe(true);
  });

  it("fails a submit after the vendor has exited on its own", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        yield* Effect.sync(() => children[0]!.exit(1));
        yield* TestClock.adjust(Duration.zero);
        return yield* driver.submit(ACCOUNT_ID, "a-code");
      }),
    );

    expect(answer).toMatchObject({ _tag: "loginFailed" });
    expect((answer as { message: string }).message).toContain("no login in progress");
  });

  it("reports success for a login that exits with 0, even if it wrote to stderr while exiting", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);

        const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "the-whole-code"));
        yield* TestClock.adjust(Duration.zero);
        // Vendors sometimes write warnings to stderr as they exit.
        yield* Effect.sync(() => {
          children[0]!.complains("\n(node:412) ExperimentalWarning: something\n");
          children[0]!.exit(0);
        });
        yield* TestClock.adjust(COMPLAINT_GRACE);
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginResult", ok: true });
  });
});

/**
 * A plain-pipe login whose command sets `endsAtExit`, like Google's
 * `agy acp --login`: the vendor reads one code and exits. After a wrong code it
 * prints its refusal on stdout and exits 1; after a good code it exits 0. The
 * exit alone decides, whatever the streams carried.
 */
describe("a plain-pipe login that ends at its exit", () => {
  const AGY_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=agy";
  const FAILURE_MESSAGE =
    "The sign-in did not finish: the code may be wrong or expired, or the runner could not reach the vendor. This sign-in cannot take another code; start it again for a new link.";

  const adapterWith = (endsAtExit: boolean): HarnessAdapter => ({
    ...claudeCode,
    login: {
      methods: ["sign-in", "create-token"],
      build: () => ({
        command: ["agy", "acp", "--login"],
        env: {},
        ...(endsAtExit ? { endsAtExit } : {}),
      }),
    },
  });

  /** Starts the login, which prints its link and instructions before it waits for the code. */
  const startLogin = (
    driver: ReturnType<typeof makeLogins>,
    children: ReadonlyArray<Fake>,
    adapter: HarnessAdapter,
  ) =>
    Effect.gen(function* () {
      const starting = yield* Effect.forkChild(
        driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
      );
      yield* TestClock.adjust(Duration.zero);
      yield* Effect.sync(() => children[0]!.says(`${AGY_URL}\nEnter the code: `));
      yield* Fiber.join(starting);
    });

  const submitCode = (driver: ReturnType<typeof makeLogins>) =>
    Effect.gen(function* () {
      const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "a-wrong-code"));
      yield* TestClock.adjust(Duration.zero);
      return submitting;
    });

  it("ends the login as failed with fixed text when the child exits non-zero", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children, adapterWith(true));
        const submitting = yield* submitCode(driver);
        yield* Effect.sync(() => {
          children[0]!.says(`couldn't log in: bad request for ${AGY_URL}&code=a-wrong-code\n`);
          children[0]!.exit(1);
        });
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginFailed", message: FAILURE_MESSAGE });
  });

  it("removes the login's scratch folder through the command's own removal when the child exits", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);
    const removed: Array<string> = [];
    const adapter: HarnessAdapter = {
      ...claudeCode,
      login: {
        methods: ["sign-in", "create-token"],
        build: () => ({
          command: ["agy", "acp", "--login"],
          env: {},
          endsAtExit: true,
          scratchFolder: "/scratch/hercule-log-abc123",
          removeScratchFolder: () => removed.push("/scratch/hercule-log-abc123"),
        }),
      },
    };

    await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children, adapter);
        const submitting = yield* submitCode(driver);
        yield* Effect.sync(() => children[0]!.exit(0));
        yield* Fiber.join(submitting);
      }),
    );

    expect(removed).toEqual(["/scratch/hercule-log-abc123"]);
  });

  it("fails the same way when the child exits non-zero without printing anything", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children, adapterWith(true));
        const submitting = yield* submitCode(driver);
        yield* Effect.sync(() => children[0]!.exit(1));
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginFailed", message: FAILURE_MESSAGE });
  });

  it("does not read stderr as a complaint: a warning, then an exit 0 after the grace, is a success", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children, adapterWith(true));
        const submitting = yield* submitCode(driver);
        yield* Effect.sync(() => children[0]!.complains("warning: keychain is locked\n"));
        yield* TestClock.adjust(COMPLAINT_GRACE);
        yield* TestClock.adjust(COMPLAINT_GRACE);
        yield* Effect.sync(() => {
          children[0]!.says("Logged in as someone@example.com.\n");
          children[0]!.exit(0);
        });
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginResult", ok: true });
  });

  it("reports a stderr line as an ordinary complaint when the command does not set endsAtExit", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children, adapterWith(false));
        const submitting = yield* submitCode(driver);
        yield* Effect.sync(() => children[0]!.complains("Invalid code\n"));
        yield* TestClock.adjust(COMPLAINT_GRACE);
        return yield* Fiber.join(submitting);
      }),
    );

    expect(answer).toEqual({ _tag: "loginResult", ok: false, message: "Invalid code" });
  });
});

/**
 * A device login uses only the first of the two calls. The vendor prints
 * a URL *and* a one-time code, reads nothing, and the browser completes the
 * login with the vendor. Nothing is submitted to it; its child runs until its
 * own timer ends it, and is then forgotten.
 */
describe("a device login", () => {
  // A real directory, because the adapter creates the account's Codex home and
  // neutral home when it builds the command, just as it does for a session.
  const CODEX_CONTEXT: HarnessRunnerContext = {
    cwd: null,
    attachmentsDir: null,
    editMarks: null,
    attachmentUploader: NO_CONTROLLER_UPLOADER,
    home: mkdtempSync(join(tmpdir(), "hercule-login-")),
    binary: "/usr/local/bin/codex",
    env: { PATH: "/usr/local/bin:/usr/bin", HOME: "/home/rogier" },
    modelArgument: "{model}",
    credentialVariables: [],
    // Not read by a probe, an install or a login. The context type requires it
    // for the sessions this adapter also hosts.
    herculeTool: {
      orientation: "",
      skill: "",
      claudePluginDir: "/var/hercule/runner/storage/claude-plugin",
    },
    recordedFolders: unrecordedFolders,
  };

  afterAll(() => {
    rmSync(CODEX_CONTEXT.home, { recursive: true, force: true });
  });

  const DEVICE_URL = "https://auth.openai.com/codex/device";
  const USER_CODE = "CH61-0FI2N";

  /**
   * The answer to a device login started with the test clock at zero: the
   * code's whole lifetime is still ahead of it.
   */
  const DEVICE_ANSWER: LoginAnswer = {
    _tag: "loginUrl",
    url: DEVICE_URL,
    userCode: USER_CODE,
    expiresInSeconds: Duration.toSeconds(LOGIN_CODE_LIFETIME),
  };

  /** The lines `codex login --device-auth` printed, taken from a recording. */
  const RECORDED = ((): ReadonlyArray<string> => {
    const lines = readFileSync(
      new URL("./codex/device-auth.sample.txt", import.meta.url),
      "utf8",
    ).split("\n");
    // The file starts with a header that describes the recording. The captured
    // output is everything after the first blank line.
    return lines.slice(lines.indexOf("") + 1);
  })();

  /**
   * Makes the child print the recorded lines. The recording notes that the
   * vendor colours this output, which a text file cannot keep, so the colour
   * codes are added back: the login code must handle the line a terminal would
   * really receive, not a cleaned-up one.
   */
  const printRecordedLogin = (children: ReadonlyArray<Fake>): void => {
    // The newest child is the login being started. If the driver spawned
    // nothing, the test should fail on its assertion, not here.
    for (const line of RECORDED) children.at(-1)?.says(`\u001b[36m${line}\u001b[0m\n`);
  };

  const startLogin = (
    driver: ReturnType<typeof makeLogins>,
    children: ReadonlyArray<Fake>,
    providerAccountId = ACCOUNT_ID,
    requestId = REQUEST,
  ) =>
    Effect.gen(function* () {
      const starting = yield* Effect.forkChild(
        driver.start(requestId, providerAccountId, codex, CODEX_CONTEXT, "sign-in"),
      );
      yield* TestClock.adjust(Duration.zero);
      yield* Effect.sync(() => printRecordedLogin(children));
      return yield* Fiber.join(starting);
    });

  it("reads both the URL and the one-time code from the vendor's output", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(startLogin(driver, children));

    expect(answer).toStrictEqual(DEVICE_ANSWER);
  });

  it("returns the URL only once the code has been read too", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);
    let early: LoginAnswer | undefined;

    const [pending, answer] = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          Effect.tap(driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"), (given) =>
            Effect.sync(() => {
              early = given;
            }),
          ),
        );
        yield* TestClock.adjust(Duration.zero);
        // Two separate chunks, as a pipe may deliver them: the URL, then the code.
        yield* Effect.sync(() => children[0]?.says(`Open this link\n${DEVICE_URL}\n`));
        yield* TestClock.adjust(Duration.zero);
        const pending = yield* Effect.sync(() => early);
        yield* Effect.sync(() => children[0]?.says(`Enter this code\n${USER_CODE}\n`));
        return [pending, yield* Fiber.join(starting)] as const;
      }),
    );

    expect(pending).toBeUndefined();
    expect(answer).toStrictEqual(DEVICE_ANSWER);
  });

  it("returns the URL and code when the output ends right after the code", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          printRecordedLogin(children);
          // The child exits right after the last line, which closes the pipe.
          children[0]?.exit(0);
        });
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toStrictEqual(DEVICE_ANSWER);
  });

  it("fails with the child's stderr output when it prints a URL but no code", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]?.says(`Open this link to sign in\n${DEVICE_URL}\n`);
          children[0]?.complains("Device authorization is not enabled for this account.\n");
          children[0]?.exit(1);
        });
        return yield* Fiber.join(starting);
      }),
    );

    // A URL with no code leads to a page the user cannot get past, so this is a
    // failure, not a partial answer. The message comes from stderr, not from
    // stdout, where the code would have been printed.
    expect(answer).toMatchObject({ _tag: "loginFailed" });
    expect((answer as { message: string }).message).toContain("not enabled for this account");
  });

  it("reports the missing code when the child prints a URL and nothing on stderr", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]?.says(`Open this link to sign in\n${DEVICE_URL}\n`);
          children[0]?.exit(1);
        });
        return yield* Fiber.join(starting);
      }),
    );

    // The child wrote no error, and the URL did arrive, so the message says the
    // code is what is missing.
    expect(answer).toStrictEqual({
      _tag: "loginFailed",
      message: "the login printed no code to type",
    });
  });

  it("returns no user code for a paste login", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        return yield* Fiber.join(starting);
      }),
    );

    expect(answer).toStrictEqual({ _tag: "loginUrl", url: URL_ONE });
  });

  it("fails a submit and writes nothing to the child", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children);
        return yield* driver.submit(ACCOUNT_ID, USER_CODE);
      }),
    );

    expect(answer).toMatchObject({
      _tag: "loginFailed",
      message: "this login does not accept a code here; type the code it showed into the browser",
    });
    // The browser completes this login; the code is shown to the user, never written to the child.
    expect(children[0]!.stdin).toEqual([]);
    // Nothing was written, so the child is not killed and keeps polling.
    expect(children[0]!.killed()).toBe(false);
  });

  it("keeps a device login past the idle timeout, and kills it when its code expires", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const [early, answer] = await run(
      Effect.gen(function* () {
        yield* startLogin(driver, children);
        // A device login shows no activity between printing the code and
        // exiting, so the idle timeout for paste logins must not kill it.
        yield* TestClock.adjust(LOGIN_IDLE);
        const early = yield* Effect.sync(() => children[0]!.killed());
        // By now the printed code has expired, so the login cannot succeed.
        yield* TestClock.adjust(Duration.subtract(LOGIN_CODE_LIFETIME, LOGIN_IDLE));
        return [early, yield* driver.submit(ACCOUNT_ID, USER_CODE)] as const;
      }),
    );

    expect(early).toBe(false);
    expect(children[0]!.killed()).toBe(true);
    // The login was killed and forgotten, so no login is held for the account.
    expect(answer).toMatchObject({ _tag: "loginFailed", message: "no login in progress" });
  });

  it("counts the code's lifetime from when it was printed", async () => {
    const { spawn, children } = createMachine();
    const driver = makeLogins(spawn);

    const answer = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.seconds(5));
        yield* Effect.sync(() => printRecordedLogin(children));
        return yield* Fiber.join(starting);
      }),
    );

    // The clock started at the spawn, and the vendor took five seconds to print.
    expect(answer).toMatchObject({ expiresInSeconds: Duration.toSeconds(LOGIN_CODE_LIFETIME) - 5 });
  });

  describe("reporting the end of a device login", () => {
    /** An account whose device login ends last, after the one a test checks. */
    const SENTINEL = "0199e0e7-0000-7000-8000-00000000000b";

    /** The request id of the sentinel's login. */
    const SENTINEL_REQUEST = "0199e0e7-0000-7000-8000-0000000000b1";

    /** Attaches a connection the way a runner's socket does, and returns the queue it reports into. */
    const attachQueue = (driver: ReturnType<typeof makeLogins>) =>
      Effect.gen(function* () {
        const reports = yield* Queue.unbounded<string>();
        yield* driver.attachConnection((frame) => Queue.offer(reports, frame.requestId));
        return reports;
      });

    /**
     * Ends a device login on the sentinel account, waits for its report, and
     * returns every report that came before it. Child exits are handled in
     * the order they happen, so a report caused earlier in the test has
     * arrived by then.
     */
    const listReportsBeforeSentinel = (
      driver: ReturnType<typeof makeLogins>,
      children: ReadonlyArray<Fake>,
      reports: Queue.Queue<string>,
    ) =>
      Effect.gen(function* () {
        yield* startLogin(driver, children, SENTINEL, SENTINEL_REQUEST);
        yield* Effect.sync(() => children.at(-1)!.exit(0));
        const before: Array<string> = [];
        for (;;) {
          const requestId = yield* Queue.take(reports);
          if (requestId === SENTINEL_REQUEST) return before;
          before.push(requestId);
        }
      });

    /**
     * Runs `body` with a connection attached, then the sentinel login, and
     * returns the request ids reported before the sentinel's.
     */
    const collectReports = (
      driver: ReturnType<typeof makeLogins>,
      children: ReadonlyArray<Fake>,
      body: Effect.Effect<void>,
    ): Promise<ReadonlyArray<string>> =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const reports = yield* attachQueue(driver);
            yield* body;
            return yield* listReportsBeforeSentinel(driver, children, reports);
          }),
        ),
      );

    it("reports a device login whose vendor exits on its own", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);

      const reported = await collectReports(
        driver,
        children,
        Effect.gen(function* () {
          yield* startLogin(driver, children);
          // The user typed the code in the browser, so the vendor exits.
          yield* Effect.sync(() => children[0]!.exit(0));
        }),
      );

      expect(reported).toEqual([REQUEST]);
    });

    it("reports a device login whose code expired", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);

      const reported = await collectReports(
        driver,
        children,
        Effect.gen(function* () {
          yield* startLogin(driver, children);
          yield* TestClock.adjust(LOGIN_CODE_LIFETIME);
        }),
      );

      expect(children[0]!.killed()).toBe(true);
      // Reported once: the kill that ends the child must not report it again.
      expect(reported).toEqual([REQUEST]);
    });

    it("does not report a login that was replaced or stopped with the runner", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);

      const reported = await collectReports(
        driver,
        children,
        Effect.gen(function* () {
          yield* startLogin(driver, children);
          // The second login replaces the first, whose end means nothing now.
          const second = yield* Effect.forkChild(
            driver.start(REQUEST, ACCOUNT_ID, codex, CODEX_CONTEXT, "sign-in"),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* Effect.sync(() => {
            for (const line of RECORDED) children[1]?.says(`${line}\n`);
            children[0]!.exit(1);
          });
          yield* Fiber.join(second);
          yield* driver.stopAll;
          yield* Effect.sync(() => children[1]!.exit(1));
        }),
      );

      expect(reported).toEqual([]);
    });

    it("reports a login that replaced another under its own request id", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);
      const replacing = "0199e0e7-0000-7000-8000-0000000000a2";

      const reported = await collectReports(
        driver,
        children,
        Effect.gen(function* () {
          yield* startLogin(driver, children);
          yield* startLogin(driver, children, ACCOUNT_ID, replacing);
          yield* Effect.sync(() => {
            children[0]!.exit(1);
            children[1]!.exit(0);
          });
        }),
      );

      expect(reported).toEqual([replacing]);
    });

    it("does not report a paste login, whose submit already waits for its end", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);

      const reported = await collectReports(
        driver,
        children,
        Effect.gen(function* () {
          const starting = yield* Effect.forkChild(
            driver.start(REQUEST, ACCOUNT_ID, claudeCode, CONTEXT, "sign-in"),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
          yield* Fiber.join(starting);
          yield* Effect.sync(() => children[0]!.exit(0));
        }),
      );

      expect(reported).toEqual([]);
    });

    it("stops reporting once the connection that attached it closes", async () => {
      const { spawn, children } = createMachine();
      const driver = makeLogins(spawn);

      const [whileOpen, afterClose, nextConnection] = await run(
        Effect.gen(function* () {
          const { reports, whileOpen } = yield* Effect.scoped(
            Effect.gen(function* () {
              const reports = yield* attachQueue(driver);
              yield* startLogin(driver, children);
              yield* Effect.sync(() => children[0]!.exit(0));
              return { reports, whileOpen: yield* Queue.take(reports) };
            }),
          );
          // This login ends while no connection is attached.
          yield* startLogin(driver, children);
          yield* Effect.sync(() => children[1]!.exit(0));
          // Started before the next connection attaches, which gives the
          // exit above time to be handled first.
          yield* startLogin(driver, children, SENTINEL, SENTINEL_REQUEST);
          const next = yield* Effect.scoped(
            Effect.gen(function* () {
              const reports = yield* attachQueue(driver);
              yield* Effect.sync(() => children[2]!.exit(0));
              return yield* Queue.take(reports);
            }),
          );
          return [whileOpen, yield* Queue.size(reports), next] as const;
        }),
      );

      expect(whileOpen).toBe(REQUEST);
      // The closed connection received nothing more. The next connection
      // probes every account when it arrives, which makes up for the report
      // nobody could receive.
      expect(afterClose).toBe(0);
      expect(nextConnection).toBe(SENTINEL_REQUEST);
    });
  });
});

describe("the lease of a login on the Harness Home", () => {
  const buildLeasedAdapter = () => {
    const calls: Array<string> = [];
    const adapter: HarnessAdapter = {
      ...claudeCode,
      acquireLoginLease: () => ({
        acquired: true,
        release: () => calls.push("release"),
      }),
    };
    return { adapter, calls };
  };

  /** Starts a login and stops it, advancing the clock by `advance` while the stop waits. */
  const startThenStop = (
    behavior: KillBehavior,
    advance: Duration.Duration,
  ): Promise<{
    readonly calls: ReadonlyArray<string>;
    readonly signals: ReadonlyArray<string | undefined>;
    readonly callsBeforeGrace: ReadonlyArray<string>;
  }> => {
    const { spawn, children } = createMachine(behavior);
    const { adapter, calls } = buildLeasedAdapter();
    const driver = makeLogins(spawn);
    return run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        const stopping = yield* Effect.forkChild(driver.stopAll);
        yield* TestClock.adjust(Duration.zero);
        const callsBeforeGrace = [...calls];
        yield* TestClock.adjust(advance);
        yield* Fiber.join(stopping);
        return { calls: [...calls], signals: children[0]!.signals, callsBeforeGrace };
      }),
    );
  };

  it("ends only after a child that ignores SIGTERM has been killed", async () => {
    const result = await startThenStop({ ignoresTerm: true }, Duration.seconds(3));

    expect(result.signals).toEqual(["SIGTERM", "SIGKILL"]);
    // Nothing was released while the child still ran.
    expect(result.callsBeforeGrace).toEqual([]);
    expect(result.calls).toEqual(["release"]);
  });

  it("still kills the child and releases the lease when the stop is interrupted", async () => {
    const { spawn, children } = createMachine({ ignoresTerm: true });
    const { adapter, calls } = buildLeasedAdapter();
    const driver = makeLogins(spawn);

    const signals = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        const stopping = yield* Effect.forkChild(driver.stopAll);
        yield* TestClock.adjust(Duration.zero);
        yield* Fiber.interrupt(stopping);
        yield* TestClock.adjust(Duration.seconds(3));
        // Shutdown after the interrupted stop finds nothing left to wait for.
        yield* driver.stopAll;
        return children[0]!.signals;
      }),
    );

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(calls).toEqual(["release"]);
  });

  it("makes shutdown during a stop wait for that stop", async () => {
    const { spawn, children } = createMachine({ ignoresTerm: true });
    const { adapter, calls } = buildLeasedAdapter();
    const driver = makeLogins(spawn);

    const result = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        const first = yield* Effect.forkChild(driver.stopAll);
        yield* TestClock.adjust(Duration.zero);
        const second = yield* Effect.forkChild(driver.stopAll);
        yield* TestClock.adjust(Duration.seconds(1));
        const secondDoneEarly = second.pollUnsafe() !== undefined;
        const callsEarly = [...calls];
        yield* TestClock.adjust(Duration.seconds(3));
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        return { secondDoneEarly, callsEarly, signals: children[0]!.signals };
      }),
    );

    expect(result.secondDoneEarly).toBe(false);
    expect(result.callsEarly).toEqual([]);
    expect(result.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(calls).toEqual(["release"]);
  });

  it("releases the lease when the login exits with 0 on its own", async () => {
    const { spawn, children } = createMachine();
    const { adapter, calls } = buildLeasedAdapter();
    const driver = makeLogins(spawn);

    await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\n`));
        yield* Fiber.join(starting);
        yield* Effect.sync(() => children[0]!.exit(0));
        yield* TestClock.adjust(Duration.zero);
      }),
    );

    expect(calls).toEqual(["release"]);
  });
});

describe("an interactive terminal login with onScreen and completeAfterCode", () => {
  it("passes loginVariant, filters URLs by urlPattern, drives menus, and installs before stopping", async () => {
    const { spawn, children } = createMachine();
    let seenVariant: string | undefined;
    let answeredPrompt = false;
    let installed = false;
    const adapter: HarnessAdapter = {
      ...claudeCode,
      login: {
        methods: ["sign-in"],
        build: (_ctx, binary, _method, loginVariant) => {
          seenVariant = loginVariant;
          return {
            command: [binary],
            env: {},
            terminal: { cols: 200, rows: 40 },
            urlPattern: /https:\/\/claude\.ai\/\S+/,
            onScreen: ({ lines, write }) => {
              if (!answeredPrompt && lines.some((l) => l.includes("Pick method"))) {
                answeredPrompt = true;
                write("\r");
              }
            },
            completeAfterCode: Effect.succeed({
              ok: true as const,
              install: () =>
                Effect.sync(() => {
                  installed = true;
                }),
            }),
          };
        },
      },
    };
    const driver = makeLogins(spawn);

    const result = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in", "business"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => {
          children[0]!.says("See https://docs.example.com/help\r\nPick method\r\n");
          children[0]!.says(`${URL_ONE}\r\n`);
        });
        const started = yield* Fiber.join(starting);
        const submitted = yield* driver.submit(ACCOUNT_ID, "auth-code");
        return {
          started,
          submitted,
          stdin: children[0]!.stdin,
          signals: children[0]!.signals,
        };
      }),
    );

    expect(seenVariant).toBe("business");
    expect(installed).toBe(true);
    expect(result.started).toEqual({ _tag: "loginUrl", url: URL_ONE });
    expect(result.submitted).toEqual({ _tag: "loginResult", ok: true });
    expect(result.stdin).toEqual(["\r", "auth-code\r"]);
    expect(result.signals).toEqual(["SIGTERM"]);
  });

  it("fails when the child exits 0 before completeAfterCode saves a token", async () => {
    const { spawn, children } = createMachine();
    let installed = false;
    const adapter: HarnessAdapter = {
      ...claudeCode,
      login: {
        methods: ["sign-in"],
        build: (_ctx, binary) => ({
          command: [binary],
          env: {},
          terminal: { cols: 200, rows: 40 },
          completeAfterCode: Effect.never.pipe(
            Effect.as({
              ok: true as const,
              install: () =>
                Effect.sync(() => {
                  installed = true;
                }),
            }),
          ),
        }),
      },
    };
    const driver = makeLogins(spawn);

    const submitted = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, adapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\r\n`));
        yield* Fiber.join(starting);
        const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "auth-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.exit(0));
        return yield* Fiber.join(submitting);
      }),
    );

    expect(installed).toBe(false);
    expect(submitted).toEqual({
      _tag: "loginResult",
      ok: false,
      message: "the login ended before saving credentials",
    });
  });

  it("fails and stops the child when completeAfterCode returns ok: false, and interrupts completion on refusal", async () => {
    const { spawn, children } = createMachine();
    let installed = false;
    const refusingAdapter: HarnessAdapter = {
      ...claudeCode,
      login: {
        methods: ["sign-in"],
        build: (_ctx, binary) => ({
          command: [binary],
          env: {},
          terminal: { cols: 200, rows: 40 },
          refusal: /No licenses found/,
          completeAfterCode: Effect.never.pipe(
            Effect.as({
              ok: true as const,
              install: () =>
                Effect.sync(() => {
                  installed = true;
                }),
            }),
          ),
        }),
      },
    };
    const failingAdapter: HarnessAdapter = {
      ...claudeCode,
      login: {
        methods: ["sign-in"],
        build: (_ctx, binary) => ({
          command: [binary],
          env: {},
          terminal: { cols: 200, rows: 40 },
          completeAfterCode: Effect.succeed({ ok: false as const, message: "disk full" }),
        }),
      },
    };
    const driver = makeLogins(spawn);

    const refused = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, refusingAdapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says(`${URL_ONE}\r\n`));
        yield* Fiber.join(starting);
        const submitting = yield* Effect.forkChild(driver.submit(ACCOUNT_ID, "auth-code"));
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[0]!.says("No licenses found\r\n"));
        return yield* Fiber.join(submitting);
      }),
    );
    expect(installed).toBe(false);
    expect(refused._tag).toBe("loginFailed");

    const failed = await run(
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(
          driver.start(REQUEST, ACCOUNT_ID, failingAdapter, CONTEXT, "sign-in"),
        );
        yield* TestClock.adjust(Duration.zero);
        yield* Effect.sync(() => children[1]!.says(`${URL_ONE}\r\n`));
        yield* Fiber.join(starting);
        return yield* driver.submit(ACCOUNT_ID, "auth-code");
      }),
    );
    expect(failed).toEqual({ _tag: "loginFailed", message: "disk full" });
    expect(children[1]!.signals).toEqual(["SIGTERM"]);
  });
});
