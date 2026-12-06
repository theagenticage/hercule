import { describe, expect, it } from "vitest";
import { Effect, Schema, Struct } from "effect";
import {
  AdapterFailed,
  buildFolderFix,
  ControllerToRunner,
  JoinAnswer,
  LocalAnnouncement,
  LocalEnrolment,
  MAX_CHECKOUTS,
  MAX_DISK_USAGE_ERROR_LENGTH,
  MAX_FOLDER_PROBLEMS,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_LENGTH,
  MAX_MEASURED_WORKSPACES,
  MAX_LOGIN_CODE_SECONDS,
  MAX_PROBE_MODELS,
  MAX_REPOSITORY_SKILLS,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKIPPED_REASON_LENGTH,
  PROTOCOL_VERSION,
  RunnerFacts,
  RunnerToController,
  Sequenced,
  type ControllerToRunner as ControllerMessage,
  type RunnerToController as RunnerMessage,
} from "./index";

const decodeFromRunner = (input: unknown) =>
  Effect.runSyncExit(Schema.decodeUnknownEffect(RunnerToController)(input));

const decodeFromController = (input: unknown) =>
  Effect.runSyncExit(Schema.decodeUnknownEffect(ControllerToRunner)(input));

const decodeSequenced = (input: unknown) =>
  Effect.runSyncExit(Schema.decodeUnknownEffect(Sequenced)(input))._tag;

/** A copy of `message` without `key`, for asserting a field is required. */
const omitKey = (message: Record<string, unknown>, key: string) => {
  const copy = { ...message };
  delete copy[key];
  return copy;
};

/**
 * Lists the tags a union actually holds, read from the schema rather than from
 * the list of examples below, so a member added without a test case is caught.
 */
const listTags = (union: typeof RunnerToController | typeof ControllerToRunner): Array<string> =>
  union.members.flatMap((member) =>
    // A frame whose shape depends on its content is a union of its own, and
    // each of its members has that frame's tag.
    "members" in member
      ? (member.members as ReadonlyArray<{ fields: { _tag: { literal: string } } }>).map(
          (nested) => nested.fields._tag.literal,
        )
      : [member.fields._tag.literal],
  );

const facts = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: true,
  toolchains: [
    { name: "git", version: "2.50.1", path: "/usr/bin/git" },
    { name: "gh", version: "2.99.0", path: "/opt/homebrew/bin/gh" },
  ],
  harnesses: [
    { name: "claude", present: true, path: "/usr/local/bin/claude" },
    { name: "codex", present: false },
  ],
  adapters: ["claude-code/claude-code"],
  identityPort: 4939,
} as const;

const metrics = {
  diskFreeBytes: 42949672960,
  availableMemoryBytes: 8589934592,
} as const;

const runnerHello = {
  _tag: "runnerHello",
  protocolVersion: PROTOCOL_VERSION,
  capabilities: ["sessions"],
  binaryVersion: "0.1.0",
  nonce: "bm9uY2Vib3llMQ==",
  facts,
} as const;

const controllerHello = {
  _tag: "controllerHello",
  protocolVersion: PROTOCOL_VERSION,
  capabilities: [],
  identityId: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c71",
  publicKey: "cHVibGljS2V5",
  nonce: "bm9uY2Vib3llMQ==",
  signature: "c2lnbmF0dXJl",
} as const;

/** What one runner found out about one Provider Account, with every optional key set. */
const usageWindow = {
  kind: "window",
  window: "five-hour",
  usedPercent: 42.5,
  resetsAt: "2026-10-31T15:00:00.000Z",
  hit: false,
  takenAt: "2026-10-31T10:00:00.000Z",
} as const;

const usageCredit = {
  kind: "credit",
  remaining: 12.5,
  limit: null,
  takenAt: "2026-10-31T10:00:00.000Z",
} as const;

const probeResult = {
  harnessVersion: "2.1.263",
  auth: {
    status: "ok",
    identity: "rogier@example.com",
    planLabel: "Claude Max",
    backend: "firstParty",
  },
  models: [
    {
      slug: "default",
      name: "Default",
      isDefault: true,
      imageInput: { maxBytes: 5 * 1024 * 1024 },
      options: [
        {
          id: "effort",
          label: "Effort",
          kind: "select",
          choices: [{ value: "medium", label: "Medium" }],
          default: "medium",
        },
      ],
    },
  ],
  usage: null,
} as const;

const REQUEST_ID = "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c72";
const PROVIDER_ACCOUNT_ID = "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c73";

/** A per-machine account's `HarnessAccount`: it has no credential. */
const perMachineAccount = {
  providerAccountId: PROVIDER_ACCOUNT_ID,
  harnessHome: `providers/${PROVIDER_ACCOUNT_ID}`,
  modelArgument: "{model}",
  credentialVariables: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
} as const;

/** A key account's `HarnessAccount`, with the optional credential set. */
const harnessAccount = {
  providerAccountId: PROVIDER_ACCOUNT_ID,
  harnessHome: `providers/homes/${PROVIDER_ACCOUNT_ID}/pi/pi`,
  modelArgument: "zai/{model}",
  credentialVariables: ["ZAI_API_KEY"],
  credential: { variable: "ZAI_API_KEY", value: "sk-test" },
} as const;
const SESSION_ID = "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c74";

const spec = {
  providerAccountId: PROVIDER_ACCOUNT_ID,
  workspaceId: null,
  modelSelection: { model: "sonnet", options: {} },
  accessMode: "approval-required",
  timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
} as const;

const WORKSPACE_ID = "0199e0e7-0000-7000-8000-000000000010";

const CHECKOUT_ID = "0199e0e7-0000-7000-8000-000000000011";

const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

const RESOURCE_ID = "0199e0e7-0000-7000-8000-000000000012";

const STEP_KEY = {
  runId: "0199e0e7-0000-7000-8000-000000000013",
  stepId: "commit",
  iteration: 1,
} as const;

const runnerMessages: ReadonlyArray<RunnerMessage> = [
  runnerHello,
  { _tag: "pong" },
  { _tag: "factsReport", facts },
  { _tag: "metricsReport", metrics },
  {
    _tag: "diskUsageReport",
    diskUsage: {
      workspaces: [
        {
          workspaceId: WORKSPACE_ID,
          diskUsage: {
            sizeBytes: 2_400_000_000,
            freesBytes: 900_000_000,
            measuredAt: "2026-11-03T10:00:00.000Z",
          },
          error: null,
        },
        {
          workspaceId: CHECKOUT_ID,
          diskUsage: null,
          error: "Measuring took longer than 10 minutes",
        },
      ],
      truncated: false,
      runner: {
        repositoryCacheBytes: 3_100_000_000,
        harnessHomeBytes: 420_000_000,
        measuredAt: "2026-11-03T10:00:00.000Z",
      },
    },
  },
  {
    _tag: "folderProblemsReport",
    problems: [
      {
        path: "/home/rogier/.hercule/runner/scratch/0199e0e7-2222-7000-8000-000000000000",
        since: "2026-12-01T12:14:00.000Z",
        reason: "It holds folders owned by root, such as bin/Debug.",
        fixable: true,
      },
      {
        path: "/data/attachments/0199e0e7-3333-7000-8000-000000000000",
        since: "2026-12-01T12:15:00.000Z",
        reason: "EBUSY: resource busy or locked",
        fixable: false,
      },
    ],
  },
  {
    _tag: "probeReport",
    requestId: REQUEST_ID,
    providerAccountId: PROVIDER_ACCOUNT_ID,
    result: probeResult,
  },
  { _tag: "installResult", requestId: REQUEST_ID, ok: false, message: "curl: (22) not found" },
  {
    _tag: "loginUrl",
    requestId: REQUEST_ID,
    url: "https://claude.ai/oauth/authorize?code=challenge",
  },
  { _tag: "loginFailed", requestId: REQUEST_ID, message: "no login in progress" },
  { _tag: "loginResult", requestId: REQUEST_ID, ok: false, message: "Invalid code." },
  { _tag: "loginEnded", requestId: REQUEST_ID },
  {
    _tag: "sessionEvent",
    seq: 12,
    event: {
      _tag: "session.started",
      eventId: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c75",
      sessionId: SESSION_ID,
      at: "2026-09-07T10:00:00.000Z",
    },
  },
  {
    _tag: "filesEdited",
    sessionId: SESSION_ID,
    editedFiles: [{ resourceId: "repo-1", path: "src/main.ts" }],
  },
  {
    _tag: "accountUsageReported",
    sessionId: SESSION_ID,
    readings: [usageWindow, usageCredit],
  },
  { _tag: "githubTokenRequest", requestId: REQUEST_ID, sessionToken: "a-session-token" },
  { _tag: "sessionInputResult", requestId: REQUEST_ID, ok: true, delivery: "steered" },
  {
    _tag: "sessionInputResult",
    requestId: REQUEST_ID,
    ok: false,
    error: new AdapterFailed({ message: "the harness refused the input" }),
  },
  {
    _tag: "sessionRespondToQuestionResult",
    answerId: "0199e0e7-0000-7000-8000-000000000010",
    ok: true,
  },
  {
    _tag: "sessionRespondToQuestionResult",
    answerId: "0199e0e7-0000-7000-8000-000000000010",
    ok: false,
    message: "Codex has stopped, so the answer did not reach it.",
  },
  {
    _tag: "sessionsReport",
    sessions: [
      {
        sessionId: SESSION_ID,
        nativeSessionId: "native-1",
        providerAccountId: PROVIDER_ACCOUNT_ID,
      },
    ],
  },
  {
    _tag: "workspaceReport",
    workspaceId: WORKSPACE_ID,
    status: "ready",
    checkouts: [
      {
        checkoutId: CHECKOUT_ID,
        branch: "hercule/run-0199e0e7",
        branches: ["main", "hercule/run-0199e0e7"],
        defaultBranch: "main",
      },
    ],
  },
  {
    _tag: "workspaceInspection",
    requestId: REQUEST_ID,
    report: {
      _tag: "workspaceReport",
      workspaceId: WORKSPACE_ID,
      status: "ready",
      available: true,
      observedAt: "2026-10-07T12:00:00.000Z",
      checkouts: [],
    },
  },
  {
    _tag: "repositorySkillsInspection",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    outcome: {
      status: "listed",
      skills: [
        {
          checkoutName: "web",
          name: "release",
          description: "Cuts a release.",
          path: "web/.agents/skills/release",
        },
      ],
      skipped: [{ path: ".claude/skills/Bad Name", reason: "Not a valid skill name." }],
      truncated: false,
    },
  },
  {
    _tag: "branchListReport",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    outcome: { status: "listed", local: ["fix/login", "main"], remote: ["main"], truncated: true },
  },
  {
    _tag: "workspaceChangesReport",
    requestId: REQUEST_ID,
    result: {
      _tag: "read",
      changes: {
        checkoutId: CHECKOUT_ID,
        scope: { kind: "branch" },
        base: COMMIT_SHA,
        head: "f".repeat(64),
        files: [
          {
            path: "src/new name.ts",
            previousPath: "src/old.ts",
            change: "renamed",
            additions: 3,
            deletions: 1,
            binary: false,
          },
        ],
        additions: 3,
        deletions: 1,
        truncated: false,
        commits: [{ sha: COMMIT_SHA, subject: "Add it", authoredAt: "2026-12-03T10:00:00.000Z" }],
      },
    },
  },
  {
    _tag: "workspaceFileDiffReport",
    requestId: REQUEST_ID,
    result: {
      _tag: "read",
      file: {
        path: "logo.png",
        previousPath: null,
        change: "added",
        additions: 0,
        deletions: 0,
        binary: true,
        patch: null,
        patchOmitted: "binary",
      },
    },
  },
  {
    _tag: "workspaceFileDiffsReport",
    requestId: REQUEST_ID,
    result: {
      _tag: "read",
      results: [
        {
          _tag: "read",
          file: {
            path: "src/app.ts",
            previousPath: null,
            change: "modified",
            additions: 1,
            deletions: 1,
            binary: false,
            patch: "@@ -1 +1 @@\n-a\n+b\n",
          },
        },
        {
          _tag: "failed",
          path: "src/gone.ts",
          message: "It did not change in this scope.",
        },
      ],
    },
  },
  {
    _tag: "credentialRequest",
    requestId: REQUEST_ID,
    remote: "github.com/acme/web",
    sessionToken: "a-session-token",
  },
  {
    _tag: "credentialRequest",
    requestId: REQUEST_ID,
    remote: "github.com/acme/web",
    workspaceId: WORKSPACE_ID,
  },
  {
    _tag: "workspaceStepResult",
    ...STEP_KEY,
    outcome: { status: "completed", output: { sha: "4b825dc6", branch: "main", committed: true } },
  },
  { _tag: "workspaceStepsReport", steps: [STEP_KEY] },
  {
    _tag: "textGenerationReport",
    requestId: REQUEST_ID,
    outcome: { outcome: "ok", value: { title: "Fix the login bug" }, usage: null },
  },
  { _tag: "goodbye" },
];

const controllerMessages: ReadonlyArray<ControllerMessage> = [
  controllerHello,
  { _tag: "ping" },
  { _tag: "ack", lastAckedSeq: 7 },
  { _tag: "factsRequest" },
  {
    _tag: "probeRequest",
    requestId: REQUEST_ID,
    harnessId: "pi/pi",
    harnessAccount,
    readUsage: false,
  },
  { _tag: "installRequest", requestId: REQUEST_ID, harnessId: "claude-code/claude-code" },
  {
    _tag: "loginStart",
    requestId: REQUEST_ID,
    harnessId: "claude-code/claude-code",
    // A per-machine account has no credential.
    harnessAccount: perMachineAccount,
    method: "sign-in",
  },
  {
    _tag: "loginCode",
    requestId: REQUEST_ID,
    providerAccountId: PROVIDER_ACCOUNT_ID,
    code: "the-pasted-code",
  },
  {
    _tag: "sessionStart",
    requestId: "0199e0e7-0000-7000-8000-00000000000d",
    sessionId: SESSION_ID,
    input: { text: "fix the login bug" },
    harnessId: "pi/pi",
    harnessAccount,
    spec,
    token: "a-session-token",
  },
  { _tag: "sessionStop", sessionId: SESSION_ID },
  {
    _tag: "sessionInput",
    requestId: "0199e0e7-0000-7000-8000-00000000000e",
    sessionId: SESSION_ID,
    input: { text: "ship it" },
  },
  { _tag: "sessionInterrupt", sessionId: SESSION_ID },
  {
    _tag: "sessionRespondToApprovalRequest",
    sessionId: SESSION_ID,
    requestId: "0199e0e7-0000-7000-8000-00000000000f",
    decision: "allow_always",
  },
  {
    _tag: "sessionRespondToQuestion",
    sessionId: SESSION_ID,
    requestId: "0199e0e7-0000-7000-8000-00000000000f",
    answerId: "0199e0e7-0000-7000-8000-000000000010",
    modelSelection: { model: "gpt-5.5", options: {} },
    answers: { Storage: "localStorage", Features: ["Sync", "Search"] },
  },
  {
    _tag: "workspaceProvision",
    workspaceId: WORKSPACE_ID,
    kind: "ephemeral",
    checkouts: [
      {
        checkoutId: CHECKOUT_ID,
        resourceId: RESOURCE_ID,
        remote: "https://github.com/acme/web",
        subdirectory: null,
        branch: "hercule/run-0199e0e7",
        baseBranch: "main",
        setupCommand: "pnpm install",
        workspaceInclude: true,
      },
    ],
  },
  {
    _tag: "workspaceDispose",
    workspaceId: WORKSPACE_ID,
    requestId: REQUEST_ID,
    discardChanges: true,
    archivedSessions: [
      {
        harnessId: "claude-code",
        harnessHome: "providers/homes/0199e0e7/anthropic/claude",
        nativeSessionId: "0199e0e7-1111-7222-8333-944455556666",
      },
    ],
  },
  { _tag: "workspaceDetach", workspaceId: WORKSPACE_ID, requestId: REQUEST_ID },
  { _tag: "workspaceInspect", workspaceId: WORKSPACE_ID, requestId: REQUEST_ID },
  { _tag: "repositorySkillsInspect", workspaceId: WORKSPACE_ID, requestId: REQUEST_ID },
  {
    _tag: "repositorySkillsPreview",
    requestId: REQUEST_ID,
    checkouts: [
      { remote: "github.com/acme/api", subdirectory: "api", workspaceId: WORKSPACE_ID },
      { remote: "github.com/acme/web", subdirectory: "web", workspaceId: null },
    ],
  },
  {
    _tag: "branchListRequest",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    text: "fix",
    maxBranches: 50,
  },
  {
    _tag: "workspaceChangesRequest",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    checkoutId: CHECKOUT_ID,
    scope: { kind: "commit", sha: COMMIT_SHA },
  },
  {
    _tag: "workspaceFileDiffRequest",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    checkoutId: CHECKOUT_ID,
    scope: null,
    path: "src/app.ts",
  },
  {
    _tag: "workspaceFileDiffsRequest",
    requestId: REQUEST_ID,
    workspaceId: WORKSPACE_ID,
    checkoutId: CHECKOUT_ID,
    scope: null,
    paths: ["src/app.ts", "src/gone.ts"],
  },
  // The git identity is sent once on `sessionStart`, not with every credential.
  { _tag: "credentialAnswer", requestId: REQUEST_ID, token: "ghp_a-token", username: "octocat" },
  { _tag: "credentialAnswer", requestId: REQUEST_ID, error: "no_connection" },
  {
    _tag: "githubTokenAnswer",
    requestId: REQUEST_ID,
    token: "ghu_a-token",
    expiresAt: "2026-10-26T18:00:00.000Z",
  },
  {
    _tag: "githubTokenAnswer",
    requestId: REQUEST_ID,
    reason: "the Connection 'octocat' needs reconnecting in Settings → Connections",
  },
  {
    _tag: "workspaceStepStart",
    kind: "action",
    ...STEP_KEY,
    workspaceId: WORKSPACE_ID,
    action: "git.commit",
    input: { message: "Fix the login form" },
    resourceId: RESOURCE_ID,
    gitIdentity: { name: "octocat", email: "octocat@users.noreply.github.com" },
  },
  {
    _tag: "workspaceStepStart",
    kind: "agent",
    ...STEP_KEY,
    sessionId: SESSION_ID,
    workspaceId: null,
  },
  { _tag: "workspaceStepSettle", steps: [STEP_KEY] },
  {
    _tag: "forwardingPointer",
    newAddress: "https://controller-b.example:4937",
    signature: "dGVzdC1zaWduYXR1cmU=",
  },
  {
    _tag: "textGenerationRequest",
    requestId: REQUEST_ID,
    harnessId: "pi/pi",
    harnessAccount,
    spec: {
      model: "haiku",
      instructions: "Write a short title for this message.",
      input: "fix the login bug",
      outputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
        additionalProperties: false,
      },
    },
  },
];

describe("the protocol version", () => {
  it("is 21, the version that added the change frames and renamed the metrics report", () => {
    expect(PROTOCOL_VERSION).toBe(22);
  });
});

describe("a checkout's changes on the wire", () => {
  const report = (checkout: Record<string, unknown>) =>
    decodeFromRunner({
      _tag: "workspaceReport",
      workspaceId: WORKSPACE_ID,
      status: "ready",
      checkouts: [
        { checkoutId: CHECKOUT_ID, branch: null, branches: [], defaultBranch: null, ...checkout },
      ],
    });

  it("carries Change Totals on a checkout report, as a value or null", () => {
    const totals = { files: 4, additions: 40, deletions: 2, unpushed: null };
    expect(report({ changeTotals: totals })._tag).toBe("Success");
    expect(report({ changeTotals: null })._tag).toBe("Success");
    expect(report({ changeTotals: { ...totals, files: -1 } })._tag).toBe("Failure");
  });

  const fileDiff = {
    path: "a.ts",
    previousPath: null,
    change: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
  };
  const answer = (file: Record<string, unknown>) =>
    decodeFromRunner({
      _tag: "workspaceFileDiffReport",
      requestId: REQUEST_ID,
      result: { _tag: "read", file: { ...fileDiff, ...file } },
    });

  it("has a patch exactly when no reason to leave it out is given", () => {
    expect(answer({ patch: "@@ -1 +1 @@" })._tag).toBe("Success");
    expect(answer({ patch: null, patchOmitted: "tooLarge" })._tag).toBe("Success");
    expect(answer({ patch: null })._tag).toBe("Failure");
    expect(answer({ patch: "x", patchOmitted: "binary" })._tag).toBe("Failure");
  });

  it.each([
    "/etc/passwd",
    "../outside",
    "a/../../b",
    "a/..",
    "",
    "a\u0000b",
    "dir/",
    "a//b",
    "./a",
    "a/./b",
    "new\nline/../../outside",
  ])("refuses the path %j in a request", (path) => {
    expect(
      decodeFromController({
        _tag: "workspaceFileDiffRequest",
        requestId: REQUEST_ID,
        workspaceId: WORKSPACE_ID,
        checkoutId: CHECKOUT_ID,
        scope: null,
        path,
      })._tag,
    ).toBe("Failure");
  });

  it.each([
    ["no paths", []],
    ["a repeated path", ["a.ts", "a.ts"]],
    ["a path that leaves the checkout", ["a.ts", "../outside"]],
    ["more than 16 paths", Array.from({ length: 17 }, (_, index) => `f${String(index)}.ts`)],
  ])("refuses a batched request with %s", (_name, paths) => {
    expect(
      decodeFromController({
        _tag: "workspaceFileDiffsRequest",
        requestId: REQUEST_ID,
        workspaceId: WORKSPACE_ID,
        checkoutId: CHECKOUT_ID,
        scope: null,
        paths,
      })._tag,
    ).toBe("Failure");
  });

  it.each(["a..b", "..hidden", "dir/..x/file", "with space/ünïcode", "new\nline", '"quoted'])(
    "accepts the path %j, which stays inside the checkout",
    (path) => {
      expect(answer({ path, patch: "x" })._tag).toBe("Success");
    },
  );

  it("refuses a commit scope whose sha is not a full commit hash", () => {
    expect(
      decodeFromController({
        _tag: "workspaceChangesRequest",
        requestId: REQUEST_ID,
        workspaceId: WORKSPACE_ID,
        checkoutId: CHECKOUT_ID,
        scope: { kind: "commit", sha: "HEAD~1" },
      })._tag,
    ).toBe("Failure");
  });
});

describe("the runner-to-controller catalogue", () => {
  it.each(runnerMessages)("round-trips $_tag unchanged", (message) => {
    const encoded = Schema.encodeSync(RunnerToController)(message);
    expect(Effect.runSync(Schema.decodeUnknownEffect(RunnerToController)(encoded))).toEqual(
      message,
    );
  });

  it("has exactly the members the round-trip cases cover", () => {
    expect(listTags(RunnerToController)).toEqual(runnerMessages.map((message) => message._tag));
  });

  /**
   * A machine that could not read a branch - a detached HEAD, or a git command
   * that failed - reports null rather than a placeholder word, and the wire
   * has to accept that rather than reject the report.
   */
  it("round-trips a checkout the machine could not read a branch for", () => {
    const report = {
      _tag: "workspaceReport",
      workspaceId: WORKSPACE_ID,
      status: "ready",
      checkouts: [{ checkoutId: CHECKOUT_ID, branch: null, branches: [], defaultBranch: null }],
    } as const;
    const encoded = Schema.encodeSync(RunnerToController)(report);
    expect(Effect.runSync(Schema.decodeUnknownEffect(RunnerToController)(encoded))).toEqual(report);
  });

  it("round-trips a device login's URL, with its code and how long the code lasts", () => {
    const device = {
      _tag: "loginUrl",
      requestId: REQUEST_ID,
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresInSeconds: 900,
    } as const;
    const encoded = Schema.encodeSync(RunnerToController)(device);
    expect(Effect.runSync(Schema.decodeUnknownEffect(RunnerToController)(encoded))).toEqual(device);
  });

  it("rejects a device login code that has already expired", () => {
    expect(
      decodeFromRunner({
        _tag: "loginUrl",
        requestId: REQUEST_ID,
        url: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresInSeconds: 0,
      })._tag,
    ).toBe("Failure");
  });

  it("accepts a device login code that lasts a day, and rejects one that lasts longer", () => {
    const device = (expiresInSeconds: number) =>
      decodeFromRunner({
        _tag: "loginUrl",
        requestId: REQUEST_ID,
        url: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresInSeconds,
      })._tag;
    expect(device(MAX_LOGIN_CODE_SECONDS)).toBe("Success");
    expect(device(MAX_LOGIN_CODE_SECONDS + 1)).toBe("Failure");
  });

  it("reads a probed model that does not say whether it takes images as one that takes none", () => {
    // A runner on an older build sends no answer, and a missing answer must
    // never count as yes.
    const [model] = probeResult.models;
    const report = {
      _tag: "probeReport",
      requestId: REQUEST_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      result: { ...probeResult, models: [omitKey(model, "imageInput")] },
    };
    expect(Schema.decodeUnknownSync(RunnerToController)(report)).toMatchObject({
      result: { models: [{ imageInput: null }] },
    });
  });

  it("keeps a model that takes images with no limit of its own apart from one that takes none", () => {
    const [model] = probeResult.models;
    const reportWith = (imageInput: unknown) => ({
      _tag: "probeReport",
      requestId: REQUEST_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      result: { ...probeResult, models: [{ ...model, imageInput }] },
    });
    expect(
      Schema.decodeUnknownSync(RunnerToController)(reportWith({ maxBytes: null })),
    ).toMatchObject({
      result: { models: [{ imageInput: { maxBytes: null } }] },
    });
    expect(Schema.decodeUnknownSync(RunnerToController)(reportWith(null))).toMatchObject({
      result: { models: [{ imageInput: null }] },
    });
    expect(decodeFromRunner(reportWith({ maxBytes: 0 }))._tag).toBe("Failure");
  });

  it("carries up to MAX_PROBE_MODELS models on a probe result, and refuses more", () => {
    const [model] = probeResult.models;
    const reportWith = (count: number) => ({
      _tag: "probeReport",
      requestId: REQUEST_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      result: { ...probeResult, models: Array.from({ length: count }, () => model) },
    });
    // 68 is how many models pi lists for OpenCode Zen, more than the 64 of every other list.
    expect(decodeFromRunner(reportWith(68))._tag).toBe("Success");
    expect(decodeFromRunner(reportWith(MAX_PROBE_MODELS))._tag).toBe("Success");
    expect(decodeFromRunner(reportWith(MAX_PROBE_MODELS + 1))._tag).toBe("Failure");
  });

  it("carries usage readings on a probe result and on a session's usage report", () => {
    const readings = [usageWindow, usageCredit];
    const probed = {
      _tag: "probeReport",
      requestId: REQUEST_ID,
      providerAccountId: PROVIDER_ACCOUNT_ID,
      result: { ...probeResult, usage: readings },
    };
    expect(Schema.decodeUnknownSync(RunnerToController)(probed)).toEqual(probed);
    expect(decodeFromRunner({ ...probed, result: omitKey(probed.result, "usage") })._tag).toBe(
      "Failure",
    );
  });

  it.each([
    ["a percentage above 100", { ...usageWindow, usedPercent: 100.1 }],
    ["a negative percentage", { ...usageWindow, usedPercent: -1 }],
    ["a percentage that is not finite", { ...usageWindow, usedPercent: Number.NaN }],
    ["a window with another name", { ...usageWindow, window: "daily" }],
    ["a reset time that is not a timestamp", { ...usageWindow, resetsAt: "tomorrow" }],
    ["an empty scope", { ...usageWindow, scope: "" }],
    ["a negative credit", { ...usageCredit, remaining: -1 }],
    ["a credit limit of zero", { ...usageCredit, limit: 0 }],
  ])("refuses a usage report with %s", (_name, reading) => {
    expect(
      decodeFromRunner({ _tag: "accountUsageReported", sessionId: SESSION_ID, readings: [reading] })
        ._tag,
    ).toBe("Failure");
  });

  it("carries a window that limits only one scope of the account", () => {
    const report = {
      _tag: "accountUsageReported",
      sessionId: SESSION_ID,
      readings: [usageWindow, { ...usageWindow, scope: "gemini", hit: true }],
    };
    expect(Schema.decodeUnknownSync(RunnerToController)(report)).toEqual(report);
  });

  it("refuses a usage report with no readings", () => {
    expect(
      decodeFromRunner({ _tag: "accountUsageReported", sessionId: SESSION_ID, readings: [] })._tag,
    ).toBe("Failure");
  });

  it("round-trips a repository skills inspection that failed", () => {
    const failed = {
      _tag: "repositorySkillsInspection",
      requestId: REQUEST_ID,
      workspaceId: WORKSPACE_ID,
      outcome: { status: "failed", message: "The workspace is not on this runner." },
    } as const;
    const encoded = Schema.encodeSync(RunnerToController)(failed);
    expect(Effect.runSync(Schema.decodeUnknownEffect(RunnerToController)(encoded))).toEqual(failed);
  });

  it("accepts a repository skills inspection with no workspace id, and refuses one without `truncated`", () => {
    const listed = {
      _tag: "repositorySkillsInspection",
      requestId: REQUEST_ID,
      outcome: { status: "listed", skills: [], skipped: [], truncated: true },
    };
    expect(decodeFromRunner(listed)._tag).toBe("Success");
    expect(
      decodeFromRunner({ ...listed, outcome: { status: "listed", skills: [], skipped: [] } })._tag,
    ).toBe("Failure");
  });

  describe("disk usage report", () => {
    const entryWith = (error: string, index = 0) => ({
      workspaceId: `${"w".repeat(63)}${String(index % 10)}`,
      diskUsage: {
        sizeBytes: Number.MAX_SAFE_INTEGER,
        freesBytes: Number.MAX_SAFE_INTEGER,
        measuredAt: "2026-11-03T10:00:00.000Z",
      },
      error,
    });
    const reportWith = (entries: ReadonlyArray<ReturnType<typeof entryWith>>) => ({
      _tag: "diskUsageReport",
      diskUsage: { workspaces: entries, truncated: true, runner: null },
    });

    // JSON writes a three-byte character as it is, a quote or backslash as two
    // bytes, and a four-byte character as it is (two UTF-16 units). The widest
    // text per UTF-16 unit is therefore the three-byte one.
    it.each([
      ["three-byte characters", "\u6F22".repeat(MAX_DISK_USAGE_ERROR_LENGTH)],
      ["four-byte characters", "\u{1F600}".repeat(MAX_DISK_USAGE_ERROR_LENGTH / 2)],
      ["characters JSON escapes", '"\\'.repeat(MAX_DISK_USAGE_ERROR_LENGTH / 2)],
      ["line separators", "\u2028".repeat(MAX_DISK_USAGE_ERROR_LENGTH)],
    ])("fits the largest report in a frame with %s", (_name, error) => {
      const report = reportWith(
        Array.from({ length: MAX_MEASURED_WORKSPACES }, (_, index) => entryWith(error, index)),
      );
      const encoded = JSON.stringify(Schema.encodeUnknownSync(RunnerToController)(report));
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(MAX_FRAME_BYTES);
    });

    it.each([
      ["longer than the cap", "x".repeat(MAX_DISK_USAGE_ERROR_LENGTH + 1)],
      ["a lone high surrogate", "\ud800"],
      ["a lone low surrogate", "a\udc00b"],
      ["a lone surrogate before a pair", "\ud800\u{1F600}"],
      ["a newline", "line one\nline two"],
      ["a C0 control", "\u0001"],
      ["DEL", "\u007f"],
      ["a C1 control", "\u009b"],
      ["a right-to-left override", "\u202e"],
      ["a bidirectional isolate", "\u2066"],
    ])("refuses a disk usage error with %s", (_name, error) => {
      expect(decodeFromRunner(reportWith([entryWith(error)]))._tag).toBe("Failure");
    });

    it("accepts a disk usage error of well-formed text, emoji included", () => {
      expect(decodeFromRunner(reportWith([entryWith("Cannot read \u6F22 \u{1F600}")]))._tag).toBe(
        "Success",
      );
    });
  });

  describe("folder problems report", () => {
    const problem = (path: string, reason = "x") => ({
      path,
      since: "2026-12-01T12:14:00.000Z",
      reason,
      fixable: false,
    });
    const reportOf = (problems: ReadonlyArray<ReturnType<typeof problem>>) => ({
      _tag: "folderProblemsReport",
      problems,
    });

    it("fits the largest report in a frame", () => {
      const report = reportOf(
        Array.from({ length: MAX_FOLDER_PROBLEMS }, () =>
          problem(`/${"\u6F22".repeat(4095)}`, "\u6F22".repeat(MAX_MESSAGE_LENGTH)),
        ),
      );
      const encoded = JSON.stringify(Schema.encodeUnknownSync(RunnerToController)(report));
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(MAX_FRAME_BYTES);
    });

    it("refuses more than 20 folders, a relative path and a command in place of the flag", () => {
      expect(
        decodeFromRunner(
          reportOf(Array.from({ length: MAX_FOLDER_PROBLEMS + 1 }, () => problem("/a"))),
        )._tag,
      ).toBe("Failure");
      expect(decodeFromRunner(reportOf([problem("scratch/a")]))._tag).toBe("Failure");
      expect(
        decodeFromRunner(reportOf([{ ...problem("/a"), fixable: "sudo rm -rf /" as never }]))._tag,
      ).toBe("Failure");
      expect(decodeFromRunner(reportOf([]))._tag).toBe("Success");
    });
  });

  describe("the command that removes a folder", () => {
    const SESSION = "0199e0e7-2222-7000-8000-000000000000";
    const SKILLS_START = "5b2e4c1a-9d3f-4a6b-8c7d-0e1f2a3b4c5d";

    it.each([
      ["a session's scratch folder", `/home/me/.hercule/runner/abc/scratch/${SESSION}`],
      ["a session's attachments folder", `/data/attachments/${SESSION}`],
      ["a recorded folder under a Harness Home", "/home/me/.hercule/homes/hercule-log-1a2b3c"],
      ["a recorded folder directly under /tmp", "/tmp/hercule-pi-agent-0f9e8d"],
      ["a start's marks folder", `/data/edit-marks/sessions/${SESSION}-aB3dE9`],
      ["a start's session skills folder", `/data/session-skills/${SESSION}-${SKILLS_START}`],
    ])("builds it for %s, quoting the path", (_name, path) => {
      expect(buildFolderFix(path)).toBe(`sudo rm -rf -- '${path}'`);
    });

    it("escapes a single quote in the path", () => {
      expect(buildFolderFix(`/data/it's here/scratch/${SESSION}`)).toBe(
        `sudo rm -rf -- '/data/it'\\''s here/scratch/${SESSION}'`,
      );
    });

    it.each([
      ["a relative path", `data/scratch/${SESSION}`],
      ["the root", "/"],
      ["a top folder", "/home"],
      ["a folder below a top folder", "/home/rogier"],
      ["a folder of an unrelated name", "/data/projects/webshop"],
      ["a start folder itself", "/data/runner/scratch"],
      [
        "a session id with a suffix that is neither six characters nor a uuid",
        `/data/x/${SESSION}-abc`,
      ],
      ["a session id with a seven-character suffix", `/data/x/${SESSION}-aB3dE9f`],
      ["an id that is not a UUIDv7", "/data/scratch/0199e0e7-2222-4000-8000-000000000000"],
      ["a name that only ends like a recorded folder", "/data/x/not-hercule-pi-1a2b3c"],
      ["an empty segment", `/data//scratch/${SESSION}`],
      ["a trailing slash", `/data/scratch/${SESSION}/`],
      ["a dot segment", `/data/./scratch/${SESSION}`],
      ["a dot-dot segment", `/data/../scratch/${SESSION}`],
      ["a newline", `/data/a\nrm -rf ~/scratch/${SESSION}`],
      ["a C0 control", `/data/a\u0001/scratch/${SESSION}`],
      ["DEL", `/data/a\u007f/scratch/${SESSION}`],
      ["a C1 control", `/data/a\u009b/scratch/${SESSION}`],
      ["a right-to-left override", `/data/a\u202e/scratch/${SESSION}`],
      ["a bidirectional isolate", `/data/a\u2066/scratch/${SESSION}`],
    ])("offers none for %s", (_name, path) => {
      expect(buildFolderFix(path)).toBeNull();
    });
  });

  it("fits the largest repository skills inspection in a frame", () => {
    // A character of three bytes in UTF-8 is the worst text a description or a reason holds.
    const wide = (length: number) => "\u6F22".repeat(length);
    const inspection = {
      _tag: "repositorySkillsInspection",
      requestId: REQUEST_ID,
      workspaceId: WORKSPACE_ID,
      outcome: {
        status: "listed",
        skills: Array.from({ length: MAX_REPOSITORY_SKILLS }, (_, index) => ({
          checkoutName: "c".repeat(64),
          name: "n".repeat(64),
          description: wide(MAX_SKILL_DESCRIPTION_LENGTH),
          path: `${"s".repeat(63)}${String(index % 10)}/.claude/skills/${"n".repeat(64)}`,
        })),
        skipped: Array.from({ length: MAX_REPOSITORY_SKILLS }, () => ({
          path: wide(512),
          reason: wide(MAX_SKIPPED_REASON_LENGTH),
        })),
        truncated: true,
      },
    };
    const encoded = JSON.stringify(Schema.encodeUnknownSync(RunnerToController)(inspection));
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(MAX_FRAME_BYTES);
  });

  it("round-trips a repository skills preview, and refuses one with no checkout or too many", () => {
    const checkout = { remote: "github.com/acme/api", subdirectory: null, workspaceId: null };
    const preview = (checkouts: ReadonlyArray<unknown>) => ({
      _tag: "repositorySkillsPreview",
      requestId: REQUEST_ID,
      checkouts,
    });
    expect(decodeFromController(preview([checkout]))._tag).toBe("Success");
    expect(
      decodeFromController(preview(Array.from({ length: MAX_CHECKOUTS }, () => checkout)))._tag,
    ).toBe("Success");
    expect(decodeFromController(preview([]))._tag).toBe("Failure");
    expect(
      decodeFromController(preview(Array.from({ length: MAX_CHECKOUTS + 1 }, () => checkout)))._tag,
    ).toBe("Failure");
    expect(decodeFromController(preview([{ ...checkout, workspaceId: "../x" }]))._tag).toBe(
      "Failure",
    );
  });

  it("refuses a skipped repository skill whose reason is longer than the cap", () => {
    const inspection = (reason: string) => ({
      _tag: "repositorySkillsInspection",
      requestId: REQUEST_ID,
      workspaceId: WORKSPACE_ID,
      outcome: {
        status: "listed",
        skills: [],
        skipped: [{ path: ".agents/skills/x", reason }],
        truncated: false,
      },
    });
    expect(decodeFromRunner(inspection("x".repeat(MAX_SKIPPED_REASON_LENGTH)))._tag).toBe(
      "Success",
    );
    expect(decodeFromRunner(inspection("x".repeat(MAX_SKIPPED_REASON_LENGTH + 1)))._tag).toBe(
      "Failure",
    );
  });

  it("rejects a tag outside the union, including one from the other direction", () => {
    expect(decodeFromRunner({ _tag: "hello" })._tag).toBe("Failure");
    expect(decodeFromRunner({ _tag: "ping" })._tag).toBe("Failure");
    expect(decodeFromRunner({})._tag).toBe("Failure");
  });
});

describe("the controller-to-runner catalogue", () => {
  it.each(controllerMessages)("round-trips $_tag unchanged", (message) => {
    const encoded = Schema.encodeSync(ControllerToRunner)(message);
    expect(Effect.runSync(Schema.decodeUnknownEffect(ControllerToRunner)(encoded))).toEqual(
      message,
    );
  });

  it("has exactly the members the round-trip cases cover", () => {
    expect(listTags(ControllerToRunner)).toEqual(controllerMessages.map((message) => message._tag));
  });

  it("reads an action step's start with no kind, as a controller built before agent steps sends it", () => {
    const withoutKind: Record<string, unknown> = {
      ...controllerMessages.find((message) => "kind" in message && message.kind === "action"),
    };
    delete withoutKind.kind;
    expect(Effect.runSync(Schema.decodeUnknownEffect(ControllerToRunner)(withoutKind))).toEqual(
      withoutKind,
    );
  });

  it("round-trips the input that starts an agent step's turn, with its step key", () => {
    const input = {
      _tag: "sessionInput",
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      input: { text: "Review the change", step: STEP_KEY },
    } as const;
    const encoded = Schema.encodeSync(ControllerToRunner)(input);
    expect(Effect.runSync(Schema.decodeUnknownEffect(ControllerToRunner)(encoded))).toEqual(input);
  });

  it("rejects a tag outside the union, including one from the other direction", () => {
    expect(decodeFromController({ _tag: "hello" })._tag).toBe("Failure");
    expect(decodeFromController({ _tag: "goodbye" })._tag).toBe("Failure");
    expect(decodeFromController({})._tag).toBe("Failure");
  });
});

describe("the login frames", () => {
  const loginStart = {
    _tag: "loginStart",
    requestId: REQUEST_ID,
    harnessId: "claude-code/claude-code",
    harnessAccount: perMachineAccount,
    method: "create-token",
  };

  it("needs the method, accepts an optional loginVariant, and refuses a method that is not a login method", () => {
    expect(decodeFromController(loginStart)._tag).toBe("Success");
    expect(decodeFromController({ ...loginStart, loginVariant: "business" })._tag).toBe("Success");
    expect(decodeFromController(omitKey(loginStart, "method"))._tag).toBe("Failure");
    expect(decodeFromController({ ...loginStart, method: "oauth" })._tag).toBe("Failure");
  });

  it("carries a token on a login result, and refuses an empty one", () => {
    const result = {
      _tag: "loginResult",
      requestId: REQUEST_ID,
      ok: true,
      token: "sk-ant-oat01-x",
    };
    expect(decodeFromRunner(result)._tag).toBe("Success");
    expect(decodeFromRunner({ ...result, token: "" })._tag).toBe("Failure");
    expect(decodeFromRunner(omitKey(result, "token"))._tag).toBe("Success");
  });
});

describe("the runner hello", () => {
  it.each(["protocolVersion", "capabilities", "binaryVersion", "nonce", "facts"])(
    "rejects a hello without %s",
    (key) => {
      expect(decodeFromRunner(omitKey(runnerHello, key))._tag).toBe("Failure");
    },
  );

  it("decodes a version that is not ours, so the mismatch gets a reply rather than being dropped", () => {
    expect(decodeFromRunner({ ...runnerHello, protocolVersion: PROTOCOL_VERSION + 1 })._tag).toBe(
      "Success",
    );
  });

  it("carries no credential", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(RunnerToController)({ ...runnerHello, credential: "secret" }),
    );
    expect(decoded).not.toHaveProperty("credential");
  });
});

describe("the Runner Metrics a runner reports", () => {
  it.each(["diskFreeBytes", "availableMemoryBytes"])("rejects a report without %s", (key) => {
    expect(decodeFromRunner({ _tag: "metricsReport", metrics: omitKey(metrics, key) })._tag).toBe(
      "Failure",
    );
  });

  it("drops a placement field: the controller, not the machine, decides whether it gets work", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(RunnerToController)({
        _tag: "metricsReport",
        metrics: { ...metrics, acceptingPlacements: false },
      }),
    ) as { readonly metrics: Record<string, unknown> };

    expect(decoded.metrics).not.toHaveProperty("acceptingPlacements");
    expect(decoded.metrics).toEqual(metrics);
  });

  // Version 21 renamed the frame on the wire; both sides of a connection are on 21.
  it("encodes under the tag metricsReport and the key metrics", () => {
    expect(Schema.encodeSync(RunnerToController)({ _tag: "metricsReport", metrics })).toEqual({
      _tag: "metricsReport",
      metrics,
    });
  });

  it("rejects a report in the wire shape before version 21", () => {
    expect(decodeFromRunner({ _tag: "watermarkReport", watermark: metrics })._tag).toBe("Failure");
  });
});

describe("the CPU in the Runner Metrics", () => {
  const cpu = { averagePercent: 12.5, peakPercent: 80 };

  it("decodes a report from a runner that does not report CPU, with no `cpu` key", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(RunnerToController)({ _tag: "metricsReport", metrics }),
    ) as { readonly metrics: Record<string, unknown> };
    expect(decoded.metrics).not.toHaveProperty("cpu");
  });

  it.each([cpu, null])("round-trips a report with cpu %j", (value) => {
    const message = { _tag: "metricsReport", metrics: { ...metrics, cpu: value } } as const;
    const wire = Schema.encodeSync(RunnerToController)(message);
    expect(wire).toEqual(message);
    expect(Effect.runSync(Schema.decodeUnknownEffect(RunnerToController)(wire))).toEqual(message);
  });

  it.each([
    ["an average above 100", { averagePercent: 101, peakPercent: 80 }],
    ["a peak below 0", { averagePercent: 12.5, peakPercent: -1 }],
    ["an average that is not a number", { averagePercent: Number.NaN, peakPercent: 80 }],
    ["no peak", { averagePercent: 12.5 }],
  ])("rejects %s", (_name, badCpu) => {
    expect(
      decodeFromRunner({ _tag: "metricsReport", metrics: { ...metrics, cpu: badCpu } })._tag,
    ).toBe("Failure");
  });
});

describe("the controller hello", () => {
  it.each(["protocolVersion", "capabilities", "identityId", "publicKey", "nonce", "signature"])(
    "rejects a hello without %s",
    (key) => {
      expect(decodeFromController(omitKey(controllerHello, key))._tag).toBe("Failure");
    },
  );

  it.each(["publicKey", "nonce", "signature"])(
    "rejects a %s that is not standard base64",
    (key) => {
      // The URL-safe alphabet is the mistake to catch: it looks like base64,
      // decodes to different bytes, and would surface as a bad signature.
      expect(decodeFromController({ ...controllerHello, [key]: "c2ln-mF0dXJl" })._tag).toBe(
        "Failure",
      );
      expect(decodeFromController({ ...controllerHello, [key]: "c2lnbmF0dXJlL" })._tag).toBe(
        "Failure",
      );
    },
  );

  it("carries no credential", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(ControllerToRunner)({
        ...controllerHello,
        credential: "secret",
      }),
    );
    expect(decoded).not.toHaveProperty("credential");
  });
});

describe("the runner facts", () => {
  it("accepts an identity port inside the port range and nothing outside it", () => {
    const withPort = (identityPort: unknown) =>
      decodeFromRunner({ _tag: "factsReport", facts: { ...facts, identityPort } })._tag;
    expect(withPort(4939)).toBe("Success");
    expect(withPort(65535)).toBe("Success");
    expect(withPort(0)).toBe("Failure");
    expect(withPort(65536)).toBe("Failure");
  });

  it("accepts a toolchain version the runner could not parse, but not an empty one", () => {
    const withVersion = (version: string) =>
      decodeFromRunner({
        _tag: "factsReport",
        facts: { ...facts, toolchains: [{ name: "git", version, path: "/usr/bin/git" }] },
      })._tag;
    expect(withVersion("some unparsed banner")).toBe("Success");
    expect(withVersion("")).toBe("Failure");
  });
});

describe("the size of the disk in the runner facts", () => {
  const diskTotalBytes = 994662584320;
  const decodeFacts = (value: Record<string, unknown>) =>
    decodeFromRunner({ _tag: "factsReport", facts: value });

  // What a runner built before the disk size was reported sends and reads.
  const OldRunnerFacts = Schema.Struct(Struct.omit(RunnerFacts.fields, ["diskTotalBytes"]));

  it("decodes facts with and without it", () => {
    expect(decodeFacts({ ...facts, diskTotalBytes })._tag).toBe("Success");
    expect(decodeFacts(facts)._tag).toBe("Success");
  });

  it("is read by a runner or controller of the age before it, which drops the extra key", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(OldRunnerFacts)({ ...facts, diskTotalBytes }),
    );
    expect(decoded).toEqual(facts);
  });

  it.each([-1, 1.5])("rejects %s", (invalid) => {
    expect(decodeFacts({ ...facts, diskTotalBytes: invalid })._tag).toBe("Failure");
  });
});

describe("the probed toolchains in the runner facts", () => {
  const decodeFacts = (value: Record<string, unknown>) =>
    decodeFromRunner({ _tag: "factsReport", facts: value });

  // What a controller built before the list was reported reads.
  const OldRunnerFacts = Schema.Struct(Struct.omit(RunnerFacts.fields, ["probedToolchains"]));

  it("decodes facts with and without it", () => {
    expect(decodeFacts({ ...facts, probedToolchains: ["git", "gh", "node"] })._tag).toBe("Success");
    expect(decodeFacts(facts)._tag).toBe("Success");
  });

  it("is read by a controller of the age before it, which drops the extra key", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(OldRunnerFacts)({ ...facts, probedToolchains: ["git"] }),
    );
    expect(decoded).toEqual(facts);
  });

  it("rejects an empty name", () => {
    expect(decodeFacts({ ...facts, probedToolchains: [""] })._tag).toBe("Failure");
  });
});

describe("sequence numbers", () => {
  it("is carried by the one frame that extends the envelope, and is required there", () => {
    const event = runnerMessages.find((message) => message._tag === "sessionEvent");
    expect(decodeFromRunner(omitKey(event as Record<string, unknown>, "seq"))._tag).toBe("Failure");
  });

  it("accepts an integer of at least one", () => {
    expect(decodeSequenced({ seq: 1 })).toBe("Success");
    expect(decodeSequenced({ seq: 9007199254740991 })).toBe("Success");
    expect(decodeFromController({ _tag: "ack", lastAckedSeq: 1 })._tag).toBe("Success");
  });

  it("rejects zero, a negative, a fraction and a string", () => {
    expect(decodeSequenced({ seq: 0 })).toBe("Failure");
    expect(decodeSequenced({ seq: -1 })).toBe("Failure");
    expect(decodeSequenced({ seq: 1.5 })).toBe("Failure");
    expect(decodeSequenced({ seq: "1" })).toBe("Failure");
    expect(decodeFromController({ _tag: "ack", lastAckedSeq: 0 })._tag).toBe("Failure");
    expect(decodeFromController({ _tag: "ack", lastAckedSeq: 1.5 })._tag).toBe("Failure");
    expect(decodeFromController({ _tag: "ack", lastAckedSeq: "1" })._tag).toBe("Failure");
  });
});

const buildProvisionMessage = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  ...(controllerMessages.find((message) => message._tag === "workspaceProvision") as Record<
    string,
    unknown
  >),
  ...overrides,
});

describe("the ids a machine uses as directory names", () => {
  it("accepts the identifiers the controller creates", () => {
    expect(decodeFromController(buildProvisionMessage({}))._tag).toBe("Success");
  });

  it("rejects anything that could be a path rather than a name", () => {
    // The runner joins these into paths under its storage directory, and a
    // dispose removes those paths.
    for (const workspaceId of ["../../etc", "a/b", "", "with space", ".."]) {
      expect(decodeFromController(buildProvisionMessage({ workspaceId }))._tag).toBe("Failure");
    }
    expect(
      decodeFromController({ _tag: "workspaceDispose", workspaceId: "../elsewhere" })._tag,
    ).toBe("Failure");
  });

  it("rejects an archived session whose harness home could leave the storage directory", () => {
    const dispose = (harnessHome: string) =>
      decodeFromController({
        _tag: "workspaceDispose",
        workspaceId: WORKSPACE_ID,
        archivedSessions: [{ harnessId: "claude-code", harnessHome, nativeSessionId: "native-1" }],
      })._tag;
    expect(dispose("providers/0199e0e7")).toBe("Success");
    expect(dispose("providers/../../etc")).toBe("Failure");
  });

  it("rejects a checkout whose resource or subdirectory could escape the workspace", () => {
    const buildProvisionWithCheckout = (
      checkout: Record<string, unknown>,
    ): Record<string, unknown> =>
      buildProvisionMessage({
        checkouts: [
          {
            ...((
              controllerMessages.find((message) => message._tag === "workspaceProvision") as {
                checkouts: ReadonlyArray<Record<string, unknown>>;
              }
            ).checkouts[0] ?? {}),
            ...checkout,
          },
        ],
      });
    expect(decodeFromController(buildProvisionWithCheckout({ subdirectory: "web" }))._tag).toBe(
      "Success",
    );
    expect(decodeFromController(buildProvisionWithCheckout({ subdirectory: "my.repo" }))._tag).toBe(
      "Success",
    );
    // A repository really can be called this, and a workspace can hold it.
    expect(decodeFromController(buildProvisionWithCheckout({ subdirectory: ".github" }))._tag).toBe(
      "Success",
    );
    // The controller refuses new checkouts named `.claude` and `.agents`, but a
    // workspace stored before that rule still has to decode.
    for (const subdirectory of [".claude", ".agents"]) {
      expect(decodeFromController(buildProvisionWithCheckout({ subdirectory }))._tag).toBe(
        "Success",
      );
    }
    for (const subdirectory of ["..", ".", "../web", "web/api", ".git", ".GIT", ""]) {
      expect(decodeFromController(buildProvisionWithCheckout({ subdirectory }))._tag).toBe(
        "Failure",
      );
    }
    expect(
      decodeFromController(buildProvisionWithCheckout({ resourceId: "../../cache" }))._tag,
    ).toBe("Failure");
    expect(decodeFromController(buildProvisionWithCheckout({ checkoutId: "a/b" }))._tag).toBe(
      "Failure",
    );
  });
});

describe("the bare messages", () => {
  it.each(["pong", "goodbye"])("gives %s nothing beyond its tag", (tag) => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(RunnerToController)({ _tag: tag, seq: 3 }),
    );
    expect(Object.keys(decoded)).toEqual(["_tag"]);
  });

  it("gives ping nothing beyond its tag", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(ControllerToRunner)({ _tag: "ping", seq: 3 }),
    );
    expect(Object.keys(decoded)).toEqual(["_tag"]);
  });
});

describe("the join answer", () => {
  const answer = {
    runnerId: "0199e0e7-1111-7000-8000-000000000000",
    name: "thalia",
    credential: "sqEs5ZE0Kk_1Rz9dJqjqxN9lHkGx2xhK1zC1tXqU2Yw",
    controllerIdentityId: "0199e0e7-2222-7000-8000-000000000000",
    controllerPublicKey: "IH5nqcbHvGUYs1n9y0sBnPGSNVYA3ZfCpZKDvXH7pqA=",
  } as const;

  const decode = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(JoinAnswer)(input));

  it("round-trips what the controller returns to a joining machine", () => {
    const decoded = decode(answer);
    expect(decoded._tag).toBe("Success");
    expect(Effect.runSync(Schema.encodeEffect(JoinAnswer)(answer))).toEqual(answer);
  });

  it("needs every field", () => {
    for (const key of Object.keys(answer)) {
      expect(decode(omitKey(answer, key))._tag, key).toBe("Failure");
    }
  });

  it("rejects a public key that is not standard base64, and a string that is too long", () => {
    // The URL-safe alphabet is a different encoding, and a key in it would
    // fail later as a signature that does not verify.
    expect(
      decode({ ...answer, controllerPublicKey: "IH5nqcbHvGUYs1n9-0sBnPGSNVYA3ZfCpZKDvXH7pqA=" })
        ._tag,
    ).toBe("Failure");
    expect(decode({ ...answer, credential: "x".repeat(513) })._tag).toBe("Failure");
    expect(decode({ ...answer, name: "" })._tag).toBe("Failure");
  });
});

describe("the messages a controller and the runner it started exchange over their pipes", () => {
  const decodeAnnouncement = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(LocalAnnouncement)(input));
  const decodeEnrolment = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(LocalEnrolment)(input));

  it("accepts the three things a child can announce, and nothing else", () => {
    const enrolled = { runnerId: "0199e0e7-1111-7000-8000-000000000000" };
    expect(decodeAnnouncement(enrolled)._tag).toBe("Success");
    expect(Effect.runSync(Schema.encodeEffect(LocalAnnouncement)(enrolled))).toEqual(enrolled);
    expect(decodeAnnouncement({ join: true })._tag).toBe("Success");
    // The last line of a child that failed, with the failure's message.
    expect(decodeAnnouncement({ failed: "this runner was retired" })._tag).toBe("Success");
    expect(decodeAnnouncement({ failed: "" })._tag).toBe("Failure");
    expect(decodeAnnouncement({ failed: "x".repeat(1001) })._tag).toBe("Failure");
    // An empty announcement, `join: false` or an empty runner id leaves the
    // controller unable to place the child, so none of them decodes.
    expect(decodeAnnouncement({})._tag).toBe("Failure");
    expect(decodeAnnouncement({ join: false })._tag).toBe("Failure");
    expect(decodeAnnouncement({ runnerId: "" })._tag).toBe("Failure");
  });

  it("returns where to join and the token to join with, both required", () => {
    const enrolment = { controllerUrl: "http://127.0.0.1:4937", token: "a-join-token" };
    expect(decodeEnrolment(enrolment)._tag).toBe("Success");
    expect(Effect.runSync(Schema.encodeEffect(LocalEnrolment)(enrolment))).toEqual(enrolment);
    for (const key of Object.keys(enrolment)) {
      expect(decodeEnrolment(omitKey(enrolment, key))._tag, key).toBe("Failure");
    }
    expect(decodeEnrolment({ ...enrolment, token: "" })._tag).toBe("Failure");
  });
});
