/**
 * Tests for every server-to-client request Codex declares (as of 0.171.0), each sent
 * to the scripted app-server: what the user is shown, what is sent back for
 * each decision, and what happens to a request the user never resolves. A
 * request with no reply leaves the turn hanging forever with no error, so the
 * tests check that a reply is sent as carefully as what it contains.
 *
 * Two mappings are approximate:
 *
 * - `item/permissions/requestApproval` has no decision enum, so a deny is an
 *   empty grant and nothing else: no `turn/interrupt`.
 * - `item/tool/requestUserInput` has no way to decline in its reply, so the
 *   cancel an interrupt sends is a JSON-RPC error reply.
 *
 * An `interrupt` on a session parked on a permissions request replies with
 * that row's deny mapping, because the row offers no `cancel`. The spec does
 * not cover this case. `request.resolved` still reports `cancel`, because the
 * interrupt is what ended the request.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { AnswerNotDelivered, MAX_FACT_LENGTH } from "@hercule/protocol";
import type { ApprovalDecision, HarnessEvent, QuestionAnswers } from "@hercule/protocol";
import {
  type Answered,
  startBusySession,
  cleanupHomes,
  GATEWAY_ENTRY,
  CWD,
  createDriving,
  SESSION,
  listSentParams,
  settle,
  SPEC,
  filterByTag,
  THREAD,
  TURN,
  waitUntil,
} from "./testing";

afterAll(cleanupHomes);

const ITEM = "0199e0e7-0000-7000-8000-0000000000e1";

const FILE_ITEM = "0199e0e7-0000-7000-8000-0000000000e2";

/** Codex uses both string and number request ids; both kinds are tested. */
const ID = 7;

/** The id of a second request in the same turn, which Codex sends without waiting for the first. */
const SECOND_ID = 8;

const STARTED_AT = 1789373122124;

type Run = Awaited<ReturnType<typeof startBusySession>>;

/**
 * Starts a session that was given the MCP Gateway, as every session with MCP
 * Servers is, with a running turn, and sends it one server request.
 */
const pushServerRequest = async (
  method: string,
  params: unknown,
  id: string | number = ID,
): Promise<Run> => {
  const run = await startBusySession({}, [GATEWAY_ENTRY]);
  run.server.push({ id, method, params });
  return run;
};

const awaitOpenedRequest = async (
  run: Run,
): Promise<Extract<HarnessEvent, { _tag: "request.opened" }>> => {
  await waitUntil("opened the request", () => filterByTag(run.seen, "request.opened").length === 1);
  return filterByTag(run.seen, "request.opened")[0]!;
};

const awaitAnswer = async (run: Run, id: string | number = ID): Promise<Answered> => {
  await waitUntil("answered the request", () => run.answered.some((written) => written.id === id));
  return run.answered.find((written) => written.id === id)!;
};

/** Returns how each resolved request was resolved: its decision, or its answers. */
const listResolutions = (run: Run): ReadonlyArray<unknown> =>
  filterByTag(run.seen, "request.resolved").map((event) =>
    "decision" in event ? event.decision : event.answers,
  );

/** Sends a request, resolves it with `decision`, and returns the run and the adapter's reply. */
const openAndAnswer = async (
  method: string,
  params: unknown,
  decision: ApprovalDecision,
): Promise<{ readonly run: Run; readonly answered: Answered }> => {
  const run = await pushServerRequest(method, params);
  const opened = await awaitOpenedRequest(run);
  await Effect.runPromise(
    run.adapter.respondToApprovalRequest(SESSION, opened.request.requestId, decision),
  );
  return { run, answered: await awaitAnswer(run) };
};

const COMMAND = "item/commandExecution/requestApproval";

const COMMAND_PARAMS = {
  kind: "command",
  threadId: THREAD,
  turnId: TURN,
  itemId: ITEM,
  startedAtMs: STARTED_AT,
  environmentId: null,
  command: "rm -rf build",
  cwd: CWD,
  commandActions: [],
};

const COMMAND_ANSWERS: ReadonlyArray<readonly [ApprovalDecision, string]> = [
  ["allow", "accept"],
  ["allow_always", "acceptForSession"],
  ["deny", "decline"],
  ["cancel", "cancel"],
];

describe("a command Codex wants to run", () => {
  it("shows the command, offers all four decisions, and maps each decision to Codex's reply", async () => {
    const shown = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    const opened = await awaitOpenedRequest(shown);
    expect(opened.sessionId).toBe(SESSION);
    expect(opened.request.kind).toBe("command_approval");
    expect(opened.request.itemId).toBe(ITEM);
    expect(opened.request.detail).toEqual({ command: "rm -rf build" });
    expect(opened.request).toMatchObject({
      decisions: ["allow", "allow_always", "deny", "cancel"],
    });

    for (const [decision, mapped] of COMMAND_ANSWERS) {
      const { run, answered } = await openAndAnswer(COMMAND, COMMAND_PARAMS, decision);
      expect(answered.result, decision).toEqual({ decision: mapped });
      expect(answered.error, decision).toBeUndefined();
      const resolved = filterByTag(run.seen, "request.resolved");
      expect(resolved, decision).toHaveLength(1);
      expect(resolved[0], decision).toMatchObject({ decision });
      expect(resolved[0]?.requestId, decision).toBe(
        filterByTag(run.seen, "request.opened")[0]?.request.requestId,
      );
    }
  });
});

const FILE_CHANGE = "item/fileChange/requestApproval";

const FILE_CHANGE_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  itemId: FILE_ITEM,
  startedAtMs: STARTED_AT,
  reason: null,
  grantRoot: null,
};

/**
 * The request's params carry no paths (see `FileChangeRequestApprovalParams`).
 * They are in the file change item, which arrives before the request.
 */
const FILE_ITEM_STARTED = {
  method: "item/started",
  params: {
    threadId: THREAD,
    turnId: TURN,
    item: {
      type: "fileChange",
      id: FILE_ITEM,
      status: "inProgress",
      changes: [
        { path: "/tmp/work/a.ts", kind: "update", diff: "" },
        { path: "/tmp/work/b.ts", kind: "add", diff: "" },
      ],
    },
  },
};

const FILE_ANSWERS: ReadonlyArray<readonly [ApprovalDecision, string]> = [
  ["allow", "accept"],
  ["allow_always", "acceptForSession"],
  ["deny", "decline"],
  ["cancel", "cancel"],
];

describe("a file change Codex wants to write", () => {
  it("shows item paths (truncating over-long paths) and maps all four decisions", async () => {
    const longRun = await startBusySession();
    const long = `/${"a".repeat(600)}`;
    longRun.server.push({
      ...FILE_ITEM_STARTED,
      params: {
        ...FILE_ITEM_STARTED.params,
        item: {
          ...FILE_ITEM_STARTED.params.item,
          changes: [{ path: long, kind: "add", diff: "" }],
        },
      },
    });
    await waitUntil(
      "reported the item",
      () => filterByTag(longRun.seen, "item.started").length === 1,
    );
    longRun.server.push({ id: ID, method: FILE_CHANGE, params: FILE_CHANGE_PARAMS });
    expect((await awaitOpenedRequest(longRun)).request.detail, "over-long path").toEqual({
      paths: [`${long.slice(0, 511)}…`],
    });

    const normalRun = await startBusySession();
    normalRun.server.push(FILE_ITEM_STARTED);
    await waitUntil(
      "reported the item",
      () => filterByTag(normalRun.seen, "item.started").length === 1,
    );
    normalRun.server.push({ id: ID, method: FILE_CHANGE, params: FILE_CHANGE_PARAMS });
    const opened = await awaitOpenedRequest(normalRun);
    expect(opened.request.kind).toBe("file_change_approval");
    expect(opened.request.itemId).toBe(FILE_ITEM);
    expect(opened.request.detail).toEqual({ paths: ["/tmp/work/a.ts", "/tmp/work/b.ts"] });
    expect(opened.request).toMatchObject({
      decisions: ["allow", "allow_always", "deny", "cancel"],
    });

    for (const [decision, mapped] of FILE_ANSWERS) {
      const { run, answered } = await openAndAnswer(FILE_CHANGE, FILE_CHANGE_PARAMS, decision);
      expect(answered.result, decision).toEqual({ decision: mapped });
      expect(listResolutions(run), decision).toEqual([decision]);
    }
  });
});

const PERMISSIONS = "item/permissions/requestApproval";

/** Both parts are set, so "the requested profile" has only one meaning. */
const PROFILE = {
  network: { enabled: true },
  fileSystem: { read: ["/tmp/work"], write: ["/tmp/work"] },
};

const PERMISSIONS_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  itemId: ITEM,
  environmentId: null,
  startedAtMs: STARTED_AT,
  cwd: CWD,
  reason: "the tool needs the network",
  permissions: PROFILE,
};

describe("the permissions Codex asks to be granted", () => {
  it("shows a tool approval without cancel and maps allow, allow_always, and deny without interrupting", async () => {
    const shown = await pushServerRequest(PERMISSIONS, PERMISSIONS_PARAMS);
    const opened = await awaitOpenedRequest(shown);
    expect(opened.request.kind).toBe("tool_approval");
    expect(opened.request.detail).toEqual({ toolName: "permissions" });
    expect(opened.request).toMatchObject({ decisions: ["allow", "allow_always", "deny"] });

    const allowed = await openAndAnswer(PERMISSIONS, PERMISSIONS_PARAMS, "allow");
    expect(allowed.answered.result, "allow").toEqual({ permissions: PROFILE, scope: "turn" });

    const always = await openAndAnswer(PERMISSIONS, PERMISSIONS_PARAMS, "allow_always");
    expect(always.answered.result, "allow_always").toEqual({
      permissions: PROFILE,
      scope: "session",
    });

    const denied = await openAndAnswer(PERMISSIONS, PERMISSIONS_PARAMS, "deny");
    expect(denied.answered.result, "deny").toEqual({ permissions: {}, scope: "turn" });
    await settle();
    expect(listSentParams(denied.run.requests, "turn/interrupt"), "deny no interrupt").toEqual([]);
    expect(listResolutions(denied.run), "deny resolution").toEqual(["deny"]);
  });
});

const ELICITATION = "mcpServer/elicitation/request";

const ELICITATION_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  serverName: "linear",
  mode: "form",
  _meta: null,
  message: "Which team should this go to?",
  requestedSchema: { type: "object", properties: {}, required: [] },
};

/** The question Codex asks before it runs a tool of an MCP server, as seen on Codex 0.171.0. */
const TOOL_CALL_ELICITATION_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  serverName: "tools",
  mode: "form",
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    tool_name: "sentry__search_issues",
    tool_description: "Searches Sentry issues",
    tool_params: {},
    tool_params_display: [],
    tool_annotations: { readOnlyHint: true },
  },
  message: 'Allow the tools MCP server to run tool "sentry__search_issues"?',
  requestedSchema: { type: "object", properties: {} },
};

const ELICITATION_ANSWERS: ReadonlyArray<readonly [ApprovalDecision, unknown]> = [
  ["allow", { action: "accept", content: null }],
  ["deny", { action: "decline" }],
  ["cancel", { action: "cancel" }],
];

describe("an MCP server asking its own question", () => {
  it("shows server-named tool approval without allow_always and maps allow, deny, and cancel", async () => {
    const shown = await pushServerRequest(ELICITATION, ELICITATION_PARAMS);
    const opened = await awaitOpenedRequest(shown);
    expect(opened.request.kind).toBe("tool_approval");
    expect(opened.request.detail).toEqual({ toolName: "linear" });
    expect(opened.request).toMatchObject({ decisions: ["allow", "deny", "cancel"] });

    for (const [decision, mapped] of ELICITATION_ANSWERS) {
      const { run, answered } = await openAndAnswer(ELICITATION, ELICITATION_PARAMS, decision);
      expect(answered.result, decision).toMatchObject(mapped as Record<string, unknown>);
      expect(listResolutions(run), decision).toEqual([decision]);
    }
  });
});

describe("Codex asking to run a tool of an MCP server", () => {
  it("formats gateway, hashed, non-gateway, over-long, and unnamed MCP tool names", async () => {
    const gateway = await awaitOpenedRequest(
      await pushServerRequest(ELICITATION, TOOL_CALL_ELICITATION_PARAMS),
    );
    expect(gateway.request.kind).toBe("tool_approval");
    expect(gateway.request.detail).toEqual({ toolName: "mcp__tools__sentry__search_issues" });
    expect(gateway.request).toMatchObject({ decisions: ["allow", "deny", "cancel"] });

    for (const tool of ["notion__search_pages_f33805", "notion__search_pages_52ac82"]) {
      const hashed = await awaitOpenedRequest(
        await pushServerRequest(ELICITATION, {
          ...TOOL_CALL_ELICITATION_PARAMS,
          _meta: { ...TOOL_CALL_ELICITATION_PARAMS._meta, tool_name: tool },
        }),
      );
      expect(hashed.request.detail, tool).toEqual({ toolName: `mcp__tools__${tool}` });
    }

    const otherServer = await awaitOpenedRequest(
      await pushServerRequest(ELICITATION, {
        ...TOOL_CALL_ELICITATION_PARAMS,
        serverName: "tools__sentry",
        _meta: { ...TOOL_CALL_ELICITATION_PARAMS._meta, tool_name: "whoami" },
      }),
    );
    expect(otherServer.request.detail, "non-gateway server").toEqual({
      toolName: "tools__sentry/whoami",
    });

    const overlong = await awaitOpenedRequest(
      await pushServerRequest(ELICITATION, {
        ...TOOL_CALL_ELICITATION_PARAMS,
        _meta: { ...TOOL_CALL_ELICITATION_PARAMS._meta, tool_name: "x".repeat(10_000) },
      }),
    );
    const toolName = (overlong.request.detail as { readonly toolName: string }).toolName;
    expect(toolName.startsWith("mcp__tools__xxx"), "overlong prefix").toBe(true);
    expect(toolName.length, "overlong capped").toBeLessThanOrEqual(MAX_FACT_LENGTH);

    const unnamed = await awaitOpenedRequest(
      await pushServerRequest(ELICITATION, {
        threadId: THREAD,
        turnId: TURN,
        serverName: "tools",
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          tool_description: "Searches Sentry issues.",
          tool_params: {},
          tool_params_display: [],
        },
        message: 'Allow the tools MCP server to run tool "sentry__search_issues"?',
        requestedSchema: { type: "object", properties: {} },
      }),
    );
    expect(unnamed.request.kind, "unnamed kind").toBe("tool_approval");
    expect(unnamed.request.detail, "unnamed detail").toEqual({ toolName: "tools" });
    expect(unnamed.request, "unnamed decisions").toMatchObject({
      decisions: ["allow", "deny", "cancel"],
    });
  });

  /** Starts the MCP tool call item Codex reports just before it asks about the call. */
  const startMcpCall = (run: Run, itemId: string, tool: string, server = "tools"): void =>
    run.server.push({
      method: "item/started",
      params: {
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: STARTED_AT,
        item: {
          type: "mcpToolCall",
          id: itemId,
          server,
          tool,
          status: "inProgress",
          arguments: {},
          appContext: null,
        },
      },
    });

  const askAboutCall = async (calls: ReadonlyArray<readonly [string, string]>, params: unknown) => {
    const run = await startBusySession();
    for (const [itemId, tool] of calls) startMcpCall(run, itemId, tool);
    run.server.push({ id: ID, method: ELICITATION, params });
    return (await awaitOpenedRequest(run)).request;
  };

  it("correlates elicitation itemId to a unique matching running call and falls back to turnId otherwise", async () => {
    expect(
      (
        await askAboutCall(
          [
            ["call-other", "sentry__whoami"],
            ["call-search", "sentry__search_issues"],
          ],
          TOOL_CALL_ELICITATION_PARAMS,
        )
      ).itemId,
      "unique match",
    ).toBe("call-search");

    expect(
      (
        await askAboutCall(
          [
            ["call-underscore", "notion__search_pages"],
            ["call-hashed", "notion__search_pages_f33805"],
          ],
          {
            ...TOOL_CALL_ELICITATION_PARAMS,
            _meta: {
              ...TOOL_CALL_ELICITATION_PARAMS._meta,
              tool_name: "notion__search_pages_f33805",
            },
          },
        )
      ).itemId,
      "hashed sibling",
    ).toBe("call-hashed");

    expect(
      (
        await askAboutCall([["call-search", "sentry__search_issues"]], {
          ...TOOL_CALL_ELICITATION_PARAMS,
          _meta: { ...TOOL_CALL_ELICITATION_PARAMS._meta, tool_name: undefined },
        })
      ).itemId,
      "no tool_name",
    ).toBe(TURN);

    expect(
      (
        await askAboutCall(
          [
            ["call-1", "sentry__search_issues"],
            ["call-2", "sentry__search_issues"],
          ],
          TOOL_CALL_ELICITATION_PARAMS,
        )
      ).itemId,
      "ambiguous match",
    ).toBe(TURN);

    expect(
      (await askAboutCall([["call-other", "sentry__whoami"]], TOOL_CALL_ELICITATION_PARAMS)).itemId,
      "no match",
    ).toBe(TURN);

    const completedRun = await startBusySession();
    startMcpCall(completedRun, "call-done", "sentry__search_issues");
    completedRun.server.push({
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: TURN,
        completedAtMs: STARTED_AT,
        item: {
          type: "mcpToolCall",
          id: "call-done",
          server: "tools",
          tool: "sentry__search_issues",
          status: "completed",
          arguments: {},
          appContext: null,
        },
      },
    });
    completedRun.server.push({ id: ID, method: ELICITATION, params: TOOL_CALL_ELICITATION_PARAMS });
    expect((await awaitOpenedRequest(completedRun)).request.itemId, "already completed").toBe(TURN);

    expect(
      (
        await askAboutCall([["call-search", "sentry__search_issues"]], {
          ...ELICITATION_PARAMS,
          serverName: "tools",
        })
      ).itemId,
      "form elicitation",
    ).toBe(TURN);
  });
});

const USER_INPUT = "item/tool/requestUserInput";

const USER_INPUT_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  itemId: ITEM,
  isBlocking: true,
  autoResolutionMs: null,
  questions: [
    {
      id: "q1",
      header: "Deploy target",
      question: "Which environment should this go to?",
      isOther: false,
      isSecret: false,
      options: [
        { label: "staging", description: "the shared one" },
        { label: "production", description: "the real one" },
      ],
    },
  ],
};

const DECLINED = { code: -32603, message: "declined by the user" };

/** Sends a question, resolves it with `answers`, and returns the run and the adapter's reply. */
const openAndAnswerQuestion = async (
  params: unknown,
  answers: QuestionAnswers,
): Promise<{ readonly run: Run; readonly answered: Answered }> => {
  const run = await pushServerRequest(USER_INPUT, params);
  const opened = await awaitOpenedRequest(run);
  await Effect.runPromise(
    run.adapter.respondToQuestion(SESSION, opened.request.requestId, answers, SPEC.modelSelection),
  );
  return { run, answered: await awaitAnswer(run) };
};

/** Two questions, so a test can tell which answer went to which question id. */
const TWO_QUESTIONS_PARAMS = {
  ...USER_INPUT_PARAMS,
  questions: [
    USER_INPUT_PARAMS.questions[0],
    {
      id: "q2",
      header: "Reason",
      question: "Why deploy now?",
      isOther: true,
      isSecret: false,
      options: null,
    },
  ],
};

describe("a question the agent asks the user", () => {
  it("opens as a question without decisions, ignores approval decisions, replies with answers without interrupting, and coexists with concurrent approvals", async () => {
    const shown = await pushServerRequest(USER_INPUT, USER_INPUT_PARAMS);
    const opened = await awaitOpenedRequest(shown);
    expect(opened.request.kind).toBe("question");
    expect(opened.request.itemId).toBe(ITEM);
    expect(opened.request.detail).toEqual({
      questions: [
        {
          header: "Deploy target",
          question: "Which environment should this go to?",
          multiSelect: false,
          options: [
            { label: "staging", description: "the shared one" },
            { label: "production", description: "the real one" },
          ],
        },
      ],
    });
    expect(opened.request).not.toHaveProperty("decisions");

    for (const decision of ["deny", "cancel"] as const) {
      const run = await pushServerRequest(USER_INPUT, USER_INPUT_PARAMS);
      const req = await awaitOpenedRequest(run);
      await Effect.runPromise(
        run.adapter.respondToApprovalRequest(SESSION, req.request.requestId, decision),
      );
      await settle();
      expect(run.answered, decision).toEqual([]);
      expect(filterByTag(run.seen, "request.resolved"), decision).toEqual([]);
      expect(listSentParams(run.requests, "turn/interrupt"), decision).toEqual([]);
    }

    const answers: QuestionAnswers = { "Deploy target": ["staging"], Reason: "the fix is urgent" };
    const two = await openAndAnswerQuestion(TWO_QUESTIONS_PARAMS, answers);
    expect(two.answered.result, "two questions reply").toEqual({
      answers: {
        q1: { answers: ["staging"] },
        q2: { answers: ["the fix is urgent"] },
      },
    });
    expect(two.answered.error).toBeUndefined();
    expect(listResolutions(two.run), "resolution carries answers").toEqual([answers]);
    await settle();
    expect(listSentParams(two.run.requests, "turn/interrupt"), "no interrupt").toEqual([]);
    expect(filterByTag(two.run.seen, "turn.completed"), "turn continues").toEqual([]);

    const concurrent = await pushServerRequest(USER_INPUT, USER_INPUT_PARAMS);
    concurrent.server.push({ id: SECOND_ID, method: COMMAND, params: COMMAND_PARAMS });
    await settle();
    await waitUntil(
      "opened both requests",
      () => filterByTag(concurrent.seen, "request.opened").length === 2,
    );
    const question = filterByTag(concurrent.seen, "request.opened")[0]!;
    await Effect.runPromise(
      concurrent.adapter.respondToQuestion(
        SESSION,
        question.request.requestId,
        { "Deploy target": "production" },
        SPEC.modelSelection,
      ),
    );
    expect((await awaitAnswer(concurrent, ID)).result, "concurrent question answer").toEqual({
      answers: { q1: { answers: ["production"] } },
    });
    expect(filterByTag(concurrent.seen, "request.opened")[1]?.request.kind).toBe(
      "command_approval",
    );
  });

  it("refuses respondToQuestion for approval requests, fallback tool approvals, and already-answered questions", async () => {
    const approvalRun = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    const approvalReq = await awaitOpenedRequest(approvalRun);
    const approvalFail = await Effect.runPromise(
      Effect.flip(
        approvalRun.adapter.respondToQuestion(
          SESSION,
          approvalReq.request.requestId,
          { "Deploy target": "staging" },
          SPEC.modelSelection,
        ),
      ),
    );
    expect(approvalFail, "approval request").toBeInstanceOf(AnswerNotDelivered);
    await settle();
    expect(approvalRun.answered).toEqual([]);
    expect(filterByTag(approvalRun.seen, "request.resolved")).toEqual([]);

    const fallbackRun = await pushServerRequest(USER_INPUT, {
      ...USER_INPUT_PARAMS,
      questions: [{ ...USER_INPUT_PARAMS.questions[0], header: "" }],
    });
    const fallbackReq = await awaitOpenedRequest(fallbackRun);
    const fallbackFail = await Effect.runPromise(
      Effect.flip(
        fallbackRun.adapter.respondToQuestion(
          SESSION,
          fallbackReq.request.requestId,
          { "Deploy target": "staging" },
          SPEC.modelSelection,
        ),
      ),
    );
    expect(fallbackFail, "fallback tool approval").toBeInstanceOf(AnswerNotDelivered);
    await settle();
    expect(fallbackRun.answered).toEqual([]);
    expect(filterByTag(fallbackRun.seen, "request.resolved")).toEqual([]);

    const alreadyRun = await pushServerRequest(USER_INPUT, USER_INPUT_PARAMS);
    const alreadyReq = await awaitOpenedRequest(alreadyRun);
    const ans = { "Deploy target": "staging" };
    await Effect.runPromise(
      alreadyRun.adapter.respondToQuestion(
        SESSION,
        alreadyReq.request.requestId,
        ans,
        SPEC.modelSelection,
      ),
    );
    const duplicateFail = await Effect.runPromise(
      Effect.flip(
        alreadyRun.adapter.respondToQuestion(
          SESSION,
          alreadyReq.request.requestId,
          ans,
          SPEC.modelSelection,
        ),
      ),
    );
    expect(duplicateFail, "already answered").toBeInstanceOf(AnswerNotDelivered);
  });

  it("handles secret questions, optionless questions, duplicate headers/ids, and unreadable question fallback", async () => {
    const secret = await awaitOpenedRequest(
      await pushServerRequest(USER_INPUT, {
        ...USER_INPUT_PARAMS,
        questions: [{ ...USER_INPUT_PARAMS.questions[0], isSecret: true }],
      }),
    );
    expect(secret.request.detail, "secret question").toEqual({
      questions: [
        {
          header: "Deploy target",
          question: "Which environment should this go to?",
          multiSelect: false,
          options: [
            { label: "staging", description: "the shared one" },
            { label: "production", description: "the real one" },
          ],
          secret: true,
        },
      ],
    });

    const optionless = await awaitOpenedRequest(
      await pushServerRequest(USER_INPUT, {
        ...USER_INPUT_PARAMS,
        questions: [TWO_QUESTIONS_PARAMS.questions[1]],
      }),
    );
    expect(optionless.request.detail, "no options").toEqual({
      questions: [
        { header: "Reason", question: "Why deploy now?", multiSelect: false, options: [] },
      ],
    });

    const dupHeader = await openAndAnswerQuestion(
      {
        ...USER_INPUT_PARAMS,
        questions: [
          USER_INPUT_PARAMS.questions[0],
          { ...TWO_QUESTIONS_PARAMS.questions[1], header: "Deploy target" },
        ],
      },
      { "Deploy target": "staging", "Deploy target (2)": "now" },
    );
    const dupHeaderOpened = filterByTag(dupHeader.run.seen, "request.opened")[0];
    expect(
      dupHeaderOpened?.request.kind === "question"
        ? dupHeaderOpened.request.detail.questions.map((question) => question.header)
        : [],
      "duplicate header numbered",
    ).toEqual(["Deploy target", "Deploy target (2)"]);
    expect(dupHeader.answered.result, "duplicate header routed").toEqual({
      answers: { q1: { answers: ["staging"] }, q2: { answers: ["now"] } },
    });

    const dupId = await openAndAnswerQuestion(
      {
        ...USER_INPUT_PARAMS,
        questions: [
          USER_INPUT_PARAMS.questions[0],
          { ...TWO_QUESTIONS_PARAMS.questions[1], id: "q1" },
        ],
      },
      { "Deploy target": "staging" },
    );
    const dupIdOpened = filterByTag(dupId.run.seen, "request.opened")[0];
    expect(
      dupIdOpened?.request.kind === "question"
        ? dupIdOpened.request.detail.questions.map((question) => question.header)
        : [],
      "duplicate id dropped",
    ).toEqual(["Deploy target"]);
    expect(dupId.answered.result, "duplicate id reply").toEqual({
      answers: { q1: { answers: ["staging"] } },
    });

    const fallbackParams = {
      ...USER_INPUT_PARAMS,
      questions: [{ ...USER_INPUT_PARAMS.questions[0], header: "" }],
    };
    const fallbackOpened = await awaitOpenedRequest(
      await pushServerRequest(USER_INPUT, fallbackParams),
    );
    expect(fallbackOpened.request.kind, "fallback kind").toBe("tool_approval");
    expect(fallbackOpened.request.detail, "fallback detail").toEqual({
      toolName: "requestUserInput",
    });
    expect(fallbackOpened.request, "fallback decisions").toMatchObject({
      decisions: ["deny", "cancel"],
    });

    const deniedFallback = await openAndAnswer(USER_INPUT, fallbackParams, "deny");
    expect(deniedFallback.answered.error, "fallback deny error").toEqual(DECLINED);
    await settle();
    expect(listSentParams(deniedFallback.run.requests, "turn/interrupt")).toEqual([]);
    expect(listResolutions(deniedFallback.run)).toEqual(["deny"]);
  });
});

const TOOL_CALL = "item/tool/call";

const TOOL_CALL_PARAMS = {
  threadId: THREAD,
  turnId: TURN,
  callId: "call-1",
  namespace: null,
  tool: "search",
  arguments: { query: "hercule" },
};

const INVENTED = "codex/somethingThisBuildHasNeverSeen";

const METHOD_NOT_FOUND = -32601;

const MODE_ROWS = [
  ["approval-required", "untrusted", "read-only", "user"],
  ["auto-accept-edits", "on-request", "workspace-write", "user"],
  ["auto", "on-request", "workspace-write", "auto_review"],
  ["full-access", "never", "danger-full-access", "user"],
] as const;

describe("dynamic tools, unhandled requests, and access modes", () => {
  it("declines dynamic tools immediately and rejects unknown or unhandled methods without opening requests", async () => {
    const dynamicRun = await pushServerRequest(TOOL_CALL, TOOL_CALL_PARAMS);
    const dynamicAnswered = await awaitAnswer(dynamicRun);
    expect(dynamicAnswered.result, "dynamic tool").toEqual({
      contentItems: [{ type: "inputText", text: "Hercule does not host dynamic tools" }],
      success: false,
    });
    await settle();
    expect(filterByTag(dynamicRun.seen, "request.opened")).toEqual([]);
    expect(filterByTag(dynamicRun.seen, "request.resolved")).toEqual([]);

    const unknownRun = await pushServerRequest(INVENTED, { threadId: THREAD }, "req-a");
    const unknownAnswered = await awaitAnswer(unknownRun, "req-a");
    expect(unknownAnswered.id, "string id preserved").toBe("req-a");
    expect(unknownAnswered.error?.code, "unknown method error").toBe(METHOD_NOT_FOUND);
    expect(unknownAnswered.result).toBeUndefined();
    await settle();
    const warnings = filterByTag(unknownRun.seen, "runtime.warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain(INVENTED);
    expect(filterByTag(unknownRun.seen, "request.opened")).toEqual([]);

    for (const method of [
      "account/chatgptAuthTokens/refresh",
      "attestation/generate",
      "applyPatchApproval",
      "execCommandApproval",
    ]) {
      const run = await pushServerRequest(method, { threadId: THREAD });
      const answered = await awaitAnswer(run);
      expect(answered.error?.code, method).toBe(METHOD_NOT_FOUND);
      expect(filterByTag(run.seen, "request.opened"), method).toEqual([]);
    }
  });

  it("maps each access mode to Codex approvalPolicy, sandbox, and approvalsReviewer", async () => {
    for (const [mode, approvalPolicy, sandbox, approvalsReviewer] of MODE_ROWS) {
      const run = createDriving();
      await Effect.runPromise(
        run.adapter.startSession(SESSION, { ...SPEC, accessMode: mode }, run.ctx),
      );
      const opened = listSentParams(run.requests, "thread/start");
      expect(opened, mode).toHaveLength(1);
      expect(opened[0], mode).toMatchObject({ approvalPolicy, sandbox, approvalsReviewer });
    }
  });
});

describe("an approval resolved while the turn is still running", () => {
  it("replies to Codex, reports the request as resolved, and leaves the turn running", async () => {
    const run = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    const opened = await awaitOpenedRequest(run);

    expect(await Effect.runPromise(run.adapter.listSessions)).toEqual([
      { sessionId: SESSION, nativeSessionId: THREAD, providerAccountId: SPEC.providerAccountId },
    ]);

    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, opened.request.requestId, "allow"),
    );

    expect((await awaitAnswer(run)).result).toEqual({ decision: "accept" });
    expect(listResolutions(run)).toEqual(["allow"]);
    // The turn is still running: an input now steers it rather than starting
    // a second turn beside it.
    const sent = await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "carry on" }));
    expect(sent).toEqual({ turnId: TURN, delivery: "steered" });
    expect(filterByTag(run.seen, "turn.completed")).toEqual([]);
  });
});

describe("a second request Codex sends before the first is resolved", () => {
  const SECOND_PARAMS = { ...COMMAND_PARAMS, itemId: FILE_ITEM, command: "rm -rf dist" };

  it("opens both at once and accepts answers in reverse order", async () => {
    const run = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    run.server.push({ id: SECOND_ID, method: COMMAND, params: SECOND_PARAMS });
    await waitUntil(
      "opened both requests",
      () => filterByTag(run.seen, "request.opened").length === 2,
    );
    const [first, second] = filterByTag(run.seen, "request.opened");
    expect(run.answered).toEqual([]);
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, second!.request.requestId, "deny"),
    );
    expect((await awaitAnswer(run, SECOND_ID)).result).toEqual({ decision: "decline" });
    expect(run.answered.some((reply) => reply.id === ID)).toBe(false);
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, first!.request.requestId, "allow_always"),
    );
    expect((await awaitAnswer(run, ID)).result).toEqual({ decision: "acceptForSession" });
    expect(listResolutions(run)).toEqual(["deny", "allow_always"]);
    expect(filterByTag(run.seen, "request.resolved").map((event) => event.requestId)).toEqual([
      second!.request.requestId,
      first!.request.requestId,
    ]);
  });

  it("cancels every open Request when the session is interrupted", async () => {
    const run = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    run.server.push({ id: SECOND_ID, method: COMMAND, params: SECOND_PARAMS });
    await waitUntil(
      "opened both requests",
      () => filterByTag(run.seen, "request.opened").length === 2,
    );
    await Effect.runPromise(run.adapter.interrupt(SESSION));
    expect((await awaitAnswer(run, ID)).result).toEqual({ decision: "cancel" });
    expect((await awaitAnswer(run, SECOND_ID)).result).toEqual({ decision: "cancel" });
    expect(filterByTag(run.seen, "request.resolved")).toHaveLength(2);
    expect(listResolutions(run)).toEqual(["cancel", "cancel"]);
  });

  it("cancels the asker's other Request while leaving its sibling's approval open", async () => {
    const childId = "0199e0e7-0000-7000-8000-0000000000b1";
    const run = await startBusySession({
      "thread/read": () => ({ thread: { id: childId, parentThreadId: THREAD } }),
    });
    run.server.push({
      method: "turn/started",
      params: {
        threadId: childId,
        turn: { id: "child-turn", status: "inProgress", items: [], itemsView: "full" },
      },
    });
    run.server.push({ id: ID, method: COMMAND, params: COMMAND_PARAMS });
    run.server.push({ id: SECOND_ID, method: COMMAND, params: SECOND_PARAMS });
    run.server.push({
      id: "sibling-approval",
      method: COMMAND,
      params: {
        ...COMMAND_PARAMS,
        threadId: childId,
        turnId: "child-turn",
        itemId: "sibling-item",
      },
    });
    await waitUntil(
      "opened both asker Requests and sibling approval",
      () => filterByTag(run.seen, "request.opened").length === 3,
    );
    const opened = filterByTag(run.seen, "request.opened");
    const own = opened.filter((event) => event.subagentId === undefined);
    const sibling = opened.find((event) => event.subagentId === childId)!;
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, own[0]!.request.requestId, "cancel"),
    );
    expect(run.answered).toEqual([
      { id: ID, result: { decision: "cancel" } },
      { id: SECOND_ID, result: { decision: "cancel" } },
    ]);
    expect(filterByTag(run.seen, "request.resolved").map((event) => event.requestId)).toEqual(
      own.map((event) => event.request.requestId),
    );
    expect(listSentParams(run.requests, "turn/interrupt")).toEqual([]);
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, sibling.request.requestId, "allow"),
    );
    expect((await awaitAnswer(run, "sibling-approval")).result).toEqual({ decision: "accept" });
  });

  it("keeps late Requests of the cancelled turn cancelled while later turns and other agents can work", async () => {
    const child = "0199e0e7-0000-7000-8000-0000000000b1";
    const descendant = "0199e0e7-0000-7000-8000-0000000000b2";
    const sibling = "0199e0e7-0000-7000-8000-0000000000b3";
    const run = await startBusySession({
      "thread/read": (params) => {
        const { threadId } = params as { threadId: string };
        return {
          thread: { id: threadId, parentThreadId: threadId === descendant ? child : THREAD },
        };
      },
    });
    const pushTurn = (threadId: string, turnId: string, status = "inProgress") =>
      run.server.push({
        method: status === "inProgress" ? "turn/started" : "turn/completed",
        params: { threadId, turn: { id: turnId, status, items: [], itemsView: "full" } },
      });
    const pushApproval = (threadId: string, turnId: string, id: string) =>
      run.server.push({
        id,
        method: COMMAND,
        params: { ...COMMAND_PARAMS, threadId, turnId, itemId: id },
      });
    for (const id of [child, descendant, sibling]) {
      pushTurn(id, id);
      pushApproval(id, id, id);
    }
    await waitUntil(
      "opened asker, descendant and sibling approvals",
      () => filterByTag(run.seen, "request.opened").length === 3,
    );
    const opened = filterByTag(run.seen, "request.opened");
    const asker = opened.find((event) => event.subagentId === child)!;
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, asker.request.requestId, "cancel"),
    );
    pushApproval(child, child, "late-approval");
    await waitUntil(
      "opened the late approval",
      () => filterByTag(run.seen, "request.opened").length === 4,
    );
    const late = filterByTag(run.seen, "request.opened")[3]!;
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, late.request.requestId, "allow"),
    );
    expect(run.answered).toEqual([
      { id: child, result: { decision: "cancel" } },
      { id: "late-approval", result: { decision: "cancel" } },
    ]);
    expect(filterByTag(run.seen, "request.resolved").map((event) => event.requestId)).toEqual([
      asker.request.requestId,
      late.request.requestId,
    ]);
    pushTurn(child, child, "interrupted");
    pushTurn(child, "new-turn");
    pushApproval(child, "new-turn", "new-approval");
    await waitUntil(
      "opened the subsequent turn's approval",
      () => filterByTag(run.seen, "request.opened").length === 5,
    );
    const current = filterByTag(run.seen, "request.opened")[4]!;
    await Effect.runPromise(
      run.adapter.respondToApprovalRequest(SESSION, current.request.requestId, "allow"),
    );
    for (const event of opened.filter((event) => event.subagentId !== child))
      await Effect.runPromise(
        run.adapter.respondToApprovalRequest(SESSION, event.request.requestId, "allow"),
      );
    expect(run.answered.slice(2)).toEqual([
      { id: "new-approval", result: { decision: "accept" } },
      ...opened
        .filter((event) => event.subagentId !== child)
        .map((event) => ({ id: event.subagentId, result: { decision: "accept" } })),
    ]);
    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
  });
});

describe("interrupting a session that is parked on a request", () => {
  it("cancels command, question (via error reply), and permissions (via empty grant) requests and interrupts the turn", async () => {
    const cmdRun = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    const cmdOpened = await awaitOpenedRequest(cmdRun);
    await Effect.runPromise(cmdRun.adapter.interrupt(SESSION));
    expect((await awaitAnswer(cmdRun)).result, "command cancel").toEqual({ decision: "cancel" });
    expect(filterByTag(cmdRun.seen, "request.resolved"), "command resolved").toMatchObject([
      { requestId: cmdOpened.request.requestId, decision: "cancel" },
    ]);
    expect(listSentParams(cmdRun.requests, "turn/interrupt"), "command interrupt").toEqual([
      { threadId: THREAD, turnId: TURN },
    ]);

    const qRun = await pushServerRequest(USER_INPUT, USER_INPUT_PARAMS);
    const qOpened = await awaitOpenedRequest(qRun);
    await Effect.runPromise(qRun.adapter.interrupt(SESSION));
    expect((await awaitAnswer(qRun)).error, "question error").toEqual(DECLINED);
    expect(filterByTag(qRun.seen, "request.resolved")[0], "question resolved").toMatchObject({
      requestId: qOpened.request.requestId,
      decision: "cancel",
    });
    expect(listSentParams(qRun.requests, "turn/interrupt"), "question interrupt").toEqual([
      { threadId: THREAD, turnId: TURN },
    ]);

    const permRun = await pushServerRequest(PERMISSIONS, PERMISSIONS_PARAMS);
    await awaitOpenedRequest(permRun);
    await Effect.runPromise(permRun.adapter.interrupt(SESSION));
    expect((await awaitAnswer(permRun)).result, "permissions empty grant").toEqual({
      permissions: {},
      scope: "turn",
    });
    expect(listResolutions(permRun), "permissions resolved").toEqual(["cancel"]);
    expect(listSentParams(permRun.requests, "turn/interrupt"), "permissions interrupt").toEqual([
      { threadId: THREAD, turnId: TURN },
    ]);
  });
});

/** The standard JSON-RPC code for an invalid request, which Codex also uses. */
const INVALID_REQUEST = -32600;

const OTHER_THREAD = "0199e0e7-0000-7000-8000-0000000000e9";

describe("unreadable requests, subagent discovery via approval, and turn-ended requests", () => {
  it("rejects unreadable handled requests while keeping the stream alive, and discovers subagents via approval", async () => {
    const badRun = await startBusySession();
    badRun.server.push({
      id: "req-b",
      method: FILE_CHANGE,
      params: { threadId: THREAD, turnId: TURN },
    });
    expect((await awaitAnswer(badRun, "req-b")).error?.code, "invalid request").toBe(
      INVALID_REQUEST,
    );
    expect(filterByTag(badRun.seen, "request.opened")).toEqual([]);
    badRun.server.push({ id: ID, method: COMMAND, params: COMMAND_PARAMS });
    expect((await awaitOpenedRequest(badRun)).request.kind, "stream stays alive").toBe(
      "command_approval",
    );

    const subRun = await startBusySession({
      "thread/read": () => ({
        thread: {
          id: OTHER_THREAD,
          parentThreadId: THREAD,
          model: "gpt-5.5",
          agentRole: "reviewer",
          agentNickname: "Audit",
          source: {
            subAgent: {
              thread_spawn: {
                parent_thread_id: THREAD,
                depth: 1,
                agent_path: "/root/audit",
                agent_nickname: "Audit",
                agent_role: "reviewer",
              },
            },
          },
        },
      }),
    });
    subRun.server.push({
      id: "req-c",
      method: COMMAND,
      params: { ...COMMAND_PARAMS, threadId: OTHER_THREAD },
    });
    const opened = await awaitOpenedRequest(subRun);
    expect(opened.subagentId, "subagentId").toBe(OTHER_THREAD);
    expect(filterByTag(subRun.seen, "subagent.started")[0], "subagent.started").toMatchObject({
      subagentId: OTHER_THREAD,
      description: "Audit",
      agentType: "reviewer",
    });
    expect(listSentParams(subRun.requests, "thread/read")).toEqual([
      { threadId: OTHER_THREAD, includeTurns: false },
    ]);
    await Effect.runPromise(
      subRun.adapter.respondToApprovalRequest(SESSION, opened.request.requestId, "allow"),
    );
    expect((await awaitAnswer(subRun, "req-c")).result).toEqual({ decision: "accept" });
  });

  it("cancels every open Request when a turn ends and ignores decisions arriving after", async () => {
    const singleRun = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    const opened = await awaitOpenedRequest(singleRun);
    singleRun.server.push({
      method: "turn/completed",
      params: {
        threadId: THREAD,
        turn: { id: TURN, items: [], itemsView: "full", status: "completed" },
      },
    });
    await waitUntil(
      "ended the turn",
      () => filterByTag(singleRun.seen, "turn.completed").length === 1,
    );
    await Effect.runPromise(
      singleRun.adapter.respondToApprovalRequest(SESSION, opened.request.requestId, "allow"),
    );
    await settle();
    expect(singleRun.answered, "single cancel on turn end").toEqual([
      { id: ID, result: { decision: "cancel" } },
    ]);
    expect(filterByTag(singleRun.seen, "request.resolved")).toEqual([]);

    const multiRun = await pushServerRequest(COMMAND, COMMAND_PARAMS);
    multiRun.server.push({
      id: SECOND_ID,
      method: COMMAND,
      params: { ...COMMAND_PARAMS, itemId: FILE_ITEM, command: "rm -rf dist" },
    });
    await settle();
    multiRun.server.push({
      method: "turn/completed",
      params: {
        threadId: THREAD,
        turn: { id: TURN, items: [], itemsView: "full", status: "completed" },
      },
    });
    await waitUntil(
      "ended the turn",
      () => filterByTag(multiRun.seen, "turn.completed").length === 1,
    );
    await settle();
    expect(multiRun.answered, "multiple cancels on turn end").toEqual([
      { id: ID, result: { decision: "cancel" } },
      { id: SECOND_ID, result: { decision: "cancel" } },
    ]);
    expect(filterByTag(multiRun.seen, "request.resolved")).toEqual([]);
    expect(filterByTag(multiRun.seen, "request.opened")).toHaveLength(2);
  });
});
