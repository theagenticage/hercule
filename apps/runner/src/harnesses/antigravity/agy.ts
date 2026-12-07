/**
 * How a process of Google's `agy` is started for one account, and whose login
 * it uses. Every `agy` process of an account (login, version, probe, session)
 * is built here, so that all of them get the same environment and none of
 * them can run as another account.
 */
import { writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { openAcpConnection } from "@hercule/acp";
import type {
  AcpConnection,
  AcpError,
  AcpHandlers,
  NewSessionRequest,
  SessionSettings,
} from "@hercule/acp";
import { ANTIGRAVITY_VERSION, VERSION } from "@hercule/home/version";
import { ResumeTranscriptMissing } from "@hercule/protocol";
import type {
  AccessMode,
  AdapterError,
  AdapterFailed,
  LoginMethod,
  ModelDescriptor,
} from "@hercule/protocol";
import { locateCompiledBinary } from "@hercule/home";
import { quoteShellWord } from "../../credentials";
import { SESSION_MARKS_DIR_VARIABLE } from "../../edit-marks/mark-format";
import { describeError } from "../../report";
import {
  buildAdapterFailed,
  buildHarnessLoginMissing,
  buildHarnessNotInstalled,
  buildStartFailure,
} from "../adapter-error-builders";
import { RecordNotRemoved } from "../../recorded-folders";
import type { HarnessRunnerContext } from "../index";
import type { LoginCommand, LoginCompletion } from "../login";
import { isExecutableNotFound, stopChild } from "../process";
import { keepStderrTail, STDERR_WAIT } from "../stderr-tail";
import type { CheckedFramedChild, Run } from "../process";
import { describeFileFailure, isMissingPath } from "../session-files";
import { truncateFact } from "../text";
import {
  ANTIGRAVITY_NAME,
  APP_DATA_DIR,
  TOKEN_FILE,
  TOKEN_FILE_LIMIT,
  listGuardedHomePaths,
  readLoginFile,
  readRegularFile,
  resetOwnedHomePaths,
  writeLoginFile,
} from "./harness-home";
import { HOOK_RULES_VARIABLE, buildHooksFile, encodeHookRules } from "./pre-tool-hook";
import type { HookRules } from "./pre-tool-hook";

export { ANTIGRAVITY_NAME };

/**
 * What a caller opens `agy` for. A session also says how much the agent may do
 * without asking, and carries the request of its conversation: the request is
 * built before `agy` opens, so that `openSignedInAgy` can check that `agy`
 * takes everything the request uses.
 */
export type AgyPurpose =
  | { readonly kind: "probe" }
  | {
      readonly kind: "session";
      readonly accessMode: Exclude<AccessMode, "auto">;
      readonly request: NewSessionRequest;
    };

/**
 * Returns the shell command that starts the `hercule` binary for the pre-tool
 * hook: `words` with each word quoted, because `agy` runs the hook through a
 * shell. `words` is the running executable, plus the entry script when
 * running from source rather than the compiled binary. A test passes its own
 * words to point `agy` at the verb of another build.
 */
const buildHookLauncher = (
  words: ReadonlyArray<string> = [
    process.execPath,
    ...(locateCompiledBinary() === undefined ? [Bun.main] : []),
  ],
): string => words.map(quoteShellWord).join(" ");

/**
 * Returns the id of the `agy` mode that matches a Hercule Access Mode, or
 * undefined for `full-access`, which `agy` has no mode for: a session in it
 * starts `agy` with `--dangerously-skip-permissions` instead (see
 * `openSignedInAgy`) and keeps the default mode.
 */
export const chooseAgyMode = (accessMode: Exclude<AccessMode, "auto">): string | undefined => {
  switch (accessMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "accept-edits";
    case "full-access":
      return undefined;
  }
};

/** Spawns an `agy` process in the folder `cwd`. */
export type AgySpawn = (
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
) => CheckedFramedChild;

/** What the adapter needs from the machine: how to start `agy`, and how to run a command to its end. */
export interface AgySeam {
  readonly spawn: AgySpawn;
  readonly run: Run;
  /**
   * The words that start the `hercule` binary for the pre-tool hook in the
   * sessions this adapter starts. Absent, the running executable starts it,
   * which is right in the compiled binary. A test that runs from source under
   * vitest sets it to start the real verb.
   */
  readonly hookLauncher?: ReadonlyArray<string>;
}

/** A conversation `agy` opened: its id, the settings it returned for it, and whether Google holds the account. */
export interface OpenedConversation {
  readonly id: string;
  readonly settings: SessionSettings;
  /**
   * Whether a worker log shows that Google holds the account for
   * verification. The call does not fail for it, so that the caller can store
   * the conversation first. The caller decides with `checkAccountUsable`.
   */
  readonly isHeldByGoogle: boolean;
}

/** An open connection to the `agy` process of an account that is signed in. */
export interface SignedInAgy {
  readonly connection: AcpConnection;
  /** The name of the account's plan, such as "Antigravity Starter Quota". Undefined when `agy` gave none. */
  readonly planLabel: string | undefined;
  /**
   * Starts a new conversation with the request of the purpose the process was
   * opened for. Fails with `HarnessLoginMissing` when `agy`
   * says the account is not signed in, with an `AdapterFailed` when the new
   * worker process that serves the conversation does not use this account's
   * own login, and with the `AcpError` of the call for any other failure. It
   * does not fail for an account that cannot be used (see
   * `OpenedConversation.isHeldByGoogle` and `checkAccountUsable`).
   *
   * `onReply`, when given, is called with the id of the new conversation as
   * soon as `agy` replies, in the same step that cannot be interrupted, and
   * before the check of the worker's login. A caller that keeps the id there
   * never loses a conversation to a failed check. When `onReply` fails, so
   * does the call.
   */
  readonly newConversation: (
    onReply?: (id: string) => Effect.Effect<void, AdapterError>,
  ) => Effect.Effect<OpenedConversation, AcpError | AdapterError>;
  /**
   * Resumes the conversation `nativeSessionId`, with the same request as
   * `newConversation`. Fails like `newConversation`, and with
   * `ResumeTranscriptMissing` when `agy` has no such conversation
   * (`isConversationMissing`). `onReply` works as for `newConversation`, with
   * the id of the resumed conversation. A caller that starts reading the
   * conversation's updates there knows that every update before the reply was
   * the resume's replay, and every one after it is not.
   */
  readonly resumeConversation: (
    nativeSessionId: string,
    onReply?: (id: string) => Effect.Effect<void, AdapterError>,
  ) => Effect.Effect<OpenedConversation, AcpError | AdapterError>;
  /**
   * Opens a new conversation that continues from a copy of the conversation
   * `parentId`, with the same request as `newConversation`. The parent stays
   * as it was. Fails like `newConversation`, with `ResumeTranscriptMissing`
   * when `agy` has no such conversation (`isForkParentMissing`), and with an
   * `AdapterFailed` when `agy` does not announce fork. `onReply` works as for
   * `newConversation`, with the id of the new conversation.
   */
  readonly forkConversation: (
    parentId: string,
    onReply?: (id: string) => Effect.Effect<void, AdapterError>,
  ) => Effect.Effect<OpenedConversation, AcpError | AdapterError>;
}

/**
 * The three phrases of a worker's log that Hercule looks for. Each is a
 * dependency on the wording of `agy`, or of Google's reply that `agy` logs,
 * and a release that words it differently breaks the check that reads it. The
 * log also holds the account's email address. Its text never leaves
 * `readWorkerLogSignals`, and nothing of it leaves the runner.
 *
 * A line of the log has a header (level letter, date, time, thread id and
 * `file:line]`) and then the message. The first two phrases must start or
 * be the whole message, so that a line that only mentions them, such as one
 * that echoes a path, does not count.
 *
 * `FILE_STORAGE_MESSAGES` are what a worker writes when it keeps its login in
 * the file of the Harness Home. Each shows that the process uses this
 * account's login and not the machine's keychain, and each is the whole
 * message. `agy` names the first reason it found: 1.5.22 names
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, which `buildAgyEnv` sets, and an `agy`
 * that does not know that variable names `SSH_CONNECTION`.
 */
const FILE_STORAGE_MESSAGES: ReadonlySet<string> = new Set([
  "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
  "Using file-based token storage because SSH session detected",
]);

/**
 * The start of the message a worker writes when `agy` could not reach Google
 * to check an expired login. `agy` answers that case exactly as it answers a
 * missing login, so this line is the only way to tell them apart. The reason
 * follows it on the same line.
 */
const NETWORK_ERROR_MESSAGE_START = "keyringAuth: token validation failed due to network error";

/** The header of a log line, such as `I1125 16:54:06.115838      87 file.go:176] `. */
const LOG_LINE_HEADER = /^[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+ +\d+ \S+:\d+\] /;

/** Returns the message of a log line, or undefined for a line that has no header. */
const readLogMessage = (line: string): string | undefined => {
  const header = LOG_LINE_HEADER.exec(line);
  return header === null ? undefined : line.slice(header[0].length).trimEnd();
};

/**
 * The reason in the 403 reply of Google that a worker logs when Google holds
 * the account until it is verified. Measured on a held account: the key and
 * the value in quotes, as in the JSON of the reply.
 */
const HELD_BY_GOOGLE_PHRASE = /"reason":\s*"VALIDATION_REQUIRED"/;

/**
 * Returns the text of an error that `agy` wrote into the chat itself, or
 * `undefined` when `text` is not such a notice. Takes the text of one
 * `agent_message_chunk`.
 *
 * Dependency on the wording of `agy` 1.5.15: it writes its own errors as one
 * chunk whose whole text is `"\n⚠ " + <text> + "\n"` (the format string
 * `"\n⚠ %s\n"` is in the binary), and then replies `end_turn`. Seen with a
 * cut network (recording `failed-turn-network.jsonl`: "agent executor error:
 * generating and executing: request failed: ...: Service Unavailable") and
 * with a used-up quota ("Individual quota reached. ..."; measured by hand,
 * with no recording, because the quota cannot be used up on purpose).
 *
 * A chunk counts only when it is exactly that format, with no other line
 * break in the text: a text that merely starts with or contains `⚠` is the
 * model's own text. A later `agy` that words its errors differently gives an
 * ordinary message and a turn that ends `completed`.
 */
export const parseAgyErrorNotice = (text: string): string | undefined => {
  if (!text.startsWith("\n⚠ ") || !text.endsWith("\n")) return undefined;
  const notice = text.slice("\n⚠ ".length, -1);
  return notice === "" || notice.includes("\n") ? undefined : notice;
};

/**
 * Matches the two texts recorded for a quota error of the model service:
 * - "Individual quota reached. Please upgrade your subscription to increase
 *   your limits. Resets in 1h22m55s." (a live run on 2026-11-26).
 * - "RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this
 *   model" (research of 2026-11-25, `docs/research/antigravity-harness.md`
 *   section 6.5).
 * A quota error worded another way is not matched, and the turn then fails
 * as an ordinary provider error with the same words.
 */
const QUOTA_ERROR_PATTERN = /quota reached|RESOURCE_EXHAUSTED/i;

/** Returns true when the text of an error of `agy` is one of the recorded quota errors. */
export const isQuotaError = (text: string): boolean => QUOTA_ERROR_PATTERN.test(text);

/** The most bytes of one worker log that are read. A line that comes later is not found. */
const LOG_LIMIT = 1024 * 1024;

/** The name of the front process's own log. `agy` writes each worker's log to `<LOG_NAME>.<pid>`. */
const LOG_NAME = "agy.log";

/** The start of the name of a log folder, directly in the Harness Home. */
const LOG_FOLDER_PREFIX = "hercule-log-";

/** The file in a session process's log folder that holds the session's own conversation id, for the pre-tool hook. */
const CONVERSATION_ID_FILE = "conversation-id";

/**
 * Returns the environment of an `agy` process of this account: the context's
 * environment without the variables `agy` reads settings and credentials from,
 * and with the three variables below.
 *
 * - The variables starting with `GEMINI_`, `GOOGLE_` and `AGY_` are removed,
 *   because `agy` can sign in with an API key or with the machine's
 *   application default credentials, and nothing of the runner's own may
 *   stand in for the account's login.
 * - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` makes `agy` keep its login in a file
 *   of the Harness Home, which is what separates accounts on one machine.
 *   Without it `agy` uses one keychain entry for the whole machine. From
 *   1.5.16 `SSH_CONNECTION` alone no longer does this on macOS: `agy` then
 *   uses an unlocked login keychain. `true` and `1` both work on 1.5.22.
 * - `SSH_CONNECTION` makes `agy` open no browser at sign-in and print the
 *   link instead. It also keeps the login in the file for an `agy` older
 *   than the variable above.
 * - `AGY_CLI_DISABLE_AUTO_UPDATE` must be exactly `true`. The value `1` has no
 *   effect, and `agy` then replaces its own binary in the background.
 *
 * - `SESSION_MARKS_DIR_VARIABLE` is `sessionMarksDir` when one is given, which
 *   only a session with an edit watch has. The hook in the Harness Home reads
 *   it, and only the `agy` process of that session sees it.
 * - `HOOK_RULES_VARIABLE` is `hookRules` when one is given: what the pre-tool
 *   hook denies in this session. Only the `agy` process of that session sees
 *   it. A process without it gets the hook that denies every edit and search,
 *   because the hook reads a missing value as a setup that is wrong. Only the
 *   sign-in and `agy --version` give none, and they run no tools.
 *
 * `TMPDIR` stays the runner's own, as it is for every other harness, in a
 * session too. `HOME` stays: `agy` writes nothing below it when it is given
 * `--gemini-dir` and `--log-file`.
 */
export const buildAgyEnv = (
  ctx: HarnessRunnerContext,
  sessionMarksDir?: string,
  hookRules?: HookRules,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(ctx.env)) {
    if (!/^(GEMINI_|GOOGLE_|AGY_)/.test(name)) env[name] = value;
  }
  env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "true";
  env["SSH_CONNECTION"] = "127.0.0.1 0 127.0.0.1 0";
  env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true";
  if (sessionMarksDir !== undefined) env[SESSION_MARKS_DIR_VARIABLE] = sessionMarksDir;
  if (hookRules !== undefined) env[HOOK_RULES_VARIABLE] = encodeHookRules(hookRules);
  return env;
};

/**
 * Returns the environment for an `agy` command that takes no `--gemini-dir`
 * (such as `agy usage` or the interactive Business sign-in): `buildAgyEnv`
 * with `HOME` pointed at `home` and all `XDG_*` variables removed, because on
 * Linux `XDG_CONFIG_HOME` / `XDG_DATA_HOME` would redirect `agy` outside that
 * private `HOME`.
 */
export const buildIsolatedHomeEnv = (
  ctx: HarnessRunnerContext,
  home: string,
): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    Object.entries(buildAgyEnv(ctx)).filter(([name]) => !name.startsWith("XDG_")),
  ),
  HOME: home,
});
/**
 * Returns the flags that tie an `agy` process to one account and one log:
 * where `agy` keeps everything, the folder in it, and the log file. Without
 * `--log-file` `agy` keeps its log in the Harness Home for good, with the
 * account's email address in it.
 */
const buildAccountFlags = (home: string, logFolder: string): ReadonlyArray<string> => [
  "--gemini-dir",
  home,
  "--app-data-dir",
  APP_DATA_DIR,
  "--log-file",
  join(logFolder, LOG_NAME),
];

/**
 * Makes an empty folder for the log of a session or probe process, like the
 * login command's, in the Harness Home: readable by the runner's user only
 * (mode 0700), and removed with everything in it when the scope closes. A
 * folder that cannot be removed is reported as a folder problem
 * (`RecordedFolders.remove`). Fails with an `AdapterFailed` when the folder
 * cannot be made. The runner records the folder, so a runner that
 * crashes removes it at its next start.
 */
const makeSessionLogFolder = (
  ctx: HarnessRunnerContext,
): Effect.Effect<string, AdapterFailed, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => ctx.recordedFolders.make(ctx.home, LOG_FOLDER_PREFIX),
      catch: (error) =>
        buildAdapterFailed(
          `Could not make a log folder for ${ANTIGRAVITY_NAME} on this runner: ${describeFileFailure(error)}`,
        ),
    }),
    // A folder that cannot be removed is reported to the runner's
    // `FolderProblems` by `remove`, which logs it. Its record stays, so the
    // runner tries again when it starts. A record that cannot be removed is
    // not a folder problem, so it is logged here.
    (folder) =>
      Effect.try(() => ctx.recordedFolders.remove(folder)).pipe(
        Effect.catch((error) =>
          error.cause instanceof RecordNotRemoved
            ? Effect.logWarning(`${ANTIGRAVITY_NAME}: ${error.cause.message}`)
            : Effect.void,
        ),
      ),
  );

/** The harness-declared `loginVariant` for Google Workspace / Gemini Enterprise sign-in. */
const BUSINESS_LOGIN_VARIANT = "business";

/** Terminal size for the interactive `agy` Business sign-in: wide enough that the OAuth URL never wraps. */
const BUSINESS_LOGIN_TERMINAL = { cols: 1000, rows: 40 } as const;

/** How often `waitForBusinessToken` checks whether `agy` has saved the completed Business token. */
const BUSINESS_TOKEN_POLL_INTERVAL = Duration.millis(150);

/** Matches only Google's OAuth authorization URL so earlier menu links cannot be captured. */
const GOOGLE_OAUTH_URL = /https:\/\/accounts\.google\.com\/\S+/;

/** Matches TUI error lines that end a Business sign-in after the authorization code is pasted. */
const BUSINESS_LOGIN_REFUSAL =
  /Authentication failed|couldn't complete sign-in|Sign-in timed out|No licenses found|couldn't fetch Gemini Enterprise licenses|failed to select Gemini Enterprise license/i;

const CompletedBusinessToken = Schema.fromJsonString(
  Schema.Struct({
    auth_method: Schema.Literal("gcp"),
    user_tier: Schema.NonEmptyString,
  }),
);
const decodeCompletedBusinessToken = Schema.decodeUnknownOption(CompletedBusinessToken);

/**
 * Reads `path` once and returns its raw text when it holds a completed
 * Business token (`auth_method === "gcp"` and non-empty `user_tier`),
 * `undefined` when the file is missing or not yet complete, or a user-facing
 * failure message on a permanent file error (such as a symlink or permission
 * error).
 */
const readCompletedBusinessToken = async (
  path: string,
): Promise<
  | { readonly kind: "pending" }
  | { readonly kind: "ready"; readonly content: string }
  | { readonly kind: "error"; readonly message: string }
> => {
  try {
    const { text, isTruncated } = await readRegularFile(path, TOKEN_FILE_LIMIT);
    if (isTruncated) {
      return {
        kind: "error",
        message: `Could not read the ${ANTIGRAVITY_NAME} sign-in on this runner: ${TOKEN_FILE} exceeded ${String(TOKEN_FILE_LIMIT)} bytes.`,
      };
    }
    return Option.isSome(decodeCompletedBusinessToken(text))
      ? { kind: "ready", content: text }
      : { kind: "pending" };
  } catch (error) {
    if (isMissingPath(error)) return { kind: "pending" };
    return {
      kind: "error",
      message: `Could not read the ${ANTIGRAVITY_NAME} sign-in on this runner: ${describeFileFailure(error)}`,
    };
  }
};

/**
 * Polls `sourcePath` until `agy` writes a completed Business token, returning
 * an install callback that writes those exact validated bytes into `home`
 * while the Harness Home lease is still held. Interrupted cleanly if another
 * outcome wins the login race.
 */
const waitForBusinessToken = (
  home: string,
  sourcePath: string,
  stageDir: string,
): Effect.Effect<LoginCompletion> =>
  Effect.gen(function* () {
    for (;;) {
      const state = yield* Effect.promise(() => readCompletedBusinessToken(sourcePath));
      if (state.kind === "ready") {
        const content = state.content;
        return {
          ok: true as const,
          install: () =>
            Effect.tryPromise({
              try: () => writeLoginFile(home, content, stageDir),
              catch: (error) =>
                `Could not save the ${ANTIGRAVITY_NAME} sign-in on this runner: ${describeFileFailure(error)}`,
            }),
        };
      }
      if (state.kind === "error") {
        return { ok: false as const, message: state.message };
      }
      yield* Effect.sleep(BUSINESS_TOKEN_POLL_INTERVAL);
    }
  });

/**
 * One ordered step in the interactive `agy` 1.5.22 Business sign-in TUI.
 * `TerminalScreen.readLines()` holds the screen history, so steps advance
 * strictly in order and match explicit highlighted selections (`>` / `›` / `❯`).
 */
interface BusinessLoginStep {
  readonly match: (lines: ReadonlyArray<string>) => boolean;
  readonly keys: string;
}

/** Matches a highlighted menu row in `agy`'s TUI (such as `> 2. Use a Google Cloud project`). */
const HIGHLIGHT = "[>›❯]";
const HIGHLIGHTED_GCP_PROJECT = new RegExp(`${HIGHLIGHT}\\s*2\\.\\s*Use a Google Cloud project`);
const HIGHLIGHTED_CONTINUE_GCP = new RegExp(`${HIGHLIGHT}\\s*1\\.\\s*Continue with Google Cloud`);
const HIGHLIGHTED_SUBSCRIPTION_BILLING = new RegExp(`${HIGHLIGHT}.*subscription`, "i");
const HIGHLIGHTED_FIRST_SUBSCRIPTION = new RegExp(`${HIGHLIGHT}\\s*1\\.`);
const SECOND_SUBSCRIPTION_OPTION = /^\s*(?:[>›❯]\s*)?2\.\s+\S/;

/**
 * Returns the lines that appear after the last `heading` in the terminal
 * history, so earlier menus in `TerminalScreen.readLines()` cannot match a
 * later step.
 */
const linesAfterLastHeading = (
  lines: ReadonlyArray<string>,
  heading: string,
): ReadonlyArray<string> => {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]!.includes(heading)) return lines.slice(index + 1);
  }
  return [];
};

const BUSINESS_LOGIN_STEPS: ReadonlyArray<BusinessLoginStep> = [
  {
    match: (lines) =>
      lines.some((line) => line.includes("Use a Google Cloud project")) &&
      !lines.some((line) => HIGHLIGHTED_GCP_PROJECT.test(line)),
    keys: "\x1b[B",
  },
  {
    match: (lines) => lines.some((line) => HIGHLIGHTED_GCP_PROJECT.test(line)),
    keys: "\r",
  },
  {
    match: (lines) =>
      linesAfterLastHeading(lines, "Google Cloud sign-in method").some((line) =>
        HIGHLIGHTED_CONTINUE_GCP.test(line),
      ),
    keys: "\r",
  },
  {
    match: (lines) =>
      linesAfterLastHeading(lines, "Select billing model").some((line) =>
        HIGHLIGHTED_SUBSCRIPTION_BILLING.test(line),
      ),
    keys: "\r",
  },
  {
    match: (lines) =>
      linesAfterLastHeading(lines, "Select subscription").some((line) =>
        HIGHLIGHTED_FIRST_SUBSCRIPTION.test(line),
      ),
    keys: "\r",
  },
];

/**
 * Builds the interactive TUI command that signs a Google Workspace / Gemini
 * Enterprise account in (tested with `agy` 1.5.22). `agy acp --login` only
 * supports personal consumer OAuth, so Business sign-in runs top-level `agy`
 * in a pseudo-terminal with a private `HOME`, navigates the Google Cloud
 * sign-in and license menus, and installs the saved `antigravity-oauth-token`
 * into the account's Harness Home.
 */
const buildBusinessLoginCommand = (ctx: HarnessRunnerContext, binary: string): LoginCommand => {
  const scratchFolder = ctx.recordedFolders.make(ctx.home, LOG_FOLDER_PREFIX);
  const sourceTokenPath = join(scratchFolder, ".gemini", "antigravity-cli", TOKEN_FILE);
  const env: Record<string, string | undefined> = {
    ...buildIsolatedHomeEnv(ctx, scratchFolder),
    TERM: "xterm-256color",
  };
  let stepIndex = 0;

  return {
    command: [binary, "--log-file", join(scratchFolder, LOG_NAME)],
    env,
    terminal: BUSINESS_LOGIN_TERMINAL,
    urlPattern: GOOGLE_OAUTH_URL,
    refusal: BUSINESS_LOGIN_REFUSAL,
    scratchFolder,
    removeScratchFolder: () => ctx.recordedFolders.remove(scratchFolder),
    onScreen: ({ lines, write, fail }) => {
      const subscriptionLines = linesAfterLastHeading(lines, "Select subscription");
      if (subscriptionLines.some((line) => SECOND_SUBSCRIPTION_OPTION.test(line))) {
        fail(
          "This Google account has multiple Gemini Enterprise subscriptions, so Hercule cannot pick one automatically.",
        );
        return;
      }
      // If step 0 is already skipped because item 2 came up highlighted, advance directly to step 1.
      if (stepIndex === 0 && lines.some((line) => HIGHLIGHTED_GCP_PROJECT.test(line))) {
        stepIndex = 1;
      }
      const step = BUSINESS_LOGIN_STEPS[stepIndex];
      if (step !== undefined && step.match(lines)) {
        stepIndex += 1;
        write(step.keys);
      }
    },
    completeAfterCode: waitForBusinessToken(ctx.home, sourceTokenPath, scratchFolder),
  };
};

/**
 * Builds the command that signs the account in.
 *
 * - For the default sign-in flow (`loginVariant` absent), `agy acp --login`
 *   prints a link, reads one code from stdin and exits: with 0 when it signed
 *   in, with a non-zero code when the code was refused. The exit alone decides
 *   (`endsAtExit`).
 * - For `loginVariant: "business"`, top-level `agy` runs in a pseudo-terminal
 *   (`buildBusinessLoginCommand`).
 *
 * Both commands keep their logs and scratch files in a folder of their own in
 * the Harness Home, which is the command's `scratchFolder`. The runner records
 * the folder, so a runner that crashes during the sign-in removes it at its
 * next start. The caller must start the command, which removes the folder when
 * the login ends. Throws when the folder cannot be made.
 */
export const buildLoginCommand = (
  ctx: HarnessRunnerContext,
  binary: string,
  _method: LoginMethod,
  loginVariant?: string,
): LoginCommand => {
  if (loginVariant === BUSINESS_LOGIN_VARIANT) {
    return buildBusinessLoginCommand(ctx, binary);
  }
  const logFolder = ctx.recordedFolders.make(ctx.home, LOG_FOLDER_PREFIX);
  return {
    command: [binary, "acp", "--login", ...buildAccountFlags(ctx.home, logFolder)],
    env: buildAgyEnv(ctx),
    endsAtExit: true,
    scratchFolder: logFolder,
    removeScratchFolder: () => ctx.recordedFolders.remove(logFolder),
  };
};

/**
 * Returns the version `agy --version` prints, or null when the command fails
 * or prints nothing. Never fails: a missing binary is an ordinary state. The
 * version needs no login, so an account that is not signed in reports it too.
 */
export const readAgyVersion = (
  run: Run,
  ctx: HarnessRunnerContext,
  binary: string,
): Effect.Effect<string | null> =>
  Effect.map(run([binary, "--version"], buildAgyEnv(ctx)), (ran) => {
    if (ran.code !== 0) return null;
    const version = truncateFact(ran.stdout.trim());
    return version === "" ? null : version;
  });

/**
 * Checks whether `session/new` or `session/resume` was refused because the
 * account is not signed in: the error -32000, "Authentication required".
 */
const isSignInRequired = (error: AcpError): boolean =>
  error.reason === "refused" &&
  error.code === -32000 &&
  (error.harnessMessage ?? "").includes("Authentication required");

/**
 * Checks whether `session/resume` was refused because `agy` has no such
 * conversation, for example because its files are gone: the error -32603 with
 * text that starts "Failed to read session" (measured on a real `agy`). This
 * is a dependency on the wording of `agy`.
 */
const isConversationMissing = (error: AcpError): boolean =>
  error.reason === "refused" &&
  error.code === -32603 &&
  (error.harnessMessage ?? "").includes("Failed to read session");

/**
 * Checks whether `session/fork` was refused because `agy` has no such
 * conversation: the error -32002 with text that starts "Session not found"
 * (measured on `agy` 1.5.25). This is a dependency on the wording of `agy`.
 */
const isForkParentMissing = (error: AcpError): boolean =>
  error.reason === "refused" &&
  error.code === -32002 &&
  (error.harnessMessage ?? "").includes("Session not found");

/**
 * Messages for an account that lists models but has no plan. Google holds an
 * account for verification when its reply says so (`HELD_BY_GOOGLE_PHRASE`).
 * Then `authenticate` gives no plan, `agy` lists the free models, and every
 * prompt answers "Verification Required". With no plan and no such reply, the
 * cause is not known, so the message names what the user can check.
 */
const HELD_BY_GOOGLE_MESSAGE = `Google is holding this account until it is verified ("Verify your account to continue."), so ${ANTIGRAVITY_NAME} cannot use it. Sign in to this Google account in a browser and follow Google's steps; Google explains them at https://support.google.com/accounts?p=al_alert. The sign-in in Hercule is fine and need not be repeated.`;
const NO_PLAN_MESSAGE = `${ANTIGRAVITY_NAME} reported no plan for this account, so it cannot be used. Check this runner's network, then sign in to this Google account in a browser to see whether Google asks for anything.`;

/**
 * Checks that the account that opened a conversation can be used, from the
 * plan `authenticate` gave, the model catalog built from the settings of
 * `session/new` or `session/resume`, and whether Google holds the account
 * (`OpenedConversation.isHeldByGoogle`). Returns the plan name when it can,
 * and the failure that says why when it cannot. The cases look alike from
 * outside, and the user must do something different in each:
 *
 * - No model is listed: `agy` could not reach Google, or Google refused the
 *   login. With a token that has not expired yet, `agy` answers `authenticate`
 *   without asking Google, so the sign-in looks fine.
 * - No plan, and Google holds the account (`HELD_BY_GOOGLE_MESSAGE`).
 *   Signing in again does not help.
 * - No plan, and no sign that Google holds it (`NO_PLAN_MESSAGE`).
 */
export const checkAccountUsable = (
  planLabel: string | undefined,
  models: ReadonlyArray<ModelDescriptor>,
  isHeldByGoogle: boolean,
): Result.Result<string, AdapterFailed> => {
  if (models.length === 0) {
    return Result.fail(
      buildAdapterFailed(
        `${ANTIGRAVITY_NAME} listed no models for this account. The runner may be offline, or Google may have refused the sign-in.`,
      ),
    );
  }
  if (planLabel === undefined) {
    return Result.fail(
      buildAdapterFailed(isHeldByGoogle ? HELD_BY_GOOGLE_MESSAGE : NO_PLAN_MESSAGE),
    );
  }
  return Result.succeed(planLabel);
};

const decodePlan = Schema.decodeUnknownOption(
  Schema.Struct({
    antigravity: Schema.Struct({ tier: Schema.Struct({ name: Schema.String }) }),
  }),
);

/**
 * Returns the plan name in the `_meta` of an `authenticate` reply. Returns
 * undefined when the reply has no plan, has it in another shape, or names it
 * with an empty text.
 */
const readPlanLabel = (meta: unknown): string | undefined => {
  const plan = decodePlan(meta);
  if (Option.isNone(plan)) return undefined;
  const label = truncateFact(plan.value.antigravity.tier.name.trim());
  return label === "" ? undefined : label;
};

const decodeSystemPromptCapability = Schema.decodeUnknownOption(
  Schema.Struct({
    antigravity: Schema.Struct({ systemPrompt: Schema.Struct({ append: Schema.Literal(true) }) }),
  }),
);

/**
 * Checks that the `_meta` of the reply to `initialize` says `agy` takes a
 * system prompt that is added to its own (`antigravity.systemPrompt.append` is
 * true). Anything else, including no `_meta`, is no.
 */
const acceptsAddedSystemPrompt = (meta: unknown): boolean =>
  Option.isSome(decodeSystemPromptCapability(meta));

/** What the worker logs of one `agy` process show. See `readWorkerLogSignals`. */
interface WorkerLogSignals {
  /** The file names of the worker logs, such as `agy.log.4000`. A worker is new when its name is not in an earlier read. */
  readonly workers: ReadonlyArray<string>;
  /** Whether every worker log holds the file-storage line. True when there are no worker logs. */
  readonly allUseOwnLogin: boolean;
  /** Whether a worker log holds the network error line. */
  readonly hasNetworkError: boolean;
  /** Whether a worker log holds Google's reason for holding the account. */
  readonly isHeldByGoogle: boolean;
}

/**
 * Reads the log of every worker process of the `agy` that logs in `folder`
 * (at most 1 MiB of each) and returns only what the logs show: which workers
 * there are, and the three phrases. `agy` starts one worker per session. The
 * front process's own log, `agy.log`, is not a worker's. Fails with an
 * `AdapterFailed` when the folder or a log cannot be read, or a log is not a
 * regular file.
 *
 * A line after the first 1 MiB of a log is not found. See `readRegularFile`
 * for how a log is opened.
 */
const readWorkerLogSignals = (folder: string): Effect.Effect<WorkerLogSignals, AdapterFailed> =>
  Effect.tryPromise({
    try: async () => {
      const prefix = `${LOG_NAME}.`;
      const workers = (await readdir(folder))
        .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
        .sort();
      let allUseOwnLogin = true;
      let hasNetworkError = false;
      let isHeldByGoogle = false;
      for (const name of workers) {
        const { text } = await readRegularFile(join(folder, name), LOG_LIMIT);
        const lines = text.split("\n");
        const messages = lines.map(readLogMessage);
        if (
          !messages.some((message) => message !== undefined && FILE_STORAGE_MESSAGES.has(message))
        )
          allUseOwnLogin = false;
        if (messages.some((message) => message?.startsWith(NETWORK_ERROR_MESSAGE_START))) {
          hasNetworkError = true;
        }
        if (lines.some((line) => HELD_BY_GOOGLE_PHRASE.test(line))) isHeldByGoogle = true;
      }
      return { workers, allUseOwnLogin, hasNetworkError, isHeldByGoogle };
    },
    catch: (error) =>
      buildAdapterFailed(
        `Could not read the log of ${ANTIGRAVITY_NAME} on this runner: ${describeFileFailure(error)}`,
      ),
  });

/** The ACP `authenticate` method id `agy` expects for each stored `auth_method`. */
type AgyAuthMethodId = "oauth-personal" | "oauth-business";

/** Returns the ACP `authenticate` method id that matches a token file's `auth_method`. */
const chooseAuthMethodId = (authMethod: string | undefined): AgyAuthMethodId =>
  authMethod === "gcp" ? "oauth-business" : "oauth-personal";

/**
 * Checks whether an `authenticate` refusal means `agy` found no usable login
 * (missing token, refused token, or expired token with no network).
 *
 * - `oauth-personal` answers -32603 naming `agy acp --login`.
 * - `oauth-business` answers -32603 naming `No browser is available here`,
 *   because `agy acp --login` does not cover business accounts.
 */
const isAuthLoginRefused = (error: AcpError, methodId: AgyAuthMethodId): boolean =>
  error.reason === "refused" &&
  error.code === -32603 &&
  ((error.harnessMessage ?? "").includes("agy acp --login") ||
    (methodId === "oauth-business" &&
      (error.harnessMessage ?? "").includes("No browser is available here")));

/**
 * Sends `authenticate` with `methodId` and returns the reply. Fails with the
 * error `failOpening` builds for any failure, except a missing/refused-login
 * refusal (`isAuthLoginRefused`), which `agy` also returns for an expired
 * login with no network. The worker logs in `folder` tell them apart (see
 * `readWorkerLogSignals`):
 *
 * - A log with the network error: an `AdapterFailed` asking the user to check
 *   the network.
 * - No worker log at all: an `AdapterFailed` that says the reason is unknown,
 *   because with no log nothing separates the cases, and "not signed in" would
 *   send the user to a sign-in they may not need.
 * - Otherwise `HarnessLoginMissing`.
 */
const authenticateAccount = (
  connection: AcpConnection,
  methodId: AgyAuthMethodId,
  folder: string,
  failOpening: (error: AcpError) => Effect.Effect<never, AdapterError>,
) =>
  connection.authenticate(methodId).pipe(
    Effect.catch((error) =>
      isAuthLoginRefused(error, methodId)
        ? Effect.flatMap(readWorkerLogSignals(folder), (signals) => {
            if (signals.workers.length === 0) {
              return Effect.fail(
                buildAdapterFailed(
                  `Could not tell why ${ANTIGRAVITY_NAME} refused the sign-in of this account. Sign in again on this runner. If this keeps happening, check the runner's log.`,
                ),
              );
            }
            return Effect.fail(
              signals.hasNetworkError
                ? buildAdapterFailed(
                    `${ANTIGRAVITY_NAME} could not reach Google to check the sign-in of this account. Check the network of this runner.`,
                  )
                : buildHarnessLoginMissing(ANTIGRAVITY_NAME),
            );
          })
        : failOpening(error),
    ),
  );

/**
 * Starts the `agy` process of an account and signs it in over ACP. Returns the
 * open connection, the account's plan name and the two ways to open a
 * conversation (`SignedInAgy`). `options.purpose` says what the process is for,
 * so that the caller never passes a flag of `agy` itself:
 *
 * - A session in `full-access` starts `agy` with `--dangerously-skip-permissions`.
 *   No other Access Mode does.
 * - A session needs `agy` to take the system prompt as an addition to its own
 *   (`antigravity.systemPrompt.append` in the reply to `initialize`). That is
 *   checked before `authenticate`, so a build of `agy` without it fails with
 *   the same message whether or not the account is signed in. A probe sends
 *   no system prompt and does not check it.
 * - A session whose request names additional directories needs `agy` to take
 *   them. This check comes right after the one above. The request is the one
 *   `newConversation` and `resumeConversation` send, so the check is always
 *   about what is sent. A probe's request has only the working folder and no
 *   MCP servers.
 *
 * Fails with:
 *
 * - `HarnessLoginMissing` when the Harness Home has no login file (nothing is
 *   spawned), or when `agy` says there is no usable login, or Google refused
 *   the one there is.
 * - `HarnessNotInstalled` when the binary does not exist, and `AdapterFailed`
 *   when the Harness Home's login file is not a regular file, when `agy`
 *   cannot be run, cannot be reached over ACP, or cannot reach Google to check
 *   the login, when the reason for a refused sign-in cannot be told, when its
 *   answer is not one of these, and when the process does not use this
 *   account's own login, or (for a session) when `agy` does not report that
 *   it takes an added system prompt, or (for a session whose request has
 *   additional directories) that it takes additional directories.
 *
 * The process runs in `options.cwd`, with its own log in a private folder of
 * the Harness Home. When the scope closes, the connection is closed first, then
 * the process is stopped and awaited, and then its log folder is removed. A
 * failure leaves what was started in place until the scope closes, so the
 * caller runs this in a scope that closes on failure.
 *
 * `agy` answers an `authenticate` it refuses with the same words whether there
 * is no login, Google refused it, or the machine is offline while the access
 * token has expired. Only the process's log tells the last case apart.
 *
 * Without `--process-per-session` `agy` would serve every conversation from
 * one worker, so each worker is checked as it starts: `authenticate`,
 * `session/new` and `session/resume` each start one, and the call that started
 * it is accepted only when its worker log is new and every worker log shows
 * the account's own login. The log of the worker that `authenticate` started
 * alone is not proof for a worker that came later.
 */
export const openSignedInAgy = (
  spawn: AgySpawn,
  ctx: HarnessRunnerContext,
  binary: string,
  options: {
    readonly cwd: string;
    readonly handlers: AcpHandlers;
    readonly purpose: AgyPurpose;
    /** The words that start the `hercule` binary for the pre-tool hook. Defaults to the running executable. */
    readonly hookLauncher?: ReadonlyArray<string>;
  },
): Effect.Effect<SignedInAgy, AdapterError, Scope.Scope> =>
  Effect.gen(function* () {
    const login = yield* readLoginFile(ctx.home);
    if (login === undefined) return yield* Effect.fail(buildHarnessLoginMissing(ANTIGRAVITY_NAME));
    const authMethodId = chooseAuthMethodId(login.authMethod);

    // What `agy` is asked in every conversation of this process.
    const request: NewSessionRequest =
      options.purpose.kind === "session"
        ? options.purpose.request
        : { cwd: options.cwd, mcpServers: [] };

    // A probe resets them too, so no `agy` process ever starts on a home that
    // holds a file that would loosen it.
    yield* resetOwnedHomePaths(ctx.home, buildHooksFile(buildHookLauncher(options.hookLauncher)));

    const folder = yield* makeSessionLogFolder(ctx);
    const command = [
      binary,
      "acp",
      "--process-per-session",
      ...(options.purpose.kind === "session" && options.purpose.accessMode === "full-access"
        ? ["--dangerously-skip-permissions"]
        : []),
      ...buildAccountFlags(ctx.home, folder),
    ];
    // The log folder is private to this process and ends with it. The system's
    // temporary folder is writable by the agent, and the marks folder is read
    // by the edit watch, which takes every file in it for a mark.
    const conversationIdFile = join(folder, CONVERSATION_ID_FILE);
    const env = buildAgyEnv(
      ctx,
      options.purpose.kind === "session" ? ctx.editMarks?.sessionMarksDir : undefined,
      {
        // A probe runs no tools, so it gets the strictest rules.
        accessMode:
          options.purpose.kind === "session" ? options.purpose.accessMode : "approval-required",
        // Every additional directory is a folder Hercule gives the agent to read, never to change.
        readOnlyFolders: (request.additionalDirectories ?? []).map((folder) => resolve(folder)),
        // The file of the conversation id sits in the process's own log folder, and the agent may not change it.
        harnessHomePaths: [...listGuardedHomePaths(ctx.home), conversationIdFile],
        conversationIdFile,
      },
    );
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () => spawn(command, env, options.cwd),
        catch: (error) =>
          isExecutableNotFound(error, { binary, cwd: options.cwd })
            ? buildHarnessNotInstalled(ANTIGRAVITY_NAME)
            : buildStartFailure(ANTIGRAVITY_NAME, describeError(error)),
      }),
      (spawned) => stopChild(spawned),
    );
    const stderr = keepStderrTail(child.stderr, (line) => truncateFact(line.trim()));

    // Covers the failures of opening the connection and of `authenticate`, the
    // two calls made while the process may still be starting up. A connection
    // that closed then means the process died, and its last words on stderr
    // are the best reason there is. Later calls report their own errors.
    const failOpening = (error: AcpError): Effect.Effect<never, AdapterError> =>
      Effect.gen(function* () {
        if (error.reason === "closed") {
          yield* Effect.timeoutOption(
            Effect.promise(() => stderr.ended),
            STDERR_WAIT,
          );
        }
        const lastLines = stderr.lastLines().join(" ");
        return yield* Effect.fail(
          buildStartFailure(
            ANTIGRAVITY_NAME,
            error.reason === "closed" && lastLines !== ""
              ? `${error.message} Its last output on stderr was: ${lastLines}`
              : error.message,
          ),
        );
      });

    const connection = yield* openAcpConnection({
      pipes: child,
      clientVersion: VERSION,
      handlers: options.handlers,
    }).pipe(Effect.catch(failOpening));

    if (options.purpose.kind === "session" && !acceptsAddedSystemPrompt(connection.harness.meta)) {
      return yield* Effect.fail(
        buildAdapterFailed(
          `${ANTIGRAVITY_NAME} did not confirm that it takes the instructions of a Hercule session, so Hercule does not start a session with it. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`,
        ),
      );
    }

    // One check per optional field of the request that `agy` must announce
    // support for.
    if (
      options.purpose.kind === "session" &&
      request.additionalDirectories !== undefined &&
      !connection.harness.acceptsAdditionalDirectories
    ) {
      return yield* Effect.fail(
        buildAdapterFailed(
          `${ANTIGRAVITY_NAME} did not confirm that it takes a session's skills folder (\`additionalDirectories\`), so Hercule does not start a session with it. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`,
        ),
      );
    }

    if (
      options.purpose.kind === "session" &&
      request.mcpServers.length > 0 &&
      !connection.harness.acceptsHttpMcpServers
    ) {
      return yield* Effect.fail(
        buildAdapterFailed(
          `${ANTIGRAVITY_NAME} did not confirm that it takes MCP servers over HTTP, so Hercule does not start a session with it. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`,
        ),
      );
    }

    const reply = yield* authenticateAccount(connection, authMethodId, folder, failOpening);

    /**
     * Requires that a worker started after `workersBefore` was read uses the
     * account's own login, and that every worker does. Fails with an
     * `AdapterFailed` otherwise. Returns whether Google holds the account.
     */
    const requireFreshOwnLogin = (workersBefore: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const signals = yield* readWorkerLogSignals(folder);
        const hasNewWorker = signals.workers.some((name) => !workersBefore.has(name));
        if (!hasNewWorker || !signals.allUseOwnLogin) {
          return yield* Effect.fail(
            buildAdapterFailed(
              `${ANTIGRAVITY_NAME} did not confirm that it uses this account's own login, so Hercule does not use it. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`,
            ),
          );
        }
        return signals.isHeldByGoogle;
      });
    yield* requireFreshOwnLogin(new Set());

    /**
     * Runs the call that opens a conversation, and requires proof for the
     * worker it started: a worker log that was not there before the call. The
     * logs are read before each call, not after the last success, because a
     * refused call leaves a worker log too (measured on `agy` 1.5.15: a
     * refused `session/resume` starts a worker, and its log shows file
     * storage). Without that, the log of a refused call would pass for the
     * worker of the next one. `afterReply` runs when the call has answered, in
     * the same step that cannot be interrupted, before the check. Returns the
     * call's reply with whether Google holds the account.
     */
    const openConversation = <A>(
      call: Effect.Effect<A, AcpError>,
      afterReply: (reply: A) => Effect.Effect<void, AdapterError>,
    ): Effect.Effect<readonly [A, boolean], AcpError | AdapterError> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const workersBefore = new Set((yield* restore(readWorkerLogSignals(folder))).workers);
          const answer = yield* restore(call).pipe(
            Effect.catch((error) =>
              Effect.fail(
                isSignInRequired(error) ? buildHarnessLoginMissing(ANTIGRAVITY_NAME) : error,
              ),
            ),
          );
          yield* afterReply(answer);
          const isHeldByGoogle = yield* restore(requireFreshOwnLogin(workersBefore));
          return [answer, isHeldByGoogle] as const;
        }),
      );

    /**
     * Writes the session's own conversation id where the pre-tool hook reads
     * it, so the hook can tell a subagent's call from the session's. Runs
     * when the call has answered, before the first prompt. The write is
     * synchronous so that no update of the conversation is read between the
     * reply and the caller's `onReply`. Fails with an
     * `AdapterFailed` when the file cannot be written, because without it a
     * subagent's call would wait for an approval that never comes. A probe
     * runs no tools and writes nothing.
     */
    const recordConversationId = (id: string): Effect.Effect<void, AdapterFailed> =>
      options.purpose.kind !== "session"
        ? Effect.void
        : Effect.try({
            try: () => writeFileSync(conversationIdFile, id),
            catch: (error) =>
              buildAdapterFailed(
                `Hercule could not record the conversation id of this session: ${describeError(error)}`,
              ),
          });

    return {
      connection,
      planLabel: readPlanLabel(reply.meta),
      newConversation: (onReply) =>
        Effect.map(
          openConversation(connection.newSession(request), (opened) =>
            Effect.andThen(
              recordConversationId(opened.nativeSessionId),
              onReply === undefined ? Effect.void : onReply(opened.nativeSessionId),
            ),
          ),
          ([opened, isHeldByGoogle]) => ({
            id: opened.nativeSessionId,
            settings: opened,
            isHeldByGoogle,
          }),
        ),
      resumeConversation: (nativeSessionId, onReply) =>
        Effect.map(
          openConversation(connection.resumeSession({ ...request, nativeSessionId }), () =>
            Effect.andThen(
              recordConversationId(nativeSessionId),
              onReply === undefined ? Effect.void : onReply(nativeSessionId),
            ),
          ).pipe(
            Effect.catch((error) =>
              error._tag === "AcpError" && isConversationMissing(error)
                ? Effect.fail(
                    new ResumeTranscriptMissing({
                      message: `The conversation of this session is gone from this runner, so ${ANTIGRAVITY_NAME} cannot resume it. Start a new thread to continue the work.`,
                    }),
                  )
                : Effect.fail(error),
            ),
          ),
          ([settings, isHeldByGoogle]) => ({
            id: nativeSessionId,
            settings,
            isHeldByGoogle,
          }),
        ),
      forkConversation: (parentId, onReply) =>
        connection.harness.acceptsFork
          ? Effect.map(
              openConversation(
                connection.forkSession({ ...request, nativeSessionId: parentId }),
                (opened) =>
                  Effect.andThen(
                    recordConversationId(opened.nativeSessionId),
                    onReply === undefined ? Effect.void : onReply(opened.nativeSessionId),
                  ),
              ).pipe(
                Effect.catch((error) =>
                  error._tag === "AcpError" && isForkParentMissing(error)
                    ? Effect.fail(
                        new ResumeTranscriptMissing({
                          message: `The conversation of the thread this one forks is gone from this runner, so ${ANTIGRAVITY_NAME} cannot fork it. Start a new thread to continue the work.`,
                        }),
                      )
                    : Effect.fail(error),
                ),
              ),
              ([opened, isHeldByGoogle]) => ({
                id: opened.nativeSessionId,
                settings: opened,
                isHeldByGoogle,
              }),
            )
          : Effect.fail(
              buildAdapterFailed(
                `${ANTIGRAVITY_NAME} did not announce that it can fork a conversation, so Hercule cannot fork this thread. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`,
              ),
            ),
    };
  });
